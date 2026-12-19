import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { HostError } from "../src/errors.js";
import {
  DaemonSwarmFsHandlers,
  type DaemonSwarmFsHost,
} from "../src/daemon-service/swarm-fs-handlers.js";
import * as helpersModule from "../src/daemon-service/helpers.js";
import * as swarmModule from "../src/swarm.js";
import * as swarmFsModule from "../src/swarm-fs.js";
import * as swarmFsCoreModule from "../src/swarm-fs-core.js";

vi.mock("../src/daemon-service/helpers.js", async (original) => {
  const actual = await original<typeof helpersModule>();
  return {
    ...actual,
    inspectBundleEntry: vi.fn(),
  };
});

vi.mock("../src/swarm.js", async (original) => {
  const actual = await original<typeof swarmModule>();
  return {
    ...actual,
    swarmRegistrations: vi.fn(),
    swarmTemplates: vi.fn(),
    setSwarmAssociation: vi.fn(),
    resolveReference: vi.fn(),
    bindPublicationSource: vi.fn(),
  };
});

vi.mock("../src/swarm-fs.js", async (original) => {
  const actual = await original<typeof swarmFsModule>();
  return {
    ...actual,
    statSwarmFsPath: vi.fn(),
    statDirectCidPath: vi.fn(),
  };
});

vi.mock("../src/swarm-fs-core.js", async (original) => {
  const actual = await original<typeof swarmFsCoreModule>();
  return {
    ...actual,
    inspectBlockMetadata: vi.fn(),
  };
});

async function makeCid(label: string): Promise<string> {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  return CID.createV1(0x55, digest).toString();
}

function createHostMocks() {
  const hubResolve = vi.fn();
  const hubResolvePath = vi.fn();
  const hubFsCat = vi.fn();
  const hubFsStat = vi.fn();
  const hubFsSet = vi.fn();
  const hubBridgeCid = vi.fn(() => Promise.resolve());
  const hubListBindings = vi.fn();
  const hubSetBinding = vi.fn();
  const hubWithVerifiedCatalog = vi.fn();
  const hubWithVerifiedWrite = vi.fn();
  const blockGet = vi.fn(() => Promise.resolve(new Uint8Array([1, 2, 3])));
  const invalidateSwarmDirectory = vi.fn();
  const lookupBareAppInSwarm = vi.fn();

  const host = {
    state: {
      resolveSwarm: (ref: string) => (ref === "local" ? LOCAL_SWARM_URL : ref),
      allSwarms: () => [],
      resolve: (ref: string) => ref,
    },
    mutex: {
      run: <T>(_k: string, fn: () => Promise<T>) => fn(),
    },
    hubManager: {
      resolve: hubResolve,
      resolvePath: hubResolvePath,
      fsCat: hubFsCat,
      fsStat: hubFsStat,
      fsSet: hubFsSet,
      bridgeCidToStore: hubBridgeCid,
      listBindings: hubListBindings,
      setBinding: hubSetBinding,
      withVerifiedCatalogSession: hubWithVerifiedCatalog,
      withVerifiedHubWriteSession: hubWithVerifiedWrite,
    },
    getStore: vi.fn(() => Promise.resolve({ block: { get: blockGet } })),
    createSwarmContext: vi.fn(() =>
      Promise.resolve({ store: { block: { get: blockGet } } }),
    ),
    finishSwarmContext: vi.fn(() => Promise.resolve()),
    withSwarmContext: vi.fn((fn: (ctx: unknown) => Promise<unknown>) =>
      fn({ store: { block: { get: blockGet } } }),
    ),
    invalidateSwarmDirectory,
    lookupBareAppInSwarm,
    formatSwarmDisplayLabel: () => "local",
    bareAppNotFoundError: (name: string) =>
      new HostError(`App ${name} not found`, 1, "NOT_FOUND", "validation"),
  } as unknown as DaemonSwarmFsHost;

  const handlers = new DaemonSwarmFsHandlers(host);
  return {
    handlers,
    hubResolve,
    hubResolvePath,
    hubFsCat,
    hubFsStat,
    hubFsSet,
    hubBridgeCid,
    hubListBindings,
    hubSetBinding,
    hubWithVerifiedCatalog,
    hubWithVerifiedWrite,
    blockGet,
    invalidateSwarmDirectory,
  };
}

