import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPAB_MCP_CHANNEL_NAME } from "@ipab/app-protocol/protocol";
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
import type { ActiveRunSession } from "../src/daemon-service/helpers.js";
import * as bundleModule from "../src/space.js";
import type * as swarmModule from "../src/swarm.js";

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
  const hubResolveBinding = vi.fn();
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
    hubManager: {
      resolveBinding: hubResolveBinding,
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
    createSwarmContext: vi.fn(() => Promise.resolve({ store: {} })),
    finishSwarmContext: vi.fn(() => Promise.resolve()),
  } as unknown as DaemonRunsHost;

  const coordinator = new DaemonRunsCoordinator(host);
  return {
    coordinator,
    activeRuns,
    resolveTargetSwarm,
    hubResolveBinding,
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
  },
);
