import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import { ScopeApiError } from "@ipab/bundle/pointer/scope";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { HostError } from "../src/errors.js";
import { State } from "../src/state.js";
import type * as SwarmModule from "../src/swarm.js";
import type * as ContentProviderModule from "../src/content-provider.js";
import {
  assertWritableSwarmFsPath,
  commitSwarmPaths,
  listSwarmFsPath,
  normalizeSwarmFsPath,
  protectedRootNames,
  readSwarmFsSnapshot,
  removeSwarmFsPath,
  setSwarmFsPath,
  statSwarmFsPath,
} from "../src/swarm-fs.js";
import {
  encodeUnixfsDirectory,
  resolveUnixfsPath,
  setUnixfsPath,
} from "../src/unixfs-tree.js";
import { LOCAL_SWARM_HOLD_OWNER } from "../src/swarm.js";

const mockHooks = vi.hoisted(() => ({
  localHeader: undefined as typeof SwarmModule.localHeader | undefined,
  swarmHeader: undefined as typeof SwarmModule.swarmHeader | undefined,
  lazyPrivateSource: undefined as
    typeof SwarmModule.lazyPrivateSource | undefined,
  pointer: undefined as typeof SwarmModule.pointer | undefined,
  readSnapshot: undefined as typeof SwarmModule.readSnapshot | undefined,
  writeNamesHead: undefined as typeof SwarmModule.writeNamesHead | undefined,
  prepareNamesPublication: undefined as
    typeof SwarmModule.prepareNamesPublication | undefined,
  invalidateSwarmHeader: undefined as
    typeof SwarmModule.invalidateSwarmHeader | undefined,
  provideShallowContent: undefined as
    typeof ContentProviderModule.provideShallowContent | undefined,
}));

vi.mock("../src/swarm.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SwarmModule>();
  return {
    ...actual,
    localHeader: (...args: Parameters<typeof actual.localHeader>) =>
      mockHooks.localHeader
        ? mockHooks.localHeader(...args)
        : actual.localHeader(...args),
    swarmHeader: (...args: Parameters<typeof actual.swarmHeader>) =>
      mockHooks.swarmHeader
        ? mockHooks.swarmHeader(...args)
        : actual.swarmHeader(...args),
    lazyPrivateSource: (
      ...args: Parameters<typeof actual.lazyPrivateSource>
    ) =>
      mockHooks.lazyPrivateSource
        ? mockHooks.lazyPrivateSource(...args)
        : actual.lazyPrivateSource(...args),
    pointer: (...args: Parameters<typeof actual.pointer>) =>
      mockHooks.pointer ? mockHooks.pointer(...args) : actual.pointer(...args),
    readSnapshot: (...args: Parameters<typeof actual.readSnapshot>) =>
      mockHooks.readSnapshot
        ? mockHooks.readSnapshot(...args)
        : actual.readSnapshot(...args),
    writeNamesHead: (...args: Parameters<typeof actual.writeNamesHead>) =>
      mockHooks.writeNamesHead
        ? mockHooks.writeNamesHead(...args)
        : actual.writeNamesHead(...args),
    prepareNamesPublication: (
      ...args: Parameters<typeof actual.prepareNamesPublication>
    ) =>
      mockHooks.prepareNamesPublication
        ? mockHooks.prepareNamesPublication(...args)
        : actual.prepareNamesPublication(...args),
    invalidateSwarmHeader: (
      ...args: Parameters<typeof actual.invalidateSwarmHeader>
    ) => {
      if (mockHooks.invalidateSwarmHeader)
        mockHooks.invalidateSwarmHeader(...args);
      else actual.invalidateSwarmHeader(...args);
    },
  };
});

vi.mock("../src/content-provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ContentProviderModule>();
  return {
    ...actual,
    provideShallowContent: (
      ...args: Parameters<typeof actual.provideShallowContent>
    ) =>
      mockHooks.provideShallowContent
        ? mockHooks.provideShallowContent(...args)
        : actual.provideShallowContent(...args),
  };
});

function resetMocks(): void {
  mockHooks.localHeader = undefined;
  mockHooks.swarmHeader = undefined;
  mockHooks.lazyPrivateSource = undefined;
  mockHooks.pointer = undefined;
  mockHooks.readSnapshot = undefined;
  mockHooks.writeNamesHead = undefined;
  mockHooks.prepareNamesPublication = undefined;
  mockHooks.invalidateSwarmHeader = undefined;
  mockHooks.provideShallowContent = undefined;
}

async function putRaw(store: IpfsStore, text: string): Promise<CID> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

