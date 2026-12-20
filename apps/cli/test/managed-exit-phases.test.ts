import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { DaemonMcpServer } from "../src/daemon-mcp.js";
import { DaemonHttpRouter } from "../src/daemon-service/http-router.js";
import {
  SessionRegistry,
  startInProcessManagedApp,
  type ManagedDaemonApp,
  type ManagedDaemonAppExit,
  type ManagedDaemonAppProcessExit,
  type ManagedDaemonAppShutdownParams,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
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

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `ipab-${prefix}-`));
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function createFakeChannel(): KernelChannelEndpoint {
  return {
    channelId: "ch-managed-exit",
    name: "ipab.mcp",
    closed: false,
    send: () => Promise.resolve(),
    onMessage: () => () => {},
    onClose: () => () => {},
    close: () => Promise.resolve(),
  };
}

interface DeferredManagedApp {
  readonly app: ManagedDaemonApp;
  readonly resolveProcessExit: (obs: ManagedDaemonAppProcessExit) => void;
  readonly resolveRunExit: (exit: ManagedDaemonAppExit) => void;
  readonly shutdownCalls: ManagedDaemonAppShutdownParams[];
  readonly killCalls: string[];
}

function createDeferredManagedApp(
  options: {
    readonly pid?: number;
    readonly onShutdownRequest?: (
      params: ManagedDaemonAppShutdownParams,
    ) => Promise<{
      readonly version: 1;
      readonly kind: "lifecycle.shutdown.response";
      readonly requestId: string;
      readonly decision: "accepted" | "rejected" | "unhandled";
      readonly reason?: string;
      readonly code?: string;
    } | null>;
  } = {},
): DeferredManagedApp {
  let resolveProcessExit!: (obs: ManagedDaemonAppProcessExit) => void;
  let resolveRunExit!: (exit: ManagedDaemonAppExit) => void;
  const processExited = new Promise<ManagedDaemonAppProcessExit>((r) => {
    resolveProcessExit = r;
  });
  const exited = new Promise<ManagedDaemonAppExit>((r) => {
    resolveRunExit = r;
  });
  const shutdownCalls: ManagedDaemonAppShutdownParams[] = [];
  const killCalls: string[] = [];

  const app: ManagedDaemonApp = {
    pid: options.pid ?? 61001,
    ready: Promise.resolve({
      kind: "channel",
      endpoint: createFakeChannel(),
    }),
    processExited,
    exited,
    supportsShutdownNegotiation: true,
    requestShutdown(params) {
      shutdownCalls.push(params);
      if (options.onShutdownRequest) {
        return options.onShutdownRequest(params);
      }
      return Promise.resolve({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: params.requestId,
        decision: "accepted",
      });
    },
    cancelShutdown: vi.fn(),
    close: () => Promise.resolve(),
    kill(reason) {
      killCalls.push(reason ?? "kill");
      return Promise.resolve();
    },
  };

  return {
    app,
    resolveProcessExit,
    resolveRunExit,
    shutdownCalls,
    killCalls,
  };
}

function stubFastPersist(reg: SessionRegistry): void {
  const internal = reg as unknown as {
    persistenceService: { persist: () => Promise<void> };
  };
  internal.persistenceService.persist = () => Promise.resolve();
}

class FakeChildProcess extends EventEmitter {
  pid: number | undefined = 62001;
  connected = true;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  send = vi.fn((_msg: unknown, cb?: (err: Error | null) => void) => {
    cb?.(null);
    return true;
  });
  kill = vi.fn(() => {
    this.killed = true;
    return true;
  });
}

