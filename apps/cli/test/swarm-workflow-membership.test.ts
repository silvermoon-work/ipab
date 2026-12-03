import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
  lstat,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import type * as TimersModule from "node:timers/promises";
import { basename, join, relative } from "node:path";
import type * as Sqlite from "node:sqlite";
import type { IpfsStore } from "@ipab/ipfs-store";
import { ContentError } from "@ipab/ipfs-store";

import { signEd25519, type KeyPair } from "@ipab/bundle/pointer/crypto";
import {
  uniqueId,
  uniqueResourceId,
  valueCid,
  type Variable,
} from "@ipab/bundle/pointer/scope";
import type * as IdentityModule from "../src/identity.js";
import type * as KuboModule from "../src/kubo.js";
import type * as ProviderModule from "../src/content-provider.js";
import type * as StateModule from "../src/state.js";
import type { Identity } from "../src/identity.js";
import { type KuboNode } from "../src/kubo.js";
import { State } from "../src/state.js";
import {
  approveMembership,
  createSwarm,
  exportRequest,
  jsonBundle,
  pointer,
  publish,
  removeMember,
  requestMembership,
  resolveReference,
  resumeRemoval,
  swarmHeader,
  sharedSwarmStatus,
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
} from "../src/swarm.js";
import {
  networkingBinding,
  writeNetworkingSnapshot,
  readNetworkingSnapshot,
  type NetworkingSnapshot,
} from "../src/swarm-observations.js";

import type * as pinModule from "../src/pins.js";

import type { WorkflowPorts } from "./swarm-workflow-mocks.js";
import {
  createWorkflowHarness,
  localName,
  type FailHandler,
  type Resource,
} from "./swarm-workflow-harness.js";

const ports: WorkflowPorts = vi.hoisted(() => ({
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
  State: (await import("./swarm-workflow-mocks.js")).createMockStateClass(
    ports,
  ),
}));

describe(
  "swarm workflow: membership, requests, profiles, and inspection",
  { tags: ["mock"] },
  () => {
    const harness = createWorkflowHarness(ports);
    const {
      workflow,
      credentials,
      snapshotNames,
      saved,
      replace,
      request,
      joined,
      config,
      changeConfig,
    } = harness;
    let root: string,
      store: IpfsStore,
      owner: SwarmContext,
      member: SwarmContext,
      url: string,
      configId: string;
    let variables: Map<string, Resource>;
    let fail: FailHandler | undefined;
    let scopeOwner: string;

    beforeAll(async () => {
      await harness.init();
    });

    beforeEach(async () => {
      fail = undefined;
      ({ root, store, owner, member, url, configId, variables } =
        await harness.reset({
          getFail: () => fail,
          getScopeOwner: () => scopeOwner,
          setScopeOwner: (value) => {
            scopeOwner = value;
          },
        }));
    });

    afterEach(async () => {
      await harness.cleanup();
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
        "ipab/skills/global/ipab",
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
            cid ===
              (location === "bundle" ? initial.stateCid : initial.head.root)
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
                  error: {
                    code: "unavailable",
                    message: "profile unavailable",
                  },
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
      await expect(
        exportRequest(member, url, join(root, "out")),
      ).rejects.toThrow("No local Request");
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
          (resource) =>
            (resource.value as { name?: string }).name === "Renamed",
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
        config().value as {
          members: { publicKey: string; profileId: string }[];
        }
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
      const reduced = structuredClone(
        config().value,
      ) as unknown as Organization;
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
          artifact ??
          (stage === "state" ? current.stateCid : current.head.root);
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
        expect(error.message).toContain(
          "service time 2026-12-01T12:00:00.000Z",
        );
        expect(error.message).toContain("Member");
        expect(error.message).toContain("not necessarily the only copy");
        delete head.update;
        if (artifact) await swarmHeader(member, url, true);
        await expect(acquire()).rejects.toThrow(
          "Last HEAD writer/time: unknown",
        );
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
        JSON.stringify({
          ...snapshot,
          head: { ...snapshot.head, extra: true },
        }),
        JSON.stringify({
          ...snapshot,
          head: { root: 1, cid: snapshot.head.cid },
        }),
        JSON.stringify({
          ...snapshot,
          head: { root: snapshot.head.root, cid: 1 },
        }),
        JSON.stringify({
          ...snapshot,
          head: { ...snapshot.head, root: "bad" },
        }),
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
      await writeFile(
        path,
        JSON.stringify({ ...snapshot, account: "invalid" }),
      );
      expect((await inspectSwarmStatus(owner, url)).networking).toMatchObject({
        daemon: {
          status: "unavailable",
          error: "Invalid observation account.",
        },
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
      const network = vi.fn(
        () => new Error("Warm inspection must stay offline"),
      );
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
      expect(
        (await swarmMembers(owner, url, true)).members[0]!.localStatus,
      ).toBe("self");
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
      const applied = async (bootstrap: string[] | null) => {
        await writeFile(
          join(repo, "config"),
          JSON.stringify({
            Identity: { PeerID: node.peerId },
            Bootstrap: bootstrap,
          }),
        );
      };
      await applied([address]);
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
        (await swarmMembers(withoutIdentity, url, true)).members[1]!
          .localStatus,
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
      await applied(null);
      await writeNetworkingSnapshot(member.stateDir, url, snapshot);
      expect(
        (await swarmMembers(member, url, true)).members[0]!.localStatus,
      ).toBe("cooldown");
      expect(
        (await swarmNetworking(member, url, organization)).daemon.status,
      ).toBe("current");
      await applied([address]);
      expect(
        (await swarmNetworking(member, url, organization)).daemon,
      ).toMatchObject({
        status: "stale",
        error: "Current Bootstrap differs from the observed applied selection.",
      });
      await applied([]);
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
        (await swarmNetworking(member, url, organization)).pivots[0]!
          .connection,
      ).toMatchObject({ status: "unknown", freshness: "stale" });
      snapshot.error = null;
      selfProfile.value = {
        ...(selfProfile.value as Record<string, Variable["value"]>),
        pivot: true,
      };
      selfProfile.cid = await valueCid(selfProfile.value);
      await swarmMembers(withoutIdentity, url, true);
      for (const binding of [
        networkingBinding(
          url,
          organization.members[0]!.publicKey,
          organization,
        ),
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
          (
            await inspectSwarmStatus(withoutIdentity, url)
          ).networking.pivots.find((entry) => entry.peerId === node.peerId)!
            .connection.status,
        ).toBe("unknown");
      }
      await writeNetworkingSnapshot(member.stateDir, url, snapshot);
      await applied([address]);
      expect(
        (await swarmMembers(member, url, true)).members[0]!.localStatus,
      ).toBe("unknown");
      await applied([]);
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
                error: {
                  code: "unavailable",
                  message: "profile write refused",
                },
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
      expect(
        (await swarmMembers(owner, future, true)).members[0],
      ).toMatchObject({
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
      expect(
        (await swarmMembers(owner, second, true)).members[1],
      ).toMatchObject({
        name: "New name",
        description: "Member description",
      });
    });
    it("reads legacy personal profiles without writing or activation, preserves unanimous fields and requires explicit conflict resolution", async () => {
      const second = await createSwarm(owner, { alias: "second" });
      const self = (config().value as { members: { profileId: string }[] })
        .members[0]!;
      const secondDirectory = variables.get(second.split("/").at(-1)!)!
        .value as {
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
  },
);
