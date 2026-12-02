import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  lstat,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type * as TimersModule from "node:timers/promises";
import * as dagCbor from "@ipld/dag-cbor";
import { basename, join, relative, resolve } from "node:path";
import type * as Sqlite from "node:sqlite";
import { ContentError, IpfsStore } from "@ipab/ipfs-store";
import { encodeSchema, openBundle, type BundleType } from "@ipab/bundle";
import type { DaemonStatusSnapshot } from "../src/daemon-ui.js";
import { appSchema } from "../src/app-definition.js";
import {
  generateKeyPair,
  signEd25519,
  importPrivateKeyPkcs8,
  type KeyPair,
} from "@ipab/bundle/pointer/crypto";
import {
  uniqueId,
  uniqueResourceId,
  valueCid,
  ScopeClient,
  issueScopeCertificate,
  type Variable,
} from "@ipab/bundle/pointer/scope";
import type * as IdentityModule from "../src/identity.js";
import type * as KuboModule from "../src/kubo.js";
import type * as ProviderModule from "../src/content-provider.js";
import type * as StateModule from "../src/state.js";
import type { Identity } from "../src/identity.js";
import { peerId as derivePeerId, type KuboNode } from "../src/kubo.js";
import { State } from "../src/state.js";
import {
  encryptionIdentity,
  sealApproval,
  sealApprovalV2,
} from "../src/swarm-envelope.js";
import { getBundle } from "../src/get.js";
import { indexV7UnixfsSwarm } from "../src/search-index.js";
import {
  approveMembership,
  grantPivotAuthority,
  handlePivotReceiptRequest,
  artifactType,
  createSwarm,
  swarmDaemon,
  exportRequest,
  frozenPublicationClosure,
  jsonBundle,
  readSnapshot,
  typedJson,
  pointer,
  publish,
  unpublish,
  removeMember,
  requestMembership,
  resolveReference,
  pinNameSubscription,
  formatNameReference,
  resumeRemoval,
  searchNames,
  syncPivotReplicationAndIndex,
  swarmHeader,
  sharedSwarmStatus,
  swarmRegistrations,
  swarmAssociation,
  setSwarmAssociation,
  removeSwarmAssociation,
  resolveTemplateSelector,
  swarmMeta,
  swarmTemplates,
  setSwarmTemplate,
  removeSwarmTemplate,
  swarmSkills,
  syncSwarmTemplates,
  syncSwarmRegistry,
  writeSnapshot,
  updateProfile,
  accountProfile,
  updateAccountProfile,
  swarmMembers,
  swarmNetworking,
  inspectSwarmStatus,
  verifiedRequestStream,
  updateSwarm,
  type SwarmContext,
  type Organization,
  type Snapshot,
} from "../src/swarm.js";
import {
  networkingBinding,
  writeNetworkingSnapshot,
  readNetworkingSnapshot,
  type NetworkingSnapshot,
} from "../src/swarm-observations.js";
import {
  legacySwarmMetaType,
  swarmMetaType,
  swarmRootSchema,
  swarmStateType,
  previousSwarmStateType,
  previousSwarmStateSchema,
  legacySwarmStateType,
  legacySwarmStateSchema,
} from "../src/swarm-meta.js";
import { resolveUnixfsPath, walkUnixfsNames } from "../src/unixfs-tree.js";
import { object } from "../src/errors.js";
import * as templateSources from "../src/template-source.js";
import * as skillSources from "../src/skill-source.js";
import * as pivotService from "../src/pivot-service.js";
import { contentCar } from "../src/content-provider.js";
import type { Association, SwarmProjection } from "../src/state.js";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as pinModule from "../src/pins.js";
import { app as fixtureApp } from "./helpers.js";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { skillType } from "../src/skill-definition.js";
import { templateSchema } from "../src/template-definition.js";

const ports = vi.hoisted(() => ({
  resetStates: () => {},
  identities: new Map<string, Identity>(),
  nodes: new Map<string, { node: KuboNode; key: KeyPair }>(),
  provide: vi.fn<typeof ProviderModule.provideContent>(),
  prepare: vi.fn<(state: string) => Promise<KuboNode>>(),
  start: vi.fn<typeof KuboModule.startNode>(),
  probe: vi.fn<typeof KuboModule.probePeer>(),
  connections: vi.fn<typeof KuboModule.nodeConnections>(),
}));
vi.mock("../src/identity.js", async () => ({
  ...(await vi.importActual<typeof IdentityModule>("../src/identity.js")),
  accountIdentity: (env: NodeJS.ProcessEnv) => {
    const identity = ports.identities.get(env.HOME ?? "");
    return identity
      ? Promise.resolve(identity)
      : Promise.reject(new Error("missing identity"));
  },
  protectedPath: async (path: string) => {
    await lstat(path);
  },
  secureNew: () => Promise.resolve(),
}));
vi.mock("../src/kubo.js", async () => ({
  ...(await vi.importActual<typeof KuboModule>("../src/kubo.js")),
  prepareNode: (state: string) => {
    void ports.prepare(state);
    return Promise.resolve(ports.nodes.get(state)!.node);
  },
  startNode: ports.start,
  probePeer: ports.probe,
  nodeConnections: ports.connections,
  p2pListen: vi.fn(() => Promise.resolve()),
  p2pClose: vi.fn(() => Promise.resolve()),
  pinAdd: vi.fn(() => Promise.resolve()),
  pinRm: vi.fn(() => Promise.resolve()),
  peerProof: (node: KuboNode, message: string) => {
    const record = [...ports.nodes.values()].find(
      (record) => record.node === node,
    )!;
    return signEd25519(record.key.privateKey, message).then((signature) => ({
      publicKey: record.key.publicRaw,
      signature,
    }));
  },
}));
vi.mock("../src/content-provider.js", async () => ({
  ...(await vi.importActual<typeof ProviderModule>(
    "../src/content-provider.js",
  )),
  provideContent: ports.provide,
  provideShallowContent: (
    store: IpfsStore,
    options: Parameters<typeof ProviderModule.provideShallowContent>[1],
  ) =>
    ports.provide(
      store,
      [...new Set([...options.directBlocks, ...options.recursiveRoots])],
      options.endpoint,
      options.fetcher,
      options.authorizationToken,
      [
        ...new Set([
          ...(options.retainedDirect ?? options.directBlocks),
          ...(options.retainedRecursive ?? options.recursiveRoots),
        ]),
      ],
    ),
}));
vi.mock("../src/pins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof pinModule>()),
  pinCid: vi.fn(() => Promise.resolve()),
}));
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof TimersModule>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});
vi.mock("node:sqlite", async (importOriginal) => {
  const { DatabaseSync } = await importOriginal<typeof Sqlite>();
  return {
    DatabaseSync: class extends DatabaseSync {
      constructor(path: string) {
        super(basename(path) === "operation.sqlite" ? ":memory:" : path);
      }
    },
  };
});
vi.mock("../src/state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof StateModule>()),
  State: class MockState {
    static stores = new Map<string, MockState>();
    static {
      ports.resetStates = () => {
        this.stores.clear();
      };
    }
    aliases = new Map<string, string>();
    headers = new Map<string, unknown>();
    projections = new Map<
      string,
      {
        binding: SwarmProjection;
        names: Record<string, CID>;
        registrations: readonly Association[];
      }
    >();
    searchState = new Map<string, StateModule.SearchIndexState>();
    searchEntries = new Map<string, Map<string, StateModule.SearchIndexRow>>();
    constructor(directory: string) {
      const previous = MockState.stores.get(directory);
      if (previous) {
        this.aliases = previous.aliases;
        this.headers = previous.headers;
        this.projections = previous.projections;
        this.searchState = previous.searchState;
        this.searchEntries = previous.searchEntries;
      } else MockState.stores.set(directory, this);
    }
    close() {}
    contentPins() {
      return [];
    }
    checkSwarmAlias(alias: string, url?: string) {
      if (this.aliases.has(alias) && this.aliases.get(alias) !== url)
        throw new Error("alias conflict");
    }
    registerSwarm(url: string, alias?: string) {
      if (alias) {
        this.checkSwarmAlias(alias, url);
        this.aliases.set(alias, url);
      }
    }
    resolveSwarm(value: string) {
      return this.aliases.get(value) ?? value;
    }
    swarms() {
      return [...this.aliases].map(([alias, cid]) => ({ alias, cid }));
    }
    swarmHeader(account: string, url: string) {
      return this.headers.get(`${account}:${url}`);
    }
    saveSwarmHeader(account: string, url: string, value: unknown) {
      this.headers.set(`${account}:${url}`, value);
    }
    invalidateSwarmHeader(url: string) {
      for (const key of this.headers.keys())
        if (key.endsWith(url)) this.headers.delete(key);
      for (const key of this.projections.keys())
        if (key.endsWith(url)) this.projections.delete(key);
    }
    projectSwarm(
      binding: SwarmProjection,
      names: Record<string, CID>,
      registrations: () => readonly Association[],
    ) {
      const key = `${binding.account}:${binding.swarm}`;
      const cached = this.headers.get(key) as Record<string, unknown>;
      if (cached.stateCid === undefined)
        this.headers.set(key, { ...cached, stateCid: binding.stateCid });
      const previous = this.projections.get(key);
      this.projections.set(
        key,
        previous?.binding.stateCid === binding.stateCid
          ? { ...previous, binding }
          : { binding, names, registrations: registrations() },
      );
    }
    searchSwarmNames(binding: SwarmProjection, query: string) {
      return Object.entries(
        this.projections.get(`${binding.account}:${binding.swarm}`)!.names,
      )
        .filter(([name]) => name.toLowerCase().includes(query.toLowerCase()))
        .map(([name, cid]) => ({ name, targetCid: cid.toString() }))
        .sort((left, right) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
        );
    }
    projectedSwarmRegistrations(binding: SwarmProjection, schemaCid?: string) {
      return this.projections
        .get(`${binding.account}:${binding.swarm}`)!
        .registrations.filter(
          (item) => schemaCid === undefined || schemaCid === item.schemaCid,
        );
    }
    searchIndexState(swarm: string): StateModule.SearchIndexState | null {
      return this.searchState.get(swarm) ?? null;
    }
    applySearchIndexDelta(
      swarm: string,
      delta: StateModule.SearchIndexDelta,
    ): void {
      const map = delta.fullReset
        ? new Map<string, StateModule.SearchIndexRow>()
        : new Map(this.searchEntries.get(swarm) ?? []);
      if (!delta.fullReset) {
        for (const prefix of delta.deleteSubtrees) {
          for (const key of map.keys()) {
            if (key === prefix || key.startsWith(`${prefix}/`)) map.delete(key);
          }
        }
        for (const prefix of delta.deleteChildrenOnly) {
          for (const key of map.keys()) {
            if (key.startsWith(`${prefix}/`)) map.delete(key);
          }
        }
      }
      for (const entry of delta.upserts) map.set(entry.path, entry);
      this.searchEntries.set(swarm, map);
      this.searchState.set(swarm, {
        headCid: delta.headCid,
        indexedAt: delta.indexedAt,
      });
    }
    querySearchIndex(
      swarm: string,
      params: StateModule.SearchIndexQuery,
    ): StateModule.SearchIndexQueryResult | null {
      const st = this.searchState.get(swarm);
      if (!st) return null;
      const needle = params.q.toLowerCase();
      const rows = [...(this.searchEntries.get(swarm)?.values() ?? [])]
        .filter((row) => {
          if (
            params.prefix !== undefined &&
            row.path !== params.prefix &&
            !row.path.startsWith(`${params.prefix}/`)
          )
            return false;
          if (params.kind !== "all" && row.kind !== params.kind) return false;
          if (
            params.schemaCid !== undefined &&
            row.schemaCid !== params.schemaCid
          )
            return false;
          return (
            row.path.toLowerCase().includes(needle) ||
            (row.title?.toLowerCase().includes(needle) ?? false) ||
            (row.description?.toLowerCase().includes(needle) ?? false)
          );
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const slice = rows.slice(params.offset, params.offset + params.limit);
      return {
        headCid: st.headCid,
        indexedAt: st.indexedAt,
        total: rows.length,
        matches: slice.map((row) => ({
          path: row.path,
          cid: row.cid,
          kind: row.kind,
          ...(row.kind === "bundle" &&
          row.title !== null &&
          row.description !== null &&
          row.schemaCid !== null
            ? {
                bundle: {
                  title: row.title,
                  description: row.description,
                  schemaCid: row.schemaCid,
                },
              }
            : {}),
        })),
      };
    }
  },
}));
interface Resource extends Variable {
  id: string;
  status: "writable" | "frozen" | "deleted";
}
const localName = (url: string) =>
  `${createHash("sha256").update(url).digest("hex")}.json`;
