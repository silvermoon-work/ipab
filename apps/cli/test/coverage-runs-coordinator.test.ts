import { importer } from "ipfs-unixfs-importer";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPAB_MCP_CHANNEL_NAME } from "@ipab/app-protocol/protocol";
import { sessionResourcePath } from "../src/app-session.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { IPAB_STATIC_CHANNEL_NAME } from "../src/daemon-static-content-constants.js";
import {
  EmbedSessionError,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
} from "../src/daemon-embed-session.js";
import { HostError } from "../src/errors.js";
import {
  DaemonRunsCoordinator,
  type DaemonRunsHost,
} from "../src/daemon-service/runs-coordinator.js";
import {
  resolveOpenDraftTarget,
  type ActiveRunSession,
} from "../src/daemon-service/helpers.js";
import * as authoringModule from "../src/authoring.js";
import * as historyModule from "../src/history.js";
import * as bundleModule from "../src/space.js";
import * as swarmModule from "../src/swarm.js";
import * as swarmFsModule from "../src/swarm-fs.js";
import {
  SessionRegistry,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";

vi.mock("../src/authoring.js", async (original) => {
  const actual = await original<typeof authoringModule>();
  return {
    ...actual,
    resolveLocalBundleInput: vi.fn(actual.resolveLocalBundleInput),
  };
});

vi.mock("../src/history.js", async (original) => {
  const actual = await original<typeof historyModule>();
  return {
    ...actual,
    recoverInactive: vi.fn(actual.recoverInactive),
  };
});

vi.mock("../src/space.js", async (original) => {
  const actual = await original<typeof bundleModule>();
  return {
    ...actual,
    validatedBundle: vi.fn(),
  };
});

vi.mock("../src/swarm.js", async (original) => {
  const actual = await original<typeof swarmModule>();
  return {
    ...actual,
    swarmAssociation: vi.fn(),
    resolveReference: vi.fn(actual.resolveReference),
  };
});

vi.mock("../src/swarm-fs.js", async (original) => {
  const actual = await original<typeof swarmFsModule>();
  return {
    ...actual,
    statSwarmFsPath: vi.fn(actual.statSwarmFsPath),
  };
});

async function makeCid(label: string): Promise<string> {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  return CID.createV1(0x55, digest).toString();
}

function createHostMocks() {
  const activeRuns = new Map<string, ActiveRunSession>();
  const runDraftTargets = new Map<string, unknown>();
  const resolveTargetSwarm = vi.fn();
  const resolveAppReference = vi.fn();
  const hubResolveBinding = vi.fn();
  const hubResolvePath = vi.fn();
  const hubFsStat = vi.fn();
  const hubBridgeCid = vi.fn(() => Promise.resolve());
  const configuredConsoleCid = vi.fn<() => string | null>(() => null);
  const loadApp = vi.fn();
  const reserveCliEmbedParent = vi.fn(() => Promise.resolve());
  const createEmbedChannel = vi.fn(() => ({
    onOpen: vi.fn(() => Promise.resolve()),
  }));
  const createStaticContentChannel = vi.fn(() => ({
    onOpen: vi.fn(() => Promise.resolve()),
  }));

  const host = {
    generation: "gen-1",
    activeRuns,
    runDraftTargets,
    state: {
      identity: "test-identity",
      directory: "D:\\fake-state",
      allSwarms: () => [{ cid: LOCAL_SWARM_URL, alias: "local", local: true }],
      resolveSwarm: (ref: string) => (ref === "local" ? LOCAL_SWARM_URL : ref),
      resolve: (ref: string) => ref,
    },
    getStore: vi.fn(() => Promise.resolve({})),
    configValue: vi.fn(() => false),
    hubManager: {
      resolveBinding: hubResolveBinding,
      resolvePath: hubResolvePath,
      fsStat: hubFsStat,
      bridgeCidToStore: hubBridgeCid,
    },
    validatedAppCache: {
      load: loadApp,
    },
    sessionRegistry: {
      reserveCliEmbedParent,
      createEmbedChannel,
      createStaticContentChannel,
    },
    configuredConsoleCid,
    resolveTargetSwarm,
    resolveAppReference,
    createSwarmContext: vi.fn(() => Promise.resolve({ store: {} })),
    finishSwarmContext: vi.fn(() => Promise.resolve()),
  } as unknown as DaemonRunsHost;

  const coordinator = new DaemonRunsCoordinator(host);
  return {
    coordinator,
    activeRuns,
    runDraftTargets,
    resolveTargetSwarm,
    resolveAppReference,
    hubResolveBinding,
    hubResolvePath,
    hubFsStat,
    hubBridgeCid,
    configuredConsoleCid,
    loadApp,
    reserveCliEmbedParent,
    createEmbedChannel,
    createStaticContentChannel,
  };
}

function makeActiveRun(
  overrides: Partial<{
    finished: boolean;
    managed: boolean;
    enableChannels: boolean;
    hasEmbedCap: boolean;
    selectedSwarm: string;
    openTarget: ActiveRunSession["openTarget"];
    inputCid: string | null;
    resolveBundleReference: (
      ref: string,
      sig: AbortSignal,
      swarm?: string,
    ) => Promise<{ cid: string; swarm?: string }>;
    handleFn: (
      op: string,
      args: unknown[],
      sig: AbortSignal,
    ) => Promise<unknown>;
  }> = {},
): ActiveRunSession {
  const controller = new AbortController();
  const grantedCapabilities = new Set<string>();
  if (overrides.hasEmbedCap !== false) {
    grantedCapabilities.add(IPAB_EMBED_CAPABILITY);
  }
  return {
    id: "run-1",
    record: {
      id: "run-1",
      origin: "open",
      appCid: "bafkreiapp",
    },
    owner: {},
    output: {
      fail: vi.fn(),
      discardBundleResult: vi.fn(),
    },
    handler: {
      store: {},
      grantedCapabilities,
      enableChannels: overrides.enableChannels ?? true,
      resolveBundleReference:
        overrides.resolveBundleReference ??
        vi.fn((ref: string) => Promise.resolve({ cid: ref })),
      handle: overrides.handleFn ?? vi.fn(() => Promise.resolve("ok")),
      cancelRead: vi.fn(() => Promise.resolve()),
    },
    controller,
    finished: overrides.finished ?? false,
    phase: "prepared",
    managed: overrides.managed ?? false,
    inputCid: overrides.inputCid ?? null,
    openTarget: overrides.openTarget ?? null,
    selectedSwarm: overrides.selectedSwarm,
  } as unknown as ActiveRunSession;
}

function embedSpec(target: string, readOnly: boolean) {
  return {
    kind: "target" as const,
    target,
    swarm: null,
    appCid: null,
    readOnly,
    newSession: false,
    viewUri: null,
  };
}

describe(
  "DaemonRunsCoordinator embed scope, IPC abort cleanup, and channel open branches",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("enforces resolveCliEmbedTarget denial, console block, schema mismatch, hub binding, and writable openTarget", async () => {
      const m = createHostMocks();
      const bundleCid = await makeCid("embed-bundle");
      const schemaCid = await makeCid("embed-schema");
      const appCid = await makeCid("embed-app");
      const consoleCid = await makeCid("embed-console");
      const ac = new AbortController();

      // 1. Missing run -> EMBED_FORBIDDEN
      await expect(
        m.coordinator.resolveScopedTarget(
          "missing",
          embedSpec(bundleCid, true),
          ac.signal,
        ),
      ).rejects.toBeInstanceOf(EmbedSessionError);

      // 2. ipab:// URI without swarm and without spec.swarm -> denied
      const run = makeActiveRun({
        selectedSwarm: "hub",
        inputCid: bundleCid,
        openTarget: {
          uri: "ipab://hub/doc",
          path: "doc",
          swarmUrl: "https://hub.example",
          writable: true,
          initialCid: bundleCid,
          baseCid: bundleCid,
        },
        resolveBundleReference: vi.fn(() =>
          Promise.resolve({ cid: bundleCid, swarm: "https://hub.example" }),
        ),
      });
      m.activeRuns.set("run-1", run);
      m.resolveTargetSwarm.mockResolvedValue({
        kind: "hub",
        url: "https://hub.example",
        entry: { alias: "hub" },
      });

      await expect(
        m.coordinator.resolveScopedTarget(
          "run-1",
          embedSpec("ipab:///doc", true),
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });

      // 3. Cross-swarm mismatch -> denied
      m.resolveTargetSwarm
        .mockResolvedValueOnce({
          kind: "hub",
          url: "https://hub.example",
          entry: { alias: "hub" },
        })
        .mockResolvedValueOnce({
          kind: "local",
          url: LOCAL_SWARM_URL,
        });
      await expect(
        m.coordinator.resolveScopedTarget(
          "run-1",
          embedSpec("ipab://local/doc", true),
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });

      // 4. Hub binding with invalid argv -> denied
      m.resolveTargetSwarm.mockResolvedValue({
        kind: "hub",
        url: "https://hub.example",
        entry: { alias: "hub" },
      });
      vi.mocked(bundleModule.validatedBundle).mockResolvedValue({
        schemaKey: schemaCid,
      } as never);
      m.hubResolveBinding.mockResolvedValueOnce({
        appCid,
        argv: ["--bad"],
      });
      await expect(
        m.coordinator.resolveScopedTarget(
          "run-1",
          embedSpec("ipab://hub/doc", false),
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });

      // 5. Configured console CID blocked from being embedded -> denied
      m.configuredConsoleCid.mockReturnValueOnce(consoleCid);
      m.hubResolveBinding.mockResolvedValueOnce({
        appCid: consoleCid,
        argv: ["%"],
      });
      await expect(
        m.coordinator.resolveScopedTarget(
          "run-1",
          embedSpec("ipab://hub/doc", false),
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });

      // 6. App does not declare support for inputSchema -> denied
      m.hubResolveBinding.mockResolvedValueOnce({
        appCid,
        argv: ["%"],
      });
      m.loadApp.mockResolvedValueOnce({
        supportedSchemas: new Set(["other-schema"]),
      });
      await expect(
        m.coordinator.resolveScopedTarget(
          "run-1",
          embedSpec("ipab://hub/doc", false),
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });

      // 7. Full happy path with writable direct openTarget on hub
      m.hubResolveBinding.mockResolvedValueOnce({
        appCid,
        argv: ["%"],
      });
      m.loadApp.mockResolvedValueOnce({
        supportedSchemas: new Set([schemaCid]),
      });
      const resolved = await m.coordinator.resolveScopedTarget(
        "run-1",
        embedSpec("ipab://hub/doc", false),
        ac.signal,
      );
      expect(resolved.kind).toBe("uri");
      expect(resolved.openTarget).toEqual({
        uri: "ipab://hub/doc",
        path: "doc",
        swarmUrl: "https://hub.example",
        writable: true,
        initialCid: bundleCid,
      });
      expect(m.hubBridgeCid).toHaveBeenCalled();

      // 7b. Same input CID but different parent baseCid -> openTarget is null (no write inheritance)
      const staleBaseCid = await makeCid("stale-base");
      const staleRun = makeActiveRun({
        selectedSwarm: "hub",
        inputCid: bundleCid,
        openTarget: {
          uri: "ipab://hub/doc",
          path: "doc",
          swarmUrl: "https://hub.example",
          writable: true,
          initialCid: staleBaseCid,
          baseCid: staleBaseCid,
        },
        resolveBundleReference: vi.fn(() =>
          Promise.resolve({ cid: bundleCid, swarm: "https://hub.example" }),
        ),
      });
      m.activeRuns.set("run-stale-base", staleRun);
      m.hubResolveBinding.mockResolvedValueOnce({
        appCid,
        argv: ["%"],
      });
      m.loadApp.mockResolvedValueOnce({
        supportedSchemas: new Set([schemaCid]),
      });
      const staleResolved = await m.coordinator.resolveScopedTarget(
        "run-stale-base",
        embedSpec("ipab://hub/doc", false),
        ac.signal,
      );
      expect(staleResolved.kind).toBe("uri");
      expect(staleResolved.openTarget).toBeNull();

      // 8. Run ends during resolution -> EMBED_REVOKED
      const dyingRun = makeActiveRun({
        resolveBundleReference: vi.fn(() => {
          dyingRun.finished = true;
          return Promise.reject(new Error("closed"));
        }),
      });
      m.activeRuns.set("run-die", dyingRun);
      await expect(
        m.coordinator.resolveScopedTarget(
          "run-die",
          embedSpec(bundleCid, true),
          ac.signal,
        ),
      ).rejects.toMatchObject({ code: "EMBED_REVOKED" });
    });

    it("cleans up aborted handleRunIpc operations for read, link, and submitBundleResult", async () => {
      const m = createHostMocks();

      for (const op of ["read", "link", "submitBundleResult"] as const) {
        const ac = new AbortController();
        const run = makeActiveRun({
          handleFn: vi.fn(() => {
            ac.abort(new Error("aborted"));
            return Promise.resolve(op === "read" ? 42 : undefined);
          }),
        });
        const cancelReadSpy = vi.fn(() => Promise.resolve());
        const outputFailSpy = vi.fn();
        const discardSpy = vi.fn();
        (run.handler as unknown as { cancelRead: unknown }).cancelRead =
          cancelReadSpy;
        (run.output as unknown as { fail: unknown }).fail = outputFailSpy;
        (
          run.output as unknown as { discardBundleResult: unknown }
        ).discardBundleResult = discardSpy;

        m.activeRuns.set(`run-${op}`, run);
        await expect(
          m.coordinator.handleRunIpc(
            `run-${op}`,
            { operation: op, args: [] },
            ac.signal,
          ),
        ).rejects.toThrow("aborted");

        if (op === "read") {
          expect(cancelReadSpy).toHaveBeenCalledWith(42, expect.any(Error));
        } else if (op === "link") {
          expect(outputFailSpy).toHaveBeenCalled();
        } else {
          expect(discardSpy).toHaveBeenCalled();
        }
      }
    });

    it("validates handleRunChannelOpen across missing run, unsupported mode, bad name, missing embed cap, duplicate, and static channel", async () => {
      const m = createHostMocks();

      await expect(
        m.coordinator.handleRunChannelOpen("missing", {
          name: IPAB_MCP_CHANNEL_NAME,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Managed run rejects channel open
      m.activeRuns.set("run-managed", makeActiveRun({ managed: true }));
      await expect(
        m.coordinator.handleRunChannelOpen("run-managed", {
          name: IPAB_MCP_CHANNEL_NAME,
        }),
      ).rejects.toMatchObject({ code: "CHANNEL_UNSUPPORTED" });

      // Invalid channel name & unsupported channel name & missing embed capability
      const run = makeActiveRun({ hasEmbedCap: false });
      m.activeRuns.set("run-ch", run);
      await expect(
        m.coordinator.handleRunChannelOpen("run-ch", { name: "bad name!" }),
      ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
      await expect(
        m.coordinator.handleRunChannelOpen("run-ch", {
          name: IPAB_EMBED_CHANNEL_NAME,
        }),
      ).rejects.toMatchObject({ code: "CHANNEL_FORBIDDEN" });
      await expect(
        m.coordinator.handleRunChannelOpen("run-ch", { name: "ipab.unknown" }),
      ).rejects.toMatchObject({ code: "CHANNEL_UNSUPPORTED" });

      // Open static channel with valid metadata object, then duplicate fails with CHANNEL_ALREADY_OPEN
      const opened = await m.coordinator.handleRunChannelOpen("run-ch", {
        name: IPAB_STATIC_CHANNEL_NAME,
        metadata: { mount: "assets" },
      });
      expect(opened.channelId).toBe("ch-1");
      expect(m.createStaticContentChannel).toHaveBeenCalled();

      await expect(
        m.coordinator.handleRunChannelOpen("run-ch", {
          name: IPAB_STATIC_CHANNEL_NAME,
        }),
      ).rejects.toMatchObject({ code: "CHANNEL_ALREADY_OPEN" });

      // Embed channel open when reserveCliEmbedParent fails cleans up channel
      const embedRun = makeActiveRun({ hasEmbedCap: true });
      m.activeRuns.set("run-emb", embedRun);
      m.reserveCliEmbedParent.mockRejectedValueOnce(
        new HostError("limit", 1, "MAX_EMBEDS", "session"),
      );
      await expect(
        m.coordinator.handleRunChannelOpen("run-emb", {
          name: IPAB_EMBED_CHANNEL_NAME,
        }),
      ).rejects.toMatchObject({ code: "MAX_EMBEDS" });
      expect(embedRun.channels?.size).toBe(0);
    });

    it("resolves explicit-Swarm relative paths and ipfs:// CIDs identically across preflight & direct prepare without local probing (BUG-014 & BUG-015)", async () => {
      const m = createHostMocks();
      const digest = await sha256.digest(
        new TextEncoder().encode("coord-d1-bundle"),
      );
      const bundleV0 = CID.createV0(digest).toString();
      const bundleCid = CID.createV0(digest).toV1().toString();
      const appCid = await makeCid("coord-d1-app");
      const schemaKey = await makeCid("coord-d1-schema");

      const fakeOwner = {
        retain: vi.fn(() => Promise.resolve()),
        release: vi.fn(() => Promise.resolve()),
      };
      const ownershipSpy = vi
        .spyOn(historyModule.Ownership, "create")
        .mockResolvedValue(fakeOwner as unknown as historyModule.Ownership);
      vi.mocked(historyModule.recoverInactive).mockResolvedValue(undefined);
      vi.mocked(bundleModule.validatedBundle).mockResolvedValue({
        schemaKey,
      } as unknown as Awaited<ReturnType<typeof bundleModule.validatedBundle>>);
      vi.mocked(swarmModule.swarmAssociation).mockResolvedValue({
        schemaCid: schemaKey,
        appCid,
        argv: ["%"],
      });
      vi.mocked(swarmModule.resolveReference).mockResolvedValue({
        targetCid: bundleCid,
        cid: bundleCid,
      });
      vi.mocked(swarmFsModule.statSwarmFsPath).mockResolvedValue({
        readOnly: false,
        virtual: false,
      } as unknown as Awaited<
        ReturnType<typeof swarmFsModule.statSwarmFsPath>
      >);
      const localProbeMock = vi.mocked(authoringModule.resolveLocalBundleInput);
      localProbeMock.mockClear();

      try {
        // 1. BUG-014 (local): ipab://local/notes/a and notes/a + swarm:"local" yield identical reuse key, label, and openTarget without local probe
        m.resolveTargetSwarm.mockResolvedValue({
          kind: "local",
          url: LOCAL_SWARM_URL,
        });
        const fromUri = await m.coordinator.resolveOpenTargetForReuse({
          target: "ipab://local/notes/a",
        });
        const fromRel = await m.coordinator.resolveOpenTargetForReuse({
          target: "notes/a",
          swarm: "local",
          swarmExplicit: true,
        });
        expect(localProbeMock).not.toHaveBeenCalled();
        expect(fromRel.reuseKey).toBe(fromUri.reuseKey);
        expect(fromRel.reuseKey).toBe(
          `uri:${LOCAL_SWARM_URL}:/notes/a::app:${appCid}`,
        );
        expect(fromRel.targetLabel).toBe("ipab://local/notes/a");
        expect(fromRel.openTarget).toEqual(fromUri.openTarget);
        expect(fromRel.openTarget).toMatchObject({
          uri: "ipab://local/notes/a",
          swarmUrl: LOCAL_SWARM_URL,
          path: "notes/a",
          writable: true,
          initialCid: bundleCid,
        });

        // 2. BUG-014 (Hub with spaces): formatNameReference encodes spaces properly and never probes local fs
        m.resolveTargetSwarm.mockResolvedValue({
          kind: "hub",
          url: "https://hub.example",
          entry: { alias: "team", url: "https://hub.example" },
        });
        m.hubResolvePath.mockResolvedValue({ cid: bundleCid });
        m.hubFsStat.mockResolvedValue({ kind: "file", isBundle: true });
        m.hubResolveBinding.mockResolvedValue({
          schemaCid: schemaKey,
          appCid,
          argv: ["%"],
        });
        vi.spyOn(m.coordinator, "resolveHubOpenCid").mockResolvedValue({
          targetCid: bundleCid,
          cid: bundleCid,
        });

        const hubUri = await m.coordinator.resolveOpenTargetForReuse({
          target: "ipab://team/notes/my%20doc",
        });
        const hubRel = await m.coordinator.resolveOpenTargetForReuse({
          target: "notes/my doc",
          swarm: "team",
          swarmExplicit: true,
        });
        expect(localProbeMock).not.toHaveBeenCalled();
        expect(hubRel.reuseKey).toBe(hubUri.reuseKey);
        expect(hubRel.targetLabel).toBe("ipab://team/notes/my%20doc");
        expect(hubRel.openTarget).toEqual({
          uri: "ipab://team/notes/my%20doc",
          swarmUrl: "https://hub.example",
          path: "notes/my doc",
          writable: true,
          initialCid: bundleCid,
        });

        // 3. BUG-015 (Hub & local): bare CIDv0, CIDv1, ipfs://CIDv0, and IPFS://CIDv1 all normalize to cid:<v1>::app:<appCid>,
        //    never call resolveLocalBundleInput or hubManager.resolvePath, and select CID draft target
        m.hubResolvePath.mockClear();
        m.hubBridgeCid.mockClear();
        const cidFromBare = await m.coordinator.resolveOpenTargetForReuse({
          target: bundleV0,
          swarm: "team",
        });
        const cidFromIpfs = await m.coordinator.resolveOpenTargetForReuse({
          target: `IPFS://${bundleV0}`,
          swarm: "team",
        });
        expect(localProbeMock).not.toHaveBeenCalled();
        expect(m.hubResolvePath).not.toHaveBeenCalled();
        expect(m.hubBridgeCid).toHaveBeenCalledWith(
          { alias: "team", url: "https://hub.example" },
          bundleCid,
          expect.anything(),
          expect.anything(),
        );
        expect(cidFromIpfs.reuseKey).toBe(cidFromBare.reuseKey);
        expect(cidFromIpfs.reuseKey).toBe(`cid:${bundleCid}::app:${appCid}`);
        expect(cidFromIpfs.kind).toBe("cid");
        expect(cidFromIpfs.targetLabel).toBe(bundleCid);
        expect(cidFromIpfs.normalizedTarget).toBe(bundleCid);
        expect(cidFromIpfs.openTarget).toBeNull();
        expect(
          resolveOpenDraftTarget({
            openTarget: cidFromIpfs.openTarget,
            localPath: null,
            bundleCid: cidFromIpfs.bundleCid,
          }),
        ).toEqual({
          targetKey: `cid:${bundleCid}`,
          draftPath: `.ipab/drafts/cids/${bundleCid}`,
        });

        // 4. Direct handleRunPrepare (no preResolved) rejects unavailable Hub / missing / invalid without creating a run
        m.hubResolvePath.mockRejectedValueOnce(
          new HostError("Hub unreachable", 1, "HUB_UNAVAILABLE", "network"),
        );
        await expect(
          m.coordinator.handleRunPrepare(
            { origin: "open", target: "notes/a", swarm: "team" },
            new AbortController().signal,
            () => {},
          ),
        ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
        expect(m.activeRuns.size).toBe(0);
        expect(localProbeMock).not.toHaveBeenCalled();

        // Direct handleRunPrepare with ipfs:// also skips local probe and Hub resolvePath
        m.hubResolvePath.mockClear();
        m.hubBridgeCid.mockRejectedValueOnce(
          new HostError("block missing", 1, "NOT_FOUND", "store"),
        );
        await expect(
          m.coordinator.handleRunPrepare(
            { origin: "open", target: `ipfs://${bundleV0}`, swarm: "team" },
            new AbortController().signal,
            () => {},
          ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(m.hubResolvePath).not.toHaveBeenCalled();
        expect(localProbeMock).not.toHaveBeenCalled();
        expect(m.activeRuns.size).toBe(0);

        // 5. Single-leading-slash non-ENOENT errors (e.g. symlink / regular file) are NOT reinterpreted as Swarm names
        localProbeMock.mockRejectedValueOnce(
          new HostError(
            "Local bundle input must be a regular Bundle directory or .car file, not a symbolic link: /sym.",
          ),
        );
        await expect(
          m.coordinator.resolveOpenTargetForReuse({
            target: "/sym",
            swarm: "local",
            swarmExplicit: true,
          }),
        ).rejects.toThrow(/symbolic link/i);

        // 6. MCP bypass of HTTP router: SessionRegistry.openSession normalizes relative explicit-Swarm and ipfs:// before ctx.resolveTarget
        const resolveTargetSpy = vi.fn((x: string) => Promise.resolve(x));
        const resolveOpenTargetSpy = vi.fn(() =>
          Promise.reject(new Error("stop-after-preflight")),
        );
        const reg = new SessionRegistry({
          stateDir: "D:\\fake-state",
          resolveTarget: resolveTargetSpy,
          runHost: {
            resolveOpenTarget: resolveOpenTargetSpy,
            prepareRun: vi.fn(),
            cancelRun: vi.fn(),
            finishRun: vi.fn(),
            closeRun: vi.fn(),
            getRunContextServer: vi.fn(),
          } as unknown as SessionRunHost,
        });
        await expect(
          reg.openSession({
            target: "notes/a",
            swarm: "local",
            swarmExplicit: true,
          }),
        ).rejects.toThrow("stop-after-preflight");
        expect(resolveTargetSpy).not.toHaveBeenCalled();
        expect(resolveOpenTargetSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            target: "ipab:///notes/a",
            swarm: "local",
            swarmExplicit: true,
          }),
        );

        await expect(
          reg.openSession({
            target: `IPFS://${bundleV0}`,
          }),
        ).rejects.toThrow("stop-after-preflight");
        expect(resolveTargetSpy).not.toHaveBeenCalled();
        expect(resolveOpenTargetSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            target: bundleCid,
          }),
        );
      } finally {
        ownershipSpy.mockRestore();
      }
    });

    it("BUG-016: cancels local direct-CID fs write after mutex wait before CAS, completes post-CAS refresh/draft metadata coherently, and reuses retained derived-CID schema proofs", async () => {
      const { KeyedMutex, LOCAL_SWARM_MUTEX_KEY } =
        await import("../src/daemon-service/helpers.js");
      const { DaemonSwarmFsHandlers } =
        await import("../src/daemon-service/swarm-fs-handlers.js");
      const { createSwarmFs } = await import("../src/swarm-fs-core.js");

      // 1. Mutex contention + abort before acquisition -> never calls setSwarmFsPath!
      const mutex = new KeyedMutex();
      let releaseBlocker!: () => void;
      const blockerStarted = new Promise<void>((r) => {
        void mutex.run(LOCAL_SWARM_MUTEX_KEY, async () => {
          r();
          await new Promise<void>((done) => {
            releaseBlocker = done;
          });
        });
      });
      await blockerStarted;

      const withSwarmContext = vi.fn((fn: (ctx: unknown) => Promise<unknown>) =>
        fn({}),
      );

      const fsHandlers = new DaemonSwarmFsHandlers({
        mutex,
        state: {
          resolve: (x: string) => x,
          getSwarmUrl: () => LOCAL_SWARM_URL,
          localSwarmHead: () => null,
        },
        hubManager: {
          resolve: () => null,
        },
        withSwarmContext,
        invalidateSwarmDirectory: () => {},
      } as unknown as ConstructorParameters<typeof DaemonSwarmFsHandlers>[0]);

      const sampleCid = CID.createV1(
        0x70,
        await sha256.digest(new Uint8Array([1, 2, 3, 4])),
      ).toString();
      const waitAbort = new AbortController();
      const queuedWrite = fsHandlers.handleSwarmFsSet(
        {
          kind: "fs",
          swarm: "local",
          path: ".ipab/drafts/cids/sample",
          cid: sampleCid,
          replace: true,
        },
        () => {},
        waitAbort.signal,
      );
      waitAbort.abort(new Error("aborted-in-mutex-queue"));
      releaseBlocker();
      await expect(queuedWrite).rejects.toThrow("aborted-in-mutex-queue");
      expect(withSwarmContext).not.toHaveBeenCalled();

      // 2. Post-CAS cancellation in commitSwarmPaths completes refreshAfterCommit instead of throwing fake abort!
      const postCasAbort = new AbortController();
      let refreshCount = 0;
      const stubSwarmFs = createSwarmFs({
        pointer: () =>
          Promise.resolve({
            read: () =>
              Promise.resolve({
                value: { root: sampleCid },
                cid: "head-1",
                root: sampleCid,
                etag: '"head-1"',
              }),
            write: () =>
              Promise.resolve({ value: { root: sampleCid }, cid: "head-2" }),
          }),
        writeNamesHead: (_ctx, _url, _head, root) => {
          // Simulate signal aborting right as HEAD CAS commits
          postCasAbort.abort(new Error("late-abort-after-cas"));
          return Promise.resolve({ value: { root }, cid: "head-2" });
        },
        readSnapshot: () =>
          Promise.resolve({
            version: 7,
            root: sampleCid,
            stateBundle: {
              cid: sampleCid,
              unixfsRoot: {
                entryFile: "swarm.json",
                typeFile: ".bundle-type.yaml",
              },
            },
          } as never),
        swarmHeader: () => {
          refreshCount += 1;
          return Promise.resolve({} as never);
        },
        localHeader: () => Promise.resolve(undefined),
        lazyPrivateSource: () => Promise.resolve(),
        invalidateSwarmHeader: () => {},
        missingContent: () => false,
      });

      await expect(
        stubSwarmFs.commitSwarmPaths(
          {
            store: {
              supportsRetention: false,
              put: () => Promise.resolve(),
              block: {
                get: () =>
                  Promise.resolve(new Uint8Array([0x0a, 0x02, 0x08, 0x01])),
              },
            },
            stateDir: "D:\\fake",
            env: {},
            diagnostic: () => {},
          } as never,
          LOCAL_SWARM_URL,
          {
            signal: postCasAbort.signal,
            refreshAfterCommit: true,
            plan: () =>
              Promise.resolve({
                kind: "commit",
                operations: [
                  {
                    op: "set",
                    path: ".ipab/drafts/cids/sample",
                    targetCid: CID.parse(sampleCid),
                  },
                ],
                result: undefined,
              }),
          },
        ),
      ).rejects.toMatchObject({
        code: "PIN_STALE",
        message: expect.stringContaining("HEAD updated") as unknown,
      });
      // Refresh completed after HEAD CAS before surfacing PIN_STALE ("HEAD updated").
      expect(refreshCount).toBe(1);
    });

    it("BUG-020: rejects malformed App session declarations at loadApp before launch with zero spawn, cache, slot, or ownership leaks", async () => {
      const targetCid = await makeCid("bug-020-target");
      const supportedSchemaCid = await makeCid("bug-020-schema");

      const blocks = new Map<string, Uint8Array>();
      let failingBlockCid: string | null = null;
      let failingBlockError: Error | null = null;
      let abortBeforeBlockCid: {
        cid: string;
        controller: AbortController;
        reason: Error;
      } | null = null;

      const buildFixtureAppCid = async (
        sessionBytes: string,
      ): Promise<{ appCid: string; sessionLeafCid: string }> => {
        const encoder = new TextEncoder();
        const files: Record<string, string> = {
          ".bundle.yaml": JSON.stringify({
            title: "Fixture App",
            entry: "app.json",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": JSON.stringify(bundleModule.appSchema),
          "app.json": JSON.stringify({
            name: "Fixture",
            version: "1.0.0",
            description: "",
            entry: "resources/app.cjs",
          }),
          "resources/app.cjs": "throw new Error('must not execute');",
          [sessionResourcePath]: sessionBytes,
        };
        let root: CID | undefined;
        let sessionLeafCid: string | undefined;
        for await (const item of importer(
          Object.entries(files).map(([path, text]) => ({
            path,
            content: encoder.encode(text),
          })),
          {
            put(cid, block) {
              if (!(block instanceof Uint8Array)) {
                throw new Error("Expected Uint8Array block");
              }
              blocks.set(cid.toV1().toString(), Uint8Array.from(block));
              return Promise.resolve(cid);
            },
          },
          { cidVersion: 1, rawLeaves: true, wrapWithDirectory: true },
        )) {
          if (item.path === sessionResourcePath) {
            sessionLeafCid = item.cid.toV1().toString();
          }
          root = item.cid;
        }
        return {
          appCid: root!.toV1().toString(),
          sessionLeafCid: sessionLeafCid!,
        };
      };

      const fakeStore = {
        supportsRetention: false,
        block: {
          get: (cid: string, options?: { signal?: AbortSignal }) => {
            if (abortBeforeBlockCid && cid === abortBeforeBlockCid.cid) {
              abortBeforeBlockCid.controller.abort(abortBeforeBlockCid.reason);
              options?.signal?.throwIfAborted();
            }
            options?.signal?.throwIfAborted();
            if (failingBlockCid === cid && failingBlockError) {
              return Promise.reject(failingBlockError);
            }
            const bytes = blocks.get(cid);
            if (!bytes) {
              return Promise.reject(new Error(`missing fixture block ${cid}`));
            }
            return Promise.resolve(bytes);
          },
        },
      };

      const badYes = await buildFixtureAppCid(
        '{"version":1,"singleton":"yes"}\n',
      );
      const badV2 = await buildFixtureAppCid(
        '{"version":2,"singleton":true}\n',
      );
      const validSingleton = await buildFixtureAppCid(
        '{"version":1,"singleton":true}\n',
      );

      const m = createHostMocks();
      const realCache = new bundleModule.ValidatedAppCache();
      const coordinatorCtx = (
        m.coordinator as unknown as {
          ctx: {
            validatedAppCache: bundleModule.ValidatedAppCache;
            getStore: () => Promise<unknown>;
            createSwarmContext: () => Promise<{ store: unknown }>;
          };
        }
      ).ctx;
      coordinatorCtx.validatedAppCache = realCache;
      coordinatorCtx.getStore = vi.fn(() => Promise.resolve(fakeStore));
      coordinatorCtx.createSwarmContext = vi.fn(() =>
        Promise.resolve({ store: fakeStore }),
      );

      const releaseSpy = vi.fn(() => Promise.resolve());
      const ownershipSpy = vi
        .spyOn(historyModule.Ownership, "create")
        .mockImplementation(() =>
          Promise.resolve({
            retain: vi.fn(() => Promise.resolve()),
            release: releaseSpy,
          } as unknown as historyModule.Ownership),
        );
      const startManagedApp = vi.fn();

      const reg = new SessionRegistry({
        stateDir: "D:\\fake-state",
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp,
        runHost: {
          resolveExecAppReference: () =>
            Promise.resolve({ kind: "path", path: "./malformed.car" }),
          resolveOpenTarget: () =>
            Promise.resolve({
              kind: "cid" as const,
              bundleCid: targetCid,
              inputSchema: supportedSchemaCid,
              appCid: badYes.appCid,
              openTarget: null,
              normalizedTarget: targetCid,
              swarmUrl: LOCAL_SWARM_URL,
            }),
          prepareRun: (params: Parameters<SessionRunHost["prepareRun"]>[0]) =>
            m.coordinator.handleRunPrepare(
              {
                origin: params.origin,
                appCid: params.appCid,
                target: params.target,
                argv: params.argv,
                history: false,
                retain: false,
              },
              new AbortController().signal,
              () => {},
              params.preResolved,
              true,
            ) as Promise<never>,
          runIpc: vi.fn(),
          finishRun: vi.fn(() => Promise.resolve()),
          cancelRun: vi.fn(() => Promise.resolve()),
        } as unknown as SessionRunHost,
      });

      try {
        // 1. Direct CAR exec with string "yes" and version 2 session declarations
        for (const fixtureApp of [badYes, badV2]) {
          m.resolveAppReference.mockResolvedValueOnce({
            cid: fixtureApp.appCid,
            localInputUsed: true,
          });
          const beforeReleases = releaseSpy.mock.calls.length;
          await expect(
            reg.execSession({ app: "./malformed.car", openBrowser: false }),
          ).rejects.toMatchObject({
            exitCode: 1,
            code: "APP_SESSION_INVALID",
            phase: "validation",
          });
          expect(startManagedApp).not.toHaveBeenCalled();
          expect(realCache.size).toBe(0);
          expect(m.activeRuns.size).toBe(0);
          expect(releaseSpy.mock.calls.length).toBe(beforeReleases + 1);
          expect(reg.hasActiveWork()).toBe(false);
          expect(reg.listSessions()).toEqual([]);
        }

        // 2. Open with explicit malformed App CAR also fails before spawn
        const beforeOpenReleases = releaseSpy.mock.calls.length;
        await expect(
          reg.openSession({
            target: targetCid,
            app: "./malformed.car",
            openBrowser: false,
          }),
        ).rejects.toMatchObject({
          exitCode: 1,
          code: "APP_SESSION_INVALID",
          phase: "validation",
        });
        expect(startManagedApp).not.toHaveBeenCalled();
        expect(realCache.size).toBe(0);
        expect(m.activeRuns.size).toBe(0);
        expect(releaseSpy.mock.calls.length).toBe(beforeOpenReleases + 1);
        expect(reg.hasActiveWork()).toBe(false);

        // 3. Storage failure during session declaration read propagates storage error untouched (not APP_SESSION_INVALID)
        const storageErr = new Error("block store read failed");
        failingBlockCid = validSingleton.sessionLeafCid;
        failingBlockError = storageErr;
        m.resolveAppReference.mockResolvedValueOnce({
          cid: validSingleton.appCid,
          localInputUsed: true,
        });
        const beforeStorageReleases = releaseSpy.mock.calls.length;
        let caughtStorageErr: unknown;
        try {
          await reg.execSession({
            app: "./malformed.car",
            openBrowser: false,
          });
          expect.unreachable("expected storage failure");
        } catch (cause) {
          caughtStorageErr = cause;
        }
        expect(caughtStorageErr).toMatchObject({
          name: "ContentBundleError",
          code: "CONTENT_UNAVAILABLE",
        });
        expect((caughtStorageErr as { code?: string }).code).not.toBe(
          "APP_SESSION_INVALID",
        );
        failingBlockCid = null;
        failingBlockError = null;
        expect(startManagedApp).not.toHaveBeenCalled();
        expect(realCache.size).toBe(0);
        expect(releaseSpy.mock.calls.length).toBe(beforeStorageReleases + 1);
        expect(reg.hasActiveWork()).toBe(false);

        // 4. Cancellation during session declaration read propagates original abort reason
        const abortController = new AbortController();
        const cancelErr = new Error("caller aborted");
        abortBeforeBlockCid = {
          cid: validSingleton.sessionLeafCid,
          controller: abortController,
          reason: cancelErr,
        };
        await expect(
          realCache.load(
            validSingleton.appCid,
            fakeStore as never,
            {
              retain: vi.fn(() => Promise.resolve()),
            } as unknown as historyModule.Ownership,
            abortController.signal,
          ),
        ).rejects.toMatchObject({
          name: "ContentBundleError",
          code: "ABORTED",
        });
        abortBeforeBlockCid = null;
        expect(realCache.size).toBe(0);
      } finally {
        ownershipSpy.mockRestore();
      }
    });
  },
);
