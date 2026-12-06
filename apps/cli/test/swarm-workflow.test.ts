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
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type * as TimersModule from "node:timers/promises";
import * as dagCbor from "@ipld/dag-cbor";
import { basename, join, resolve } from "node:path";
import type * as Sqlite from "node:sqlite";
import { ContentError, IpfsStore } from "@ipab/ipfs-store";
import { encodeSchema } from "@ipab/bundle";
import type { DaemonStatusSnapshot } from "../src/daemon-ui.js";
import { appSchema } from "../src/app-definition.js";
import {
  generateKeyPair,
  signEd25519,
  type KeyPair,
} from "@ipab/bundle/pointer/crypto";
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
import { peerId as derivePeerId, type KuboNode } from "../src/kubo.js";
import { State } from "../src/state.js";
import { encryptionIdentity } from "../src/swarm-envelope.js";
import { getBundle } from "../src/get.js";
import { indexV7UnixfsSwarm } from "../src/search-index.js";
import {
  approveMembership,
  grantPivotAuthority,
  handlePivotReceiptRequest,
  createSwarm,
  swarmDaemon,
  frozenPublicationClosure,
  jsonBundle,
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
  swarmAssociation,
  setSwarmAssociation,
  writeSnapshot,
  updateProfile,
  updateAccountProfile,
  swarmMembers,
  updateSwarm,
  type SwarmContext,
  type Organization,
} from "../src/swarm.js";
import {
  networkingBinding,
  writeNetworkingSnapshot,
  readNetworkingSnapshot,
} from "../src/swarm-observations.js";
import { resolveUnixfsPath } from "../src/unixfs-tree.js";
import * as templateSources from "../src/template-source.js";
import * as pivotService from "../src/pivot-service.js";

import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as pinModule from "../src/pins.js";
import { app as fixtureApp } from "./helpers.js";