describe(
  "BUG-026: separate process termination from bounded host run finalization",
  { tags: ["mock"] },
  () => {
    it("allows user close to succeed when child exits within exitGraceMs and host finalization finishes inside the separate bounded finalization window", async () => {
      const stateDir = await makeTempDir("d2-exit-phase-ok");
      const runHost = new FakeSessionRunHost();
      const downstream = new FakeDownstreamApp();
      const deferred = createDeferredManagedApp();

      const reg = new SessionRegistry({
        stateDir,
        runHost,
        graceMs: 100,
        shutdownNegotiationTimeoutMs: 200,
        isProcessAlive: () => false,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(downstream.asClient()),
        startManagedApp: () => deferred.app,
      });

      const opened = await reg.execSession({ app: FAKE_APP_CID });
      const sid = opened.session.sessionId;
      stubFastPersist(reg);
      vi.useFakeTimers();

      const closePromise = reg.requestGracefulShutdown(sid, {
        reason: "user_close",
        exitGraceMs: 100,
      });

      // Child exits at t=40ms (well within 100ms exitGraceMs)
      await vi.advanceTimersByTimeAsync(40);
      deferred.resolveProcessExit({ code: 0, signal: null });

      // Host finalization takes 80ms MORE (crossing original 100ms timer at t=120ms,
      // but within user_close's separate 100ms finalization window!)
      await vi.advanceTimersByTimeAsync(80);
      deferred.resolveRunExit({
        code: 0,
        signal: null,
        exitCode: 0,
        cancelled: false,
        outputCid: FAKE_BUNDLE_CID,
      });

      const result = await closePromise;
      expect(result.status).toBe("finished");
      expect(result.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(result.negotiation).toMatchObject({
        outcome: "exited_gracefully",
        decision: "accepted",
        timeoutPhase: null,
        exitCode: 0,
        signal: null,
      });
      expect(deferred.killCalls).toEqual([]);
    });

    it("returns timeoutPhase=run_finalization (processExited=true, no force-kill advice) when dead child's host finalization hangs, and retry joins single-flight work without a second negotiation", async () => {
      const stateDir = await makeTempDir("d2-run-fin-timeout");
      const runHost = new FakeSessionRunHost();
      const downstream = new FakeDownstreamApp();
      const deferred = createDeferredManagedApp();

      const reg = new SessionRegistry({
        stateDir,
        runHost,
        graceMs: 80,
        shutdownNegotiationTimeoutMs: 200,
        isProcessAlive: () => false,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(downstream.asClient()),
        startManagedApp: () => deferred.app,
      });

      const opened = await reg.execSession({ app: FAKE_APP_CID });
      const sid = opened.session.sessionId;
      stubFastPersist(reg);
      vi.useFakeTimers();

      const closePromise = reg.closeSessionVerified({
        sessionId: sid,
        action: "close",
        waitTimeoutMs: 80,
      });

      // Child exits cleanly at t=20ms
      await vi.advanceTimersByTimeAsync(20);
      deferred.resolveProcessExit({ code: 0, signal: null });

      // Finalization hangs past the 80ms user_close finalization window
      await vi.advanceTimersByTimeAsync(100);
      const verified = await closePromise;

      expect(verified.status).toBe("timed_out");
      expect(verified.processExited).toBe(true);
      expect(verified.outputCid).toBeNull();
      expect(verified.negotiation).toMatchObject({
        outcome: "timed_out",
        decision: "accepted",
        timeoutPhase: "run_finalization",
        appCode: "RUN_FINALIZATION_TIMEOUT",
        exitCode: 0,
        signal: null,
      });
      expect((await reg.inspectSession(sid)).session.status).toBe("closing");
      expect(deferred.shutdownCalls).toHaveLength(1);
      expect(deferred.killCalls).toEqual([]);

      // Retry close: joins single-flight finalization without sending a 2nd ShutdownRequestFrame!
      const retryPromise = reg.requestGracefulShutdown(sid, {
        reason: "user_close",
        exitGraceMs: 80,
      });
      await vi.advanceTimersByTimeAsync(25);
      deferred.resolveRunExit({
        code: 0,
        signal: null,
        exitCode: 0,
        cancelled: false,
        outputCid: FAKE_BUNDLE_CID,
      });
      const retried = await retryPromise;
      expect(deferred.shutdownCalls).toHaveLength(1);
      expect(retried.status).toBe("finished");
      expect(retried.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(retried.negotiation.outcome).toBe("exited_gracefully");
    });

    it("does NOT extend daemon_shutdown or resource_pressure budgets when process exits late and finalization hangs", async () => {
      const stateDir = await makeTempDir("d2-daemon-budget-clip");
      const runHost = new FakeSessionRunHost();
      const downstream = new FakeDownstreamApp();
      const deferred = createDeferredManagedApp();

      const reg = new SessionRegistry({
        stateDir,
        runHost,
        graceMs: 100,
        shutdownNegotiationTimeoutMs: 200,
        isProcessAlive: () => false,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(downstream.asClient()),
        startManagedApp: () => deferred.app,
      });

      const opened = await reg.execSession({ app: FAKE_APP_CID });
      const sid = opened.session.sessionId;
      stubFastPersist(reg);
      vi.useFakeTimers();

      const shutdownPromise = reg.requestGracefulShutdown(sid, {
        reason: "daemon_shutdown",
        negotiationTimeoutMs: 200,
        exitGraceMs: 100,
      });

      // Child exits at t=70ms; only 30ms remain in the 100ms daemon exit budget!
      await vi.advanceTimersByTimeAsync(70);
      deferred.resolveProcessExit({ code: 0, signal: null });

      // Advancing 35ms (total 105ms, NOT 170ms) must time out in run_finalization!
      await vi.advanceTimersByTimeAsync(35);
      const res = await shutdownPromise;
      expect(res.status).toBe("closing");
      expect(res.negotiation).toMatchObject({
        outcome: "timed_out",
        timeoutPhase: "run_finalization",
        exitCode: 0,
        signal: null,
      });

      // Late completion applies terminal state exactly once
      deferred.resolveRunExit({
        code: 0,
        signal: null,
        exitCode: 0,
        cancelled: false,
        outputCid: FAKE_BUNDLE_CID,
      });
      await vi.advanceTimersByTimeAsync(5);
      const finished = (await reg.inspectSession(sid)).session;
      expect(finished.status).toBe("finished");
      expect(finished.outputCid).toBe(FAKE_BUNDLE_CID);
    });

    it("preserves timeoutPhase=process_exit for an actually live ACK-stay-alive child", async () => {
      const stateDir = await makeTempDir("d2-live-ack");
      const runHost = new FakeSessionRunHost();
      const downstream = new FakeDownstreamApp();
      const deferred = createDeferredManagedApp();

      const reg = new SessionRegistry({
        stateDir,
        runHost,
        graceMs: 80,
        shutdownNegotiationTimeoutMs: 200,
        isProcessAlive: () => true,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(downstream.asClient()),
        startManagedApp: () => deferred.app,
      });

      const opened = await reg.execSession({ app: FAKE_APP_CID });
      const sid = opened.session.sessionId;
      stubFastPersist(reg);
      vi.useFakeTimers();

      const closePromise = reg.closeSessionVerified({
        sessionId: sid,
        action: "close",
        waitTimeoutMs: 80,
      });

      await vi.advanceTimersByTimeAsync(100);
      const verified = await closePromise;
      expect(verified.status).toBe("timed_out");
      expect(verified.processExited).toBe(false);
      expect(verified.negotiation).toMatchObject({
        outcome: "timed_out",
        decision: "accepted",
        timeoutPhase: "process_exit",
        exitCode: null,
        signal: null,
      });
      expect(deferred.killCalls).toEqual([]);
    });

    it("rechecks boundary settlement during persist() so exit arriving during persist is not reported as timeout", async () => {
      const stateDir = await makeTempDir("d2-persist-boundary");
      const runHost = new FakeSessionRunHost();
      const downstream = new FakeDownstreamApp();
      const deferred = createDeferredManagedApp();

      const reg = new SessionRegistry({
        stateDir,
        runHost,
        graceMs: 60,
        shutdownNegotiationTimeoutMs: 200,
        isProcessAlive: () => false,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(downstream.asClient()),
        startManagedApp: () => deferred.app,
      });

      const opened = await reg.execSession({ app: FAKE_APP_CID });
      const sid = opened.session.sessionId;

      // Intercept persistenceService.persist() to settle exit DURING the timeout persist call
      const internal = reg as unknown as {
        persistenceService: { persist: () => Promise<void> };
      };
      let persistCount = 0;
      internal.persistenceService.persist = async () => {
        persistCount += 1;
        await Promise.resolve();
        // persist #1 = "closing", persist #2 = timeout persist right after p2Timer fired
        if (persistCount === 2) {
          deferred.resolveProcessExit({ code: 0, signal: null });
          deferred.resolveRunExit({
            code: 0,
            signal: null,
            exitCode: 0,
            cancelled: false,
            outputCid: FAKE_BUNDLE_CID,
          });
          await Promise.resolve();
          await Promise.resolve();
        }
      };

      vi.useFakeTimers();
      const closePromise = reg.requestGracefulShutdown(sid, {
        reason: "user_close",
        exitGraceMs: 60,
      });
      await vi.advanceTimersByTimeAsync(80);
      const res = await closePromise;

      expect(res.status).toBe("finished");
      expect(res.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(res.negotiation.outcome).toBe("exited_gracefully");
    });

    it("projects in-flight daemon shutdown timeout as run_finalization when process already exited", async () => {
      const stateDir = await makeTempDir("d2-inflight-shutdown");
      const runHost = new FakeSessionRunHost();
      const downstream = new FakeDownstreamApp();
      const deferred = createDeferredManagedApp();

      const reg = new SessionRegistry({
        stateDir,
        runHost,
        graceMs: 100,
        shutdownNegotiationTimeoutMs: 200,
        isProcessAlive: () => false,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(downstream.asClient()),
        startManagedApp: () => deferred.app,
      });

      const opened = await reg.execSession({ app: FAKE_APP_CID });
      const sid = opened.session.sessionId;
      stubFastPersist(reg);
      vi.useFakeTimers();

      // Start a user_close with long finalization window
      const userClose = reg.requestGracefulShutdown(sid, {
        reason: "user_close",
        negotiationTimeoutMs: 500,
        exitGraceMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(10);
      deferred.resolveProcessExit({ code: 0, signal: null });
      await Promise.resolve();

      // Trigger daemon shutdown while user_close is still awaiting app.exited
      const daemonStop = reg.shutdown();
      await vi.advanceTimersByTimeAsync(350);
      const stopRes = await daemonStop;
      expect(stopRes.accepted).toBe(false);
      expect(stopRes.timedOutSessions).toHaveLength(1);
      expect(stopRes.timedOutSessions[0]).toMatchObject({
        sessionId: sid,
        outcome: "timed_out",
        timeoutPhase: "run_finalization",
        appCode: "RUN_FINALIZATION_TIMEOUT",
      });

      // Resolve so userClose cleans up
      deferred.resolveRunExit({
        code: 0,
        signal: null,
        exitCode: 0,
        cancelled: false,
        outputCid: null,
      });
      await userClose;
    });

    it("settles processExited from child exit (not IPC disconnect), handles close-without-exit & spawn error, and turns thrown finishRun into a failed managed exit", async () => {
      const stateDir = await makeTempDir("d2-managed-app-unit");
      const prepared = {
        runId: "run-1",
        origin: "exec" as const,
        appCid: FAKE_APP_CID,
        entryPath: join(stateDir, "entry.cjs"),
        argv: [],
        localInput: false,
        openTarget: null,
        supportedSchemas: [],
        logConfig: { enabled: false as const },
      };

      // Case 1: exit before delayed close + thrown finishRun -> failed managed exit (NOT exitCode 0!)
      const fakeChild1 = new FakeChildProcess();
      const diagnostics: string[] = [];
      let resolveFinishGate!: () => void;
      const finishGate = new Promise<void>((r) => {
        resolveFinishGate = r;
      });
      const failingRunHost: SessionRunHost = {
        prepareRun: () => Promise.resolve(prepared),
        runIpc: () => Promise.resolve(null),
        finishRun: async () => {
          await finishGate;
          throw new Error("sqlite disk full");
        },
        cancelRun: () =>
          Promise.resolve({
            exitCode: 130,
            record: { status: "cancelled" } as never,
          }),
      };

      const app1 = startInProcessManagedApp(failingRunHost, prepared, {
        sessionId: "sid-managed-1",
        graceMs: 100,
        onDiagnostic: (d) => diagnostics.push(d),
        spawnChild: () => fakeChild1 as unknown as ChildProcess,
      });

      let procExitedSettled = false;
      void app1.processExited.then(() => {
        procExitedSettled = true;
      });

      // IPC disconnect must NOT settle processExited!
      fakeChild1.connected = false;
      fakeChild1.emit("disconnect");
      await Promise.resolve();
      await Promise.resolve();
      expect(procExitedSettled).toBe(false);

      // Child OS exit settles processExited immediately even while close & finishRun are still pending
      fakeChild1.emit("exit", 0, null);
      const procObs = await app1.processExited;
      expect(procObs).toEqual({ code: 0, signal: null });

      // Child close kicks off finalize -> finishRun throws -> exited MUST report failure (exitCode !== 0, outputCid: null)
      fakeChild1.emit("close", 0, null);
      resolveFinishGate();
      const finalExit = await app1.exited;
      expect(finalExit.code).toBe(0);
      expect(finalExit.exitCode).toBe(1);
      expect(finalExit.outputCid).toBeNull();
      expect(finalExit.error).toContain("sqlite disk full");
      expect(diagnostics.some((d) => d.includes("sqlite disk full"))).toBe(
        true,
      );

      // Case 2: close-without-exit explicitly settles processExited
      const fakeChild2 = new FakeChildProcess();
      const okRunHost: SessionRunHost = {
        prepareRun: () => Promise.resolve(prepared),
        runIpc: () => Promise.resolve(null),
        finishRun: () =>
          Promise.resolve({
            exitCode: 0,
            record: {
              status: "succeeded",
              outputCid: FAKE_BUNDLE_CID,
            } as never,
          }),
        cancelRun: () =>
          Promise.resolve({
            exitCode: 130,
            record: { status: "cancelled" } as never,
          }),
      };
      const app2 = startInProcessManagedApp(okRunHost, prepared, {
        sessionId: "sid-managed-2",
        graceMs: 100,
        onDiagnostic: () => {},
        spawnChild: () => fakeChild2 as unknown as ChildProcess,
      });
      fakeChild2.emit("close", 0, null);
      expect(await app2.processExited).toEqual({ code: 0, signal: null });
      expect((await app2.exited).outputCid).toBe(FAKE_BUNDLE_CID);

      // Case 3: synchronous spawn failure settles processExited with spawnError
      const app3 = startInProcessManagedApp(okRunHost, prepared, {
        sessionId: "sid-managed-3",
        graceMs: 100,
        onDiagnostic: () => {},
        spawnChild: () => {
          throw new Error("ENOENT spawn fail");
        },
      });
      expect(await app3.processExited).toEqual({
        code: null,
        signal: null,
        spawnError: "ENOENT spawn fail",
      });
      await app3.exited;
    });

    it("handles concurrent kill preemption during finalization wait cleanly", async () => {
      const stateDir = await makeTempDir("d2-concurrent-kill");
      const runHost = new FakeSessionRunHost();
      const downstream = new FakeDownstreamApp();
      const deferred = createDeferredManagedApp();

      const reg = new SessionRegistry({
        stateDir,
        runHost,
        graceMs: 200,
        shutdownNegotiationTimeoutMs: 200,
        isProcessAlive: () => false,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(downstream.asClient()),
        startManagedApp: () => deferred.app,
      });

      const opened = await reg.execSession({ app: FAKE_APP_CID });
      const sid = opened.session.sessionId;
      stubFastPersist(reg);
      vi.useFakeTimers();

      const closePromise = reg.requestGracefulShutdown(sid, {
        reason: "user_close",
        exitGraceMs: 200,
      });
      await vi.advanceTimersByTimeAsync(10);
      deferred.resolveProcessExit({ code: 0, signal: null });
      await Promise.resolve();

      // Explicit kill preempts the finalization wait
      const killPromise = reg.killSession(sid);
      const [closeRes, killRes] = await Promise.all([
        closePromise,
        killPromise,
      ]);
      expect(closeRes.negotiation.outcome).toBe("exited_abnormally");
      expect(killRes.killed).toBe(true);
      expect(killRes.processExited).toBe(true);
    });

    it("projects run_finalization (canForceKill=false, no kill advice) vs process_exit (canForceKill=true) across HTTP router, MCP, and Browser Host", async () => {
      const makeFakeCloseResult = (
        phase: "run_finalization" | "process_exit",
      ) => ({
        sessionId: "sid-proj-1",
        status: "closing" as const,
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "timed_out" as const,
          decision: "accepted" as const,
          appReason: null,
          appCode:
            phase === "run_finalization" ? "RUN_FINALIZATION_TIMEOUT" : null,
          timeoutPhase: phase,
          usedLegacyFallback: false,
          exitCode: phase === "run_finalization" ? 0 : null,
          signal: null,
        },
      });

      // 1. HTTP Router projection
      for (const phase of ["run_finalization", "process_exit"] as const) {
        const router = new DaemonHttpRouter({
          activeRequests: new Map(),
          sessionRegistry: {
            requestGracefulShutdown: vi
              .fn()
              .mockResolvedValue(makeFakeCloseResult(phase)),
          },
          telemetry: {
            runWithContext: <T>(_ctx: unknown, fn: () => T) => fn(),
          },
          getPort: () => 0,
          markActivity: () => {},
        } as unknown as ConstructorParameters<typeof DaemonHttpRouter>[0]);

        let statusCode = 0;
        let bodyText = "";
        const req = Object.assign(Readable.from([Buffer.from("{}", "utf8")]), {
          method: "POST",
          url: "/v1/sessions/sid-proj-1/close",
          headers: { "content-type": "application/json" },
        }) as unknown as IncomingMessage;
        const res = Object.assign(new EventEmitter(), {
          headersSent: false,
          writableEnded: false,
          writeHead(code: number) {
            statusCode = code;
            this.headersSent = true;
          },
          end(chunk?: string) {
            if (chunk) bodyText += chunk;
            this.writableEnded = true;
          },
          setHeader() {},
        }) as unknown as ServerResponse;

        await router.handleRequest(req, res);
        expect(statusCode).toBe(409);
        const parsed = JSON.parse(bodyText) as {
          code: string;
          message?: string;
          error?: string;
          details: Record<string, unknown>;
        };
        const errText = parsed.message ?? parsed.error ?? "";
        expect(parsed.code).toBe("SESSION_CLOSE_TIMEOUT");
        expect(parsed.details).toMatchObject({
          sessionId: "sid-proj-1",
          status: "closing",
          outcome: "timed_out",
          canForceKill: phase !== "run_finalization",
          negotiation: { timeoutPhase: phase },
        });
        if (phase === "run_finalization") {
          expect(errText).not.toContain("session kill");
          expect(errText).toContain("no force kill needed");
        } else {
          expect(errText).toContain("session kill");
        }
      }

      // 2. MCP session_close projection
      for (const phase of ["run_finalization", "process_exit"] as const) {
        const mcpServer = new DaemonMcpServer({
          backend: {
            sessionRegistry: {
              requestGracefulShutdown: vi
                .fn()
                .mockResolvedValue(makeFakeCloseResult(phase)),
              on: () => () => {},
            },
          } as never,
        });
        const mcpRes = (await mcpServer.dispatchTool("session_close", {
          sessionId: "sid-proj-1",
        })) as {
          isError?: boolean;
          content: Array<{ text: string }>;
          structuredContent?: Record<string, unknown>;
        };
        expect(mcpRes.isError).toBe(true);
        expect(mcpRes.structuredContent).toMatchObject({
          sessionId: "sid-proj-1",
          outcome: "timed_out",
          timeoutPhase: phase,
          canForceKill: phase !== "run_finalization",
        });
        if (phase === "run_finalization") {
          expect(mcpRes.content[0]?.text).not.toContain("session_kill");
          expect(mcpRes.content[0]?.text).toContain("no force kill needed");
        } else {
          expect(mcpRes.content[0]?.text).toContain("session_kill");
        }
      }

      // 3. Browser Host POST /ui/sessions/:id/close projection
      for (const phase of ["run_finalization", "process_exit"] as const) {
        const browserHandler = createDaemonBrowserHostHandler(
          {
            requestGracefulShutdown: vi
              .fn()
              .mockResolvedValue(makeFakeCloseResult(phase)),
            getSessionBrowserSnapshot: () => ({
              sessionId: "sid-proj-1",
              status: "active",
            }),
            getSessionUiToken: () => "valid-token",
            verifySessionUiToken: () => true,
            resolveSessionId: (id: string) => id,
          } as never,
          { getPort: () => 43123 },
        );

        let statusCode = 0;
        let bodyText = "";
        const req = Object.assign(Readable.from([Buffer.from("{}", "utf8")]), {
          method: "POST",
          url: "/ui/sessions/sid-proj-1/close",
          headers: {
            host: "127.0.0.1:43123",
            origin: "http://127.0.0.1:43123",
            "x-ipab-ui-rpc": "1",
            cookie: "ipab_ui_session=valid-token",
          },
        }) as unknown as IncomingMessage;
        const res = {
          writeHead(code: number) {
            statusCode = code;
            return this;
          },
          end(chunk?: string) {
            if (chunk) bodyText += chunk;
            return this;
          },
          setHeader() {},
        } as unknown as ServerResponse;

        const handled = await browserHandler(req, res);
        expect(handled).toBe(true);
        expect(statusCode).toBe(409);
        const parsed = JSON.parse(bodyText) as Record<string, unknown>;
        expect(parsed.code).toBe("SESSION_CLOSE_TIMEOUT");
        expect(parsed.canForceKill).toBe(phase !== "run_finalization");
        if (phase === "run_finalization") {
          expect(String(parsed.error)).toContain("no force kill needed");
        }
      }
    });
  },
);
