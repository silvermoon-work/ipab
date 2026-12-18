import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SESSION_POLICY_CONFIG,
  type InternalSession,
} from "../src/session-registry/types.js";
import {
  SessionPressureService,
  type SessionPressureHost,
} from "../src/session-registry/pressure-lifecycle.js";

async function makeCid(label: string): Promise<string> {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  return CID.createV1(0x55, digest).toString();
}

function makeSession(
  overrides: Partial<InternalSession> = {},
): InternalSession {
  return {
    sessionId: "s-1",
    mode: "open",
    origin: "daemon",
    status: "detached",
    appCid: "bafkreiapp",
    target: null,
    bundleCid: null,
    pid: 1234,
    openedAtMs: 1_000,
    lastActivityAtMs: 1_000,
    detachedAt: 1_000,
    updatedAt: new Date(1_000).toISOString(),
    lifecycleEpoch: 1,
    lastUserCloseEpoch: 0,
    userCloseRequested: false,
    reclaimInProgress: false,
    usedConsoleReservedSlot: false,
    backgroundRetention: null,
    lastMemorySample: null,
    attachedViewports: new Map(),
    attachedBrowserClients: new Set(),
    embeddedViewports: new Map(),
    embeddedParents: new Set(),
    activeClientCount: 0,
    managedApp: {} as InternalSession["managedApp"],
    closingPromise: undefined,
    error: null,
    owned: true,
    ...overrides,
  } as unknown as InternalSession;
}

function createPressureCtx(
  overrides: {
    shuttingDown?: boolean;
    configuredConsoleCid?: string | null;
    isConfiguredConsoleAppFn?: (cid: string) => boolean;
    policyOverrides?: Partial<typeof DEFAULT_SESSION_POLICY_CONFIG>;
  } = {},
) {
  const sessions = new Map<string, InternalSession>();
  const requestGracefulShutdown = vi.fn();
  const forceKillForReclaim = vi.fn();
  const onDiagnostic = vi.fn();
  let now = 10_000;
  let shuttingDown = overrides.shuttingDown ?? false;

  const ctx = {
    sessions,
    nowFn: () => now,
    enableBackgroundTimers: false,
    isShuttingDown: () => shuttingDown,
    lookupSession: (id: string) => sessions.get(id),
    requireSession: (id: string) => {
      const s = sessions.get(id);
      if (!s) throw new Error(`missing ${id}`);
      return s;
    },
    getSessionPolicyConfigFn: () => ({
      ...DEFAULT_SESSION_POLICY_CONFIG,
      ...overrides.policyOverrides,
    }),
    getConfiguredConsoleCid: () => overrides.configuredConsoleCid ?? null,
    isConfiguredConsoleAppFn: overrides.isConfiguredConsoleAppFn,
    onDiagnostic,
    persist: vi.fn(() => Promise.resolve()),
    clearIdleTimer: vi.fn(),
    clearEphemeralGraceTimer: vi.fn(),
    scheduleIdleTimer: vi.fn(),
    maybeTransitionToDetached: vi.fn(() => false),
    emitSessionState: vi.fn(),
    requestGracefulShutdown,
    killSessionInternal: forceKillForReclaim,
    memorySampler: {
      sampleProcesses: vi.fn(() => Promise.resolve(new Map())),
      sampleHostMemory: vi.fn(() => Promise.resolve(null)),
    },
  } as unknown as SessionPressureHost;

  const lifecycle = new SessionPressureService(ctx);
  return {
    lifecycle,
    sessions,
    requestGracefulShutdown,
    forceKillForReclaim,
    onDiagnostic,
    setNow: (v: number) => {
      now = v;
    },
    setShuttingDown: (v: boolean) => {
      shuttingDown = v;
    },
  };
}

