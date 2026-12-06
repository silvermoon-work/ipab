import { vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as dagCbor from "@ipld/dag-cbor";
import { join } from "node:path";
import { IpfsStore } from "@ipab/ipfs-store";
import type { BundleType } from "@ipab/bundle";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import {
  uniqueId,
  uniqueResourceId,
  valueCid,
  type Variable,
} from "@ipab/bundle/pointer/scope";
import { peerId as derivePeerId, type KuboNode } from "../src/kubo.js";
import { State } from "../src/state.js";
import {
  approveMembership,
  bindPublicationSource,
  createSwarm,
  pointer,
  requestMembership,
  swarmHeader,
  writeSnapshot,
  updateAccountProfile,
  type SwarmContext,
  type Snapshot,
} from "../src/swarm.js";
import { walkUnixfsNames } from "../src/unixfs-tree.js";
import * as templateSources from "../src/template-source.js";
import * as skillSources from "../src/skill-source.js";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { CarBlockIterator } from "@ipld/car/iterator";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { skillType } from "../src/skill-definition.js";
import { templateSchema } from "../src/template-definition.js";
import type { WorkflowPorts } from "./swarm-workflow-mocks.js";

export interface Resource extends Variable {
  id: string;
  status: "writable" | "frozen" | "deleted";
}

export type FailHandler = (
  request: Request,
) => Response | Error | undefined | Promise<Response | Error | undefined>;

export const localName = (url: string) =>
  `${createHash("sha256").update(url).digest("hex")}.json`;

export async function bindSource(
  context: SwarmContext,
  source: string,
  options: { swarm: string; name: string; expect?: string },
) {
  return (
    await bindPublicationSource(context, source, { ...options, kind: "fs" })
  ).cid;
}

export async function seedFixture(
  title: string,
  entry: string,
  definition: BundleType,
  value: string,
  resources: Record<string, string> = {},
) {
  const manifest = { title, description: "", entry, type: ".bundle-type.yaml" };
  const tree = memoryTree(
    new Map(
      Object.entries({
        ".bundle.yaml": JSON.stringify(manifest),
        ".bundle-type.yaml": JSON.stringify(definition),
        [entry]: value,
        ...resources,
      }).map(([path, text]) => [path, new TextEncoder().encode(text)]),
    ),
  );
  const encoded = await encodeBundleCar(tree);
  try {
    const blocks = new Map<string, Uint8Array>();
    const iterator = await CarBlockIterator.fromIterable(
      streamChunks(encoded.stream),
    );
    for await (const block of iterator)
      blocks.set(block.cid.toString(), block.bytes);
    return { cid: encoded.cid.toString(), tree, manifest, blocks };
  } finally {
    await encoded.close();
  }
}

export function createWorkflowHarness(ports: WorkflowPorts) {
  const templates = new Map<
    (typeof templateSources.seedTemplateNames)[number],
    Awaited<ReturnType<typeof templateSources.seedTemplateSource>>
  >();
  let skill: Awaited<ReturnType<typeof skillSources.seedSkillSource>>;
  let realTmpDir = "";
  let root = "";
  let store!: IpfsStore;
  let owner!: SwarmContext;
  let member!: SwarmContext;
  let url = "";
  let configId = "";
  let variables = new Map<string, Resource>();
  let pendingWorkflow: Promise<void> | undefined;

  async function init() {
    realTmpDir = await realpath(tmpdir());
    for (const selector of templateSources.seedTemplateNames)
      templates.set(
        selector,
        await seedFixture(
          `Workflow ${selector}`,
          "template.json",
          templateSchema,
          JSON.stringify({
            version: 1,
            root: "project",
            render: { suffix: ".liquid" },
            parameters: {
              name: { type: "string", required: true },
              description: { type: "string", default: "" },
            },
          }),
          { "project/README.md.liquid": `# ${selector}: {{ name }}\n` },
        ),
      );
    skill = await seedFixture(
      "Workflow Skill",
      "SKILL.md",
      skillType,
      "---\nname: ipab\ndescription: Workflow test skill\n---\nFixture\n",
    );
  }

  async function reset(callbacks: {
    getFail: () => FailHandler | undefined;
    getScopeOwner: () => string;
    setScopeOwner: (value: string) => void;
  }) {
    vi.resetAllMocks();
    ports.resetStates();
    vi.spyOn(templateSources, "seedTemplateSource").mockImplementation(
      (selector) => {
        const source = templates.get(selector);
        if (!source)
          return Promise.reject(new Error("Missing workflow template fixture"));
        return Promise.resolve(source);
      },
    );
    vi.spyOn(skillSources, "seedSkillSource").mockResolvedValue(skill);
    ports.identities.clear();
    ports.nodes.clear();
    root = await mkdtemp(join(realTmpDir, "ipab-swarm-workflow-"));
    store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing block")) },
    });
    vi.spyOn(store, "registerOwnerAsync").mockResolvedValue();
    vi.spyOn(store, "retain").mockResolvedValue();
    vi.spyOn(store, "confirmRetained").mockResolvedValue();
    vi.spyOn(store, "recoverOwner").mockResolvedValue();
    vi.spyOn(store, "reconcile").mockResolvedValue(0);
    vi.spyOn(store, "discardImport").mockResolvedValue();
    vi.spyOn(store, "stageBlock").mockImplementation(
      async (_session, cid, bytes, options) => {
        options?.signal?.throwIfAborted();
        await store.put(cid, bytes);
      },
    );
    vi.spyOn(store, "importBlocks").mockImplementation(
      async (_session, blocks, _root, _owner, options) => {
        options?.signal?.throwIfAborted();
        for (const block of blocks) await store.put(block.cid, block.bytes);
        await options?.onRetained?.();
      },
    );
    vi.spyOn(store, "close").mockResolvedValue();
    vi.spyOn(store, "withLocalSource").mockReturnValue(store);
    ports.provide.mockResolvedValue();
    ports.start.mockImplementation((state) =>
      Promise.resolve(ports.nodes.get(state)!.node),
    );
    ports.connections.mockResolvedValue([]);
    variables = new Map();
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init),
        fault = await callbacks.getFail()?.(request);
      if (fault instanceof Error) throw fault;
      if (fault) return fault;
      const parts = new URL(request.url).pathname.split("/").filter(Boolean);
      if (parts[1] === "scopes") {
        const id = uniqueResourceId();
        const nextScopeOwner = request.headers.get("x-ipab-subject")!;
        callbacks.setScopeOwner(nextScopeOwner);
        return Response.json({ id, owner: nextScopeOwner }, { status: 201 });
      }
      if (parts.length === 2 && request.method === "GET")
        return Response.json({ owner: callbacks.getScopeOwner() });
      if (parts.length === 2 && request.method === "POST") {
        const data = (await request.json()) as { value: unknown },
          id = uniqueResourceId();
        const resource: Resource = {
          id,
          value: data.value as Variable["value"],
          cid: await valueCid(data.value),
          status: "writable",
        };
        variables.set(id, resource);
        return Response.json(resource.value, {
          status: 201,
          headers: {
            etag: `"${resource.cid}"`,
            location: `/v1/${parts[1]}/${id}`,
          },
        });
      }
      const resource = variables.get(parts[2]!);
      if (!resource)
        return Response.json(
          { error: { code: "not_found", message: "missing" } },
          { status: 404 },
        );
      if (resource.status === "deleted")
        return Response.json(
          { error: { code: "deleted", message: "deleted" } },
          { status: 410 },
        );
      if (request.method === "PUT") {
        if (resource.status === "frozen")
          return Response.json(
            { error: { code: "frozen", message: "frozen" } },
            { status: 423 },
          );
        if (request.headers.get("if-match") !== `"${resource.cid}"`)
          return Response.json(
            { error: { code: "cas_conflict", message: "changed" } },
            { status: 412 },
          );
        const data = (await request.json()) as { value: Variable["value"] };
        resource.value = data.value;
        resource.cid = await valueCid(data.value);
      } else if (request.method === "POST") resource.status = "frozen";
      else if (request.method === "DELETE") resource.status = "deleted";
      return request.method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json(resource.value, {
            headers: {
              etag: `"${resource.cid}"`,
              ...(resource.update
                ? {
                    "x-ipab-update": Buffer.from(
                      JSON.stringify(resource.update),
                    ).toString("base64url"),
                  }
                : {}),
            },
          });
    };
    const context = async (name: string): Promise<SwarmContext> => {
      const stateDir = join(root, name);
      await mkdir(stateDir);
      const identity = await generateKeyPair();
      const account = {
        publicKey: identity.publicRaw,
        privateKey: identity.privatePkcs8,
      };
      ports.identities.set(name, account);
      ports.identities.set(stateDir, account);
      const node: KuboNode = {
        repo: join(stateDir, "repo"),
        peerId: derivePeerId(identity.publicRaw),
        api: "http://127.0.0.1:55001",
        gateway: "http://127.0.0.1:55002",
        auth: uniqueId(),
        addresses: [],
      };
      ports.nodes.set(stateDir, { node, key: identity });
      return {
        store,
        stateDir,
        env: { HOME: stateDir },
        state: new State(stateDir),
        pointerService: "https://scope.example",
        pointerApiKey: uniqueId(),
        fetch: fetcher,
        diagnostic: () => {},
        confirmPublication: () => Promise.resolve(),
      };
    };
    owner = await context("owner");
    member = await context("member");
    url = await createSwarm(owner, {
      properties: { name: "Organization", description: "" },
      alias: "work",
    });
    configId = url.split("/").at(-1)!;
    return {
      root,
      store,
      owner,
      member,
      url,
      configId,
      variables,
    };
  }

  function workflow(action: () => Promise<void>): Promise<void> {
    pendingWorkflow = action();
    return pendingWorkflow;
  }

  async function cleanup() {
    if (pendingWorkflow) await Promise.allSettled([pendingWorkflow]);
    pendingWorkflow = undefined;
    vi.restoreAllMocks();
    vi.mocked(delay).mockReset();
    await store.close();
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }

  const credentials = (context: SwarmContext) =>
    join(context.stateDir, "swarm-credentials");

  function mockSkillRetention() {
    const registered = vi
      .spyOn(store, "registerOwnerAsync")
      .mockResolvedValue();
    vi.spyOn(store, "retain").mockResolvedValue();
    vi.spyOn(store, "confirmRetained").mockResolvedValue();
    return registered;
  }

  async function snapshotNames(header: {
    stateCid: string;
    snapshot: Snapshot;
  }): Promise<Record<string, CID>> {
    if (header.snapshot.stateBundle?.unixfsRoot?.version === 7) {
      const rootInfo = header.snapshot.stateBundle.unixfsRoot;
      const walked = await walkUnixfsNames(store, CID.parse(header.stateCid), {
        skipRootFiles: new Set([
          ".bundle.yaml",
          rootInfo.typeFile,
          rootInfo.entryFile,
        ]),
      });
      return Object.fromEntries(
        walked.entries.map((entry) => [entry.name, CID.parse(entry.targetCid)]),
      );
    }
    return header.snapshot.names;
  }

  async function saved(context: SwarmContext, name = localName(url)) {
    return JSON.parse(
      await readFile(join(credentials(context), name), "utf8"),
    ) as Record<string, unknown>;
  }

  async function replace(
    context: SwarmContext,
    value: unknown,
    name = localName(url),
  ) {
    await writeFile(join(credentials(context), name), JSON.stringify(value));
  }

  async function request(role: "ordinary" | "pivot" = "ordinary") {
    const path = join(root, "request.json");
    await updateAccountProfile(member, { name: "Member" });
    member.state!.registerSwarm(url, "work");
    await requestMembership(member, url, {
      output: path,
      ...(role === "pivot" ? { role } : {}),
    });
    return path;
  }

  async function joined(role: "ordinary" | "pivot" = "ordinary") {
    const path = await request(role);
    await approveMembership(owner, path);
    await swarmHeader(member, url, true);
    return path;
  }

  async function changeState(snapshot: Parameters<typeof writeSnapshot>[1]) {
    const head = await pointer(owner, url);
    const previous = await head.read();
    const data = dagCbor.encode({
      v: 1,
      state: CID.parse(await writeSnapshot(store, snapshot)),
      previous: CID.parse(previous.root),
    });
    const cid = CID.createV1(dagCbor.code, await sha256.digest(data));
    await store.put(cid, data);
    await head.write(cid.toString(), previous.cid, uniqueId());
    await swarmHeader(owner, url, true);
  }

  const config = (): Resource => {
    const resource = variables.get(configId)!;
    const value = resource.value as Record<string, unknown>;
    if (value.v === 3 && Array.isArray(value.members)) {
      return {
        ...resource,
        value: {
          ...value,
          members: value.members.map((raw: unknown) => {
            const entry = raw as {
              publicKey: string;
              profileId: string;
              approvalId: string | null;
            };
            return {
              ...entry,
              peerId: derivePeerId(entry.publicKey),
            };
          }),
        },
      };
    }
    if (value.v !== 2 || !Array.isArray(value.members)) return resource;
    return {
      ...resource,
      value: {
        ...value,
        members: value.members.map((raw: unknown) => {
          const entry = raw as { publicKey: string; memberId: string };
          return {
            ...(variables.get(entry.memberId)!.value as Record<
              string,
              Variable["value"]
            >),
            memberId: entry.memberId,
          };
        }),
      },
    };
  };

  async function changeConfig(value: unknown) {
    const data = structuredClone(value) as Record<string, unknown>;
    if (data.v === 3 && Array.isArray(data.members)) {
      data.members = (data.members as Record<string, unknown>[]).map((raw) => {
        const entry = { ...raw };
        delete entry.peerId;
        return entry;
      });
    }
    if (data.v === 2 && Array.isArray(data.members)) {
      const entries: { publicKey: unknown; memberId: unknown }[] = [];
      for (const raw of data.members as Record<string, unknown>[]) {
        const { memberId, ...member } = raw;
        if (typeof memberId !== "string")
          throw new Error("fixture member ID missing");
        const record = variables.get(memberId)!;
        record.value = member as Variable["value"];
        record.cid = await valueCid(member);
        entries.push({ publicKey: member.publicKey, memberId });
      }
      data.members = entries;
    }
    const resource = variables.get(configId)!;
    resource.value = data as Variable["value"];
    resource.cid = await valueCid(data);
  }

  return {
    init,
    reset,
    cleanup,
    workflow,
    credentials,
    mockSkillRetention,
    snapshotNames,
    saved,
    replace,
    request,
    joined,
    changeState,
    config,
    changeConfig,
  };
}