describe(
  "DaemonSwarmFsHandlers cat manifest.entry reads, ls, binding resolution, and set error branches",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("resolves legacy swarm target and ipfs://<cid> / ipfs://<cid>/<subpath> read requests", async () => {
      const m = createHostMocks();
      const cid = await makeCid("ipfs-root");
      m.hubResolve.mockResolvedValue(undefined);

      const legacy = await m.handlers.resolveTargetSwarm(
        "https://legacy.example",
      );
      expect(legacy).toEqual({ kind: "legacy", url: "https://legacy.example" });

      const reqRoot = await m.handlers.resolveFsReadRequest(
        { target: `ipfs://${cid}` },
        { allowTrailingSlash: true, allowEmpty: true },
      );
      expect(reqRoot).toMatchObject({
        mode: "cid",
        displayTarget: `ipfs://${cid}`,
      });

      const reqSub = await m.handlers.resolveFsReadRequest(
        { target: `ipfs://${cid}/docs/a.md` },
        { allowTrailingSlash: true, allowEmpty: true },
      );
      expect(reqSub).toMatchObject({
        mode: "cid",
        displayTarget: `ipfs://${cid}/docs/a.md`,
      });
    });

    it("reads Hub bundle manifest.entry on IS_DIRECTORY and handles local directory/cbor/missing-cid cat errors", async () => {
      const m = createHostMocks();
      const bundleCid = await makeCid("hub-bundle");
      const entryCid = await makeCid("hub-entry");
      const ac = new AbortController();

      // 1. Hub IS_DIRECTORY -> reads bundle manifest.entry as local file stream
      m.hubResolve.mockResolvedValueOnce({
        alias: "hub",
        url: "https://hub.example",
      });
      m.hubFsCat.mockRejectedValueOnce(
        new HostError("dir", 1, "IS_DIRECTORY", "hub"),
      );
      m.hubFsStat.mockResolvedValueOnce({
        kind: "directory",
        isBundle: true,
        cid: bundleCid,
        path: "docs/b",
      });
      vi.mocked(helpersModule.inspectBundleEntry).mockResolvedValueOnce({
        kind: "bundle",
        title: "Doc",
        entryFile: "index.md",
        contentCid: bundleCid,
        entryCid,
      });
      vi.mocked(swarmFsCoreModule.inspectBlockMetadata).mockReturnValueOnce({
        kind: "raw",
        size: 12,
      } as never);

      const hubCat = await m.handlers.resolveFsCat(
        { swarm: "hub", path: "docs/b", refresh: true },
        () => {},
        ac.signal,
      );
      expect(hubCat).toMatchObject({
        mode: "local",
        cid: entryCid,
        entryFile: "index.md",
        title: "Doc",
      });

      // 2. Local bundle whose entry is itself a directory -> IS_DIRECTORY
      m.hubResolve.mockResolvedValue(undefined);
      vi.mocked(swarmFsModule.statSwarmFsPath).mockResolvedValueOnce({
        kind: "directory",
        isBundle: true,
        cid: bundleCid,
        path: "docs/b",
        swarm: LOCAL_SWARM_URL,
        size: 0,
        rootCid: bundleCid,
      } as never);
      vi.mocked(helpersModule.inspectBundleEntry).mockResolvedValueOnce({
        kind: "bundle",
        title: "Doc",
        entryFile: "sub",
        contentCid: bundleCid,
        entryCid,
      });
      vi.mocked(swarmFsCoreModule.inspectBlockMetadata).mockReturnValueOnce({
        kind: "directory",
        size: 0,
      } as never);
      await expect(
        m.handlers.resolveFsCat(
          { swarm: "local", path: "docs/b" },
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "IS_DIRECTORY" });

      // 3. Local bundle whose entry is cbor without raw -> NOT_A_FILE
      vi.mocked(swarmFsModule.statSwarmFsPath).mockResolvedValueOnce({
        kind: "directory",
        isBundle: true,
        cid: bundleCid,
        path: "docs/b",
        swarm: LOCAL_SWARM_URL,
        size: 0,
        rootCid: bundleCid,
      } as never);
      vi.mocked(helpersModule.inspectBundleEntry).mockResolvedValueOnce({
        kind: "bundle",
        title: "Doc",
        entryFile: "entry.cbor",
        contentCid: bundleCid,
        entryCid,
      });
      vi.mocked(swarmFsCoreModule.inspectBlockMetadata).mockReturnValueOnce({
        kind: "cbor",
        size: 4,
      } as never);
      await expect(
        m.handlers.resolveFsCat({ swarm: "local", path: "docs/b" }, () => {}),
      ).rejects.toMatchObject({ code: "NOT_A_FILE" });

      // 4. Local file with missing stat.cid -> NOT_FOUND
      vi.mocked(swarmFsModule.statSwarmFsPath).mockResolvedValueOnce({
        kind: "file",
        cid: null,
        path: "docs/x",
        swarm: LOCAL_SWARM_URL,
        size: 0,
        rootCid: bundleCid,
      } as never);
      await expect(
        m.handlers.resolveFsCat({ swarm: "local", path: "docs/x" }, () => {}),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("covers handleSwarmFsLs hub register/unsupported and local register alias fallback", async () => {
      const m = createHostMocks();

      // Hub register listing with refresh
      m.hubResolve.mockResolvedValueOnce({
        alias: "hub",
        url: "https://hub.example",
      });
      m.hubListBindings.mockResolvedValueOnce({ items: [] });
      await m.handlers.handleSwarmFsLs(
        { kind: "register", swarm: "hub", refresh: true },
        () => {},
      );
      expect(m.hubListBindings).toHaveBeenCalledWith("hub", { refresh: true });

      // Hub templates listing dispatches through verified catalog session (BUG-003)
      m.hubResolve.mockResolvedValueOnce({
        alias: "hub",
        url: "https://hub.example",
      });
      m.hubWithVerifiedCatalog.mockResolvedValueOnce([]);
      const hubTemplates = await m.handlers.handleSwarmFsLs(
        { kind: "templates", swarm: "hub", refresh: true },
        () => {},
      );
      expect(hubTemplates).toEqual({ items: [], alias: "hub" });
      expect(m.hubWithVerifiedCatalog).toHaveBeenCalledWith(
        "hub",
        { refresh: true },
        expect.any(Function),
      );
      expect(swarmModule.swarmTemplates).not.toHaveBeenCalled();

      // Hub genuinely invalid kind still throws UNSUPPORTED_OPERATION
      m.hubResolve.mockResolvedValueOnce({
        alias: "hub",
        url: "https://hub.example",
      });
      await expect(
        m.handlers.handleSwarmFsLs({ kind: "bogus", swarm: "hub" }, () => {}),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });

      // Local register listing with no matching alias -> alias: null
      m.hubResolve.mockResolvedValueOnce(undefined);
      vi.mocked(swarmModule.swarmRegistrations).mockResolvedValueOnce([]);
      const localReg = await m.handlers.handleSwarmFsLs(
        { kind: "register", swarm: "local" },
        () => {},
      );
      expect(localReg).toEqual({ items: [], alias: null });
    });

    it("covers resolveBindingAppCid and handleSwarmFsSet validation and multi-swarm failure branches", async () => {
      const m = createHostMocks();
      const cid = await makeCid("app-cid");
      const schemaCid = await makeCid("schema-cid");
      const ac = new AbortController();

      // resolveBindingAppCid: builtin, invalid, explicit-local-path without owner
      await expect(
        m.handlers.resolveBindingAppCid(
          "builtin://console",
          "local",
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "INVALID_BUILTIN_URI" });

      await expect(
        m.handlers.resolveBindingAppCid("   ", "local", () => {}, ac.signal),
      ).rejects.toThrow();

      await expect(
        m.handlers.resolveBindingAppCid(
          "./local-app",
          "local",
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

      // handleSwarmFsSet hub kind=fs with both expect and replace -> syntax error
      m.hubResolve.mockResolvedValueOnce({
        alias: "hub",
        url: "https://hub.example",
      });
      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: "hub",
            path: "a",
            cid,
            expect: cid,
            replace: true,
          },
          () => {},
          ac.signal,
        ),
      ).rejects.toThrow(/mutually exclusive/);

      // handleSwarmFsSet hub kind=fs with replace=true
      m.hubResolve.mockResolvedValueOnce({
        alias: "hub",
        url: "https://hub.example",
      });
      m.hubFsSet.mockResolvedValueOnce({ cid });
      await m.handlers.handleSwarmFsSet(
        { kind: "fs", swarm: "hub", path: "a", cid, replace: true },
        () => {},
        ac.signal,
      );
      expect(m.hubFsSet).toHaveBeenCalledWith(
        "hub",
        expect.objectContaining({ replace: true }),
      );

      // handleSwarmFsSet hub kind=register with builtin & invalid app
      m.hubResolve.mockResolvedValueOnce({
        alias: "hub",
        url: "https://hub.example",
      });
      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "register",
            swarm: "hub",
            schema: schemaCid,
            app: "builtin://console",
          },
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "INVALID_BUILTIN_URI" });

      m.hubResolve.mockResolvedValueOnce({
        alias: "hub",
        url: "https://hub.example",
      });
      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "register",
            swarm: "hub",
            schema: schemaCid,
            app: "   ",
          },
          () => {},
          ac.signal,
        ),
      ).rejects.toThrow();

      // handleSwarmFsSet hub kind=register batch where 2nd swarm fails with plain Error -> REGISTRY_FAILED
      m.hubResolve
        .mockResolvedValueOnce({ alias: "hub1", url: "https://h1.example" })
        .mockResolvedValueOnce({ alias: "hub1", url: "https://h1.example" })
        .mockResolvedValueOnce({ alias: "hub2", url: "https://h2.example" });
      m.hubSetBinding
        .mockResolvedValueOnce({ schemaCid, appCid: cid, argv: ["%"] })
        .mockRejectedValueOnce(new Error("h2 down"));

      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "register",
            swarm: "hub1",
            swarms: ["hub1", "hub2"],
            schema: schemaCid,
            app: cid,
          },
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "REGISTRY_FAILED" });
    });

    it("resolves named ipab:// sources once for local fs set while keeping non-name inputs untouched (BUG-001)", async () => {
      const m = createHostMocks();
      const cidA = await makeCid("bug001-A");
      const cidB = await makeCid("bug001-B");
      const ac = new AbortController();

      // 1. Local named source -> local destination: single raw local-first lookup, passes CID A + expect/signal
      m.hubResolve.mockResolvedValue(undefined);
      vi.mocked(swarmModule.resolveReference).mockResolvedValueOnce({
        cid: cidA,
        targetCid: cidA,
      });
      vi.mocked(swarmModule.bindPublicationSource).mockResolvedValueOnce({
        cid: cidA,
        changed: true,
      } as never);

      const res = await m.handlers.handleSwarmFsSet(
        {
          kind: "fs",
          swarm: "local",
          path: "notes/copy",
          source: "ipab://local/notes/a",
          expect: cidB,
        },
        () => {},
        ac.signal,
      );
      expect(res).toMatchObject({ cid: cidA, changed: true });
      expect(swarmModule.resolveReference).toHaveBeenCalledTimes(1);
      expect(swarmModule.resolveReference).toHaveBeenCalledWith(
        expect.anything(),
        "ipab://local/notes/a",
        LOCAL_SWARM_URL,
        expect.any(Function),
        true,
        "local-first",
      );
      expect(swarmModule.bindPublicationSource).toHaveBeenCalledTimes(1);
      expect(swarmModule.bindPublicationSource).toHaveBeenCalledWith(
        expect.anything(),
        cidA,
        expect.objectContaining({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          name: "notes/copy",
          expect: cidB,
          signal: ac.signal,
        }),
      );

      // 2. Hub named source -> local destination: resolves on source alias, bridges, binds CID A
      vi.clearAllMocks();
      m.hubResolve.mockImplementation((ref: string) =>
        Promise.resolve(
          ref === "work"
            ? { alias: "work", url: "https://work.example" }
            : undefined,
        ),
      );
      m.hubResolvePath.mockResolvedValueOnce({ cid: cidA });
      vi.mocked(swarmModule.bindPublicationSource).mockResolvedValueOnce({
        cid: cidA,
        changed: true,
      } as never);

      await m.handlers.handleSwarmFsSet(
        {
          kind: "fs",
          swarm: "local",
          path: "notes/from-hub",
          source: "ipab://work/notes/a",
          replace: true,
        },
        () => {},
        ac.signal,
      );
      expect(m.hubResolvePath).toHaveBeenCalledTimes(1);
      expect(m.hubResolvePath).toHaveBeenCalledWith("work", "notes/a", {
        signal: ac.signal,
      });
      expect(m.hubBridgeCid).toHaveBeenCalledTimes(1);
      expect(swarmModule.bindPublicationSource).toHaveBeenCalledWith(
        expect.anything(),
        cidA,
        expect.objectContaining({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          name: "notes/from-hub",
          replace: true,
          signal: ac.signal,
        }),
      );

      // 3. Failure guards: malformed source, missing source, aborted bridge, validator misuse -> never bind
      vi.clearAllMocks();
      m.hubResolve.mockResolvedValue(undefined);
      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: "local",
            path: "notes/bad",
            source: "name:legacy",
          },
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ exitCode: 2 });

      vi.mocked(swarmModule.resolveReference).mockRejectedValueOnce(
        new HostError('Formal Name "missing" was not found.', 1, "NOT_FOUND"),
      );
      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: "local",
            path: "notes/missing",
            source: "ipab://local/missing",
          },
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: "local",
            path: "notes/val",
            source: "ipab://local/notes/a",
            validator: "bundle",
          },
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ exitCode: 2 });

      const aborted = new AbortController();
      m.hubResolve.mockImplementation((ref: string) =>
        Promise.resolve(
          ref === "work"
            ? { alias: "work", url: "https://work.example" }
            : undefined,
        ),
      );
      m.hubResolvePath.mockResolvedValueOnce({ cid: cidA });
      m.hubBridgeCid.mockImplementationOnce(() => {
        aborted.abort(new Error("cancelled"));
        return Promise.resolve();
      });
      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: "local",
            path: "notes/aborted",
            source: "ipab://work/notes/a",
          },
          () => {},
          aborted.signal,
        ),
      ).rejects.toThrow(/cancelled/);
      expect(swarmModule.bindPublicationSource).not.toHaveBeenCalled();

      // 4. Non-name sources (CID, CAR, directory, regular file, Windows drive path) bypass resolver untouched
      vi.clearAllMocks();
      m.hubResolve.mockResolvedValue(undefined);
      const passthroughInputs = [
        cidA,
        "./demo.car",
        "./folder",
        "./file.txt",
        "C:\\Users\\demo\\note.md",
      ];
      for (const raw of passthroughInputs) {
        vi.mocked(swarmModule.bindPublicationSource).mockResolvedValueOnce({
          cid: cidA,
          changed: true,
        } as never);
        await m.handlers.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: "local",
            path: "notes/raw",
            source: raw,
          },
          () => {},
          ac.signal,
        );
        expect(swarmModule.bindPublicationSource).toHaveBeenLastCalledWith(
          expect.anything(),
          raw,
          expect.objectContaining({ name: "notes/raw" }),
        );
      }
      expect(swarmModule.resolveReference).not.toHaveBeenCalled();

      // 5. BUG-012: raw management register payload with appLocalFallbackPath cannot override scope or publish
      vi.clearAllMocks();
      m.hubResolve.mockResolvedValueOnce({
        alias: "work",
        url: "https://work.example",
      });
      m.hubResolve.mockResolvedValueOnce({
        alias: "work",
        url: "https://work.example",
      });
      await expect(
        m.handlers.handleSwarmFsSet(
          {
            kind: "register",
            swarm: "work",
            schema: cidA,
            app: "probe",
            appLocalFallbackPath: "/some/decoy/dir",
          },
          () => {},
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(m.hubSetBinding).not.toHaveBeenCalled();
    });
  },
);
