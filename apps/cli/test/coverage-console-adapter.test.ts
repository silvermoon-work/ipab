import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BundleCardPreview } from "@ipab/bundle";
import { HostError } from "../src/errors.js";
import type { HubSwarmEntry } from "../src/hub-store.js";
import type { SwarmCatalogEntry } from "../src/system-console.js";
import {
  DaemonConsoleAdapter,
  type DaemonConsoleHost,
} from "../src/daemon-service/console-adapter.js";
import * as swarmModule from "../src/swarm.js";
import * as swarmFsModule from "../src/swarm-fs.js";
import * as consoleFsModule from "../src/system-console-fs.js";
import * as historyModule from "../src/history.js";

vi.mock("../src/swarm.js", async (original) => {
  const actual = await original<typeof swarmModule>();
  return {
    ...actual,
    accountProfile: vi.fn(),
  };
});

vi.mock("../src/swarm-fs.js", async (original) => {
  const actual = await original<typeof swarmFsModule>();
  return {
    ...actual,
    readSwarmFsSnapshot: vi.fn(),
    commitSwarmPaths: vi.fn(),
    swarmRootSkipFiles: vi.fn(() => new Set<string>()),
  };
});

vi.mock("../src/system-console-fs.js", async (original) => {
  const actual = await original<typeof consoleFsModule>();
  return {
    ...actual,
    listV7ConsoleFs: vi.fn(),
    statV7ConsoleFs: vi.fn(),
    searchV7ConsoleFs: vi.fn(),
  };
});

vi.mock("../src/history.js", async (original) => {
  const actual = await original<typeof historyModule>();
  return {
    ...actual,
    removeHistory: vi.fn(),
  };
});

async function makeCid(label: string): Promise<string> {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  return CID.createV1(0x55, digest).toString();
}

function makePreview(cid: string, withAssets: boolean): BundleCardPreview {
  return {
    cid,
    schemaCid: cid,
    contentType: "text/plain",
    title: "Demo",
    description: "Desc",
    layout: "compact",
    thumbnail: withAssets
      ? {
          path: "thumb.png",
          mimeType: "image/png",
          bytes: 128,
          alt: "thumb",
          width: 64,
          height: 64,
        }
      : null,
    snapshots: withAssets
      ? [
          {
            id: "snap-1",
            path: "snap.png",
            title: "Snap 1",
            alt: "snap",
            width: 100,
            height: 80,
            mimeType: "image/png",
          },
        ]
      : [],
    source: "manifest-fallback",
    degradedReason: null,
  };
}

function createHostMocks() {
  const authorize = vi.fn();
  const getOrRead = vi.fn();
  const hubList = vi.fn();
  const withVerifiedFsStore = vi.fn();
  const resolveSessionId = vi.fn();
  const removeSession = vi.fn();
  const runLookup = vi.fn();
  const holdLookup = vi.fn();
  const deleteSessionNotes = vi.fn();
  const transaction = vi.fn((fn: () => void) => {
    fn();
  });
  const acquireDeleteTombstone = vi.fn(() => Promise.resolve());
  const releaseDeleteTombstone = vi.fn(() => Promise.resolve());
  const getStore = vi.fn(() =>
    Promise.resolve({
      configuration: { backend: "sqlite", dataDir: "mem" },
      scope: () => ({}),
    }),
  );
  const createSwarmContext = vi.fn(() => Promise.resolve({ store: {} }));
  const finishSwarmContext = vi.fn(() => Promise.resolve());
  const withSwarmContext = vi.fn((fn: (ctx: unknown) => Promise<unknown>) =>
    fn({ store: {} }),
  );
  const resolveCidForPreview = vi.fn(() => Promise.resolve(new Uint8Array()));
  const daemonLoopbackOrigin = vi.fn<() => string | undefined>(
    () => "http://127.0.0.1:4321",
  );
  const diagnostic = vi.fn();

  const host = {
    state: {
      run: runLookup,
      hold: holdLookup,
      transaction,
      deleteSessionNotes,
    },
    mutex: {
      run: <T>(_key: string, fn: () => Promise<T>) => fn(),
    },
    hubManager: {
      list: hubList,
      withVerifiedFsStore,
    },
    sessionRegistry: {
      resolveSessionId,
      removeSession,
    },
    previewThumbnailRegistry: {
      authorize,
    },
    cardPreviewCache: {
      getOrRead,
    },
    diagnostic,
    getStore,
    daemonLoopbackOrigin,
    resolveCidForPreview,
    createSwarmContext,
    finishSwarmContext,
    withSwarmContext,
    acquireDeleteTombstone,
    releaseDeleteTombstone,
  } as unknown as DaemonConsoleHost;

  return {
    host,
    authorize,
    getOrRead,
    hubList,
    withVerifiedFsStore,
    resolveSessionId,
    removeSession,
    runLookup,
    holdLookup,
    deleteSessionNotes,
    acquireDeleteTombstone,
    releaseDeleteTombstone,
    daemonLoopbackOrigin,
    diagnostic,
  };
}

