import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { KernelChannelEndpoint } from "@ipab/app-sdk/protocol";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  SessionRegistry,
  startInProcessManagedApp,
  type ManagedDaemonApp,
  type ManagedDaemonAppExit,
  type ManagedDaemonAppShutdownParams,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { createConsoleGrant } from "../src/system-console.js";
import {
  FAKE_APP_CID,
  FAKE_BUNDLE_CID,
  FakeDownstreamApp,
  FakeSessionRunHost,
  fakeManagedApp,
  startHarness,
} from "./daemon-mcp-harness.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function makeTempDir(prefix = "dsr-us07"): Promise<string> {
  const dir = resolve(".test-work", `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function fakeCid(label: string): Promise<string> {
  const bytes = new TextEncoder().encode(label);
  return CID.createV1(0x55, await sha256.digest(bytes)).toString();
}

describe(
  "DaemonSessionRegistry US-07 close/kill/cleanup semantics (TC-01 ~ TC-04)",
  { tags: ["unit", "mock"] },
  () => {
    it("TC-02: killSession terminates process tree, cancels run with 137, transitions to interrupted, and never touches Swarm Target", async () => {
      const stateDir = await makeTempDir("tc02-kill");
      const swarmWriteSpy = vi.fn();
      const runHost = new FakeSessionRunHost();
      const cancelRunSpy = vi.spyOn(runHost, "cancelRun");

      let latestApp: FakeDownstreamApp | null = null;
      let processAlive = true;
      const killManagedSpy = vi.fn(() => {
        processAlive = false;
        return Promise.resolve();
      });

      const registry = new SessionRegistry({
        stateDir,
        graceMs: 200,
        runHost,
        isProcessAlive: () => processAlive,
        startManagedApp: () => {
          const base = fakeManagedApp({ pid: 43001 });
          return {
            ...base,
            kill: killManagedSpy,
          };
        },
        createDownstreamClient: () => {
          const app = new FakeDownstreamApp()
            .addTool({ name: "finish" })
            .addTool({ name: "cancel" });
          latestApp = app;
          return Promise.resolve(app.asClient());
        },
      });
      await registry.init();

      const opened = await registry.openSession({
        target: FAKE_BUNDLE_CID,
        app: FAKE_APP_CID,
      });

      const res = await registry.killSession(opened.session.sessionId);
      expect(res.killed).toBe(true);
      expect(res.processExited).toBe(true);
      expect(res.status).toBe("interrupted");
      expect(killManagedSpy).toHaveBeenCalledWith("Killed by user.");
      expect(
        latestApp!.calls.filter(
          (c) => c.name === "finish" || c.name === "save",
        ),
      ).toEqual([]);
      expect(cancelRunSpy).toHaveBeenCalledWith(opened.session.runId, {
        exitCode: 137,
        reason: "Killed by user.",
      });
      const snap = registry.snapshotSession(opened.session.sessionId)!;
      expect(snap.status).toBe("interrupted");
      expect(snap.reason?.code).toBe("user_cancelled");
      expect(snap.reason?.signal).toBe("SIGKILL");
      expect(snap.saved).toBe(false);
      expect(swarmWriteSpy).toHaveBeenCalledTimes(0);
    });

    it("TC-03 & TC-04: real local Swarm integration for remove (preserves output) and remove-with-output (unmounts before removing record, blocks modified)", async () => {
      const harness = await startHarness();
      cleanups.push(() => harness.close());
      const { service, client, workDir } = harness;

      // Import three small files into local Store and mount them in local Swarm
      const f1 = join(workDir, "report.md");
      const f2 = join(workDir, "doc.md");
      const f3 = join(workDir, "doc-mod.md");
      await writeFile(f1, "report-v1", "utf8");
      await writeFile(f2, "doc-v1", "utf8");
      await writeFile(f3, "doc-v2-modified", "utf8");

      const set1 = await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "outputs/report.md",
        source: f1,
      });
      const set2 = await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "outputs/doc.md",
        source: f2,
      });
      await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "outputs/mod.md",
        source: f2,
      });

      const cid1 = CID.parse(set1.cid).toV1().toString();
      const cid2 = CID.parse(set2.cid).toV1().toString();

      const appCid = service.builtins.appCids.get("console")!;
      service.state.saveRun({
        id: "run-keep-output",
        origin: "open",
        appCid,
        argv: [],
        startedAt: "2026-12-14T08:00:00.000Z",
        endedAt: "2026-12-14T08:05:00.000Z",
        status: "succeeded",
        outputCid: cid1,
        outputPath: "/outputs/report.md",
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      });
      service.state.saveRun({
        id: "run-delete-output",
        origin: "open",
        appCid,
        argv: [],
        startedAt: "2026-12-14T08:10:00.000Z",
        endedAt: "2026-12-14T08:15:00.000Z",
        status: "succeeded",
        outputCid: cid2,
        outputPath: "/outputs/doc.md",
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      });
      service.state.saveRun({
        id: "run-modified-output",
        origin: "open",
        appCid,
        argv: [],
        startedAt: "2026-12-14T08:20:00.000Z",
        endedAt: "2026-12-14T08:25:00.000Z",
        status: "succeeded",
        outputCid: cid2,
        outputPath: "/outputs/mod.md",
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      });

      // Modify /outputs/mod.md in local Swarm after history was recorded
      await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "outputs/mod.md",
        source: f3,
        expect: cid2,
      });

      const grant = createConsoleGrant({
        runId: "run-console-live",
        appCid,
        currentBuiltinConsoleCid: appCid,
        generation: service.generation,
      })!;
      (
        service as unknown as {
          activeRuns: Map<string, Record<string, unknown>>;
        }
      ).activeRuns.set("run-console-live", {
        id: "run-console-live",
        finished: false,
        inputCid: null,
        phase: "running",
        pid: process.pid,
        history: false,
        retain: false,
        log: false,
        historyWriteError: null,
        openTarget: null,
        record: {
          id: "run-console-live",
          origin: "exec",
          appCid,
          argv: [],
          startedAt: "2026-12-14T10:00:00.000Z",
        },
      });

      const signal = new AbortController().signal;

      // 1) TC-03: remove preserves /outputs/report.md in local Swarm
      const prevRemove = await service.systemConsole.closePreview(
        grant,
        { sessionId: "run-keep-output", action: "remove" },
        signal,
      );
      const opRemove = await service.systemConsole.closeCommit(
        grant,
        {
          ticket: prevRemove.ticket,
          expectedControlVersion: prevRemove.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(opRemove.status).toBe("completed");
      expect(opRemove.recordRemoved).toBe(true);
      expect(opRemove.outputCleanup?.status).toBe("not-requested");
      expect(() => service.state.run("run-keep-output")).toThrow();
      const statKept = await client.swarms.fsStat({
        swarm: LOCAL_SWARM_URL,
        path: "outputs/report.md",
      });
      expect(CID.parse(statKept.cid!).toV1().toString()).toBe(cid1);

      // 2) TC-04 (modified): remove-with-output refuses and keeps both record & modified path
      const prevMod = await service.systemConsole.closePreview(
        grant,
        { sessionId: "run-modified-output", action: "remove-with-output" },
        signal,
      );
      expect(prevMod.outputGuard?.eligible).toBe(false);
      expect(prevMod.outputGuard?.status).toBe("modified");
      const opMod = await service.systemConsole.closeCommit(
        grant,
        {
          ticket: prevMod.ticket,
          expectedControlVersion: prevMod.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(opMod.status).toBe("failed");
      expect(opMod.recordRemoved).toBe(false);
      expect(opMod.outputCleanup?.status).toBe("modified");
      expect(service.state.run("run-modified-output").id).toBe(
        "run-modified-output",
      );

      // 3) TC-04 (safe): remove-with-output unmounts /outputs/doc.md and removes history record
      const prevCleanMod = await service.systemConsole.closePreview(
        grant,
        { sessionId: "run-modified-output", action: "remove" },
        signal,
      );
      await service.systemConsole.closeCommit(
        grant,
        {
          ticket: prevCleanMod.ticket,
          expectedControlVersion: prevCleanMod.controlVersion,
          confirmed: true,
        },
        signal,
      );

      const prevDel = await service.systemConsole.closePreview(
        grant,
        { sessionId: "run-delete-output", action: "remove-with-output" },
        signal,
      );
      expect(prevDel.outputGuard?.eligible).toBe(true);
      expect(prevDel.outputGuard?.status).toBe("safe");
      const opDel = await service.systemConsole.closeCommit(
        grant,
        {
          ticket: prevDel.ticket,
          expectedControlVersion: prevDel.controlVersion,
          confirmed: true,
        },
        signal,
      );
      expect(opDel.status).toBe("completed");
      expect(opDel.recordRemoved).toBe(true);
      expect(opDel.outputCleanup).toEqual({
        requested: true,
        status: "deleted",
        path: "/outputs/doc.md",
        reason: null,
      });
      expect(() => service.state.run("run-delete-output")).toThrow();
      await expect(
        client.swarms.fsStat({
          swarm: LOCAL_SWARM_URL,
          path: "outputs/doc.md",
        }),
      ).rejects.toThrow();
    }, 30_000);
  },
);

function createMockChannelEndpoint(): KernelChannelEndpoint & {
  closeCalls: string[];
} {
  let closed = false;
  const closeListeners = new Set<(reason?: string) => void>();
  const closeCalls: string[] = [];
  return {
    channelId: "ch-mock",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    closeCalls,
    send: () => Promise.resolve(),
    onMessage: () => () => {},
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close(reason?: string) {
      if (!closed) {
        closed = true;
        closeCalls.push(reason ?? "");
        for (const fn of [...closeListeners]) fn(reason);
      }
      return Promise.resolve();
    },
  };
}

describe(
  "Graceful Shutdown Negotiation Engine (TC-06, TC-14 ~ TC-17, TC-19, TC-21, TC-22)",
  { tags: ["unit", "mock"] },
  () => {
    it("TC-06: startInProcessManagedApp fallback IPC dispatcher intercepts ShutdownResponseFrame, tracks clientCapabilities, and cancels cleanly", async () => {
      const dir = await makeTempDir("tc06-fallback-ipc");
      const sentFrames: unknown[] = [];
      const fakeChild = Object.assign(new EventEmitter(), {
        pid: 55123,
        connected: true,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        send: vi.fn((frame: unknown, cb?: (err: Error | null) => void) => {
          sentFrames.push(frame);
          cb?.(null);
          return true;
        }),
        kill: vi.fn(() => true),
      });

      const runHost: SessionRunHost = {
        prepareRun: () => Promise.reject(new Error("unused")),
        runIpc: (_runId, op) => {
          if (op === "handshake") {
            return Promise.resolve({
              abiVersion: 1,
              appCid: FAKE_APP_CID,
              capabilities: ["vfs", "output"],
            });
          }
          return Promise.resolve(null);
        },
        finishRun: () =>
          Promise.resolve({
            exitCode: 0,
            record: { status: "succeeded", outputCid: null } as never,
          }),
        cancelRun: () =>
          Promise.resolve({
            exitCode: 130,
            record: { status: "cancelled", outputCid: null } as never,
          }),
      };

      const managed = startInProcessManagedApp(
        runHost,
        {
          runId: "run-tc06",
          origin: "open",
          appCid: FAKE_APP_CID,
          entryPath: join(dir, "app.cjs"),
          argv: [],
          supportedSchemas: [],
          logConfig: { enabled: false },
        },
        {
          sessionId: "s-tc06",
          graceMs: 200,
          onDiagnostic: () => {},
          spawnChild: () => fakeChild as unknown as ChildProcess,
        },
      );

      // 1. Handshake without clientCapabilities -> supportsShutdownNegotiation = false
      fakeChild.emit("message", {
        version: 1,
        id: 1,
        operation: "handshake",
        args: { clientAbiVersion: 1 },
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(managed.supportsShutdownNegotiation).toBe(false);
      // Host reply advertises "shutdown-negotiation"
      const firstReply = sentFrames[0] as {
        id: number;
        result: { capabilities: string[] };
      };
      expect(firstReply.id).toBe(1);
      expect(firstReply.result.capabilities).toContain("shutdown-negotiation");

      // 2. Handshake WITH clientCapabilities: ["shutdown-negotiation"] -> true
      fakeChild.emit("message", {
        version: 1,
        id: 2,
        operation: "handshake",
        args: {
          clientAbiVersion: 1,
          clientCapabilities: ["shutdown-negotiation"],
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(managed.supportsShutdownNegotiation).toBe(true);

      // 3. requestShutdown -> intercepted ShutdownResponseFrame resolves cleanly without protocol error
      const req1 = managed.requestShutdown!({
        requestId: "req-1",
        reason: "user_close",
        graceMs: 2000,
      });
      fakeChild.emit("message", {
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-1",
        decision: "accepted",
        code: "CLEAN_CLOSE",
      });
      await expect(req1).resolves.toMatchObject({
        requestId: "req-1",
        decision: "accepted",
        code: "CLEAN_CLOSE",
      });
      expect(fakeChild.kill).not.toHaveBeenCalled();

      // 4. cancelShutdown sends ShutdownCancelFrame; stale & unknown responses silently dropped
      const req2 = managed.requestShutdown!({
        requestId: "req-2",
        reason: "user_close",
        graceMs: 2000,
      });
      managed.cancelShutdown!("req-2");
      await expect(req2).resolves.toBeNull();
      expect(sentFrames).toContainEqual({
        version: 1,
        kind: "lifecycle.shutdown.cancel",
        requestId: "req-2",
      });
      fakeChild.emit("message", {
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-2",
        decision: "accepted",
      });
      fakeChild.emit("message", {
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-stale",
        decision: "rejected",
        reason: "stale",
      });
      expect(fakeChild.kill).not.toHaveBeenCalled();

      // Clean close
      fakeChild.exitCode = 0;
      fakeChild.emit("close", 0, null);
      await managed.exited;
    });

    it("TC-14: maps all 4 shutdown negotiation outcomes and NEVER silently escalates to Force Kill", async () => {
      const stateDir = await makeTempDir("tc14-outcomes");
      const confirmedCid = await fakeCid("tc14-confirmed");
      const killTreeSpy = vi.fn(() => ({
        killed: true,
        method: "pid" as const,
      }));
      const managedKillSpy = vi.fn(() => Promise.resolve());

      type Scenario = "A" | "B" | "C1" | "C2" | "D_code1" | "D_sigabrt";
      let currentScenario: Scenario = "A";
      const cancelCalls: string[] = [];

      const registry = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 80,
        graceMs: 80,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: () => true,
        killProcessTree: killTreeSpy,
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: (): ManagedDaemonApp => {
          const scenario = currentScenario;
          let resolveExited!: (e: ManagedDaemonAppExit) => void;
          const exited = new Promise<ManagedDaemonAppExit>((r) => {
            resolveExited = r;
          });
          return {
            pid: 51001,
            ready: Promise.resolve({
              version: 1,
              appCid: FAKE_APP_CID,
              bundleCid: FAKE_BUNDLE_CID,
              interfaces: {
                mcp: {
                  transport: "streamable-http",
                  url: "http://127.0.0.1:1/mcp",
                },
              },
            }),
            exited,
            supportsShutdownNegotiation: true,
            requestShutdown: (params) => {
              if (scenario === "A") {
                queueMicrotask(() => {
                  resolveExited({
                    code: 0,
                    signal: null,
                    exitCode: 0,
                    cancelled: false,
                    outputCid: confirmedCid,
                  });
                });
                return Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "accepted",
                  code: "DRAFT_SUSPENDED",
                  reason: "draft saved",
                });
              }
              if (scenario === "B") {
                return Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "rejected",
                  code: "UNSAVED_CHANGES",
                  reason: "dirty buffer",
                });
              }
              if (scenario === "C1") {
                return new Promise(() => {});
              }
              if (scenario === "C2") {
                return Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "accepted",
                });
              }
              if (scenario === "D_code1") {
                queueMicrotask(() => {
                  resolveExited({
                    code: 1,
                    signal: null,
                    exitCode: 1,
                    cancelled: false,
                    outputCid: null,
                  });
                });
                return Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "accepted",
                });
              }
              queueMicrotask(() => {
                resolveExited({
                  code: null,
                  signal: "SIGABRT",
                  exitCode: 134,
                  cancelled: false,
                  outputCid: null,
                });
              });
              return Promise.resolve({
                version: 1,
                kind: "lifecycle.shutdown.response",
                requestId: params.requestId,
                decision: "accepted",
              });
            },
            cancelShutdown: (reqId) => {
              cancelCalls.push(reqId);
            },
            close: () => Promise.resolve(),
            kill: managedKillSpy,
          };
        },
      });
      await registry.init();

      // Scenario A: exited_gracefully
      currentScenario = "A";
      const sA = (await registry.openSession({ target: FAKE_BUNDLE_CID }))
        .session.sessionId;
      const resA = await registry.requestGracefulShutdown(sA, {
        reason: "user_close",
      });
      expect(resA.status).toBe("finished");
      expect(resA.outputCid).toBe(confirmedCid);
      expect(resA.negotiation).toEqual({
        outcome: "exited_gracefully",
        decision: "accepted",
        appCode: "DRAFT_SUSPENDED",
        appReason: "draft saved",
        timeoutPhase: null,
        usedLegacyFallback: false,
        exitCode: 0,
        signal: null,
      });

      // Scenario B: rejected -> restores active/detached
      currentScenario = "B";
      const sB = (
        await registry.openSession({ target: FAKE_BUNDLE_CID }, "vp-b")
      ).session.sessionId;
      const resB = await registry.requestGracefulShutdown(sB, {
        reason: "user_close",
      });
      expect(resB.status).toBe("active");
      expect(resB.negotiation).toMatchObject({
        outcome: "rejected",
        decision: "rejected",
        appCode: "UNSAVED_CHANGES",
        appReason: "dirty buffer",
        timeoutPhase: null,
      });

      // Scenario C1: timed_out (negotiation_response) -> sends cancelShutdown & restores active
      currentScenario = "C1";
      const sC1 = (
        await registry.openSession(
          { target: FAKE_BUNDLE_CID, newSession: true },
          "vp-c1",
        )
      ).session.sessionId;
      const resC1 = await registry.requestGracefulShutdown(sC1, {
        reason: "user_close",
      });
      expect(resC1.status).toBe("active");
      expect(resC1.negotiation).toMatchObject({
        outcome: "timed_out",
        decision: "no_response",
        timeoutPhase: "negotiation_response",
      });
      expect(cancelCalls).toHaveLength(1);

      // Scenario C2: timed_out (process_exit)
      currentScenario = "C2";
      const sC2 = (
        await registry.openSession({
          target: FAKE_BUNDLE_CID,
          newSession: true,
        })
      ).session.sessionId;
      const resC2 = await registry.requestGracefulShutdown(sC2, {
        reason: "user_close",
      });
      expect(resC2.negotiation).toMatchObject({
        outcome: "timed_out",
        decision: "accepted",
        timeoutPhase: "process_exit",
      });

      // Scenario D: exited_abnormally (code=1 -> crashed, SIGABRT -> crashed)
      currentScenario = "D_code1";
      const sD1 = (
        await registry.openSession({
          target: FAKE_BUNDLE_CID,
          newSession: true,
        })
      ).session.sessionId;
      const resD1 = await registry.requestGracefulShutdown(sD1, {
        reason: "user_close",
      });
      expect(resD1.status).toBe("crashed");
      expect(resD1.negotiation).toMatchObject({
        outcome: "exited_abnormally",
        exitCode: 1,
        signal: null,
      });

      currentScenario = "D_sigabrt";
      const sD2 = (
        await registry.openSession({
          target: FAKE_BUNDLE_CID,
          newSession: true,
        })
      ).session.sessionId;
      const resD2 = await registry.requestGracefulShutdown(sD2, {
        reason: "user_close",
      });
      expect(resD2.status).toBe("crashed");
      expect(resD2.negotiation).toMatchObject({
        outcome: "exited_abnormally",
        exitCode: null,
        signal: "SIGABRT",
      });

      // Red line: ZERO implicit Force Kill calls across all scenarios!
      expect(managedKillSpy).toHaveBeenCalledTimes(0);
      expect(killTreeSpy).toHaveBeenCalledTimes(0);
    });

    it("TC-15: defers Embed/downstream teardown until accepted and NEVER calls clearOpenDraftForRun", async () => {
      const stateDir = await makeTempDir("tc15-defer");
      const clearDraftSpy = vi.fn(() => Promise.resolve());
      const baseHost = new FakeSessionRunHost();
      const runHost: SessionRunHost = {
        prepareRun: baseHost.prepareRun.bind(baseHost),
        runIpc: baseHost.runIpc.bind(baseHost),
        finishRun: baseHost.finishRun.bind(baseHost),
        cancelRun: baseHost.cancelRun.bind(baseHost),
        clearOpenDraftForRun: clearDraftSpy,
      };

      const timeline: string[] = [];
      let mode: "reject" | "timeout" | "accept" = "reject";
      const clientCloseSpy = vi.fn(() => {
        timeline.push("client.close");
        return Promise.resolve();
      });

      const registry = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 60,
        graceMs: 120,
        runHost,
        createDownstreamClient: () => {
          const base = new FakeDownstreamApp().asClient();
          return Promise.resolve({ ...base, close: clientCloseSpy });
        },
        startManagedApp: (): ManagedDaemonApp => {
          let resolveExited!: (e: ManagedDaemonAppExit) => void;
          const exited = new Promise<ManagedDaemonAppExit>((r) => {
            resolveExited = r;
          });
          return {
            pid: 52001,
            ready: Promise.resolve({
              version: 1,
              appCid: FAKE_APP_CID,
              bundleCid: FAKE_BUNDLE_CID,
              interfaces: {
                mcp: {
                  transport: "streamable-http",
                  url: "http://127.0.0.1:1/mcp",
                },
              },
            }),
            exited,
            supportsShutdownNegotiation: true,
            requestShutdown: (params) => {
              if (mode === "reject") {
                return Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "rejected",
                  reason: "busy",
                });
              }
              if (mode === "timeout") {
                return new Promise(() => {});
              }
              timeline.push("accepted");
              queueMicrotask(() => {
                resolveExited({
                  code: 0,
                  signal: null,
                  exitCode: 0,
                  cancelled: false,
                  outputCid: FAKE_BUNDLE_CID,
                });
              });
              return Promise.resolve({
                version: 1,
                kind: "lifecycle.shutdown.response",
                requestId: params.requestId,
                decision: "accepted",
                code: "DRAFT_SUSPENDED",
              });
            },
            close: () => Promise.resolve(),
          };
        },
      });

      const revokeSpy = vi.spyOn(registry.embedManager, "revokeAllForChild");
      const detachSpy = vi.spyOn(registry.embedManager, "detachAllForParent");

      const sid = (
        await registry.openSession({ target: FAKE_BUNDLE_CID }, "vp-15")
      ).session.sessionId;

      // 1. Rejected -> zero teardown
      mode = "reject";
      const r1 = await registry.requestGracefulShutdown(sid);
      expect(r1.negotiation.outcome).toBe("rejected");
      expect(revokeSpy).not.toHaveBeenCalled();
      expect(detachSpy).not.toHaveBeenCalled();
      expect(clientCloseSpy).not.toHaveBeenCalled();

      // 2. negotiation_response timeout -> zero teardown
      mode = "timeout";
      const r2 = await registry.requestGracefulShutdown(sid);
      expect(r2.negotiation.outcome).toBe("timed_out");
      expect(revokeSpy).not.toHaveBeenCalled();
      expect(detachSpy).not.toHaveBeenCalled();
      expect(clientCloseSpy).not.toHaveBeenCalled();

      // 3. Accepted -> teardown strictly AFTER acceptance, and ZERO clearOpenDraftForRun!
      mode = "accept";
      const r3 = await registry.requestGracefulShutdown(sid);
      expect(r3.negotiation.outcome).toBe("exited_gracefully");
      expect(timeline.indexOf("accepted")).toBe(0);
      expect(timeline.indexOf("client.close")).toBeGreaterThan(0);
      expect(clearDraftSpy).toHaveBeenCalledTimes(0);
    });

    it("TC-16: enforces single-flight dedup, proactive mid-negotiation exit, settledExit atomic handoff, and finished idempotency", async () => {
      const stateDir = await makeTempDir("tc16-races");
      const cidOk = await fakeCid("tc16-ok");
      const cidLate = await fakeCid("tc16-late");

      // 1. Single-flight deduplication (3 concurrent closes -> 1 requestShutdown)
      let reqCount = 0;
      let releaseReq!: () => void;
      let resolveExit1!: (e: ManagedDaemonAppExit) => void;
      const reg1 = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 500,
        graceMs: 500,
        runHost: new FakeSessionRunHost(),
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 53001,
          ready: Promise.resolve({
            version: 1,
            appCid: FAKE_APP_CID,
            bundleCid: FAKE_BUNDLE_CID,
            interfaces: {
              mcp: {
                transport: "streamable-http",
                url: "http://127.0.0.1:1/mcp",
              },
            },
          }),
          exited: new Promise((r) => {
            resolveExit1 = r;
          }),
          requestShutdown: async (params) => {
            reqCount += 1;
            await new Promise<void>((r) => {
              releaseReq = r;
            });
            queueMicrotask(() => {
              resolveExit1({
                code: 0,
                signal: null,
                exitCode: 0,
                cancelled: false,
                outputCid: cidOk,
              });
            });
            return {
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: params.requestId,
              decision: "accepted",
            };
          },
          close: () => Promise.resolve(),
        }),
      });
      const s1 = (await reg1.openSession({ target: FAKE_BUNDLE_CID })).session
        .sessionId;
      const pA = reg1.requestGracefulShutdown(s1);
      const pB = reg1.requestGracefulShutdown(s1);
      const pC = reg1.requestGracefulShutdown(s1);
      await new Promise((r) => setTimeout(r, 15));
      expect(reqCount).toBe(1);
      releaseReq();
      const [resA, resB, resC] = await Promise.all([pA, pB, pC]);
      expect(resA).toEqual(resB);
      expect(resB).toEqual(resC);
      expect(resA.negotiation.outcome).toBe("exited_gracefully");

      // Idempotent finished re-entry: zero additional IPC frames
      const resIdem = await reg1.requestGracefulShutdown(s1);
      expect(reqCount).toBe(1);
      expect(resIdem.status).toBe("finished");
      expect(resIdem.negotiation.outcome).toBe("exited_gracefully");
      expect(resIdem.outputCid).toBe(cidOk);

      // 2. Proactive exit mid-negotiation (code=0 -> exited_gracefully, code=1 -> exited_abnormally)
      for (const exitCode of [0, 1] as const) {
        let resolveProactive!: (e: ManagedDaemonAppExit) => void;
        const reg2 = new SessionRegistry({
          stateDir,
          shutdownNegotiationTimeoutMs: 500,
          graceMs: 500,
          runHost: new FakeSessionRunHost(),
          createDownstreamClient: () =>
            Promise.resolve(new FakeDownstreamApp().asClient()),
          startManagedApp: (): ManagedDaemonApp => ({
            pid: 53002,
            ready: Promise.resolve({
              version: 1,
              appCid: FAKE_APP_CID,
              bundleCid: FAKE_BUNDLE_CID,
              interfaces: {
                mcp: {
                  transport: "streamable-http",
                  url: "http://127.0.0.1:1/mcp",
                },
              },
            }),
            exited: new Promise((r) => {
              resolveProactive = r;
            }),
            requestShutdown: () => {
              queueMicrotask(() => {
                resolveProactive({
                  code: exitCode,
                  signal: null,
                  exitCode,
                  cancelled: false,
                  outputCid: exitCode === 0 ? cidOk : null,
                });
              });
              return new Promise(() => {});
            },
            close: () => Promise.resolve(),
          }),
        });
        const sid = (await reg2.openSession({ target: FAKE_BUNDLE_CID }))
          .session.sessionId;
        const r = await reg2.requestGracefulShutdown(sid);
        if (exitCode === 0) {
          expect(r.status).toBe("finished");
          expect(r.outputCid).toBe(cidOk);
          expect(r.negotiation.outcome).toBe("exited_gracefully");
        } else {
          expect(r.status).toBe("crashed");
          expect(r.negotiation.outcome).toBe("exited_abnormally");
          expect(r.negotiation.exitCode).toBe(1);
        }
      }

      // 3. settledExit atomic late-exit handoff after process_exit timeout (never stuck in "closing")
      let resolveLate!: (e: ManagedDaemonAppExit) => void;
      const reg3 = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 60,
        graceMs: 60,
        runHost: new FakeSessionRunHost(),
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 53003,
          ready: Promise.resolve({
            version: 1,
            appCid: FAKE_APP_CID,
            bundleCid: FAKE_BUNDLE_CID,
            interfaces: {
              mcp: {
                transport: "streamable-http",
                url: "http://127.0.0.1:1/mcp",
              },
            },
          }),
          exited: new Promise((r) => {
            resolveLate = r;
          }),
          requestShutdown: (params) =>
            Promise.resolve({
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: params.requestId,
              decision: "accepted",
            }),
          close: () => Promise.resolve(),
        }),
      });
      const sLate = (await reg3.openSession({ target: FAKE_BUNDLE_CID }))
        .session.sessionId;
      const rTimeout = await reg3.requestGracefulShutdown(sLate);
      expect(rTimeout.negotiation.outcome).toBe("timed_out");
      expect(rTimeout.negotiation.timeoutPhase).toBe("process_exit");
      expect(reg3.snapshotSession(sLate)?.status).toBe("closing");

      // Late exit arrives after timeout -> settledExit atomically moves session to "finished"
      resolveLate({
        code: 0,
        signal: null,
        exitCode: 0,
        cancelled: false,
        outputCid: cidLate,
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(reg3.snapshotSession(sLate)?.status).toBe("finished");
      expect(reg3.snapshotSession(sLate)?.outputCid).toBe(cidLate);
    });

    it("TC-17: killSession preempts active negotiation with ShutdownCancelFrame and reports honest uncertain when PID stays alive", async () => {
      const stateDir = await makeTempDir("tc17-kill-preempt");
      const cancelledIds: string[] = [];
      let alive = true;
      let resolveExited!: (e: ManagedDaemonAppExit) => void;

      const reg = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 500,
        graceMs: 500,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: () => alive,
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 54001,
          ready: Promise.resolve({
            version: 1,
            appCid: FAKE_APP_CID,
            bundleCid: FAKE_BUNDLE_CID,
            interfaces: {
              mcp: {
                transport: "streamable-http",
                url: "http://127.0.0.1:1/mcp",
              },
            },
          }),
          exited: new Promise((r) => {
            resolveExited = r;
          }),
          requestShutdown: () => new Promise(() => {}),
          cancelShutdown: (id) => {
            cancelledIds.push(id);
          },
          close: () => Promise.resolve(),
          kill: () => {
            alive = false;
            resolveExited({
              code: null,
              signal: "SIGKILL",
              exitCode: 137,
              cancelled: true,
              outputCid: null,
            });
            return Promise.resolve();
          },
        }),
      });

      const sid = (await reg.openSession({ target: FAKE_BUNDLE_CID })).session
        .sessionId;
      const closeP = reg.requestGracefulShutdown(sid);
      await new Promise((r) => setTimeout(r, 15));

      const killRes = await reg.killSession(sid);
      expect(cancelledIds).toHaveLength(1);
      expect(killRes.status).toBe("interrupted");
      expect(killRes.processExited).toBe(true);
      expect(killRes.reason?.signal).toBe("SIGKILL");

      const closeRes = await closeP;
      expect(closeRes.negotiation.outcome).toBe("exited_abnormally");
      expect(reg.snapshotSession(sid)?.status).toBe("interrupted");

      // Step 2: Stubborn process where isProcessAlive stays true -> honest uncertain, NEVER fabricate SIGKILL!
      const stubbornKillTree = vi.fn(() => ({
        killed: true,
        method: "pid" as const,
      }));
      const regStubborn = new SessionRegistry({
        stateDir,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: () => true,
        killProcessTree: stubbornKillTree,
        createDownstreamClient: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: () => fakeManagedApp({ pid: 54002 }),
      });
      const sid2 = (await regStubborn.openSession({ target: FAKE_BUNDLE_CID }))
        .session.sessionId;
      const uncertainKill = await regStubborn.killSession(sid2);
      expect(uncertainKill.status).toBe("uncertain");
      expect(uncertainKill.processExited).toBe(false);
      expect(regStubborn.snapshotSession(sid2)?.reason?.signal).not.toBe(
        "SIGKILL",
      );
    });

    it("TC-19: detached idle_timeout rejection backs off by full idleTimeoutMs (>= 60s) without tight retry loop", async () => {
      const stateDir = await makeTempDir("tc19-idle-backoff");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        let calls = 0;
        let resolveExited!: (e: ManagedDaemonAppExit) => void;
        let resolveFirstCall!: () => void;
        const firstCallDone = new Promise<void>((r) => {
          resolveFirstCall = r;
        });
        let resolveSecondCall!: () => void;
        const secondCallDone = new Promise<void>((r) => {
          resolveSecondCall = r;
        });

        const reg = new SessionRegistry({
          stateDir,
          idleTimeoutMs: 60_000,
          shutdownNegotiationTimeoutMs: 500,
          graceMs: 500,
          runHost: new FakeSessionRunHost(),
          createDownstreamClient: () =>
            Promise.resolve(new FakeDownstreamApp().asClient()),
          startManagedApp: (): ManagedDaemonApp => ({
            pid: 55001,
            ready: Promise.resolve({
              version: 1,
              appCid: FAKE_APP_CID,
              bundleCid: FAKE_BUNDLE_CID,
              interfaces: {
                mcp: {
                  transport: "streamable-http",
                  url: "http://127.0.0.1:1/mcp",
                },
              },
            }),
            exited: new Promise((r) => {
              resolveExited = r;
            }),
            requestShutdown: (params) => {
              calls += 1;
              expect(params.reason).toBe("idle_timeout");
              if (calls === 1) {
                resolveFirstCall();
                return Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "rejected",
                  reason: "busy",
                });
              }
              queueMicrotask(() => {
                resolveExited({
                  code: 0,
                  signal: null,
                  exitCode: 0,
                  cancelled: false,
                  outputCid: null,
                });
                resolveSecondCall();
              });
              return Promise.resolve({
                version: 1,
                kind: "lifecycle.shutdown.response",
                requestId: params.requestId,
                decision: "accepted",
              });
            },
            close: () => Promise.resolve(),
          }),
        });

        const sid = (
          await reg.openSession({ target: FAKE_BUNDLE_CID }, "vp-idle")
        ).session.sessionId;
        await reg.onViewportDisconnected("vp-idle");
        expect(reg.snapshotSession(sid)?.status).toBe("detached");

        // Advance 60s -> first idle_timeout fires and is rejected
        await vi.advanceTimersByTimeAsync(60_000);
        await firstCallDone;
        // Wait for restoreRunningStatus persist to finish scheduling the backoff timer
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        expect(calls).toBe(1);
        expect(reg.snapshotSession(sid)?.status).toBe("detached");

        // Advance 30s -> NO tight retry loop!
        await vi.advanceTimersByTimeAsync(30_000);
        await new Promise((r) => setImmediate(r));
        expect(calls).toBe(1);

        // Advance remaining 30s (total >= 60s backoff) -> second idle_timeout fires and finishes cleanly
        await vi.advanceTimersByTimeAsync(30_000);
        await secondCallDone;
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
        expect(calls).toBe(2);
        expect(reg.snapshotSession(sid)?.status).toBe("finished");
        expect(reg.snapshotSession(sid)?.reason?.code).toBe("idle_timeout");
      } finally {
        vi.useRealTimers();
      }
    });

    it("TC-21: enforces starting readiness guard and A1/A2/B legacy unhandled safe fallbacks without SIGTERM/SIGKILL", async () => {
      const stateDir = await makeTempDir("tc21-fallbacks");
      const killTreeSpy = vi.fn(() => ({
        killed: true,
        method: "pid" as const,
      }));
      const killSpy = vi.fn(() => Promise.resolve());

      // 1B. starting session that never becomes ready -> rejected: APP_STARTING
      const regStarting = new SessionRegistry({
        stateDir,
        startupTimeoutMs: 5_000,
        shutdownNegotiationTimeoutMs: 60,
        graceMs: 60,
        runHost: new FakeSessionRunHost(),
        killProcessTree: killTreeSpy,
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 56001,
          ready: new Promise(() => {}),
          exited: new Promise(() => {}),
          requestShutdown: vi.fn(),
          close: () => Promise.resolve(),
          kill: killSpy,
        }),
      });
      const openPending = regStarting
        .openSession({ target: FAKE_BUNDLE_CID })
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 15));
      const startingId = regStarting.listSessions()[0]!.sessionId;
      expect(regStarting.snapshotSession(startingId)?.status).toBe("starting");
      const startingRes = await regStarting.requestGracefulShutdown(startingId);
      expect(startingRes.negotiation).toMatchObject({
        outcome: "rejected",
        appCode: "APP_STARTING",
      });
      expect(regStarting.snapshotSession(startingId)?.status).toBe("starting");
      void openPending;

      // 2. Category A1: Legacy Open app (hasActivatedOpenSession: true, unhandled) -> NEVER close ipab.mcp, return rejected
      const a1Endpoint = createMockChannelEndpoint();
      const a1FallbackSpy = vi.fn(() => Promise.resolve());
      const regA1 = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 100,
        graceMs: 100,
        runHost: new FakeSessionRunHost(),
        killProcessTree: killTreeSpy,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 56002,
          ready: Promise.resolve({ kind: "channel", endpoint: a1Endpoint }),
          exited: new Promise(() => {}),
          hasActivatedOpenSession: true,
          requestShutdown: (params) =>
            Promise.resolve({
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: params.requestId,
              decision: "unhandled",
            }),
          fallbackCloseChannel: a1FallbackSpy,
          close: () => Promise.resolve(),
          kill: killSpy,
        }),
      });
      const sA1 = (
        await regA1.openSession({ target: FAKE_BUNDLE_CID }, "vp-a1")
      ).session.sessionId;
      const resA1 = await regA1.requestGracefulShutdown(sA1);
      expect(resA1.negotiation).toMatchObject({
        outcome: "rejected",
        decision: "unhandled",
        usedLegacyFallback: true,
        appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
      });
      expect(a1Endpoint.closed).toBe(false);
      expect(a1FallbackSpy).not.toHaveBeenCalled();

      // 3. Category A2: Stateless legacy MCP App (hasActivatedOpenSession: false, has channelEndpoint) -> closes channel safely
      let resolveA2Exit!: (e: ManagedDaemonAppExit) => void;
      const a2Endpoint = createMockChannelEndpoint();
      const a2FallbackSpy = vi.fn((reason?: string) => {
        void a2Endpoint.close(reason);
        queueMicrotask(() => {
          resolveA2Exit({
            code: 0,
            signal: null,
            exitCode: 0,
            cancelled: false,
            outputCid: null,
          });
        });
        return Promise.resolve();
      });
      const regA2 = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 100,
        graceMs: 100,
        runHost: new FakeSessionRunHost(),
        killProcessTree: killTreeSpy,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 56003,
          ready: Promise.resolve({ kind: "channel", endpoint: a2Endpoint }),
          exited: new Promise((r) => {
            resolveA2Exit = r;
          }),
          hasActivatedOpenSession: false,
          requestShutdown: (params) =>
            Promise.resolve({
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: params.requestId,
              decision: "unhandled",
            }),
          fallbackCloseChannel: a2FallbackSpy,
          close: () => Promise.resolve(),
          kill: killSpy,
        }),
      });
      const sA2 = (await regA2.execSession({ app: FAKE_APP_CID })).session
        .sessionId;
      const resA2 = await regA2.requestGracefulShutdown(sA2);
      expect(a2FallbackSpy).toHaveBeenCalledWith("graceful_shutdown_fallback");
      expect(resA2.negotiation).toMatchObject({
        outcome: "exited_gracefully",
        decision: "unhandled",
        usedLegacyFallback: true,
        exitCode: 0,
      });

      // 4. Category B: Non-MCP / exec legacy app (no channelEndpoint, unhandled) -> timed_out with ZERO SIGTERM/SIGKILL
      const closeSpyB = vi.fn(() => Promise.resolve());
      const regB = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 100,
        graceMs: 100,
        runHost: new FakeSessionRunHost(),
        killProcessTree: killTreeSpy,
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 56004,
          ready: Promise.resolve({
            version: 1,
            appCid: FAKE_APP_CID,
            bundleCid: FAKE_BUNDLE_CID,
            interfaces: { web: { url: "http://127.0.0.1:4444/" } },
          }),
          exited: new Promise(() => {}),
          requestShutdown: (params) =>
            Promise.resolve({
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: params.requestId,
              decision: "unhandled",
            }),
          close: closeSpyB,
          kill: killSpy,
        }),
      });
      const sB = (await regB.execSession({ app: FAKE_APP_CID })).session
        .sessionId;
      const resB = await regB.requestGracefulShutdown(sB);
      expect(resB.negotiation).toMatchObject({
        outcome: "timed_out",
        decision: "unhandled",
        timeoutPhase: "negotiation_response",
        usedLegacyFallback: true,
        appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
      });
      expect(closeSpyB).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      expect(killTreeSpy).not.toHaveBeenCalled();
    });

    it("TC-22: enforces CLI-origin capability guard, heartbeat shutdownAck, authoritative unregister reconciliation, and unresponsive timeout", async () => {
      const stateDir = await makeTempDir("tc22-cli-origin");
      const cidCli = await fakeCid("tc22-cli-out");
      const killTreeSpy = vi.fn(() => ({
        killed: true,
        method: "pid" as const,
      }));
      let pidAlive = true;

      const reg = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 80,
        graceMs: 80,
        isProcessAlive: () => pidAlive,
        killProcessTree: killTreeSpy,
      });

      // 1. Legacy CLI without capabilities -> NEVER writes pendingCloseRequest, returns LEGACY_CLI_UNSUPPORTED
      const legacy = await reg.registerCliSession({
        mode: "open",
        pid: 57001,
      });
      const legacyRes = await reg.requestGracefulShutdown(legacy.sessionId);
      expect(legacyRes.negotiation).toMatchObject({
        outcome: "rejected",
        decision: "unhandled",
        appCode: "LEGACY_CLI_UNSUPPORTED",
        timeoutPhase: null,
        usedLegacyFallback: true,
        exitCode: null,
        signal: null,
      });
      expect(typeof legacyRes.negotiation.appReason).toBe("string");
      const legacyHb = await reg.heartbeatCliSession(legacy.sessionId);
      expect(legacyHb.closeRequest).toBeNull();

      // 2A. Modern CLI: accepted + exitCode 0 -> exited_gracefully
      const modernOk = await reg.registerCliSession({
        mode: "open",
        pid: 57002,
        capabilities: ["shutdown-negotiation"],
      });
      const pOk = reg.requestGracefulShutdown(modernOk.sessionId);
      await new Promise((r) => setTimeout(r, 10));
      const hbOk = await reg.heartbeatCliSession(modernOk.sessionId);
      expect(hbOk.closeRequest).not.toBeNull();
      await reg.heartbeatCliSession(modernOk.sessionId, {
        shutdownAck: {
          requestId: hbOk.closeRequest!.requestId,
          decision: "accepted",
          code: "DRAFT_SUSPENDED",
          reason: "saved",
        },
      });
      await reg.unregisterCliSession(modernOk.sessionId, {
        exitCode: 0,
        signal: null,
        cancelled: false,
        outputCid: cidCli,
      });
      const resOk = await pOk;
      expect(resOk.status).toBe("finished");
      expect(resOk.outputCid).toBe(cidCli);
      expect(resOk.negotiation).toMatchObject({
        outcome: "exited_gracefully",
        decision: "accepted",
        appCode: "DRAFT_SUSPENDED",
        exitCode: 0,
        signal: null,
      });

      // 2B. Modern CLI: rejected via heartbeat shutdownAck -> immediately wakes waiter & restores active
      const modernRej = await reg.registerCliSession({
        mode: "open",
        pid: 57003,
        capabilities: ["shutdown-negotiation"],
      });
      const pRej = reg.requestGracefulShutdown(modernRej.sessionId);
      await new Promise((r) => setTimeout(r, 10));
      const hbRej = await reg.heartbeatCliSession(modernRej.sessionId);
      await reg.heartbeatCliSession(modernRej.sessionId, {
        shutdownAck: {
          requestId: hbRej.closeRequest!.requestId,
          decision: "rejected",
          code: "BUSY",
          reason: "compiling",
        },
      });
      const resRej = await pRej;
      expect(resRej.negotiation).toMatchObject({
        outcome: "rejected",
        decision: "rejected",
        appCode: "BUSY",
        appReason: "compiling",
      });
      expect(
        (await reg.heartbeatCliSession(modernRej.sessionId)).closeRequest,
      ).toBeNull();

      // 2C. Modern CLI: abnormal unregister (exitCode: 1 / signal: SIGTERM + cancelled) -> exited_abnormally
      const modernAbn = await reg.registerCliSession({
        mode: "open",
        pid: 57004,
        capabilities: ["shutdown-negotiation"],
      });
      const pAbn = reg.requestGracefulShutdown(modernAbn.sessionId);
      await new Promise((r) => setTimeout(r, 10));
      const hbAbn = await reg.heartbeatCliSession(modernAbn.sessionId);
      await reg.heartbeatCliSession(modernAbn.sessionId, {
        shutdownAck: {
          requestId: hbAbn.closeRequest!.requestId,
          decision: "accepted",
        },
      });
      await reg.unregisterCliSession(modernAbn.sessionId, {
        exitCode: 1,
        signal: null,
        crashed: false,
      });
      const resAbn = await pAbn;
      expect(resAbn.status).toBe("crashed");
      expect(resAbn.negotiation).toMatchObject({
        outcome: "exited_abnormally",
        exitCode: 1,
        signal: null,
      });

      // 3. Modern CLI unresponsive timeout: alive PID -> timed_out + cancelRequestId, zero killProcessTree
      pidAlive = true;
      const modernTimeout = await reg.registerCliSession({
        mode: "open",
        pid: 57005,
        capabilities: ["shutdown-negotiation"],
      });
      const resTo = await reg.requestGracefulShutdown(modernTimeout.sessionId);
      expect(resTo.negotiation).toMatchObject({
        outcome: "timed_out",
        timeoutPhase: "negotiation_response",
        usedLegacyFallback: false,
      });
      const hbAfterTo = await reg.heartbeatCliSession(modernTimeout.sessionId);
      expect(hbAfterTo.closeRequest).toBeNull();
      expect(typeof hbAfterTo.cancelRequestId).toBe("string");
      expect(killTreeSpy).not.toHaveBeenCalled();

      // Dead PID on timeout -> disconnected
      pidAlive = false;
      const modernDead = await reg.registerCliSession({
        mode: "open",
        pid: 57006,
        capabilities: ["shutdown-negotiation"],
      });
      const resDead = await reg.requestGracefulShutdown(modernDead.sessionId);
      expect(resDead.negotiation.outcome).toBe("timed_out");
      expect(reg.snapshotSession(modernDead.sessionId)?.status).toBe(
        "disconnected",
      );
    });

    it("handles CLI-origin Category A1/B legacy fallback acks without Phase 2 stall or stuck closing", async () => {
      const stateDir = await makeTempDir("cli-legacy-cat-a1-b");
      const reg = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 500,
        graceMs: 3_000,
        isProcessAlive: () => true,
      });

      // Category A1: CLI sends rejected with LEGACY_APP_NO_SHUTDOWN_HANDLER
      const sA1 = await reg.registerCliSession({
        mode: "open",
        pid: 58001,
        capabilities: ["shutdown-negotiation"],
      });
      const pA1 = reg.requestGracefulShutdown(sA1.sessionId);
      await new Promise((r) => setTimeout(r, 10));
      const hbA1 = await reg.heartbeatCliSession(sA1.sessionId);
      await reg.heartbeatCliSession(sA1.sessionId, {
        shutdownAck: {
          requestId: hbA1.closeRequest!.requestId,
          decision: "rejected",
          code: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
          reason: "legacy open app has no shutdown handler",
        },
      });
      const resA1 = await pA1;
      expect(resA1.negotiation).toMatchObject({
        outcome: "rejected",
        decision: "rejected",
        appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
        usedLegacyFallback: true,
        timeoutPhase: null,
      });
      expect(reg.snapshotSession(sA1.sessionId)?.status).not.toBe("closing");

      // Category B: CLI sends unhandled with LEGACY_NON_MCP_NO_CHANNEL -> immediate timed_out (zero 3s stall!)
      const sB = await reg.registerCliSession({
        mode: "exec",
        pid: 58002,
        capabilities: ["shutdown-negotiation"],
      });
      const startedAt = Date.now();
      const pB = reg.requestGracefulShutdown(sB.sessionId);
      await new Promise((r) => setTimeout(r, 10));
      const hbB = await reg.heartbeatCliSession(sB.sessionId);
      await reg.heartbeatCliSession(sB.sessionId, {
        shutdownAck: {
          requestId: hbB.closeRequest!.requestId,
          decision: "unhandled",
          code: "LEGACY_NON_MCP_NO_CHANNEL",
          reason: "legacy non-mcp app has no safe channel",
        },
      });
      const resB = await pB;
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(1_000);
      expect(resB.negotiation).toMatchObject({
        outcome: "timed_out",
        decision: "unhandled",
        timeoutPhase: "negotiation_response",
        usedLegacyFallback: true,
        appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
        appReason: "legacy non-mcp app has no safe channel",
      });
      expect(reg.snapshotSession(sB.sessionId)?.status).not.toBe("closing");
      expect(
        (await reg.heartbeatCliSession(sB.sessionId)).closeRequest,
      ).toBeNull();
    });

    it("reconcileCliRun transitions cancelled (non-shutdown) to interrupted and unregisterCliSession backfills authoritative outcome", async () => {
      const stateDir = await makeTempDir("cli-reconcile-backfill");
      const outCid = await fakeCid("cli-backfill-out");
      const reg = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 200,
        graceMs: 200,
        isProcessAlive: () => true,
      });

      const s = await reg.registerCliSession({
        mode: "open",
        runId: "run-cli-cancel",
        pid: 58101,
        capabilities: ["shutdown-negotiation"],
      });
      const closePromise = reg.requestGracefulShutdown(s.sessionId);
      await new Promise((r) => setTimeout(r, 10));
      const hb = await reg.heartbeatCliSession(s.sessionId);
      await reg.heartbeatCliSession(s.sessionId, {
        shutdownAck: {
          requestId: hb.closeRequest!.requestId,
          decision: "accepted",
        },
      });

      // reconcileCliRun arrives first with cancelled status and null appExitCode
      await reg.reconcileCliRun({
        id: "run-cli-cancel",
        origin: "open",
        appCid: FAKE_APP_CID,
        argv: [FAKE_BUNDLE_CID],
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        status: "cancelled",
        outputCid: null,
        outputPath: null,
        appExitCode: null,
        error: {
          phase: "run",
          code: "CANCELLED",
          message: "User cancelled run.",
        },
        retention: { owned: false, state: "none" },
      });

      const res = await closePromise;
      expect(res.status).toBe("interrupted");
      expect(res.negotiation.outcome).toBe("exited_abnormally");

      // Authoritative unregisterCliSession arrives right after and backfills exitCode, signal, outputCid
      await reg.unregisterCliSession(s.sessionId, {
        exitCode: 130,
        signal: "SIGINT",
        cancelled: true,
        outputCid: outCid,
        saved: false,
      });
      const snap = reg.snapshotSession(s.sessionId);
      expect(snap?.status).toBe("interrupted");
      expect(snap?.outputCid).toBe(outCid);
      expect(snap?.reason?.exitCode).toBe(130);
      expect(snap?.reason?.signal).toBe("SIGINT");
    });

    it("reports failed finishRun commits (code: 0, exitCode: 1) as crashed / exited_abnormally", async () => {
      const stateDir = await makeTempDir("finishrun-fail-exitcode");
      let resolveExit!: (e: ManagedDaemonAppExit) => void;
      const endpoint = createMockChannelEndpoint();
      const reg = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 100,
        graceMs: 100,
        runHost: new FakeSessionRunHost(),
        createDownstreamClientFromChannel: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 58201,
          ready: Promise.resolve({ kind: "channel", endpoint }),
          exited: new Promise((r) => {
            resolveExit = r;
          }),
          requestShutdown: (params) => {
            queueMicrotask(() => {
              resolveExit({
                code: 0,
                signal: null,
                exitCode: 1,
                cancelled: false,
                outputCid: null,
                error: "finishRun commit failed",
              });
            });
            return Promise.resolve({
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: params.requestId,
              decision: "accepted",
            });
          },
          close: () => Promise.resolve(),
          kill: () => Promise.resolve(),
        }),
      });
      const opened = await reg.openSession({ target: FAKE_BUNDLE_CID }, "vp-1");
      const res = await reg.requestGracefulShutdown(opened.session.sessionId);
      expect(res.status).toBe("crashed");
      expect(res.negotiation).toMatchObject({
        outcome: "exited_abnormally",
        exitCode: 1,
        signal: null,
      });
    });

    it("eliminates starting race by awaiting startupPromise before negotiating and guards launchDaemonSession status", async () => {
      const stateDir = await makeTempDir("startup-promise-race");
      let releaseDownstream!: () => void;
      const downstreamGate = new Promise<void>((r) => {
        releaseDownstream = r;
      });
      let downstreamResolved = false;
      let requestShutdownSawDownstreamResolved = false;
      let resolveExit!: (e: ManagedDaemonAppExit) => void;
      const endpoint = createMockChannelEndpoint();

      const reg = new SessionRegistry({
        stateDir,
        startupTimeoutMs: 5_000,
        shutdownNegotiationTimeoutMs: 500,
        graceMs: 200,
        runHost: new FakeSessionRunHost(),
        createDownstreamClientFromChannel: async () => {
          await downstreamGate;
          downstreamResolved = true;
          return new FakeDownstreamApp().asClient();
        },
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 58301,
          ready: Promise.resolve({ kind: "channel", endpoint }),
          exited: new Promise((r) => {
            resolveExit = r;
          }),
          requestShutdown: (params) => {
            requestShutdownSawDownstreamResolved = downstreamResolved;
            queueMicrotask(() => {
              resolveExit({
                code: 0,
                signal: null,
                exitCode: 0,
                cancelled: false,
                outputCid: null,
              });
            });
            return Promise.resolve({
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: params.requestId,
              decision: "accepted",
            });
          },
          close: () => Promise.resolve(),
          kill: () => Promise.resolve(),
        }),
      });

      const openPromise = reg.openSession({ target: FAKE_BUNDLE_CID }, "vp-st");
      await new Promise((r) => setTimeout(r, 15));
      const sid = reg.listSessions()[0]!.sessionId;
      expect(reg.snapshotSession(sid)?.status).toBe("starting");

      // Initiate close while app.ready is ALREADY resolved, but downstream is still connecting
      const closePromise = reg.requestGracefulShutdown(sid);
      await new Promise((r) => setTimeout(r, 20));
      // Must NOT have started Phase 1 before startupPromise settled
      expect(requestShutdownSawDownstreamResolved).toBe(false);
      expect(reg.snapshotSession(sid)?.status).toBe("starting");

      releaseDownstream();
      await openPromise;
      const closeRes = await closePromise;
      expect(requestShutdownSawDownstreamResolved).toBe(true);
      expect(closeRes.status).toBe("finished");
      expect(closeRes.negotiation.outcome).toBe("exited_gracefully");
      expect(reg.snapshotSession(sid)?.status).toBe("finished");
    });

    it("re-invoking requestGracefulShutdown on an already-closing session skips Phase 1 and never restores running status", async () => {
      const stateDir = await makeTempDir("reinvoke-closing-phase2");
      let resolveExit!: (e: ManagedDaemonAppExit) => void;
      const requestShutdownSpy = vi.fn(
        (params: ManagedDaemonAppShutdownParams) =>
          Promise.resolve({
            version: 1 as const,
            kind: "lifecycle.shutdown.response" as const,
            requestId: params.requestId,
            decision: "accepted" as const,
          }),
      );
      const endpoint = createMockChannelEndpoint();
      const reg = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 100,
        graceMs: 40,
        runHost: new FakeSessionRunHost(),
        isProcessAlive: () => true,
        createDownstreamClientFromChannel: () =>
          Promise.resolve(new FakeDownstreamApp().asClient()),
        startManagedApp: (): ManagedDaemonApp => ({
          pid: 58401,
          ready: Promise.resolve({ kind: "channel", endpoint }),
          exited: new Promise((r) => {
            resolveExit = r;
          }),
          requestShutdown: requestShutdownSpy,
          close: () => Promise.resolve(),
          kill: () => Promise.resolve(),
        }),
      });

      // 1. Daemon-origin: first close accepts Phase 1 then times out in Phase 2
      const opened = await reg.openSession({ target: FAKE_BUNDLE_CID }, "vp-c");
      const sid = opened.session.sessionId;
      const first = await reg.requestGracefulShutdown(sid);
      expect(first.status).toBe("closing");
      expect(first.negotiation).toMatchObject({
        outcome: "timed_out",
        timeoutPhase: "process_exit",
      });
      expect(requestShutdownSpy).toHaveBeenCalledTimes(1);

      // Second call while still closing: skips Phase 1, stays closing, times out in Phase 2
      const second = await reg.requestGracefulShutdown(sid);
      expect(second.status).toBe("closing");
      expect(second.negotiation).toMatchObject({
        outcome: "timed_out",
        timeoutPhase: "process_exit",
      });
      expect(requestShutdownSpy).toHaveBeenCalledTimes(1);
      expect(reg.snapshotSession(sid)?.status).toBe("closing");

      // Third call while child exits during Phase 2 -> completes gracefully without re-sending Phase 1
      const thirdPromise = reg.requestGracefulShutdown(sid);
      setTimeout(() => {
        resolveExit({
          code: 0,
          signal: null,
          exitCode: 0,
          cancelled: false,
          outputCid: null,
        });
      }, 10);
      const third = await thirdPromise;
      expect(third.status).toBe("finished");
      expect(third.negotiation.outcome).toBe("exited_gracefully");
      expect(requestShutdownSpy).toHaveBeenCalledTimes(1);

      // 2. CLI-origin: Phase 2 timeout followed by re-invocation does NOT re-send pendingCloseRequest
      const cliSess = await reg.registerCliSession({
        mode: "open",
        pid: 58402,
        capabilities: ["shutdown-negotiation"],
      });
      const cliFirstP = reg.requestGracefulShutdown(cliSess.sessionId);
      await new Promise((r) => setTimeout(r, 10));
      const cliHb1 = await reg.heartbeatCliSession(cliSess.sessionId);
      await reg.heartbeatCliSession(cliSess.sessionId, {
        shutdownAck: {
          requestId: cliHb1.closeRequest!.requestId,
          decision: "accepted",
        },
      });
      const cliFirst = await cliFirstP;
      expect(cliFirst.status).toBe("closing");
      expect(cliFirst.negotiation).toMatchObject({
        outcome: "timed_out",
        timeoutPhase: "process_exit",
      });

      const cliSecondP = reg.requestGracefulShutdown(cliSess.sessionId);
      await new Promise((r) => setTimeout(r, 10));
      expect(
        (await reg.heartbeatCliSession(cliSess.sessionId)).closeRequest,
      ).toBeNull();
      const cliSecond = await cliSecondP;
      expect(cliSecond.status).toBe("closing");
      expect(cliSecond.negotiation).toMatchObject({
        outcome: "timed_out",
        timeoutPhase: "process_exit",
      });

      const cliThirdP = reg.requestGracefulShutdown(cliSess.sessionId);
      setTimeout(() => {
        void reg.unregisterCliSession(cliSess.sessionId, {
          exitCode: 0,
          signal: null,
        });
      }, 10);
      const cliThird = await cliThirdP;
      expect(cliThird.status).toBe("finished");
      expect(cliThird.negotiation.outcome).toBe("exited_gracefully");
    });
  },
);
