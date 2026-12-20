import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  IPAB_ABI_VERSION,
  IPAB_BACKGROUND_RETENTION_CAPABILITY,
  type SessionBackgroundRetention,
} from "@ipab/app-protocol";
import type {
  ChannelCloseFrame,
  ChannelMessageFrame,
  KernelChannelEndpoint,
  RetentionReleaseFrame,
  RetentionResponseFrame,
  RetentionSetFrame,
  ShutdownCancelFrame,
  ShutdownRequestFrame,
  ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionPolicyConfig } from "../src/config.js";
import {
  createContext,
  type Port,
  type Reply,
  type Request,
} from "../src/context.js";
import {
  DEFAULT_LAUNCH_ATTACH_GRACE_MS,
  DEFAULT_RECLAIM_COOLDOWN_MS,
  DEFAULT_SESSION_POLICY_CONFIG,
  SessionRegistry,
  SessionRegistryError,
  rankReclaimCandidates,
  startInProcessManagedApp,
  type ManagedDaemonApp,
  type ManagedDaemonAppExit,
  type ManagedDaemonAppShutdownParams,
  type ReclaimCandidateInput,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { ContextHandler, ContextServer } from "../src/ipc.js";
import type {
  HostMemorySnapshot,
  MemorySnapshotBatch,
  ProcessMemorySampler,
  SessionMemorySample,
} from "../src/process-memory.js";
import {
  evaluateBudgetHysteresis,
  evaluateHostHysteresis,
  maxPressureState,
  pressureRank,
} from "../src/session-pressure.js";
import { privateDirectory } from "../src/swarm-files.js";
import {
  FAKE_APP_CID,
  FAKE_BUNDLE_CID,
  FakeDownstreamApp,
  FakeSessionRunHost,
} from "./daemon-mcp-harness.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function makeTempDir(prefix = "dsp"): Promise<string> {
  const dir = resolve(".test-work", `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function fakeCid(label: string): Promise<string> {
  const bytes = new TextEncoder().encode(label);
  return CID.createV1(0x55, await sha256.digest(bytes)).toString();
}

interface ControlledApp {
  readonly pid: number;
  readonly managed: ManagedDaemonApp;
  alive: boolean;
  readonly shutdownCalls: ManagedDaemonAppShutdownParams[];
  readonly killCalls: string[];
  readonly exit: (exit?: Partial<ManagedDaemonAppExit>) => void;
}

function createPreservingRunHost(
  overrides: Partial<SessionRunHost> = {},
): SessionRunHost {
  const base = new FakeSessionRunHost();
  return {
    prepareRun: async (params) => {
      const prepared = await base.prepareRun(params);
      return {
        ...prepared,
        appCid: params.preResolved?.appCid ?? params.appCid ?? prepared.appCid,
        ...(params.target !== undefined ? { targetCid: params.target } : {}),
      };
    },
    runIpc: () => base.runIpc(),
    finishRun: (r, p) => base.finishRun(r, p),
    cancelRun: (r, p) => base.cancelRun(r, p),
    ...overrides,
  };
}

function createControlledApp(options: {
  readonly pid: number;
  readonly appCid?: string;
  readonly bundleCid?: string;
  readonly hasActivatedOpenSession?: boolean;
  readonly supportsShutdownNegotiation?: boolean;
  readonly withMcp?: boolean;
  readonly withChannel?: boolean;
  readonly onShutdown?: (
    params: ManagedDaemonAppShutdownParams,
    ctrl: ControlledApp,
  ) => Promise<ShutdownResponseFrame | null>;
  readonly onKill?: (reason: string, ctrl: ControlledApp) => Promise<void>;
  readonly omitRequestShutdown?: boolean;
}): ControlledApp {
  let resolveExited!: (e: ManagedDaemonAppExit) => void;
  const exited = new Promise<ManagedDaemonAppExit>((r) => {
    resolveExited = r;
  });
  let exitedOnce = false;
  const shutdownCalls: ManagedDaemonAppShutdownParams[] = [];
  const killCalls: string[] = [];

  const ctrl: ControlledApp = {
    pid: options.pid,
    alive: true,
    shutdownCalls,
    killCalls,
    exit(partial: Partial<ManagedDaemonAppExit> = {}) {
      if (exitedOnce) return;
      exitedOnce = true;
      ctrl.alive = false;
      resolveExited({
        code: partial.code ?? 0,
        signal: partial.signal ?? null,
        exitCode: partial.exitCode ?? 0,
        cancelled: partial.cancelled ?? false,
        outputCid: partial.outputCid ?? null,
        error: partial.error ?? null,
      });
    },
    managed: null as unknown as ManagedDaemonApp,
  };

  const withMcp = options.withMcp ?? true;
  const managed: ManagedDaemonApp = {
    pid: options.pid,
    ready: Promise.resolve({
      version: 1,
      appCid: options.appCid ?? FAKE_APP_CID,
      bundleCid: options.bundleCid ?? FAKE_BUNDLE_CID,
      interfaces: withMcp
        ? {
            mcp: {
              transport: "streamable-http",
              url: `http://127.0.0.1:${String(10000 + (options.pid % 40000))}/mcp`,
            },
          }
        : {},
    }),
    processExited: exited.then(({ code, signal }) => ({ code, signal })),
    exited,
    ...(options.supportsShutdownNegotiation !== undefined
      ? { supportsShutdownNegotiation: options.supportsShutdownNegotiation }
      : {}),
    ...(options.hasActivatedOpenSession !== undefined
      ? { hasActivatedOpenSession: options.hasActivatedOpenSession }
      : {}),
    ...(!options.omitRequestShutdown
      ? {
          requestShutdown: async (params) => {
            shutdownCalls.push(params);
            if (options.onShutdown) {
              return options.onShutdown(params, ctrl);
            }
            ctrl.exit({ code: 0, exitCode: 0 });
            return {
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: params.requestId,
              decision: "accepted",
            };
          },
        }
      : {}),
    close: async () => {
      ctrl.exit({ code: 0, exitCode: 0 });
      await exited;
    },
    kill: async (reason = "killed") => {
      killCalls.push(reason);
      if (options.onKill) {
        await options.onKill(reason, ctrl);
        return;
      }
      ctrl.exit({
        code: null,
        signal: "SIGKILL",
        exitCode: 137,
        cancelled: true,
        error: reason,
      });
      await exited;
    },
  };

  (ctrl as { managed: ManagedDaemonApp }).managed = managed;
  return ctrl;
}

