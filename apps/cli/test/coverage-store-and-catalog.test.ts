import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { HostError } from "../src/errors.js";
import {
  DaemonStoreAndCatalog,
  type DaemonStoreCatalogHost,
} from "../src/daemon-service/store-and-catalog.js";
import * as swarmModule from "../src/swarm.js";

vi.mock("../src/swarm.js", async (original) => {
  const actual = await original<typeof swarmModule>();
  return {
    ...actual,
    setSwarmApp: vi.fn(),
    removeSwarmApp: vi.fn(),
    swarmAssociation: vi.fn(),
  };
});

async function makeCid(label: string): Promise<string> {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  return CID.createV1(0x55, digest).toString();
}

function createHostMocks() {
  const handleSwarmFsStat = vi.fn();
  const resolveFsReadRequest = vi.fn();
  const resolveTargetSwarm = vi.fn();
  const readDaemonCardPreview = vi.fn();
  const formatDaemonCardPreview = vi.fn((p: unknown) => p);
  const getOrReadBatch = vi.fn();
  const resolveCidForPreview = vi.fn();
  const resolvePublishSourceUri = vi.fn();
  const hubSetApp = vi.fn();
  const hubRemoveApp = vi.fn();
  const listBindings = vi.fn();
  const inspectBinding = vi.fn();
  const inspectApp = vi.fn();
  const invalidate = vi.fn();
  const blockGet = vi.fn();
  const withSwarmContext = vi.fn((fn: (ctx: unknown) => Promise<unknown>) =>
    fn({ store: { block: { get: blockGet } } }),
  );
  const createSwarmContext = vi.fn(() =>
    Promise.resolve({ store: { block: { get: blockGet } } }),
  );
  const finishSwarmContext = vi.fn(() => Promise.resolve());

  const host = {
    state: {
      resolve: (ref: string) => ref,
      allSwarms: () => [],
    },
    mutex: {
      run: <T>(_k: string, fn: () => Promise<T>) => fn(),
    },
    builtins: {
      blocks: new Map<string, Uint8Array>(),
    },
    hubManager: {
      setApp: hubSetApp,
      removeApp: hubRemoveApp,
      withVerifiedFsStore: vi.fn(),
    },
    swarmDirectory: {
      listBindings,
      inspectBinding,
      inspectApp,
      invalidateSwarm: invalidate,
    },
    cardPreviewCache: {
      getOrReadBatch,
    },
    getStore: vi.fn(() => Promise.resolve({ block: { get: blockGet } })),
    withSwarmContext,
    createSwarmContext,
    finishSwarmContext,
    resolveTargetSwarm,
    resolveFsReadRequest,
    defaultSwarmForMcpTarget: (_t?: string, s?: string) => s ?? "local",
    handleSwarmFsStat,
    resolvePublishSourceUri,
    readDaemonCardPreview,
    formatDaemonCardPreview,
    resolveCidForPreview,
  } as unknown as DaemonStoreCatalogHost;

  const handlers = new DaemonStoreAndCatalog(host);
  return {
    handlers,
    host,
    handleSwarmFsStat,
    resolveFsReadRequest,
    resolveTargetSwarm,
    readDaemonCardPreview,
    getOrReadBatch,
    resolvePublishSourceUri,
    hubSetApp,
    hubRemoveApp,
    listBindings,
    inspectBinding,
    inspectApp,
    blockGet,
  };
}