describe(
  "SessionPressureLifecycle console detection, retention, timers, and reclaim branches",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("normalizes console app CIDs with ipfs:// prefix, custom predicate, and protects earliest console session", async () => {
      const consoleCid = await makeCid("console-app");
      const m = createPressureCtx({
        configuredConsoleCid: consoleCid,
        isConfiguredConsoleAppFn: (c) => c === consoleCid,
      });

      expect(m.lifecycle.isConfiguredConsoleApp(null)).toBe(false);
      expect(m.lifecycle.isConfiguredConsoleApp("   ")).toBe(false);
      expect(m.lifecycle.isConfiguredConsoleApp(`ipfs://${consoleCid}`)).toBe(
        true,
      );

      // Without custom predicate, uses getConfiguredConsoleCid
      const m2 = createPressureCtx({ configuredConsoleCid: consoleCid });
      expect(m2.lifecycle.isConfiguredConsoleApp(consoleCid)).toBe(true);
      expect(m2.lifecycle.isConfiguredConsoleApp("not-console")).toBe(false);

      // Two console sessions at same openedAtMs: earlier sessionId is protected, later is not
      const c1 = makeSession({
        sessionId: "c-a",
        appCid: consoleCid,
        openedAtMs: 500,
      });
      const c2 = makeSession({
        sessionId: "c-b",
        appCid: consoleCid,
        openedAtMs: 500,
      });
      const finished = makeSession({
        sessionId: "c-0",
        appCid: consoleCid,
        status: "finished",
        openedAtMs: 100,
      });
      m2.sessions.set("c-b", c2);
      m2.sessions.set("c-a", c1);
      m2.sessions.set("c-0", finished);

      // Reclaiming c-a (earliest) is skipped_ineligible because it is protected console
      const resA = await m2.lifecycle.reclaimSession("c-a", {
        trigger: "manual",
      });
      expect(resA.outcome).toBe("skipped_ineligible");
    });

    it("handles scheduleRetentionTimer guards, disposed timers, and reclaimSession in-progress/exited_abnormally/terminal branches", async () => {
      const m = createPressureCtx({
        policyOverrides: { memorySampleIntervalMs: 0 },
      });

      // startBackgroundTimers with intervalMs <= 0 does not schedule memory timer; dispose stops timers
      m.lifecycle.startBackgroundTimers();
      // Calling startBackgroundTimers twice exercises cleanup
      m.lifecycle.startBackgroundTimers();

      // scheduleRetentionTimer with null retention or NaN expiresAt returns early
      const sNull = makeSession({
        sessionId: "s-null",
        backgroundRetention: null,
      });
      m.lifecycle.scheduleRetentionTimer(sNull);
      const sBadDate = makeSession({
        sessionId: "s-bad",
        backgroundRetention: {
          active: true,
          owner: "operator",
          reason: "test",
          grantedAt: "bad",
          updatedAt: "bad",
          ttlMs: 1000,
          expiresAt: "not-a-date",
        },
      });
      m.lifecycle.scheduleRetentionTimer(sBadDate);

      // Reclaim when reclaimInProgress is already true -> skipped_ineligible
      const sBusy = makeSession({
        sessionId: "s-busy",
        reclaimInProgress: true,
      });
      m.sessions.set("s-busy", sBusy);
      const rBusy = await m.lifecycle.reclaimSession("s-busy", {
        trigger: "quota",
      });
      expect(rBusy.outcome).toBe("skipped_ineligible");
      expect(rBusy.event.error).toContain("already in progress");

      // Reclaim when graceful shutdown returns exited_abnormally
      const sAbn = makeSession({
        sessionId: "s-abn",
        error: "segfault",
      });
      m.sessions.set("s-abn", sAbn);
      m.requestGracefulShutdown.mockResolvedValueOnce({
        negotiation: {
          outcome: "exited_abnormally",
          decision: "no_response",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
        },
      });
      const rAbn = await m.lifecycle.reclaimSession("s-abn", {
        trigger: "quota",
      });
      expect(rAbn.outcome).toBe("exited_abnormally");
      expect(rAbn.event.error).toBe("segfault");

      // Reclaim when negotiation rejects/times out but session transitioned to finished meanwhile -> graceful
      const sFin = makeSession({ sessionId: "s-fin" });
      m.sessions.set("s-fin", sFin);
      m.requestGracefulShutdown.mockImplementationOnce(() => {
        sFin.status = "finished";
        return Promise.resolve({
          negotiation: {
            outcome: "timed_out",
            decision: "no_response",
            appReason: null,
            appCode: null,
            timeoutPhase: "ack",
            usedLegacyFallback: false,
          },
        });
      });
      const rFin = await m.lifecycle.reclaimSession("s-fin", {
        trigger: "quota",
      });
      expect(rFin.outcome).toBe("graceful");

      // Reclaim when negotiation rejects/times out and session crashed meanwhile -> exited_abnormally
      const sCrash = makeSession({ sessionId: "s-crash" });
      m.sessions.set("s-crash", sCrash);
      m.requestGracefulShutdown.mockImplementationOnce(() => {
        sCrash.status = "crashed";
        return Promise.resolve({
          negotiation: {
            outcome: "rejected",
            decision: "rejected",
            appReason: "busy",
            appCode: "BUSY",
            timeoutPhase: null,
            usedLegacyFallback: false,
          },
        });
      });
      const rCrash = await m.lifecycle.reclaimSession("s-crash", {
        trigger: "quota",
      });
      expect(rCrash.outcome).toBe("exited_abnormally");

      // Shutting down guards on evaluateMemoryPressure & reclaimForQuota
      m.setShuttingDown(true);
      await m.lifecycle.evaluateMemoryPressure();
      m.lifecycle.dispose();
      // Post-dispose startBackgroundTimers is a no-op
      m.lifecycle.startBackgroundTimers();
      expect(m.lifecycle.isDisposed()).toBe(true);
    });
  },
);