import type { WorkflowPorts } from "./swarm-workflow-mocks.js";
import {
  createWorkflowHarness,
  bindSource,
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

describe("onboarding recovery and authorization", { tags: ["mock"] }, () => {
  const harness = createWorkflowHarness(ports);
  const {
    workflow,
    credentials,
    mockSkillRetention,
    snapshotNames,
    saved,
    replace,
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

  it("I05: resolves explicit URI authority before selected Swarm and never falls back from null/unknown selection", async () => {
    const workCid = await jsonBundle(
      store,
      { contentType: "application/json" },
      { domain: "work" },
    );
    const teamCid = await jsonBundle(
      store,
      { contentType: "application/json" },
      { domain: "team" },
    );
    await bindSource(owner, workCid, { swarm: url, name: "notes/selection" });
    const team = await createSwarm(owner, {
      properties: { name: "Selection team", description: "" },
      alias: "Team",
    });
    await bindSource(owner, teamCid, {
      swarm: team,
      name: "notes/selection",
    });
    owner.state!.registerSwarm(url, "Work");
    owner.env = { ...owner.env, IPAB_SWARM: team };
    const resolve = (input: string) => owner.state!.resolveSwarm(input);
    expect(
      await resolveReference(
        owner,
        "ipab://Team/notes/selection",
        url,
        resolve,
      ),
    ).toMatchObject({ cid: teamCid, targetCid: teamCid });
    expect(
      await resolveReference(owner, "ipab:///notes/selection", url, resolve),
    ).toMatchObject({ cid: workCid, targetCid: workCid });
    await expect(
      resolveReference(owner, "ipab:///notes/selection", undefined, resolve),
    ).rejects.toThrow("Select");
    await expect(
      resolveReference(owner, "ipab://Unknown/notes/selection", url, resolve),
    ).rejects.toThrow();
  });

  it("resolves the search URI, case-sensitive alias and default Swarm to the same Name", async () => {
    const name = "notes/Hello #1";
    const content = await jsonBundle(
      store,
      { contentType: "application/json" },
      {},
    );
    await bindSource(owner, content, { swarm: url, name });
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
    await bindSource(owner, content, {
      swarm: url,
      name: "notes/root-check",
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
    await bindSource(owner, value, {
      swarm: url,
      name: "guarded",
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
          await bindSource(device, appCid, {
            swarm: target,
            name: "apps/example",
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
    ).rejects.toThrow("--snapshot was removed");
    await bindSource(owner, content, { swarm: url, name: "name" });
    await expect(
      publish(owner, content, { swarm: url, name: "name" }),
    ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
    ports.provide.mockRejectedValueOnce(new Error("import failed"));
    await expect(
      publish(owner, content, { swarm: url, name: "transport" }),
    ).rejects.toThrow("import failed");
    fail = (request) =>
      request.method === "PUT" ? new TypeError("result unknown") : undefined;
    await expect(
      publish(owner, content, { swarm: url, name: "new" }),
    ).rejects.toMatchObject({ code: "HEAD_UNCONFIRMED" });
    fail = (request) =>
      request.method === "PUT"
        ? Response.json(
            { error: { code: "cas_conflict", message: "busy" } },
            { status: 412 },
          )
        : undefined;
    await expect(
      publish(owner, content, { swarm: url, name: "new" }),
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
  it("rejects inconsistent local membership identities, URLs and encryption bindings", async () => {
    const { inspectLocalMembership } = await import("../src/swarm.js");
    const ownerPub = ports.identities.get("owner")!.publicKey;
    const memberPub = ports.identities.get("member")!.publicKey;

    // inspectLocalMembership validation branches
    await expect(
      inspectLocalMembership(
        { configUrl: url, owner: ownerPub, account: memberPub },
        ownerPub,
      ),
    ).rejects.toThrow("inconsistent with HOME identity");
    await expect(
      inspectLocalMembership(
        { configUrl: `${url}/`, owner: ownerPub, account: ownerPub },
        ownerPub,
      ),
    ).rejects.toThrow();
    await expect(
      inspectLocalMembership(
        {
          configUrl: url,
          owner: ownerPub,
          account: ownerPub,
          encryption: { privateKey: 1, publicKey: "x" },
        },
        ownerPub,
      ),
    ).rejects.toThrow("Invalid encryption identity");
    await expect(
      inspectLocalMembership(
        {
          configUrl: url,
          owner: ownerPub,
          account: ownerPub,
          request: { v: 1 },
        },
        ownerPub,
      ),
    ).rejects.toThrow("missing encryption identity");
    await expect(
      inspectLocalMembership(
        {
          configUrl: url,
          owner: ownerPub,
          account: ownerPub,
          secret: {},
        },
        ownerPub,
      ),
    ).rejects.toThrow("no configuration binding");
    await expect(
      inspectLocalMembership(
        {
          configUrl: url,
          owner: ownerPub,
          account: ownerPub,
          config: config().value,
          secret: {},
        },
        ownerPub,
      ),
    ).rejects.toThrow();
  });
  it("rejects unpublish without a Swarm, missing Names, conflicts and unconfirmed writes", async () => {
    const doc = await jsonBundle(
      store,
      { contentType: "application/json" },
      { unpub: true },
    );
    const published = await publish(owner, doc, {
      swarm: url,
      name: "docs/unpub-test",
    });
    await expect(
      unpublish(owner, { name: "docs/unpub-test", expect: published }),
    ).rejects.toThrow("selected Swarm");
    await expect(
      unpublish(owner, {
        swarm: url,
        name: "docs/does-not-exist",
        expect: published,
      }),
    ).rejects.toThrow("is missing");
    await expect(
      unpublish(owner, {
        swarm: url,
        name: "docs/unpub-test",
        expect: doc,
      }),
    ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
    fail = (request) =>
      request.method === "PUT" ? new TypeError("write unknown") : undefined;
    await expect(
      unpublish(owner, {
        swarm: url,
        name: "docs/unpub-test",
        expect: published,
      }),
    ).rejects.toMatchObject({ code: "HEAD_UNCONFIRMED" });
    fail = undefined;
  });
  it("requires an active Pivot node before synchronizing publications", async () => {
    const { syncPivotPublications } = await import("../src/swarm.js");
    await expect(
      syncPivotPublications(
        { ...owner, pivot: false },
        url,
        AbortSignal.timeout(5_000),
      ),
    ).resolves.toBeUndefined();
    const noNodeOwner = { ...owner, pivot: true };
    delete noNodeOwner.node;
    await expect(
      syncPivotPublications(noNodeOwner, url, AbortSignal.timeout(5_000)),
    ).rejects.toThrow("active managed node");
    // non-pivot profile returns early without error
    await expect(
      syncPivotPublications(owner, url, AbortSignal.timeout(5_000)),
    ).resolves.toBeUndefined();
  });
  it("updates the Pivot index when HEAD changes and skips ordinary nodes", async () => {
    const h1 = await swarmHeader(owner, url, true);
    await syncPivotReplicationAndIndex({ ...owner, pivot: false }, url, h1);
    await syncPivotReplicationAndIndex({ ...owner, pivot: true }, url, h1);
    const doc2 = await jsonBundle(
      store,
      { contentType: "application/json" },
      { unpub: 2 },
    );
    await publish(owner, doc2, { swarm: url, name: "docs/unpub-test-2" });
    const h2 = await swarmHeader(owner, url, true);
    await syncPivotReplicationAndIndex({ ...owner, pivot: true }, url, h2);
  });
  it("reports an unready local Pivot index and diagnoses remote Pivot search failure", async () => {
    const unindexedPivot = {
      ...owner,
      pivot: true,
      state: new State(join(root, "unindexed-pivot-state")),
    };
    try {
      await expect(
        searchNames(unindexedPivot, "docs", [{ cid: url, alias: "work" }]),
      ).rejects.toThrow("local Pivot index is not yet ready");
    } finally {
      unindexedPivot.state.close();
    }

    await joined("pivot");
    await updateProfile(member, url, {
      pivot: true,
      addresses: [`/ip4/127.0.0.1/tcp/4001/p2p/${member.node!.peerId}`],
    });
    const remoteFailOwner = {
      ...owner,
      pivot: false,
      diagnostic: vi.fn(),
    };
    await expect(
      searchNames(remoteFailOwner, "docs", [{ cid: url, alias: "work" }]),
    ).rejects.toThrow("Pivot candidate(s) failed");
    expect(remoteFailOwner.diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("Pivot search failover"),
    );
  });
  it("exposes daemon status snapshots before and during an active Pivot session", async () => {
    const snapshots: DaemonStatusSnapshot[] = [];
    const dCtrl = new AbortController();
    const dOwner: SwarmContext = {
      ...owner,
      pivot: true,
      daemonReady: (getStatus) => {
        if (getStatus) snapshots.push(getStatus());
        return Promise.resolve(() => Promise.resolve());
      },
    };
    let statusPolls = 0;
    const origReady = dOwner.daemonReady!;
    let statusFn: (() => DaemonStatusSnapshot) | undefined;
    dOwner.daemonReady = async (getStatus) => {
      statusFn = getStatus;
      return origReady(getStatus);
    };
    const origDelay = vi.mocked(delay).getMockImplementation();
    vi.mocked(delay).mockImplementation(() => {
      if (statusFn) snapshots.push(statusFn());
      if (++statusPolls >= 1) dCtrl.abort();
      dCtrl.signal.throwIfAborted();
      return Promise.resolve();
    });
    try {
      await expect(swarmDaemon(dOwner, dCtrl.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
    } finally {
      if (origDelay) vi.mocked(delay).mockImplementation(origDelay);
    }
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
  });
  it("validates Pivot authority targets and retries a conflicting grant", async () => {
    const ownerPub = ports.identities.get("owner")!.publicKey;
    const memberPub = ports.identities.get("member")!.publicKey;
    await joined("pivot");
    await expect(grantPivotAuthority(owner, url, "bad-key")).rejects.toThrow();
    await expect(grantPivotAuthority(owner, url, ownerPub)).rejects.toThrow();
    const stranger = await generateKeyPair();
    await expect(
      grantPivotAuthority(owner, url, stranger.publicRaw),
    ).rejects.toThrow("Unknown member");
    let putOnce412 = true;
    fail = (request) => {
      if (request.method === "PUT" && putOnce412) {
        putOnce412 = false;
        return Response.json(
          { error: { code: "cas_conflict", message: "retry" } },
          { status: 412 },
        );
      }
      return undefined;
    };
    await grantPivotAuthority(owner, url, memberPub);
    fail = undefined;
  });
  it("validates profile and membership changes and permits Pivot role updates", async () => {
    await expect(
      updateProfile(owner, url, { name: "nope" } as unknown as Parameters<
        typeof updateProfile
      >[2]),
    ).rejects.toThrow();
    await expect(updateProfile(owner, url, {})).rejects.toThrow();
    await updateProfile(owner, url, { pivot: true });
    await updateProfile(owner, url, { pivot: false });

    await expect(
      requestMembership(member, url, { name: "nope" } as unknown as Parameters<
        typeof requestMembership
      >[2]),
    ).rejects.toThrow();
  });
  it("creates a Pivot Swarm and treats observations without a managed node as stale", async () => {
    const pivotSwarm = await createSwarm(
      { ...owner, pivot: true },
      { alias: "pivot-created" },
    );
    expect(pivotSwarm).toContain("https://scope.example/v1/");

    // networkingBinding & readNetworkingSnapshot missing-node / empty-Swarm-config branches
    const org = config().value as unknown as Organization;
    const minBinding = networkingBinding(url, org.owner, {
      ...org,
      members: org.members.map((m) => ({
        publicKey: m.publicKey,
        peerId: m.peerId,
        profileId: m.profileId,
      })),
    });
    expect(minBinding).toBeTruthy();

    const missingNodeState = join(root, "obs-no-node");
    await mkdir(missingNodeState, { recursive: true });
    const nowObs = Date.now();
    await writeNetworkingSnapshot(missingNodeState, url, {
      v: 1,
      binding: minBinding,
      pid: process.pid,
      running: true,
      updatedAt: nowObs,
      verifiedAt: nowObs,
      error: null,
      topology: "a".repeat(64),
      account: org.owner,
      pivots: [],
    });
    const noNodeRead = await readNetworkingSnapshot(
      missingNodeState,
      url,
      minBinding,
      "f".repeat(64),
      org.epoch,
      org.members[0]!.peerId,
    );
    expect(noNodeRead.status).toBe("stale");
  });
  it("retains and indexes raw and chunked files and discovers the local Pivot role", async () => {
    const rawBytes = new TextEncoder().encode("raw-v7-blob");
    const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
    await store.put(rawCid, rawBytes);
    const dagPb = await import("@ipld/dag-pb");
    const { UnixFS } = await import("ipfs-unixfs");
    const chunkedBytes = dagPb.encode(
      dagPb.prepare({
        Data: new UnixFS({
          type: "file",
          data: new TextEncoder().encode("chunked-v7-blob"),
        }).marshal(),
        Links: [],
      }),
    );
    const chunkedCid = CID.createV1(
      dagPb.code,
      await sha256.digest(chunkedBytes),
    );
    await store.put(chunkedCid, chunkedBytes);
    const { setUnixfsPath } = await import("../src/unixfs-tree.js");
    const curHead = await (await pointer(owner, url)).read();
    let v7Root = CID.parse(curHead.root);
    v7Root = (await setUnixfsPath(store, v7Root, "blobs/raw.bin", rawCid))
      .newRootCid;
    v7Root = (
      await setUnixfsPath(store, v7Root, "blobs/chunked.bin", chunkedCid)
    ).newRootCid;
    await (
      await pointer(owner, url)
    ).write(v7Root.toString(), curHead.cid, uniqueId());
    const hNonBundle = await swarmHeader(owner, url, true);
    const closureNonBundle = await frozenPublicationClosure(
      store,
      hNonBundle.head.root,
    );
    expect(closureNonBundle).toContain(rawCid.toString());
    expect(closureNonBundle).toContain(chunkedCid.toString());

    // pinNameSubscription on v7 Swarm with raw + non-bundle dir + syncPivotReplicationAndIndex with signal
    await pinNameSubscription(owner, hNonBundle.stateCid);
    await syncPivotReplicationAndIndex(
      { ...owner, pivot: true },
      url,
      hNonBundle,
      AbortSignal.timeout(5_000),
    );

    // searchNames with context.pivot === undefined discovers selfIsPivot from profile
    await updateProfile(owner, url, { pivot: true });
    const autoPivotOwner = { ...owner };
    delete autoPivotOwner.pivot;
    const autoRes = await searchNames(autoPivotOwner, "raw.bin", [
      { cid: url, alias: "work" },
    ]);
    expect(autoRes.matches.some((m) => m.name === "blobs/raw.bin")).toBe(true);
  });
  it("activates a missing search node and reports remote Pivot failure", async () => {
    await joined("pivot");
    await updateProfile(member, url, {
      pivot: true,
      addresses: [`/ip4/127.0.0.1/tcp/4001/p2p/${member.node!.peerId}`],
    });
    await updateProfile(owner, url, { pivot: false });
    const noNodeSearch: SwarmContext = {
      ...owner,
      pivot: false,
      diagnostic: vi.fn(),
    };
    delete noNodeSearch.node;
    await expect(
      searchNames(noNodeSearch, "raw.bin", [{ cid: url, alias: "work" }]),
    ).rejects.toThrow("Pivot candidate(s) failed");
  });
  describe("publication pin retention", { tags: ["release-e2e"] }, () => {
    let device: SwarmContext;
    let target: string;
    let state: StateModule.State;
    let actualPins: typeof pinModule;
    let provider: typeof ProviderModule;
    let dataDir: string;
    let pendingSetup: Promise<void> | undefined;
    let pendingWorkflow: Promise<void> | undefined;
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
      pendingWorkflow = undefined;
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
        let expectedTarget = app;
        if (operation === "publish") {
          vi.mocked(pinModule.pinCid).mockImplementationOnce(actualPins.pinCid);
          expectedTarget = await publish(device, app, {
            swarm: target,
            name: "apps/reader",
          });
          expect(expectedTarget).not.toBe(app);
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
        ).toBe(expectedTarget);
        expect(get.mock.calls.some(([cid]) => cid === missing.toString())).toBe(
          false,
        );
        await device.store.gc();
        const reader = new IpfsStore({ dataDir });
        try {
          for (const cid of new Set([
            latest.head.root,
            latest.stateCid,
            expectedTarget,
            app,
            source,
          ]))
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
    it("keeps directly source-bound remote payloads after releasing their ordinary CID pins", async () => {
      pendingWorkflow = (async () => {
        const snapshot = await jsonBundle(
          device.store,
          { contentType: "application/json" },
          { snapshot: true },
        );
        vi.mocked(pinModule.pinCid).mockImplementationOnce(actualPins.pinCid);
        ports.provide.mockImplementationOnce(provider.provideContent);
        await bindSource(device, snapshot, {
          swarm: target,
          name: "notes/snapshot",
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
