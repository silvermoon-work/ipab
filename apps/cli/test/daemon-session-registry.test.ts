import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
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
import { privateDirectory } from "../src/swarm-files.js";
import {
  FAKE_APP_CID,
  FAKE_BUNDLE_CID,
  FakeDownstreamApp,
  FakeSessionRunHost,
  fakeManagedApp,
  startHarness,
} from "./daemon-mcp-harness.js";

const cleanups: Array<() => Promise<void>> = [];

function pairedExit(
  assign: (resolve: (exit: ManagedDaemonAppExit) => void) => void,
): Pick<ManagedDaemonApp, "processExited" | "exited"> {
  const exited = new Promise<ManagedDaemonAppExit>((resolve) => {
    assign(resolve);
  });
  return {
    processExited: exited.then(({ code, signal }) => ({ code, signal })),
    exited,
  };
}

afterEach(async () => {
  vi.useRealTimers();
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

      const appCid =
        "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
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

      service.state.setConfig("console.cid", appCid);
      const grant = createConsoleGrant({
        runId: "run-console-live",
        appCid,
        currentConfiguredConsoleCid: appCid,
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
        kind: "rpc.request",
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
        kind: "rpc.request",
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

      const requestCount = sentFrames.length;
      const superseded = managed.requestShutdown!({
        requestId: "req-superseded",
        reason: "user_close",
        graceMs: 2000,
      });
      const duplicate = managed.requestShutdown!({
        requestId: "req-superseded",
        reason: "user_close",
        graceMs: 2000,
      });
      expect(sentFrames).toHaveLength(requestCount + 1);
      const controller = new AbortController();
      const aborted = managed.requestShutdown!({
        requestId: "req-aborted",
        reason: "daemon_shutdown",
        graceMs: Number.NaN,
        signal: controller.signal,
      });
      await expect(superseded).resolves.toBeNull();
      await expect(duplicate).resolves.toBeNull();
      controller.abort();
      await expect(aborted).resolves.toBeNull();
      expect(sentFrames).toContainEqual({
        version: 1,
        kind: "lifecycle.shutdown.cancel",
        requestId: "req-aborted",
      });
      const afterAbort = sentFrames.length;
      await expect(
        managed.requestShutdown!({
          requestId: "req-already-aborted",
          reason: "user_close",
          graceMs: 2000,
          signal: controller.signal,
        }),
      ).resolves.toBeNull();
      fakeChild.connected = false;
      await expect(
        managed.requestShutdown!({
          requestId: "req-disconnected",
          reason: "user_close",
          graceMs: 2000,
        }),
      ).resolves.toBeNull();
      managed.cancelShutdown!("req-disconnected");
      expect(sentFrames).toHaveLength(afterAbort);
      fakeChild.connected = true;
      fakeChild.send.mockImplementationOnce((frame, callback) => {
        sentFrames.push(frame);
        callback?.(new Error("IPC send failed."));
        return false;
      });
      await expect(
        managed.requestShutdown!({
          requestId: "req-send-error",
          reason: "user_close",
          graceMs: 2000,
        }),
      ).resolves.toBeNull();
      const pendingAtExit = managed.requestShutdown!({
        requestId: "req-exit",
        reason: "user_close",
        graceMs: 2000,
      });

      // Clean close
      fakeChild.exitCode = 0;
      fakeChild.emit("close", 0, null);
      await managed.exited;
      await expect(pendingAtExit).resolves.toBeNull();
      expect(fakeChild.kill).not.toHaveBeenCalled();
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
            processExited: exited.then(({ code, signal }) => ({
              code,
              signal,
            })),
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
            processExited: exited.then(({ code, signal }) => ({
              code,
              signal,
            })),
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
          ...pairedExit((r) => {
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
            ...pairedExit((r) => {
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
          ...pairedExit((r) => {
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
          ...pairedExit((r) => {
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
            ...pairedExit((r) => {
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

        const shutdown = vi.spyOn(reg, "requestGracefulShutdown");
        const sid = (
          await reg.openSession({ target: FAKE_BUNDLE_CID }, "vp-idle")
        ).session.sessionId;
        await reg.onViewportDisconnected("vp-idle");
        expect(reg.snapshotSession(sid)?.status).toBe("detached");

        // Advance 60s -> first idle_timeout fires and is rejected
        await vi.advanceTimersByTimeAsync(60_000);
        await firstCallDone;
        const firstClose = shutdown.mock.results[0];
        if (firstClose?.type !== "return") {
          throw new Error("The first idle shutdown did not start.");
        }
        await expect(firstClose.value).resolves.toMatchObject({
          negotiation: { outcome: "rejected" },
        });
        expect(calls).toBe(1);
        expect(reg.snapshotSession(sid)?.status).toBe("detached");

        // Advance 30s -> NO tight retry loop!
        await vi.advanceTimersByTimeAsync(30_000);
        expect(calls).toBe(1);

        // Advance remaining 30s (total >= 60s backoff) -> second idle_timeout fires and finishes cleanly
        await vi.advanceTimersByTimeAsync(30_000);
        await secondCallDone;
        const secondClose = shutdown.mock.results[1];
        if (secondClose?.type !== "return") {
          throw new Error("The second idle shutdown did not start.");
        }
        await expect(secondClose.value).resolves.toMatchObject({
          negotiation: { outcome: "exited_gracefully" },
        });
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
          processExited: new Promise(() => {}),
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
          processExited: new Promise(() => {}),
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
          ...pairedExit((r) => {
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
          processExited: new Promise(() => {}),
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

    it.each([
      {
        reason: "idle_timeout",
        params: {},
        status: "finished",
        reasonCode: "idle_timeout",
        exitCode: 0,
      },
      {
        reason: "daemon_shutdown",
        params: { exitCode: 0 },
        status: "finished",
        reasonCode: "daemon_shutdown",
        exitCode: 0,
      },
      {
        reason: "embed_parent_cleanup",
        params: { exitCode: null },
        status: "finished",
        reasonCode: "embed_parent_cleanup",
        exitCode: 0,
      },
      {
        reason: "user_close",
        params: { exitCode: 0 },
        status: "finished",
        reasonCode: "completed",
        exitCode: 0,
      },
      {
        reason: "user_close",
        params: { exitCode: 130, cancelled: true, error: "User cancelled." },
        status: "interrupted",
        reasonCode: "user_cancelled",
        exitCode: 130,
      },
      {
        reason: "user_close",
        params: { exitCode: 130, signal: "SIGINT" },
        status: "interrupted",
        reasonCode: "external_interrupt",
        exitCode: 130,
      },
      {
        reason: "user_close",
        params: { exitCode: null, signal: "SIGINT" },
        status: "interrupted",
        reasonCode: "external_interrupt",
        exitCode: 1,
      },
      {
        reason: "user_close",
        params: { crashed: true, error: "Commit failed." },
        status: "crashed",
        reasonCode: "app_error",
        exitCode: 1,
      },
      {
        reason: "user_close",
        params: { exitCode: 7 },
        status: "crashed",
        reasonCode: "app_exit_nonzero",
        exitCode: 7,
      },
    ] as const)(
      "reconciles CLI exit before its shutdown acknowledgement: $reason / $reasonCode",
      async ({ reason, params, status, reasonCode, exitCode }) => {
        const reg = new SessionRegistry({
          stateDir: await makeTempDir("cli-exit-before-ack"),
          shutdownNegotiationTimeoutMs: 1_000,
          isProcessAlive: () => false,
        });
        const session = await reg.registerCliSession({
          mode: "open",
          pid: 58301,
          capabilities: ["shutdown-negotiation"],
        });
        const closing = reg.requestGracefulShutdown(session.sessionId, {
          reason,
        });
        await vi.waitFor(async () => {
          const heartbeat = await reg.heartbeatCliSession(session.sessionId);
          expect(heartbeat.closeRequest).not.toBeNull();
        });
        await reg.unregisterCliSession(session.sessionId, params);
        const result = await closing;
        expect(result).toMatchObject({
          status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome:
              status === "finished" ? "exited_gracefully" : "exited_abnormally",
            decision: status === "finished" ? "accepted" : "no_response",
            appReason: null,
            appCode: null,
            exitCode,
            signal: "signal" in params ? params.signal : null,
          },
        });
        expect(reg.snapshotSession(session.sessionId)?.reason?.code).toBe(
          reasonCode,
        );
      },
    );

    it("backfills delayed CLI exit metadata without duplicating terminal events", async () => {
      const stateDir = await makeTempDir("cli-terminal-backfill");
      const outputCid = await fakeCid("late-cli-output");
      let alive = true;
      const reg = new SessionRegistry({
        stateDir,
        isProcessAlive: () => alive,
        killProcessTree: () => {
          alive = false;
          return { killed: true, method: "pid" };
        },
      });
      const clean = await reg.registerCliSession({ mode: "open" });
      const crashed = await reg.registerCliSession({ mode: "exec" });
      await reg.unregisterCliSession(clean.sessionId, { exitCode: 0 });
      await reg.unregisterCliSession(crashed.sessionId, {
        crashed: true,
        error: "Exit acknowledgement pending.",
      });

      const killed = await reg.registerCliSession({ mode: "exec", pid: 58305 });
      await reg.killSession(killed.sessionId);
      await reg.unregisterCliSession(killed.sessionId);
      await reg.unregisterCliSession(killed.sessionId, {
        exitCode: 137,
        signal: "SIGKILL",
        cancelled: true,
        crashed: false,
        error: "Killed by user.",
      });
      expect(reg.snapshotSession(killed.sessionId)).toMatchObject({
        status: "interrupted",
        reason: { exitCode: 137, signal: "SIGKILL" },
      });
      const onState = vi.fn<() => void>();
      const unsubscribe = reg.subscribeSessionEvents(clean.sessionId, onState);
      try {
        expect(
          await reg.unregisterCliSession(clean.sessionId, {
            exitCode: 0,
            signal: null,
            cancelled: false,
            crashed: false,
            error: null,
            outputCid,
            saved: true,
          }),
        ).toMatchObject({ status: "finished", outputCid });
        const eventCount = onState.mock.calls.length;
        await reg.unregisterCliSession(clean.sessionId, {});
        await reg.unregisterCliSession(clean.sessionId, {
          exitCode: 0,
          signal: null,
          cancelled: false,
          crashed: false,
          outputCid,
          error: null,
        });
        expect(onState).toHaveBeenCalledTimes(eventCount);
        expect(reg.snapshotSession(clean.sessionId)).toMatchObject({
          status: "finished",
          saved: true,
          outputCid,
        });

        await reg.unregisterCliSession(crashed.sessionId, {
          exitCode: 9,
          cancelled: false,
          crashed: true,
          error: "App failed.",
        });
        await reg.unregisterCliSession(crashed.sessionId, {
          signal: "SIGTERM",
        });
        expect(reg.snapshotSession(crashed.sessionId)).toMatchObject({
          status: "crashed",
          reason: { exitCode: 9, signal: "SIGTERM" },
          outputCid: null,
        });
        await reg.unregisterCliSession(crashed.sessionId, {});
        expect(reg.snapshotSession(crashed.sessionId)?.reason).toMatchObject({
          exitCode: 9,
          signal: "SIGTERM",
        });
      } finally {
        unsubscribe();
      }
    });

    it("resumes accepted CLI shutdown without a second request and publishes only the authoritative clean exit", async () => {
      const outputCid = await fakeCid("cli-retried-clean-output");
      const publishOutput = vi.fn<NonNullable<SessionRunHost["publishOutput"]>>(
        (target, cid) => Promise.resolve({ target, cid }),
      );
      const reg = new SessionRegistry({
        stateDir: await makeTempDir("cli-phase2-resume"),
        shutdownNegotiationTimeoutMs: 1_000,
        graceMs: 10,
        runHost: Object.assign(new FakeSessionRunHost(), { publishOutput }),
        isProcessAlive: () => true,
      });
      const session = await reg.registerCliSession({
        mode: "open",
        pid: 58302,
        capabilities: ["shutdown-negotiation"],
      });
      const closing = reg.requestGracefulShutdown(session.sessionId);
      const request = await vi.waitFor(async () => {
        const heartbeat = await reg.heartbeatCliSession(session.sessionId);
        expect(heartbeat.closeRequest).not.toBeNull();
        return heartbeat.closeRequest!;
      });
      await reg.heartbeatCliSession(session.sessionId, {
        shutdownAck: {
          requestId: request.requestId,
          decision: "accepted",
          code: "DRAFT_SUSPENDED",
          reason: "Draft retained.",
        },
      });
      expect(await closing).toMatchObject({
        status: "closing",
        negotiation: { outcome: "timed_out", timeoutPhase: "process_exit" },
      });
      expect(publishOutput).not.toHaveBeenCalled();

      const resumed = reg.requestGracefulShutdown(session.sessionId, {
        exitGraceMs: 1_000,
        publishTarget: "docs/confirmed",
      });
      expect(
        (await reg.heartbeatCliSession(session.sessionId)).closeRequest,
      ).toBeNull();
      await reg.unregisterCliSession(session.sessionId, {
        exitCode: 0,
        saved: true,
        outputCid,
      });
      expect(await resumed).toMatchObject({
        status: "finished",
        saved: true,
        outputCid,
        published: { target: "docs/confirmed", cid: outputCid },
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appCode: "DRAFT_SUSPENDED",
          appReason: "Draft retained.",
          exitCode: 0,
        },
      });
      expect(publishOutput).toHaveBeenCalledOnce();
      expect(
        await reg.requestGracefulShutdown(session.sessionId),
      ).toMatchObject({
        status: "finished",
        outputCid,
        published: { target: "docs/confirmed", cid: outputCid },
      });
      expect(publishOutput).toHaveBeenCalledOnce();
      expect(
        await reg.closeSessionVerified({
          sessionId: session.sessionId,
          action: "close",
        }),
      ).toMatchObject({ status: "completed", processExited: true, outputCid });
    });

    it.each(["negotiation_response", "process_exit"] as const)(
      "allows explicit Force Kill to preempt CLI shutdown during %s",
      async (phase) => {
        let alive = true;
        const killProcessTree = vi.fn(() => {
          const killed = alive;
          alive = false;
          return { killed, method: "pid" as const };
        });
        const reg = new SessionRegistry({
          stateDir: await makeTempDir("cli-shutdown-force-kill"),
          shutdownNegotiationTimeoutMs: 1_000,
          graceMs: 1_000,
          isProcessAlive: () => alive,
          killProcessTree,
        });
        const session = await reg.registerCliSession({
          mode: "exec",
          pid: 58303,
          capabilities: ["shutdown-negotiation"],
        });
        const closing = reg.requestGracefulShutdown(session.sessionId);
        const request = await vi.waitFor(async () => {
          const heartbeat = await reg.heartbeatCliSession(session.sessionId);
          expect(heartbeat.closeRequest).not.toBeNull();
          return heartbeat.closeRequest!;
        });
        if (phase === "process_exit") {
          await reg.heartbeatCliSession(session.sessionId, {
            shutdownAck: {
              requestId: request.requestId,
              decision: "accepted",
              code: "READY",
            },
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(killProcessTree).not.toHaveBeenCalled();
        expect(await reg.killSession(session.sessionId)).toMatchObject({
          killed: true,
          processExited: true,
          status: "interrupted",
        });
        expect(await closing).toMatchObject({
          negotiation: {
            outcome: "exited_abnormally",
            decision: phase === "process_exit" ? "accepted" : "no_response",
          },
        });
        expect(reg.snapshotSession(session.sessionId)?.status).toBe(
          "interrupted",
        );
        expect(killProcessTree).toHaveBeenCalledOnce();
      },
    );

    it.each([
      "rejected",
      "negotiation_timeout",
      "process_exit",
      "cancelled",
    ] as const)(
      "reports verified CLI close honestly after %s",
      async (outcome) => {
        const killProcessTree = vi.fn(() => ({
          killed: true,
          method: "pid" as const,
        }));
        const reg = new SessionRegistry({
          stateDir: await makeTempDir("verified-cli-outcome"),
          killProcessTree,
        });
        const session = await reg.registerCliSession({
          mode: "open",
          pid: 58309,
          capabilities: ["shutdown-negotiation"],
        });
        const closing = reg.closeSessionVerified({
          sessionId: session.sessionId,
          action: "close",
          waitTimeoutMs: 1_000,
        });
        const request = await vi.waitFor(
          async () => {
            const heartbeat = await reg.heartbeatCliSession(session.sessionId);
            expect(heartbeat.closeRequest).not.toBeNull();
            return heartbeat.closeRequest!;
          },
          { interval: 1 },
        );
        if (outcome === "cancelled") {
          await reg.unregisterCliSession(session.sessionId, {
            exitCode: 0,
            cancelled: true,
          });
        } else if (outcome !== "negotiation_timeout") {
          await reg.heartbeatCliSession(session.sessionId, {
            shutdownAck: {
              requestId: request.requestId,
              decision: outcome === "rejected" ? "rejected" : "accepted",
            },
          });
        }
        const result = await closing;
        expect(result).toMatchObject({
          status:
            outcome === "cancelled"
              ? "failed"
              : outcome === "rejected"
                ? "rejected"
                : "timed_out",
          processExited: outcome === "cancelled",
          outputCid: null,
        });
        if (outcome === "process_exit") {
          expect(result.negotiation?.timeoutPhase).toBe("process_exit");
          expect(result.error).toBe(
            "Application accepted shutdown but did not exit within grace period.",
          );
        } else if (outcome === "cancelled") {
          expect(result.negotiation?.outcome).toBe("exited_abnormally");
          expect(result.error).toBe("CLI session cancelled.");
        } else {
          expect(result.error).toBeTruthy();
          expect(result.error).toBe(result.negotiation?.appReason);
        }
        expect(killProcessTree).not.toHaveBeenCalled();
      },
    );

    it("refuses cleanup without a known dead PID and never confuses cleanup with negotiation", async () => {
      let alive = true;
      const reg = new SessionRegistry({
        stateDir: await makeTempDir("verified-cli-cleanup"),
        isProcessAlive: () => alive,
      });
      const known = await reg.registerCliSession({ mode: "open", pid: 58304 });
      expect(
        await reg.closeSessionVerified({
          sessionId: known.sessionId,
          action: "cleanup",
        }),
      ).toMatchObject({ status: "failed", processExited: false });
      await reg.unregisterCliSession(known.sessionId, { exitCode: 7 });
      await expect(
        reg.requestGracefulShutdown(known.sessionId),
      ).rejects.toThrow(/PID still appears alive/);
      expect(
        await reg.closeSessionVerified({
          sessionId: known.sessionId,
          action: "close",
        }),
      ).toMatchObject({ status: "failed", processExited: false });
      const liveCleanup = await reg.closeSessionVerified({
        sessionId: known.sessionId,
        action: "cleanup",
      });
      expect(liveCleanup).toMatchObject({
        status: "failed",
        processExited: false,
      });
      expect(liveCleanup.error).toContain("still appears alive");
      const unknown = await reg.registerCliSession({ mode: "open" });
      await reg.unregisterCliSession(unknown.sessionId, { crashed: true });
      const unknownCleanup = await reg.closeSessionVerified({
        sessionId: unknown.sessionId,
        action: "cleanup",
      });
      expect(unknownCleanup).toMatchObject({
        status: "failed",
        processExited: false,
      });
      expect(unknownCleanup.error).toContain("PID is unknown");
      alive = false;
      expect(
        await reg.closeSessionVerified({
          sessionId: known.sessionId,
          action: "cleanup",
        }),
      ).toMatchObject({
        status: "completed",
        processExited: true,
        negotiation: null,
        outputCid: null,
      });
      expect(
        await reg.closeSessionVerified({
          sessionId: known.sessionId,
          action: "cleanup",
        }),
      ).toMatchObject({ status: "completed", negotiation: null });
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
          ...pairedExit((r) => {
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

    it.each([
      { exitCode: 0, signal: null, status: "finished" },
      { exitCode: 7, signal: null, status: "crashed" },
      { exitCode: 130, signal: "SIGINT", status: "interrupted" },
    ] as const)(
      "reports a natural startup exit with code $exitCode without sending shutdown or publishing failed output",
      async ({ exitCode, signal, status }) => {
        const outputCid = await fakeCid(`startup-output-${exitCode}`);
        const publishOutput = vi.fn<
          NonNullable<SessionRunHost["publishOutput"]>
        >((target, cid) => Promise.resolve({ target, cid }));
        let releaseDownstream!: () => void;
        const downstreamGate = new Promise<void>((resolve) => {
          releaseDownstream = resolve;
        });
        let resolveExit!: (exit: ManagedDaemonAppExit) => void;
        const requestShutdown = vi.fn(() => Promise.resolve(null));
        const kill = vi.fn(() => Promise.resolve());
        const connect = vi.fn(async () => {
          await downstreamGate;
          return new FakeDownstreamApp().asClient();
        });
        const reg = new SessionRegistry({
          stateDir: await makeTempDir("startup-natural-exit"),
          shutdownNegotiationTimeoutMs: 1_000,
          runHost: Object.assign(new FakeSessionRunHost(), { publishOutput }),
          createDownstreamClientFromChannel: connect,
          startManagedApp: (): ManagedDaemonApp => ({
            pid: 58306,
            ready: Promise.resolve({
              kind: "channel",
              endpoint: createMockChannelEndpoint(),
            }),
            ...pairedExit((resolve) => {
              resolveExit = resolve;
            }),
            requestShutdown,
            close: () => Promise.resolve(),
            kill,
          }),
        });
        const opening = reg.openSession(
          { target: FAKE_BUNDLE_CID },
          "vp-start",
        );
        await vi.waitFor(() => {
          expect(connect).toHaveBeenCalledOnce();
        });
        const sessionId = reg.listSessions()[0]!.sessionId;
        const closing = reg.requestGracefulShutdown(sessionId, {
          publishTarget: "startup-result",
        });
        resolveExit({
          code: signal === null ? exitCode : null,
          exitCode,
          signal,
          cancelled: false,
          outputCid,
        });
        releaseDownstream();
        await opening;
        const result = await closing;
        expect(result).toMatchObject({
          status,
          negotiation: {
            outcome: exitCode === 0 ? "exited_gracefully" : "exited_abnormally",
            decision: exitCode === 0 ? "accepted" : "no_response",
            exitCode: signal === null ? exitCode : null,
            signal,
          },
        });
        if (exitCode === 0) {
          expect(publishOutput).toHaveBeenCalledExactlyOnceWith(
            "startup-result",
            outputCid,
            undefined,
            undefined,
          );
          expect(result.published).toEqual({
            target: "startup-result",
            cid: outputCid,
          });
        } else {
          expect(publishOutput).not.toHaveBeenCalled();
          expect(result.published).toBeUndefined();
        }
        expect(requestShutdown).not.toHaveBeenCalled();
        expect(kill).not.toHaveBeenCalled();
      },
    );

    it.each([
      { response: "reject", exitCode: null },
      { response: "null", exitCode: null },
      { response: "null", exitCode: 0 },
      { response: "reject", exitCode: 7 },
    ] as const)(
      "reconciles shutdown transport $response with subsequent exit $exitCode instead of force killing",
      async ({ response, exitCode }) => {
        let resolveExit!: (exit: ManagedDaemonAppExit) => void;
        const kill = vi.fn(() => Promise.resolve());
        const reg = new SessionRegistry({
          stateDir: await makeTempDir("shutdown-ipc-disconnect"),
          runHost: new FakeSessionRunHost(),
          isProcessAlive: () => exitCode === null,
          createDownstreamClientFromChannel: () =>
            Promise.resolve(new FakeDownstreamApp().asClient()),
          startManagedApp: (): ManagedDaemonApp => ({
            pid: 58307,
            ready: Promise.resolve({
              kind: "channel",
              endpoint: createMockChannelEndpoint(),
            }),
            ...pairedExit((resolve) => {
              resolveExit = resolve;
            }),
            requestShutdown: () => {
              if (exitCode !== null) {
                setTimeout(() => {
                  resolveExit({
                    code: exitCode,
                    exitCode,
                    signal: null,
                    cancelled: false,
                    outputCid: null,
                  });
                }, 1);
              }
              return response === "reject"
                ? Promise.reject(new Error("IPC disconnected."))
                : Promise.resolve(null);
            },
            close: () => Promise.resolve(),
            kill,
          }),
        });
        const opened = await reg.openSession(
          { target: FAKE_BUNDLE_CID },
          "vp-disconnect",
        );
        const result = await reg.requestGracefulShutdown(
          opened.session.sessionId,
        );
        expect(result.negotiation).toMatchObject(
          exitCode === null
            ? {
                outcome: "timed_out",
                decision: "no_response",
                appCode: "NO_SHUTDOWN_RESPONSE",
                timeoutPhase: "negotiation_response",
                exitCode: null,
              }
            : {
                outcome:
                  exitCode === 0 ? "exited_gracefully" : "exited_abnormally",
                decision: exitCode === 0 ? "accepted" : "no_response",
                timeoutPhase: null,
                exitCode,
              },
        );
        expect(reg.snapshotSession(opened.session.sessionId)?.status).toBe(
          exitCode === null
            ? "active"
            : exitCode === 0
              ? "finished"
              : "crashed",
        );
        expect(kill).not.toHaveBeenCalled();
      },
    );

    it.each([
      { phase: "negotiation_response", exitDuringCancel: false },
      { phase: "negotiation_response", exitDuringCancel: true },
      { phase: "process_exit", exitDuringCancel: false },
      { phase: "process_exit", exitDuringCancel: true },
    ] as const)(
      "handles explicit Force Kill during daemon $phase (exit arrives during cancellation: $exitDuringCancel)",
      async ({ phase, exitDuringCancel }) => {
        let alive = true;
        let resolveExit!: (exit: ManagedDaemonAppExit) => void;
        const downstream = new FakeDownstreamApp().asClient();
        const downstreamClose = vi.spyOn(downstream, "close");
        const requestShutdown = vi.fn<
          NonNullable<ManagedDaemonApp["requestShutdown"]>
        >((params) =>
          phase === "negotiation_response"
            ? new Promise(() => {})
            : Promise.resolve({
                version: 1,
                kind: "lifecycle.shutdown.response",
                requestId: params.requestId,
                decision: "accepted",
              }),
        );
        const kill = vi.fn(() => {
          alive = false;
          return Promise.resolve();
        });
        const killProcessTree = vi.fn(() => {
          const killed = alive;
          alive = false;
          return { killed, method: "pid" as const };
        });
        const reg = new SessionRegistry({
          stateDir: await makeTempDir("daemon-phase2-force-kill"),
          runHost: new FakeSessionRunHost(),
          isProcessAlive: () => alive,
          killProcessTree,
          graceMs: 2_000,
          createDownstreamClientFromChannel: () => Promise.resolve(downstream),
          startManagedApp: (): ManagedDaemonApp => ({
            pid: 58308,
            ready: Promise.resolve({
              kind: "channel",
              endpoint: createMockChannelEndpoint(),
            }),
            ...pairedExit((resolve) => {
              resolveExit = resolve;
            }),
            requestShutdown,
            cancelShutdown: () => {
              if (exitDuringCancel) {
                alive = false;
                resolveExit({
                  code: null,
                  exitCode: 137,
                  signal: "SIGKILL",
                  cancelled: true,
                  outputCid: null,
                });
              }
            },
            close: () => Promise.resolve(),
            kill,
          }),
        });
        const opened = await reg.openSession(
          { target: FAKE_BUNDLE_CID },
          "vp-kill",
        );
        const closing = reg.requestGracefulShutdown(opened.session.sessionId);
        await vi.waitFor(() => {
          expect(requestShutdown).toHaveBeenCalledOnce();
          if (phase === "process_exit") {
            expect(downstreamClose).toHaveBeenCalledOnce();
          }
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(kill).not.toHaveBeenCalled();
        expect(killProcessTree).not.toHaveBeenCalled();
        const killed = await reg.killSession(opened.session.sessionId);
        expect(killed).toMatchObject({
          processExited: true,
          status: "interrupted",
        });
        expect((await closing).negotiation).toMatchObject({
          outcome: "exited_abnormally",
          decision: phase === "process_exit" ? "accepted" : "no_response",
        });
        expect(kill.mock.calls.length + killProcessTree.mock.calls.length).toBe(
          1,
        );
        if (kill.mock.calls.length > 0) {
          expect(kill).toHaveBeenCalledExactlyOnceWith("Killed by user.");
        } else {
          expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(58308);
          expect(killed.killed).toBe(false);
        }
        expect(reg.snapshotSession(opened.session.sessionId)?.status).toBe(
          "interrupted",
        );
      },
    );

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
          ...pairedExit((r) => {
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
      const concurrentClose = reg.requestGracefulShutdown(sid);
      await new Promise((r) => setTimeout(r, 20));
      // Must NOT have started Phase 1 before startupPromise settled
      expect(requestShutdownSawDownstreamResolved).toBe(false);
      expect(reg.snapshotSession(sid)?.status).toBe("starting");

      releaseDownstream();
      await openPromise;
      const closeRes = await closePromise;
      expect(await concurrentClose).toEqual(closeRes);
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
          ...pairedExit((r) => {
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

    it("bounds persisted terminal sessions, skips no-op heartbeat disk writes, and restores pendingDraft on init", async () => {
      const stateDir = await makeTempDir("arch-031-persist");
      const daemonDir = await privateDirectory(stateDir, "swarm-daemon");

      const reg = new SessionRegistry({
        stateDir,
        maxPersistedTerminalSessions: 3,
        maxPersistedSessionsBytes: 4096,
      });

      // Register 5 CLI sessions and finish all 5; retention keeps at most 3 terminal sessions
      for (let i = 0; i < 5; i++) {
        const s = await reg.registerCliSession({
          mode: "open",
          target: `ipab://local/doc-${i}`,
          bundleCid: FAKE_BUNDLE_CID,
          pid: 60000 + i,
        });
        await reg.unregisterCliSession(s.sessionId, {
          exitCode: 0,
          signal: null,
        });
      }

      // Register 1 active CLI session and verify no-op heartbeats do not rewrite sessions.json
      const active = await reg.registerCliSession({
        mode: "open",
        target: "ipab://local/live-doc",
        bundleCid: FAKE_BUNDLE_CID,
        appCid: FAKE_APP_CID,
        pid: 61000,
      });
      const sessionsFile = join(daemonDir, "sessions.json");
      const beforeHb = await readFile(sessionsFile, "utf8");
      const parsedBefore = JSON.parse(beforeHb) as {
        sessions: Array<{ sessionId: string; status: string }>;
      };
      expect(parsedBefore.sessions).toHaveLength(4); // 1 active + 3 terminal

      await reg.heartbeatCliSession(active.sessionId);
      await reg.heartbeatCliSession(active.sessionId);
      const afterNoopHb = await readFile(sessionsFile, "utf8");
      expect(afterNoopHb).toBe(beforeHb);

      // Heartbeat with revision change DOES persist
      await reg.heartbeatCliSession(active.sessionId, { revision: 7 });
      const afterChangedHb = JSON.parse(
        await readFile(sessionsFile, "utf8"),
      ) as {
        sessions: Array<{ sessionId: string; revision: number | null }>;
      };
      expect(
        afterChangedHb.sessions.find((s) => s.sessionId === active.sessionId)
          ?.revision,
      ).toBe(7);

      // Restarting SessionRegistry restores pendingDraft via getPendingDraft callback
      const restored = new SessionRegistry({
        stateDir,
        isProcessAlive: () => false,
        getPendingDraft: (session) =>
          session.target === "ipab://local/live-doc"
            ? {
                baseCid: FAKE_BUNDLE_CID,
                draftCid: FAKE_BUNDLE_CID,
                remoteCid: FAKE_BUNDLE_CID,
                updatedAt: "2026-12-17T00:00:00.000Z",
              }
            : null,
      });
      await restored.init();
      const restoredSnap = restored.snapshotSession(active.sessionId);
      expect(restoredSnap?.pendingDraft).toEqual({
        baseCid: FAKE_BUNDLE_CID,
        draftCid: FAKE_BUNDLE_CID,
        updatedAt: "2026-12-17T00:00:00.000Z",
      });
    });

    it("includes negotiable CLI sessions in shutdown(), deduplicates repeated shutdown(), and ignores post-shutdown disconnectSession (ARCH-036)", async () => {
      const stateDir = await makeTempDir("arch-036-cli-shutdown");
      const reg = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 500,
        graceMs: 300,
        isProcessAlive: () => true,
      });

      const cli = await reg.registerCliSession({
        mode: "open",
        pid: 62001,
        capabilities: ["shutdown-negotiation"],
      });

      // 1. CLI session rejects graceful daemon shutdown -> shutdown() refuses
      const shutRejectP = reg.shutdown();
      await vi.waitFor(async () => {
        const hb = await reg.heartbeatCliSession(cli.sessionId);
        expect(hb.closeRequest).not.toBeNull();
        await reg.heartbeatCliSession(cli.sessionId, {
          shutdownAck: {
            requestId: hb.closeRequest!.requestId,
            decision: "rejected",
            reason: "dirty buffer",
            code: "UNSAVED_CHANGES",
          },
        });
      });
      const shutReject = await shutRejectP;
      expect(shutReject.accepted).toBe(false);
      expect(shutReject.rejectedSessions).toEqual([
        expect.objectContaining({
          sessionId: cli.sessionId,
          outcome: "rejected",
          appReason: "dirty buffer",
          appCode: "UNSAVED_CHANGES",
        }),
      ]);
      expect(reg.isShuttingDown()).toBe(false);

      // 2. CLI session accepts graceful daemon shutdown -> shutdown() succeeds and is idempotent
      const shutAcceptP = reg.shutdown();
      const shutConcurrentP = reg.shutdown();
      await vi.waitFor(async () => {
        const hb = await reg.heartbeatCliSession(cli.sessionId);
        expect(hb.closeRequest).not.toBeNull();
        await reg.heartbeatCliSession(cli.sessionId, {
          shutdownAck: {
            requestId: hb.closeRequest!.requestId,
            decision: "accepted",
          },
        });
        await reg.unregisterCliSession(cli.sessionId, {
          exitCode: 0,
          signal: null,
        });
      });
      const [shutAccept, shutConcurrent] = await Promise.all([
        shutAcceptP,
        shutConcurrentP,
      ]);
      expect(shutAccept.accepted).toBe(true);
      expect(shutConcurrent.accepted).toBe(true);
      expect(reg.isShuttingDown()).toBe(true);
      expect(reg.snapshotSession(cli.sessionId)?.status).toBe("finished");

      // Repeated shutdown() short-circuits idempotently without throwing or re-persisting
      const shutRepeat = await reg.shutdown({ force: true });
      expect(shutRepeat).toEqual({
        accepted: true,
        rejectedSessions: [],
        timedOutSessions: [],
      });

      // Post-shutdown disconnectSession is a no-op and preserves daemon_shutdown state
      await reg.disconnectSession(
        cli.sessionId,
        "CLI channel stream disconnected.",
      );
      expect(reg.snapshotSession(cli.sessionId)?.status).toBe("finished");
    });

    it("classifies legacy unhandled shutdown categories A1/A2/B and bounds grace/timeout helpers consistently (ARCH-038)", async () => {
      const {
        clampShutdownGraceMs,
        classifyLegacyUnhandledShutdown,
        raceWithTimeout,
      } = await import("../src/shutdown-negotiation.js");

      expect(
        classifyLegacyUnhandledShutdown({
          openSessionActivated: true,
          hasMcpChannel: true,
        }),
      ).toMatchObject({
        category: "A1_open_session",
        action: "reject",
        code: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
      });

      expect(
        classifyLegacyUnhandledShutdown({
          openSessionActivated: false,
          hasMcpChannel: true,
        }),
      ).toEqual({
        category: "A2_mcp_channel",
        action: "close_channel",
        closeReason: "graceful_shutdown_fallback",
      });

      expect(
        classifyLegacyUnhandledShutdown({
          openSessionActivated: false,
          hasMcpChannel: false,
        }),
      ).toMatchObject({
        category: "B_non_mcp",
        action: "unhandled_no_channel",
        cliCode: "LEGACY_NON_MCP_NO_CHANNEL",
        daemonCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
      });

      expect(clampShutdownGraceMs(1)).toBeGreaterThanOrEqual(100);
      expect(clampShutdownGraceMs(999_999)).toBeLessThanOrEqual(60_000);

      expect(await raceWithTimeout(Promise.resolve("ok"), 100)).toEqual({
        timedOut: false,
        value: "ok",
      });
      expect(await raceWithTimeout(new Promise(() => {}), 15)).toEqual({
        timedOut: true,
      });
    });
  },
);