function makeTarget(
  overrides: Partial<SwarmCatalogEntry> = {},
): SwarmCatalogEntry {
  return {
    identityKey: "hub:https://hub.example:owner-1:pending",
    alias: "demo",
    transport: "hub",
    url: "https://hub.example",
    owner: "owner-1",
    swarmId: null,
    isDefault: false,
    reachable: true,
    ...overrides,
  } as SwarmCatalogEntry;
}

describe(
  "DaemonConsoleAdapter behavior and error branches",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("builds preview context with/without scopeId and baseOrigin and formats previews", async () => {
      const mocks = createHostMocks();
      const adapter = new DaemonConsoleAdapter(mocks.host);
      const cid = await makeCid("preview-1");

      mocks.daemonLoopbackOrigin.mockReturnValue(undefined);
      const ctxNoScope = adapter.consolePreviewContext();
      expect(ctxNoScope.scopeId).toBeUndefined();
      expect(ctxNoScope.baseOrigin).toBeUndefined();

      mocks.daemonLoopbackOrigin.mockReturnValue("http://127.0.0.1:9999");
      const ctxScoped = adapter.consolePreviewContext("scope-a");
      expect(ctxScoped.scopeId).toBe("scope-a");
      expect(ctxScoped.baseOrigin).toBe("http://127.0.0.1:9999");

      const formatted = adapter.formatDaemonCardPreview(
        makePreview(cid, true),
        "scope-a",
      );
      expect(mocks.authorize).toHaveBeenCalledWith("scope-a", cid);
      expect(formatted.thumbnail?.url).toContain("127.0.0.1:9999");
      expect(formatted.thumbnail?.url).not.toContain("?");
      expect(formatted.thumbnail?.url).not.toContain("viewGrant");
      expect(formatted.snapshots).toHaveLength(1);
      expect(formatted.snapshots[0]?.url).toContain("127.0.0.1:9999");
      expect(formatted.snapshots[0]?.url).not.toContain("?");
      expect(formatted.snapshots[0]?.url).not.toContain("viewGrant");

      const plain = adapter.formatDaemonCardPreview(makePreview(cid, false));
      expect(plain.thumbnail).toBeNull();
      expect(plain.snapshots).toEqual([]);
    });

    it("reads card preview via hubEntry, falls back on hub failure, and propagates abort", async () => {
      const mocks = createHostMocks();
      const adapter = new DaemonConsoleAdapter(mocks.host);
      const cid = await makeCid("preview-hub");
      const preview = makePreview(cid, false);
      const hubEntry = {
        url: "https://hub.example",
        owner: "owner-1",
        swarmId: null,
      } as unknown as HubSwarmEntry;

      mocks.withVerifiedFsStore.mockImplementationOnce(
        async (
          _entry: HubSwarmEntry,
          _sig: AbortSignal | undefined,
          fn: (arg: {
            store: { block: { get: () => Promise<Uint8Array> } };
          }) => Promise<BundleCardPreview>,
        ) =>
          fn({
            store: {
              block: { get: () => Promise.resolve(new Uint8Array([1])) },
            },
          }),
      );
      mocks.getOrRead.mockResolvedValue(preview);

      const ac = new AbortController();
      const res1 = await adapter.readDaemonCardPreview(
        cid,
        ac.signal,
        "s1",
        hubEntry,
      );
      expect(res1.cid).toBe(cid);

      // Hub failure falls back to resolveCidForPreview when not aborted
      mocks.withVerifiedFsStore.mockRejectedValueOnce(new Error("hub down"));
      const res2 = await adapter.readDaemonCardPreview(
        cid,
        undefined,
        "s1",
        hubEntry,
      );
      expect(res2.cid).toBe(cid);

      // Aborted signal rethrows instead of falling back
      const aborted = new AbortController();
      aborted.abort(new Error("cancelled"));
      mocks.withVerifiedFsStore.mockRejectedValueOnce(new Error("hub down"));
      await expect(
        adapter.readDaemonCardPreview(cid, aborted.signal, "s1", hubEntry),
      ).rejects.toThrow("cancelled");
    });

    it("resolves hub entry by exact identityKey (with null swarmId), by url+owner fallback, or throws stale target", async () => {
      const mocks = createHostMocks();
      const adapter = new DaemonConsoleAdapter(mocks.host);
      const hubA = {
        url: "https://hub.example",
        owner: "owner-1",
        swarmId: null,
      } as unknown as HubSwarmEntry;
      mocks.hubList.mockResolvedValue([hubA]);

      const exact = await adapter.resolveHubEntryForConsoleTarget(makeTarget());
      expect(exact).toBe(hubA);

      const byUrlOwner = await adapter.resolveHubEntryForConsoleTarget(
        makeTarget({
          identityKey: "hub:https://hub.example:owner-1:old-id",
        }),
      );
      expect(byUrlOwner).toBe(hubA);

      await expect(
        adapter.resolveHubEntryForConsoleTarget(
          makeTarget({
            identityKey: "hub:https://other.example:owner-2:x",
            url: "https://other.example",
            owner: "owner-2",
          }),
        ),
      ).rejects.toThrow(/no longer registered/);
    });

    it("returns trimmed displayName or null in consoleGetProfile", async () => {
      const mocks = createHostMocks();
      const adapter = new DaemonConsoleAdapter(mocks.host);
      const sig = new AbortController().signal;

      vi.mocked(swarmModule.accountProfile).mockResolvedValueOnce({
        name: "  Alice  ",
      } as Awaited<ReturnType<typeof swarmModule.accountProfile>>);
      expect(await adapter.consoleGetProfile(sig)).toEqual({
        displayName: "Alice",
      });

      vi.mocked(swarmModule.accountProfile).mockResolvedValueOnce({
        name: "   ",
      } as Awaited<ReturnType<typeof swarmModule.accountProfile>>);
      expect(await adapter.consoleGetProfile(sig)).toEqual({
        displayName: null,
      });

      vi.mocked(swarmModule.accountProfile).mockResolvedValueOnce({
        name: 42 as unknown as string,
      } as Awaited<ReturnType<typeof swarmModule.accountProfile>>);
      expect(await adapter.consoleGetProfile(sig)).toEqual({
        displayName: null,
      });
    });

    it("rejects non-local targets with missing URL across ls/stat/search and forwards cursor", async () => {
      const mocks = createHostMocks();
      const adapter = new DaemonConsoleAdapter(mocks.host);
      const sig = new AbortController().signal;
      const stale = makeTarget({
        transport: "local" as SwarmCatalogEntry["transport"],
      });
      const badRemote = makeTarget({
        transport: "remote" as unknown as SwarmCatalogEntry["transport"],
        url: null as unknown as string,
      });

      await expect(
        adapter.consoleFsLs({ target: badRemote, path: "/", limit: 10 }, sig),
      ).rejects.toThrow(/no resolvable URL/);
      await expect(
        adapter.consoleFsStat({ target: badRemote, path: "/" }, sig),
      ).rejects.toThrow(/no resolvable URL/);
      await expect(
        adapter.consoleFsSearch(
          { target: badRemote, q: "x", kind: "all", limit: 10, offset: 0 },
          sig,
        ),
      ).rejects.toThrow(/no resolvable URL/);

      const rootCid = await makeCid("fs-root");
      vi.mocked(swarmFsModule.readSwarmFsSnapshot).mockResolvedValue({
        snapshot: { stateBundle: { cid: rootCid } },
        source: "local",
      } as unknown as Awaited<
        ReturnType<typeof swarmFsModule.readSwarmFsSnapshot>
      >);
      vi.mocked(consoleFsModule.listV7ConsoleFs).mockResolvedValue({
        entries: [],
      } as unknown as Awaited<
        ReturnType<typeof consoleFsModule.listV7ConsoleFs>
      >);
      await adapter.consoleFsLs(
        { target: stale, path: "/", limit: 10, cursor: "cur-1" },
        sig,
      );
      expect(consoleFsModule.listV7ConsoleFs).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: "cur-1" }),
      );
    });

    it("evaluates consoleHasActiveRetentionHold across owned, missing hold, dead pid, alive pid, and errors", () => {
      const mocks = createHostMocks();
      const adapter = new DaemonConsoleAdapter(mocks.host);

      mocks.runLookup.mockReturnValueOnce({
        retention: { owned: false, owner: null },
      });
      expect(adapter.consoleHasActiveRetentionHold("r1")).toBe(false);

      mocks.runLookup.mockReturnValueOnce({
        retention: { owned: true, owner: null },
      });
      expect(adapter.consoleHasActiveRetentionHold("r2")).toBe(false);

      mocks.runLookup.mockReturnValueOnce({
        retention: { owned: true, owner: "h1" },
      });
      mocks.holdLookup.mockReturnValueOnce(null);
      expect(adapter.consoleHasActiveRetentionHold("r3")).toBe(false);

      mocks.runLookup.mockReturnValueOnce({
        retention: { owned: true, owner: "h2" },
      });
      mocks.holdLookup.mockReturnValueOnce({ pid: null });
      expect(adapter.consoleHasActiveRetentionHold("r4")).toBe(false);

      mocks.runLookup.mockReturnValueOnce({
        retention: { owned: true, owner: "h3" },
      });
      mocks.holdLookup.mockReturnValueOnce({ pid: process.pid });
      expect(adapter.consoleHasActiveRetentionHold("r5")).toBe(true);

      mocks.runLookup.mockImplementationOnce(() => {
        throw new Error("not found");
      });
      expect(adapter.consoleHasActiveRetentionHold("r6")).toBe(false);
    });

    it("inspects local output path for hit, null cid, PATH_NOT_FOUND, and unexpected errors", async () => {
      const mocks = createHostMocks();
      const adapter = new DaemonConsoleAdapter(mocks.host);
      const rootCid = await makeCid("inspect-root");
      vi.mocked(swarmFsModule.readSwarmFsSnapshot).mockResolvedValue({
        snapshot: { stateBundle: { cid: rootCid } },
        source: "local",
      } as unknown as Awaited<
        ReturnType<typeof swarmFsModule.readSwarmFsSnapshot>
      >);

      vi.mocked(consoleFsModule.statV7ConsoleFs).mockResolvedValueOnce({
        entry: { cid: undefined },
      } as unknown as Awaited<
        ReturnType<typeof consoleFsModule.statV7ConsoleFs>
      >);
      expect(await adapter.consoleInspectLocalOutputPath("docs/out")).toEqual({
        exists: true,
        cid: null,
      });

      vi.mocked(consoleFsModule.statV7ConsoleFs).mockRejectedValueOnce(
        new HostError("missing", 1, "PATH_NOT_FOUND", "swarm"),
      );
      expect(await adapter.consoleInspectLocalOutputPath("docs/out")).toEqual({
        exists: false,
        cid: null,
      });

      vi.mocked(consoleFsModule.statV7ConsoleFs).mockRejectedValueOnce(
        new Error("disk failure"),
      );
      await expect(
        adapter.consoleInspectLocalOutputPath("docs/out"),
      ).rejects.toThrow("disk failure");
    });

    it("handles consoleRemoveSessionAndHistory across deleteOutput=false and guard/commit/remove error paths", async () => {
      const mocks = createHostMocks();
      const adapter = new DaemonConsoleAdapter(mocks.host);
      const cid = await makeCid("expected-out");
      const otherCid = await makeCid("modified-out");

      // 1. deleteOutput=false, session resolved to null -> fallback to params.sessionId, no history -> deletes notes
      mocks.resolveSessionId.mockReturnValue(null);
      mocks.removeSession.mockResolvedValue({ removed: true });
      mocks.runLookup.mockImplementation(() => {
        throw new Error("no run");
      });
      const safeGuard = (path: string | null) => () =>
        Promise.resolve({
          eligible: true,
          status: "safe" as const,
          path,
          expectedCid: null,
          actualCid: null,
          reason: null,
          blockingRefs: [],
        });

      const r1 = await adapter.consoleRemoveSessionAndHistory({
        sessionId: "sess-1",
        runId: "run-1",
        deleteOutput: false,
        expectedOutputPath: null,
        expectedOutputCid: null,
        assertGuards: safeGuard(null),
      });
      expect(r1.recordRemoved).toBe(true);
      expect(mocks.deleteSessionNotes).toHaveBeenCalledWith("sess-1");

      // 2. deleteOutput=true, guard ineligible with status="safe" -> mapped to "failed" + blockingRefs
      const r2 = await adapter.consoleRemoveSessionAndHistory({
        sessionId: null,
        runId: "run-2",
        deleteOutput: true,
        expectedOutputPath: "docs/out",
        expectedOutputCid: cid,
        assertGuards: () =>
          Promise.resolve({
            eligible: false,
            status: "safe",
            path: "docs/out",
            reason: "blocked by ref",
            blockingRefs: [{ kind: "session", id: "s-other" }],
          } as unknown as Awaited<
            ReturnType<
              Parameters<
                DaemonConsoleAdapter["consoleRemoveSessionAndHistory"]
              >[0]["assertGuards"]
            >
          >),
      });
      expect(r2.outputCleanup.status).toBe("failed");
      expect(r2.outputCleanup.blockingRefs).toHaveLength(1);

      // 3. deleteOutput=true, missing expectedOutputPath/Cid -> "missing"
      const r3 = await adapter.consoleRemoveSessionAndHistory({
        sessionId: null,
        runId: "run-3",
        deleteOutput: true,
        expectedOutputPath: null,
        expectedOutputCid: null,
        assertGuards: safeGuard(null),
      });
      expect(r3.outputCleanup.status).toBe("missing");

      // 4. deleteOutput=true, commitSwarmPaths plan resolves null (missing) and mismatched CID (modified)
      vi.mocked(swarmFsModule.commitSwarmPaths).mockImplementationOnce(
        async (_ctx, _url, opts) => {
          const planRes = await opts.plan({
            resolve: () => Promise.resolve(null),
          } as unknown as Parameters<typeof opts.plan>[0]);
          return { result: planRes.result } as Awaited<
            ReturnType<typeof swarmFsModule.commitSwarmPaths>
          >;
        },
      );
      const r4 = await adapter.consoleRemoveSessionAndHistory({
        sessionId: null,
        runId: "run-4",
        deleteOutput: true,
        expectedOutputPath: "docs/out",
        expectedOutputCid: cid,
        assertGuards: safeGuard("docs/out"),
      });
      expect(r4.outputCleanup.status).toBe("missing");

      vi.mocked(swarmFsModule.commitSwarmPaths).mockImplementationOnce(
        async (_ctx, _url, opts) => {
          const planRes = await opts.plan({
            resolve: () => Promise.resolve(CID.parse(otherCid)),
          } as unknown as Parameters<typeof opts.plan>[0]);
          return { result: planRes.result } as Awaited<
            ReturnType<typeof swarmFsModule.commitSwarmPaths>
          >;
        },
      );
      const r5 = await adapter.consoleRemoveSessionAndHistory({
        sessionId: null,
        runId: "run-5",
        deleteOutput: true,
        expectedOutputPath: "docs/out",
        expectedOutputCid: cid,
        assertGuards: safeGuard("docs/out"),
      });
      expect(r5.outputCleanup.status).toBe("modified");

      // 5. deleteOutput=true, commitSwarmPaths succeeds with "deleted", removeHistory throws -> recordRemoved=false but outputCleanup=deleted
      vi.mocked(swarmFsModule.commitSwarmPaths).mockImplementationOnce(
        async (_ctx, _url, opts) => {
          const planRes = await opts.plan({
            resolve: () => Promise.resolve(CID.parse(cid)),
          } as unknown as Parameters<typeof opts.plan>[0]);
          return { result: planRes.result } as Awaited<
            ReturnType<typeof swarmFsModule.commitSwarmPaths>
          >;
        },
      );
      mocks.runLookup.mockReturnValue({ id: "run-6" });
      vi.mocked(historyModule.removeHistory).mockRejectedValueOnce(
        new Error("history lock"),
      );
      const r6 = await adapter.consoleRemoveSessionAndHistory({
        sessionId: null,
        runId: "run-6",
        deleteOutput: true,
        expectedOutputPath: "docs/out",
        expectedOutputCid: cid,
        assertGuards: safeGuard("docs/out"),
      });
      expect(r6.recordRemoved).toBe(false);
      expect(r6.outputCleanup.status).toBe("deleted");
      expect(r6.error).toContain("history lock");
    });
  },
);