async function seedFixture(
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
describe("onboarding recovery and authorization", { tags: ["mock"] }, () => {
  const templates = new Map<
    (typeof templateSources.seedTemplateNames)[number],
    Awaited<ReturnType<typeof templateSources.seedTemplateSource>>
  >();
  let skill: Awaited<ReturnType<typeof skillSources.seedSkillSource>>;
  beforeAll(async () => {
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
  });
  let root: string,
    store: IpfsStore,
    owner: SwarmContext,
    member: SwarmContext,
    url: string,
    configId: string;
  let variables: Map<string, Resource>;
  let fail:
    | ((
        request: Request,
      ) => Response | Error | undefined | Promise<Response | Error | undefined>)
    | undefined;
  let scopeOwner: string;
  beforeEach(async () => {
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
    fail = undefined;
    root = await mkdtemp(
      join(await realpath(tmpdir()), "ipab-swarm-workflow-"),
    );
    store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing block")) },
    });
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
        fault = await fail?.(request);
      if (fault instanceof Error) throw fault;
      if (fault) return fault;
      const parts = new URL(request.url).pathname.split("/").filter(Boolean);
      if (parts[1] === "scopes") {
        const id = uniqueResourceId();
        scopeOwner = request.headers.get("x-ipab-subject")!;
        return Response.json({ id, owner: scopeOwner }, { status: 201 });
      }
      if (parts.length === 2 && request.method === "GET")
        return Response.json({ owner: scopeOwner });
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
      const { peerId } =
        await vi.importActual<typeof KuboModule>("../src/kubo.js");
      const node: KuboNode = {
        repo: join(stateDir, "repo"),
        peerId: peerId(identity.publicRaw),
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
  });
  let pendingWorkflow: Promise<void> | undefined;
  function workflow(action: () => Promise<void>): Promise<void> {
    pendingWorkflow = action();
    return pendingWorkflow;
  }
  afterEach(async () => {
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
  });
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
  it("refuses publication without any Pivot instead of silently degrading to a local-only pin", async () => {
    delete owner.confirmPublication;
    const organization = config().value as unknown as Organization;
    const head = variables.get(organization.headId)!;
    const original = head.cid;
    const payload = await jsonBundle(
      store,
      { contentType: "application/json" },
      { message: "no replica" },
    );
    const attempt = publish(owner, payload, {
      swarm: url,
      name: "unreplicated",
    });
    await expect(attempt).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
    await expect(attempt).rejects.toThrow("No Pivot nodes");
    expect(head.cid).toBe(original);
  });

  it("allows a solo self-Pivot owner to publish directly without a remote Pivot receipt", async () => {
    delete owner.confirmPublication;
    await updateProfile(owner, url, { pivot: true });
    const organization = config().value as unknown as Organization;
    const head = variables.get(organization.headId)!;
    const original = head.cid;
    const payload = await jsonBundle(
      store,
      { contentType: "application/json" },
      { message: "solo-self-pivot" },
    );
    await publish(owner, payload, { swarm: url, name: "solo" });
    expect(head.cid).not.toBe(original);
    expect(
      (
        await resolveReference(
          owner,
          formatNameReference(url, "solo"),
          url,
          (value) => value,
        )
      ).cid,
    ).toBe(payload);
  });

  it("scopes ordinary member certificates to profile-only, grants Pivot HEAD authority, and submits HEAD via Pivot-signed receipt", async () => {
    delete owner.confirmPublication;
    await joined();
    const organization = config().value as unknown as Organization;
    const ownerMember = organization.members[0]!;
    const pivotMember = organization.members[1]!;
    // Ordinary approval must not grant HEAD write access.
    const savedMember = await saved(member);
    const initialCert = (
      savedMember.secret as { certificate: { body: { write: string[] } } }
    ).certificate;
    expect(initialCert.body.write).toEqual([pivotMember.profileId]);
    await updateProfile(member, url, { pivot: true });
    const pin = vi.spyOn(pivotService, "pinPublication").mockResolvedValue();
    const payload = await jsonBundle(
      store,
      { contentType: "application/json" },
      { message: "receipt-verified" },
    );
    // Before Owner grants Pivot authority, Pivot refuses to sign HEAD receipts.
    owner.requestPivotReceipt = (_pivot, request, signal) =>
      handlePivotReceiptRequest(member, url, request, signal);
    await expect(
      publish(owner, payload, { swarm: url, name: "before-grant" }),
    ).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
    expect(pin).not.toHaveBeenCalled();

    // Owner explicitly grants Pivot HEAD receipt authority without rotating epoch.
    const granted = await grantPivotAuthority(
      owner,
      url,
      pivotMember.publicKey,
    );
    expect(granted).toEqual({
      configUrl: url,
      member: pivotMember.publicKey,
      headId: organization.headId,
    });
    expect((config().value as unknown as Organization).epoch).toBe(
      organization.epoch,
    );

    const previous = variables.get(organization.headId)!.cid;
    let putSubject: string | null = null;
    let putHasCert = false;
    fail = (request) => {
      const id = new URL(request.url).pathname.split("/").at(-1);
      if (id === organization.headId && request.method === "PUT") {
        putSubject = request.headers.get("x-ipab-subject");
        putHasCert = request.headers.has("x-ipab-certificate");
      }
      return undefined;
    };
    await publish(owner, payload, { swarm: url, name: "stored" });
    expect(pin).toHaveBeenCalledOnce();
    expect(variables.get(organization.headId)!.cid).not.toBe(previous);
    expect(putSubject).toBe(pivotMember.publicKey);
    expect(putHasCert).toBe(true);
    const latest = await swarmHeader(owner, url, true);
    expect(latest.snapshot.stateBundle?.unixfsRoot?.version).toBe(7);
    expect(
      (
        await resolveReference(
          owner,
          formatNameReference(url, "stored"),
          url,
          (value) => value,
        )
      ).cid,
    ).toBe(payload);
    expect(ownerMember.publicKey).toBeTruthy();
  });

  it("rejects failed pins, spoofed publication writers, and self-only Pivot publishing", async () => {
    delete member.confirmPublication;
    delete owner.confirmPublication;
    await joined();
    const organization = config().value as unknown as Organization;
    const pivotMember = organization.members[1]!;
    await updateProfile(member, url, { pivot: true });
    await grantPivotAuthority(owner, url, pivotMember.publicKey);
    const head = variables.get(organization.headId)!;
    const original = head.cid;

    // 1. Pivot fails to pin -> refuses to sign receipt, HEAD stays unchanged.
    vi.spyOn(pivotService, "pinPublication").mockRejectedValueOnce(
      new Error("disk full"),
    );
    owner.requestPivotReceipt = (_pivot, request, signal) =>
      handlePivotReceiptRequest(member, url, request, signal);
    const payload = await jsonBundle(
      store,
      { contentType: "application/json" },
      { message: "unconfirmed" },
    );
    await expect(
      publish(owner, payload, { swarm: url, name: "unconfirmed" }),
    ).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
    expect(head.cid).toBe(original);

    // 2. Spoofed writer in publication DAG-CBOR is rejected by Pivot.
    const stateCid = (await swarmHeader(owner, url, true)).stateCid;
    const spoofedBytes = dagCbor.encode({
      v: 1,
      state: CID.parse(stateCid),
      writer: pivotMember.publicKey,
    });
    const spoofedCid = CID.createV1(
      dagCbor.code,
      await sha256.digest(spoofedBytes),
    );
    await store.put(spoofedCid, spoofedBytes);
    const ownerIdentity = ports.identities.get("owner")!;
    const { signPivotReceiptRequest } = await import("../src/pivot-rpc.js");
    const spoofedRequest = await signPivotReceiptRequest(
      {
        service: "https://scope.example",
        scopeId: organization.scopeId,
        headId: organization.headId,
        epoch: organization.epoch,
        root: spoofedCid.toString(),
        ifCid: head.cid,
        idempotencyKey: uniqueId(),
        member: ownerIdentity.publicKey,
        addresses: [],
      },
      ownerIdentity.privateKey,
    );
    await expect(
      handlePivotReceiptRequest(
        member,
        url,
        spoofedRequest,
        new AbortController().signal,
      ),
    ).rejects.toThrow("writer does not match");

    // 3. Sole Pivot cannot count itself as an independent replica.
    await expect(
      publish(member, payload, { swarm: url, name: "self-only" }),
    ).rejects.toThrow("independent Pivot");
    expect(head.cid).toBe(original);
  });

  it("rejects mismatched Pivot receipts before HEAD PUT without mutating HEAD", async () => {
    delete owner.confirmPublication;
    await joined();
    const organization = config().value as unknown as Organization;
    const pivotMember = organization.members[1]!;
    await updateProfile(member, url, { pivot: true });
    await grantPivotAuthority(owner, url, pivotMember.publicKey);
    const head = variables.get(organization.headId)!;
    const original = head.cid;
    const { signScopeWriteReceipt } =
      await import("@ipab/bundle/pointer/scope");
    const memberIdentity = ports.identities.get("member")!;
    owner.requestPivotReceipt = (_pivot, request) =>
      signScopeWriteReceipt({
        service: request.service,
        scopeId: request.scopeId,
        variableId: request.headId,
        value: { root: String(object(head.value, "head").root) }, // wrong root!
        ifCid: request.ifCid,
        idempotencyKey: request.idempotencyKey,
        signer: memberIdentity,
      });
    const payload = await jsonBundle(
      store,
      { contentType: "application/json" },
      { message: "mismatched" },
    );
    const attempt = publish(owner, payload, { swarm: url, name: "pending" });
    await expect(attempt).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
    await expect(attempt).rejects.toThrow("does not match this publication");
    expect(head.cid).toBe(original);
  });
  it("publishes only pivot snapshots on changes and preserves explicit manual hints", async () => {
    const self = (config().value as { members: { profileId: string }[] })
      .members[0]!;
    const profile = () =>
      variables.get(self.profileId)!.value as {
        pivot?: boolean;
        addresses: string[];
        updatedAt: string;
      };
    const snapshot = `/ip4/8.8.8.8/tcp/4001/p2p/${owner.node!.peerId}`;
    owner.node!.addresses = [snapshot];
    const activate = async () => {
      const fresh = { ...owner };
      delete fresh.node;
      await swarmHeader(fresh, url, true);
    };
    await activate();
    expect(profile().addresses).toEqual([]);
    expect(profile().pivot).toBe(false);
    owner.pivot = true;
    await activate();
    expect(profile()).toMatchObject({ pivot: true, addresses: [snapshot] });
    const unchanged = structuredClone(profile());
    await activate();
    expect(profile()).toEqual(unchanged);
    const manual = `/ip4/9.9.9.9/tcp/4001/p2p/${owner.node!.peerId}`;
    await updateProfile(owner, url, { addresses: [manual] });
    await activate();
    expect(profile().addresses).toEqual([snapshot, manual].sort());
    const replacement = snapshot.replace("8.8.8.8", "1.1.1.1");
    owner.node!.addresses = [replacement];
    await activate();
    expect(profile().addresses).toEqual([replacement, manual].sort());
  });

  it("discovers only approved explicit pivots, never legacy address records", async () => {
    await joined();
    const members = (
      config().value as { members: { profileId: string; peerId: string }[] }
    ).members;
    const pivot = members[0]!;
    const resource = variables.get(pivot.profileId)!;
    const address = `/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`;
    resource.value = {
      ...(resource.value as Record<string, Variable["value"]>),
      addresses: [address],
    };
    resource.cid = await valueCid(resource.value);
    const activate = async () => {
      const fresh = { ...member };
      delete fresh.node;
      await swarmHeader(fresh, url, true);
    };
    await activate();
    expect(ports.start.mock.lastCall?.[5]?.peers).toEqual([]);
    await updateProfile(owner, url, { pivot: true });
    await activate();
    expect(ports.start.mock.lastCall?.[5]?.peers).toEqual([
      {
        ID: pivot.peerId,
        Addrs: ["/ip4/8.8.8.8/tcp/4001"],
      },
    ]);
  });

  it("starts a manager only after actual network activation, not public inspections", async () => {
    await joined();
    const ensureDaemon = vi.fn<() => Promise<void>>().mockResolvedValue();
    const fresh = { ...member, ensureDaemon };
    delete fresh.node;
    await swarmMembers(fresh, url);
    await inspectSwarmStatus(fresh, url);
    expect(ensureDaemon).not.toHaveBeenCalled();
    await swarmHeader(fresh, url, true);
    expect(ensureDaemon).toHaveBeenCalled();
    ensureDaemon.mockRejectedValue(new Error("daemon startup failed"));
    delete fresh.node;
    await expect(swarmHeader(fresh, url, true)).rejects.toThrow(
      "daemon startup failed",
    );
  });

  it("foreground daemon probes an existing node and drains cancellation without editing the pivot profile", async () => {
    await joined("pivot");
    const pivot = (
      config().value as { members: { profileId: string; peerId: string }[] }
    ).members[1]!;
    const resource = variables.get(pivot.profileId)!;
    resource.value = {
      ...(resource.value as Record<string, Variable["value"]>),
      pivot: true,
      addresses: [`/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`],
    };
    resource.cid = await valueCid(resource.value);
    const original = structuredClone(resource);
    const parsed = new URL(url);
    const scope = createHash("sha256")
      .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
      .digest("hex");
    const managed = join(owner.stateDir, "swarm-nodes", scope);
    await mkdir(managed, { recursive: true });
    await writeFile(join(managed, "node.json"), "{}");
    const controller = new AbortController();
    const closeReadiness = vi.fn<() => Promise<void>>().mockResolvedValue();
    let readStatus: (() => DaemonStatusSnapshot) | undefined;
    owner.daemonReady = vi.fn<NonNullable<SwarmContext["daemonReady"]>>(
      (status, onListen) => {
        readStatus = status;
        onListen?.({ port: 43210, url: "http://127.0.0.1:43210/" });
        return Promise.resolve(closeReadiness);
      },
    );
    let liveStatus: DaemonStatusSnapshot | undefined;
    ports.probe.mockResolvedValue(true);
    ports.connections.mockImplementation(() => {
      liveStatus = readStatus?.();
      controller.abort();
      return Promise.resolve([
        {
          peerId: pivot.peerId,
          address: "/ip4/8.8.8.8/tcp/4001",
          transport: "direct",
        },
        {
          peerId: pivot.peerId,
          address: `/ip4/9.9.9.9/tcp/4001/p2p/${owner.node!.peerId}/p2p-circuit`,
          transport: "relay",
        },
      ]);
    });
    await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(ports.probe).toHaveBeenCalledOnce();
    expect(owner.daemonReady).toHaveBeenCalledOnce();
    expect(liveStatus).toMatchObject({
      v: 1,
      pid: process.pid,
      uiUrl: "http://127.0.0.1:43210/",
      swarms: [
        {
          url,
          role: "member",
          pivots: [{ peerId: pivot.peerId, probe: "success", failures: 0 }],
        },
      ],
    });
    expect(liveStatus?.logs.length).toBeGreaterThan(0);
    expect(closeReadiness).toHaveBeenCalledOnce();
    expect(resource).toEqual(original);
    const snapshot = JSON.parse(
      await readFile(
        join(owner.stateDir, "swarm-observations", localName(url)),
        "utf8",
      ),
    ) as NetworkingSnapshot;
    expect(snapshot).toMatchObject({
      running: false,
      pivots: [{ peerId: pivot.peerId, probe: "success", failures: 0 }],
      account: ports.identities.get("owner")!.publicKey,
      connections: {
        error: null,
        peers: [
          { peerId: pivot.peerId, transport: "direct" },
          { peerId: pivot.peerId, transport: "relay" },
        ],
      },
    });
    expect(snapshot.connections!.observedAt).toBeGreaterThanOrEqual(
      snapshot.verifiedAt!,
    );
    expect(snapshot.connections!.observedAt).toBeLessThanOrEqual(
      snapshot.updatedAt,
    );
    expect(ports.connections).toHaveBeenCalledWith(
      owner.node,
      controller.signal,
    );
    const secret = (await saved(owner)).secret as { swarmKey: string };
    expect(JSON.stringify(snapshot)).not.toContain(secret.swarmKey);
  });

  it("persists failed daemon connection sampling as unavailable, without probing ordinary members", async () => {
    const parsed = new URL(url);
    const scope = createHash("sha256")
      .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
      .digest("hex");
    const managed = join(owner.stateDir, "swarm-nodes", scope);
    await mkdir(managed, { recursive: true });
    await writeFile(join(managed, "node.json"), "{}");
    ports.connections.mockRejectedValue(
      new Error("connection sampling failed"),
    );
    const controller = new AbortController();
    const read = async () =>
      JSON.parse(
        await readFile(
          join(owner.stateDir, "swarm-observations", localName(url)),
          "utf8",
        ),
      ) as NetworkingSnapshot;
    vi.mocked(delay).mockImplementationOnce(() => {
      const stopped = new DOMException("Test stopped", "AbortError");
      controller.abort();
      return Promise.reject(stopped);
    });
    await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect((await read()).connections).toEqual({
      observedAt: null,
      error: "connection sampling failed",
      peers: [],
    });
    expect((await read()).running).toBe(false);
    expect(ports.connections).toHaveBeenCalledOnce();
    expect(ports.probe).not.toHaveBeenCalled();
  });

  it("retains the last successful connection sample and its timestamp when a later sample fails", async () => {
    const parsed = new URL(url);
    const scope = createHash("sha256")
      .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
      .digest("hex");
    const managed = join(owner.stateDir, "swarm-nodes", scope);
    await mkdir(managed, { recursive: true });
    await writeFile(join(managed, "node.json"), "{}");
    const peers: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
      {
        peerId: owner.node!.peerId,
        address: "/ip4/8.8.8.8/tcp/4001",
        transport: "direct",
      },
    ];
    ports.connections
      .mockResolvedValueOnce(peers)
      .mockRejectedValueOnce(new Error("later sampling failed"));
    const controller = new AbortController();
    let observedAt: number | null | undefined;
    const read = async () =>
      JSON.parse(
        await readFile(
          join(owner.stateDir, "swarm-observations", localName(url)),
          "utf8",
        ),
      ) as NetworkingSnapshot;
    vi.mocked(delay)
      .mockImplementationOnce(async () => {
        observedAt = (await read()).connections!.observedAt;
      })
      .mockImplementationOnce(async () => {
        expect((await read()).connections).toEqual({
          observedAt,
          error: "later sampling failed",
          peers,
        });
        controller.abort();
        controller.signal.throwIfAborted();
      });
    await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(observedAt).toEqual(expect.any(Number));
    expect(ports.connections).toHaveBeenCalledTimes(2);
    expect((await read()).connections).toEqual({
      observedAt,
      error: "later sampling failed",
      peers,
    });
  });

  async function daemonObservation() {
    const parsed = new URL(url);
    const scope = createHash("sha256")
      .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
      .digest("hex");
    const managed = join(owner.stateDir, "swarm-nodes", scope);
    await mkdir(managed, { recursive: true });
    await writeFile(join(managed, "node.json"), "{}");
    const path = join(owner.stateDir, "swarm-observations", localName(url));
    return async () =>
      JSON.parse(await readFile(path, "utf8")) as NetworkingSnapshot;
  }

  it.each([undefined, 7])(
    "schedules daemon sync after completion with interval %s, retries failures and closes its isolated Store",
    async (interval) => {
      await daemonObservation();
      const controller = new AbortController();
      if (interval !== undefined) owner.syncInterval = interval;
      const diagnostic = vi.fn();
      owner.diagnostic = diagnostic;
      const start = Date.now();
      let now = start;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const calls: number[] = [];
      let close: MockInstance<SwarmContext["store"]["close"]> | undefined;
      const synchronize = vi.fn((scoped: SwarmContext, target: string) => {
        expect(target).toBe(url);
        expect(scoped.store).not.toBe(owner.store);
        expect(scoped.forceRefresh).toBe(true);
        close ??= vi.spyOn(scoped.store, "close");
        calls.push(now - start);
        now += 5000;
        if (calls.length === 1)
          return Promise.reject(new Error("temporary Skills failure"));
        if (calls.length === 3) controller.abort();
        return Promise.resolve();
      });
      vi.mocked(delay).mockImplementation((milliseconds) => {
        controller.signal.throwIfAborted();
        now += Math.ceil(Number(milliseconds));
        return Promise.resolve();
      });
      try {
        await expect(
          swarmDaemon(owner, controller.signal, synchronize),
        ).rejects.toMatchObject({ name: "AbortError" });
        const period = (interval ?? 60) * 1000 + 5000;
        expect(calls).toEqual([0, period, period * 2]);
        expect(diagnostic).toHaveBeenCalledWith(
          expect.stringContaining("temporary Skills failure"),
        );
        expect(close).toHaveBeenCalledOnce();
        expect(ports.connections.mock.calls.length).toBeGreaterThanOrEqual(3);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("does not synchronize a registered Swarm without an activated managed node", async () => {
    const controller = new AbortController();
    const synchronize = vi.fn<NonNullable<Parameters<typeof swarmDaemon>[2]>>();
    owner.diagnostic = vi.fn();
    vi.mocked(delay).mockImplementationOnce(() => {
      controller.abort();
      controller.signal.throwIfAborted();
      return Promise.resolve();
    });
    await expect(
      swarmDaemon(owner, controller.signal, synchronize),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(synchronize).not.toHaveBeenCalled();
    expect(owner.diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("No existing managed node"),
    );
  });

  it("isolates synchronization failures and Store lifetimes across registered Swarms", async () => {
    const second = await createSwarm(owner, {
      properties: { name: "Second Organization", description: "" },
      alias: "second",
    });
    for (const target of [url, second]) {
      const parsed = new URL(target);
      const scope = createHash("sha256")
        .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
        .digest("hex");
      const managed = join(owner.stateDir, "swarm-nodes", scope);
      await mkdir(managed, { recursive: true });
      await writeFile(join(managed, "node.json"), "{}");
    }
    const controller = new AbortController();
    const stores = new Map<string, SwarmContext["store"]>();
    const closes: MockInstance<SwarmContext["store"]["close"]>[] = [];
    owner.diagnostic = vi.fn();
    const synchronize = vi.fn((scoped: SwarmContext, target: string) => {
      stores.set(target, scoped.store);
      closes.push(vi.spyOn(scoped.store, "close"));
      if (target === url)
        return Promise.reject(new Error("first Swarm sync failed"));
      return Promise.resolve();
    });
    vi.mocked(delay).mockImplementationOnce(() => {
      controller.abort();
      controller.signal.throwIfAborted();
      return Promise.resolve();
    });
    await expect(
      swarmDaemon(owner, controller.signal, synchronize),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect([...stores.keys()].sort()).toEqual([url, second].sort());
    expect(stores.get(url)).not.toBe(stores.get(second));
    for (const close of closes) expect(close).toHaveBeenCalledOnce();
    expect(owner.diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("first Swarm sync failed"),
    );
  });

  it("syncs templates and registry App Bundles from a verified header and reconciles retention", async () => {
    const schemaCid = (
      await encodeSchema({ contentType: "text/plain" })
    ).cid.toString();
    const appCid = await jsonBundle(store, appSchema, {
      name: "Daemon Registry App",
      version: "1.0.0",
      entry: "resources/app.cjs",
    });
    await setSwarmAssociation(owner, url, {
      schemaCid,
      appCid,
      argv: ["%"],
    });
    const header = await swarmHeader(owner, url, true);
    const headerNames = await snapshotNames(header);
    const retained = new Map<string, string[]>();
    const directRetained = new Map<string, string[]>();
    const retain = vi.fn(() => Promise.resolve());
    const confirmRetained = vi.fn(() => Promise.resolve());
    const reconcile = vi.fn((ownerId: string, roots: readonly string[]) => {
      retained.set(ownerId, [...roots]);
      return Promise.resolve(0);
    });
    const retainedStore = {
      supportsRetention: true,
      block: store.block,
      recoverOwner: vi.fn(() => Promise.resolve()),
      retain,
      retainDirect: vi.fn((ownerId: string, roots: readonly string[]) => {
        directRetained.set(ownerId, [...roots]);
        return Promise.resolve();
      }),
      confirmRetained,
      confirmDirectRetained: vi.fn(() => Promise.resolve()),
      reconcile,
    } as unknown as IpfsStore;
    const syncedContext: SwarmContext = { ...owner, store: retainedStore };

    await syncSwarmTemplates(syncedContext, url, header);
    const templateOwner = `daemon-templates:${createHash("sha256").update(url).digest("hex")}`;
    const templateRoots = retained.get(templateOwner) ?? [];
    expect(directRetained.get(templateOwner)).toContain(header.stateCid);
    for (const selector of ["node", "web-app", "check", "bundle-viewer"]) {
      expect(templateRoots).toContain(
        headerNames[`ipab/templates/${selector}`]!.toString(),
      );
    }
    expect(retain).toHaveBeenCalledWith(templateOwner, templateRoots);
    expect(confirmRetained).toHaveBeenCalledWith(templateOwner, templateRoots);

    await syncSwarmRegistry(syncedContext, url, header);
    const registryOwner = `daemon-registry:${createHash("sha256").update(url).digest("hex")}`;
    expect(retained.get(registryOwner)).toEqual([appCid]);
    expect(directRetained.get(registryOwner)).toContain(header.stateCid);
    expect(retain).toHaveBeenCalledWith(registryOwner, [appCid]);

    await removeSwarmAssociation(owner, url, schemaCid);
    const emptyHeader = await swarmHeader(owner, url, true);
    await syncSwarmRegistry(syncedContext, url, emptyHeader);
    expect(retained.get(registryOwner)).toEqual([]);
    expect(reconcile).toHaveBeenLastCalledWith(registryOwner, []);

    const prepare = vi.spyOn(store, "prepare").mockResolvedValue();
    await syncSwarmTemplates(owner, url, header);
    await syncSwarmRegistry(owner, url, header);
    expect(prepare).toHaveBeenCalledWith(appCid);
    prepare.mockRestore();

    const noMetaHeader = {
      ...header,
      snapshot: { v: 2 as const, names: {} },
    };
    await syncSwarmTemplates(syncedContext, url, noMetaHeader);
    await syncSwarmRegistry(syncedContext, url, noMetaHeader);
  });

  it("serializes concurrent multi-Swarm daemon template, registry, and skill retention on one local store", async () => {
    const dataDir = join(root, "daemon-shared-store");
    const header = await swarmHeader(owner, url, true);
    const baseStore = new IpfsStore({ dataDir });
    const sessionContexts: SwarmContext[] = [0, 1, 2, 3].map(() => ({
      ...owner,
      store: baseStore.withLocalSource(store),
    }));
    try {
      await sessionContexts[0]!.store.prepare(header.stateCid);
      await Promise.all(
        sessionContexts.map(async (sessionContext, index) => {
          const swarmUrl = `${url}?swarm=${index}`;
          await syncSwarmTemplates(sessionContext, swarmUrl, header);
          await syncSwarmRegistry(sessionContext, swarmUrl, header);
          await swarmSkills(sessionContext, url, [], `daemon-skills-${index}`);
        }),
      );
      expect(baseStore.pins().length).toBeGreaterThan(0);
      expect(baseStore.directPins()).toContain(header.stateCid);
    } finally {
      await Promise.allSettled([
        ...sessionContexts.map((sessionContext) =>
          sessionContext.store.close(),
        ),
        baseStore.close(),
      ]);
    }
  });

  it("persists jittered Pivot cooldown and continues managing after three failed probes", async () => {
    await joined("pivot");
    const organization = config().value as unknown as Organization;
    const pivot = organization.members[1]!;
    const profile = variables.get(pivot.profileId)!;
    profile.value = {
      ...(profile.value as Record<string, Variable["value"]>),
      pivot: true,
      addresses: [`/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`],
    };
    profile.cid = await valueCid(profile.value);
    const read = await daemonObservation();
    const controller = new AbortController();
    ports.probe.mockRejectedValue(
      new DOMException("Dial timed out", "TimeoutError"),
    );
    const random = vi.spyOn(Math, "random").mockReturnValue(0.123456789);
    let ticks = 0;
    vi.mocked(delay).mockImplementation(async () => {
      ticks++;
      if (ticks < 3) return;
      const snapshot = await read();
      expect(snapshot.running).toBe(true);
      expect(snapshot.error).toBeNull();
      expect(snapshot.pivots[0]).toMatchObject({
        peerId: pivot.peerId,
        failures: 3,
        probe: "failure",
        selected: false,
        error: "Dial timed out",
      });
      expect(Number.isSafeInteger(snapshot.pivots[0]!.retryAt)).toBe(true);
      expect(snapshot.pivots[0]!.retryAt).toBeGreaterThan(snapshot.updatedAt);
      if (ticks === 4) {
        controller.abort();
        controller.signal.throwIfAborted();
      }
    });
    try {
      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        { name: "AbortError" },
      );
      expect(ticks).toBe(4);
      expect(ports.probe).toHaveBeenCalledTimes(3);
      expect((await read()).running).toBe(false);
    } finally {
      random.mockRestore();
    }
  });

  it("retains the successful connection sample and verification time across a control-plane outage", async () => {
    const read = await daemonObservation();
    const controller = new AbortController();
    const peers: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
      {
        peerId: owner.node!.peerId,
        address: "/ip4/8.8.8.8/tcp/4001",
        transport: "direct",
      },
    ];
    ports.connections.mockResolvedValue(peers);
    let before: NetworkingSnapshot | undefined;
    let stale: NetworkingSnapshot | undefined;
    vi.mocked(delay)
      .mockImplementationOnce(async () => {
        before = await read();
        fail = (request) =>
          request.url.endsWith(configId)
            ? Response.json(
                {
                  error: {
                    code: "unavailable",
                    message: "Control plane offline",
                  },
                },
                { status: 503 },
              )
            : undefined;
      })
      .mockImplementationOnce(async () => {
        stale = await read();
        controller.abort();
        controller.signal.throwIfAborted();
      });
    await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(stale!.running).toBe(true);
    expect(stale!.error).toContain("HTTP 503");
    expect(stale!.connections).toEqual(before!.connections);
    expect(stale!.verifiedAt).toBe(before!.verifiedAt);
    const stopped = await read();
    expect(stopped.running).toBe(false);
    expect(stopped.connections!.peers).toEqual(peers);
    expect(stopped.error).toContain("HTTP 503");
    expect(ports.connections).toHaveBeenCalledOnce();
  });

  it("discards another membership binding's connections before sampling and recovers after a failed first sample", async () => {
    const read = await daemonObservation();
    const controller = new AbortController();
    const previous: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
      {
        peerId: owner.node!.peerId,
        address: "/ip4/8.8.8.8/tcp/4001",
        transport: "direct",
      },
    ];
    const recovered: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
      { ...previous[0]!, address: "/ip4/1.1.1.1/tcp/4001" },
    ];
    ports.connections
      .mockResolvedValueOnce(previous)
      .mockRejectedValueOnce(new Error("New binding sampling unavailable"))
      .mockResolvedValueOnce(recovered);
    let initialBinding: string | undefined;
    let changed: NetworkingSnapshot | undefined;
    let current: NetworkingSnapshot | undefined;
    vi.mocked(delay)
      .mockImplementationOnce(async () => {
        initialBinding = (await read()).binding;
        await joined();
      })
      .mockImplementationOnce(async () => {
        changed = await read();
      })
      .mockImplementationOnce(async () => {
        current = await read();
        controller.abort();
        controller.signal.throwIfAborted();
      });
    await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(changed!.binding).not.toBe(initialBinding);
    expect(changed!.error).toBeNull();
    expect(changed!.connections).toEqual({
      observedAt: null,
      error: "New binding sampling unavailable",
      peers: [],
    });
    expect(current!.connections!.observedAt).toEqual(expect.any(Number));
    expect(current!.connections!.error).toBeNull();
    expect(current!.connections!.peers).toEqual(recovered);
    expect(ports.connections).toHaveBeenCalledTimes(3);
    expect((await read()).connections!.peers).toEqual(recovered);
  });

  it("redacts failed probes, retains approved pivots through profile failure and drains cancelled connection sampling", async () => {
    await joined("pivot");
    const organization = config().value as unknown as Organization;
    const pivot = organization.members[1]!;
    const profile = variables.get(pivot.profileId)!;
    const address = `/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`;
    profile.value = {
      ...(profile.value as Record<string, Variable["value"]>),
      pivot: true,
      addresses: [address],
    };
    profile.cid = await valueCid(profile.value);
    const read = await daemonObservation();
    const controller = new AbortController();
    const secret = (await saved(owner)).secret as { swarmKey: string };
    const secrets = [
      secret.swarmKey,
      owner.node!.auth,
      ports.identities.get("owner")!.privateKey,
    ];
    ports.probe
      .mockRejectedValueOnce(new Error(`Dial failed: ${secrets.join(" ")}`))
      .mockResolvedValueOnce(true);
    const peers: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
      { peerId: pivot.peerId, address, transport: "direct" },
    ];
    ports.connections
      .mockResolvedValueOnce(peers)
      .mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(controller.signal.reason as Error);
      });
    let failed: NetworkingSnapshot | undefined;
    vi.mocked(delay).mockImplementationOnce(async () => {
      failed = await read();
      fail = (request) =>
        request.url.endsWith(pivot.profileId)
          ? Response.json(
              { error: { code: "unavailable", message: "Profile offline" } },
              { status: 503 },
            )
          : undefined;
    });
    await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(failed!.pivots[0]).toMatchObject({
      peerId: pivot.peerId,
      probe: "failure",
      failures: 1,
      error: "Dial failed: [redacted] [redacted] [redacted]",
    });
    for (const value of secrets)
      expect(JSON.stringify(failed)).not.toContain(value);
    const stopped = await read();
    expect(stopped.running).toBe(false);
    expect(stopped.error).toContain(`Profile ${pivot.peerId}:`);
    expect(stopped.error).toContain("HTTP 503");
    expect(stopped.pivots[0]).toMatchObject({
      peerId: pivot.peerId,
      addresses: [address],
      selected: true,
      probe: "success",
      failures: 0,
      error: null,
    });
    expect(stopped.connections).toEqual({
      observedAt: failed!.connections!.observedAt,
      error: null,
      peers,
    });
    expect(ports.probe).toHaveBeenCalledTimes(2);
    expect(ports.connections).toHaveBeenCalledTimes(2);
  });

  it("fits 256 members with maximum organization text and bootstrap into 64 KiB, skips approval reads, and bounds profile reads", async () => {
    const path = await request();
    const original = config().value as Record<string, unknown>;
    const identity = ports.identities.get("owner")!;
    const scopeId = original.scopeId as string,
      headId = original.headId as string;
    const api = new ScopeClient({
      service: "https://scope.example",
      fetch: owner.fetch!,
      signer: identity,
    });
    const entries = structuredClone(
      (variables.get(configId)!.value as Record<string, unknown>).members,
    ) as {
      publicKey: string;
      role: "ordinary" | "pivot";
      profileId: string;
      approvalId: string | null;
    }[];
    const approvalIds = new Set<string>();
    const ownerPeer = ports.nodes.get(owner.stateDir)!.node.peerId;
    const { peerId } =
      await vi.importActual<typeof KuboModule>("../src/kubo.js");
    for (let index = 0; index < 254; index++) {
      const keys = await generateKeyPair();
      const profile = await api.create(
        scopeId,
        { name: "Member", addresses: [], updatedAt: new Date().toISOString() },
        uniqueId(),
      );
      const certificate = await issueScopeCertificate(
        {
          v: 1,
          service: "https://scope.example",
          scopeId,
          subject: keys.publicRaw,
          write: [profile.id],
        },
        await importPrivateKeyPkcs8(identity.privateKey),
      );
      const approval = sealApprovalV2(
        {
          configUrl: url,
          owner: identity.publicKey,
          member: keys.publicRaw,
          role: "ordinary",
          profileId: profile.id,
          headId,
          epoch: 1,
        },
        { certificate, swarmKey: "1".repeat(64) },
        identity,
      );
      const record = await api.create(scopeId, approval, uniqueId());
      approvalIds.add(record.id);
      entries.push({
        publicKey: keys.publicRaw,
        role: "ordinary",
        profileId: profile.id,
        approvalId: record.id,
      });
    }
    const directory = {
      ...original,
      v: 3,
      name: "名".repeat(256),
      description: "述".repeat(2048),
      bootstrap: Array.from(
        { length: 64 },
        () => `/ip4/192.168.1.254/tcp/65535/p2p/${ownerPeer}`,
      ),
      members: entries,
    };
    await api.write(
      scopeId,
      configId,
      directory,
      variables.get(configId)!.cid,
      uniqueId(),
    );
    await approveMembership(owner, path);
    const value = variables.get(configId)!.value as Record<string, unknown>;
    const rawMembers = value.members as {
      publicKey: string;
      role: "ordinary" | "pivot";
      profileId: string;
      approvalId: string | null;
    }[];
    expect(value.v).toBe(3);
    expect(rawMembers.length).toBe(256);
    expect(Object.keys(rawMembers[0]!).sort().join()).toBe(
      "approvalId,profileId,publicKey,role",
    );
    expect(rawMembers[0]!.approvalId).toBeNull();
    const joinedApprovalId = rawMembers.at(-1)!.approvalId!;
    expect(typeof joinedApprovalId).toBe("string");
    approvalIds.add(joinedApprovalId);
    expect(
      Object.keys(
        variables.get(joinedApprovalId)!.value as Record<string, unknown>,
      )
        .sort()
        .join(),
    ).toBe("ciphertext,v");
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(65536);
    expect(dagCbor.encode(value).length).toBeLessThanOrEqual(65536);
    await expect(valueCid(value)).resolves.toBe(variables.get(configId)!.cid);
    let active = 0,
      maximum = 0;
    const approvalReads: string[] = [];
    const fetcher = owner.fetch!;
    owner.fetch = async (input, init) => {
      const target =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const resourceId = target.split("/").at(-1) ?? "";
      if (approvalIds.has(resourceId)) approvalReads.push(resourceId);
      active++;
      maximum = Math.max(maximum, active);
      try {
        return await fetcher(input, init);
      } finally {
        active--;
      }
    };
    expect((await swarmHeader(owner, url, true)).config.members.length).toBe(
      256,
    );
    expect((await swarmMembers(owner, url, true)).members.length).toBe(256);
    expect(approvalReads).toEqual([]);
    expect(maximum).toBeLessThanOrEqual(16);
    const extraKeys = await generateKeyPair();
    const extraState = join(root, "extra");
    await mkdir(extraState);
    ports.identities.set(extraState, {
      publicKey: extraKeys.publicRaw,
      privateKey: extraKeys.privatePkcs8,
    });
    ports.nodes.set(extraState, {
      node: {
        ...ports.nodes.get(member.stateDir)!.node,
        repo: join(extraState, "repo"),
        peerId: peerId(extraKeys.publicRaw),
      },
      key: extraKeys,
    });
    const extra: SwarmContext = {
      ...member,
      stateDir: extraState,
      env: { HOME: extraState },
      state: new State(extraState),
    };
    delete extra.identity;
    delete extra.node;
    const extraPath = join(root, "extra-request.json");
    await requestMembership(extra, url, {
      output: extraPath,
    });
    await expect(approveMembership(owner, extraPath)).rejects.toThrow(
      "member limit is 256",
    );
    expect(
      (
        (variables.get(configId)!.value as Record<string, unknown>)
          .members as unknown[]
      ).length,
    ).toBe(256);
    const overflow = {
      ...value,
      members: [
        ...(value.members as unknown[]),
        {
          publicKey: (await generateKeyPair()).publicRaw,
          role: "ordinary",
          profileId: uniqueResourceId(),
          approvalId: uniqueResourceId(),
        },
      ],
    };
    await api.write(
      scopeId,
      configId,
      overflow,
      variables.get(configId)!.cid,
      uniqueId(),
    );
    await expect(sharedSwarmStatus(owner, url)).rejects.toThrow(
      "Invalid Scope organization configuration",
    );
  }, 20000);
  it("upgrades existing Config v1 and v2 to Config v3 + pure Approval Variables without replacing configUrl or HEAD", async () => {
    const previous = config().value as Record<string, unknown>;
    const { peerId } =
      await vi.importActual<typeof KuboModule>("../src/kubo.js");
    const ownerEntry = (
      previous.members as {
        publicKey: string;
        profileId: string;
      }[]
    )[0]!;
    const ownerInline = {
      publicKey: ownerEntry.publicKey,
      encryptionKey: encryptionIdentity().publicKey,
      peerId: peerId(ownerEntry.publicKey),
      profileId: ownerEntry.profileId,
      requestId: uniqueId(),
      approval: null,
    };
    await changeConfig({ ...previous, v: 1, members: [ownerInline] });
    const path = await request();
    await approveMembership(owner, path);
    const upgradedFromV1 = variables.get(configId)!.value as {
      v: number;
      headId: string;
      scopeId: string;
      members: {
        publicKey: string;
        profileId: string;
        approvalId: string | null;
      }[];
    };
    expect(upgradedFromV1.v).toBe(3);
    expect(upgradedFromV1.headId).toBe(previous.headId);
    expect(upgradedFromV1.members.length).toBe(2);
    expect(upgradedFromV1.members[0]!.approvalId).toBeNull();
    expect(typeof upgradedFromV1.members[1]!.approvalId).toBe("string");
    expect((await swarmHeader(member, url, true)).config.members.length).toBe(
      2,
    );

    // Now simulate a Config v2 Swarm (with Member Variables) and verify read-only compatibility + migration to v3.
    const ownerIdentity = ports.identities.get("owner")!;
    const memberEncryption = encryptionIdentity();
    const memberRequestId = uniqueId();
    const memberPeer = peerId(upgradedFromV1.members[1]!.publicKey);
    const legacyCert = await issueScopeCertificate(
      {
        v: 1,
        service: "https://scope.example",
        scopeId: upgradedFromV1.scopeId,
        subject: upgradedFromV1.members[1]!.publicKey,
        write: [upgradedFromV1.headId, upgradedFromV1.members[1]!.profileId],
      },
      await importPrivateKeyPkcs8(ownerIdentity.privateKey),
    );
    const legacyApproval = await sealApproval(
      {
        configUrl: url,
        scopeId: upgradedFromV1.scopeId,
        owner: ownerIdentity.publicKey,
        member: upgradedFromV1.members[1]!.publicKey,
        requestId: memberRequestId,
        peerId: memberPeer,
        profileId: upgradedFromV1.members[1]!.profileId,
        headId: upgradedFromV1.headId,
        epoch: 1,
        encryptionKey: memberEncryption.publicKey,
      },
      { certificate: legacyCert, swarmKey: "2".repeat(64) },
      ownerIdentity,
    );
    const ownerMemberId = uniqueResourceId();
    const memberMemberId = uniqueResourceId();
    const ownerMemberVal = ownerInline;
    const memberMemberVal = {
      publicKey: upgradedFromV1.members[1]!.publicKey,
      encryptionKey: memberEncryption.publicKey,
      peerId: memberPeer,
      profileId: upgradedFromV1.members[1]!.profileId,
      requestId: memberRequestId,
      approval: legacyApproval,
    };
    variables.set(ownerMemberId, {
      id: ownerMemberId,
      value: ownerMemberVal,
      cid: await valueCid(ownerMemberVal),
      status: "writable",
    });
    variables.set(memberMemberId, {
      id: memberMemberId,
      value: memberMemberVal as unknown as Variable["value"],
      cid: await valueCid(memberMemberVal),
      status: "writable",
    });
    const v2Config = {
      ...upgradedFromV1,
      v: 2,
      members: [
        { publicKey: ownerEntry.publicKey, memberId: ownerMemberId },
        {
          publicKey: upgradedFromV1.members[1]!.publicKey,
          memberId: memberMemberId,
        },
      ],
    };
    const configResource = variables.get(configId)!;
    configResource.value = v2Config;
    configResource.cid = await valueCid(v2Config);
    expect((await swarmMembers(member, url, true)).members.length).toBe(2);
    await approveMembership(owner, path, { again: true });
    const upgradedFromV2 = variables.get(configId)!.value as {
      v: number;
      headId: string;
      members: { approvalId: string | null }[];
    };
    expect(upgradedFromV2.v).toBe(3);
    expect(upgradedFromV2.headId).toBe(previous.headId);
    expect(upgradedFromV2.members[0]!.approvalId).toBeNull();
    expect(typeof upgradedFromV2.members[1]!.approvalId).toBe("string");
    expect(variables.get(ownerMemberId)!.status).toBe("deleted");
    expect(variables.get(memberMemberId)!.status).toBe("deleted");
    expect((await swarmHeader(member, url, true)).config.members.length).toBe(
      2,
    );
  });
  it("uses 2N+1 live Variables, never reads other members' Approval Variables during inspection/daemon, and re-unseals only on epoch change", async () => {
    const liveCount = () =>
      [...variables.values()].filter((item) => item.status !== "deleted")
        .length;
    // Newly created 1-member (Owner-only) Swarm: 1 Config + 1 HEAD + 1 Profile + 0 Approval = 3
    expect(liveCount()).toBe(3);
    const rawInitial = variables.get(configId)!.value as {
      v: number;
      members: { approvalId: string | null }[];
    };
    expect(rawInitial.v).toBe(3);
    expect(rawInitial.members[0]!.approvalId).toBeNull();

    // Add member (N = 2 -> 2*2 + 1 = 5 live Variables)
    await joined();
    expect(liveCount()).toBe(5);

    // Add a third member (N = 3 -> 2*3 + 1 = 7 live Variables)
    const { peerId } =
      await vi.importActual<typeof KuboModule>("../src/kubo.js");
    const thirdKeys = await generateKeyPair();
    const thirdState = join(root, "third");
    await mkdir(thirdState);
    ports.identities.set(thirdState, {
      publicKey: thirdKeys.publicRaw,
      privateKey: thirdKeys.privatePkcs8,
    });
    ports.nodes.set(thirdState, {
      node: {
        ...ports.nodes.get(member.stateDir)!.node,
        repo: join(thirdState, "repo"),
        peerId: peerId(thirdKeys.publicRaw),
      },
      key: thirdKeys,
    });
    const third: SwarmContext = {
      ...member,
      stateDir: thirdState,
      env: { HOME: thirdState },
      state: new State(thirdState),
    };
    delete third.identity;
    delete third.node;
    third.state!.registerSwarm(url, "work");
    const thirdReqPath = join(root, "third-request.json");
    await requestMembership(third, url, { output: thirdReqPath });
    await approveMembership(owner, thirdReqPath);
    await swarmHeader(third, url, true);
    expect(liveCount()).toBe(7);

    const rawConfig = variables.get(configId)!.value as {
      members: { publicKey: string; approvalId: string | null }[];
    };
    const memberApprovalId = rawConfig.members.find(
      (item) => item.publicKey === ports.identities.get("member")!.publicKey,
    )!.approvalId!;
    const thirdApprovalId = rawConfig.members.find(
      (item) => item.publicKey === thirdKeys.publicRaw,
    )!.approvalId!;

    // Track Approval Variable reads for member: steady-state inspection, status, and header must make 0 approval reads.
    const memberApprovalReads: string[] = [];
    const baseMemberFetch = member.fetch!;
    member.fetch = async (input, init) => {
      const target =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const resourceId = target.split("/").at(-1) ?? "";
      if (resourceId === memberApprovalId || resourceId === thirdApprovalId)
        memberApprovalReads.push(resourceId);
      return baseMemberFetch(input, init);
    };
    await swarmMembers(member, url, true);
    await inspectSwarmStatus(member, url, true);
    await swarmHeader(member, url, true);
    const memberScope = createHash("sha256")
      .update(`https://scope.example/v1/${url.split("/").at(-2)!}`)
      .digest("hex");
    await mkdir(join(member.stateDir, "swarm-nodes", memberScope), {
      recursive: true,
    });
    await writeFile(
      join(member.stateDir, "swarm-nodes", memberScope, "node.json"),
      JSON.stringify({
        v: 1,
        scope: memberScope,
        peerId: member.node!.peerId,
        epoch: 1,
      }),
    );
    const daemonStop = new AbortController();
    await expect(
      swarmDaemon(member, daemonStop.signal, () => {
        daemonStop.abort();
        return Promise.resolve();
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(memberApprovalReads).toEqual([]);

    // Remove third member -> epoch rotates from 1 to 2; live Variables drop back to 2*2 + 1 = 5.
    await removeMember(owner, url, thirdKeys.publicRaw);
    expect(liveCount()).toBe(5);
    expect(variables.get(thirdApprovalId)!.status).toBe("deleted");
    expect(variables.get(memberApprovalId)!.status).toBe("deleted");

    const rotatedConfig = variables.get(configId)!.value as {
      v: number;
      epoch: number;
      members: { publicKey: string; approvalId: string | null }[];
    };
    expect(rotatedConfig.v).toBe(3);
    expect(rotatedConfig.epoch).toBe(2);
    const newMemberApprovalId = rotatedConfig.members.find(
      (item) => item.publicKey === ports.identities.get("member")!.publicKey,
    )!.approvalId!;
    expect(newMemberApprovalId).not.toBe(memberApprovalId);

    // On epoch change, member reads ONLY its own new Approval Variable once, then 0 times on subsequent steady-state refresh.
    const rotatedReads: string[] = [];
    member.fetch = async (input, init) => {
      const target =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const resourceId = target.split("/").at(-1) ?? "";
      if (
        resourceId === newMemberApprovalId ||
        resourceId === memberApprovalId ||
        resourceId === thirdApprovalId
      )
        rotatedReads.push(resourceId);
      return baseMemberFetch(input, init);
    };
    expect((await swarmHeader(member, url, true)).config.epoch).toBe(2);
    expect(rotatedReads).toEqual([newMemberApprovalId]);
    rotatedReads.length = 0;
    expect((await swarmHeader(member, url, true)).config.epoch).toBe(2);
    expect(rotatedReads).toEqual([]);
    third.state!.close();
  });
  it("seeds a valid root State Bundle and keeps its configuration authoritative across ordinary ipab publication and registry writes", async () => {
    const initial = await swarmHeader(owner, url, true);
    const initialNames = await snapshotNames(initial);
    const bundle = await openBundle(CID.parse(initial.stateCid), {
      shallow: true,
      resolveCid: (cid) => store.block.get(cid.toString()),
    });
    expect(bundle.schemaKey).toBe(swarmRootSchema.cid.toString());
    expect(
      JSON.parse(
        new TextDecoder().decode(
          Buffer.concat(
            await (async () => {
              const chunks: Uint8Array[] = [];
              const reader = (
                await bundle.readFile(bundle.manifest.entry)
              ).getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
              }
              return chunks;
            })(),
          ),
        ),
      ),
    ).toMatchObject({
      v: 7,
      configUrl: url,
    });
    expect(initialNames.ipab).toBeUndefined();
    expect(await swarmMeta(owner, initial)).toEqual({
      templatePath: "ipab/templates",
      registryPath: "ipab/registry",
      skillPath: "ipab/skills",
    });
    const seeded = ["node", "web-app", "check", "bundle-viewer"].map((name) =>
      initialNames[`ipab/templates/${name}`]!.toString(),
    );
    const closure = await frozenPublicationClosure(store, initial.head.root);
    expect(closure).toEqual(expect.arrayContaining(seeded));
    await pinNameSubscription(owner, initial.stateCid);
    expect(vi.mocked(pinModule.pinCid).mock.lastCall?.[3]).toEqual(
      expect.arrayContaining([initial.stateCid, ...seeded]),
    );
    expect(closure).toContain(initialNames["ipab/skills/ipab"]!.toString());
    expect(await resolveTemplateSelector(owner, "node", url)).toBe(seeded[0]);
    const metaCid = await jsonBundle(store, swarmMetaType, {
      templatePath: "custom/templates",
      registryPath: "custom/apps",
      skillPath: "custom/skills",
    });
    await publish(owner, seeded[0]!, {
      swarm: url,
      name: "ipab/templates/custom/node",
      snapshot: true,
    });
    const schemaCid = (
      await encodeSchema({ contentType: "application/json" })
    ).cid.toString();
    const appCid = await jsonBundle(store, appSchema, {
      name: "Reader",
      version: "1.0.0",
      entry: "resources/app.cjs",
    });
    expect(
      await publish(owner, appCid, {
        swarm: url,
        name: `ipab/registry/${schemaCid}`,
      }),
    ).toBe(appCid);
    expect(
      await publish(owner, metaCid, {
        swarm: url,
        name: "notes/custom-meta",
      }),
    ).toBe(metaCid);
    expect(await resolveTemplateSelector(owner, "node", url)).toBe(seeded[0]);
    expect(await swarmAssociation(owner, url, schemaCid)).toEqual({
      schemaCid,
      appCid,
      argv: ["%"],
    });
    const next = await swarmHeader(owner, url, true);
    const nextNames = await snapshotNames(next);
    expect(next.snapshot.stateBundle?.configUrl).toBe(url);
    expect(nextNames["notes/custom-meta"]!.toString()).toBe(metaCid);
    expect(nextNames["ipab/templates/node"]!.toString()).toBe(seeded[0]);
    expect(next.snapshot.registrations).toBeUndefined();
    expect(ports.provide.mock.lastCall?.[1]).toEqual(
      expect.arrayContaining([next.head.root, metaCid]),
    );
    expect(await swarmMeta(owner, next)).toEqual(
      initial.snapshot.stateBundle!.meta,
    );
    expect(next.snapshot.stateBundle!.cid).toBe(next.stateCid);
    await removeSwarmAssociation(owner, url, schemaCid);
    expect(await swarmMeta(owner, await swarmHeader(owner, url, true))).toEqual(
      initial.snapshot.stateBundle!.meta,
    );
  });
  it.each(["publish", "register", "remove-template"] as const)(
    "writes a current-only Publication when %s follows a legacy HEAD with unavailable history",
    async (operation) => {
      const initial = await swarmHeader(owner, url, true);
      const template = (await snapshotNames(initial))[
        "ipab/templates/node"
      ]!.toString();
      const removable = await setSwarmTemplate(
        owner,
        url,
        "temporary",
        template,
      );
      const before = await swarmHeader(owner, url, true);
      await changeState({
        v: 2,
        names: await snapshotNames(before),
        stateBundle: {
          cid: before.stateCid,
          meta: before.snapshot.stateBundle!.meta,
          configUrl: url,
        },
      });
      const legacy = await swarmHeader(owner, url, true);
      expect(
        dagCbor
          .decode<{ previous: CID }>(await store.block.get(legacy.head.root))
          .previous.toString(),
      ).toBe(before.head.root);
      const app = await jsonBundle(store, appSchema, {
        name: "Reader",
        version: "1.0.0",
        entry: "resources/app.cjs",
      });
      const schemaCid = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      const read = store.block.get.bind(store.block);
      const get = vi
        .spyOn(store.block, "get")
        .mockImplementation((cid, options) => {
          if (cid === before.head.root)
            return Promise.reject(new Error("Legacy publication unavailable"));
          return read(cid, options);
        });
      ports.provide.mockImplementationOnce(async (store, roots) => {
        await contentCar(store, roots);
      });
      try {
        if (operation === "publish")
          await publish(owner, app, { swarm: url, name: "apps/reader" });
        else if (operation === "register")
          await setSwarmAssociation(owner, url, {
            schemaCid,
            appCid: app,
            argv: ["%"],
          });
        else
          await removeSwarmTemplate(
            owner,
            url,
            "temporary",
            removable.targetCid,
          );
        const latest = await swarmHeader(owner, url, true);
        expect(dagCbor.decode(await read(latest.head.root))).toEqual({
          v: 1,
          state: CID.parse(latest.stateCid),
          writer: ports.identities.get("owner")!.publicKey,
        });
        expect(latest.snapshot.stateBundle?.configUrl).toBe(url);
        expect(latest.snapshot.names["ipab/templates/node"]!.toString()).toBe(
          template,
        );
        expect(get.mock.calls.some(([cid]) => cid === before.head.root)).toBe(
          false,
        );
        const provided = ports.provide.mock.lastCall![1];
        expect(provided).not.toContain(legacy.head.root);
        expect(provided).not.toContain(before.head.root);
      } finally {
        get.mockRestore();
      }
    },
  );
  it.each(
    [legacySwarmStateType, previousSwarmStateType, swarmStateType].flatMap(
      (stateType, index) =>
        (
          ["publish", "register", "remove-registry", "remove-template"] as const
        ).map((operation) => ({ stateType, index, operation })),
    ),
  )(
    "$operation ignores unavailable unrelated Names during CAS retries (State type $index)",
    async ({ stateType, operation }) => {
      const initial = await swarmHeader(owner, url, true);
      const unavailable = await jsonBundle(
        store,
        { contentType: "application/json" },
        { offline: true },
      );
      const source = await jsonBundle(
        store,
        { contentType: "application/json" },
        { source: true },
      );
      const app = await jsonBundle(store, appSchema, {
        name: "Reader",
        version: "1.0.0",
        entry: "resources/app.cjs",
        source: { cid: source },
      });
      const schemaCid = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      const registryName = `ipab/registry/${schemaCid}`;
      const templateName = "ipab/templates/unavailable";
      const snapshot = {
        ...initial.snapshot,
        names: {
          ...initial.snapshot.names,
          unrelated: CID.parse(unavailable),
          ...(operation === "remove-registry"
            ? { [registryName]: CID.parse(unavailable) }
            : {}),
          ...(operation === "remove-template"
            ? { [templateName]: CID.parse(unavailable) }
            : {}),
        },
        stateBundle: {
          cid: "",
          meta: {
            templatePath: "ipab/templates",
            registryPath: "ipab/registry",
            ...(stateType === legacySwarmStateType
              ? {}
              : { skillPath: "ipab/skills" }),
          },
          ...(stateType === swarmStateType ? { configUrl: url } : {}),
        },
      };
      await changeState(snapshot);
      const read = store.block.get.bind(store.block);
      const get = vi
        .spyOn(store.block, "get")
        .mockImplementation((cid, options) =>
          cid === unavailable
            ? Promise.reject(new Error("Unrelated content is offline"))
            : read(cid, options),
        );
      ports.provide.mockClear();
      let raced = false;
      ports.provide.mockImplementation(
        async (
          store,
          roots,
          _endpoint,
          _fetch,
          _auth,
          retainedRoots = roots,
        ) => {
          await contentCar(store, roots);
          await contentCar(store, retainedRoots);
          if (!raced) {
            raced = true;
            await changeState({
              ...snapshot,
              names: { ...snapshot.names, concurrent: CID.parse(unavailable) },
            });
          }
        },
      );
      if (operation === "publish")
        await publish(owner, app, { swarm: url, name: "apps/reader" });
      else if (operation === "register")
        await setSwarmAssociation(owner, url, {
          schemaCid,
          appCid: app,
          argv: ["%"],
        });
      else if (operation === "remove-registry")
        await removeSwarmAssociation(owner, url, schemaCid);
      else await removeSwarmTemplate(owner, url, "unavailable", unavailable);
      const latest = await swarmHeader(owner, url, true);
      expect(ports.provide).toHaveBeenCalledTimes(2);
      expect(latest.snapshot.names.unrelated?.toString()).toBe(unavailable);
      expect(latest.snapshot.names.concurrent?.toString()).toBe(unavailable);
      expect(
        latest.snapshot.names[
          operation === "publish"
            ? "apps/reader"
            : operation === "remove-template"
              ? templateName
              : registryName
        ]?.toString(),
      ).toBe(
        operation === "publish" || operation === "register" ? app : undefined,
      );
      expect(get.mock.calls.some(([cid]) => cid === unavailable)).toBe(false);
      expect(ports.provide.mock.lastCall![1]).toEqual(
        operation === "publish" || operation === "register"
          ? expect.arrayContaining([latest.head.root, app, source])
          : [latest.head.root],
      );
    },
  );
  it("keeps Artifact version history while excluding superseded Publications from the current closure", async () => {
    const first = await jsonBundle(
      store,
      { contentType: "application/json" },
      { version: 1 },
    );
    const baseline = await publish(owner, first, {
      swarm: url,
      name: "notes/versioned",
    });
    const before = await swarmHeader(owner, url, true);
    const second = await jsonBundle(
      store,
      { contentType: "application/json" },
      { version: 2 },
    );
    const target = await publish(owner, second, {
      swarm: url,
      name: "notes/versioned",
      expect: baseline,
    });
    expect(await typedJson(store, target, artifactType)).toMatchObject({
      value: second,
      previous: baseline,
    });
    const latest = await swarmHeader(owner, url, true);
    const closure = await frozenPublicationClosure(store, latest.head.root);
    expect(closure).toEqual(
      expect.arrayContaining([target, second, baseline, first]),
    );
    expect(closure).not.toContain(before.head.root);
    expect(closure).not.toContain(before.stateCid);
  });
  it("manages nested templates with Artifact targets, exact conflicts and Name-only removal", async () => {
    const initial = await swarmHeader(owner, url, true);
    const content = (await snapshotNames(initial))[
      "ipab/templates/node"
    ]!.toString();
    const item = await setSwarmTemplate(owner, url, "team/node", content);
    expect(item).toMatchObject({
      swarm: url,
      templatePath: "ipab/templates",
      selector: "team/node",
      name: "ipab/templates/team/node",
      templateCid: content,
      parameters: { name: { type: "string", required: true } },
    });
    expect(item.targetCid).not.toBe(content);
    expect(
      (await swarmTemplates(owner, url)).map((item) => item.selector),
    ).toContain("team/node");
    expect(await swarmTemplates(owner, url, "team/node")).toEqual([
      { ...item, metaCid: (await swarmHeader(owner, url)).stateCid },
    ]);
    await expect(
      setSwarmTemplate(owner, url, "team/node", content),
    ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
    await expect(
      setSwarmTemplate(owner, url, "team/node", content, content),
    ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
    const next = await setSwarmTemplate(
      owner,
      url,
      "team/node",
      content,
      item.targetCid,
    );
    await expect(
      removeSwarmTemplate(owner, url, "team/node", item.targetCid),
    ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
    const unpin = vi.spyOn(store, "unpin");
    const removed = await removeSwarmTemplate(
      owner,
      url,
      "team/node",
      next.targetCid,
    );
    expect(removed.targetCid).toBe(next.targetCid);
    expect(unpin).not.toHaveBeenCalled();
    expect(
      (await swarmHeader(owner, url, true)).snapshot.names[removed.name],
    ).toBeUndefined();
    const closure = await frozenPublicationClosure(
      store,
      (await swarmHeader(owner, url)).head.root,
    );
    expect(closure).toContain(content);
    expect(closure).not.toContain(item.targetCid);
    expect(closure).not.toContain(next.targetCid);
    expect(await store.block.get(item.targetCid)).toBeInstanceOf(Uint8Array);
    expect(await store.block.get(next.targetCid)).toBeInstanceOf(Uint8Array);
    await expect(
      removeSwarmTemplate(owner, url, "team/node", next.targetCid),
    ).rejects.toThrow("missing");
    await expect(swarmTemplates(owner, url, "team/node")).rejects.toThrow(
      "not found",
    );
    await expect(
      setSwarmTemplate(owner, url, "x".repeat(250), content),
    ).rejects.toThrow("Name");
  });
  it("reads custom template paths and Names from a coherent cached snapshot, refreshing missing and forced reads", async () => {
    await joined();
    const original = (await swarmTemplates(member, url, "node"))[0]!;
    const initial = await swarmHeader(owner, url, true);
    await changeState({
      ...initial.snapshot,
      stateBundle: {
        cid: initial.stateCid,
        meta: {
          templatePath: "custom/templates",
          registryPath: "custom/apps",
        },
      },
    });
    const custom = await setSwarmTemplate(
      owner,
      url,
      "node",
      original.templateCid,
    );
    const fetcher = member.fetch!;
    member.fetch = vi.fn(() =>
      Promise.reject(new Error("unexpected network read")),
    );
    expect((await swarmTemplates(member, url, "node"))[0]!.name).toBe(
      original.name,
    );
    expect(member.fetch).not.toHaveBeenCalled();
    member.fetch = fetcher;
    member.forceRefresh = true;
    expect((await swarmTemplates(member, url, "node"))[0]).toEqual({
      ...custom,
      metaCid: (await swarmHeader(member, url)).stateCid,
    });
    member.forceRefresh = false;
    const nested = await setSwarmTemplate(
      owner,
      url,
      "team/node",
      original.templateCid,
    );
    expect((await swarmTemplates(member, url, "team/node"))[0]).toEqual({
      ...nested,
      metaCid: (await swarmHeader(member, url)).stateCid,
    });
    expect(
      (await swarmTemplates(member, url)).every((item) =>
        item.name.startsWith("custom/templates/"),
      ),
    ).toBe(true);
  });
  it("rejects exact-type impostors and semantically invalid template parameters without publishing", async () => {
    const { templateSchema } = await import("../src/template-definition.js");
    const badType = await jsonBundle(
      store,
      { contentType: "application/yaml" },
      { version: 1 },
    );
    await expect(
      setSwarmTemplate(owner, url, "wrong", badType),
    ).rejects.toThrow("exact project-template type");
    const badDeclaration = await jsonBundle(store, templateSchema, {
      version: 1,
      root: "project",
      render: { suffix: ".liquid" },
      parameters: {
        name: { type: "string", required: true },
        description: { type: "string", default: "" },
        count: { type: "number", default: "not a number" },
      },
    });
    await expect(
      setSwarmTemplate(owner, url, "wrong", badDeclaration),
    ).rejects.toThrow("must be number");
    expect(
      (await swarmHeader(owner, url, true)).snapshot.names[
        "ipab/templates/wrong"
      ],
    ).toBeUndefined();
  });
  it.each(["set", "remove"] as const)(
    "conflicts instead of writing to an obsolete Meta path when HEAD changes during %s",
    async (operation) => {
      const original = (await swarmTemplates(owner, url, "node"))[0]!;
      const initial = await swarmHeader(owner, url, true);
      const state = await writeSnapshot(store, {
        ...initial.snapshot,
        stateBundle: {
          cid: initial.stateCid,
          meta: {
            templatePath: "moved/templates",
            registryPath: "ipab/registry",
          },
        },
      });
      const bytes = dagCbor.encode({
        v: 1,
        state: CID.parse(state),
        previous: CID.parse(initial.head.root),
      });
      const rootCid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
      await store.put(rootCid, bytes);
      let raced = false;
      const headId = String((config().value as Record<string, unknown>).headId);
      fail = async (request) => {
        if (
          !raced &&
          request.method === "PUT" &&
          request.url.endsWith(`/${headId}`)
        ) {
          raced = true;
          const head = variables.get(headId)!;
          head.value = { root: rootCid.toString() };
          head.cid = await valueCid(head.value);
          return Response.json(
            { error: { code: "cas_conflict", message: "changed Meta" } },
            { status: 412 },
          );
        }
        return undefined;
      };
      const edit =
        operation === "set"
          ? setSwarmTemplate(
              owner,
              url,
              "node",
              original.templateCid,
              original.targetCid,
            )
          : removeSwarmTemplate(owner, url, "node", original.targetCid);
      await expect(edit).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
      expect(raced).toBe(true);
      expect(variables.get(headId)!.value).toEqual({
        root: rootCid.toString(),
      });
    },
  );
  it("retries unrelated HEAD contention with exact template removal checks", async () => {
    const original = (await swarmTemplates(owner, url, "node"))[0]!;
    let writes = 0;
    const headId = String((config().value as Record<string, unknown>).headId);
    fail = (request) => {
      if (
        request.method === "PUT" &&
        request.url.endsWith(`/${headId}`) &&
        writes++ === 0
      )
        return Response.json(
          { error: { code: "cas_conflict", message: "retry" } },
          { status: 412 },
        );
      return undefined;
    };
    await removeSwarmTemplate(owner, url, "node", original.targetCid);
    expect(writes).toBe(2);
  });
  it.each(["set", "remove"] as const)(
    "preserves the template Name when HEAD permissions reject %s",
    async (operation) => {
      const original = (await swarmTemplates(owner, url, "node"))[0]!;
      const headId = String((config().value as Record<string, unknown>).headId);
      fail = (request) =>
        request.method === "PUT" && request.url.endsWith(`/${headId}`)
          ? Response.json(
              {
                error: {
                  code: "forbidden",
                  message: "no HEAD write permission",
                },
              },
              { status: 403 },
            )
          : undefined;
      await expect(
        operation === "set"
          ? setSwarmTemplate(
              owner,
              url,
              "node",
              original.templateCid,
              original.targetCid,
            )
          : removeSwarmTemplate(owner, url, "node", original.targetCid),
      ).rejects.toMatchObject({ code: "HEAD_UNCONFIRMED" });
      expect(
        (await snapshotNames(await swarmHeader(owner, url, true)))[
          original.name
        ]!.toString(),
      ).toBe(original.targetCid);
    },
  );
  it.each([legacySwarmStateType, previousSwarmStateType, swarmStateType])(
    "retains and provides weak Name dependencies when publishing a known State Bundle as ordinary content (%#)",
    async (stateType) => {
      const payload = await jsonBundle(
        store,
        { contentType: "application/json" },
        { detached: true },
      );
      const state = await jsonBundle(store, stateType, {
        v: stateType === swarmStateType ? 6 : 5,
        ...(stateType === swarmStateType ? { configUrl: url } : {}),
        templatePath: "templates",
        registryPath: "registry",
        ...(stateType === legacySwarmStateType ? {} : { skillPath: "skills" }),
        names: { detached: payload },
      });
      await publish(owner, state, {
        swarm: url,
        name: "state-copies/detached",
      });
      expect(vi.mocked(pinModule.pinCid).mock.lastCall?.[3]).toEqual(
        expect.arrayContaining([state, payload]),
      );
      expect(ports.provide.mock.lastCall?.[1]).toEqual(
        expect.arrayContaining([state, payload]),
      );
      const header = await swarmHeader(owner, url, true);
      expect(await frozenPublicationClosure(store, header.head.root)).toEqual(
        expect.arrayContaining([state, payload]),
      );
      expect(
        (
          await openBundle(CID.parse(header.stateCid), {
            shallow: true,
            resolveCid: (cid) => store.block.get(cid.toString()),
          })
        ).schemaKey,
      ).toBe(swarmRootSchema.cid.toString());
      expect(header.snapshot.stateBundle?.meta.skillPath).toBe("ipab/skills");
    },
  );
  it("keeps the previous exact v5 skill-capable root on contextual publication without inventing configUrl", async () => {
    const initial = await swarmHeader(owner, url, true);
    await changeState({
      ...initial.snapshot,
      stateBundle: {
        cid: initial.stateCid,
        meta: initial.snapshot.stateBundle!.meta,
      },
    });
    const content = await jsonBundle(
      store,
      { contentType: "application/json" },
      {},
    );
    await publish(owner, content, {
      swarm: url,
      name: "notes/compat",
      snapshot: true,
    });
    const next = await swarmHeader(owner, url, true);
    const bundle = await openBundle(CID.parse(next.stateCid), {
      resolveCid: (cid) => store.block.get(cid.toString()),
    });
    expect(bundle.schemaKey).toBe(previousSwarmStateSchema.cid.toString());
    expect(
      await typedJson(store, next.stateCid, previousSwarmStateType),
    ).toMatchObject({
      v: 5,
      skillPath: "ipab/skills",
    });
    expect(next.snapshot.stateBundle?.configUrl).toBeUndefined();
  });
  it("rejects cross-Swarm v6 roots in public, active, cached and publication contexts", async () => {
    const initial = await swarmHeader(owner, url, true);
    const other = url.replace(/\/[a-f0-9]{16}$/u, "/1111111111111111");
    const foreign = {
      ...initial.snapshot,
      stateBundle: { ...initial.snapshot.stateBundle!, configUrl: other },
    };
    await expect(writeSnapshot(store, foreign, url)).rejects.toThrow(
      "does not match",
    );
    await expect(changeState(foreign)).rejects.toThrow("does not match");
    await expect(sharedSwarmStatus(owner, url)).rejects.toThrow(
      "does not match",
    );
    await expect(swarmHeader(owner, url, true)).rejects.toThrow(
      "does not match",
    );
    const content = await jsonBundle(
      store,
      { contentType: "application/json" },
      {},
    );
    await expect(
      publish(owner, content, {
        swarm: url,
        name: "notes/foreign",
        snapshot: true,
      }),
    ).rejects.toThrow("does not match");
    const state = owner.state!;
    state.saveSwarmHeader(ports.identities.get("owner")!.publicKey, url, {
      head: initial.head,
      snapshot: Buffer.from(dagCbor.encode(foreign)).toString("base64"),
      stateCid: initial.stateCid,
      verifiedAt: Date.now(),
      headId: initial.config.headId,
      epoch: initial.config.epoch,
    });
    await expect(swarmHeader(owner, url)).rejects.toThrow("does not match");
  });
  it("preserves the older exact v5 root on every ordinary write and rejects Skills without a root-config migration bypass", async () => {
    mockSkillRetention();
    const initial = await swarmHeader(owner, url, true);
    const initialNames = await snapshotNames(initial);
    await changeState({
      v: 2,
      names: initialNames,
      stateBundle: {
        cid: initial.stateCid,
        meta: {
          templatePath: "ipab/templates",
          registryPath: "ipab/registry",
        },
      },
    });
    const legacy = await swarmHeader(owner, url, true);
    expect(
      (
        await openBundle(CID.parse(legacy.stateCid), {
          resolveCid: (cid) => store.block.get(cid.toString()),
        })
      ).schemaKey,
    ).toBe(legacySwarmStateSchema.cid.toString());
    await expect(
      swarmSkills(owner, url, ["ipab"], "test-skills"),
    ).rejects.toThrow("new seeded Swarm");
    const standalone = await jsonBundle(store, swarmMetaType, {
      templatePath: "elsewhere",
      registryPath: "elsewhere/apps",
      skillPath: "elsewhere/skills",
    });
    await publish(owner, standalone, { swarm: url, name: "ipab" });
    expect(await swarmMeta(owner, await swarmHeader(owner, url, true))).toEqual(
      legacy.snapshot.stateBundle!.meta,
    );
    await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
      "Publishing a user Name ipab never overrides",
    );
    const node = initialNames["ipab/templates/node"]!.toString();
    const template = await setSwarmTemplate(owner, url, "compat/node", node);
    await removeSwarmTemplate(owner, url, "compat/node", template.targetCid);
    const type = (
      await encodeSchema({ contentType: "application/json" })
    ).cid.toString();
    const app = await jsonBundle(store, appSchema, {
      name: "Reader",
      version: "1.0.0",
      entry: "resources/app.cjs",
    });
    await setSwarmAssociation(owner, url, {
      schemaCid: type,
      appCid: app,
      argv: ["%"],
    });
    await removeSwarmAssociation(owner, url, type);
    await pinNameSubscription(owner, legacy.stateCid);
    expect(vi.mocked(pinModule.pinCid).mock.lastCall?.[3]).toEqual(
      expect.arrayContaining([
        legacy.stateCid,
        node,
        initialNames["ipab/skills/ipab"]!.toString(),
      ]),
    );
    await publish(owner, legacy.stateCid, { swarm: url, name: "states/old" });
    const next = await swarmHeader(owner, url, true);
    expect(next.snapshot.stateBundle!.meta).toEqual(
      legacy.snapshot.stateBundle!.meta,
    );
    const entry = await typedJson(store, next.stateCid, legacySwarmStateType);
    expect(entry).not.toHaveProperty("skillPath");
    await joined();
    await swarmHeader(member, url);
    const cached = await swarmHeader(member, url);
    expect(cached.source).toBe("cache");
    expect(cached.snapshot.stateBundle!.meta).toEqual(
      legacy.snapshot.stateBundle!.meta,
    );
    await expect(
      swarmSkills(member, url, ["ipab"], "test-skills"),
    ).rejects.toThrow("no in-place root-configuration migration");
  });
  it("discovers exact Skill payloads and frontmatter identities from one selected verified snapshot", async () => {
    const registered = mockSkillRetention();
    const header = await swarmHeader(owner, url, true);
    const cid = (await snapshotNames(header))["ipab/skills/ipab"]!.toString();
    expect(await swarmSkills(owner, url, [], "test-skills")).toEqual([
      { name: "ipab/skills/ipab", cid, identity: "ipab" },
    ]);
    expect(await swarmSkills(owner, url, ["ipab"], "test-skills")).toEqual([
      { name: "ipab/skills/ipab", cid, identity: "ipab" },
    ]);
    expect(registered).toHaveBeenCalledWith(
      "test-skills",
      expect.arrayContaining([cid]),
    );
    await expect(
      swarmSkills(owner, url, ["ipab/skills/missing"], "test-skills"),
    ).rejects.toThrow("not found");
    const fetcher = vi.fn(owner.fetch);
    owner.fetch = fetcher;
    await expect(
      swarmSkills(owner, url, ["missing-identity"], "test-skills"),
    ).rejects.toThrow("missing-identity");
    expect(
      fetcher.mock.calls.some(([input, init]) =>
        new Request(input, init).url.endsWith(`/${header.config.headId}`),
      ),
    ).toBe(true);
  });
  it("keeps the legacy exact Meta working for templates and registry but requires an explicit typed skills migration", async () => {
    mockSkillRetention();
    const header = await swarmHeader(owner, url, true);
    const seededNames = await snapshotNames(header);
    await changeState({ v: 2, names: seededNames });
    const legacy = await jsonBundle(store, legacySwarmMetaType, {
      templatePath: "ipab/templates",
      registryPath: "ipab/registry",
    });
    await publish(owner, legacy, {
      swarm: url,
      name: "ipab",
    });
    expect(await resolveTemplateSelector(owner, "node", url)).toBe(
      seededNames["ipab/templates/node"]!.toString(),
    );
    expect(await swarmRegistrations(owner, url)).toEqual([]);
    await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
      `--expect ${legacy}`,
    );
    const migrated = await jsonBundle(store, swarmMetaType, {
      templatePath: "ipab/templates",
      registryPath: "ipab/registry",
      skillPath: "custom/skills",
    });
    await publish(owner, migrated, {
      swarm: url,
      name: "ipab",
      expect: legacy,
    });
    expect(await swarmSkills(owner, url, [], "test-skills")).toEqual([]);
    const cid = seededNames["ipab/skills/ipab"]!.toString();
    const artifact = await publish(owner, cid, {
      swarm: url,
      name: "custom/skills/ipab",
    });
    expect(artifact).not.toBe(cid);
    expect(
      await swarmSkills(owner, url, ["custom/skills/ipab"], "test-skills"),
    ).toEqual([{ name: "custom/skills/ipab", cid, identity: "ipab" }]);
    expect(await swarmSkills(owner, url, ["ipab"], "test-skills")).toEqual([
      { name: "custom/skills/ipab", cid, identity: "ipab" },
    ]);
  });
  it("rejects duplicate install names, non-Skill types and a non-root SKILL.md without invoking any downloaded content", async () => {
    mockSkillRetention();
    const header = await swarmHeader(owner, url, true);
    const cid = (await snapshotNames(header))["ipab/skills/ipab"]!.toString();
    await publish(owner, cid, { swarm: url, name: "ipab/skills/alias" });
    await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
      "Duplicate Skill",
    );
    const duplicate = (
      await snapshotNames(await swarmHeader(owner, url, true))
    )["ipab/skills/alias"]!.toString();
    const wrong = await jsonBundle(
      store,
      { contentType: "application/json" },
      {},
    );
    await publish(owner, wrong, {
      swarm: url,
      name: "ipab/skills/alias",
      expect: duplicate,
    });
    await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
      "not an exact Skill",
    );
    const markdownFiles = {
      ".bundle.yaml": JSON.stringify({
        title: "Nested Skill",
        entry: "nested/SKILL.md",
        type: ".bundle-type.yaml",
      }),
      ".bundle-type.yaml": JSON.stringify(skillType),
      "nested/SKILL.md":
        "---\nname: nested\ndescription: Invalid entry location\n---\nBody\n",
    };
    const encoded = await encodeBundleCar(
      memoryTree(
        new Map(
          Object.entries(markdownFiles).map(([path, value]) => [
            path,
            new TextEncoder().encode(value),
          ]),
        ),
      ),
    );
    const markdown = encoded.cid.toString();
    try {
      const blocks = await CarBlockIterator.fromIterable(
        streamChunks(encoded.stream),
      );
      for await (const block of blocks) await store.put(block.cid, block.bytes);
    } finally {
      await encoded.close();
    }
    const occupied = (await snapshotNames(await swarmHeader(owner, url, true)))[
      "ipab/skills/alias"
    ]!.toString();
    await publish(owner, markdown, {
      swarm: url,
      name: "ipab/skills/alias",
      expect: occupied,
    });
    await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
      "root SKILL.md",
    );
  });
  it("rejects invalid Meta without breaking ordinary publication or content resolution", async () => {
    const initial = await swarmHeader(owner, url, true);
    await changeState({ v: 2, names: initial.snapshot.names });
    const wrong = await jsonBundle(
      store,
      { contentType: "application/json" },
      { templatePath: "ipab/templates", registryPath: "ipab/registry" },
    );
    await publish(owner, wrong, {
      swarm: url,
      name: "ipab",
    });
    await expect(resolveTemplateSelector(owner, "node", url)).rejects.toThrow(
      "Invalid Swarm Meta",
    );
    await expect(swarmRegistrations(owner, url)).rejects.toThrow(
      "Invalid Swarm Meta",
    );
    const ordinary = await jsonBundle(
      store,
      { contentType: "application/json" },
      { ordinary: true },
    );
    await publish(owner, ordinary, { swarm: url, name: "notes/ordinary" });
    expect(
      (
        await resolveReference(
          owner,
          formatNameReference(url, "notes/ordinary"),
          undefined,
          (value) => value,
        )
      ).cid,
    ).toBe(ordinary);
    await expect(
      swarmMeta(owner, { snapshot: { v: 2, names: {} } }),
    ).rejects.toThrow('Meta Name "ipab" is missing');
  });
  it("shares exact associations with members, preserves Names during CAS retries, and retains registered App sources through removal", async () => {
    await joined();
    const type = {
      contentType: "application/json",
      schema: { type: "object" },
    } as const;
    const schemaCid = (await encodeSchema(type)).cid.toString();
    const source = await jsonBundle(store, type, { source: true });
    const appCid = await jsonBundle(store, appSchema, {
      name: "Reader",
      version: "1.0.0",
      entry: "resources/app.cjs",
      source: { cid: source },
    });
    const named = await jsonBundle(store, type, { named: true });
    const value = { schemaCid, appCid, argv: ["%"] };
    await swarmHeader(member, url);
    ports.provide.mockImplementationOnce(async () => {
      await publish(member, named, {
        swarm: url,
        name: "notes/shared",
        snapshot: true,
      });
    });
    expect(await setSwarmAssociation(owner, url, value)).toEqual(value);
    const header = await swarmHeader(owner, url, true);
    const headerNames = await snapshotNames(header);
    expect(headerNames["notes/shared"]?.toString()).toBe(named);
    expect(header.snapshot.stateBundle?.configUrl).toBe(url);
    expect(headerNames[`ipab/registry/${schemaCid}`]?.toString()).toBe(appCid);
    expect(await swarmAssociation(member, url, schemaCid)).toEqual(value);
    expect(await swarmRegistrations(member, url)).toEqual([value]);
    expect(await frozenPublicationClosure(store, header.head.root)).toEqual(
      expect.arrayContaining([appCid, source, named]),
    );
    const provided = ports.provide.mock.calls.flatMap(([, roots]) => roots);
    expect(provided).toEqual(expect.arrayContaining([appCid, source]));
    await publish(member, named, {
      swarm: url,
      name: "notes/after-registration",
      snapshot: true,
    });
    expect(await swarmRegistrations(member, url)).toEqual([value]);
    const registeredHead = await swarmHeader(owner, url, true);
    const headCid = registeredHead.head.cid;
    await setSwarmAssociation(member, url, value);
    await expect((await pointer(owner, url)).read()).resolves.toHaveProperty(
      "cid",
      headCid,
    );
    await expect(
      setSwarmAssociation(member, url, { ...value, argv: ["--cid", "%"] }),
    ).rejects.toThrow("Custom per-association argv");
    const replacement = await jsonBundle(store, appSchema, {
      name: "Reader next",
      version: "1.0.0",
      entry: "resources/app.cjs",
    });
    await expect(
      setSwarmAssociation(member, url, { ...value, appCid: replacement }),
    ).rejects.toThrow("--replace");
    await setSwarmAssociation(
      member,
      url,
      { ...value, appCid: replacement },
      true,
    );
    expect(await swarmRegistrations(member, url)).toEqual([
      { ...value, appCid: replacement },
    ]);
    await removeSwarmAssociation(member, url, schemaCid);
    expect(await swarmRegistrations(member, url)).toEqual([]);
    await expect(
      removeSwarmAssociation(member, url, schemaCid),
    ).rejects.toThrow("No association");
    const final = await swarmHeader(owner, url, true);
    expect((await snapshotNames(final))["notes/shared"]?.toString()).toBe(
      named,
    );
    const finalClosure = await frozenPublicationClosure(store, final.head.root);
    expect(finalClosure).not.toContain(appCid);
    expect(finalClosure).not.toContain(source);
    expect(await store.block.get(appCid)).toBeInstanceOf(Uint8Array);
    expect(await store.block.get(source)).toBeInstanceOf(Uint8Array);
  });
  it("connects the selected Swarm source before reading an exact App CID and rejects non-App registry targets", async () => {
    const schemaCid = (
      await encodeSchema({ contentType: "application/json" })
    ).cid.toString();
    const appCid = await jsonBundle(store, appSchema, {
      name: "Reader",
      version: "1.0.0",
      entry: "resources/app.cjs",
    });
    delete owner.node;
    const read = store.block.get.bind(store.block);
    const get = vi
      .spyOn(store.block, "get")
      .mockImplementation((cid, options) => {
        if (cid === appCid && !owner.node)
          throw new Error(
            "App is unavailable until its Swarm source is connected.",
          );
        return read(cid, options);
      });
    try {
      const association = { schemaCid, appCid, argv: ["%"] };
      await expect(
        setSwarmAssociation(owner, url, association),
      ).resolves.toEqual(association);
      const nonApp = await jsonBundle(
        store,
        { contentType: "application/json" },
        {},
      );
      await expect(
        setSwarmAssociation(
          owner,
          url,
          { ...association, appCid: nonApp },
          true,
        ),
      ).rejects.toThrow("directly reference an App Bundle CID");
      expect(await swarmAssociation(owner, url, schemaCid)).toEqual(
        association,
      );
    } finally {
      get.mockRestore();
    }
  });
  it("uses coherent cached Meta and Names until forced refresh, and rejects legacy registries explicitly without dropping argv", async () => {
    await joined();
    const warm = await swarmHeader(member, url);
    const warmNames = await snapshotNames(warm);
    const original = warmNames["ipab/templates/node"]!.toString();
    const replacement = warmNames["ipab/templates/web-app"]!.toString();
    await publish(owner, replacement, {
      swarm: url,
      name: "custom/node",
      snapshot: true,
    });
    const before = await swarmHeader(owner, url, true);
    await changeState({
      v: 2,
      names: await snapshotNames(before),
      stateBundle: {
        cid: before.stateCid,
        meta: { templatePath: "custom", registryPath: "custom-registry" },
      },
    });
    expect(await resolveTemplateSelector(member, "node", url)).toBe(original);
    member.forceRefresh = true;
    expect(await resolveTemplateSelector(member, "node", url)).toBe(
      replacement,
    );
    const latest = await swarmHeader(owner, url, true);
    const schemaCid = (
      await encodeSchema({ contentType: "application/json" })
    ).cid.toString();
    const stateCid = await writeSnapshot(store, {
      v: 2,
      names: latest.snapshot.names,
      registrations: {
        [schemaCid]: { appCid: CID.parse(original), argv: ["--cid", "%"] },
      },
    });
    const data = dagCbor.encode({
      v: 1,
      state: CID.parse(stateCid),
      previous: CID.parse(latest.head.root),
    });
    const rootCid = CID.createV1(dagCbor.code, await sha256.digest(data));
    await store.put(rootCid, data);
    await (
      await pointer(owner, url)
    ).write(rootCid.toString(), latest.head.cid, uniqueId());
    owner.forceRefresh = true;
    await expect(swarmRegistrations(owner, url)).rejects.toThrow(
      "per-association argv is unsupported",
    );
    const plain = await jsonBundle(
      store,
      { contentType: "application/json" },
      { readable: true },
    );
    await publish(owner, plain, { swarm: url, name: "notes/legacy" });
    expect(
      (
        await resolveReference(
          owner,
          formatNameReference(url, "notes/legacy"),
          undefined,
          (value) => value,
        )
      ).cid,
    ).toBe(plain);
  });
  it.each([false, true])(
    "does not report a half-seeded creation as successful and replays its exact CAR after resource changes (older root=%s)",
    async (olderRoot) => {
      const directory = credentials(owner);
      const before = new Set(await readdir(directory));
      ports.provide.mockRejectedValueOnce(new Error("seed upload interrupted"));
      await expect(createSwarm(owner, { alias: "recover" })).rejects.toThrow(
        "Swarm creation incomplete",
      );
      const name = (await readdir(directory)).find(
        (name) => name.startsWith("creation-") && !before.has(name),
      )!;
      const record = await saved(owner, name);
      let seed = object(record.seed, "seed");
      if (olderRoot) {
        const current = await swarmHeader(owner, url, true);
        const currentNames = await snapshotNames(current);
        const names = Object.fromEntries(
          Object.entries(currentNames)
            .filter(([name]) => name.startsWith("ipab/templates/"))
            .map(([name, cid]) => [
              name.replace("ipab/templates/", "ipab/template/"),
              cid.toString(),
            ]),
        );
        const state = await jsonBundle(store, legacySwarmStateType, {
          v: 5,
          templatePath: "ipab/template",
          registryPath: "ipab/registry",
          names,
        });
        const data = dagCbor.encode({ v: 1, state: CID.parse(state) });
        const root = CID.createV1(dagCbor.code, await sha256.digest(data));
        await store.put(root, data);
        const roots = await frozenPublicationClosure(store, root.toString());
        seed = {
          root: root.toString(),
          roots,
          car: Buffer.from(await contentCar(store, roots)).toString("base64"),
        };
        record.seed = seed;
        delete record.stateVersion;
        delete record.configReservationCid;
        delete record.configPublished;
        await replace(owner, record, name);
        const head = variables.get(String(record.headId))!;
        head.value = { root: root.toString() };
        head.cid = await valueCid(head.value);
      }
      expect(typeof seed.car).toBe("string");
      const seeds = vi
        .spyOn(templateSources, "seedTemplateSource")
        .mockRejectedValue(new Error("new CLI resources unavailable"))
        .mockClear();
      const skills = vi
        .spyOn(skillSources, "seedSkillSource")
        .mockRejectedValue(new Error("new Skill seed unavailable"))
        .mockClear();
      try {
        const resumed = await createSwarm(owner, {
          resume: name.slice("creation-".length, -".json".length),
          alias: "recover",
        });
        expect(seeds).not.toHaveBeenCalled();
        expect(skills).not.toHaveBeenCalled();
        expect((await (await pointer(owner, resumed)).read()).root).toBe(
          seed.root,
        );
        const restored = await swarmHeader(owner, resumed, true);
        const restoredNames = await snapshotNames(restored);
        expect(Object.keys(restoredNames)).toHaveLength(olderRoot ? 4 : 5);
        expect(restored.snapshot.stateBundle!.cid).toBe(restored.stateCid);
        expect(await swarmMeta(owner, restored)).toEqual({
          templatePath: olderRoot ? "ipab/template" : "ipab/templates",
          registryPath: "ipab/registry",
          ...(olderRoot ? {} : { skillPath: "ipab/skills" }),
        });
        expect(await resolveTemplateSelector(owner, "node", resumed)).toBe(
          restoredNames[
            olderRoot ? "ipab/template/node" : "ipab/templates/node"
          ]!.toString(),
        );
      } finally {
        seeds.mockRestore();
        skills.mockRestore();
      }
    },
  );
  it("reserves Config before persisting the final seed and allocates only its correctly addressed initial HEAD", async () => {
    const before = new Set(await readdir(credentials(owner)));
    const api = new ScopeClient({
      service: owner.pointerService!,
      signer: ports.identities.get("owner")!,
      fetch: owner.fetch!,
    });
    const create = api.create.bind(api);
    const allocate = vi
      .spyOn(ScopeClient.prototype, "create")
      .mockImplementation(async (scope, value, key) => {
        if (key.endsWith(".head"))
          throw new Error("HEAD allocation interrupted");
        return create(scope, value, key);
      });
    await expect(createSwarm(owner, { alias: "reserved" })).rejects.toThrow(
      "HEAD allocation interrupted",
    );
    allocate.mockRestore();
    const name = (await readdir(credentials(owner))).find(
      (name) => name.startsWith("creation-") && !before.has(name),
    )!;
    const record = await saved(owner, name);
    expect(record.headId).toBeUndefined();
    const configUrl = `${owner.pointerService!}/v1/${String(record.scopeId)}/${String(record.configId)}`;
    expect(variables.get(String(record.configId))!.value).toMatchObject({
      kind: "ipab-config-reservation",
    });
    await expect(sharedSwarmStatus(owner, configUrl)).rejects.toThrow(
      "initializing",
    );
    const seed = object(record.seed, "seed");
    expect(
      (await readSnapshot(store, String(seed.root), configUrl)).stateBundle
        ?.configUrl,
    ).toBe(configUrl);
    const checkpoint = String(seed.car);
    const seeds = vi
      .spyOn(templateSources, "seedTemplateSource")
      .mockRejectedValue(new Error("changed CLI seed"))
      .mockClear();
    const headAllocation = vi
      .spyOn(ScopeClient.prototype, "create")
      .mockImplementation(async (scope, value, key) => {
        if (key.endsWith(".head")) {
          expect(value).toEqual({ root: seed.root });
          expect((await saved(owner, name)).seed).toEqual(seed);
          await readSnapshot(store, String(seed.root), configUrl);
        }
        return create(scope, value, key);
      });
    try {
      expect(
        await createSwarm(owner, {
          resume: name.slice("creation-".length, -".json".length),
          alias: "reserved",
        }),
      ).toBe(configUrl);
      expect(seeds).not.toHaveBeenCalled();
      expect(object((await saved(owner, name)).seed, "seed").car).toBe(
        checkpoint,
      );
      expect(
        (await swarmHeader(owner, configUrl, true)).snapshot.stateBundle
          ?.configUrl,
      ).toBe(configUrl);
    } finally {
      seeds.mockRestore();
      headAllocation.mockRestore();
    }
  });
  it("recovers final Config CAS acknowledgement loss without reallocating or changing saved seed bytes", async () => {
    const before = new Set(await readdir(credentials(owner)));
    const api = new ScopeClient({
      service: owner.pointerService!,
      signer: ports.identities.get("owner")!,
      fetch: owner.fetch!,
    });
    const write = api.write.bind(api);
    const lost = vi
      .spyOn(ScopeClient.prototype, "write")
      .mockImplementation(async (...args) => {
        const result = await write(...args);
        if (args[4].endsWith(".config"))
          throw new Error("Config acknowledgement lost");
        return result;
      });
    await expect(createSwarm(owner)).rejects.toThrow("acknowledgement lost");
    lost.mockRestore();
    const name = (await readdir(credentials(owner))).find(
      (name) => name.startsWith("creation-") && !before.has(name),
    )!;
    const record = await saved(owner, name);
    expect(record.configPublished).toBeUndefined();
    const count = variables.size;
    const resumed = await createSwarm(owner, {
      resume: name.slice("creation-".length, -".json".length),
    });
    expect(variables.size).toBe(count);
    expect((await saved(owner, name)).seed).toEqual(record.seed);
    expect(
      (await swarmHeader(owner, resumed, true)).snapshot.stateBundle?.configUrl,
    ).toBe(resumed);
  });
  it("rejects malformed templates and reports busy or unconfirmed registry writes without publishing a successful result", async () => {
    const schemaCid = (
      await encodeSchema({ contentType: "application/json" })
    ).cid.toString();
    const appCid = await jsonBundle(store, appSchema, {
      name: "Reader",
      version: "1.0.0",
      entry: "resources/app.cjs",
    });
    const value = { schemaCid, appCid, argv: ["%"] };
    await expect(
      setSwarmAssociation(owner, url, { ...value, argv: ["--cid=%"] }),
    ).rejects.toThrow("Custom per-association argv");
    fail = (request) =>
      request.method === "PUT"
        ? Response.json(
            { error: { code: "cas_conflict", message: "busy" } },
            { status: 412 },
          )
        : undefined;
    await expect(setSwarmAssociation(owner, url, value)).rejects.toThrow(
      "HEAD is busy",
    );
    fail = (request) =>
      request.method === "PUT" ? new Error("transport failed") : undefined;
    await expect(setSwarmAssociation(owner, url, value)).rejects.toThrow(
      "Registry publication unconfirmed",
    );
    fail = undefined;
    expect(await swarmRegistrations(owner, url)).toEqual([]);
  });
  it("reads shared config, Scope, HEAD and cached State without identity, credentials, profiles or node activation", async () => {
    const fetcher = vi.fn(owner.fetch);
    owner.fetch = fetcher;
    delete owner.identity;
    delete owner.node;
    ports.identities.delete("owner");
    await rm(credentials(owner), { recursive: true, force: true });
    ports.start.mockClear();
    const header = await sharedSwarmStatus(owner, url);
    expect(header.config.name).toBe("Organization");
    expect(Object.keys(await snapshotNames(header)).sort()).toEqual([
      "ipab/skills/ipab",
      "ipab/templates/bundle-viewer",
      "ipab/templates/check",
      "ipab/templates/node",
      "ipab/templates/web-app",
    ]);
    expect(header.snapshot.registrations).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [input, init] of fetcher.mock.calls) {
      const request = new Request(input, init);
      expect(request.method).toBe("GET");
      expect(request.headers.has("x-ipab-subject")).toBe(false);
      expect(request.headers.has("authorization")).toBe(false);
    }
    expect(ports.start).not.toHaveBeenCalled();
    expect(owner.node).toBeUndefined();
  });
  it.each(["publication", "bundle"] as const)(
    "connects a registered Swarm only on a missing State %s block and reports the extra work",
    async (location) => {
      const diagnostic = vi.fn<(text: string) => void>();
      owner.diagnostic = diagnostic;
      const initial = await swarmHeader(owner, url, true);
      ports.start.mockClear();
      const original = store.block.get.bind(store.block);
      let missing = true;
      vi.spyOn(store.block, "get").mockImplementation((cid) => {
        if (
          missing &&
          cid === (location === "bundle" ? initial.stateCid : initial.head.root)
        ) {
          missing = false;
          return Promise.reject(
            new ContentError("missing_block", "missing State"),
          );
        }
        return original(cid);
      });
      const header = await sharedSwarmStatus(owner, url);
      expect(header.snapshot.v).toBe(2);
      expect(ports.start).toHaveBeenCalledOnce();
      expect(diagnostic).toHaveBeenCalledWith(
        "Shared State is missing locally; connecting the registered Swarm content source.",
      );
    },
  );
  it.each([
    new ContentError("capacity_exceeded", "oversized State"),
    new Error("corrupt block"),
  ])(
    "does not activate a node or hide non-missing content failures (%s)",
    async (failure) => {
      ports.start.mockClear();
      vi.spyOn(store.block, "get").mockRejectedValueOnce(failure);
      await expect(sharedSwarmStatus(owner, url)).rejects.toBe(failure);
      expect(ports.start).not.toHaveBeenCalled();
    },
  );
  it("does not use private credentials for unregistered Swarms and validates the public Scope Owner", async () => {
    owner.state = new State(owner.stateDir);
    vi.spyOn(owner.state, "swarms").mockReturnValue([]);
    const missing = new ContentError("missing_block", "missing State");
    vi.spyOn(store.block, "get").mockRejectedValueOnce(missing);
    ports.start.mockClear();
    await expect(sharedSwarmStatus(owner, url)).rejects.toMatchObject({
      cause: missing,
      code: "CONTENT_UNAVAILABLE",
    });
    expect(ports.start).not.toHaveBeenCalled();
    scopeOwner = ports.identities.get("member")!.publicKey;
    await expect(sharedSwarmStatus(owner, url)).rejects.toThrow(
      "immutable Scope trust root",
    );
    expect(ports.start).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "reads member profiles concurrently and waits for all reads before activation or failure (failure=%s)",
    async (rejectProfile) => {
      await joined();
      const profileIds = new Set(
        [...variables.values()]
          .filter(
            ({ value }) =>
              value !== null &&
              typeof value === "object" &&
              !Array.isArray(value) &&
              "addresses" in value,
          )
          .map(({ id }) => id),
      );
      expect(profileIds.size).toBe(2);
      const originalFetch = owner.fetch!;
      const attempts = new Map<string, number>();
      const firstProfile = [...profileIds][0];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      owner.fetch = async (input, init) => {
        const request = new Request(input, init);
        const id = new URL(request.url).pathname.split("/").at(-1)!;
        if (request.method === "GET" && profileIds.has(id)) {
          attempts.set(id, (attempts.get(id) ?? 0) + 1);
          if (rejectProfile && id === firstProfile)
            return Response.json(
              {
                error: { code: "unavailable", message: "profile unavailable" },
              },
              { status: 503 },
            );
          await gate;
        }
        return originalFetch(input, init);
      };
      ports.start.mockClear();
      const operation = swarmHeader(owner, url, true);
      let settled = false;
      const finished = operation.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      try {
        await vi.waitFor(() => {
          expect(attempts.size).toBe(2);
        });
        if (rejectProfile)
          await vi.waitFor(
            () => {
              expect(attempts.get(firstProfile!)).toBe(3);
            },
            { timeout: 3000 },
          );
        expect(settled).toBe(false);
        expect(ports.start).not.toHaveBeenCalled();
        release();
        if (rejectProfile) {
          await expect(operation).rejects.toMatchObject({
            status: 503,
            code: "unavailable",
          });
          expect([...attempts.values()].sort()).toEqual([1, 3]);
          expect(ports.start).not.toHaveBeenCalled();
        } else {
          expect((await operation).source).toBe("network");
          expect([...attempts.values()]).toEqual([1, 1]);
          expect(ports.start).toHaveBeenCalledOnce();
        }
      } finally {
        release();
        await finished;
        owner.fetch = originalFetch;
      }
    },
  );
  it("returns a verifiable Request v2 without initializing Kubo or exporting a file and preserves its exact bytes on retry", async () => {
    const preparesBefore = ports.prepare.mock.calls.length;
    const first = await requestMembership(member, url, {});
    expect(ports.prepare.mock.calls.length).toBe(preparesBefore);
    expect(member.state!.swarms()).toEqual([]);
    expect(first.file).toBeUndefined();
    expect(Object.keys(first.request).sort().join()).toBe(
      "configUrl,member,owner,requestedAt,role,signature,v",
    );
    expect(first.request.v).toBe(2);
    expect(first.request.role).toBe("ordinary");
    const original = JSON.stringify(first.request);
    const bytes = Buffer.from(`\uFEFF${original}`);
    const verified = await verifiedRequestStream(
      (async function* () {
        for (let offset = 0; offset < bytes.length; offset += 7)
          yield await Promise.resolve(bytes.subarray(offset, offset + 7));
      })(),
    );
    expect(verified).toEqual(first.request);
    expect(verified.configUrl).toBe(url);
    const again = await requestMembership(member, url, {});
    expect(again.file).toBeUndefined();
    expect(again.ownerFingerprint).toBe(first.ownerFingerprint);
    expect(JSON.stringify(again.request)).toBe(original);
    expect(member.state!.swarms()).toEqual([]);
    await approveMembership(owner, verified);
    expect(config().value).toHaveProperty("members");
  });
  it("bounds streamed Request input and rejects invalid or tampered JSON", async () => {
    const result = await requestMembership(member, url, {});
    for (const text of [
      "",
      "not JSON",
      JSON.stringify({ ...result.request, signature: "bad" }),
    ])
      await expect(
        verifiedRequestStream(
          (async function* () {
            yield await Promise.resolve(text);
          })(),
        ),
      ).rejects.toThrow();
    let reachedEnd = false;
    await expect(
      verifiedRequestStream(
        (async function* () {
          yield await Promise.resolve(" ".repeat(8192));
          yield " ".repeat(8193);
          reachedEnd = true;
        })(),
      ),
    ).rejects.toThrow("exceeds 16 KiB");
    expect(reachedEnd).toBe(false);
    const json = JSON.stringify(result.request);
    const padded = `${json}${" ".repeat(16384 - Buffer.byteLength(json))}`;
    await expect(
      verifiedRequestStream(
        (async function* () {
          yield await Promise.resolve(padded);
        })(),
      ),
    ).resolves.toEqual(result.request);
  });
  it("does not overwrite an existing export and can retry the saved Request after export failure", async () => {
    const output = join(root, "existing.json");
    await writeFile(output, "keep this file");
    await expect(
      requestMembership(member, url, { output }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(output, "utf8")).toBe("keep this file");
    const record = await saved(member);
    const result = await requestMembership(member, url, {});
    expect(result.request).toEqual(record.request);
  });
  it("returns the Owner fingerprint without prior confirmation, preserves the exact saved Request and rejects another identity or Owner", async () => {
    const path = await request(),
      first = await readFile(path, "utf8");
    const out = join(root, "again.json");
    const { keyId } = await import("@ipab/bundle/pointer/crypto");
    const result = await requestMembership(member, url, {
      output: relative(process.cwd(), out),
    });
    expect(result).toEqual({
      ownerFingerprint: await keyId(ports.identities.get("owner")!.publicKey),
      file: out,
      request: JSON.parse(first) as unknown,
    });
    expect(await readFile(out, "utf8")).toBe(first);
    const record = await saved(member);
    await replace(member, {
      ...record,
      owner: ports.identities.get("member")!.publicKey,
    });
    await expect(request()).rejects.toThrow("pinned Owner");
    await replace(member, {
      ...record,
      account: ports.identities.get("owner")!.publicKey,
    });
    await expect(request()).rejects.toThrow("different identity");
    await expect(exportRequest(member, url, join(root, "out"))).rejects.toThrow(
      "No local Request",
    );
    await expect(
      exportRequest(owner, url, join(root, "owner-request")),
    ).rejects.toThrow("no Request");
  });
  it(
    "keeps requests independent of local aliases and preserves membership when an alias is retargeted",
    { tags: ["release-e2e"] },
    () =>
      workflow(async () => {
        const { State: Registry } =
          await vi.importActual<typeof StateModule>("../src/state.js");
        const registry = new Registry(join(root, "member-registry"));
        member.state = registry;
        try {
          const path = await joined();
          const originalRequest = await readFile(path, "utf8");
          const membership = await saved(member);
          expect(membership.secret).toHaveProperty("certificate");
          const oldConfig = structuredClone(config());
          const other = await createSwarm(owner, { alias: "other" });
          await requestMembership(member, other, {});
          expect(registry.swarms()).toEqual([{ cid: url, alias: "work" }]);
          expect(registry.config()["swarm.default"]).toBe(url);
          const output = join(root, "repeat.json");
          await requestMembership(member, url, { output });
          expect(await readFile(output, "utf8")).toBe(originalRequest);
          registry.setSwarm("work", other, url);
          await requestMembership(member, other, {});
          expect(registry.resolveSwarm("work")).toBe(other);
          expect(registry.config()["swarm.default"]).toBe(url);
          expect(await saved(member)).toEqual(membership);
          expect(config()).toEqual(oldConfig);
        } finally {
          registry.close();
        }
      }),
  );
  it("rejects malformed, oversized and tampered Request proofs before approval", async () => {
    const path = await request(),
      record = JSON.parse(await readFile(path, "utf8")) as Record<
        string,
        unknown
      >;
    for (const data of [
      { ...record, v: 1 },
      { ...record, v: 3 },
      { ...record, extra: true },
      { ...record, member: "bad" },
      { ...record, signature: "bad" },
      { ...record, requestedAt: "not-a-date" },
      { ...record, configUrl: "https://scope.example/not-canonical" },
    ]) {
      await writeFile(path, JSON.stringify(data));
      await expect(approveMembership(owner, path)).rejects.toThrow();
    }
    await writeFile(path, "x".repeat(16385));
    await expect(approveMembership(owner, path)).rejects.toThrow("16 KiB");
  });
  it("only allows Owner approval and management while members can change their own profile", async () => {
    const path = await joined();
    await expect(approveMembership(member, path)).rejects.toThrow("Only");
    await expect(
      updateSwarm(member, url, { name: "not owner" }),
    ).rejects.toThrow("Only");
    await expect(
      removeMember(member, url, ports.identities.get("owner")!.publicKey),
    ).rejects.toThrow("Only");
    await updateAccountProfile(member, { name: "Renamed" });
    const profile = await updateProfile(member, url, {
      addresses: [`/ip4/172.20.1.1/tcp/4001/p2p/${member.node!.peerId}`],
    });
    expect(profile.name).toBe("Renamed");
    await swarmHeader(member, url, true);
    expect(
      [...variables.values()].find(
        (resource) => (resource.value as { name?: string }).name === "Renamed",
      )?.value,
    ).toEqual(profile);
    await expect(
      removeMember(owner, url, ports.identities.get("owner")!.publicKey),
    ).rejects.toThrow("Owner removal");
    await expect(removeMember(owner, url, uniqueId())).rejects.toThrow(
      "Unknown member",
    );
    await expect(resumeRemoval(member, url)).rejects.toThrow("No resumable");
  });
  it("lists all public members including Owner without local identity or node activation and rejects failed profile reads", async () => {
    await joined();
    await updateAccountProfile(member, { description: "Developer" });
    const identityRead = vi.spyOn(
      await import("../src/identity.js"),
      "accountIdentity",
    );
    const starts = ports.start.mock.calls.length;
    const anonymous = { ...owner, env: { HOME: join(root, "no-account") } };
    delete anonymous.identity;
    const listed = await swarmMembers(anonymous, url);
    expect(listed.cache.source).toBe("network");
    expect(listed.members).toMatchObject([
      {
        publicKey: ports.identities.get("owner")!.publicKey,
        role: "owner",
        name: "",
        description: "",
        pivot: false,
        localStatus: null,
      },
      {
        publicKey: ports.identities.get("member")!.publicKey,
        role: "member",
        name: "Member",
        description: "Developer",
        pivot: false,
        localStatus: null,
      },
    ]);
    expect(ports.start.mock.calls.length).toBe(starts);
    expect(identityRead).not.toHaveBeenCalled();
    expect(ports.probe).not.toHaveBeenCalled();
    expect(ports.connections).not.toHaveBeenCalled();
    await expect(lstat(join(root, "no-account"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const self = (
      config().value as { members: { publicKey: string; profileId: string }[] }
    ).members[1]!;
    fail = (request) =>
      request.url.endsWith(self.profileId)
        ? new Error("profile unavailable")
        : undefined;
    await expect(swarmMembers(anonymous, url, true)).rejects.toThrow(
      "transport failure",
    );
    const retained = await swarmMembers(anonymous, url);
    expect(retained.members).toEqual(listed.members);
    expect(retained.cache.updatedAt).toBe(listed.cache.updatedAt);
    expect((await inspectSwarmStatus(anonymous, url)).cache.source).toBe(
      "cache",
    );
    fail = () => new Error("No inspection network allowed");
    expect((await swarmMembers(anonymous, url)).members).toEqual(
      listed.members,
    );
    const status = await inspectSwarmStatus(anonymous, url);
    expect(status).toMatchObject({
      cache: { source: "cache", freshness: "current" },
      state: { status: "unavailable" },
      networking: { connections: { freshness: "unavailable", peers: [] } },
    });
    expect(status.head.root).toBe(
      (variables.get(status.config.headId)!.value as { root: string }).root,
    );
    expect(ports.connections).not.toHaveBeenCalled();
    expect(ports.probe).not.toHaveBeenCalled();
    expect(ports.start.mock.calls.length).toBe(starts);
    expect(identityRead).not.toHaveBeenCalled();
    expect(
      (await inspectSwarmStatus({ ...anonymous, cacheTtl: 0 }, url)).cache,
    ).toMatchObject({ source: "cache", freshness: "stale" });
    fail = undefined;
    const reduced = structuredClone(config().value) as unknown as Organization;
    reduced.members = reduced.members.slice(0, 1);
    await changeConfig(reduced);
    const refreshed = await inspectSwarmStatus(anonymous, url, true);
    expect(refreshed.config.members).toHaveLength(1);
    expect(refreshed.cache.source).toBe("network");
    fail = () => new Error("Must not resurrect removed members");
    expect((await swarmMembers(anonymous, url)).members).toHaveLength(1);
    expect(identityRead).not.toHaveBeenCalled();
  });
  it.each(["publication", "state", "artifact"] as const)(
    "inspects provenance without State and diagnoses unavailable %s content using the exact attempted HEAD",
    async (stage) => {
      await joined();
      const artifact =
        stage === "artifact"
          ? await jsonBundle(store, { contentType: "application/json" }, {})
          : undefined;
      if (artifact)
        await publish(owner, artifact, {
          swarm: url,
          name: "unavailable",
          snapshot: true,
        });
      const cfg = config().value as unknown as Organization;
      const head = variables.get(cfg.headId)!;
      head.update = {
        v: 1,
        scopeId: cfg.scopeId,
        variableId: head.id,
        cid: head.cid,
        subject: ports.identities.get("member")!.publicKey,
        updatedAt: "2026-12-01T12:00:00.000Z",
      };
      const current = await swarmHeader(member, url, true);
      const requested =
        artifact ?? (stage === "state" ? current.stateCid : current.head.root);
      const original = store.block.get.bind(store.block);
      const read = vi
        .spyOn(store.block, "get")
        .mockImplementation((cid, options) => {
          if (cid === requested)
            return Promise.reject(
              new DOMException(
                `Content acquisition timed out for block ${cid}.`,
                "TimeoutError",
              ),
            );
          return original(cid, options);
        });
      const starts = ports.start.mock.calls.length;
      const status = await inspectSwarmStatus(member, url, true);
      expect(status.lastWriter).toMatchObject({
        ...head.update,
        name: "Member",
        peerId: member.node!.peerId,
      });
      expect((await inspectSwarmStatus(member, url)).lastWriter).toEqual(
        status.lastWriter,
      );
      expect(read).not.toHaveBeenCalled();
      expect(ports.start.mock.calls.length).toBe(starts);
      const acquire = () =>
        artifact
          ? resolveReference(
              member,
              "ipab:///unavailable",
              url,
              (value) => value,
            )
          : swarmHeader(member, url, true, "local-first");
      const error = await acquire().catch((cause: unknown) => cause);
      expect(error).toMatchObject({
        code: "CONTENT_UNAVAILABLE",
      });
      if (!(error instanceof Error))
        throw new Error("Expected acquisition error");
      expect(error.message).toContain(
        `block ${requested}. HEAD publication ${current.head.root}; HEAD value CID ${current.head.cid}`,
      );
      expect(error.message).toContain(head.update.subject);
      expect(error.message).toContain("service time 2026-12-01T12:00:00.000Z");
      expect(error.message).toContain("Member");
      expect(error.message).toContain("not necessarily the only copy");
      delete head.update;
      if (artifact) await swarmHeader(member, url, true);
      await expect(acquire()).rejects.toThrow("Last HEAD writer/time: unknown");
    },
  );
  it.each([
    ["members", swarmMembers],
    ["status", inspectSwarmStatus],
  ] as const)(
    "fetches and persists a missing %s inspection and surfaces fetch failures",
    async (_command, inspect) => {
      const anonymous = { ...owner, env: { HOME: join(root, "no-account") } };
      delete anonymous.identity;
      const identityRead = vi.spyOn(
        await import("../src/identity.js"),
        "accountIdentity",
      );
      const starts = ports.start.mock.calls.length;
      fail = () => new Error("Inspection unavailable");
      await expect(inspect(anonymous, url)).rejects.toThrow(
        "transport failure",
      );
      fail = undefined;
      const fetched = await inspect(anonymous, url);
      expect(fetched.cache).toMatchObject({
        source: "network",
        freshness: "current",
      });
      fail = () => new Error("Cached inspection must not fetch");
      expect((await inspect(anonymous, url, false)).cache).toEqual({
        ...fetched.cache,
        source: "cache",
      });
      expect(ports.start.mock.calls.length).toBe(starts);
      expect(ports.probe).not.toHaveBeenCalled();
      expect(ports.connections).not.toHaveBeenCalled();
      expect(identityRead).not.toHaveBeenCalled();
      await expect(lstat(join(root, "no-account"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );
  it("rejects corrupt or incoherent inspection caches without silently accessing the network", async () => {
    await joined();
    const listed = await swarmMembers(owner, url, true);
    const path = join(owner.stateDir, "swarm-inspections", localName(url));
    const original = await readFile(path, "utf8");
    const snapshot = JSON.parse(original) as {
      config: Organization;
      directory: {
        member: Organization["members"][number];
        profile: unknown;
      }[];
      head: { root: string; cid: string };
    };
    const network = vi.fn(() => new Error("Inspection must stay offline"));
    fail = network;
    for (const corrupt of [
      "{",
      " ".repeat(2 * 1024 * 1024 + 1),
      JSON.stringify({ ...snapshot, extra: true }),
      JSON.stringify({ ...snapshot, configUrl: `${url}x` }),
      JSON.stringify({ ...snapshot, updatedAt: -1 }),
      JSON.stringify({ ...snapshot, directory: [] }),
      JSON.stringify({
        ...snapshot,
        directory: [...snapshot.directory].reverse(),
      }),
      JSON.stringify({
        ...snapshot,
        config: {
          ...snapshot.config,
          members: snapshot.config.members.map((entry, index) =>
            index === 0 ? { ...entry, peerId: "invalid" } : entry,
          ),
        },
      }),
      JSON.stringify({
        ...snapshot,
        directory: snapshot.directory.map((entry, index) =>
          index === 0 ? { ...entry, profile: { name: "incomplete" } } : entry,
        ),
      }),
      JSON.stringify({ ...snapshot, head: { ...snapshot.head, extra: true } }),
      JSON.stringify({
        ...snapshot,
        head: { root: 1, cid: snapshot.head.cid },
      }),
      JSON.stringify({
        ...snapshot,
        head: { root: snapshot.head.root, cid: 1 },
      }),
      JSON.stringify({ ...snapshot, head: { ...snapshot.head, root: "bad" } }),
    ]) {
      await writeFile(path, corrupt);
      await expect(swarmMembers(owner, url)).rejects.toThrow();
      await expect(inspectSwarmStatus(owner, url)).rejects.toThrow();
    }
    expect(network).not.toHaveBeenCalled();
    await writeFile(path, original);
    expect((await swarmMembers(owner, url)).members).toEqual(listed.members);
    expect(ports.connections).not.toHaveBeenCalled();
    expect(ports.probe).not.toHaveBeenCalled();
  });
  it("preserves the complete public snapshot when refresh fails HEAD validation or races a Config change", async () => {
    await swarmMembers(owner, url, true);
    const path = join(owner.stateDir, "swarm-inspections", localName(url));
    const original = await readFile(path, "utf8");
    const previous = await inspectSwarmStatus(owner, url);
    const head = variables.get(previous.config.headId)!;
    const value = head.value;
    head.value = { root: "not-a-cid" };
    await expect(inspectSwarmStatus(owner, url, true)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(original);
    head.value = value;
    let reads = 0;
    fail = async (request) => {
      if (request.url.endsWith(configId) && ++reads === 2) {
        const changed = {
          ...(variables.get(configId)!.value as Record<
            string,
            Variable["value"]
          >),
          name: "Changed during inspection",
        };
        return Response.json(changed, {
          headers: { etag: `"${await valueCid(changed)}"` },
        });
      }
      return undefined;
    };
    await expect(swarmMembers(owner, url, true)).rejects.toThrow(
      "configuration changed during inspection",
    );
    expect(reads).toBe(2);
    expect(await readFile(path, "utf8")).toBe(original);
    fail = () => new Error("Old snapshot must remain usable offline");
    expect(await inspectSwarmStatus(owner, url)).toEqual(previous);
    expect(original).not.toContain("certificate");
    expect(ports.connections).not.toHaveBeenCalled();
    expect(ports.probe).not.toHaveBeenCalled();
  });
  it("refuses incoherent daemon probes and connections without replacing the last valid snapshot", async () => {
    await swarmMembers(owner, url, true);
    const organization = config().value as unknown as Organization;
    const peerId = organization.members[0]!.peerId;
    const now = Date.now();
    const snapshot: NetworkingSnapshot = {
      v: 1,
      binding: networkingBinding(url, organization.owner, organization),
      pid: process.pid,
      running: true,
      updatedAt: now,
      verifiedAt: now,
      error: null,
      topology: null,
      account: organization.owner,
      pivots: [],
      connections: { observedAt: now, error: null, peers: [] },
    };
    await writeNetworkingSnapshot(owner.stateDir, url, snapshot);
    const path = join(owner.stateDir, "swarm-observations", localName(url));
    const original = await readFile(path, "utf8");
    const peer = {
      peerId,
      address: "/ip4/8.8.8.8/tcp/4001",
      transport: "direct",
    };
    for (const connections of [
      { observedAt: -1, error: null, peers: [] },
      { observedAt: now + 1, error: null, peers: [] },
      { observedAt: now, error: 1, peers: [] },
      { observedAt: now, error: null, peers: {} },
      {
        observedAt: now,
        error: null,
        peers: Array.from({ length: 4097 }, () => peer),
      },
      { observedAt: null, error: null, peers: [peer] },
      ...[
        { peerId: "invalid" },
        { address: 1 },
        { address: `/${"a".repeat(2048)}` },
        { address: "not-a-multiaddr" },
        { address: "/ip4/8.8.8.8/tcp/4001\n" },
        { transport: "unknown" },
        { transport: "relay" },
        { address: "/ip4/8.8.8.8/tcp/4001/p2p-circuit" },
      ].map((change) => ({
        observedAt: now,
        error: null,
        peers: [{ ...peer, ...change }],
      })),
    ]) {
      const corrupt = { ...snapshot, connections } as NetworkingSnapshot;
      await expect(
        writeNetworkingSnapshot(owner.stateDir, url, corrupt),
      ).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(original);
      await writeFile(path, JSON.stringify(corrupt));
      const { local } = await swarmMembers(owner, url);
      expect(local.status).toBe("unavailable");
      expect(local.error).toContain("Invalid connection");
      await writeFile(path, original);
    }
    const pivot = {
      peerId,
      addresses: [`/ip4/8.8.8.8/tcp/4001/p2p/${peerId}`],
      selected: true,
      failures: 0,
      retryAt: 0,
      probe: "unknown" as const,
      probedAt: null,
      error: null,
    };
    for (const pivots of [
      [pivot, pivot],
      [{ ...pivot, addresses: [] }],
      [{ ...pivot, addresses: [1] }],
      [{ ...pivot, addresses: ["/ip4/8.8.8.8/tcp/4001/p2p/wrong"] }],
      [{ ...pivot, probedAt: now }],
      [{ ...pivot, probe: "failure", probedAt: now }],
      [{ ...pivot, probe: "success", probedAt: now + 1 }],
      [{ ...pivot, probe: "success", probedAt: now, failures: 1 }],
      [{ ...pivot, probe: "success", probedAt: now, retryAt: now }],
      [{ ...pivot, probe: "success", probedAt: now, error: "dial failed" }],
    ]) {
      await expect(
        writeNetworkingSnapshot(owner.stateDir, url, {
          ...snapshot,
          pivots,
        } as NetworkingSnapshot),
      ).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(original);
    }
    await writeFile(path, JSON.stringify({ ...snapshot, account: "invalid" }));
    expect((await inspectSwarmStatus(owner, url)).networking).toMatchObject({
      daemon: { status: "unavailable", error: "Invalid observation account." },
      connections: { freshness: "unavailable", peers: [] },
    });
    expect(ports.connections).not.toHaveBeenCalled();
    expect(ports.probe).not.toHaveBeenCalled();
  });
  it("keeps public inspection usable when an unbound daemon snapshot has an invalid envelope", async () => {
    const anonymous = { ...owner, env: { HOME: join(root, "no-account") } };
    delete anonymous.identity;
    const baseline = await inspectSwarmStatus(anonymous, url);
    const now = Date.now();
    const snapshot: NetworkingSnapshot = {
      v: 1,
      binding: networkingBinding(url, baseline.config.owner, baseline.config),
      pid: process.pid,
      running: true,
      updatedAt: now,
      verifiedAt: now,
      error: null,
      topology: null,
      account: baseline.config.owner,
      pivots: [],
    };
    await writeNetworkingSnapshot(owner.stateDir, url, snapshot);
    const path = join(owner.stateDir, "swarm-observations", localName(url));
    const network = vi.fn(() => new Error("Warm inspection must stay offline"));
    fail = network;
    const identityRead = vi.spyOn(
      await import("../src/identity.js"),
      "accountIdentity",
    );
    const starts = ports.start.mock.calls.length;
    for (const change of [
      { v: 2 },
      { binding: null },
      { binding: "not-a-binding" },
      { pid: 0 },
      { running: "true" },
      { updatedAt: Number.MAX_SAFE_INTEGER + 1 },
      { verifiedAt: -1 },
      { error: "x".repeat(2049) },
      { topology: 1 },
      { topology: "not-a-topology" },
      { pivots: {} },
      { pivots: Array.from({ length: 257 }, () => ({})) },
    ]) {
      await writeFile(path, JSON.stringify({ ...snapshot, ...change }));
      const inspected = await inspectSwarmStatus(anonymous, url);
      expect(inspected.config).toEqual(baseline.config);
      expect(inspected.head).toEqual(baseline.head);
      expect(inspected.cache.source).toBe("cache");
      expect(inspected.networking.daemon).toMatchObject({
        status: "unavailable",
        error: "Invalid local networking snapshot.",
      });
      expect(inspected.networking.connections).toMatchObject({
        observedAt: null,
        freshness: "unavailable",
        peers: [],
      });
    }
    expect(network).not.toHaveBeenCalled();
    expect(identityRead).not.toHaveBeenCalled();
    expect(ports.start.mock.calls.length).toBe(starts);
    expect(ports.connections).not.toHaveBeenCalled();
    expect(ports.probe).not.toHaveBeenCalled();
    await expect(lstat(join(root, "no-account"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
  it("merges read-only local Pivot state with the public declaration and keeps connection observations separate", async () => {
    await joined("pivot");
    await updateProfile(member, url, { pivot: false });
    await updateProfile(owner, url, { pivot: true });
    const organization = config().value as unknown as Organization;
    const pivot = organization.members[0]!;
    const resource = variables.get(pivot.profileId)!;
    const address = `/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`;
    resource.value = {
      ...(resource.value as Record<string, Variable["value"]>),
      pivot: true,
      addresses: [address],
    };
    resource.cid = await valueCid(resource.value);
    expect((await swarmMembers(member, url, true)).members[0]).toMatchObject({
      pivot: true,
      localStatus: "unknown",
    });
    expect(
      (await swarmMembers(member, url, true)).members.map(
        (entry) => entry.localStatus,
      ),
    ).toEqual(["unknown", null]);
    const anonymous = { ...member, env: { HOME: join(root, "no-account") } };
    delete anonymous.identity;
    const anonymousMembers = await swarmMembers(anonymous, url, true);
    expect(anonymousMembers).toMatchObject({
      members: [
        { pivot: true, localStatus: "unknown" },
        { pivot: false, localStatus: null },
      ],
      local: {
        status: "unavailable",
      },
    });
    expect(anonymousMembers.local.error).toContain("No bound local daemon");
    await expect(lstat(join(root, "no-account"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await swarmMembers(owner, url, true)).members[0]!.localStatus).toBe(
      "self",
    );
    const c = new URL(url);
    const scope = createHash("sha256")
      .update(`${c.origin}/v1/${organization.scopeId}`)
      .digest("hex");
    const managed = join(member.stateDir, "swarm-nodes", scope);
    await mkdir(managed, { recursive: true });
    const node = {
      scope,
      peerId: organization.members[1]!.peerId,
      api: 61001,
      gateway: 61002,
      swarm: 61003,
      auth: "a".repeat(43),
      epoch: organization.epoch,
      topology: "b".repeat(64),
    };
    await writeFile(join(managed, "node.json"), JSON.stringify(node));
    const repo = join(managed, "repo");
    await mkdir(repo);
    const applied = async (selected: boolean) => {
      await writeFile(
        join(repo, "config"),
        JSON.stringify({
          Identity: { PeerID: node.peerId },
          Bootstrap: selected ? [address] : [],
          Swarm: { RelayClient: { StaticRelays: selected ? [address] : [] } },
        }),
      );
    };
    await applied(true);
    const now = Date.now();
    const snapshot: NetworkingSnapshot = {
      v: 1,
      binding: networkingBinding(
        url,
        organization.members[1]!.publicKey,
        organization,
      ),
      pid: process.pid,
      running: true,
      updatedAt: now,
      verifiedAt: now,
      error: null,
      topology: node.topology,
      account: organization.members[1]!.publicKey,
      connections: { observedAt: now, error: null, peers: [] },
      pivots: [
        {
          peerId: pivot.peerId,
          addresses: [address],
          selected: true,
          failures: 0,
          retryAt: 0,
          probe: "unknown",
          probedAt: null,
          error: null,
        },
      ],
    };
    await writeNetworkingSnapshot(member.stateDir, url, snapshot);
    const starts = ports.start.mock.calls.length;
    expect(
      (await swarmMembers(member, url, true)).members[0]!.localStatus,
    ).toBe("selected");
    let diagnostics = await swarmNetworking(member, url, organization);
    expect(diagnostics).toMatchObject({
      daemon: { status: "current" },
      connections: {
        observedAt: new Date(now).toISOString(),
        freshness: "current",
      },
      pivots: [
        {
          selected: true,
          probe: { result: "unknown", at: null },
          connection: { status: "disconnected" },
        },
      ],
    });
    const withoutIdentity = { ...member };
    delete withoutIdentity.identity;
    const selfProfile = variables.get(organization.members[1]!.profileId)!;
    selfProfile.value = {
      ...(selfProfile.value as Record<string, Variable["value"]>),
      pivot: true,
    };
    selfProfile.cid = await valueCid(selfProfile.value);
    expect(
      (await swarmMembers(withoutIdentity, url, true)).members[1]!.localStatus,
    ).toBe("self");
    snapshot.pivots[0] = {
      ...snapshot.pivots[0]!,
      selected: false,
      failures: 3,
      retryAt: now + 60_000,
      probe: "failure",
      probedAt: now,
      error: "dial timeout",
    };
    await applied(false);
    await writeNetworkingSnapshot(member.stateDir, url, snapshot);
    expect(
      (await swarmMembers(member, url, true)).members[0]!.localStatus,
    ).toBe("cooldown");
    const fresh = { ...member };
    delete fresh.node;
    await swarmHeader(fresh, url, true);
    expect(ports.start.mock.lastCall?.[5]?.peers).toEqual([]);
    expect(
      (await swarmMembers(member, url, true)).members[0]!.localStatus,
    ).toBe("cooldown");
    snapshot.connections = {
      observedAt: now,
      error: null,
      peers: [
        {
          peerId: pivot.peerId,
          address: "/ip4/8.8.4.4/tcp/4001/p2p/relay/p2p-circuit",
          transport: "relay",
        },
      ],
    };
    await writeNetworkingSnapshot(member.stateDir, url, snapshot);
    diagnostics = await swarmNetworking(member, url, organization);
    expect(diagnostics.pivots[0]).toMatchObject({
      selected: false,
      failures: 3,
      retryAt: new Date(now + 60_000).toISOString(),
      probe: {
        result: "failure",
        at: new Date(now).toISOString(),
        error: "dial timeout",
      },
      connection: { status: "relay" },
    });
    for (const [connections, expected] of [
      [undefined, { freshness: "unavailable", status: "unknown" }],
      [
        { observedAt: null, error: "RPC unavailable", peers: [] },
        { freshness: "unavailable", status: "unknown" },
      ],
      [
        { observedAt: now, error: "RPC unavailable", peers: [] },
        { freshness: "stale", status: "unknown" },
      ],
      [
        { observedAt: now - 90_001, error: null, peers: [] },
        { freshness: "stale", status: "unknown" },
      ],
      [
        {
          observedAt: now,
          error: null,
          peers: [
            ...snapshot.connections.peers,
            {
              peerId: pivot.peerId,
              address: "/ip4/8.8.8.8/tcp/4001",
              transport: "direct" as const,
            },
          ],
        },
        { freshness: "current", status: "direct" },
      ],
    ] satisfies [
      NetworkingSnapshot["connections"],
      { freshness: string; status: string },
    ][]) {
      const observedSnapshot = { ...snapshot };
      if (connections === undefined) delete observedSnapshot.connections;
      else observedSnapshot.connections = connections;
      await writeNetworkingSnapshot(member.stateDir, url, observedSnapshot);
      const observed = await swarmNetworking(member, url, organization);
      expect(observed.daemon.status).toBe("current");
      expect(observed.connections.freshness).toBe(expected.freshness);
      expect(observed.pivots[0]!.connection.status).toBe(expected.status);
      expect(observed.pivots[0]!.probe).toMatchObject({
        result: "failure",
        freshness: "current",
      });
    }
    snapshot.error = "Profile refresh failed";
    await writeNetworkingSnapshot(member.stateDir, url, snapshot);
    expect(
      (await swarmMembers(member, url, true)).members[0]!.localStatus,
    ).toBe("unknown");
    expect(
      (await swarmNetworking(member, url, organization)).pivots[0]!.probe,
    ).toMatchObject({ result: "failure", freshness: "stale" });
    expect(
      (await swarmNetworking(member, url, organization)).pivots[0]!.connection,
    ).toMatchObject({ status: "unknown", freshness: "stale" });
    snapshot.error = null;
    selfProfile.value = {
      ...(selfProfile.value as Record<string, Variable["value"]>),
      pivot: true,
    };
    selfProfile.cid = await valueCid(selfProfile.value);
    await swarmMembers(withoutIdentity, url, true);
    for (const binding of [
      networkingBinding(url, organization.members[0]!.publicKey, organization),
      networkingBinding(url, organization.members[1]!.publicKey, {
        ...organization,
        epoch: organization.epoch + 1,
      }),
      networkingBinding(url, organization.members[1]!.publicKey, {
        ...organization,
        members: organization.members.slice(1),
      }),
      networkingBinding(url, organization.members[1]!.publicKey, {
        ...organization,
        members: organization.members.map((entry, index) =>
          index === 0 ? { ...entry, peerId: `${entry.peerId}x` } : entry,
        ),
      }),
    ]) {
      await writeNetworkingSnapshot(member.stateDir, url, {
        ...snapshot,
        binding,
      });
      const local = await readNetworkingSnapshot(
        member.stateDir,
        url,
        snapshot.binding,
        scope,
        organization.epoch,
        node.peerId,
      );
      expect(local).toMatchObject({ status: "stale", snapshot: null });
      const listing = await swarmMembers(withoutIdentity, url);
      expect(listing.members[1]!.localStatus).toBe("unknown");
      expect(
        (await inspectSwarmStatus(withoutIdentity, url)).networking.pivots.find(
          (entry) => entry.peerId === node.peerId,
        )!.connection.status,
      ).toBe("unknown");
    }
    await writeNetworkingSnapshot(member.stateDir, url, snapshot);
    await applied(true);
    expect(
      (await swarmMembers(member, url, true)).members[0]!.localStatus,
    ).toBe("unknown");
    await applied(false);
    await writeFile(
      join(managed, "node.json"),
      JSON.stringify({ ...node, topology: "c".repeat(64) }),
    );
    expect(
      (await swarmMembers(member, url, true)).members[0]!.localStatus,
    ).toBe("unknown");
    expect(ports.start.mock.calls.length).toBe(starts + 1);
    expect(ports.probe).not.toHaveBeenCalled();
    expect(ports.connections).not.toHaveBeenCalled();
  });
  it("persists personal fields by public key across state directories and keeps each Swarm's addresses and organization name", async () => {
    await updateAccountProfile(owner, {
      name: "Owner",
      description: "Personal",
    });
    const second = await createSwarm(owner, {
      alias: "second",
      properties: {
        name: "Another organization",
        description: "Organization text",
      },
    });
    const firstAddress = `/ip4/172.20.1.1/tcp/4001/p2p/${owner.node!.peerId}`;
    const secondAddress = `/ip4/172.20.1.2/tcp/4002/p2p/${owner.node!.peerId}`;
    await updateProfile(owner, url, { addresses: [firstAddress] });
    await updateProfile(owner, second, { addresses: [secondAddress] });
    const result = await updateAccountProfile(owner, { description: "" });
    expect(result.localPersisted).toBe(true);
    expect(result.swarms.every((entry) => entry.synchronized)).toBe(true);
    expect(await accountProfile(owner)).toMatchObject({
      name: "Owner",
      description: "",
    });
    const firstMembers = await swarmMembers(owner, url, true);
    const secondMembers = await swarmMembers(owner, second, true);
    expect(firstMembers.members[0]).toMatchObject({
      name: "Owner",
      description: "",
    });
    expect(secondMembers.members[0]).toMatchObject({
      name: "Owner",
      description: "",
    });
    const firstSelf = (config().value as { members: { profileId: string }[] })
      .members[0]!;
    const secondRaw = variables.get(second.split("/").at(-1)!)!.value as {
      name: string;
      members: { profileId: string }[];
    };
    const secondSelf = secondRaw.members[0]!;
    expect(variables.get(firstSelf.profileId)!.value).toMatchObject({
      addresses: [firstAddress],
    });
    expect(variables.get(secondSelf.profileId)!.value).toMatchObject({
      addresses: [secondAddress],
    });
    expect(secondRaw.name).toBe("Another organization");
    expect((config().value as { name: string }).name).toBe("Organization");
    const elsewhere = { ...owner, stateDir: join(root, "elsewhere") };
    delete elsewhere.state;
    expect(await accountProfile(elsewhere)).toMatchObject({
      name: "Owner",
      description: "",
    });
    const anotherAccount = {
      ...owner,
      identity: ports.identities.get("member")!,
    };
    expect(await accountProfile(anotherAccount)).toMatchObject({
      publicKey: anotherAccount.identity.publicKey,
      name: "",
      description: "",
      updatedAt: null,
    });
    await updateAccountProfile(anotherAccount, { name: "Separate identity" });
    expect(await accountProfile(owner)).toMatchObject({ name: "Owner" });
    expect(await accountProfile(anotherAccount)).toMatchObject({
      name: "Separate identity",
    });
  });
  it("reports partial profile propagation, retains the saved profile and retries through normal activation and later memberships", async () => {
    await joined();
    const second = await createSwarm(owner, { alias: "second" });
    const firstSelf = (config().value as { members: { profileId: string }[] })
      .members[0]!;
    fail = (request) =>
      request.method === "PUT" && request.url.endsWith(firstSelf.profileId)
        ? Response.json(
            {
              error: { code: "unavailable", message: "profile write refused" },
            },
            { status: 503 },
          )
        : undefined;
    const result = await updateAccountProfile(owner, {
      name: "Latest",
      description: "Across Swarms",
    });
    expect(result).toMatchObject({
      localPersisted: true,
      profile: { name: "Latest", description: "Across Swarms" },
      swarms: [
        {
          configUrl: url,
          synchronized: false,
        },
        { configUrl: second, synchronized: true },
      ],
    });
    expect(result.swarms[0]!.error).toContain("HTTP 503");
    expect(await accountProfile(owner)).toMatchObject({
      name: "Latest",
      description: "Across Swarms",
    });
    fail = undefined;
    await swarmHeader(owner, url, true);
    expect((await swarmMembers(owner, url, true)).members[0]).toMatchObject({
      name: "Latest",
      description: "Across Swarms",
    });
    const future = await createSwarm(owner, {
      alias: "future",
      properties: { name: "Future organization", description: "" },
    });
    expect((await swarmMembers(owner, future, true)).members[0]).toMatchObject({
      name: "Latest",
      description: "Across Swarms",
    });
    await updateAccountProfile(member, {
      name: "New name",
      description: "Member description",
    });
    expect((await swarmMembers(owner, url, true)).members[1]).toMatchObject({
      name: "New name",
      description: "Member description",
    });
    const path = join(root, "future-member-request.json");
    member.state!.registerSwarm(second, "second");
    await requestMembership(member, second, {
      output: path,
    });
    await approveMembership(owner, path);
    await swarmHeader(member, second, true);
    expect((await swarmMembers(owner, second, true)).members[1]).toMatchObject({
      name: "New name",
      description: "Member description",
    });
  });
  it("reads legacy personal profiles without writing or activation, preserves unanimous fields and requires explicit conflict resolution", async () => {
    const second = await createSwarm(owner, { alias: "second" });
    const self = (config().value as { members: { profileId: string }[] })
      .members[0]!;
    const secondDirectory = variables.get(second.split("/").at(-1)!)!.value as {
      members: { profileId: string }[];
    };
    const secondSelf = secondDirectory.members[0]!;
    const address = `/ip4/172.20.1.1/tcp/4001/p2p/${owner.node!.peerId}`;
    const legacy = {
      name: "Legacy",
      addresses: [address],
      updatedAt: new Date().toISOString(),
    };
    for (const id of [self.profileId, secondSelf.profileId]) {
      const resource = variables.get(id)!;
      resource.value = legacy;
      resource.cid = await valueCid(legacy);
    }
    await rm(join(owner.env.HOME!, ".ipab", "profiles"), { recursive: true });
    const starts = ports.start.mock.calls.length;
    expect(await accountProfile(owner)).toMatchObject({
      name: "Legacy",
      description: "",
      updatedAt: null,
    });
    await expect(
      lstat(join(owner.env.HOME!, ".ipab", "profiles")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(ports.start.mock.calls.length).toBe(starts);
    const changed = { ...legacy, name: "Different" };
    variables.get(secondSelf.profileId)!.value = changed;
    variables.get(secondSelf.profileId)!.cid = await valueCid(changed);
    await expect(accountProfile(owner)).rejects.toThrow("disagree on name");
    const result = await updateAccountProfile(owner, { name: "Chosen" });
    expect(result.swarms.every((entry) => entry.synchronized)).toBe(true);
    expect(await accountProfile(owner)).toMatchObject({
      name: "Chosen",
      description: "",
    });
    expect(variables.get(self.profileId)!.value).toMatchObject({
      addresses: [address],
      description: "",
    });
  });
  it("never guesses legacy fields on failed reads but allows explicit full initialization and reports unsynchronized memberships", async () => {
    await rm(join(owner.env.HOME!, ".ipab", "profiles"), { recursive: true });
    const starts = ports.start.mock.calls.length;
    fail = (request) =>
      request.method === "GET" ? new Error("offline") : undefined;
    await expect(accountProfile(owner)).rejects.toThrow("transport failure");
    await expect(
      updateAccountProfile(owner, { name: "Explicit" }),
    ).rejects.toThrow("local persistence failed");
    const result = await updateAccountProfile(owner, {
      name: "Explicit",
      description: "Complete personal data",
    });
    expect(result.localPersisted).toBe(true);
    expect(result.swarms).toHaveLength(1);
    expect(result.swarms[0]!.synchronized).toBe(false);
    expect(result.swarms[0]!.error).toContain("transport failure");
    expect(await accountProfile(owner)).toMatchObject({
      name: "Explicit",
      description: "Complete personal data",
    });
    expect(ports.start.mock.calls.length).toBe(starts);
  });
  it("recovers approval retries, gives only a duplicate hint and refuses a fresh intent while one is unconfirmed", async () => {
    const path = await request();
    fail = (request) =>
      request.method === "PUT" && request.url.endsWith(configId)
        ? new TypeError("network down")
        : undefined;
    await expect(approveMembership(owner, path)).rejects.toThrow(
      "Write outcome unknown",
    );
    await expect(
      approveMembership(owner, path, { again: true }),
    ).rejects.toThrow("unconfirmed");
    fail = undefined;
    expect(await approveMembership(owner, path)).toBe(url);
    const diagnostics: string[] = [];
    owner.diagnostic = (text) => {
      diagnostics.push(text);
    };
    expect(await approveMembership(owner, path)).toBe(url);
    expect(diagnostics.join()).toContain("Previously approved");
    expect(await approveMembership(owner, path, { again: true })).toBe(url);
  });
  it("refuses corrupted advisory history or saved operations instead of overwriting a different approval", async () => {
    const path = await request();
    await approveMembership(owner, path);
    const name = (await readdir(credentials(owner))).find((entry) =>
      entry.startsWith("approval-"),
    )!;
    const record = await saved(owner, name);
    await replace(owner, { ...record, owner: uniqueId() }, name);
    await expect(approveMembership(owner, path)).rejects.toThrow(
      "differs from advisory",
    );
    await replace(owner, { ...record, completed: false, request: {} }, name);
    await expect(approveMembership(owner, path)).rejects.toThrow(
      "exact Request",
    );
  });
  it("does not trust missing packages, changed Owner roots, rolled-back epochs or unrelated request bindings", async () => {
    await request();
    await expect(swarmHeader(member, url)).rejects.toThrow(
      "No approved package",
    );
    const path = join(root, "request.json");
    await approveMembership(owner, path);
    await swarmHeader(member, url, true);
    const original = config().value;
    const data = original as Record<string, unknown>;
    scopeOwner = ports.identities.get("member")!.publicKey;
    await expect(swarmHeader(member, url, true)).rejects.toThrow(
      "immutable Scope",
    );
    scopeOwner = ports.identities.get("owner")!.publicKey;
    await changeConfig({ ...data, owner: scopeOwner, epoch: 0 });
    await expect(swarmHeader(member, url, true)).rejects.toThrow(
      "configuration",
    );
    await changeConfig(original);
    const record = await saved(member);
    await replace(member, { ...record, config: { ...data, epoch: 2 } });
    await expect(swarmHeader(member, url, true)).rejects.toThrow("rollback");
    await replace(member, record);
    const members = data.members as Record<string, unknown>[];
    await changeConfig({
      ...data,
      members: members.map((item) =>
        item.publicKey === ports.identities.get("member")!.publicKey
          ? { ...item, approvalId: null }
          : item,
      ),
    });
    await expect(swarmHeader(member, url, true)).rejects.toThrow(
      "Invalid or duplicate member/PeerID/profile binding",
    );
  });
  it("refreshes an authorization rejection once but leaves ordinary CAS and transport errors distinct", async () => {
    await joined();
    const head = await pointer(member, url),
      current = await head.read();
    let rejected = false,
      configReads = 0;
    fail = (request) => {
      if (request.method === "GET" && request.url.endsWith(configId))
        configReads++;
      if (request.method === "PUT" && !rejected) {
        rejected = true;
        return Response.json(
          { error: { code: "forbidden", message: "denied" } },
          { status: 403 },
        );
      }
      return undefined;
    };
    expect(
      await head.write(current.root, current.cid, uniqueId()),
    ).toMatchObject({
      value: { root: current.root },
      cid: current.cid,
    });
    expect(configReads).toBe(1);
    configReads = 0;
    fail = (request) => {
      if (request.method === "GET" && request.url.endsWith(configId))
        configReads++;
      return request.method === "PUT"
        ? Response.json(
            { error: { code: "cas_conflict", message: "changed" } },
            { status: 412 },
          )
        : undefined;
    };
    await expect(
      head.write(current.root, current.cid, uniqueId()),
    ).rejects.toMatchObject({ status: 412 });
    expect(configReads).toBe(0);
    fail = (request) =>
      request.method === "PUT" ? new TypeError("network outage") : undefined;
    await expect(
      head.write(current.root, current.cid, uniqueId()),
    ).rejects.toThrow("Write outcome unknown");
    expect(configReads).toBe(0);
  });
  it("replaces stale HEAD authorization after a resource switch and makes callers recompute CAS", async () => {
    await joined();
    const head = await pointer(member, url),
      current = await head.read();
    let rejected = false;
    fail = async (request) => {
      if (request.method === "PUT" && !rejected) {
        rejected = true;
        const data = config().value as Record<string, unknown>;
        await changeConfig({ ...data, headId: uniqueResourceId() });
        return Response.json(
          { error: { code: "frozen", message: "frozen" } },
          { status: 423 },
        );
      }
      return undefined;
    };
    await expect(
      head.write(current.root, current.cid, uniqueId()),
    ).rejects.toThrow();
  });
  it("resolves the search URI, case-sensitive alias and default Swarm to the same Name", async () => {
    const name = "notes/Hello #1";
    const content = await jsonBundle(
      store,
      { contentType: "application/json" },
      {},
    );
    await publish(owner, content, { swarm: url, name, snapshot: true });
    owner.state!.registerSwarm(url, "Work");
    const pivotOwner = { ...owner, pivot: true };
    await syncPivotReplicationAndIndex(
      pivotOwner,
      url,
      await swarmHeader(pivotOwner, url, true),
    );
    const { matches } = await searchNames(
      pivotOwner,
      "Hello",
      [{ cid: url, alias: "Work" }],
      { kind: "bundle" },
    );
    const path = "notes/Hello%20%231";
    expect(matches.map((item) => item.reference)).toEqual([
      `ipab://${encodeURIComponent(url)}/${path}`,
    ]);
    for (const [reference, selected] of [
      [matches[0]!.reference, undefined],
      [`ipab://Work/${path}`, undefined],
      [`ipab:///${path}`, url],
    ] as const)
      expect(
        await resolveReference(owner, reference, selected, (value) => value),
      ).toEqual({ cid: content, targetCid: content });
  });
  it("binds empty URI Names to the selected snapshot State, never its publication or a user Name", async () => {
    mockSkillRetention();
    const initial = await swarmHeader(owner, url, true);
    owner.state!.registerSwarm(url, "Work");
    for (const [reference, selected] of [
      ["ipab:///", url],
      ["ipab://Work/", undefined],
      [`ipab://${encodeURIComponent(url)}/`, undefined],
    ] as const)
      expect(
        await resolveReference(
          owner,
          reference,
          selected,
          (value) => value,
          false,
          "local-first",
        ),
      ).toEqual({ cid: initial.stateCid, targetCid: initial.stateCid });
    await expect(
      resolveReference(owner, "ipab:///", undefined, (value) => value),
    ).rejects.toThrow("Select");
    expect(initial.stateCid).toBe(initial.head.root);
    const content = await jsonBundle(
      store,
      { contentType: "application/json" },
      {},
    );
    await expect(
      publish(owner, content, { swarm: url, name: "" }),
    ).rejects.toThrow();
    await publish(owner, content, {
      swarm: url,
      name: "notes/root-check",
      snapshot: true,
    });
    const next = await swarmHeader(owner, url, true);
    expect(next.stateCid).not.toBe(initial.stateCid);
    expect(
      await resolveReference(
        owner,
        "ipab://Work/",
        undefined,
        (value) => value,
        true,
        "local-first",
      ),
    ).toEqual({ cid: next.stateCid, targetCid: next.stateCid });
    expect(Object.hasOwn(await snapshotNames(next), "")).toBe(false);
  });
  it("reuses valid caches, refreshes a missing Name once, and diagnoses malformed HEAD/State reads", async () => {
    const first = await swarmHeader(owner, url),
      second = await swarmHeader(owner, url);
    expect(first.source).toBe("network");
    expect(second.source).toBe("cache");
    await expect(
      resolveReference(owner, "ipab://work/missing", url, (value) => value),
    ).rejects.toThrow("not found");
    const data = config().value as Record<string, unknown>,
      id = data.headId as string;
    variables.get(id)!.value = { wrong: true };
    variables.get(id)!.cid = await valueCid(variables.get(id)!.value);
    await expect(swarmHeader(owner, url, true)).rejects.toThrow("HEAD");
  });
  it("bootstraps legacy verified headers from the Publication State CID without refreshing or re-encoding State", async () => {
    const first = await swarmHeader(owner, url, true);
    await syncPivotReplicationAndIndex({ ...owner, pivot: true }, url, first);
    const binding = first.projection!;
    const cached = owner.state!.swarmHeader(binding.account, url) as Record<
      string,
      unknown
    >;
    delete cached.stateCid;
    owner.state!.saveSwarmHeader(binding.account, url, cached);
    const fetcher = vi.fn(owner.fetch);
    const reader = { ...freshContext(owner), fetch: fetcher, pivot: true };
    const project = vi.spyOn(owner.state!, "projectSwarm");
    const result = await searchNames(reader, "absent", [
      { cid: url, alias: "work" },
    ]);
    expect(result.swarms[0]?.source).toBe("cache");
    expect(fetcher).not.toHaveBeenCalled();
    expect(project.mock.calls[0]?.[0].stateCid).toBe(first.stateCid);
    expect(
      (owner.state!.swarmHeader(binding.account, url) as { stateCid: string })
        .stateCid,
    ).toBe(first.stateCid);
  });
  function freshContext(
    source: SwarmContext,
    store: IpfsStore = source.store,
  ): SwarmContext {
    const ctx = { ...source, store };
    delete ctx.identity;
    delete ctx.node;
    delete ctx.sourcePeers;
    delete ctx.finishRead;
    return ctx;
  }
  it("reads warm Open associations locally and refreshes missing, expired, uncached or forced lookups", async () => {
    const type = { contentType: "application/json" };
    const schemaCid = (await encodeSchema(type)).cid.toString();
    const appCid = await jsonBundle(store, appSchema, {
      name: "Reader",
      version: "1.0.0",
      entry: "resources/app.cjs",
    });
    const association = { schemaCid, appCid, argv: ["%"] };
    await setSwarmAssociation(owner, url, association);
    await swarmHeader(owner, url, true);
    const fetcher = vi.fn(owner.fetch);
    const reader = { ...freshContext(owner), fetch: fetcher };
    ports.start.mockClear();
    expect(
      await swarmAssociation(reader, url, schemaCid, "local-first"),
    ).toEqual(association);
    expect(fetcher).not.toHaveBeenCalled();
    expect(ports.start).not.toHaveBeenCalled();
    const missing = (
      await encodeSchema({ contentType: "text/plain" })
    ).cid.toString();
    expect(
      await swarmAssociation(reader, url, missing, "local-first"),
    ).toBeUndefined();
    expect(fetcher).toHaveBeenCalled();
    expect(ports.start).toHaveBeenCalled();
    for (const options of [
      { cacheTtl: 0 },
      { forceRefresh: true },
      { state: new State(join(root, "uncached")) },
    ]) {
      fetcher.mockClear();
      ports.start.mockClear();
      expect(
        await swarmAssociation(
          { ...freshContext(owner), ...options, fetch: fetcher },
          url,
          schemaCid,
          "local-first",
        ),
      ).toEqual(association);
      expect(fetcher).toHaveBeenCalled();
      expect(ports.start).toHaveBeenCalled();
    }
  });
  it("uses only the bound local account for warm search and refreshes expired or forced searches without profiles or node activation", async () => {
    const initial = await swarmHeader(owner, url, true);
    await syncPivotReplicationAndIndex({ ...owner, pivot: true }, url, initial);
    const query = [{ cid: url, alias: "work" }];
    const warm = { ...freshContext(owner), pivot: true };
    const fetcher = vi.fn(owner.fetch);
    warm.fetch = fetcher;
    ports.start.mockClear();
    expect((await searchNames(warm, "absent", query)).swarms[0]?.source).toBe(
      "cache",
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(ports.start).not.toHaveBeenCalled();
    await expect(
      searchNames(
        { ...warm, identity: ports.identities.get("member")! },
        "absent",
        query,
      ),
    ).rejects.toThrow("HOME identity");
    expect(fetcher).not.toHaveBeenCalled();
    const uncachedState = new State(join(root, "uncached-search"));
    await syncPivotReplicationAndIndex(
      { ...owner, state: uncachedState, pivot: true },
      url,
      initial,
    );
    for (const options of [
      { cacheTtl: 0 },
      { forceRefresh: true },
      { state: uncachedState },
    ]) {
      ports.start.mockClear();
      expect(
        (
          await searchNames(
            { ...freshContext(owner), ...options, fetch: fetcher, pivot: true },
            "absent",
            query,
          )
        ).swarms[0]?.source,
      ).toBe("network");
      expect(fetcher).toHaveBeenCalledTimes(3);
      for (const [input, init] of fetcher.mock.calls) {
        const request = new Request(input, init);
        const id = new URL(request.url).pathname.split("/").at(-1)!;
        const value = variables.get(id)?.value;
        expect(
          value && typeof value === "object" && "addresses" in value,
        ).not.toBe(true);
        expect(request.method).toBe("GET");
      }
      expect(ports.start).not.toHaveBeenCalled();
      fetcher.mockClear();
    }
    await expect(
      resolveReference(
        { ...freshContext(owner), fetch: fetcher },
        "ipab://work/absent",
        url,
        () => "unused",
        true,
        "local-first",
      ),
    ).rejects.toThrow("not found");
    expect(fetcher).toHaveBeenCalled();
    await replace(owner, { completed: false }, `transition-${localName(url)}`);
    await expect(
      searchNames(freshContext(owner), "absent", query),
    ).rejects.toThrow("swarm resume");
  });
  it("activates private search content only after a missing block and propagates other content errors", async () => {
    const header = await swarmHeader(owner, url, true);
    await syncPivotReplicationAndIndex({ ...owner, pivot: true }, url, header);
    const bytes = await store.block.get(header.head.root);
    const reader = { ...freshContext(owner), pivot: true };
    reader.forceRefresh = true;
    const query = [{ cid: url, alias: "work" }];
    const mount = vi.spyOn(store, "withLocalSource");
    const privateRpc = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(Uint8Array.from(bytes)));
    ports.start.mockClear();
    vi.spyOn(store.block, "get").mockImplementationOnce(async (cid) => {
      const source = mount.mock.lastCall![0];
      return source.block.get(cid);
    });
    expect((await searchNames(reader, "absent", query)).swarms[0]?.source).toBe(
      "network",
    );
    expect(ports.start).toHaveBeenCalledOnce();
    expect(privateRpc).toHaveBeenCalledOnce();
    await reader.finishRead?.();
    privateRpc.mockClear();
    for (const failure of [
      new ContentError("capacity_exceeded", "oversized State"),
      new Error("corrupt State"),
    ]) {
      const invalid = {
        ...freshContext(owner),
        forceRefresh: true,
        pivot: true,
      };
      ports.start.mockClear();
      vi.mocked(store.block.get).mockRejectedValueOnce(failure);
      await expect(searchNames(invalid, "absent", query)).rejects.toBe(failure);
      expect(ports.start).not.toHaveBeenCalled();
      expect(privateRpc).not.toHaveBeenCalled();
      await invalid.finishRead?.();
    }
  });
  it("does not start private content work after a cancelled authorization or a changed epoch", async () => {
    const value = await jsonBundle(
      owner.store,
      { contentType: "application/json" },
      { data: "fixture" },
    );
    await publish(owner, value, {
      swarm: url,
      name: "guarded",
      snapshot: true,
    });
    await swarmHeader(owner, url, true);
    for (const scenario of ["cancel", "epoch"] as const) {
      const reader = freshContext(owner);
      const mount = vi.spyOn(store, "withLocalSource");
      let notify!: () => void;
      const requestSeen = new Promise<void>((resolve) => {
        notify = resolve;
      });
      if (scenario === "cancel")
        reader.fetch = (_input, init) =>
          new Promise((_resolve, reject) => {
            notify();
            init!.signal!.addEventListener(
              "abort",
              () => {
                reject(new Error("cancelled scope read"));
              },
              { once: true },
            );
          });
      await resolveReference(
        reader,
        "ipab://work/guarded",
        url,
        () => "",
        true,
        "local-first",
      );
      const port = mount.mock.lastCall![0];
      ports.start.mockClear();
      if (scenario === "epoch") {
        const values = config().value as Record<string, unknown>;
        await changeConfig({ ...values, epoch: 2, headId: uniqueResourceId() });
      }
      const controller = new AbortController();
      const pending = expect(
        port.block.get(value, { signal: controller.signal }),
      ).rejects.toThrow(
        scenario === "epoch" ? "retry with --refresh" : "cached read cancelled",
      );
      if (scenario === "cancel") {
        await requestSeen;
        controller.abort(new Error("cached read cancelled"));
      }
      await pending;
      await reader.finishRead!();
      expect(ports.start).not.toHaveBeenCalled();
    }
  });
  it(
    "executes a cached shared App in an isolated CLI child without PowerShell or network reads",
    { tags: ["release-e2e"], timeout: 20000 },
    () =>
      workflow(async () => {
        const home = join(root, "isolated-home");
        await mkdir(join(home, ".ipab", "identity"), { recursive: true });
        const identity = ports.identities.get("owner")!;
        ports.identities.set(home, identity);
        await writeFile(
          join(home, ".ipab", "identity", "key.json"),
          JSON.stringify(identity),
        );
        const dataDir = join(root, "exec-blocks");
        const stateDir = join(root, "exec-state");
        const { State: RealState } =
          await vi.importActual<typeof StateModule>("../src/state.js");
        new RealState(stateDir).close();
        ports.nodes.set(stateDir, ports.nodes.get(owner.stateDir)!);
        const device = {
          ...freshContext(owner, new IpfsStore({ dataDir })),
          stateDir,
          state: new State(stateDir),
          env: { HOME: home },
        };
        try {
          const target = await createSwarm(device, { alias: "warm" });
          const appCid = await fixtureApp(
            device.store,
            "process.stdout.write('cached execution');",
          );
          await publish(device, appCid, {
            swarm: target,
            name: "apps/example",
            snapshot: true,
          });
          await swarmHeader(device, target, true);
          const state = new RealState(device.stateDir);
          try {
            state.registerSwarm(target, "warm");
            state.saveSwarmHeader(
              identity.publicKey,
              target,
              device.state.swarmHeader(identity.publicKey, target),
            );
          } finally {
            state.close();
          }
          const config = join(root, "exec-store.json");
          await writeFile(config, JSON.stringify(device.store.configuration));
          const report = join(root, "exec-processes.json");
          const preload = join(root, "exec-instrumentation.cjs");
          await writeFile(
            preload,
            `const cp = require('node:child_process');
const fs = require('node:fs');
const calls = [];
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const original = cp[name];
  cp[name] = function(command, ...args) {
    if (/(?:^|[\\\\/])(?:powershell|pwsh)(?:\\.exe)?$/i.test(command)) {
      calls.push(String(command));
      throw new Error('Unexpected PowerShell during cached execution');
    }
    return original.call(this, command, ...args);
  };
}
require('node:module').syncBuiltinESMExports();
globalThis.fetch = () => Promise.reject(new Error('Network disabled'));
process.on('exit', () => fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify(calls)));
`,
          );
          const env = { ...process.env };
          for (const key of Object.keys(env))
            if (key.startsWith("IPAB_")) delete env[key];
          const child = spawn(
            process.execPath,
            [
              "--require",
              preload,
              resolve("dist", "main.js"),
              "--state-dir",
              device.stateDir,
              "exec",
              "ipab://warm/apps/example",
            ],
            {
              env: {
                ...env,
                HOME: home,
                USERPROFILE: home,
                TASK_CONTENT_CONFIG: config,
              },
              stdio: ["ignore", "pipe", "pipe"],
              shell: false,
              signal: AbortSignal.timeout(15000),
            },
          );
          const stdout: Buffer[] = [],
            stderr: Buffer[] = [];
          child.stdout.on("data", (bytes: Buffer) => stdout.push(bytes));
          child.stderr.on("data", (bytes: Buffer) => stderr.push(bytes));
          let spawnError: Error | undefined;
          child.once("error", (error) => {
            spawnError = error;
          });
          const code = await new Promise<number | null>((resolve) => {
            child.once("close", resolve);
          });
          if (spawnError) throw spawnError;
          expect(code, Buffer.concat(stderr).toString()).toBe(0);
          expect(Buffer.concat(stdout).toString()).toBe("cached execution");
          expect(JSON.parse(await readFile(report, "utf8"))).toEqual([]);
          const reopened = new RealState(device.stateDir);
          try {
            expect(reopened.runs().at(-1)).toMatchObject({
              appCid,
              status: "succeeded",
              appExitCode: 0,
            });
          } finally {
            reopened.close();
          }
        } finally {
          await device.finishRead?.();
          await device.store.close();
        }
      }),
  );
  it(
    "exports raw and dereferenced warm Artifacts with both transports disabled, then reauthorizes exactly once on an actual missing block",
    { tags: ["release-e2e"] },
    () =>
      workflow(async () => {
        const dataDir = join(root, "isolated-blocks");
        const device = freshContext(owner, new IpfsStore({ dataDir }));
        const contexts = [device];
        const name = "ipab://warm/example";
        try {
          const target = await createSwarm(device, { alias: "warm" });
          const value = await jsonBundle(
            device.store,
            { contentType: "application/json" },
            { hello: "warm" },
          );
          const artifact = await publish(device, value, {
            swarm: target,
            name: "example",
          });
          await swarmHeader(device, target, true);
          const privateRpc = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new Error("Kubo disabled"));
          const newReader = () => {
            const reader = freshContext(device, new IpfsStore({ dataDir }));
            contexts.push(reader);
            return reader;
          };
          const pointerReads = vi.fn(device.fetch);
          for (const raw of [true, false]) {
            const reader = newReader();
            reader.fetch = vi
              .fn<typeof fetch>()
              .mockRejectedValue(new Error("Scope disabled"));
            ports.start.mockClear();
            const result = await resolveReference(
              reader,
              name,
              target,
              () => "",
              raw,
              "local-first",
            );
            expect(result).toEqual({
              targetCid: artifact,
              cid: raw ? artifact : value,
            });
            const out = await getBundle(
              reader.store,
              result.cid,
              join(root, raw ? "raw" : "ordinary"),
            );
            expect(
              JSON.parse(await readFile(join(out, "entry.json"), "utf8")),
            ).toMatchObject(raw ? { value } : { hello: "warm" });
            expect(reader.fetch).not.toHaveBeenCalled();
            expect(ports.start).not.toHaveBeenCalled();
            expect(privateRpc).not.toHaveBeenCalled();
          }
          const missing = join(dataDir, "blocks", artifact),
            bytes = await readFile(missing);
          const corrupt = newReader();
          corrupt.fetch = pointerReads;
          await writeFile(missing, "corrupt");
          await resolveReference(
            corrupt,
            name,
            target,
            () => "",
            true,
            "local-first",
          );
          await expect(corrupt.store.block.get(artifact)).rejects.toThrow(
            /hash verification/,
          );
          expect(pointerReads).not.toHaveBeenCalled();
          expect(ports.start).not.toHaveBeenCalled();
          await rm(missing);
          const reader = newReader();
          reader.fetch = pointerReads;
          const result = await resolveReference(
            reader,
            name,
            target,
            () => "",
            true,
            "local-first",
          );
          expect(pointerReads).not.toHaveBeenCalled();
          expect(ports.start).not.toHaveBeenCalled();
          privateRpc.mockResolvedValueOnce(
            new Response(Uint8Array.from(bytes)),
          );
          const out = await getBundle(
            reader.store,
            result.cid,
            join(root, "recovered"),
          );
          expect(
            JSON.parse(await readFile(join(out, "entry.json"), "utf8")),
          ).toMatchObject({ value });
          expect(ports.start).toHaveBeenCalledOnce();
          expect(pointerReads).toHaveBeenCalled();
          expect(privateRpc).toHaveBeenCalledOnce();
          expect(await readFile(missing)).toEqual(bytes);
        } finally {
          for (const context of contexts) {
            await context.finishRead?.();
            await context.store.close();
          }
        }
      }),
  );
  it("persists creation recovery, binds it to this Owner/service, and never allocates a replacement for unknown recovery", async () => {
    await expect(createSwarm(owner, { resume: uniqueId() })).rejects.toThrow(
      "Unknown creation",
    );
    const directory = credentials(owner),
      name = (await readdir(directory)).find((name) =>
        name.startsWith("creation-"),
      )!;
    const op = name.slice("creation-".length, -".json".length),
      record = await saved(owner, name);
    const originalHead = await (await pointer(owner, url)).read();
    const seeds = vi
      .spyOn(templateSources, "seedTemplateSource")
      .mockRejectedValue(new Error("packaged resources changed"))
      .mockClear();
    try {
      expect(await createSwarm(owner, { resume: op })).toBe(url);
      expect(seeds).not.toHaveBeenCalled();
      expect((await (await pointer(owner, url)).read()).root).toBe(
        originalHead.root,
      );
    } finally {
      seeds.mockRestore();
    }
    await replace(owner, { ...record, owner: uniqueId() }, name);
    await expect(createSwarm(owner, { resume: op })).rejects.toThrow(
      "another Owner",
    );
    await expect(
      createSwarm(owner, { service: "https://foreign.example" }),
    ).rejects.toThrow("origin-bound");
    const withoutKey = { ...owner };
    delete withoutKey.pointerApiKey;
    await expect(createSwarm(withoutKey)).rejects.toThrow();
    await expect(createSwarm(owner, { resume: "invalid" })).rejects.toThrow(
      "resume",
    );
    await expect(swarmHeader(member, url)).rejects.toThrow("No local Request");
  });
  it("blocks normal Owner changes while a switch is incomplete and validates its closure before retirement", async () => {
    const record = {
      owner: ports.identities.get("owner")!.publicKey,
      url,
      operation: uniqueId(),
      completed: false,
    };
    await replace(owner, record, `transition-${localName(url)}`);
    await expect(updateSwarm(owner, url, { name: "blocked" })).rejects.toThrow(
      "incomplete",
    );
    await expect(swarmHeader(owner, url, true)).rejects.toThrow("incomplete");
    await replace(
      owner,
      { ...record, completed: true },
      `transition-${localName(url)}`,
    );
    await resumeRemoval(owner, url);
  });
  it("keeps publish conflicts separate from import/transport failure and retains the explicit candidate baseline", async () => {
    const content = await jsonBundle(
      store,
      { contentType: "application/json" },
      { hello: true },
    );
    await expect(publish(owner, content, { name: "name" })).rejects.toThrow(
      "selected Swarm",
    );
    await expect(
      publish(owner, content, {
        swarm: url,
        name: "name",
        snapshot: true,
        expect: content,
      }),
    ).rejects.toThrow("occupied");
    await publish(owner, content, { swarm: url, name: "name", snapshot: true });
    await expect(
      publish(owner, content, { swarm: url, name: "name", snapshot: true }),
    ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
    ports.provide.mockRejectedValueOnce(new Error("import failed"));
    await expect(
      publish(owner, content, { swarm: url, name: "transport" }),
    ).rejects.toThrow("import failed");
    fail = (request) =>
      request.method === "PUT" ? new TypeError("result unknown") : undefined;
    await expect(
      publish(owner, content, { swarm: url, name: "new", snapshot: true }),
    ).rejects.toMatchObject({ code: "HEAD_UNCONFIRMED" });
    fail = (request) =>
      request.method === "PUT"
        ? Response.json(
            { error: { code: "cas_conflict", message: "busy" } },
            { status: 412 },
          )
        : undefined;
    await expect(
      publish(owner, content, { swarm: url, name: "new", snapshot: true }),
    ).rejects.toThrow("busy");
  });
  it(
    "pins fixed CIDs through the private source, reuses verified local content and rejects corruption",
    { tags: ["release-e2e"] },
    () =>
      workflow(async () => {
        const actualState =
          await vi.importActual<typeof StateModule>("../src/state.js");
        const actualPins =
          await vi.importActual<typeof pinModule>("../src/pins.js");
        const payload = await jsonBundle(
          store,
          { contentType: "application/json" },
          { fixed: true },
        );
        const dataDir = join(root, "fixed-cid-source");
        const device = freshContext(owner, new IpfsStore({ dataDir }));
        const state = new actualState.State(join(root, "fixed-cid-state"));
        device.state = state;
        state.registerSwarm(url, "work");
        const rpc = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(async (input) => {
            const address = new URL(
              input instanceof Request ? input.url : input.toString(),
            );
            const cid = address.searchParams.get("arg");
            if (!address.pathname.endsWith("/block/get") || !cid)
              throw new Error("Unexpected private-source request");
            return new Response(Uint8Array.from(await store.block.get(cid)));
          });
        try {
          vi.mocked(pinModule.pinCid).mockImplementationOnce(actualPins.pinCid);
          await pinNameSubscription(device, payload, url);
          expect(rpc).toHaveBeenCalled();
          expect(state.contentPin(payload)).toMatchObject({
            cid: payload,
            swarm: null,
          });
          const cached = freshContext(device, new IpfsStore({ dataDir }));
          cached.state = state;
          const started = ports.start.mock.calls.length;
          rpc.mockClear();
          try {
            vi.mocked(pinModule.pinCid).mockImplementationOnce(
              actualPins.pinCid,
            );
            await pinNameSubscription(cached, payload, url);
            expect(rpc).not.toHaveBeenCalled();
            expect(ports.start.mock.calls).toHaveLength(started);
          } finally {
            await cached.finishRead?.();
            await cached.store.close();
          }
          await writeFile(join(dataDir, "blocks", payload), "corrupt");
          const corrupt = freshContext(device, new IpfsStore({ dataDir }));
          corrupt.state = state;
          try {
            await expect(
              pinNameSubscription(corrupt, payload, url),
            ).rejects.toThrow("Cannot read or verify bundle content");
            expect(rpc).not.toHaveBeenCalled();
            expect(ports.start.mock.calls).toHaveLength(started);
          } finally {
            await corrupt.finishRead?.();
            await corrupt.store.close();
          }
        } finally {
          await device.finishRead?.();
          await device.store.close();
          state.close();
          rpc.mockRestore();
        }
      }),
  );
  it("supports v7 UnixFS root shallow publish with offline siblings, unpublish with parent pruning, and nested Bundle search", async () => {
    const initial = await swarmHeader(owner, url, true);
    expect(CID.parse(initial.head.root).code).toBe(0x70);
    expect(initial.stateCid).toBe(initial.head.root);

    const doc = await jsonBundle(
      store,
      { contentType: "application/json" },
      { topic: "v7-design" },
    );
    const artifact = await publish(owner, doc, {
      swarm: url,
      name: "docs/specs/v7",
    });

    // Non-Pivot search fails explicitly when no Pivot search service is available (no silent partial fallback)
    await expect(
      searchNames(owner, "specs/v7", [{ cid: url, alias: "work" }]),
    ).rejects.toThrow("No Pivot search service is available");

    // Self-Pivot search finds the published path after Pivot indexing
    const pivotOwner = { ...owner, pivot: true };
    const afterPub = await swarmHeader(pivotOwner, url, true);
    await syncPivotReplicationAndIndex(pivotOwner, url, afterPub);
    const found = await searchNames(
      pivotOwner,
      "specs/v7",
      [{ cid: url, alias: "work" }],
      { kind: "bundle" },
    );
    expect(found.matches).toEqual([
      expect.objectContaining({
        name: "docs/specs/v7",
        targetCid: artifact,
        kind: "bundle",
      }),
    ]);

    // Simulate an offline sibling subtree: block reads for ipab/templates/web-app fail
    const webAppCid = (await resolveUnixfsPath(
      store,
      CID.parse(afterPub.stateCid),
      "ipab/templates/web-app",
    ))!.toString();
    const origGet = store.block.get.bind(store.block);
    const spy = vi.spyOn(store.block, "get").mockImplementation((cid, opts) => {
      if (cid === webAppCid)
        return Promise.reject(new ContentError("missing_block", "offline"));
      return origGet(cid, opts);
    });
    try {
      // Shallow publish succeeds without fetching the offline sibling
      const doc2 = await jsonBundle(
        store,
        { contentType: "application/json" },
        { topic: "v7-other" },
      );
      const artifact2 = await publish(owner, doc2, {
        swarm: url,
        name: "notes/deep/leaf",
      });
      expect(
        (
          await resolveReference(
            owner,
            formatNameReference(url, "notes/deep/leaf"),
            undefined,
            (v) => v,
          )
        ).cid,
      ).toBe(doc2);

      // Incremental Pivot indexing skips the unchanged offline sibling subtree and indexes the new path!
      const afterSecondPub = await swarmHeader(pivotOwner, url, true);
      const indexResult = await indexV7UnixfsSwarm(
        pivotOwner.state!,
        store,
        url,
        afterSecondPub.stateCid,
        {
          skipRootFiles: new Set([
            ".bundle.yaml",
            ".bundle-type.yaml",
            "entry.json",
          ]),
        },
      );
      expect(indexResult.skippedSubtrees).toBeGreaterThan(0);
      const indexedSearch = await searchNames(
        pivotOwner,
        "deep/leaf",
        [{ cid: url, alias: "work" }],
        { kind: "bundle" },
      );
      expect(indexedSearch.matches).toEqual([
        expect.objectContaining({
          name: "notes/deep/leaf",
          targetCid: artifact2,
        }),
      ]);

      // Unpublish removes the leaf and prunes empty intermediate directories (notes/deep and notes)
      const removed = await unpublish(owner, {
        swarm: url,
        name: "notes/deep/leaf",
        expect: artifact2,
      });
      expect(removed).toEqual({
        name: "notes/deep/leaf",
        targetCid: artifact2,
      });
      const afterDelete = await swarmHeader(owner, url, true);
      expect(
        await resolveUnixfsPath(
          store,
          CID.parse(afterDelete.stateCid),
          "notes",
        ),
      ).toBeUndefined();
      // Sibling path docs/specs/v7 remains intact
      expect(
        (
          await resolveUnixfsPath(
            store,
            CID.parse(afterDelete.stateCid),
            "docs/specs/v7",
          )
        )?.toString(),
      ).toBe(artifact);
    } finally {
      spy.mockRestore();
    }
  });
  describe("publication pin retention", { tags: ["release-e2e"] }, () => {
    let device: SwarmContext;
    let target: string;
    let state: StateModule.State;
    let actualPins: typeof pinModule;
    let provider: typeof ProviderModule;
    let dataDir: string;
    let pendingSetup: Promise<void> | undefined;
    let deviceOpened = false;
    let stateOpened = false;
    beforeEach(() => {
      deviceOpened = false;
      stateOpened = false;
      pendingSetup = (async () => {
        const actualState =
          await vi.importActual<typeof StateModule>("../src/state.js");
        actualPins = await vi.importActual<typeof pinModule>("../src/pins.js");
        provider = await vi.importActual<typeof ProviderModule>(
          "../src/content-provider.js",
        );
        dataDir = join(root, "publication-pins");
        device = freshContext(owner, new IpfsStore({ dataDir }));
        deviceOpened = true;
        target = await createSwarm(device);
        state = new actualState.State(join(root, "publication-state"));
        stateOpened = true;
        device.state = state;
        state.registerSwarm(target, "work");
        const scopeFetch = device.fetch!;
        device.fetch = async (input, init) => {
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes("/api/v0/dag/import")) {
            const body = init?.body;
            if (!(body instanceof FormData))
              throw new Error("Expected CAR FormData");
            const file = body.get("file");
            if (!(file instanceof Blob)) throw new Error("Expected CAR Blob");
            const car = await CarBlockIterator.fromBytes(
              new Uint8Array(await file.arrayBuffer()),
            );
            return new Response(
              (await car.getRoots())
                .map((cid) =>
                  JSON.stringify({ Root: { Cid: { "/": cid.toString() } } }),
                )
                .join("\n"),
            );
          }
          if (url.includes("/api/v0/pin/add")) {
            const arg = new URL(url).searchParams.get("arg") ?? "";
            return Response.json({ Pins: [arg] });
          }
          return scopeFetch(input, init);
        };
      })();
      return pendingSetup;
    });
    afterEach(async () => {
      if (pendingSetup) await Promise.allSettled([pendingSetup]);
      if (pendingWorkflow) await Promise.allSettled([pendingWorkflow]);
      if (deviceOpened) {
        await device.finishRead?.();
        await device.store.close();
      }
      if (stateOpened) state.close();
    });
    it.each(["publish", "register"] as const)(
      "retains and uploads only the new State and operation content during %s with missing unrelated content",
      async (operation) => {
        const initial = await swarmHeader(device, target, true);
        const missing = CID.createV1(
          0x55,
          await sha256.digest(new TextEncoder().encode("unavailable content")),
        );
        const stateCid = await writeSnapshot(device.store, {
          ...initial.snapshot,
          names: { ...initial.snapshot.names, unavailable: missing },
        });
        const bytes = dagCbor.encode({ v: 1, state: CID.parse(stateCid) });
        const root = CID.createV1(dagCbor.code, await sha256.digest(bytes));
        await device.store.put(root, bytes);
        const head = await pointer(device, target);
        await head.write(root.toString(), initial.head.cid, uniqueId());
        const source = await jsonBundle(
          device.store,
          { contentType: "application/json" },
          { source: true },
        );
        const app = await jsonBundle(device.store, appSchema, {
          name: "Reader",
          version: "1.0.0",
          entry: "resources/app.cjs",
          source: { cid: source },
        });
        const schemaCid = (
          await encodeSchema({ contentType: "application/json" })
        ).cid.toString();
        const get = vi.spyOn(device.store.block, "get");
        ports.provide.mockImplementationOnce(provider.provideContent);
        if (operation === "publish") {
          vi.mocked(pinModule.pinCid).mockImplementationOnce(actualPins.pinCid);
          await publish(device, app, { swarm: target, name: "apps/reader" });
        } else
          await setSwarmAssociation(device, target, {
            schemaCid,
            appCid: app,
            argv: ["%"],
          });
        const latest = await swarmHeader(device, target, true);
        expect(latest.snapshot.names.unavailable?.equals(missing)).toBe(true);
        expect(
          latest.snapshot.names[
            operation === "publish"
              ? "apps/reader"
              : `ipab/registry/${schemaCid}`
          ]?.toString(),
        ).toBe(app);
        expect(get.mock.calls.some(([cid]) => cid === missing.toString())).toBe(
          false,
        );
        await device.store.gc();
        const reader = new IpfsStore({ dataDir });
        try {
          for (const cid of [latest.head.root, latest.stateCid, app, source])
            expect(await reader.block.get(cid)).toBeInstanceOf(Uint8Array);
        } finally {
          await reader.close();
        }
      },
    );
    it("protects publication payloads with ordinary CID pins and safely advances following Names without hidden duplicate current-payload owners", async () => {
      pendingWorkflow = (async () => {
        const first = await jsonBundle(
          device.store,
          { contentType: "application/json" },
          { version: 1 },
        );
        vi.mocked(pinModule.pinCid).mockImplementationOnce(actualPins.pinCid);
        ports.provide.mockImplementationOnce(provider.provideContent);
        const baseline = await publish(device, first, {
          swarm: target,
          name: "notes/example",
        });
        const reference = formatNameReference(target, "notes/example");
        await pinNameSubscription(device, reference);
        expect(state.contentPin(first)).toMatchObject({
          cid: first,
          swarm: null,
        });
        const next = await jsonBundle(
          device.store,
          { contentType: "application/json" },
          { version: 2 },
        );
        vi.mocked(pinModule.pinCid).mockImplementationOnce(actualPins.pinCid);
        ports.provide.mockImplementationOnce(provider.provideContent);
        const artifact = await publish(device, next, {
          swarm: target,
          name: "notes/example",
          expect: baseline,
        });
        const following = state.contentPin(reference)!;
        expect(following).toMatchObject({
          cid: next,
          targetCid: artifact,
          freshness: "current",
        });
        expect(state.hold(following.owner)!.roots).not.toContain(first);
        await actualPins.unpin(state, reference);
        await actualPins.unpin(state, next);
        await device.store.gc();
        const reader = new IpfsStore({ dataDir });
        try {
          await expect(reader.block.get(next)).rejects.toThrow();
          expect(await reader.block.get(first)).toBeInstanceOf(Uint8Array);
        } finally {
          await reader.close();
        }
      })();
      await pendingWorkflow;
    });
    it("keeps explicitly snapshotted publication payloads after releasing their ordinary CID pins", async () => {
      pendingWorkflow = (async () => {
        const snapshot = await jsonBundle(
          device.store,
          { contentType: "application/json" },
          { snapshot: true },
        );
        vi.mocked(pinModule.pinCid).mockImplementationOnce(actualPins.pinCid);
        ports.provide.mockImplementationOnce(provider.provideContent);
        await publish(device, snapshot, {
          swarm: target,
          name: "notes/snapshot",
          snapshot: true,
        });
        await actualPins.unpin(state, snapshot);
        await device.store.gc();
        const snapshotReader = new IpfsStore({ dataDir });
        try {
          expect(await snapshotReader.block.get(snapshot)).toBeInstanceOf(
            Uint8Array,
          );
          expect(state.contentPin(snapshot)).toBeUndefined();
        } finally {
          await snapshotReader.close();
        }
      })();
      await pendingWorkflow;
    });
  });
  it("reports an already committed publication distinctly when the following HEAD refresh fails", async () => {
    const content = await jsonBundle(
      store,
      { contentType: "application/json" },
      { value: "fixture" },
    );
    let written = false;
    fail = (request) => {
      if (request.method === "PUT") written = true;
      else if (written && request.method === "GET")
        return new TypeError("refresh unavailable");
      return undefined;
    };
    await expect(
      publish(owner, content, { swarm: url, name: "committed" }),
    ).rejects.toThrow("Publication committed");
  });
  it("bounds public text/profile input and does not accept unknown update or search targets", async () => {
    await expect(updateSwarm(owner, url, {})).rejects.toThrow("requires name");
    await expect(
      updateSwarm(owner, url, { name: "x".repeat(257) }),
    ).rejects.toThrow("limit");
    await expect(
      updateAccountProfile(owner, { name: "x".repeat(257) }),
    ).rejects.toThrow("limit");
    await expect(
      updateProfile(owner, url, { addresses: Array<string>(17).fill("bad") }),
    ).rejects.toThrow("16");
    await expect(
      updateProfile(owner, url, { addresses: ["invalid"] }),
    ).rejects.toThrow("multiaddr");
    await expect(searchNames(owner, "\u0000", [])).rejects.toThrow("controls");
    await expect(frozenPublicationClosure(store, uniqueId())).rejects.toThrow();
  });
  it("rejects damaged organization/member/bootstrap records rather than silently replacing its pinned trust root", async () => {
    const original = config().value as Record<string, unknown>,
      members = original.members as Record<string, unknown>[];
    const first = members[0]!;
    for (const value of [
      { ...original, v: 4 },
      { ...original, v: "1" },
      { ...original, v: "2" },
      { ...original, v: "3" },
      { ...original, v: true },
      { ...original, v: [1] },
      { ...original, extra: true },
      { ...original, scopeId: uniqueResourceId() },
      { ...original, owner: "invalid" },
      { ...original, name: 3 },
      { ...original, description: 3 },
      { ...original, headId: "invalid" },
      { ...original, epoch: "1" },
      { ...original, bootstrap: null },
      { ...original, members: [] },
      { ...original, members: [first, first] },
      { ...original, members: [{ ...first, approvalId: uniqueResourceId() }] },
      { ...original, members: [{ ...first, encryptionKey: 3 }] },
      { ...original, members: [{ ...first, profileId: "bad" }] },
      { ...original, members: [{ ...first, requestId: "bad" }] },
      {
        ...original,
        members: [
          { ...first, publicKey: ports.identities.get("member")!.publicKey },
        ],
      },
      { ...original, bootstrap: [123] },
      { ...original, bootstrap: ["not-a-multiaddr"] },
      { ...original, bootstrap: ["/ip4/10.0.0.1/tcp/4001/p2p/Foreign"] },
    ]) {
      await changeConfig(value);
      await expect(swarmHeader(owner, url, true)).rejects.toThrow();
    }
    await changeConfig(original);
    const record = await saved(owner);
    delete record.secret;
    await replace(owner, record);
    await expect(swarmHeader(owner, url, true)).rejects.toThrow(
      "no system recovery",
    );
  });
  it("rejects corrupt public profiles or changed PeerID binding before selecting a provider", async () => {
    const data = config().value as Record<string, unknown>,
      first = (data.members as Record<string, unknown>[])[0]!;
    const profile = variables.get(first.profileId as string)!,
      original = profile.value;
    for (const value of [
      {
        name: "Profile",
        description: 123,
        addresses: [],
        updatedAt: new Date().toISOString(),
      },
      {
        name: "Profile",
        description: "x".repeat(2049),
        addresses: [],
        updatedAt: new Date().toISOString(),
      },
      { name: "Profile", addresses: [], updatedAt: "invalid" },
      {
        name: "Profile",
        addresses: [],
        updatedAt: new Date().toISOString(),
        extra: true,
      },
      {
        name: "Profile",
        addresses: [123],
        updatedAt: new Date().toISOString(),
      },
      {
        name: "Profile",
        addresses: ["/ip4/10.0.0.1/tcp/4001/p2p/Foreign"],
        updatedAt: new Date().toISOString(),
      },
    ]) {
      profile.value = value;
      profile.cid = await valueCid(value);
      await expect(swarmHeader(owner, url, true)).rejects.toThrow();
    }
    profile.value = original;
    profile.cid = await valueCid(original);
    const node = ports.nodes.get(owner.stateDir)!.node;
    ports.start.mockResolvedValueOnce({ ...node, peerId: "wrong" });
    await expect(swarmHeader(owner, url, true)).rejects.toThrow(
      "PeerID differs",
    );
  });
  it("rejects tampered encrypted packages and changed saved Owner bindings", async () => {
    const path = await joined(),
      record = await saved(member),
      original = config().value as Record<string, unknown>;
    await replace(member, {
      ...record,
      owner: ports.identities.get("member")!.publicKey,
    });
    await expect(swarmHeader(member, url, true)).rejects.toThrow(
      "Pinned Owner",
    );
    await replace(member, record);
    const members = original.members as {
      publicKey: string;
      approvalId: string | null;
    }[];
    const currentMember = members.find(
      (item) => item.publicKey === ports.identities.get("member")!.publicKey,
    )!;
    const approvalResource = variables.get(currentMember.approvalId!)!;
    const originalApproval = approvalResource.value as {
      v: 2;
      ciphertext: string;
    };
    const tamperedBytes = Buffer.from(originalApproval.ciphertext, "base64url");
    tamperedBytes[tamperedBytes.length - 1] =
      tamperedBytes[tamperedBytes.length - 1]! ^ 0xff;
    const tamperedApproval = {
      v: 2 as const,
      ciphertext: tamperedBytes.toString("base64url"),
    };
    approvalResource.value = tamperedApproval;
    approvalResource.cid = await valueCid(tamperedApproval);
    // Clear cached secret so member must unseal its Approval Variable and verify dual-ECDH authentication.
    const withoutSecret = { ...record };
    delete withoutSecret.secret;
    await replace(member, withoutSecret);
    await expect(swarmHeader(member, url, true)).rejects.toThrow(
      "decrypt or authenticate",
    );
    approvalResource.value = originalApproval;
    approvalResource.cid = await valueCid(originalApproval);
    await replace(member, record);
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      unknown
    >;
    const { importPrivateKeyPkcs8 } =
      await import("@ipab/bundle/pointer/crypto");
    const changed = {
      ...raw,
      owner: ports.identities.get("member")!.publicKey,
    };
    const body = Object.fromEntries(
      Object.entries(changed).filter(([key]) => key !== "signature"),
    );
    const signature = await signEd25519(
      await importPrivateKeyPkcs8(ports.identities.get("member")!.privateKey),
      JSON.stringify(["IPAB-REQUEST/2", body]),
    );
    await writeFile(path, JSON.stringify({ ...body, signature }));
    await expect(approveMembership(owner, path)).rejects.toThrow(
      "different Owner",
    );
  });
  it("never retires an old HEAD when a resumable switch lacks its complete closure, and tolerates already-retired resource replies", async () => {
    await joined();
    const memberKey = ports.identities.get("member")!.publicKey;
    fail = (request) =>
      request.method === "POST" &&
      new URL(request.url).pathname.split("/").filter(Boolean).length === 2
        ? Response.json(
            { error: { code: "unavailable", message: "allocation failed" } },
            { status: 503 },
          )
        : undefined;
    await expect(removeMember(owner, url, memberKey)).rejects.toThrow(
      "incomplete",
    );
    fail = undefined;
    const name = `transition-${localName(url)}`,
      record = await saved(owner, name);
    const missing = { ...record };
    delete missing.finalClosureRoots;
    await replace(owner, missing, name);
    await expect(resumeRemoval(owner, url)).rejects.toThrow(
      "closure is missing",
    );
    await replace(owner, { ...record, url: "https://other.example" }, name);
    await expect(resumeRemoval(owner, url)).rejects.toThrow("owned by");
    await replace(owner, record, name);
    const old = record.oldConfig as Record<string, unknown>,
      members = old.members as Record<string, unknown>[];
    const profile = members.find((item) => item.publicKey === memberKey)!
      .profileId as string;
    const head = old.headId as string;
    fail = (request) =>
      (request.method === "DELETE" &&
        (request.url.endsWith(profile) || request.url.endsWith(head))) ||
      (request.method === "POST" && request.url.endsWith(`${profile}/freeze`))
        ? Response.json(
            { error: { code: "deleted", message: "already retired" } },
            { status: 410 },
          )
        : undefined;
    await resumeRemoval(owner, url);
    expect((await saved(owner, name)).completed).toBe(true);
    expect(
      (await swarmHeader(owner, url, true)).snapshot.stateBundle?.configUrl,
    ).toBe(url);
  });
  it("keeps network failures in profile retirement resumable rather than reporting them as successful cleanup", async () => {
    await joined();
    const data = config().value as Record<string, unknown>,
      members = data.members as Record<string, unknown>[];
    const profile = members.find(
      (item) => item.publicKey === ports.identities.get("member")!.publicKey,
    )!.profileId as string;
    fail = (request) =>
      request.method === "POST" && request.url.endsWith(`${profile}/freeze`)
        ? new TypeError("retirement network failed")
        : undefined;
    await expect(
      removeMember(owner, url, ports.identities.get("member")!.publicKey),
    ).rejects.toThrow("Write outcome unknown");
    expect(
      (await saved(owner, `transition-${localName(url)}`)).completed,
    ).not.toBe(true);
    fail = undefined;
    await resumeRemoval(owner, url);
    expect((await saved(owner, `transition-${localName(url)}`)).completed).toBe(
      true,
    );
  });
  it("rejects wire peerId in Config v3 and rejects legacy Request v1 during approval", async () => {
    const rawResource = variables.get(configId)!;
    const originalWire = structuredClone(rawResource.value) as Record<
      string,
      Variable["value"]
    >;
    const members = originalWire.members as Record<string, Variable["value"]>[];
    const withWirePeer = {
      ...originalWire,
      members: members.map((item) => ({ ...item, peerId: "UnexpectedPeer" })),
    };
    rawResource.value = withWirePeer;
    rawResource.cid = await valueCid(withWirePeer);
    await expect(swarmHeader(owner, url, true)).rejects.toThrow(
      "Invalid or duplicate member/PeerID/profile binding",
    );
    rawResource.value = originalWire;
    rawResource.cid = await valueCid(originalWire);
    const legacyPath = join(root, "legacy-v1-request.json");
    await writeFile(
      legacyPath,
      JSON.stringify({
        v: 1,
        id: uniqueId(),
        requestedAt: new Date().toISOString(),
        configUrl: url,
        scopeId: originalWire.scopeId,
        owner: originalWire.owner,
        name: "Legacy",
        member: ports.identities.get("member")!.publicKey,
        encryptionKey: encryptionIdentity().publicKey,
        peerId: ports.nodes.get(member.stateDir)!.node.peerId,
        peerPublicKey: ports.identities.get("member")!.publicKey,
        peerSignature: "A".repeat(86),
        signature: "A".repeat(86),
      }),
    );
    await expect(approveMembership(owner, legacyPath)).rejects.toThrow(
      "Legacy Request v1 is unsupported",
    );
  });
  it("enforces Ordinary vs Pivot certificate permissions and issues ScopeWriteReceipt via Pivot confirmation", async () => {
    // Ordinary member joins with default role="ordinary": cert grants ONLY [profileId], not headId.
    await joined("ordinary");
    const ordinarySaved = await saved(member);
    const ordinaryCert = (
      ordinarySaved.secret as { certificate: { body: { write: string[] } } }
    ).certificate;
    const currentConfig = config().value as unknown as Organization;
    const ordinaryEntry = currentConfig.members.find(
      (entry) => entry.publicKey === ports.identities.get("member")!.publicKey,
    )!;
    expect(ordinaryEntry.role).toBe("ordinary");
    expect(ordinaryCert.body.write).toEqual([ordinaryEntry.profileId]);
    expect(ordinaryCert.body.write).not.toContain(currentConfig.headId);

    // Ordinary member cannot self-promote to Pivot via Profile pivot: true.
    await updateProfile(member, url, { pivot: true });
    expect((await swarmMembers(owner, url, true)).members[1]!.pivot).toBe(
      false,
    );

    // Owner toggles Pivot role on itself -> Config v3 role becomes "pivot" and Owner can issue ScopeWriteReceipt.
    await updateProfile(owner, url, { pivot: true });
    expect((await swarmMembers(owner, url, true)).members[0]!.pivot).toBe(true);

    // Pivot member joins with role="pivot": cert grants [headId, profileId].
    const pivotKeys = await generateKeyPair();
    const pivotState = join(root, "pivot-role");
    await mkdir(pivotState);
    ports.identities.set(pivotState, {
      publicKey: pivotKeys.publicRaw,
      privateKey: pivotKeys.privatePkcs8,
    });
    ports.nodes.set(pivotState, {
      node: {
        ...ports.nodes.get(member.stateDir)!.node,
        repo: join(pivotState, "repo"),
        peerId: derivePeerId(pivotKeys.publicRaw),
      },
      key: pivotKeys,
    });
    const pivotMember: SwarmContext = {
      ...member,
      stateDir: pivotState,
      env: { HOME: pivotState },
      state: new State(pivotState),
    };
    delete pivotMember.identity;
    delete pivotMember.node;
    pivotMember.state!.registerSwarm(url, "work");
    const pivotReqPath = join(root, "pivot-request.json");
    const pivotReq = await requestMembership(pivotMember, url, {
      output: pivotReqPath,
      role: "pivot",
    });
    expect(pivotReq.request.role).toBe("pivot");
    await approveMembership(owner, pivotReqPath);
    await swarmHeader(pivotMember, url, true);
    const pivotSaved = await saved(pivotMember);
    const pivotCert = (
      pivotSaved.secret as { certificate: { body: { write: string[] } } }
    ).certificate;
    const afterConfig = config().value as unknown as Organization;
    const pivotEntry = afterConfig.members.find(
      (entry) => entry.publicKey === pivotKeys.publicRaw,
    )!;
    expect(pivotEntry.role).toBe("pivot");
    expect(pivotCert.body.write).toEqual([
      afterConfig.headId,
      pivotEntry.profileId,
    ]);
    expect(
      (await swarmMembers(owner, url, true)).members.find(
        (m) => m.publicKey === pivotKeys.publicRaw,
      )!.pivot,
    ).toBe(true);

    // Ordinary member publishes using Pivot-issued ScopeWriteReceipt over /x/ipab-pivot/1.0.0.
    let putSubject: string | null = null;
    const baseMemberFetch = member.fetch!;
    member.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "PUT" && req.url.endsWith(`/${afterConfig.headId}`))
        putSubject = req.headers.get("x-ipab-subject");
      return baseMemberFetch(input, init);
    };
    const pin = vi.spyOn(pivotService, "pinPublication").mockResolvedValue();
    const payload = await jsonBundle(
      store,
      { contentType: "application/json" },
      { via: "receipt" },
    );
    delete member.confirmPublication;
    member.requestPivotReceipt = (_pivot, request, signal) =>
      handlePivotReceiptRequest(owner, url, request, signal);
    const ownerIdentity = ports.identities.get("owner")!;
    await publish(member, payload, {
      swarm: url,
      name: "notes/via-receipt",
    });
    expect(pin).toHaveBeenCalled();
    expect(putSubject).toBe(ownerIdentity.publicKey);
    pivotMember.state!.close();
  });
  it("uses an independently owned State when none is passed and distinguishes missing selection, cache and artifact format failures", async () => {
    const context = { ...owner };
    delete context.state;
    expect((await swarmHeader(context, url)).head.root).toBeTruthy();
    await expect(
      resolveReference(owner, "ipab:///missing", undefined, (value) => value),
    ).rejects.toThrow("Select");
    const plain = await jsonBundle(
      store,
      { contentType: "application/json" },
      { not: "Artifact" },
    );
    await expect(
      publish(owner, plain, { swarm: url, name: "update", expect: plain }),
    ).rejects.toThrow("Edit conflict");
    await expect(searchNames(owner, "", [])).rejects.toThrow("1..256");
  });
});