function createFakeChannelEndpoint(
  channelId = `ch-${randomUUID()}`,
): KernelChannelEndpoint & { triggerClose: (reason?: string) => void } {
  let closed = false;
  const closeListeners = new Set<(reason?: string) => void>();
  const msgListeners = new Set<
    (msg: Readonly<Record<string, unknown>>) => void
  >();
  return {
    channelId,
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send: () => Promise.resolve(),
    onMessage(listener) {
      msgListeners.add(listener);
      return () => {
        msgListeners.delete(listener);
      };
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close(reason?: string) {
      if (!closed) {
        closed = true;
        for (const fn of [...closeListeners]) fn(reason);
      }
      return Promise.resolve();
    },
    triggerClose(reason?: string) {
      if (!closed) {
        closed = true;
        for (const fn of [...closeListeners]) fn(reason);
      }
    },
  };
}

class InjectedMemorySampler implements ProcessMemorySampler {
  readonly memoryByPid = new Map<number, number | null>();
  host: HostMemorySnapshot = {
    totalBytes: 16 * 1024 ** 3,
    availableBytes: 8 * 1024 ** 3,
    usedPercent: 50,
    sampledAt: new Date().toISOString(),
    source: "os",
  };
  daemonRssBytes = 64 * 1024 * 1024;
  sampleCalls = 0;

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  sample(pids: readonly number[]): Promise<MemorySnapshotBatch> {
    this.sampleCalls += 1;
    const sampledAt = new Date(this.nowFn()).toISOString();
    const sessions = new Map<number, SessionMemorySample>();
    for (const pid of pids) {
      const bytes = this.memoryByPid.has(pid)
        ? this.memoryByPid.get(pid)!
        : null;
      sessions.set(pid, {
        memoryBytes: bytes,
        processCount: bytes === null ? null : 1,
        sampledAt,
        source: bytes === null ? "unavailable" : "injected",
      });
    }
    return Promise.resolve({
      sampledAt,
      daemonRssBytes: this.daemonRssBytes,
      host: { ...this.host, sampledAt },
      sessions,
    });
  }
}

class MockIpcPair extends EventEmitter {
  connected = true;
  readonly client = new EventEmitter();
  readonly sentToServer: Array<
    | Request
    | Reply
    | ChannelMessageFrame
    | ChannelCloseFrame
    | ShutdownResponseFrame
    | RetentionSetFrame
    | RetentionReleaseFrame
  > = [];
  readonly sentToClient: Array<
    | Reply
    | ChannelMessageFrame
    | ChannelCloseFrame
    | ShutdownRequestFrame
    | ShutdownCancelFrame
    | RetentionResponseFrame
  > = [];

  send(
    frame:
      | Reply
      | ChannelMessageFrame
      | ChannelCloseFrame
      | ShutdownRequestFrame
      | ShutdownCancelFrame
      | RetentionResponseFrame,
    callback?: (error: Error | null) => void,
  ): boolean {
    this.sentToClient.push(frame);
    queueMicrotask(() => {
      this.client.emit("message", frame);
      callback?.(null);
    });
    return true;
  }

  disconnect(): void {
    this.connected = false;
    this.client.emit("disconnect");
    this.emit("disconnect");
  }

  port(): Port {
    return {
      send: (frame, callback) => {
        this.sentToServer.push(frame);
        queueMicrotask(() => {
          this.emit("message", frame);
          callback(null);
        });
      },
      on: (event, listener) => {
        this.client.on(event, listener);
      },
      off: (event, listener) => {
        this.client.off(event, listener);
      },
    };
  }
}

describe(
  "TC-03: Deterministic candidate ranking & hysteresis math",
  { tags: ["unit", "mock"] },
  () => {
    it("ranks candidates strictly by eligibility -> tier -> known memory desc -> LRU asc -> sessionId tie-breaker", () => {
      const mib = 1024 * 1024;
      const base: Omit<
        ReclaimCandidateInput,
        "sessionId" | "memoryBytes" | "idleSinceMs"
      > = {
        origin: "daemon",
        status: "detached",
        hasManagedApp: true,
        reclaimInProgress: false,
        isConsoleReserved: false,
        lifecycleTier: "background_reclaimable",
        consumesSlot: true,
        memorySource: "procfs",
      };

      const candidates: ReclaimCandidateInput[] = [
        // Ineligible candidates
        {
          ...base,
          sessionId: "fg",
          lifecycleTier: "foreground",
          memoryBytes: 4096 * mib,
          idleSinceMs: 1,
        },
        {
          ...base,
          sessionId: "starting-1",
          status: "starting",
          memoryBytes: 4096 * mib,
          idleSinceMs: 1,
        },
        {
          ...base,
          sessionId: "closing-1",
          status: "closing",
          memoryBytes: 4096 * mib,
          idleSinceMs: 1,
        },
        {
          ...base,
          sessionId: "disc-1",
          status: "disconnected",
          lifecycleTier: null,
          memoryBytes: 4096 * mib,
          idleSinceMs: 1,
        },
        {
          ...base,
          sessionId: "cli-1",
          origin: "cli",
          memoryBytes: 4096 * mib,
          idleSinceMs: 1,
        },
        {
          ...base,
          sessionId: "in-prog",
          reclaimInProgress: true,
          memoryBytes: 4096 * mib,
          idleSinceMs: 1,
        },
        {
          ...base,
          sessionId: "console-res",
          isConsoleReserved: true,
          memoryBytes: 4096 * mib,
          idleSinceMs: 1,
        },
        // Non-slot-consuming high memory candidate
        {
          ...base,
          sessionId: "no-slot-2g",
          consumesSlot: false,
          memoryBytes: 2048 * mib,
          idleSinceMs: 10,
        },
        // Retained candidates
        {
          ...base,
          sessionId: "ret-large",
          lifecycleTier: "background_retained",
          memoryBytes: 1024 * mib,
          idleSinceMs: 100,
        },
        {
          ...base,
          sessionId: "ret-small",
          lifecycleTier: "background_retained",
          memoryBytes: 256 * mib,
          idleSinceMs: 50,
        },
        // 6 reclaimable candidates per TC-03
        {
          ...base,
          sessionId: "A2",
          memoryBytes: 512 * mib,
          idleSinceMs: 500,
        },
        {
          ...base,
          sessionId: "A",
          memoryBytes: 512 * mib,
          idleSinceMs: 500,
        },
        {
          ...base,
          sessionId: "B",
          memoryBytes: 512 * mib,
          idleSinceMs: 200,
        },
        {
          ...base,
          sessionId: "C",
          memoryBytes: 128 * mib,
          idleSinceMs: 50,
        },
        {
          ...base,
          sessionId: "E",
          memoryBytes: null,
          memorySource: "unavailable",
          idleSinceMs: 300,
        },
        {
          ...base,
          sessionId: "D",
          memoryBytes: null,
          memorySource: "unavailable",
          idleSinceMs: 100,
        },
      ];

      // 1. quota trigger: excludes no-slot-2g and all retained
      const quotaRanked = rankReclaimCandidates(candidates, {
        trigger: "quota",
      });
      expect(quotaRanked.map((c) => c.sessionId)).toEqual([
        "B",
        "A",
        "A2",
        "C",
        "D",
        "E",
      ]);
      expect(quotaRanked.map((c) => c.rank)).toEqual([1, 2, 3, 4, 5, 6]);
      for (const entry of quotaRanked) {
        expect(entry.reasonSummary.length).toBeGreaterThan(0);
      }

      // 2. memory_pressure trigger: includes no-slot-2g, excludes retained
      const memRanked = rankReclaimCandidates(candidates, {
        trigger: "memory_pressure",
      });
      expect(memRanked.map((c) => c.sessionId)).toEqual([
        "no-slot-2g",
        "B",
        "A",
        "A2",
        "C",
        "D",
        "E",
      ]);

      // 3. memory_critical with reclaimRetainedOnCritical=false excludes retained
      const critNoRetained = rankReclaimCandidates(candidates, {
        trigger: "memory_critical",
        reclaimRetainedOnCritical: false,
      });
      expect(critNoRetained.map((c) => c.sessionId)).toEqual([
        "no-slot-2g",
        "B",
        "A",
        "A2",
        "C",
        "D",
        "E",
      ]);

      // 4. memory_critical with reclaimRetainedOnCritical=true appends retained after all reclaimable
      const critWithRetained = rankReclaimCandidates(candidates, {
        trigger: "memory_critical",
        reclaimRetainedOnCritical: true,
      });
      expect(critWithRetained.map((c) => c.sessionId)).toEqual([
        "no-slot-2g",
        "B",
        "A",
        "A2",
        "C",
        "D",
        "E",
        "ret-large",
        "ret-small",
      ]);

      // 5. All unknown memory degrades smoothly to deterministic LRU + sessionId
      const allUnknown = rankReclaimCandidates(
        [
          {
            ...base,
            sessionId: "z",
            memoryBytes: null,
            memorySource: "unavailable",
            idleSinceMs: 200,
          },
          {
            ...base,
            sessionId: "b",
            memoryBytes: null,
            memorySource: "unavailable",
            idleSinceMs: 100,
          },
          {
            ...base,
            sessionId: "a",
            memoryBytes: null,
            memorySource: "unavailable",
            idleSinceMs: 100,
          },
        ],
        { trigger: "quota" },
      );
      expect(allUnknown.map((c) => c.sessionId)).toEqual(["a", "b", "z"]);
      expect(allUnknown[0]!.reasonSummary).toContain("fallback=LRU");
    });

    it("evaluates budget & host hysteresis edge cases accurately", () => {
      const mib = 1024 * 1024;
      expect(evaluateBudgetHysteresis("high", 5000 * mib, null)).toBe("normal");
      expect(evaluateBudgetHysteresis("normal", 900 * mib, 1000)).toBe(
        "normal",
      );
      expect(evaluateBudgetHysteresis("normal", 1000 * mib, 1000)).toBe("high");
      expect(evaluateBudgetHysteresis("high", 920 * mib, 1000)).toBe("high");
      expect(evaluateBudgetHysteresis("high", 840 * mib, 1000)).toBe("normal");
      expect(evaluateBudgetHysteresis("normal", 1160 * mib, 1000)).toBe(
        "critical",
      );
      expect(evaluateBudgetHysteresis("critical", 1050 * mib, 1000)).toBe(
        "critical",
      );
      expect(evaluateBudgetHysteresis("critical", 990 * mib, 1000)).toBe(
        "high",
      );
      expect(evaluateBudgetHysteresis("critical", 800 * mib, 1000)).toBe(
        "normal",
      );

      expect(evaluateHostHysteresis("high", 99, null, 80)).toBe("normal");
      expect(evaluateHostHysteresis("high", null, 90, 80)).toBe("normal");
      expect(evaluateHostHysteresis("normal", 85, 90, 80)).toBe("normal");
      expect(evaluateHostHysteresis("normal", 90, 90, 80)).toBe("high");
      expect(evaluateHostHysteresis("high", 84, 90, 80)).toBe("high");
      expect(evaluateHostHysteresis("high", 79, 90, 80)).toBe("normal");
      expect(evaluateHostHysteresis("normal", 95, 90, 80)).toBe("critical");
      expect(evaluateHostHysteresis("critical", 92, 90, 80)).toBe("critical");
      expect(evaluateHostHysteresis("critical", 89, 90, 80)).toBe("high");
      expect(evaluateHostHysteresis("critical", 70, 90, 80)).toBe("normal");
      // low >= high clamped safely
      expect(evaluateHostHysteresis("high", 84, 90, 95)).toBe("normal");

      expect(pressureRank("normal")).toBe(0);
      expect(pressureRank("high")).toBe(1);
      expect(pressureRank("critical")).toBe(2);
      expect(maxPressureState("normal", "high")).toBe("high");
      expect(maxPressureState("critical", "high")).toBe("critical");
    });
  },
);

describe(
  "TC-04: 3-tier classification, launch attach grace, and dirty/draft/legacy non-exemption",
  { tags: ["unit", "mock"] },
  () => {
    it("classifies all 6 priority levels, enforces 15s launch grace, and does not exempt dirty/draft/legacy apps", async () => {
      const stateDir = await makeTempDir("tc04");
      let clock = 1_000_000;
      let pidSeq = 61000;
      const apps = new Map<number, ControlledApp>();

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 10,
        now: () => clock,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
            bundleCid: prepared.targetCid ?? FAKE_BUNDLE_CID,
            omitRequestShutdown: prepared.appCid === legacyAppCid,
            supportsShutdownNegotiation: prepared.appCid !== legacyAppCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const legacyAppCid = await fakeCid("legacy-app");

      // 1. CLI-origin session -> always foreground, not reclaimable
      const cliSess = await reg.registerCliSession({
        mode: "exec",
        appCid: FAKE_APP_CID,
        pid: 99001,
      });
      expect(cliSess.lifecycleTier).toBe("foreground");
      expect(cliSess.reclaimable).toBe(false);

      // 2. Unattached daemon session within 15s launch attach grace
      const graceOpened = await reg.openSession({
        target: FAKE_BUNDLE_CID,
        app: FAKE_APP_CID,
        newSession: true,
      });
      clock += 5_000;
      expect(
        reg.getSessionDetail(graceOpened.session.sessionId)!.lifecycleTier,
      ).toBe("foreground");
      expect(
        reg.getSessionDetail(graceOpened.session.sessionId)!.reclaimable,
      ).toBe(false);

      // After 15_001ms without attachment -> detached + background_reclaimable
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS - 5_000 + 1;
      const pruneRes = reg.pruneStaleViewportAttachments();
      expect(pruneRes.detachedSessions).toContain(
        graceOpened.session.sessionId,
      );
      const afterGrace = reg.getSessionDetail(graceOpened.session.sessionId)!;
      expect(afterGrace.status).toBe("detached");
      expect(afterGrace.lifecycleTier).toBe("background_reclaimable");
      expect(afterGrace.reclaimable).toBe(true);

      // 3. Attach browser at +2s and detach at +4s -> immediately loses launch grace
      const attachDetach = await reg.openSession({
        target: FAKE_BUNDLE_CID,
        app: FAKE_APP_CID,
        newSession: true,
      });
      clock += 2_000;
      reg.attachBrowserClient(attachDetach.session.sessionId, "browser-1");
      expect(
        reg.getSessionDetail(attachDetach.session.sessionId)!.lifecycleTier,
      ).toBe("foreground");
      clock += 2_000;
      await reg.detachBrowserClient(
        attachDetach.session.sessionId,
        "browser-1",
      );
      const detachedNow = reg.getSessionDetail(attachDetach.session.sessionId)!;
      expect(detachedNow.status).toBe("detached");
      expect(detachedNow.lifecycleTier).toBe("background_reclaimable");
      expect(detachedNow.reclaimable).toBe(true);

      // 4. dirty, pendingDraft, changedFromInput, uncommitted revision DO NOT exempt
      reg.reportOpenSessionMetadata(attachDetach.session.runId!, {
        sequence: 1,
        revision: 3,
        status: "open",
        inputCid: FAKE_BUNDLE_CID,
        dirty: true,
        changedFromInput: true,
      });
      reg.notifyPendingDraft(attachDetach.session.runId!, {
        baseCid: FAKE_BUNDLE_CID,
        draftCid: await fakeCid("draft-1"),
        remoteCid: FAKE_BUNDLE_CID,
        updatedAt: new Date(clock).toISOString(),
      });
      const dirtySnap = reg.snapshotSession(attachDetach.session.sessionId)!;
      expect(dirtySnap.dirty).toBe(true);
      expect(dirtySnap.pendingDraft).not.toBeNull();
      expect(dirtySnap.lifecycleTier).toBe("background_reclaimable");
      expect(dirtySnap.reclaimable).toBe(true);

      // 5. Legacy app without shutdown handler classifies as background_reclaimable
      const legacySess = await reg.openSession({
        target: FAKE_BUNDLE_CID,
        app: legacyAppCid,
        newSession: true,
      });
      reg.attachBrowserClient(legacySess.session.sessionId, "b-legacy");
      await reg.detachBrowserClient(legacySess.session.sessionId, "b-legacy");
      const legacySnap = reg.getSessionDetail(legacySess.session.sessionId)!;
      expect(legacySnap.lifecycleTier).toBe("background_reclaimable");
      expect(legacySnap.reclaimable).toBe(true);

      // 6. Disconnected owned & terminal sessions -> lifecycleTier = null, reclaimable = false
      await reg.disconnectSession(legacySess.session.sessionId, "lost pipe");
      const discSnap = reg.getSessionDetail(legacySess.session.sessionId)!;
      expect(discSnap.status).toBe("disconnected");
      expect(discSnap.lifecycleTier).toBeNull();
      expect(discSnap.reclaimable).toBe(false);

      await reg.closeSession({ sessionId: graceOpened.session.sessionId });
      const finSnap = reg.getSessionDetail(graceOpened.session.sessionId)!;
      expect(finSnap.status).toBe("finished");
      expect(finSnap.lifecycleTier).toBeNull();
      expect(finSnap.reclaimable).toBe(false);
    });
  },
);

describe(
  "TC-05: Per-session MCP viewport TTL sweep, passive non-refresh, and canonical foreground DFS",
  { tags: ["unit", "mock"] },
  () => {
    it("expires stale per-session viewports without refreshing on passive reads/waits and handles nested/cyclic embeds", async () => {
      const stateDir = await makeTempDir("tc05");
      let clock = 2_000_000;
      let pidSeq = 62000;
      const apps = new Map<number, ControlledApp>();

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 10,
        viewportIdleTtlMs: 300_000,
        now: () => clock,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () => {
          const app = new FakeDownstreamApp()
            .addTool({ name: "ping" })
            .addView({ uri: "ui://app/main", html: "<html>ok</html>" });
          return Promise.resolve(app.asClient());
        },
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const sharedVp = "mcp-session-shared";
      const sA = (
        await reg.openSession(
          { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
          sharedVp,
        )
      ).session;
      const sB = (
        await reg.openSession(
          { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
          sharedVp,
        )
      ).session;

      const initialActivityA = reg.getSessionDetail(
        sA.sessionId,
      )!.lastActivityAt;

      // Advance 200s: active interactions ONLY on B; passive/read-only ONLY on A
      clock += 200_000;
      await reg.viewSession(sB.sessionId, "ui://app/main", sharedVp);
      await reg.callTool(sB.sessionId, "ping", {}, { viewportId: sharedVp });
      await reg.fetchViewHtml(sB.sessionId, "ui://app/main", sharedVp);
      await reg.readSessionResource(sB.sessionId, "ui://app/main", sharedVp);

      // Passive wait + read-only inspections on A must NOT refresh A's viewport or lastActivityAt
      await reg.waitForSessionEvent(sA.sessionId, 999, 0);
      reg.listSessions();
      await reg.inspectSession(sA.sessionId);
      reg.snapshotSession(sA.sessionId);
      expect(reg.getSessionDetail(sA.sessionId)!.lastActivityAt).toBe(
        initialActivityA,
      );

      // Advance to t=+301s: A expires to detached; B stays active foreground
      clock += 101_000;
      const pruned = reg.pruneStaleViewportAttachments();
      expect(pruned.prunedViewports).toBe(1);
      expect(pruned.detachedSessions).toEqual([sA.sessionId]);

      const snapA = reg.getSessionDetail(sA.sessionId)!;
      const snapB = reg.getSessionDetail(sB.sessionId)!;
      expect(snapA.status).toBe("detached");
      expect(snapA.detachedAt).not.toBeNull();
      expect(snapA.attachedViewports).toEqual([]);
      expect(snapA.lifecycleTier).toBe("background_reclaimable");
      expect(snapB.status).toBe("active");
      expect(snapB.attachedViewports).toEqual([sharedVp]);
      expect(snapB.lifecycleTier).toBe("foreground");

      // Re-attach seamlessly on active callTool at t=+350s
      clock += 49_000;
      await reg.callTool(sA.sessionId, "ping", {}, { viewportId: sharedVp });
      const reattachedA = reg.getSessionDetail(sA.sessionId)!;
      expect(reattachedA.status).toBe("active");
      expect(reattachedA.attachedViewports).toEqual([sharedVp]);
      expect(reattachedA.lifecycleTier).toBe("foreground");

      // Browser SSE attach, activity touch, and disconnect cleanup
      reg.attachBrowserClient(sA.sessionId, "sse-1");
      await reg.onViewportDisconnected(sharedVp);
      expect(reg.isSessionEffectivelyForeground(sA.sessionId)).toBe(true);
      clock += 5_000;
      reg.touchSessionActivity(sA.sessionId);
      expect(reg.getSessionDetail(sA.sessionId)!.lastActivityAt).toBe(
        new Date(clock).toISOString(),
      );
      await reg.detachBrowserClient(sA.sessionId, "sse-1");
      expect(reg.getSessionDetail(sA.sessionId)!.status).toBe("detached");

      // Nested embed topologies + cycle safety
      const p1 = (
        await reg.openSession(
          { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
          "vp-p1",
        )
      ).session;
      const c1 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const p2 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const c2 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const p3 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const c3 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;

      // Expire launch grace for p2, p3, c1, c2, c3
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();

      reg.setSessionRetention(p2.sessionId, {
        reason: "parent retained work",
        owner: "operator",
      });

      // Attach embed entries directly on embed records to test pure DFS + cycle safety
      const recC1 = reg.getEmbedSessionRecord(c1.sessionId)!;
      const recC2 = reg.getEmbedSessionRecord(c2.sessionId)!;
      const recC3 = reg.getEmbedSessionRecord(c3.sessionId)!;
      recC1.embeddedViewports.set("emb-1", {
        parentSessionId: p1.sessionId,
      } as never);
      recC2.embeddedViewports.set("emb-2", {
        parentSessionId: p2.sessionId,
      } as never);
      recC3.embeddedViewports.set("emb-3", {
        parentSessionId: p3.sessionId,
      } as never);

      expect(reg.isSessionEffectivelyForeground(c1.sessionId)).toBe(true);
      expect(reg.classifySessionTier(c1.sessionId)).toBe("foreground");

      expect(reg.isSessionEffectivelyForeground(c2.sessionId)).toBe(false);
      expect(reg.classifySessionTier(c2.sessionId)).toBe("background_retained");

      expect(reg.isSessionEffectivelyForeground(c3.sessionId)).toBe(false);
      expect(reg.classifySessionTier(c3.sessionId)).toBe(
        "background_reclaimable",
      );

      // Mutual cycle X <-> Y (both detached, no clients) terminates safely returning false
      const recP3 = reg.getEmbedSessionRecord(p3.sessionId)!;
      recP3.embeddedViewports.set("emb-cycle", {
        parentSessionId: c3.sessionId,
      } as never);
      expect(reg.isSessionEffectivelyForeground(p3.sessionId)).toBe(false);
      expect(reg.isSessionEffectivelyForeground(c3.sessionId)).toBe(false);
      expect(reg.classifySessionTier(c3.sessionId)).toBe(
        "background_reclaimable",
      );
    });
  },
);

describe(
  "TC-06: IPC retention protocol, conditional capability, fallback dispatcher, TTL expiry, and singleton independence",
  { tags: ["unit", "mock"] },
  () => {
    it("conditionally advertises background-retention capability and executes full IPC set/renew/release/error roundtrip", async () => {
      const stateDir = await makeTempDir("tc06-ipc");
      let clock = 3_000_000;
      const apps = new Map<number, ControlledApp>();

      const reg = new SessionRegistry({
        stateDir,
        now: () => clock,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: 63001,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const opened = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
        })
      ).session;
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();

      // 1. CLI-origin / handler without retention does NOT advertise capability
      const cliHandler = new ContextHandler({
        store: {} as never,
        owner: {} as never,
        output: {} as never,
        appCid: FAKE_APP_CID,
      });
      expect(cliHandler.capabilities()).not.toContain(
        IPAB_BACKGROUND_RETENTION_CAPABILITY,
      );

      // 2. Old host without capability -> AppContext rejects fast with IpabAbiError("OPERATION_FAILED") without sending frame
      const oldHostTransport = new MockIpcPair();
      const oldServer = new ContextServer({
        child: oldHostTransport as unknown as ChildProcess,
        store: {} as never,
        owner: {} as never,
        output: {} as never,
        fatal: () => {
          throw new Error("fatal must not be called on capability check");
        },
        appCid: FAKE_APP_CID,
      });
      const oldClient = createContext(oldHostTransport.port());
      await oldClient.initialize();
      expect(
        oldClient.context.capabilities.has(
          IPAB_BACKGROUND_RETENTION_CAPABILITY,
        ),
      ).toBe(false);
      const sentBefore = oldHostTransport.sentToServer.length;
      await expect(
        oldClient.context.setBackgroundRetention({
          reason: "work",
          ttlMs: 5_000,
        }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
      await expect(
        oldClient.context.releaseBackgroundRetention(),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
      expect(oldHostTransport.sentToServer.length).toBe(sentBefore);
      oldClient.close();
      await oldServer.close();

      // 3. Daemon-managed ContextServer WITH session-bound retentionHandler advertises capability & works end-to-end
      const daemonTransport = new MockIpcPair();
      let fatalCalled = false;
      const daemonServer = new ContextServer({
        child: daemonTransport as unknown as ChildProcess,
        store: {} as never,
        owner: {} as never,
        output: {} as never,
        fatal: () => {
          fatalCalled = true;
        },
        appCid: FAKE_APP_CID,
        sessionId: opened.sessionId,
        retentionHandler: {
          set: (params) =>
            reg.setSessionRetention(opened.sessionId, {
              reason: params.reason,
              ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
              owner: "app",
            }).retention,
          release: () => {
            reg.releaseSessionRetention(opened.sessionId, {
              owner: "app",
            });
          },
        },
      });
      const client = createContext(daemonTransport.port());
      await client.initialize();
      expect(
        client.context.capabilities.has(IPAB_BACKGROUND_RETENTION_CAPABILITY),
      ).toBe(true);

      // Set lease
      const lease1: SessionBackgroundRetention =
        await client.context.setBackgroundRetention({
          reason: "Indexing workspace",
          ttlMs: 30_000,
        });
      expect(lease1.owner).toBe("app");
      expect(lease1.reason).toBe("Indexing workspace");
      expect(lease1.ttlMs).toBe(30_000);
      expect(reg.classifySessionTier(opened.sessionId)).toBe(
        "background_retained",
      );

      // Renew preserves grantedAt & updates reason/expiresAt
      clock += 5_000;
      const lease2 = await client.context.setBackgroundRetention({
        reason: "Indexing step 2",
        ttlMs: 60_000,
      });
      expect(lease2.grantedAt).toBe(lease1.grantedAt);
      expect(lease2.reason).toBe("Indexing step 2");
      expect(Date.parse(lease2.expiresAt)).toBe(clock + 60_000);

      // Raw forged sessionId is ignored; out-of-range ttlMs / blank reason returns VALIDATION_ERROR without fatal
      const rawResponses: RetentionResponseFrame[] = [];
      daemonTransport.client.on("message", (frame: unknown) => {
        if (
          frame &&
          typeof frame === "object" &&
          (frame as { kind?: string }).kind === "lifecycle.retention.response"
        ) {
          rawResponses.push(frame as RetentionResponseFrame);
        }
      });
      daemonTransport.emit("message", {
        version: 1,
        kind: "lifecycle.retention.set",
        requestId: "forged-1",
        sessionId: "other-session-id",
        reason: "forged check",
        ttlMs: 10_000,
      });
      daemonTransport.emit("message", {
        version: 1,
        kind: "lifecycle.retention.set",
        requestId: "bad-ttl",
        reason: "too short",
        ttlMs: 500,
      });
      daemonTransport.emit("message", {
        version: 1,
        kind: "lifecycle.retention.set",
        requestId: "bad-reason",
        reason: "   ",
        ttlMs: 5_000,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(fatalCalled).toBe(false);
      expect(rawResponses.find((r) => r.requestId === "forged-1")?.ok).toBe(
        true,
      );
      expect(rawResponses.find((r) => r.requestId === "bad-ttl")).toMatchObject(
        { ok: false, code: "VALIDATION_ERROR" },
      );
      expect(
        rawResponses.find((r) => r.requestId === "bad-reason"),
      ).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

      // Operator lease blocks app overwrite & release with RETENTION_OWNED_BY_OPERATOR
      reg.setSessionRetention(opened.sessionId, {
        reason: "operator pin",
        ttlSeconds: 600,
        owner: "operator",
      });
      await expect(
        client.context.setBackgroundRetention({
          reason: "app overwrite",
          ttlMs: 10_000,
        }),
      ).rejects.toMatchObject({ code: "RETENTION_OWNED_BY_OPERATOR" });
      await expect(
        client.context.releaseBackgroundRetention(),
      ).rejects.toMatchObject({ code: "RETENTION_OWNED_BY_OPERATOR" });

      // Operator releases -> App can set and release again
      reg.releaseSessionRetention(opened.sessionId, {
        owner: "operator",
      });
      await client.context.setBackgroundRetention({
        reason: "app final",
        ttlMs: 5_000,
      });
      await client.context.releaseBackgroundRetention();
      expect(reg.classifySessionTier(opened.sessionId)).toBe(
        "background_reclaimable",
      );

      // Lazy TTL expiry self-healing (advancing injected clock without timer firing)
      await client.context.setBackgroundRetention({
        reason: "short lease",
        ttlMs: 5_000,
      });
      expect(reg.classifySessionTier(opened.sessionId)).toBe(
        "background_retained",
      );
      clock += 5_001;
      expect(reg.classifySessionTier(opened.sessionId)).toBe(
        "background_reclaimable",
      );
      expect(
        reg.getSessionDetail(opened.sessionId)!.backgroundRetention,
      ).toBeNull();

      client.close();
      await daemonServer.close();
    });

    it("supports retention frames in startInProcessManagedApp fallback IPC dispatcher and keeps singleton orthogonal", async () => {
      const singletonCid = await fakeCid("singleton-app");
      const normalCid = await fakeCid("normal-app");

      // 1. Test startInProcessManagedApp fallback IPC dispatcher (runHost WITHOUT attachContextServer)
      const fakeChild = new EventEmitter() as EventEmitter & {
        pid: number;
        connected: boolean;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: EventEmitter;
        stderr: EventEmitter;
        sent: unknown[];
        send: (frame: unknown, cb?: (err: Error | null) => void) => boolean;
        kill: () => boolean;
      };
      fakeChild.pid = 63999;
      fakeChild.connected = true;
      fakeChild.exitCode = null;
      fakeChild.signalCode = null;
      fakeChild.stdout = new EventEmitter();
      fakeChild.stderr = new EventEmitter();
      fakeChild.sent = [];
      fakeChild.send = (frame, cb) => {
        fakeChild.sent.push(frame);
        cb?.(null);
        return true;
      };
      fakeChild.kill = () => true;

      let released = false;
      const fallbackHost: SessionRunHost = {
        prepareRun: () => Promise.reject(new Error("unused")),
        runIpc: (_runId, operation) => {
          if (operation === "handshake") {
            return Promise.resolve({
              abiVersion: IPAB_ABI_VERSION,
              appCid: FAKE_APP_CID,
              capabilities: ["vfs"],
            });
          }
          return Promise.resolve(null);
        },
        finishRun: () => Promise.resolve({ exitCode: 0, record: {} as never }),
        cancelRun: () => Promise.resolve({ exitCode: 1, record: {} as never }),
      };

      const managed = startInProcessManagedApp(
        fallbackHost,
        {
          runId: "run-fb-1",
          origin: "exec",
          appCid: FAKE_APP_CID,
          entryPath: "app.js",
          argv: [],
          supportedSchemas: [],
          logConfig: { enabled: false },
        },
        {
          sessionId: "run-fb-1",
          graceMs: 500,
          onDiagnostic: () => {},
          retentionHandler: {
            set: (params) => ({
              active: true,
              reason: params.reason,
              owner: "app",
              grantedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              expiresAt: new Date(
                Date.now() + (params.ttlMs ?? 5000),
              ).toISOString(),
              ttlMs: params.ttlMs ?? 5000,
            }),
            release: () => {
              released = true;
            },
          },
          spawnChild: () => fakeChild as unknown as ChildProcess,
        },
      );

      fakeChild.emit("message", {
        version: 1,
        kind: "rpc.request",
        id: 1,
        operation: "handshake",
        args: { clientAbiVersion: 1, clientCapabilities: [] },
      });
      fakeChild.emit("message", {
        version: 1,
        kind: "lifecycle.retention.set",
        requestId: "fb-set",
        reason: "fallback batch",
        ttlMs: 10_000,
      });
      fakeChild.emit("message", {
        version: 1,
        kind: "lifecycle.retention.release",
        requestId: "fb-rel",
      });
      await new Promise((r) => setTimeout(r, 25));

      const handshakeReply = fakeChild.sent.find(
        (f) => (f as { id?: number }).id === 1,
      ) as { result?: { capabilities?: string[] } } | undefined;
      expect(handshakeReply?.result?.capabilities).toContain(
        IPAB_BACKGROUND_RETENTION_CAPABILITY,
      );
      expect(
        fakeChild.sent.find(
          (f) => (f as { requestId?: string }).requestId === "fb-set",
        ),
      ).toMatchObject({ ok: true });
      expect(
        fakeChild.sent.find(
          (f) => (f as { requestId?: string }).requestId === "fb-rel",
        ),
      ).toMatchObject({ ok: true, retention: null });
      expect(released).toBe(true);
      fakeChild.emit("close", 0, null);
      await managed.exited;

      // 2. Singleton independence: singleton:true does NOT grant retention, retention does NOT make singleton
      let clock = 4_000_000;
      let pidSeq = 64000;
      const apps = new Map<number, ControlledApp>();
      const baseHost = new FakeSessionRunHost();
      const hostWithPolicy: SessionRunHost = {
        prepareRun: (p) => baseHost.prepareRun(p),
        runIpc: () => baseHost.runIpc(),
        finishRun: (r, p) => baseHost.finishRun(r, p),
        cancelRun: (r, p) => baseHost.cancelRun(r, p),
        readExecAppSessionPolicy: (cid) =>
          Promise.resolve(cid === singletonCid),
      };

      const reg = new SessionRegistry({
        stateDir: await makeTempDir("tc06-singleton"),
        now: () => clock,
        runHost: hostWithPolicy,
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const sSingle = (await reg.execSession({ app: singletonCid })).session;
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();
      expect(reg.classifySessionTier(sSingle.sessionId)).toBe(
        "background_reclaimable",
      );

      const sNorm1 = (await reg.execSession({ app: normalCid })).session;
      reg.setSessionRetention(sNorm1.sessionId, {
        reason: "retained non-singleton",
        owner: "operator",
      });
      const sNorm2 = (await reg.execSession({ app: normalCid })).session;
      expect(sNorm2.sessionId).not.toBe(sNorm1.sessionId);
    });
  },
);

describe(
  "TC-07: Operator retention override & idleTimeoutMs coordination (TC-19 intact)",
  { tags: ["unit", "mock"] },
  () => {
    async function setupIdleRejectionRegistry(prefix: string, pid: number) {
      const stateDir = await makeTempDir(prefix);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      vi.setSystemTime(new Date("2026-12-17T10:00:00.000Z"));

      const apps = new Map<number, ControlledApp>();
      let idleRequests = 0;
      let rejectedDiagnostics = 0;
      const rejectionResolvers = new Map<number, () => void>();
      const waitForRejection = (count: number) =>
        rejectedDiagnostics >= count
          ? Promise.resolve()
          : new Promise<void>((r) => {
              rejectionResolvers.set(count, r);
            });

      const reg = new SessionRegistry({
        stateDir,
        idleTimeoutMs: 60_000,
        shutdownNegotiationTimeoutMs: 500,
        graceMs: 500,
        runHost: createPreservingRunHost(),
        isProcessAlive: (p) => apps.get(p)?.alive ?? false,
        onDiagnostic: (text) => {
          if (text.includes("Idle timeout shutdown rejected by app")) {
            rejectedDiagnostics += 1;
            const resolve = rejectionResolvers.get(rejectedDiagnostics);
            if (resolve) {
              rejectionResolvers.delete(rejectedDiagnostics);
              resolve();
            }
          }
        },
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid,
            appCid: prepared.appCid,
            onShutdown: (params) => {
              if (params.reason === "idle_timeout") {
                idleRequests += 1;
              }
              return Promise.resolve({
                version: 1,
                kind: "lifecycle.shutdown.response",
                requestId: params.requestId,
                decision: "rejected",
                reason: "busy",
              });
            },
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const s = (
        await reg.openSession({ target: FAKE_BUNDLE_CID, app: FAKE_APP_CID })
      ).session;
      reg.attachBrowserClient(s.sessionId, "b-1");
      await reg.detachBrowserClient(s.sessionId, "b-1");
      expect(reg.getSessionDetail(s.sessionId)!.status).toBe("detached");

      return {
        reg,
        session: s,
        apps,
        getIdleRequests: () => idleRequests,
        waitForRejection,
      };
    }

    it("TC-07: pauses idleTimeoutMs while retained and resumes on release/expiry", async () => {
      const {
        reg,
        session: s,
        getIdleRequests,
        waitForRejection,
      } = await setupIdleRejectionRegistry("tc07", 65001);

      // At t=+30s grant app retention, then operator overrides it
      await vi.advanceTimersByTimeAsync(30_000);
      reg.setSessionRetention(s.sessionId, {
        reason: "app task",
        ttlMs: 300_000,
        owner: "app",
      });
      const overridden = reg.setSessionRetention(s.sessionId, {
        reason: "operator override",
        ttlSeconds: 300,
        owner: "operator",
      });
      expect(overridden.retention.owner).toBe("operator");
      expect(overridden.lifecycleTier).toBe("background_retained");

      // Advance 90s (total 120s > 60s idleTimeoutMs) -> ZERO idle_timeout requests
      await vi.advanceTimersByTimeAsync(90_000);
      expect(getIdleRequests()).toBe(0);

      // Operator releases -> re-arms full idleTimeoutMs (60s from release!)
      const rel = reg.releaseSessionRetention(s.sessionId, {
        owner: "operator",
      });
      expect(rel.released).toBe(true);
      expect(rel.lifecycleTier).toBe("background_reclaimable");

      // Wait full idleTimeoutMs -> fires idle_timeout
      const firstRejected = waitForRejection(1);
      await vi.advanceTimersByTimeAsync(60_001);
      await firstRejected;
      expect(reg.getSessionDetail(s.sessionId)!.status).toBe("detached");
      expect(getIdleRequests()).toBe(1);

      // Terminal & disconnected sessions reject retention
      await reg.disconnectSession(s.sessionId, "disconnected");
      expect(() =>
        reg.setSessionRetention(s.sessionId, {
          reason: "nope",
          owner: "operator",
        }),
      ).toThrow(/disconnected/i);
    });

    it("TC-19: preserves non-force-kill retry/backoff when shutdown is rejected", async () => {
      const {
        reg,
        session: s,
        apps,
        getIdleRequests,
        waitForRejection,
      } = await setupIdleRejectionRegistry("tc19", 65002);

      // Wait full idleTimeoutMs -> fires idle_timeout (rejected, NOT force killed!)
      const firstRejected = waitForRejection(1);
      await vi.advanceTimersByTimeAsync(60_001);
      await firstRejected;
      expect(reg.getSessionDetail(s.sessionId)!.status).toBe("detached");
      expect(getIdleRequests()).toBe(1);
      expect(apps.get(65002)!.killCalls).toEqual([]);
      expect(apps.get(65002)!.alive).toBe(true);

      // Wait 30s (< 60s backoff) -> no tight retry
      await vi.advanceTimersByTimeAsync(30_000);
      expect(getIdleRequests()).toBe(1);

      // Wait another 30s -> 2nd idle_timeout retry
      const secondRejected = waitForRejection(2);
      await vi.advanceTimersByTimeAsync(30_001);
      await secondRejected;
      expect(reg.getSessionDetail(s.sessionId)!.status).toBe("detached");
      expect(getIdleRequests()).toBe(2);
      expect(apps.get(65002)!.killCalls).toEqual([]);
      expect(apps.get(65002)!.alive).toBe(true);
    });
  },
);

describe(
  "TC-08: Quota reclamation across all 5 slot-consuming entrypoints & enriched MAX_SESSIONS_REACHED",
  { tags: ["unit", "mock"] },
  () => {
    it("reclaims highest-memory background_reclaimable session for all 5 entrypoints and reports blockedSummary when full", async () => {
      let clock = 5_000_000;
      const mib = 1024 * 1024;

      const runQuotaScenario = async (
        entrypoint:
          | "open"
          | "exec"
          | "embed"
          | "cli"
          | "cli-channel-new"
          | "cli-channel-reconnect",
      ) => {
        const stateDir = await makeTempDir(`tc08-${entrypoint}`);
        let pidSeq = 66000;
        const apps = new Map<number, ControlledApp>();
        const sampler = new InjectedMemorySampler(() => clock);
        const reg = new SessionRegistry({
          stateDir,
          maxSessions: 2,
          now: () => clock,
          memorySampler: sampler,
          runHost: new FakeSessionRunHost(),
          isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
          startManagedApp: (prepared) => {
            const ctrl = createControlledApp({
              pid: ++pidSeq,
              appCid: prepared.appCid,
            });
            apps.set(ctrl.pid, ctrl);
            return ctrl.managed;
          },
          createDownstreamClient: () =>
            Promise.resolve(new FakeDownstreamApp().asClient()),
          createDownstreamClientFromChannel: () =>
            Promise.resolve(new FakeDownstreamApp().asClient()),
        });
        await reg.init();
        cleanups.push(() => {
          reg.dispose();
          return Promise.resolve();
        });

        // Fill 2/2 slots with 2 detached background_reclaimable sessions (S_large = 300 MiB, S_small = 60 MiB)
        const sSmall = (
          await reg.openSession({
            target: FAKE_BUNDLE_CID,
            app: FAKE_APP_CID,
            newSession: true,
          })
        ).session;
        const sLarge = (
          await reg.openSession({
            target: FAKE_BUNDLE_CID,
            app: FAKE_APP_CID,
            newSession: true,
          })
        ).session;
        sampler.memoryByPid.set(sSmall.pid!, 60 * mib);
        sampler.memoryByPid.set(sLarge.pid!, 300 * mib);
        clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
        reg.pruneStaleViewportAttachments();

        if (entrypoint === "open") {
          const s3 = (
            await reg.openSession({
              target: FAKE_BUNDLE_CID,
              app: FAKE_APP_CID,
              newSession: true,
            })
          ).session;
          expect(s3.status).toBe("active");
        } else if (entrypoint === "exec") {
          const s3 = (await reg.execSession({ app: FAKE_APP_CID })).session;
          expect(s3.status).toBe("active");
        } else if (entrypoint === "embed") {
          const childId = await reg.spawnOpenTargetForEmbed(
            {
              kind: "target",
              target: FAKE_BUNDLE_CID,
              swarm: null,
              appCid: FAKE_APP_CID,
              viewUri: null,
              readOnly: false,
              newSession: true,
            },
            null,
            sSmall.sessionId,
          );
          expect(reg.getSessionDetail(childId)!.status).toBe("active");
        } else if (entrypoint === "cli") {
          const cli = await reg.registerCliSession({
            mode: "exec",
            appCid: FAKE_APP_CID,
            pid: 77001,
          });
          expect(cli.origin).toBe("cli");
        } else if (entrypoint === "cli-channel-new") {
          const ch = createFakeChannelEndpoint();
          const res = await reg.registerCliChannelSession({
            mode: "open",
            runId: randomUUID(),
            channelEndpoint: ch,
            appCid: FAKE_APP_CID,
            pid: 77002,
          });
          expect(res.session.status).toBe("active");
        } else {
          // Pre-create an unowned disconnected CLI session (does NOT consume slot), then reconnect!
          const reconnectRunId = randomUUID();
          const ch1 = createFakeChannelEndpoint();
          // Temporarily close sSmall, register CLI, disconnect & mark unowned via restart-like state, re-open sSmall
          await reg.closeSession({ sessionId: sSmall.sessionId });
          await reg.registerCliChannelSession({
            mode: "open",
            runId: reconnectRunId,
            channelEndpoint: ch1,
            appCid: FAKE_APP_CID,
            pid: 77003,
          });
          await reg.disconnectSession(reconnectRunId, "lost");
          // Simulate unowned disconnected (owned=false) so it does not consume slot
          const rawMap = (
            reg as unknown as { sessions: Map<string, { owned?: boolean }> }
          ).sessions;
          rawMap.get(reconnectRunId)!.owned = false;
          const sSmall2 = (
            await reg.openSession({
              target: FAKE_BUNDLE_CID,
              app: FAKE_APP_CID,
              newSession: true,
            })
          ).session;
          sampler.memoryByPid.set(sSmall2.pid!, 60 * mib);
          clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
          reg.pruneStaleViewportAttachments();

          const ch2 = createFakeChannelEndpoint();
          const reconnected = await reg.registerCliChannelSession({
            mode: "open",
            runId: reconnectRunId,
            channelEndpoint: ch2,
            appCid: FAKE_APP_CID,
            pid: 77003,
          });
          expect(reconnected.session.status).toBe("active");
        }

        // Highest-memory session (sLarge) MUST be the one reclaimed!
        expect(reg.getSessionDetail(sLarge.sessionId)!.status).toBe("finished");
        expect(reg.getSessionDetail(sLarge.sessionId)!.reason?.code).toBe(
          "resource_pressure",
        );
      };

      await runQuotaScenario("open");
      await runQuotaScenario("exec");
      await runQuotaScenario("embed");
      await runQuotaScenario("cli");
      await runQuotaScenario("cli-channel-new");
      await runQuotaScenario("cli-channel-reconnect");

      // All slots protected -> enriched MAX_SESSIONS_REACHED with blockedSummary
      const stateDir = await makeTempDir("tc08-blocked");
      let pidSeq = 67000;
      const apps = new Map<number, ControlledApp>();
      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 4,
        now: () => clock,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const sFg = (
        await reg.openSession(
          { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
          "vp-fg",
        )
      ).session;
      const sRet = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const sDisc = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      await reg.registerCliSession({
        mode: "exec",
        appCid: FAKE_APP_CID,
        pid: 88001,
      });

      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();
      reg.setSessionRetention(sRet.sessionId, {
        reason: "keep",
        owner: "operator",
      });
      await reg.disconnectSession(sDisc.sessionId, "pipe lost");

      let caught: unknown;
      try {
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SessionRegistryError);
      const regErr = caught as SessionRegistryError;
      expect(regErr.code).toBe("MAX_SESSIONS_REACHED");
      expect(regErr.message).toContain("session_list");
      expect(regErr.message).toContain("session_close");
      expect(regErr.message).toContain("session_retention_set");
      expect(regErr.details).toMatchObject({
        maxSessions: 4,
        activeCount: 4,
        reclaimAttempted: true,
        reclaimedCount: 0,
        blockedSummary: {
          foreground: 1,
          backgroundRetained: 1,
          cliOrigin: 1,
          starting: 0,
          closing: 0,
          disconnectedOwned: 1,
        },
      });
      // None of the protected sessions were killed
      expect(reg.getSessionDetail(sFg.sessionId)!.status).toBe("active");
      expect(reg.getSessionDetail(sRet.sessionId)!.status).toBe("detached");

      // shuttingDown -> DAEMON_SHUTTING_DOWN
      await reg.shutdown({ force: true });
      await expect(
        reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        }),
      ).rejects.toMatchObject({ code: "DAEMON_SHUTTING_DOWN" });
    });
  },
);

describe(
  "TC-09: Canonical Console 1 reserved management slot & full-quota read/control availability",
  { tags: ["unit", "mock"] },
  () => {
    it("reserves at most 1 management slot for configured Console (even if maxManaged lowered) and blocks non-console or 2nd non-singleton Console", async () => {
      const stateDir = await makeTempDir("tc09");
      const consoleCid = await fakeCid("canonical-console");
      const otherAppCid = await fakeCid("other-normal-app");
      const clock = 6_000_000;
      let pidSeq = 68000;
      let maxManaged = 2;
      let consoleIsSingleton = false;
      const apps = new Map<number, ControlledApp>();

      const baseHost = createPreservingRunHost();
      const host = createPreservingRunHost({
        resolveExecAppReference: ({ app }) =>
          Promise.resolve(
            app === "console" || app === "ipab://local/ipab/apps/console"
              ? consoleCid
              : app,
          ),
        prepareRun: (p) => {
          const resolvedCid =
            p.appCid === "console" ||
            p.appCid === "ipab://local/ipab/apps/console"
              ? consoleCid
              : p.appCid;
          return baseHost.prepareRun({
            ...p,
            ...(resolvedCid !== undefined ? { appCid: resolvedCid } : {}),
          });
        },
        readExecAppSessionPolicy: (cid) =>
          Promise.resolve(cid === consoleCid && consoleIsSingleton),
      });

      const reg = new SessionRegistry({
        stateDir,
        now: () => clock,
        getConfiguredConsoleCid: () => consoleCid,
        getSessionPolicyConfig: () => ({
          ...DEFAULT_SESSION_POLICY_CONFIG,
          maxManaged,
        }),
        runHost: host,
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      // Fill 2/2 normal slots with foreground normal apps
      const n1 = (
        await reg.openSession(
          { target: FAKE_BUNDLE_CID, app: otherAppCid, newSession: true },
          "vp-1",
        )
      ).session;
      await reg.openSession(
        { target: FAKE_BUNDLE_CID, app: otherAppCid, newSession: true },
        "vp-2",
      );

      // Non-console app MUST be blocked
      await expect(reg.execSession({ app: otherAppCid })).rejects.toMatchObject(
        { code: "MAX_SESSIONS_REACHED" },
      );

      // Legacy builtin://console URI MUST be rejected with INVALID_BUILTIN_URI
      await expect(
        reg.execSession({ app: "builtin://console" }),
      ).rejects.toMatchObject({ code: "INVALID_BUILTIN_URI" });

      // 1. Bare "console" App name succeeds via 1 reserved management slot
      const c1 = (await reg.execSession({ app: "console" })).session;
      expect(c1.status).toBe("active");

      // 2. Second non-singleton legacy Console MUST go through normal quota -> blocked!
      await expect(reg.execSession({ app: consoleCid })).rejects.toMatchObject({
        code: "MAX_SESSIONS_REACHED",
      });

      // Close c1, then test ipfs://<CID> AND lowered maxManaged=1 (< 2 normal slots!)
      await reg.closeSession({ sessionId: c1.sessionId });
      maxManaged = 1;
      const c2 = (await reg.execSession({ app: `ipfs://${consoleCid}` }))
        .session;
      expect(c2.status).toBe("active");

      // Singleton Console reuse consumes 0 new slots
      consoleIsSingleton = true;
      const c2Reused = await reg.execSession({ app: consoleCid });
      expect(c2Reused.reused).toBe(true);
      expect(c2Reused.session.sessionId).toBe(c2.sessionId);

      // Read-only & control operations succeed when normal quota is full
      expect(reg.listSessions().length).toBeGreaterThanOrEqual(3);
      expect((await reg.inspectSession(n1.sessionId)).session.sessionId).toBe(
        n1.sessionId,
      );
      const snap = await reg.getPressureSnapshot();
      expect(snap.consoleReservedActive).toBe(true);
      expect(snap.normalActiveSlots).toBe(2);
      expect(snap.maxSessions).toBe(1);
    });
  },
);

describe(
  "TC-10: Opt-in memory pressure monitor, hysteresis, cooldown, 2/cycle budget, and reclaimRetainedOnCritical",
  { tags: ["unit", "mock"] },
  () => {
    it("remains normal when opt-in thresholds are null, transitions hysteresis states, respects cooldown & 2/cycle budget, and enforces reclaimRetainedOnCritical", async () => {
      const stateDir = await makeTempDir("tc10");
      let clock = 7_000_000;
      let pidSeq = 69000;
      const mib = 1024 * 1024;
      const apps = new Map<number, ControlledApp>();
      const sampler = new InjectedMemorySampler(() => clock);
      let policy: SessionPolicyConfig = { ...DEFAULT_SESSION_POLICY_CONFIG };

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 10,
        now: () => clock,
        memorySampler: sampler,
        getSessionPolicyConfig: () => policy,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      // Launch 1 foreground + 2 background_retained + 4 background_reclaimable
      const sFg = (
        await reg.openSession(
          { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
          "vp-fg",
        )
      ).session;
      const sRet1 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const sRet2 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const bg: string[] = [];
      const bgPids: number[] = [];
      for (let i = 0; i < 4; i++) {
        const s = (
          await reg.openSession({
            target: FAKE_BUNDLE_CID,
            app: FAKE_APP_CID,
            newSession: true,
          })
        ).session;
        bg.push(s.sessionId);
        bgPids.push(s.pid!);
      }

      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();
      reg.setSessionRetention(sRet1.sessionId, {
        reason: "ret 1",
        owner: "operator",
      });
      reg.setSessionRetention(sRet2.sessionId, {
        reason: "ret 2",
        owner: "operator",
      });

      // Assign distinct memory: bg[0]=400M, bg[1]=300M, bg[2]=200M, bg[3]=100M, ret1=500M, ret2=200M, fg=500M
      sampler.memoryByPid.set(sFg.pid!, 500 * mib);
      sampler.memoryByPid.set(sRet1.pid!, 500 * mib);
      sampler.memoryByPid.set(sRet2.pid!, 200 * mib);
      sampler.memoryByPid.set(bgPids[0]!, 400 * mib);
      sampler.memoryByPid.set(bgPids[1]!, 300 * mib);
      sampler.memoryByPid.set(bgPids[2]!, 200 * mib);
      sampler.memoryByPid.set(bgPids[3]!, 100 * mib);
      sampler.host = {
        totalBytes: 16 * 1024 ** 3,
        availableBytes: 300 * mib,
        usedPercent: 98,
        sampledAt: new Date(clock).toISOString(),
        source: "os",
      };

      // 1. Default opt-in null thresholds -> state normal, 0 reclaims!
      const optInCycle = await reg.runMemoryPressureCycle();
      expect(optInCycle.state).toBe("normal");
      expect(optInCycle.reclaimed).toHaveLength(0);

      // Unavailable host with null memoryLimitMb -> normal
      sampler.host = {
        totalBytes: null,
        availableBytes: null,
        usedPercent: null,
        sampledAt: new Date(clock).toISOString(),
        source: "unavailable",
      };
      expect((await reg.runMemoryPressureCycle()).state).toBe("normal");

      // 2. Enable budget memoryLimitMb=1500 (managed total = 2200 MiB >= 1500*1.15=1725 -> critical)
      // Cycle 1 reclaims at most MAX_RECLAIM_PER_CYCLE=2 largest background_reclaimable (bg[0] 400M, bg[1] 300M)
      policy = {
        ...DEFAULT_SESSION_POLICY_CONFIG,
        memoryLimitMb: 1500,
        reclaimRetainedOnCritical: false,
      };
      const cycle1 = await reg.runMemoryPressureCycle();
      expect(cycle1.reclaimed.map((r) => r.sessionId)).toEqual([bg[0], bg[1]]);

      // 3. Cooldown: 10s later -> skipped!
      clock += 10_000;
      const cooled = await reg.runMemoryPressureCycle();
      expect(cooled.skipped).toBe(true);
      expect(cooled.reclaimed).toHaveLength(0);

      // 4. After 31s cooldown -> reclaims remaining bg[2] (200M) and bg[3] (100M); stops before touching retained
      // Note: total remaining before cycle2 is 500+500+200+200+100 = 1500 MiB (high), after reclaiming bg[2] -> 1300 MiB (still >= 1275), after bg[3] -> 1200 MiB (< 1275 -> normal!)
      clock += DEFAULT_RECLAIM_COOLDOWN_MS - 9_000;
      const cycle2 = await reg.runMemoryPressureCycle();
      expect(cycle2.skipped).toBe(false);
      expect(cycle2.reclaimed.map((r) => r.sessionId)).toEqual([bg[2], bg[3]]);
      expect(cycle2.state).toBe("normal");

      // 5. Critical with 0 background_reclaimable: reclaimRetainedOnCritical=false protects retained
      policy = {
        ...DEFAULT_SESSION_POLICY_CONFIG,
        memoryLimitMb: 1000, // remaining = 1200 MiB >= 1150 -> critical
        reclaimRetainedOnCritical: false,
      };
      clock += DEFAULT_RECLAIM_COOLDOWN_MS + 1_000;
      const critBlocked = await reg.runMemoryPressureCycle();
      expect(critBlocked.state).toBe("critical");
      expect(critBlocked.reclaimed).toHaveLength(0);
      expect(reg.getSessionDetail(sRet1.sessionId)!.status).toBe("detached");

      // 6. Enable reclaimRetainedOnCritical=true -> reclaims at most 1 background_retained (sRet1 500M), NEVER foreground!
      policy = {
        ...policy,
        reclaimRetainedOnCritical: true,
      };
      const critAllowed = await reg.runMemoryPressureCycle();
      expect(critAllowed.reclaimed).toHaveLength(1);
      expect(critAllowed.reclaimed[0]!.sessionId).toBe(sRet1.sessionId);
      expect(reg.getSessionDetail(sRet1.sessionId)!.status).toBe("finished");
      expect(reg.getSessionDetail(sRet2.sessionId)!.status).toBe("detached");
      expect(reg.getSessionDetail(sFg.sessionId)!.status).toBe("active");

      // 7. Early stop within cycle when 1st reclaim drops pressure to normal
      const early1 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const early2 = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      clock += DEFAULT_RECLAIM_COOLDOWN_MS + DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();
      sampler.memoryByPid.set(early1.pid!, 600 * mib);
      sampler.memoryByPid.set(early2.pid!, 100 * mib);
      // Total = fg(500) + ret2(200) + early1(600) + early2(100) = 1400M; limit=1000M (exitHigh=850M)
      // Reclaiming early1 drops to 800M (< 850M -> normal), so early2 MUST NOT be reclaimed!
      const earlyCycle = await reg.runMemoryPressureCycle();
      expect(earlyCycle.reclaimed.map((r) => r.sessionId)).toEqual([
        early1.sessionId,
      ]);
      expect(reg.getSessionDetail(early2.sessionId)!.status).toBe("detached");
    });
  },
);

describe(
  "TC-11: Bounded negotiation -> controlled force-kill escalation, uncertain exit, and user_close isolation",
  { tags: ["unit", "mock"] },
  () => {
    it("handles graceful, rejected, timed_out, legacy unhandled, uncertain unverified kill, and user_close isolation cleanly", async () => {
      const stateDir = await makeTempDir("tc11");
      let clock = 8_000_000;
      const apps = new Map<number, ControlledApp>();
      const downstreamCalls: string[] = [];

      const cidGraceful = await fakeCid("app-graceful");
      const cidReject = await fakeCid("app-reject");
      const cidTimeout = await fakeCid("app-timeout");
      const cidLegacy = await fakeCid("app-legacy");
      const cidUncertain = await fakeCid("app-uncertain");

      let pidSeq = 70000;
      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 10,
        now: () => clock,
        getSessionPolicyConfig: () => ({
          ...DEFAULT_SESSION_POLICY_CONFIG,
          maxManaged: 10,
          reclaimNegotiationTimeoutMs: 50,
          reclaimExitGraceMs: 50,
        }),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const pid = ++pidSeq;
          let ctrl: ControlledApp;
          if (prepared.appCid === cidGraceful) {
            ctrl = createControlledApp({
              pid,
              appCid: cidGraceful,
              onShutdown: (params, c) => {
                c.exit({
                  code: 0,
                  exitCode: 0,
                  outputCid: FAKE_BUNDLE_CID,
                });
                return Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "accepted",
                });
              },
            });
          } else if (prepared.appCid === cidReject) {
            ctrl = createControlledApp({
              pid,
              appCid: cidReject,
              onShutdown: (params) =>
                Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "rejected",
                  reason: "busy writing",
                  code: "BUSY",
                }),
            });
          } else if (prepared.appCid === cidTimeout) {
            ctrl = createControlledApp({
              pid,
              appCid: cidTimeout,
              onShutdown: () => new Promise(() => {}), // never responds
            });
          } else if (prepared.appCid === cidLegacy) {
            ctrl = createControlledApp({
              pid,
              appCid: cidLegacy,
              hasActivatedOpenSession: true,
              omitRequestShutdown: true,
            });
          } else {
            // Uncertain: kill does NOT make PID dead!
            ctrl = createControlledApp({
              pid,
              appCid: cidUncertain,
              onShutdown: (params) =>
                Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "rejected",
                  reason: "stuck",
                }),
              onKill: async () => {
                // Deliberately keep ctrl.alive === true!
              },
            });
          }
          apps.set(pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () => {
          const app = new FakeDownstreamApp().addTool({
            name: "save",
            handler: () => {
              downstreamCalls.push("save");
              return { content: [] };
            },
          });
          return Promise.resolve(app.asClient());
        },
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const openDetached = async (appCid: string) => {
        const s = (
          await reg.openSession({
            target: FAKE_BUNDLE_CID,
            app: appCid,
            newSession: true,
          })
        ).session;
        reg.notifyPendingDraft(s.runId!, {
          baseCid: FAKE_BUNDLE_CID,
          draftCid: await fakeCid(`draft-${s.sessionId}`),
          remoteCid: FAKE_BUNDLE_CID,
          updatedAt: new Date(clock).toISOString(),
        });
        clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
        reg.pruneStaleViewportAttachments();
        return s;
      };

      // 1. Graceful exit under resource_pressure
      const sGrace = await openDetached(cidGraceful);
      const rGrace = await reg.reclaimSession(sGrace.sessionId, {
        trigger: "quota",
      });
      expect(rGrace.outcome).toBe("graceful");
      const snapGrace = reg.snapshotSession(sGrace.sessionId)!;
      expect(snapGrace.status).toBe("finished");
      expect(snapGrace.reason?.code).toBe("resource_pressure");
      expect(snapGrace.outputCid).toBe(FAKE_BUNDLE_CID);

      // 2. Rejected -> force-killed with resource_pressure_killed, pendingDraft preserved
      const sRej = await openDetached(cidReject);
      const rRej = await reg.reclaimSession(sRej.sessionId, {
        trigger: "quota",
      });
      expect(rRej.outcome).toBe("force_killed");
      const snapRej = reg.snapshotSession(sRej.sessionId)!;
      expect(snapRej.status).toBe("interrupted");
      expect(snapRej.reason?.code).toBe("resource_pressure_killed");
      expect(snapRej.reason?.source).toBe("daemon");
      expect(snapRej.saved).toBe(false);
      expect(snapRej.outputCid).toBeNull();
      expect(snapRej.error).toContain("busy writing");
      expect(snapRej.pendingDraft).not.toBeNull();

      // 3. Timed out -> force-killed
      const sTo = await openDetached(cidTimeout);
      const rTo = await reg.reclaimSession(sTo.sessionId, {
        trigger: "memory_pressure",
      });
      expect(rTo.outcome).toBe("force_killed");
      expect(reg.getSessionDetail(sTo.sessionId)!.reason?.code).toBe(
        "resource_pressure_killed",
      );

      // 4. Legacy unhandled -> force-killed with LEGACY_APP_NO_SHUTDOWN_HANDLER migration hint
      const sLeg = await openDetached(cidLegacy);
      const rLeg = await reg.reclaimSession(sLeg.sessionId, {
        trigger: "quota",
      });
      expect(rLeg.outcome).toBe("force_killed");
      expect(reg.getSessionDetail(sLeg.sessionId)!.error).toContain(
        "LEGACY_APP_NO_SHUTDOWN_HANDLER",
      );

      // 5. Uncertain unverified exit -> stays non-terminal slot-consuming, later exit still attributes resource_pressure_killed
      const sUnc = await openDetached(cidUncertain);
      const rUnc = await reg.reclaimSession(sUnc.sessionId, {
        trigger: "quota",
      });
      expect(rUnc.outcome).toBe("uncertain");
      const uncSnap = reg.snapshotSession(sUnc.sessionId)!;
      expect(uncSnap.status).toBe("disconnected");
      expect(uncSnap.processAlive).toBe(true);
      // When process actually exits later, pendingKillReasonCode attributes honestly!
      apps
        .get(sUnc.pid!)!
        .exit({ code: null, signal: "SIGKILL", exitCode: 137 });
      await new Promise((r) => setTimeout(r, 15));
      const uncAfterExit = reg.snapshotSession(sUnc.sessionId)!;
      expect(uncAfterExit.status).toBe("interrupted");
      expect(uncAfterExit.reason?.code).toBe("resource_pressure_killed");

      // 6. Zero implicit business save calls during all reclaims
      expect(downstreamCalls).toEqual([]);

      // 7. user_close NEVER escalates to force kill!
      const sUserReject = await openDetached(cidReject);
      const userCloseRes = await reg.closeSession({
        sessionId: sUserReject.sessionId,
      });
      expect(userCloseRes.negotiation.outcome).toBe("rejected");
      expect(apps.get(sUserReject.pid!)!.killCalls).toEqual([]);
      expect(apps.get(sUserReject.pid!)!.alive).toBe(true);

      const userVerified = await reg.closeSessionVerified({
        sessionId: sUserReject.sessionId,
        action: "close",
      });
      expect(userVerified.status).toBe("rejected");
      expect(apps.get(sUserReject.pid!)!.killCalls).toEqual([]);

      // Recent reclaims ring buffer recorded all 5 reclaim events
      expect(reg.getRecentReclaims().length).toBeGreaterThanOrEqual(5);
    });
  },
);

describe(
  "TC-12: Two-phase deadlock-free concurrency, atomic coalescing, lifecycleEpoch preemption & embed cascade",
  { tags: ["unit", "mock"] },
  () => {
    it("coalesces concurrent open/singleton launches before async reclaim, preempts kill on reattach/retain/user_close, and cascades embeds safely", async () => {
      const stateDir = await makeTempDir("tc12");
      let clock = 9_000_000;
      let pidSeq = 71000;
      const apps = new Map<number, ControlledApp>();
      const releasedScopes: string[] = [];
      const singletonCid = await fakeCid("tc12-singleton");
      const targetCid = await fakeCid("tc12-target");

      const pendingShutdownResolvers = new Map<
        number,
        (frame: ShutdownResponseFrame) => void
      >();

      const host = createPreservingRunHost({
        resolveOpenTarget: (p) =>
          Promise.resolve({
            reuseKey: `${p.target}::${p.appCid ?? FAKE_APP_CID}`,
            kind: "cid",
            targetLabel: p.target,
            normalizedTarget: p.target,
            bundleCid: p.target,
            appCid: p.appCid ?? FAKE_APP_CID,
            swarmUrl: null,
            openTarget: null,
          }),
        readExecAppSessionPolicy: (cid) =>
          Promise.resolve(cid === singletonCid),
      });

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 2,
        now: () => clock,
        memorySampler: new InjectedMemorySampler(() => clock),
        runHost: host,
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        onSessionScopeReleased: (sessionId) => {
          releasedScopes.push(sessionId);
        },
        startManagedApp: (prepared) => {
          const pid = ++pidSeq;
          const ctrl = createControlledApp({
            pid,
            appCid: prepared.appCid,
            onShutdown: (params) =>
              new Promise<ShutdownResponseFrame>((resolve) => {
                pendingShutdownResolvers.set(pid, resolve);
                // Store requestId on closure via wrapper if needed
                void params;
              }),
          });
          apps.set(pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      // --- Part 1: Atomic in-flight coalescing on full quota ---
      const victim = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const fgKeeper = (
        await reg.openSession(
          { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
          "vp-keep",
        )
      ).session;
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();

      // Launch 3 concurrent openSessions for the same targetCid while quota is full!
      const p1 = reg.openSession({ target: targetCid, app: FAKE_APP_CID });
      const p2 = reg.openSession({ target: targetCid, app: FAKE_APP_CID });
      const p3 = reg.openSession({ target: targetCid, app: FAKE_APP_CID });
      await new Promise((r) => setTimeout(r, 20));
      // Resolve victim's shutdown gracefully
      const vCtrl = apps.get(victim.pid!)!;
      vCtrl.exit({ code: 0, exitCode: 0 });
      pendingShutdownResolvers.get(victim.pid!)?.({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: vCtrl.shutdownCalls[0]!.requestId,
        decision: "accepted",
      });
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1.session.sessionId).toBe(r2.session.sessionId);
      expect(r1.session.sessionId).toBe(r3.session.sessionId);
      expect(vCtrl.shutdownCalls.length).toBe(1);

      // Coalesce 3 concurrent singleton execSessions while full!
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();
      const s1 = reg.execSession({ app: singletonCid });
      const s2 = reg.execSession({ app: singletonCid });
      const s3 = reg.execSession({ app: singletonCid });
      await new Promise((r) => setTimeout(r, 20));
      const r1Ctrl = apps.get(r1.session.pid!)!;
      r1Ctrl.exit({ code: 0, exitCode: 0 });
      pendingShutdownResolvers.get(r1.session.pid!)?.({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: r1Ctrl.shutdownCalls[0]!.requestId,
        decision: "accepted",
      });
      const [e1, e2, e3] = await Promise.all([s1, s2, s3]);
      expect(e1.session.sessionId).toBe(e2.session.sessionId);
      expect(e1.session.sessionId).toBe(e3.session.sessionId);

      // Clean up fgKeeper & singleton for Part 2
      apps.get(fgKeeper.pid!)!.exit();
      apps.get(e1.session.pid!)!.exit();
      await new Promise((r) => setTimeout(r, 15));

      // --- Part 2: Pre-kill atomic guards: reattached, retained, user_close ---
      const stateDir2 = await makeTempDir("tc12-guards");
      const apps2 = new Map<number, ControlledApp>();
      const resolvers2 = new Map<
        number,
        (frame: ShutdownResponseFrame) => void
      >();
      const reg2 = new SessionRegistry({
        stateDir: stateDir2,
        maxSessions: 10,
        now: () => clock,
        memorySampler: new InjectedMemorySampler(() => clock),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => apps2.get(pid)?.alive ?? false,
        onSessionScopeReleased: (id) => releasedScopes.push(id),
        startManagedApp: (prepared) => {
          const pid = ++pidSeq;
          const ctrl = createControlledApp({
            pid,
            appCid: prepared.appCid,
            onShutdown: () =>
              new Promise<ShutdownResponseFrame>((resolve) => {
                resolvers2.set(pid, resolve);
              }),
          });
          apps2.set(pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg2.init();
      cleanups.push(() => {
        reg2.dispose();
        return Promise.resolve();
      });

      const vA = (
        await reg2.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const vB = (
        await reg2.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      const vC = (
        await reg2.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg2.pruneStaleViewportAttachments();

      const recA = reg2.reclaimSession(vA.sessionId, { trigger: "quota" });
      const recB = reg2.reclaimSession(vB.sessionId, { trigger: "quota" });
      const recC = reg2.reclaimSession(vC.sessionId, { trigger: "quota" });
      await new Promise((r) => setTimeout(r, 20));

      // Inject concurrent events while negotiations are pending
      reg2.attachBrowserClient(vA.sessionId, "reattach-browser");
      reg2.setSessionRetention(vB.sessionId, {
        reason: "new retention during negotiation",
        owner: "operator",
      });
      const userCloseC = reg2.closeSession({ sessionId: vC.sessionId });

      // All 3 apps reject shutdown
      for (const s of [vA, vB, vC]) {
        const c = apps2.get(s.pid!)!;
        resolvers2.get(s.pid!)!({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: c.shutdownCalls[0]!.requestId,
          decision: "rejected",
          reason: "busy",
        });
      }

      const [resA, resB, resC, ucRes] = await Promise.all([
        recA,
        recB,
        recC,
        userCloseC,
      ]);
      expect(resA.outcome).toBe("aborted_reattached");
      expect(resB.outcome).toBe("aborted_retained");
      expect(resC.outcome).toBe("aborted_user_close");
      expect(ucRes.negotiation.outcome).toBe("rejected");

      // All 3 processes remain alive and NEVER killed!
      for (const s of [vA, vB, vC]) {
        expect(apps2.get(s.pid!)!.alive).toBe(true);
        expect(apps2.get(s.pid!)!.killCalls).toEqual([]);
      }

      // --- Part 3: Embed cascade on force-kill (ephemeral child cleaned up, external child NOT killed) ---
      const parentAppCid = await fakeCid("tc12-parent-app");
      const extChildAppCid = await fakeCid("tc12-ext-child-app");
      const ephChildAppCid = await fakeCid("tc12-eph-child-app");
      const parentP = (
        await reg2.openSession({
          target: FAKE_BUNDLE_CID,
          app: parentAppCid,
          newSession: true,
        })
      ).session;
      const childExt = (
        await reg2.openSession({
          target: FAKE_BUNDLE_CID,
          app: extChildAppCid,
          newSession: true,
        })
      ).session;
      const childEph = (
        await reg2.openSession({
          target: FAKE_BUNDLE_CID,
          app: ephChildAppCid,
          newSession: true,
        })
      ).session;
      reg2.setSessionEphemeralLifecycle(childEph.sessionId, {
        kind: "ephemeral-active",
        ownerSessionId: parentP.sessionId,
      });

      // Attach both children to parentP via embedManager
      const hExt = await reg2.embedManager.openEmbed(
        parentP.sessionId,
        { kind: "session", sessionId: childExt.sessionId },
        { kind: "privileged-console" },
      );
      const hEph = await reg2.embedManager.openEmbed(
        parentP.sessionId,
        { kind: "session", sessionId: childEph.sessionId },
        { kind: "privileged-console" },
      );

      // Expire launch grace for parentP -> parentP & children become background_reclaimable
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg2.pruneStaleViewportAttachments();

      const recParent = reg2.reclaimSession(parentP.sessionId, {
        trigger: "quota",
      });
      await new Promise((r) => setTimeout(r, 20));
      // Parent rejects shutdown -> force-kill cascade runs!
      const pCtrl = apps2.get(parentP.pid!)!;
      resolvers2.get(parentP.pid!)!({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: pCtrl.shutdownCalls[0]!.requestId,
        decision: "rejected",
        reason: "parent busy",
      });
      // Ephemeral child rejects embed_parent_cleanup -> becomes detached background_reclaimable (NOT force-killed)
      await new Promise((r) => setTimeout(r, 30));
      const ephCtrl = apps2.get(childEph.pid!)!;
      if (resolvers2.has(childEph.pid!) && ephCtrl.shutdownCalls.length > 0) {
        resolvers2.get(childEph.pid!)!({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: ephCtrl.shutdownCalls[0]!.requestId,
          decision: "rejected",
          reason: "child dirty",
        });
      }

      const parentRes = await recParent;
      expect(parentRes.outcome).toBe("force_killed");
      expect(reg2.embedManager.getAttachment(hExt.embedId)).toBeUndefined();
      expect(reg2.embedManager.getAttachment(hEph.embedId)).toBeUndefined();
      // External child MUST remain alive and NOT killed!
      expect(apps2.get(childExt.pid!)!.alive).toBe(true);
      expect(apps2.get(childExt.pid!)!.killCalls).toEqual([]);
      // Parent scope released
      expect(releasedScopes).toContain(parentP.sessionId);

      // Single-flight memoryPressureCycleRunning skips concurrent re-entry
      const m1 = reg2.runMemoryPressureCycle();
      const m2 = reg2.runMemoryPressureCycle();
      const [mr1, mr2] = await Promise.all([m1, m2]);
      expect(mr1.skipped || mr2.skipped).toBe(true);
    });

    it("covers retention validation, abort/disconnect IPC edge paths, natural timer expiry, background timers, and host watermark cycles", async () => {
      // 1. Client-side context.ts validation, abort & disconnect paths
      const transport = new MockIpcPair();
      let holdNext = false;
      const server = new ContextServer({
        child: transport as unknown as ChildProcess,
        store: {} as never,
        owner: {} as never,
        output: {} as never,
        fatal: () => {},
        appCid: FAKE_APP_CID,
        retentionHandler: {
          set: async (params, signal) => {
            if (holdNext) {
              await new Promise<void>((_, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    reject(new Error("aborted"));
                  },
                  { once: true },
                );
              });
            }
            return {
              active: true,
              reason: params.reason,
              owner: "app",
              grantedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 10_000).toISOString(),
              ttlMs: 10_000,
            };
          },
          release: async (signal) => {
            if (holdNext) {
              await new Promise<void>((_, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    reject(new Error("aborted"));
                  },
                  { once: true },
                );
              });
            }
          },
        },
      });
      const { context, initialize, close } = createContext(transport.port());
      await initialize();

      // Pre-aborted signal
      const preAborted = new AbortController();
      preAborted.abort(new Error("pre"));
      await expect(
        context.setBackgroundRetention(
          { reason: "x", ttlMs: 5_000 },
          { signal: preAborted.signal },
        ),
      ).rejects.toMatchObject({ code: "OPERATION_ABORTED" });
      await expect(
        context.releaseBackgroundRetention({ signal: preAborted.signal }),
      ).rejects.toMatchObject({ code: "OPERATION_ABORTED" });

      // Client-side invalid reason / ttlMs
      await expect(
        context.setBackgroundRetention({ reason: "  " }),
      ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
      await expect(
        context.setBackgroundRetention({ reason: "ok", ttlMs: 100 }),
      ).rejects.toMatchObject({ code: "OPERATION_FAILED" });

      // Mid-flight abort
      holdNext = true;
      const midAbort = new AbortController();
      const pendingSet = context.setBackgroundRetention(
        { reason: "mid", ttlMs: 5_000 },
        { signal: midAbort.signal },
      );
      midAbort.abort(new Error("cancelled"));
      await expect(pendingSet).rejects.toMatchObject({
        code: "OPERATION_ABORTED",
      });

      // Mid-flight disconnect
      const pendingRel = context.releaseBackgroundRetention();
      close();
      await expect(pendingRel).rejects.toMatchObject({
        code: "OPERATION_FAILED",
      });
      // Closed context rejects fast
      await expect(
        context.setBackgroundRetention({ reason: "after-close", ttlMs: 5_000 }),
      ).rejects.toMatchObject({ code: "OPERATION_FAILED" });
      await expect(context.releaseBackgroundRetention()).rejects.toMatchObject({
        code: "OPERATION_FAILED",
      });
      await server.close();

      // Server without retentionHandler replies ok:false cleanly without fatal
      const noRetTransport = new MockIpcPair();
      const noRetReplies: RetentionResponseFrame[] = [];
      noRetTransport.client.on("message", (frame: unknown) => {
        if (
          frame &&
          typeof frame === "object" &&
          (frame as { kind?: string }).kind === "lifecycle.retention.response"
        ) {
          noRetReplies.push(frame as RetentionResponseFrame);
        }
      });
      const noRetServer = new ContextServer({
        child: noRetTransport as unknown as ChildProcess,
        store: {} as never,
        owner: {} as never,
        output: {} as never,
        fatal: () => {
          throw new Error("should not fatal");
        },
        appCid: FAKE_APP_CID,
      });
      noRetTransport.emit("message", {
        version: 1,
        kind: "lifecycle.retention.set",
        requestId: "no-ret-1",
        reason: "test",
        ttlMs: 5_000,
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(noRetReplies[0]).toMatchObject({
        ok: false,
        code: "OPERATION_FAILED",
      });
      await noRetServer.close();

      // 2. Registry retention validation, natural retentionTimer expiry, background timers, custom console matcher, host watermark
      const stateDir = await makeTempDir("tc12-edge");
      vi.useFakeTimers({
        toFake: [
          "setTimeout",
          "clearTimeout",
          "setInterval",
          "clearInterval",
          "Date",
        ],
      });
      vi.setSystemTime(new Date("2026-12-17T12:00:00.000Z"));
      const apps = new Map<number, ControlledApp>();
      const sampler = new InjectedMemorySampler();
      const customConsoleCid = await fakeCid("custom-console");
      let pidSeq = 73000;

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 5,
        enableBackgroundTimers: true,
        memoryMonitor: true,
        memorySampler: sampler,
        isConfiguredConsoleApp: (cid) => cid === customConsoleCid,
        getSessionPolicyConfig: () => ({
          ...DEFAULT_SESSION_POLICY_CONFIG,
          maxManaged: 5,
          idleTimeoutMs: 60_000,
          viewportIdleTtlMs: 30_000,
          memoryPressureHighPercent: 90,
          memoryPressureLowPercent: 80,
          memorySampleIntervalMs: 10_000,
          retentionMaxTtlSeconds: 120,
          retentionDefaultTtlSeconds: 60,
        }),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      expect(reg.isConfiguredConsoleApp(customConsoleCid)).toBe(true);
      expect(reg.isConfiguredConsoleApp(null)).toBe(false);

      const s = (
        await reg.openSession(
          { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
          "vp-timer",
        )
      ).session;

      // Validation errors on setSessionRetention / releaseSessionRetention
      expect(() =>
        reg.setSessionRetention(s.sessionId, {
          reason: "  ",
          owner: "operator",
        }),
      ).toThrow(/reason/i);
      expect(() =>
        reg.setSessionRetention(s.sessionId, {
          reason: "bad ms",
          ttlMs: 999_999,
          owner: "operator",
        }),
      ).toThrow(/ttlMs/i);
      expect(() =>
        reg.setSessionRetention(s.sessionId, {
          reason: "bad sec",
          ttlSeconds: 999,
          owner: "operator",
        }),
      ).toThrow(/ttlSeconds/i);
      expect(
        reg.releaseSessionRetention(s.sessionId, { owner: "operator" })
          .released,
      ).toBe(false);

      // CLI session rejects retention
      const cli = await reg.registerCliSession({
        mode: "exec",
        appCid: FAKE_APP_CID,
        pid: 73999,
      });
      expect(() =>
        reg.setSessionRetention(cli.sessionId, {
          reason: "cli",
          owner: "operator",
        }),
      ).toThrow(/Daemon-managed/i);

      // reclaimSession on missing & foreground session -> skipped_ineligible
      expect(
        (await reg.reclaimSession("does-not-exist", { trigger: "quota" }))
          .outcome,
      ).toBe("skipped_ineligible");
      expect(
        (await reg.reclaimSession(s.sessionId, { trigger: "quota" })).outcome,
      ).toBe("skipped_ineligible");

      // Advance 31s so background viewport sweep timer detaches s
      await vi.advanceTimersByTimeAsync(31_000);
      expect(reg.getSessionDetail(s.sessionId)!.status).toBe("detached");

      // Natural retentionTimer expiry after 5s
      reg.setSessionRetention(s.sessionId, {
        reason: "short timer",
        ttlMs: 5_000,
        owner: "operator",
      });
      expect(reg.classifySessionTier(s.sessionId)).toBe("background_retained");
      await vi.advanceTimersByTimeAsync(5_001);
      expect(reg.classifySessionTier(s.sessionId)).toBe(
        "background_reclaimable",
      );

      // Host watermark triggers high -> memory monitor reclaims s!
      sampler.host = {
        totalBytes: 16 * 1024 ** 3,
        availableBytes: 1 * 1024 ** 3,
        usedPercent: 93,
        sampledAt: new Date().toISOString(),
        source: "os",
      };
      const hostCycle = await reg.runMemoryPressureCycle();
      expect(hostCycle.reclaimed.map((r) => r.sessionId)).toContain(
        s.sessionId,
      );

      // Terminal session rejects setSessionRetention / releaseSessionRetention
      expect(() =>
        reg.setSessionRetention(s.sessionId, {
          reason: "after finish",
          owner: "operator",
        }),
      ).toThrow(/terminal/i);
      expect(() =>
        reg.releaseSessionRetention(s.sessionId, { owner: "operator" }),
      ).toThrow(/terminal/i);

      reg.dispose();
    });
  },
);

describe(
  "Regression suite: review fixes for slot order, embeds, epoch preemption, TOCTOU & timers",
  { tags: ["unit", "mock"] },
  () => {
    it("1. Console opened first claims the dedicated management slot before consuming normal quota", async () => {
      const stateDir = await makeTempDir("reg-console-first");
      const consoleCid = await fakeCid("reg-console-app");
      const normalCid = await fakeCid("reg-normal-app");
      const apps = new Map<number, ControlledApp>();
      let pidSeq = 81000;

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 1,
        isConfiguredConsoleApp: (cid) => cid === consoleCid,
        memorySampler: new InjectedMemorySampler(),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      // Open Console BEFORE any normal app while normal quota is empty (0/1)
      const consoleRes = await reg.openSession(
        { target: FAKE_BUNDLE_CID, app: consoleCid, newSession: true },
        "vp-console",
      );
      const snapAfterConsole = await reg.getPressureSnapshot();
      expect(snapAfterConsole.consoleReservedActive).toBe(true);
      expect(snapAfterConsole.normalActiveSlots).toBe(0);
      expect(snapAfterConsole.activeSlots).toBe(1);

      // With maxManaged = 1, opening 1 normal app MUST succeed without evicting Console!
      const normalRes = await reg.openSession(
        { target: FAKE_BUNDLE_CID, app: normalCid, newSession: true },
        "vp-normal",
      );
      const snapAfterNormal = await reg.getPressureSnapshot();
      expect(snapAfterNormal.consoleReservedActive).toBe(true);
      expect(snapAfterNormal.normalActiveSlots).toBe(1);
      expect(snapAfterNormal.activeSlots).toBe(2);
      expect(reg.getSessionDetail(consoleRes.session.sessionId)!.status).toBe(
        "active",
      );
      expect(reg.getSessionDetail(normalRes.session.sessionId)!.status).toBe(
        "active",
      );

      // A second non-singleton Console falls through to normal quota and is blocked
      await expect(
        reg.openSession(
          { target: FAKE_BUNDLE_CID, app: consoleCid, newSession: true },
          "vp-console-2",
        ),
      ).rejects.toMatchObject({ code: "MAX_SESSIONS_REACHED" });
    });

    it("2. hasActiveSessionClients keeps ephemeral child alive while another embed under a detached/retained parent remains", async () => {
      const stateDir = await makeTempDir("reg-embed-clients");
      let clock = 10_000_000;
      const parentAppCid = await fakeCid("reg-embed-parent");
      const childAppCid = await fakeCid("reg-embed-child");
      const apps = new Map<number, ControlledApp>();
      let pidSeq = 82000;

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 5,
        now: () => clock,
        memorySampler: new InjectedMemorySampler(() => clock),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeq,
            appCid: prepared.appCid,
          });
          apps.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const parent = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: parentAppCid,
          newSession: true,
        })
      ).session;
      const child = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: childAppCid,
          newSession: true,
        })
      ).session;
      reg.setSessionEphemeralLifecycle(child.sessionId, {
        kind: "ephemeral-active",
        ownerSessionId: parent.sessionId,
      });

      const e1 = await reg.embedManager.openEmbed(
        parent.sessionId,
        { kind: "session", sessionId: child.sessionId },
        { kind: "privileged-console" },
      );
      const e2 = await reg.embedManager.openEmbed(
        parent.sessionId,
        { kind: "session", sessionId: child.sessionId },
        { kind: "privileged-console" },
      );

      // Expire launch grace and retain parent -> parent is detached/background_retained
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();
      reg.setSessionRetention(parent.sessionId, {
        reason: "retained parent",
        owner: "operator",
      });
      expect(reg.classifySessionTier(parent.sessionId)).toBe(
        "background_retained",
      );
      expect(reg.isSessionEffectivelyForeground(child.sessionId)).toBe(false);
      expect(reg.hasActiveSessionClients(child.sessionId)).toBe(true);

      // Detaching e1 leaves e2 attached under non-terminal parent -> child MUST stay alive!
      await reg.embedManager.detachEmbed(parent.sessionId, {
        embedId: e1.embedId,
        graceMs: 0,
      });
      expect(reg.hasActiveSessionClients(child.sessionId)).toBe(true);
      expect(apps.get(child.pid!)!.alive).toBe(true);
      expect(apps.get(child.pid!)!.shutdownCalls).toHaveLength(0);

      // Detaching the final embed e2 removes the last live embed attachment -> ephemeral cleanup runs
      await reg.embedManager.detachEmbed(parent.sessionId, {
        embedId: e2.embedId,
        graceMs: 0,
      });
      expect(reg.hasActiveSessionClients(child.sessionId)).toBe(false);
      expect(apps.get(child.pid!)!.alive).toBe(false);
    });

    it("3. acquireCapacitySlot excludes attemptedSessionIds so user_close-rejected victim is not re-picked and force-killed", async () => {
      const stateDir = await makeTempDir("reg-attempted-ids");
      let clock = 11_000_000;
      const apps = new Map<number, ControlledApp>();
      const pendingResolvers = new Map<
        number,
        (frame: ShutdownResponseFrame) => void
      >();
      let pidSeq = 83000;

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 1,
        now: () => clock,
        memorySampler: new InjectedMemorySampler(() => clock),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const pid = ++pidSeq;
          const ctrl = createControlledApp({
            pid,
            appCid: prepared.appCid,
            onShutdown: () =>
              new Promise<ShutdownResponseFrame>((resolve) => {
                pendingResolvers.set(pid, resolve);
              }),
          });
          apps.set(pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const victim = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();

      // Trigger acquireCapacitySlot reclamation by opening a new session
      const openNew = reg.openSession({
        target: FAKE_BUNDLE_CID,
        app: FAKE_APP_CID,
        newSession: true,
      });
      await new Promise((r) => setTimeout(r, 20));

      // Concurrent user_close arrives on victim while negotiation is in flight
      const userClose = reg.closeSession({ sessionId: victim.sessionId });
      const vCtrl = apps.get(victim.pid!)!;
      expect(vCtrl.shutdownCalls).toHaveLength(1);

      // App rejects shutdown
      pendingResolvers.get(victim.pid!)!({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: vCtrl.shutdownCalls[0]!.requestId,
        decision: "rejected",
        reason: "unsaved work",
      });

      const ucRes = await userClose;
      expect(ucRes.negotiation.outcome).toBe("rejected");
      await expect(openNew).rejects.toMatchObject({
        code: "MAX_SESSIONS_REACHED",
      });

      // Victim MUST NOT have been re-picked or force-killed on the next loop iteration!
      expect(vCtrl.shutdownCalls).toHaveLength(1);
      expect(vCtrl.killCalls).toEqual([]);
      expect(vCtrl.alive).toBe(true);
    });

    it("4. reclaimSession Step 4 unconditionally aborts force-kill when lifecycleEpoch bumped during negotiation", async () => {
      const stateDir = await makeTempDir("reg-epoch-abort");
      let clock = 12_000_000;
      const apps = new Map<number, ControlledApp>();
      const pendingResolvers = new Map<
        number,
        (frame: ShutdownResponseFrame) => void
      >();
      let pidSeq = 84000;

      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 5,
        now: () => clock,
        memorySampler: new InjectedMemorySampler(() => clock),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => apps.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const pid = ++pidSeq;
          const ctrl = createControlledApp({
            pid,
            appCid: prepared.appCid,
            onShutdown: () =>
              new Promise<ShutdownResponseFrame>((resolve) => {
                pendingResolvers.set(pid, resolve);
              }),
          });
          apps.set(pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg.init();
      cleanups.push(() => {
        reg.dispose();
        return Promise.resolve();
      });

      const victim = (
        await reg.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg.pruneStaleViewportAttachments();

      const recPromise = reg.reclaimSession(victim.sessionId, {
        trigger: "quota",
      });
      await new Promise((r) => setTimeout(r, 20));

      // Client briefly re-attaches and disconnects during negotiation:
      // lifecycleEpoch bumped, while isSessionEffectivelyForeground is transiently false again
      reg.attachBrowserClient(victim.sessionId, "brief-browser");
      await reg.detachBrowserClient(victim.sessionId, "brief-browser");
      expect(reg.isSessionEffectivelyForeground(victim.sessionId)).toBe(false);

      const vCtrl = apps.get(victim.pid!)!;
      pendingResolvers.get(victim.pid!)!({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: vCtrl.shutdownCalls[0]!.requestId,
        decision: "rejected",
        reason: "busy",
      });

      const recRes = await recPromise;
      expect(recRes.outcome).toBe("aborted_reattached");
      expect(vCtrl.killCalls).toEqual([]);
      expect(vCtrl.alive).toBe(true);
    });

    it("5. registerCliChannelSession re-verifies unowned reconnect state after async acquireCapacitySlot (TOCTOU)", async () => {
      const stateDir = await makeTempDir("reg-cli-toctou");
      await privateDirectory(stateDir, "swarm-daemon");
      let clock = 13_000_000;
      const apps = new Map<number, ControlledApp>();
      const pendingResolvers = new Map<
        number,
        (frame: ShutdownResponseFrame) => void
      >();
      let pidSeq = 85000;

      // Seed a persisted CLI session via reg1 so reg2 restores it as disconnected & unowned
      const reg1 = new SessionRegistry({
        stateDir,
        maxSessions: 2,
        now: () => clock,
        memorySampler: new InjectedMemorySampler(() => clock),
        runHost: createPreservingRunHost(),
        isProcessAlive: () => true,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg1.init();
      const ep1 = createFakeChannelEndpoint("ch-seed");
      await reg1.registerCliChannelSession({
        runId: "cli-toctou-run",
        mode: "open",
        appCid: FAKE_APP_CID,
        pid: 85901,
        channelEndpoint: ep1,
      });
      reg1.dispose();

      // Restart registry with maxSessions = 1; cli-toctou-run is restored disconnected & owned=false
      const reg2 = new SessionRegistry({
        stateDir,
        maxSessions: 1,
        now: () => clock,
        memorySampler: new InjectedMemorySampler(() => clock),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) =>
          pid === 85901 || (apps.get(pid)?.alive ?? false),
        startManagedApp: (prepared) => {
          const pid = ++pidSeq;
          const ctrl = createControlledApp({
            pid,
            appCid: prepared.appCid,
            onShutdown: () =>
              new Promise<ShutdownResponseFrame>((resolve) => {
                pendingResolvers.set(pid, resolve);
              }),
          });
          apps.set(pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        createDownstreamClientFromChannel: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await reg2.init();
      cleanups.push(() => {
        reg2.dispose();
        return Promise.resolve();
      });

      // Fill the 1 normal slot with a reclaimable daemon session
      const victim = (
        await reg2.openSession({
          target: FAKE_BUNDLE_CID,
          app: FAKE_APP_CID,
          newSession: true,
        })
      ).session;
      clock += DEFAULT_LAUNCH_ATTACH_GRACE_MS + 1;
      reg2.pruneStaleViewportAttachments();

      // Start unowned reconnect -> blocks inside acquireCapacitySlot waiting for victim shutdown
      const ep2 = createFakeChannelEndpoint("ch-reconn");
      const reconnectPromise = reg2.registerCliChannelSession({
        runId: "cli-toctou-run",
        mode: "open",
        appCid: FAKE_APP_CID,
        pid: 85901,
        channelEndpoint: ep2,
      });
      await new Promise((r) => setTimeout(r, 20));

      // While acquireCapacitySlot is suspended, CLI session finishes (no longer eligible for reconnect)
      await reg2.unregisterCliSession("cli-toctou-run", { exitCode: 0 });

      // Now complete victim shutdown so acquireCapacitySlot resolves
      const vCtrl = apps.get(victim.pid!)!;
      vCtrl.exit({ code: 0, exitCode: 0 });
      pendingResolvers.get(victim.pid!)!({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: vCtrl.shutdownCalls[0]!.requestId,
        decision: "accepted",
      });

      await expect(reconnectPromise).rejects.toMatchObject({
        code: "SESSION_ID_CONFLICT",
      });
      // Slot must have been released on error (no leaked pending slot)
      const snap = await reg2.getPressureSnapshot();
      expect(snap.normalActiveSlots).toBe(0);
    });

    it("6. dispose() prevents in-flight evaluateMemoryPressure from re-arming timer, and live reload 0 -> >0 arms memory monitor", async () => {
      vi.useFakeTimers({
        toFake: [
          "setTimeout",
          "clearTimeout",
          "setInterval",
          "clearInterval",
          "Date",
        ],
      });
      vi.setSystemTime(new Date("2026-12-17T14:00:00.000Z"));

      // Part A: dispose() during in-flight evaluateMemoryPressure() must NOT re-arm memoryMonitorTimer
      const stateDirA = await makeTempDir("reg-dispose-inflight");
      let sampleCallsA = 0;
      let releaseSample!: () => void;
      const blockingSampler: ProcessMemorySampler = {
        sample: async () => {
          sampleCallsA += 1;
          await new Promise<void>((resolve) => {
            releaseSample = resolve;
          });
          return {
            sampledAt: new Date().toISOString(),
            daemonRssBytes: 64 * 1024 * 1024,
            host: {
              totalBytes: 16 * 1024 ** 3,
              availableBytes: 8 * 1024 ** 3,
              usedPercent: 50,
              sampledAt: new Date().toISOString(),
              source: "os",
            },
            sessions: new Map<number, SessionMemorySample>(),
          };
        },
      };

      const appsA = new Map<number, ControlledApp>();
      let pidSeqA = 86000;
      const regA = new SessionRegistry({
        stateDir: stateDirA,
        maxSessions: 5,
        enableBackgroundTimers: true,
        memorySampler: blockingSampler,
        getSessionPolicyConfig: () => ({
          ...DEFAULT_SESSION_POLICY_CONFIG,
          maxManaged: 5,
          memoryLimitMb: 512,
          memorySampleIntervalMs: 5_000,
        }),
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => appsA.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeqA,
            appCid: prepared.appCid,
          });
          appsA.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await regA.init();
      cleanups.push(() => {
        regA.dispose();
        return Promise.resolve();
      });

      await regA.openSession(
        { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
        "vp-a",
      );

      // Fire the first memoryMonitorTimer tick -> enters evaluateMemoryPressure and blocks in sample()
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sampleCallsA).toBe(1);

      // Dispose while evaluateMemoryPressure is still in flight
      regA.dispose();
      releaseSample();
      await Promise.resolve();
      await Promise.resolve();

      // Advance well past multiple intervals -> timer must NOT have been re-armed
      await vi.advanceTimersByTimeAsync(25_000);
      expect(sampleCallsA).toBe(1);
      expect(vi.getTimerCount()).toBe(0);

      // Part B: live reload from memorySampleIntervalMs: 0 -> >0 arms memory monitor without restart
      const stateDirB = await makeTempDir("reg-live-reload");
      let sampleCallsB = 0;
      const countingSampler: ProcessMemorySampler = {
        sample: () => {
          sampleCallsB += 1;
          return Promise.resolve({
            sampledAt: new Date().toISOString(),
            daemonRssBytes: 64 * 1024 * 1024,
            host: {
              totalBytes: 16 * 1024 ** 3,
              availableBytes: 8 * 1024 ** 3,
              usedPercent: 50,
              sampledAt: new Date().toISOString(),
              source: "os",
            },
            sessions: new Map<number, SessionMemorySample>(),
          });
        },
      };

      let livePolicy: SessionPolicyConfig = {
        ...DEFAULT_SESSION_POLICY_CONFIG,
        maxManaged: 5,
        memoryLimitMb: 512,
        memorySampleIntervalMs: 0,
      };
      const appsB = new Map<number, ControlledApp>();
      let pidSeqB = 87000;
      const regB = new SessionRegistry({
        stateDir: stateDirB,
        maxSessions: 5,
        enableBackgroundTimers: true,
        memorySampler: countingSampler,
        getSessionPolicyConfig: () => livePolicy,
        runHost: createPreservingRunHost(),
        isProcessAlive: (pid) => appsB.get(pid)?.alive ?? false,
        startManagedApp: (prepared) => {
          const ctrl = createControlledApp({
            pid: ++pidSeqB,
            appCid: prepared.appCid,
          });
          appsB.set(ctrl.pid, ctrl);
          return ctrl.managed;
        },
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
      });
      await regB.init();
      cleanups.push(() => {
        regB.dispose();
        return Promise.resolve();
      });

      await regB.openSession(
        { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, newSession: true },
        "vp-b",
      );

      // With memorySampleIntervalMs === 0, monitor does not sample
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sampleCallsB).toBe(0);

      // Live reload config to memorySampleIntervalMs: 5_000 -> viewport sweep arms monitor
      livePolicy = {
        ...livePolicy,
        memorySampleIntervalMs: 5_000,
      };
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sampleCallsB).toBeGreaterThanOrEqual(1);

      regB.dispose();
    });
  },
);