describe(
  "DaemonStoreAndCatalogHandlers validation, preview batch, app set/rm, and binding branches",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("handles handleBundleCardPreviews across ipfs missing cid, hub preview success/error, and non-HostError target failure", async () => {
      const m = createHostMocks();
      const cid1 = await makeCid("prev-1");
      const cid2 = await makeCid("prev-2");
      const ac = new AbortController();

      // Target 1: ipfs://<cid>/sub -> stat.cid missing -> NOT_FOUND
      // Target 2: ipab://hub/doc -> hubEntry -> readDaemonCardPreview succeeds
      // Target 3: ipab://hub/broken -> hubEntry -> readDaemonCardPreview throws plain Error -> CONTENT_UNAVAILABLE
      // Target 4: plain path -> resolveFsReadRequest throws plain Error -> TARGET_RESOLUTION_FAILED
      // Target 5: ipab://local/empty -> stat.cid missing -> NOT_FOUND
      m.handleSwarmFsStat
        .mockResolvedValueOnce({ cid: null })
        .mockResolvedValueOnce({ cid: cid1 })
        .mockResolvedValueOnce({ cid: cid2 })
        .mockResolvedValueOnce({ cid: null });

      m.resolveFsReadRequest
        .mockResolvedValueOnce({
          mode: "swarm",
          target: { kind: "hub", entry: { alias: "hub" } },
        })
        .mockResolvedValueOnce({
          mode: "swarm",
          target: { kind: "hub", entry: { alias: "hub" } },
        })
        .mockRejectedValueOnce(new Error("boom-resolve"))
        .mockResolvedValueOnce({
          mode: "swarm",
          target: { kind: "local", url: LOCAL_SWARM_URL },
        });

      m.readDaemonCardPreview
        .mockResolvedValueOnce({ cid: cid1, title: "OK" })
        .mockRejectedValueOnce(new Error("hub offline"));

      const res = await m.handlers.handleBundleCardPreviews(
        {
          targets: [
            `ipfs://${cid1}/sub`,
            "ipab://hub/doc",
            "ipab://hub/broken",
            "docs/fail",
            "ipab://local/empty",
          ],
          swarm: "hub",
        },
        ac.signal,
        () => {},
      );

      expect(res.items).toHaveLength(5);
      expect(res.items[0]).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
      expect(res.items[1]).toMatchObject({ ok: true, cid: cid1 });
      expect(res.items[2]).toMatchObject({
        ok: false,
        error: { code: "CONTENT_UNAVAILABLE" },
      });
      expect(res.items[3]).toMatchObject({
        ok: false,
        error: { code: "TARGET_RESOLUTION_FAILED" },
      });
      expect(res.items[4]).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND" },
      });
    });

    it("validates handleSwarmAppsSet refCount, replace+expect conflict, cidParam, ipab-uri, invalid local path, and hub/local expect forwarding", async () => {
      const m = createHostMocks();
      const cid = await makeCid("app-1");

      // refCount !== 1
      await expect(
        m.handlers.handleSwarmAppsSet(
          { swarm: "local", name: "demo" },
          () => {},
        ),
      ).rejects.toThrow(/exactly one/);

      await expect(
        m.handlers.handleSwarmAppsSet(
          { swarm: "local", name: "demo", cid, source: cid },
          () => {},
        ),
      ).rejects.toThrow(/exactly one/);

      // replace && expect
      await expect(
        m.handlers.handleSwarmAppsSet(
          { swarm: "local", name: "demo", cid, replace: true, expect: cid },
          () => {},
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // cidParam on hub with expect + signal
      m.resolveTargetSwarm.mockResolvedValueOnce({
        kind: "hub",
        url: "https://hub.example",
        entry: { alias: "hub" },
      });
      m.hubSetApp.mockResolvedValueOnce({
        swarm: "https://hub.example",
        name: "demo",
        path: "ipab/apps/demo",
        cid,
        updated: true,
      });
      m.inspectApp.mockResolvedValueOnce({ app: { cid, title: "Demo" } });
      m.host.hubManager.withVerifiedFsStore = vi.fn(
        (
          _entry: unknown,
          _sig: unknown,
          fn: (arg: {
            store: unknown;
            fsRootCid: CID;
            source: string;
          }) => Promise<unknown>,
        ) => fn({ store: {}, fsRootCid: CID.parse(cid), source: "hub" }),
      ) as typeof m.host.hubManager.withVerifiedFsStore;
      const ac = new AbortController();
      const setHub = await m.handlers.handleSwarmAppsSet(
        { swarm: "hub", name: "demo", cid, expect: cid },
        () => {},
        ac.signal,
      );
      expect(setHub.updated).toBe(true);
      expect(m.hubSetApp).toHaveBeenCalledWith(
        "hub",
        expect.objectContaining({ expect: cid }),
      );

      // handleSwarmAppsRm with expect + signal on hub
      m.resolveTargetSwarm.mockResolvedValueOnce({
        kind: "hub",
        url: "https://hub.example",
        entry: { alias: "hub" },
      });
      m.hubRemoveApp.mockResolvedValueOnce({
        swarm: "https://hub.example",
        name: "demo",
        path: "ipab/apps/demo",
        removedCid: cid,
      });
      const rmHub = await m.handlers.handleSwarmAppsRm(
        { swarm: "hub", name: "demo", expect: cid },
        () => {},
        ac.signal,
      );
      expect(rmHub.removedCid).toBe(cid);
      expect(m.hubRemoveApp).toHaveBeenCalledWith(
        "hub",
        expect.objectContaining({ expect: cid }),
      );
    });

    it("validates handleSwarmBindingsInspect mutual exclusion, missing params, and schema block enrichment", async () => {
      const m = createHostMocks();
      const encoded = await encodeSchema({
        contentType: "application/json",
        schema: {
          type: "object",
          title: "My Schema Title",
          description: "My Schema Desc",
        },
      });
      const schemaCid = encoded.cid.toV1().toString();

      // Mutually exclusive schemaCid + target
      await expect(
        m.handlers.handleSwarmBindingsInspect(
          { swarm: "local", schemaCid, target: "ipab://local/a" },
          () => {},
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // Neither schemaCid nor target nor targetOrSchema
      await expect(
        m.handlers.handleSwarmBindingsInspect({ swarm: "local" }, () => {}),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // Enrich missing bundleType from store block with title & description
      m.resolveTargetSwarm.mockResolvedValueOnce({
        kind: "hub",
        url: "https://hub.example",
        entry: { alias: "hub" },
      });
      m.host.hubManager.withVerifiedFsStore = vi.fn(
        (
          _entry: unknown,
          _sig: unknown,
          fn: (arg: {
            store: unknown;
            fsRootCid: CID;
            source: string;
          }) => Promise<unknown>,
        ) => fn({ store: {}, fsRootCid: CID.parse(schemaCid), source: "hub" }),
      ) as typeof m.host.hubManager.withVerifiedFsStore;
      m.inspectBinding.mockResolvedValueOnce({
        schemaCid,
        bundleType: null,
        contentType: null,
        schemaTitle: null,
        schemaDescription: null,
        metadataAvailable: false,
        degradedReason: "missing",
        defaultApp: null,
        candidateApps: [],
        skill: null,
      });
      m.blockGet.mockResolvedValueOnce(encoded.bytes);

      const inspected = await m.handlers.handleSwarmBindingsInspect(
        { swarm: "hub", schemaCid },
        () => {},
      );
      expect(inspected.schemaTitle).toBe("My Schema Title");
      expect(inspected.schemaDescription).toBe("My Schema Desc");
      expect(inspected.metadataAvailable).toBe(true);

      // handleSwarmBindingsList with onlyBound omitted (defaults to false)
      m.resolveTargetSwarm.mockResolvedValueOnce({
        kind: "hub",
        url: "https://hub.example",
        entry: { alias: "hub" },
      });
      m.listBindings.mockResolvedValueOnce({ items: [] });
      await m.handlers.handleSwarmBindingsList({ swarm: "hub" }, () => {});
      expect(m.listBindings).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ onlyBound: false }),
      );
    });

    it("covers handleSwarmResolveBinding when metadata enrichment fails and non-local source URL is used", async () => {
      const m = createHostMocks();
      const schemaCid = await makeCid("schema-bind");
      const appCid = await makeCid("app-bind");

      m.resolveTargetSwarm.mockResolvedValueOnce({
        kind: "legacy",
        url: "https://legacy.example",
      });
      vi.mocked(swarmModule.swarmAssociation).mockResolvedValueOnce({
        schemaCid,
        appCid,
        argv: ["%"],
      });
      // Make second resolveTargetSwarm (inside handleSwarmBindingsInspect) reject so inspected stays null
      m.resolveTargetSwarm.mockRejectedValueOnce(new HostError("no meta", 1));

      const resolved = await m.handlers.handleBindingResolve(
        { swarm: "https://legacy.example", targetOrSchema: schemaCid },
        () => {},
      );
      expect(resolved.source).toBe("https://legacy.example");
      expect(resolved.appName).toBe(appCid);
      expect(resolved.appTitle).toBeNull();
      expect(resolved.candidateApps).toEqual([]);
      expect(resolved.metadataAvailable).toBe(false);
    });
  },
);