async function putCbor(store: IpfsStore, value: unknown): Promise<CID> {
  const bytes = dagCbor.encode(value);
  const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

async function putUnixfsFile(store: IpfsStore, text: string): Promise<CID> {
  const bytes = dagPb.encode(
    dagPb.prepare({
      Data: new UnixFS({
        type: "file",
        data: new TextEncoder().encode(text),
      }).marshal(),
      Links: [],
    }),
  );
  const cid = CID.createV1(dagPb.code, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

async function putOtherDagPb(store: IpfsStore): Promise<CID> {
  const bytes = dagPb.encode(dagPb.prepare({ Links: [] }));
  const cid = CID.createV1(dagPb.code, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

async function putBundleDir(store: IpfsStore, title: string): Promise<CID> {
  const manifest = await putRaw(
    store,
    `title: ${title}\nentry: data.json\ntype: .bundle-type.yaml\n`,
  );
  const type = await putRaw(store, "contentType: application/json\n");
  const data = await putRaw(store, JSON.stringify({ title }));
  const dir = await encodeUnixfsDirectory([
    { Name: ".bundle.yaml", Hash: manifest, Tsize: 40 },
    { Name: ".bundle-type.yaml", Hash: type, Tsize: 30 },
    { Name: "data.json", Hash: data, Tsize: 20 },
  ]);
  await store.put(dir.cid, dir.bytes);
  return dir.cid;
}

const FAKE_META = {
  v: 1,
  templatePath: "ipab/templates",
  registryPath: "ipab/registry",
  skillPath: "ipab/skills",
};

const FAKE_NODE: NonNullable<SwarmModule.SwarmContext["node"]> = {
  api: "http://127.0.0.1:5001",
  auth: "tok",
  peerId: "peer-1",
} as NonNullable<SwarmModule.SwarmContext["node"]>;

async function makeV7Root(
  store: IpfsStore,
  extraLinks: dagPb.PBLink[] = [],
  typeFile = ".bundle-type.yaml",
  entryFile = "swarm-root.json",
): Promise<{ rootCid: CID; snapshot: SwarmModule.Snapshot }> {
  const manifest = await putRaw(
    store,
    `title: root\nentry: ${entryFile}\ntype: ${typeFile}\n`,
  );
  const type = await putRaw(store, "contentType: application/json\n");
  const entry = await putRaw(store, JSON.stringify({ v: 7 }));
  const dir = await encodeUnixfsDirectory([
    { Name: ".bundle.yaml", Hash: manifest, Tsize: 40 },
    { Name: typeFile, Hash: type, Tsize: 30 },
    { Name: entryFile, Hash: entry, Tsize: 10 },
    ...extraLinks,
  ]);
  await store.put(dir.cid, dir.bytes);
  const snapshot: SwarmModule.Snapshot = {
    v: 2,
    names: {},
    stateBundle: {
      meta: FAKE_META,
      cid: dir.cid.toString(),
      unixfsRoot: {
        version: 7,
        typeFile,
        entryFile,
      },
    },
  };
  return { rootCid: dir.cid, snapshot };
}

function makeFakeHeader(
  snapshot: SwarmModule.Snapshot,
  rootCid: string,
  source: "cache" | "network",
  headCid = "bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
): SwarmModule.SwarmHeader {
  return {
    config: {
      v: 3,
      id: "c1",
      owner: "owner-key",
      epoch: 1,
      headId: "h1",
      members: [],
    } as unknown as SwarmModule.Organization,
    head: {
      cid: headCid,
      value: { root: rootCid },
      root: rootCid,
      etag: `"${headCid}"`,
    },
    snapshot,
    source,
    verifiedAt: "2026-12-03T14:00:00.000Z",
    stateCid: rootCid,
  };
}

function createLocalEnv(): {
  dir: string;
  stateDir: string;
  state: State;
  store: IpfsStore;
  context: SwarmModule.SwarmContext;
  cleanup: () => Promise<void>;
} {
  const dir = join(
    realpathSync.native(tmpdir()),
    `ipab-swarm-fs-${randomUUID()}`,
  );
  const stateDir = join(dir, "state");
  const store = new IpfsStore({ dataDir: join(dir, "blocks") });
  const state = new State(stateDir);
  const context: SwarmModule.SwarmContext = {
    store,
    state,
    stateDir,
    env: {},
  };
  return {
    dir,
    stateDir,
    state,
    store,
    context,
    cleanup: async () => {
      await context.finishRead?.();
      await context.store.close();
      state.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const REMOTE_SWARM_URL = "https://pointer.example/scopes/s1/variables/c1";

describe("Swarm UnixFS operation layer (swarm-fs)", { tags: ["unit"] }, () => {
  afterEach(() => {
    resetMocks();
  });

  // TC-S1
  it("normalizeSwarmFsPath normalizes valid paths and rejects invalid syntax with exitCode 2", () => {
    for (const input of [undefined, "", "/", "."]) {
      expect(normalizeSwarmFsPath(input, { allowRoot: true })).toEqual({
        path: "",
        segments: [],
        isRoot: true,
      });
    }

    expect(normalizeSwarmFsPath("/docs/a")).toEqual({
      path: "docs/a",
      segments: ["docs", "a"],
      isRoot: false,
    });
    expect(
      normalizeSwarmFsPath("docs/a/", { allowTrailingSlash: true }),
    ).toEqual({
      path: "docs/a",
      segments: ["docs", "a"],
      isRoot: false,
    });

    const invalidCases: Array<
      [
        string | undefined,
        { allowRoot?: boolean; allowTrailingSlash?: boolean }?,
      ]
    > = [
      ["", { allowRoot: false }],
      ["/", { allowRoot: false }],
      [".", { allowRoot: false }],
      ["docs/a/", { allowTrailingSlash: false }],
      ["a//b"],
      ["a\\b"],
      ["a%20b"],
      ["a\u0007b"],
      ["a:b"],
      ["a*b"],
      ["a?b"],
      ['a"b'],
      ["a<b"],
      ["a>b"],
      ["a|b"],
      ["a/./b"],
      ["a/../b"],
      ["a/foo."],
      ["a/foo "],
      ["x".repeat(1025)],
    ];

    for (const [input, opts] of invalidCases) {
      try {
        normalizeSwarmFsPath(input, opts);
        expect.unreachable(`Expected syntax error for ${String(input)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(HostError);
        const hostErr = err as HostError;
        expect(hostErr.code).toBe("INVALID_ARGUMENT");
        expect(hostErr.exitCode).toBe(2);
        expect(hostErr.phase).toBe("arguments");
      }
    }
  });

  // TC-S2
  it("I12: guards current v7 root metadata including nested first segments, without reserving ipab or legacy paths", () => {
    const v7Default: SwarmModule.Snapshot = {
      v: 2,
      names: {},
      stateBundle: {
        meta: FAKE_META,
        cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        unixfsRoot: {
          version: 7,
          typeFile: ".bundle-type.yaml",
          entryFile: "swarm-root.json",
        },
      },
    };
    const v7Custom: SwarmModule.Snapshot = {
      ...v7Default,
      stateBundle: {
        meta: FAKE_META,
        cid: v7Default.stateBundle!.cid,
        unixfsRoot: {
          version: 7,
          typeFile: "custom-type.yaml",
          entryFile: "custom-entry.json",
        },
      },
    };
    const v6Legacy: SwarmModule.Snapshot = {
      v: 2,
      names: {},
    };

    expect([...protectedRootNames(v7Default)].sort()).toEqual([
      ".bundle-type.yaml",
      ".bundle.yaml",
      "swarm-root.json",
    ]);
    expect([...protectedRootNames(v7Custom)].sort()).toEqual([
      ".bundle.yaml",
      "custom-entry.json",
      "custom-type.yaml",
    ]);
    expect(protectedRootNames(v6Legacy).size).toBe(0);
    const nested: SwarmModule.Snapshot = {
      ...v7Custom,
      stateBundle: {
        ...v7Custom.stateBundle!,
        unixfsRoot: {
          version: 7,
          typeFile: "types/root.yaml",
          entryFile: "meta/root.json",
        },
      },
    };
    expect([...protectedRootNames(nested)].sort()).toEqual([
      ".bundle.yaml",
      "meta",
      "types",
    ]);
    for (const path of [
      "types",
      "types/root.yaml",
      "types/user",
      "meta",
      "meta/root.json",
      "meta/user",
    ])
      expect(() => {
        assertWritableSwarmFsPath(nested, normalizeSwarmFsPath(path));
      }).toThrow("protected");

    for (const bad of [
      normalizeSwarmFsPath("/", { allowRoot: true }),
      normalizeSwarmFsPath(".bundle.yaml"),
      normalizeSwarmFsPath(".bundle-type.yaml"),
      normalizeSwarmFsPath("swarm-root.json"),
      normalizeSwarmFsPath(".bundle.yaml/foo"),
      normalizeSwarmFsPath("swarm-root.json/bar"),
    ]) {
      try {
        assertWritableSwarmFsPath(v7Default, bad);
        expect.unreachable(`Expected PROTECTED_PATH for ${bad.path}`);
      } catch (err) {
        expect(err).toBeInstanceOf(HostError);
        const hostErr = err as HostError;
        expect(hostErr.code).toBe("PROTECTED_PATH");
        expect(hostErr.exitCode).toBe(1);
        expect(hostErr.phase).toBe("state");
      }
    }

    expect(() => {
      assertWritableSwarmFsPath(v7Default, normalizeSwarmFsPath("ipab"));
    }).not.toThrow();
    expect(() => {
      assertWritableSwarmFsPath(
        v7Default,
        normalizeSwarmFsPath("ipab/skills/demo"),
      );
    }).not.toThrow();
    expect(() => {
      assertWritableSwarmFsPath(
        v7Default,
        normalizeSwarmFsPath("docs/.bundle.yaml"),
      );
    }).not.toThrow();
    expect(() => {
      assertWritableSwarmFsPath(v6Legacy, normalizeSwarmFsPath("ipab"));
    }).not.toThrow();
    expect(() => {
      assertWritableSwarmFsPath(v6Legacy, normalizeSwarmFsPath(".bundle.yaml"));
    }).not.toThrow();
  });

  // TC-S3
  it("listSwarmFsPath and statSwarmFsPath work offline on local Swarm with all node kinds and errors", async () => {
    const env = createLocalEnv();
    try {
      const fetchSpy = vi.fn();
      env.context.fetch = fetchSpy;

      const bundleCid = await putBundleDir(env.store, "my-bundle");
      const fileCid = await putUnixfsFile(env.store, "unixfs-file");
      const rawCid = await putRaw(env.store, "raw-bytes");
      const cborCid = await putCbor(env.store, { hello: "world" });
      const otherCid = await putOtherDagPb(env.store);
      const plainChild = await putRaw(env.store, "plain-child");
      const plainDir = await encodeUnixfsDirectory([
        { Name: "plain-child", Hash: plainChild, Tsize: 11 },
      ]);
      await env.store.put(plainDir.cid, plainDir.bytes);

      await commitSwarmPaths(env.context, LOCAL_SWARM_URL, {
        plan: () =>
          Promise.resolve({
            kind: "commit",
            operations: [
              { op: "set", path: "items/bundle", targetCid: bundleCid },
              { op: "set", path: "items/plain", targetCid: plainDir.cid },
              { op: "set", path: "items/file", targetCid: fileCid },
              { op: "set", path: "items/raw", targetCid: rawCid },
              { op: "set", path: "items/cbor", targetCid: cborCid },
              { op: "set", path: "items/other", targetCid: otherCid },
            ],
            result: undefined,
          }),
      });

      // 1. Default ls hides protected root metadata; --all shows them with protected: true
      const rootLs = await listSwarmFsPath(env.context, LOCAL_SWARM_URL);
      expect(rootLs.virtual).toBe(false);
      expect(rootLs.readOnly).toBe(false);
      expect(rootLs.snapshotVersion).toBe("v7");
      expect(rootLs.entries.map((e) => e.name)).toContain("items");
      expect(rootLs.entries.map((e) => e.name)).not.toContain(".bundle.yaml");
      expect(rootLs.entries[0]!.kind).toBe("unknown");

      const rootLsAll = await listSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "",
        { all: true },
      );
      const protectedEntries = rootLsAll.entries.filter((e) => e.protected);
      expect(protectedEntries.length).toBeGreaterThanOrEqual(2);
      expect(protectedEntries.map((e) => e.name)).toContain(".bundle.yaml");

      // Non-recursive ls on plainDir does not fetch plainChild block
      const blockGetSpy = vi.spyOn(env.store.block, "get");
      const plainLs = await listSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "items/plain",
      );
      expect(plainLs.entries).toEqual([
        {
          name: "plain-child",
          path: "items/plain/plain-child",
          cid: plainChild.toString(),
          size: 11,
          kind: "unknown",
        },
      ]);
      expect(
        blockGetSpy.mock.calls.some(([key]) => key === plainChild.toString()),
      ).toBe(false);
      blockGetSpy.mockRestore();

      // 2. Recursive ls with bounds (both root with all=true and non-root prefix)
      const recLs = await listSwarmFsPath(env.context, LOCAL_SWARM_URL, "", {
        all: true,
        recursive: true,
        maxDepth: 2,
        maxNodes: 10,
      });
      expect(recLs.recursive).toBe(true);
      expect(recLs.entries.map((e) => e.path)).toContain("items/bundle");
      expect(
        recLs.entries.some((e) => e.name === ".bundle.yaml" && e.protected),
      ).toBe(true);

      const recSub = await listSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "items",
        { recursive: true },
      );
      expect(recSub.entries.map((e) => e.path)).toContain("items/raw");
      expect(recSub.entries.map((e) => e.path)).toContain(
        "items/bundle/.bundle.yaml",
      );

      // 3. stat each kind
      const statRoot = await statSwarmFsPath(env.context, LOCAL_SWARM_URL, "/");
      expect(statRoot.kind).toBe("directory");
      expect(statRoot.isBundle).toBe(true);
      expect(statRoot.entryCount).toBeGreaterThanOrEqual(3);

      const statBundle = await statSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "items/bundle",
      );
      expect(statBundle.kind).toBe("directory");
      expect(statBundle.isBundle).toBe(true);
      expect(statBundle.entryCount).toBe(3);

      const statPlain = await statSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "items/plain",
      );
      expect(statPlain.kind).toBe("directory");
      expect(statPlain.isBundle).toBe(false);
      expect(statPlain.entryCount).toBe(1);

      expect(
        (await statSwarmFsPath(env.context, LOCAL_SWARM_URL, "items/file"))
          .kind,
      ).toBe("file");
      expect(
        (await statSwarmFsPath(env.context, LOCAL_SWARM_URL, "items/raw")).kind,
      ).toBe("raw");
      expect(
        (await statSwarmFsPath(env.context, LOCAL_SWARM_URL, "items/cbor"))
          .kind,
      ).toBe("cbor");
      expect(
        (await statSwarmFsPath(env.context, LOCAL_SWARM_URL, "items/other"))
          .kind,
      ).toBe("other");

      // 4. Error cases
      await expect(
        statSwarmFsPath(env.context, LOCAL_SWARM_URL, "missing/path"),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND", exitCode: 1 });
      await expect(
        listSwarmFsPath(env.context, LOCAL_SWARM_URL, "missing/path"),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND", exitCode: 1 });
      await expect(
        listSwarmFsPath(env.context, LOCAL_SWARM_URL, "items/raw"),
      ).rejects.toMatchObject({ code: "NOT_A_DIRECTORY", exitCode: 1 });
      await expect(
        listSwarmFsPath(env.context, LOCAL_SWARM_URL, "items/file"),
      ).rejects.toMatchObject({ code: "NOT_A_DIRECTORY", exitCode: 1 });

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await env.cleanup();
    }
  });

  // TC-S4
  it("handles networked v7 cache hits, cache-miss single refresh, --no-refresh, shouldRefresh, and lazyPrivateSource", async () => {
    const env = createLocalEnv();
    try {
      const cid1 = await putRaw(env.store, "cached-item");
      const cid2 = await putRaw(env.store, "fresh-item");

      const cached = await makeV7Root(env.store, [
        { Name: "a", Hash: cid1, Tsize: 11 },
      ]);
      const fresh = await makeV7Root(env.store, [
        { Name: "a", Hash: cid1, Tsize: 11 },
        { Name: "b", Hash: cid2, Tsize: 10 },
      ]);

      const cachedHeader = makeFakeHeader(
        cached.snapshot,
        cached.rootCid.toString(),
        "cache",
        "bafyhead1",
      );
      const freshHeader = makeFakeHeader(
        fresh.snapshot,
        fresh.rootCid.toString(),
        "network",
        "bafyhead2",
      );

      const swarmHeaderSpy = vi.fn(() => Promise.resolve(freshHeader));
      mockHooks.localHeader = () =>
        Promise.resolve({
          header: { ...cachedHeader },
          account: "acc-1",
        });
      mockHooks.swarmHeader = swarmHeaderSpy;

      // 1. Cache hit for existing path -> 0 network calls
      const statHit = await statSwarmFsPath(env.context, REMOTE_SWARM_URL, "a");
      expect(statHit.source).toBe("cache");
      expect(statHit.cid).toBe(cid1.toString());
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(0);

      // 2. Cache miss for path "b" with default forceRefresh -> 1 forced refresh
      const statRefreshed = await statSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "b",
      );
      expect(statRefreshed.source).toBe("network");
      expect(statRefreshed.cid).toBe(cid2.toString());
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(1);

      // 3. Cache miss with forceRefresh: false (--no-refresh) -> 0 additional network calls
      swarmHeaderSpy.mockClear();
      await expect(
        statSwarmFsPath(env.context, REMOTE_SWARM_URL, "b", {
          forceRefresh: false,
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND", exitCode: 1 });
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(0);

      // 4. readSwarmFsSnapshot with shouldRefresh & preferLocalCache, plus active & forceRefresh modes
      env.context.forceRefresh = false;
      const snapCtx = await readSwarmFsSnapshot(env.context, REMOTE_SWARM_URL, {
        preferLocalCache: true,
        shouldRefresh: () => true,
      });
      expect(snapCtx.source).toBe("network");
      expect(snapCtx.isV7).toBe(true);
      expect(snapCtx.rootCid).toBe(fresh.rootCid.toString());
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(1);

      const activeSnap = await readSwarmFsSnapshot(
        env.context,
        REMOTE_SWARM_URL,
        { mode: "active", forceRefresh: true },
      );
      expect(activeSnap.source).toBe("network");
      expect(env.context.forceRefresh).toBe(false);
      delete env.context.forceRefresh;

      // listSwarmFsPath cache-miss single refresh
      swarmHeaderSpy.mockClear();
      const subFresh = await encodeUnixfsDirectory([
        { Name: "f", Hash: cid2, Tsize: 10 },
      ]);
      await env.store.put(subFresh.cid, subFresh.bytes);
      const freshWithDir = await makeV7Root(env.store, [
        { Name: "newdir", Hash: subFresh.cid, Tsize: subFresh.tsize },
      ]);
      const freshDirHeader = makeFakeHeader(
        freshWithDir.snapshot,
        freshWithDir.rootCid.toString(),
        "network",
        "bafyhead-dir",
      );
      mockHooks.swarmHeader = () => Promise.resolve(freshDirHeader);
      const lsRefreshed = await listSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "newdir",
      );
      expect(lsRefreshed.source).toBe("network");
      expect(lsRefreshed.entries.map((e) => e.name)).toEqual(["f"]);

      // 5. Missing subdirectory block AND missing leaf block on cache hit trigger lazyPrivateSource retry once
      const lazyLeafBytes = new TextEncoder().encode("lazy-leaf");
      const lazyLeafCid = CID.createV1(
        0x55,
        await sha256.digest(lazyLeafBytes),
      );
      const lazySubBytes = (
        await encodeUnixfsDirectory([
          { Name: "leaf", Hash: lazyLeafCid, Tsize: lazyLeafBytes.byteLength },
        ])
      ).bytes;
      const lazySubCid = CID.createV1(
        dagPb.code,
        await sha256.digest(lazySubBytes),
      );
      const lazyRoot = await makeV7Root(env.store, [
        { Name: "lazy", Hash: lazySubCid, Tsize: lazySubBytes.byteLength },
        {
          Name: "leaf-direct",
          Hash: lazyLeafCid,
          Tsize: lazyLeafBytes.byteLength,
        },
      ]);
      const lazyHeader = makeFakeHeader(
        lazyRoot.snapshot,
        lazyRoot.rootCid.toString(),
        "cache",
        "bafyhead3",
      );
      mockHooks.localHeader = () =>
        Promise.resolve({
          header: { ...lazyHeader },
          account: "acc-1",
        });
      const lazySpy = vi.fn(async () => {
        await env.store.put(lazySubCid, lazySubBytes);
        await env.store.put(lazyLeafCid, lazyLeafBytes);
      });
      mockHooks.lazyPrivateSource = lazySpy;

      const lazyStat = await statSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "lazy/leaf",
      );
      expect(lazySpy).toHaveBeenCalledTimes(1);
      expect(lazyStat.cid).toBe(lazyLeafCid.toString());

      // Direct leaf missing block triggers getBlockWithRetry
      const lazyLeaf2Bytes = new TextEncoder().encode("lazy-leaf-2");
      const lazyLeaf2Cid = CID.createV1(
        0x55,
        await sha256.digest(lazyLeaf2Bytes),
      );
      const lazyRoot2 = await makeV7Root(env.store, [
        { Name: "leaf2", Hash: lazyLeaf2Cid, Tsize: lazyLeaf2Bytes.byteLength },
      ]);
      mockHooks.localHeader = () =>
        Promise.resolve({
          header: makeFakeHeader(
            lazyRoot2.snapshot,
            lazyRoot2.rootCid.toString(),
            "cache",
            "bafyhead4",
          ),
          account: "acc-1",
        });
      mockHooks.lazyPrivateSource = async () => {
        await env.store.put(lazyLeaf2Cid, lazyLeaf2Bytes);
      };
      const lazyStat2 = await statSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "leaf2",
      );
      expect(lazyStat2.cid).toBe(lazyLeaf2Cid.toString());
    } finally {
      await env.cleanup();
    }
  });

  // TC-S5
  it("projects read-only virtual views for legacy v2-v6 Swarms and rejects fs writes/deletes", async () => {
    const env = createLocalEnv();
    try {
      const cidFile = await putUnixfsFile(env.store, "file-a");
      const cidDir = await putBundleDir(env.store, "bundle-b");
      const cidRaw = await putRaw(env.store, "raw-root");
      const otherBytes = new TextEncoder().encode("other-codec");
      const cidOther = CID.createV1(0x0129, await sha256.digest(otherBytes));
      await env.store.put(cidOther, otherBytes);
      const legacyRootCid = (await putCbor(env.store, { v: 6 })).toString();

      const legacySnapshot: SwarmModule.Snapshot = {
        v: 2,
        names: {
          "docs/a": cidFile,
          "docs/sub/b": cidDir,
          "docs/other": cidOther,
          "root-item": cidRaw,
        },
      };
      const legacyHeader = makeFakeHeader(
        legacySnapshot,
        legacyRootCid,
        "network",
        "bafylegacyhead",
      );
      mockHooks.localHeader = () => Promise.resolve(undefined);
      mockHooks.swarmHeader = () => Promise.resolve(legacyHeader);

      // 1. Non-recursive ls on "" and "docs"
      const rootLs = await listSwarmFsPath(env.context, REMOTE_SWARM_URL);
      expect(rootLs.virtual).toBe(true);
      expect(rootLs.readOnly).toBe(true);
      expect(rootLs.snapshotVersion).toBe("legacy");
      expect(rootLs.entries).toEqual([
        {
          name: "docs",
          path: "docs",
          cid: null,
          size: null,
          kind: "directory",
        },
        {
          name: "root-item",
          path: "root-item",
          cid: cidRaw.toString(),
          size: null,
          kind: "link",
        },
      ]);

      const docsLs = await listSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "docs",
      );
      expect(docsLs.entries).toEqual([
        {
          name: "a",
          path: "docs/a",
          cid: cidFile.toString(),
          size: null,
          kind: "link",
        },
        {
          name: "other",
          path: "docs/other",
          cid: cidOther.toString(),
          size: null,
          kind: "link",
        },
        {
          name: "sub",
          path: "docs/sub",
          cid: null,
          size: null,
          kind: "directory",
        },
      ]);

      // 2. Recursive ls on "" and "docs"
      const rootRec = await listSwarmFsPath(env.context, REMOTE_SWARM_URL, "", {
        recursive: true,
      });
      expect(rootRec.entries.map((e) => e.path)).toEqual([
        "docs/a",
        "docs/other",
        "docs/sub/b",
        "root-item",
      ]);

      const docsRec = await listSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "docs",
        { recursive: true },
      );
      expect(docsRec.entries.map((e) => e.path)).toEqual([
        "docs/a",
        "docs/other",
        "docs/sub/b",
      ]);

      // 3. ls on leaf name -> NOT_A_DIRECTORY; missing prefix -> PATH_NOT_FOUND
      await expect(
        listSwarmFsPath(env.context, REMOTE_SWARM_URL, "root-item"),
      ).rejects.toMatchObject({ code: "NOT_A_DIRECTORY", exitCode: 1 });
      await expect(
        listSwarmFsPath(env.context, REMOTE_SWARM_URL, "nope"),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND", exitCode: 1 });

      // 4. stat on "", "docs/a", "docs", "nope"
      const statRoot = await statSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "/",
      );
      expect(statRoot.cid).toBe(legacyRootCid);
      expect(statRoot.virtual).toBe(true);
      expect(statRoot.readOnly).toBe(true);
      expect(statRoot.snapshotVersion).toBe("legacy");
      expect(statRoot.entryCount).toBe(2);

      const statLeaf = await statSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "docs/a",
      );
      expect(statLeaf.cid).toBe(cidFile.toString());
      expect(statLeaf.kind).toBe("file");

      const statVirtualDir = await statSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "docs",
      );
      expect(statVirtualDir.cid).toBeNull();
      expect(statVirtualDir.kind).toBe("directory");
      expect(statVirtualDir.entryCount).toBe(3);

      const statOther = await statSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "docs/other",
      );
      expect(statOther.kind).toBe("other");

      await expect(
        statSwarmFsPath(env.context, REMOTE_SWARM_URL, "nope"),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND", exitCode: 1 });

      // 5. setSwarmFsPath & removeSwarmFsPath reject legacy Swarms
      mockHooks.pointer = () =>
        Promise.resolve({
          read: () => Promise.resolve(legacyHeader.head),
          write: vi.fn(),
          writeWithReceipt: vi.fn(),
        });
      mockHooks.readSnapshot = () => Promise.resolve(legacySnapshot);

      await expect(
        setSwarmFsPath(
          env.context,
          REMOTE_SWARM_URL,
          "docs/new",
          cidRaw.toString(),
        ),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_SWARM_VERSION",
        exitCode: 1,
        phase: "state",
      });
      await expect(
        removeSwarmFsPath(env.context, REMOTE_SWARM_URL, "docs/a"),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_SWARM_VERSION",
        exitCode: 1,
        phase: "state",
      });
    } finally {
      await env.cleanup();
    }
  });

  // TC-S6
  it("commitSwarmPaths commits via SQLite CAS on local Swarm and retries on 412 conflict", async () => {
    const env = createLocalEnv();
    try {
      const provideSpy = vi.fn();
      mockHooks.provideShallowContent = provideSpy;

      const cid1 = await putRaw(env.store, "val-1");
      const cid2 = await putRaw(env.store, "val-2");
      const cid3 = await putRaw(env.store, "val-3");

      // Initial write
      const first = await commitSwarmPaths(env.context, LOCAL_SWARM_URL, {
        plan: () =>
          Promise.resolve({
            kind: "commit",
            operations: [
              { op: "set", path: "a/one", targetCid: cid1 },
              { op: "set", path: "b/two", targetCid: cid2 },
            ],
            result: "ok",
          }),
      });
      expect(first.changed).toBe(true);
      expect(first.attempts).toBe(1);
      expect(first.result).toBe("ok");
      expect(provideSpy).not.toHaveBeenCalled();
      expect(env.store.pins()).toContain(first.rootCid);
      // Verify LOCAL_SWARM_HOLD_OWNER holds the pin
      expect(LOCAL_SWARM_HOLD_OWNER).toBe("local-swarm-head");

      // Concurrent 412 on first attempt: bump SQLite HEAD inside plan on attempt 0
      const second = await commitSwarmPaths(env.context, LOCAL_SWARM_URL, {
        plan: async (planCtx) => {
          if (planCtx.attempt === 0) {
            await setSwarmFsPath(
              env.context,
              LOCAL_SWARM_URL,
              "concurrent/other",
              cid3.toString(),
            );
          }
          return {
            kind: "commit",
            operations: [
              { op: "set", path: "a/three", targetCid: cid3 },
              { op: "delete", path: "b/two" },
            ],
            result: "retried",
          };
        },
      });
      expect(second.changed).toBe(true);
      expect(second.attempts).toBe(2);
      expect(second.removedCids.get("b/two")?.toString()).toBe(cid2.toString());
      expect(
        (
          await resolveUnixfsPath(
            env.store,
            CID.parse(second.rootCid),
            "concurrent/other",
          )
        )?.toString(),
      ).toBe(cid3.toString());
    } finally {
      await env.cleanup();
    }
  });

  // TC-S7
  it("commitSwarmPaths handles networked Pivot Receipt, 412 retries, exhaustion, and custom error messages", async () => {
    const env = createLocalEnv();
    try {
      env.context.node = FAKE_NODE;

      const cid1 = await putRaw(env.store, "net-1");
      const v7 = await makeV7Root(env.store);
      let currentHeadCid = "bafyhead0";
      let currentRootCid = v7.rootCid.toString();

      const order: string[] = [];
      mockHooks.pointer = () =>
        Promise.resolve({
          read: () =>
            Promise.resolve({
              cid: currentHeadCid,
              value: { root: currentRootCid },
              root: currentRootCid,
              etag: `"${currentHeadCid}"`,
            }),
          write: vi.fn(),
          writeWithReceipt: vi.fn(),
        });
      mockHooks.readSnapshot = () =>
        Promise.resolve({
          ...v7.snapshot,
          stateBundle: {
            ...v7.snapshot.stateBundle!,
            cid: currentRootCid,
          },
        });
      mockHooks.provideShallowContent = () => {
        order.push("provide");
        return Promise.resolve();
      };
      mockHooks.invalidateSwarmHeader = () => {
        order.push("invalidate");
      };
      mockHooks.swarmHeader = () => {
        order.push("refresh");
        return Promise.resolve(
          makeFakeHeader(
            v7.snapshot,
            currentRootCid,
            "network",
            currentHeadCid,
          ),
        );
      };

      // 1. Normal networked commit order
      mockHooks.writeNamesHead = (
        _ctx: SwarmModule.SwarmContext,
        _url: string,
        _head: SwarmModule.BoundHead,
        nextRoot: string,
      ) => {
        order.push("writeHead");
        currentRootCid = nextRoot;
        currentHeadCid = "bafyhead1";
        return Promise.resolve({
          cid: currentHeadCid,
          value: { root: nextRoot },
        });
      };

      const committed = await commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
        plan: () =>
          Promise.resolve({
            kind: "commit",
            operations: [{ op: "set", path: "x/1", targetCid: cid1 }],
            result: undefined,
          }),
      });
      expect(order).toEqual(["provide", "invalidate", "writeHead", "refresh"]);
      expect(committed.headCid).toBe("bafyhead1");
      expect(committed.attempts).toBe(1);

      // 2. Two 412s then success
      let writeCount = 0;
      const cid2 = await putRaw(env.store, "net-2");
      mockHooks.writeNamesHead = (
        _ctx: SwarmModule.SwarmContext,
        _url: string,
        _head: SwarmModule.BoundHead,
        nextRoot: string,
      ) => {
        writeCount++;
        if (writeCount <= 2)
          return Promise.reject(
            new ScopeApiError(412, "cas_conflict", "conflict", {}),
          );
        currentRootCid = nextRoot;
        currentHeadCid = "bafyhead2";
        return Promise.resolve({
          cid: currentHeadCid,
          value: { root: nextRoot },
        });
      };

      const retried = await commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
        plan: () =>
          Promise.resolve({
            kind: "commit",
            operations: [{ op: "set", path: "x/2", targetCid: cid2 }],
            result: undefined,
          }),
      });
      expect(retried.attempts).toBe(3);

      // 3. Exhaust maxAttempts -> OPERATION_FAILED ("HEAD is busy")
      mockHooks.writeNamesHead = () =>
        Promise.reject(
          new ScopeApiError(412, "cas_conflict", "always busy", {}),
        );

      await expect(
        commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
          maxAttempts: 3,
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [{ op: "set", path: "x/3", targetCid: cid2 }],
              result: undefined,
            }),
        }),
      ).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        exitCode: 1,
        phase: "publication",
      });

      // 4. PIVOT_PIN_FAILED, HEAD_UNCONFIRMED, PIN_STALE, and custom messages
      mockHooks.writeNamesHead = () =>
        Promise.reject(
          new HostError("pivot down", 1, "PIVOT_PIN_FAILED", "publication"),
        );
      await expect(
        commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [{ op: "set", path: "x/4", targetCid: cid2 }],
              result: undefined,
            }),
        }),
      ).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED", exitCode: 1 });

      mockHooks.writeNamesHead = () =>
        Promise.reject(new Error("socket reset"));
      await expect(
        commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [{ op: "set", path: "x/4", targetCid: cid2 }],
              result: undefined,
            }),
        }),
      ).rejects.toMatchObject({
        code: "HEAD_UNCONFIRMED",
        exitCode: 1,
      });
      await expect(
        commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
          messages: { unconfirmed: () => "custom-unconfirmed" },
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [{ op: "set", path: "x/4", targetCid: cid2 }],
              result: undefined,
            }),
        }),
      ).rejects.toMatchObject({
        code: "HEAD_UNCONFIRMED",
        exitCode: 1,
        message: "custom-unconfirmed",
      });

      mockHooks.writeNamesHead = (
        _ctx: SwarmModule.SwarmContext,
        _url: string,
        _head: SwarmModule.BoundHead,
        nextRoot: string,
      ) => Promise.resolve({ cid: "bafyhead3", value: { root: nextRoot } });
      mockHooks.swarmHeader = () => Promise.reject(new Error("refresh failed"));
      await expect(
        commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [{ op: "set", path: "x/5", targetCid: cid2 }],
              result: undefined,
            }),
        }),
      ).rejects.toMatchObject({
        code: "PIN_STALE",
        exitCode: 1,
      });
      await expect(
        commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
          messages: { pinStale: () => "custom-stale" },
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [{ op: "set", path: "x/5", targetCid: cid2 }],
              result: undefined,
            }),
        }),
      ).rejects.toMatchObject({
        code: "PIN_STALE",
        exitCode: 1,
        message: "custom-stale",
      });
    } finally {
      await env.cleanup();
    }
  });

  // TC-S8
  it("commitSwarmPaths supports planner drift, noop/unchanged early exit, separate roots, refreshAfterCommit=false, and allowLegacyNames", async () => {
    const env = createLocalEnv();
    try {
      env.context.node = FAKE_NODE;

      const cid1 = await putRaw(env.store, "d1");
      const cid2 = await putRaw(env.store, "d2");
      const cid3 = await putRaw(env.store, "d3");

      const v7Initial = await makeV7Root(env.store, [
        { Name: "existing", Hash: cid1, Tsize: 2 },
      ]);
      const v7Drifted = await makeV7Root(env.store, [
        { Name: "existing", Hash: cid1, Tsize: 2 },
        { Name: "drifted", Hash: cid2, Tsize: 2 },
      ]);

      let activeRoot = v7Initial.rootCid.toString();
      const provideSpy = vi.fn();
      const writeSpy = vi.fn();
      const refreshSpy = vi.fn();

      mockHooks.pointer = () =>
        Promise.resolve({
          read: () =>
            Promise.resolve({
              cid: "bafyhead",
              value: { root: activeRoot },
              root: activeRoot,
              etag: '"bafyhead"',
            }),
          write: vi.fn(),
          writeWithReceipt: vi.fn(),
        });
      mockHooks.readSnapshot = () =>
        Promise.resolve({
          ...v7Initial.snapshot,
          stateBundle: { ...v7Initial.snapshot.stateBundle!, cid: activeRoot },
        });
      mockHooks.provideShallowContent = provideSpy;
      mockHooks.invalidateSwarmHeader = vi.fn();
      mockHooks.writeNamesHead = writeSpy;
      mockHooks.swarmHeader = refreshSpy;

      // 1. Planner drift detection across 412
      let calls = 0;
      writeSpy.mockImplementationOnce(() => {
        activeRoot = v7Drifted.rootCid.toString();
        return Promise.reject(
          new ScopeApiError(412, "cas_conflict", "drift", {}),
        );
      });
      writeSpy.mockImplementationOnce(
        (_ctx: unknown, _url: unknown, _head: unknown, nextRoot: string) =>
          Promise.resolve({
            cid: "bafyhead-next",
            value: { root: nextRoot },
          }),
      );

      const seenDrifted: boolean[] = [];
      const driftRes = await commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
        refreshAfterCommit: false,
        plan: async (planCtx) => {
          calls++;
          const driftedVal = await planCtx.resolve("drifted");
          seenDrifted.push(Boolean(driftedVal));
          return {
            kind: "commit",
            operations: [{ op: "set", path: "target", targetCid: cid3 }],
            recursiveRoots: [cid3.toString()],
            retainedRecursive: [cid3.toString(), cid1.toString()],
            result: calls,
          };
        },
      });
      expect(seenDrifted).toEqual([false, true]);
      expect(driftRes.attempts).toBe(2);
      // 3. recursiveRoots vs retainedRecursive separation
      expect(provideSpy).toHaveBeenLastCalledWith(
        env.store,
        expect.objectContaining({
          recursiveRoots: [cid3.toString()],
          retainedRecursive: [cid3.toString(), cid1.toString()],
        }),
      );
      // 4. refreshAfterCommit: false skips swarmHeader
      expect(refreshSpy).toHaveBeenCalledTimes(0);

      // 2. Idempotent noop & !applied.changed early exit
      provideSpy.mockClear();
      writeSpy.mockClear();
      const noopRes = await commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
        plan: () => Promise.resolve({ kind: "noop", result: "noop-val" }),
      });
      expect(noopRes.changed).toBe(false);
      expect(noopRes.result).toBe("noop-val");

      const unchangedRes = await commitSwarmPaths(
        env.context,
        REMOTE_SWARM_URL,
        {
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [{ op: "set", path: "existing", targetCid: cid1 }],
              result: "same",
            }),
        },
      );
      expect(unchangedRes.changed).toBe(false);
      expect(provideSpy).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();

      // 5. allowLegacyNames: true (auto-mapped operations & explicit legacyNames)
      const legacySnapshot: SwarmModule.Snapshot = {
        v: 2,
        names: { old: cid1 },
      };
      mockHooks.readSnapshot = () => Promise.resolve(legacySnapshot);
      const prepareSpy = vi.fn(() => Promise.resolve("bafylegacynew"));
      mockHooks.prepareNamesPublication = prepareSpy;
      writeSpy.mockResolvedValue({
        cid: "bafylegacyhead2",
        value: { root: "bafylegacynew" },
      });

      const legacyAuto = await commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
        allowLegacyNames: true,
        refreshAfterCommit: false,
        plan: () =>
          Promise.resolve({
            kind: "commit",
            operations: [
              { op: "set", path: "added", targetCid: cid2 },
              { op: "delete", path: "old" },
            ],
            result: undefined,
          }),
      });
      expect(legacyAuto.changed).toBe(true);
      expect(legacyAuto.removedCids.get("old")?.toString()).toBe(
        cid1.toString(),
      );
      expect(prepareSpy).toHaveBeenCalledWith(
        env.context,
        REMOTE_SWARM_URL,
        legacySnapshot,
        { added: cid2 },
        [cid2.toString()],
        [cid2.toString()],
      );

      const legacyExplicit = await commitSwarmPaths(
        env.context,
        REMOTE_SWARM_URL,
        {
          allowLegacyNames: true,
          refreshAfterCommit: false,
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [],
              legacyNames: { custom: cid3 },
              recursiveRoots: [cid3.toString()],
              result: "explicit",
            }),
        },
      );
      expect(legacyExplicit.result).toBe("explicit");

      // Legacy auto-mapped delete of non-existent path fails
      await expect(
        commitSwarmPaths(env.context, REMOTE_SWARM_URL, {
          allowLegacyNames: true,
          refreshAfterCommit: false,
          plan: () =>
            Promise.resolve({
              kind: "commit",
              operations: [{ op: "delete", path: "missing-legacy" }],
              result: undefined,
            }),
        }),
      ).rejects.toThrow("Path does not exist");
    } finally {
      await env.cleanup();
    }
  });

  // TC-S9
  it(
    "I07/I10: provides explicit source dependencies without adding them to history or changing raw target identity",
    { tags: ["release-e2e"] },
    async () => {
      const env = createLocalEnv();
      try {
        const target = (await putRaw(env.store, "source target")).toString();
        const dependency = (
          await putRaw(env.store, "source business dependency")
        ).toString();
        const v7 = await makeV7Root(env.store);
        env.context.node = FAKE_NODE;
        mockHooks.pointer = () =>
          Promise.resolve({
            read: () =>
              Promise.resolve({
                value: { root: v7.rootCid.toString() },
                root: v7.rootCid.toString(),
                cid: "bafyhead",
                etag: '"bafyhead"',
              }),
            write: () => Promise.resolve({ value: {}, cid: "bafywritten" }),
            writeWithReceipt: () =>
              Promise.resolve({ value: {}, cid: "bafywritten" }),
          });
        mockHooks.readSnapshot = () => Promise.resolve(v7.snapshot);
        mockHooks.writeNamesHead = (_ctx, _url, _head, root) =>
          Promise.resolve({ value: { root }, cid: "bafywritten" });
        mockHooks.swarmHeader = () =>
          Promise.resolve(
            makeFakeHeader(
              v7.snapshot,
              v7.rootCid.toString(),
              "network",
              "bafywritten",
            ),
          );
        const provide = vi
          .fn<typeof ContentProviderModule.provideShallowContent>()
          .mockResolvedValue();
        mockHooks.provideShallowContent = provide;
        const prepared = await setSwarmFsPath(
          env.context,
          REMOTE_SWARM_URL,
          "source/prepared",
          target,
          { recursiveRoots: [target, dependency] },
        );
        expect(prepared.cid).toBe(target);
        expect(
          (
            await resolveUnixfsPath(
              env.store,
              CID.parse(prepared.rootCid),
              "source/prepared",
            )
          )?.toString(),
        ).toBe(target);
        expect(provide.mock.calls[0]![1].recursiveRoots).toEqual([
          target,
          dependency,
        ]);
        expect(provide.mock.calls[0]![1].retainedRecursive).toEqual([target]);
        await setSwarmFsPath(
          env.context,
          REMOTE_SWARM_URL,
          "source/raw",
          target,
        );
        expect(provide.mock.calls[1]![1].recursiveRoots).toEqual([target]);
        expect(provide.mock.calls[1]![1].retainedRecursive).toEqual([target]);
      } finally {
        await env.cleanup();
      }
    },
  );

  it("setSwarmFsPath validates local block presence and enforces expect/replace/idempotency matrix", async () => {
    const env = createLocalEnv();
    try {
      const cidA = (await putRaw(env.store, "A")).toString();
      const cidB = (await putRaw(env.store, "B")).toString();
      const cidWrong = (await putRaw(env.store, "W")).toString();
      const cidMissing = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("not-present")),
      ).toString();

      // 1. Missing local block -> CONTENT_NOT_FOUND
      await expect(
        setSwarmFsPath(env.context, LOCAL_SWARM_URL, "docs/p", cidMissing),
      ).rejects.toMatchObject({
        code: "CONTENT_NOT_FOUND",
        exitCode: 1,
        phase: "state",
      });

      // 8. Mutually exclusive expect + replace -> INVALID_ARGUMENT
      await expect(
        setSwarmFsPath(env.context, LOCAL_SWARM_URL, "docs/p", cidA, {
          expect: cidB,
          replace: true,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT", exitCode: 2 });

      // Expect on non-existent path -> EDIT_CONFLICT
      await expect(
        setSwarmFsPath(env.context, LOCAL_SWARM_URL, "docs/p", cidA, {
          expect: cidA,
        }),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

      // 2. Create new path
      const created = await setSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "docs/p",
        cidA,
      );
      expect(created.changed).toBe(true);
      expect(created.previousCid).toBeNull();
      expect(created.cid).toBe(cidA);

      // 3. Idempotent repeats (none, expect, replace)
      expect(
        (await setSwarmFsPath(env.context, LOCAL_SWARM_URL, "docs/p", cidA))
          .changed,
      ).toBe(false);
      expect(
        (
          await setSwarmFsPath(env.context, LOCAL_SWARM_URL, "docs/p", cidA, {
            expect: cidA,
          })
        ).changed,
      ).toBe(false);
      expect(
        (
          await setSwarmFsPath(env.context, LOCAL_SWARM_URL, "docs/p", cidA, {
            replace: true,
          })
        ).changed,
      ).toBe(false);

      // 4. Overwrite without expect/replace -> EDIT_CONFLICT (3)
      await expect(
        setSwarmFsPath(env.context, LOCAL_SWARM_URL, "docs/p", cidB),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

      // 6. Wrong expect -> EDIT_CONFLICT (3)
      await expect(
        setSwarmFsPath(env.context, LOCAL_SWARM_URL, "docs/p", cidB, {
          expect: cidWrong,
        }),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

      // 5. Matching expect -> succeeds
      const updated = await setSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "docs/p",
        cidB,
        { expect: cidA },
      );
      expect(updated.changed).toBe(true);
      expect(updated.previousCid).toBe(cidA);
      expect(updated.cid).toBe(cidB);

      // 7. --replace -> succeeds
      const replaced = await setSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "docs/p",
        cidA,
        { replace: true },
      );
      expect(replaced.changed).toBe(true);
      expect(replaced.previousCid).toBe(cidB);
      expect(replaced.cid).toBe(cidA);
    } finally {
      await env.cleanup();
    }
  });

  // TC-S10
  it("removeSwarmFsPath enforces conflict matrix, prunes empty ancestors, and passes empty recursiveRoots on network", async () => {
    const env = createLocalEnv();
    try {
      const cidA = (await putRaw(env.store, "rm-A")).toString();
      const cidB = (await putRaw(env.store, "rm-B")).toString();

      await setSwarmFsPath(env.context, LOCAL_SWARM_URL, "a/b/c", cidA);

      // 2. Missing path without expect -> PATH_NOT_FOUND (1)
      await expect(
        removeSwarmFsPath(env.context, LOCAL_SWARM_URL, "missing/x"),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND", exitCode: 1 });

      // 3. Missing path with expect -> EDIT_CONFLICT (3)
      await expect(
        removeSwarmFsPath(env.context, LOCAL_SWARM_URL, "missing/x", {
          expect: cidA,
        }),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

      // 4. Existing path with mismatched expect -> EDIT_CONFLICT (3)
      await expect(
        removeSwarmFsPath(env.context, LOCAL_SWARM_URL, "a/b/c", {
          expect: cidB,
        }),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

      // 1a. Remove without expect -> prunes a/b and a, keeps /
      const removed = await removeSwarmFsPath(
        env.context,
        LOCAL_SWARM_URL,
        "a/b/c",
      );
      expect(removed.changed).toBe(true);
      expect(removed.removedCid).toBe(cidA);
      await expect(
        statSwarmFsPath(env.context, LOCAL_SWARM_URL, "a"),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });
      const afterRoot = await listSwarmFsPath(env.context, LOCAL_SWARM_URL);
      expect(afterRoot.entries.map((e) => e.name)).not.toContain("a");

      // 1b. Rebuild and remove with matching expect on mocked networked v7 Swarm
      env.context.node = FAKE_NODE;
      const v7 = await makeV7Root(env.store);
      const mounted = await setUnixfsPath(
        env.store,
        v7.rootCid,
        "a/b/c",
        CID.parse(cidA),
      );
      const snapWithPath: SwarmModule.Snapshot = {
        ...v7.snapshot,
        stateBundle: {
          ...v7.snapshot.stateBundle!,
          cid: mounted.newRootCid.toString(),
        },
      };
      const provideSpy = vi.fn();
      mockHooks.pointer = () =>
        Promise.resolve({
          read: () =>
            Promise.resolve({
              cid: "bafyhead-net",
              value: { root: mounted.newRootCid.toString() },
              root: mounted.newRootCid.toString(),
              etag: '"bafyhead-net"',
            }),
          write: vi.fn(),
          writeWithReceipt: vi.fn(),
        });
      mockHooks.readSnapshot = () => Promise.resolve(snapWithPath);
      mockHooks.provideShallowContent = provideSpy;
      mockHooks.invalidateSwarmHeader = vi.fn();
      mockHooks.writeNamesHead = (
        _ctx: SwarmModule.SwarmContext,
        _url: string,
        _head: SwarmModule.BoundHead,
        nextRoot: string,
      ) =>
        Promise.resolve({
          cid: "bafyhead-net-2",
          value: { root: nextRoot },
        });
      mockHooks.swarmHeader = () =>
        Promise.resolve(
          makeFakeHeader(
            snapWithPath,
            v7.rootCid.toString(),
            "network",
            "bafyhead-net-2",
          ),
        );

      const netRemoved = await removeSwarmFsPath(
        env.context,
        REMOTE_SWARM_URL,
        "a/b/c",
        { expect: cidA },
      );
      expect(netRemoved.removedCid).toBe(cidA);
      expect(provideSpy).toHaveBeenCalledWith(
        env.store,
        expect.objectContaining({ recursiveRoots: [] }),
      );
    } finally {
      await env.cleanup();
    }
  });
});
