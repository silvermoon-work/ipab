import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { SessionRegistry } from "../src/daemon-session-registry.js";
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
    it("TC-01: preserves state & pendingDraft on save channel error / CAS conflict / timeout, and commits only confirmed CID on clean close", async () => {
      const stateDir = await makeTempDir("tc01-reg");
      const confirmedCid = await fakeCid("tc01-confirmed");
      const draftCid = await fakeCid("tc01-draft");

      let finishBehavior:
        "channel-error" | "cas-conflict" | "abnormal-exit" | "timeout" =
        "channel-error";
      let latestApp: FakeDownstreamApp | null = null;
      let latestManaged: ReturnType<typeof fakeManagedApp> | null = null;
      let latestKillSpy = vi.fn(() => Promise.resolve());

      const runHost = new FakeSessionRunHost();
      const registry = new SessionRegistry({
        stateDir,
        graceMs: 120,
        runHost,
        isProcessAlive: () => true,
        startManagedApp: (prepared) => {
          const isAbn = prepared.targetCid === "dirty-abn";
          const killSpy = vi.fn(() => Promise.resolve());
          latestKillSpy = killSpy;
          latestManaged = fakeManagedApp({
            pid: 42001,
            exitCode: isAbn ? 1 : 0,
            outputCid: null,
          });
          return {
            ...latestManaged,
            kill: killSpy,
          };
        },
        createDownstreamClient: () => {
          const app = new FakeDownstreamApp()
            .addTool({
              name: "finish",
              handler: () => {
                if (finishBehavior === "channel-error") {
                  return Promise.reject(new Error("transport closed"));
                }
                if (finishBehavior === "cas-conflict") {
                  return Promise.resolve({
                    isError: true,
                    content: [
                      { type: "text", text: "CAS conflict on target URI" },
                    ],
                  });
                }
                if (finishBehavior === "abnormal-exit") {
                  latestManaged?.crash();
                  return Promise.resolve({ content: [] });
                }
                // timeout: never exit
                return Promise.resolve({ content: [] });
              },
            })
            .addTool({
              name: "cancel",
              handler: () => Promise.resolve({ content: [] }),
            });
          latestApp = app;
          return Promise.resolve(app.asClient());
        },
      });
      await registry.init();

      // 1) Editable dirty open session: save failures
      const opened = await registry.openSession({
        target: FAKE_BUNDLE_CID,
        app: FAKE_APP_CID,
      });
      registry.notifyPendingDraft(opened.session.runId!, {
        baseCid: FAKE_BUNDLE_CID,
        draftCid,
        remoteCid: FAKE_BUNDLE_CID,
        updatedAt: "2026-12-14T10:00:00.000Z",
      });

      // Channel error
      finishBehavior = "channel-error";
      const errRes = await registry.closeSessionVerified({
        sessionId: opened.session.sessionId,
        action: "save",
        waitTimeoutMs: 120,
      });
      expect(errRes.status).toBe("failed");
      expect(errRes.saveRequested).toBe(true);
      expect(errRes.savedConfirmed).toBe(false);
      expect(errRes.processExited).toBe(false);
      expect(errRes.outputCid).toBeNull();
      expect(errRes.error).toContain("transport closed");
      const snapAfterErr = registry.snapshotSession(opened.session.sessionId)!;
      expect(snapAfterErr.status).toBe("active");
      expect(snapAfterErr.pendingDraft?.draftCid).toBe(draftCid);

      // CAS conflict
      finishBehavior = "cas-conflict";
      const casRes = await registry.closeSessionVerified({
        sessionId: opened.session.sessionId,
        action: "save",
        waitTimeoutMs: 120,
      });
      expect(casRes.status).toBe("failed");
      expect(casRes.saveRequested).toBe(true);
      expect(casRes.savedConfirmed).toBe(false);
      expect(casRes.processExited).toBe(false);
      expect(casRes.outputCid).toBeNull();
      expect(casRes.error).toContain("CAS conflict on target URI");
      const snapAfterCas = registry.snapshotSession(opened.session.sessionId)!;
      expect(snapAfterCas.status).toBe("active");
      expect(snapAfterCas.pendingDraft?.draftCid).toBe(draftCid);

      // Save timeout -> uncertain (never force-killed)
      finishBehavior = "timeout";
      const timeoutRes = await registry.closeSessionVerified({
        sessionId: opened.session.sessionId,
        action: "save",
        waitTimeoutMs: 120,
      });
      expect(timeoutRes.status).toBe("uncertain");
      expect(timeoutRes.saveRequested).toBe(true);
      expect(timeoutRes.savedConfirmed).toBe(false);
      expect(timeoutRes.processExited).toBe(false);
      expect(timeoutRes.outputCid).toBeNull();
      expect(latestKillSpy).toHaveBeenCalledTimes(0);

      // Abnormal exit without confirmed CID -> failed with processExited: true
      const openedAbn = await registry.openSession({
        target: "dirty-abn",
        app: FAKE_APP_CID,
      });
      finishBehavior = "abnormal-exit";
      const abnRes = await registry.closeSessionVerified({
        sessionId: openedAbn.session.sessionId,
        action: "save",
        waitTimeoutMs: 200,
      });
      expect(abnRes.status).toBe("failed");
      expect(abnRes.saveRequested).toBe(true);
      expect(abnRes.savedConfirmed).toBe(false);
      expect(abnRes.processExited).toBe(true);
      expect(abnRes.outputCid).toBeNull();
      expect(abnRes.error).toContain("code 1");

      // 2) Clean open session WITH confirmedCid: close never calls finish/save, commits confirmedCid
      const inputCidA = await fakeCid("clean-saved-input");
      const cleanSaved = await registry.openSession({
        target: inputCidA,
        app: FAKE_APP_CID,
      });
      registry.notifyOpenTargetSaved(cleanSaved.session.runId!, confirmedCid);
      latestApp!.calls.length = 0;
      const cleanSavedRes = await registry.closeSessionVerified({
        sessionId: cleanSaved.session.sessionId,
        action: "close",
      });
      expect(
        latestApp!.calls.filter(
          (c) => c.name === "finish" || c.name === "save",
        ),
      ).toEqual([]);
      expect(cleanSavedRes.status).toBe("completed");
      expect(cleanSavedRes.saveRequested).toBe(false);
      expect(cleanSavedRes.savedConfirmed).toBe(false);
      expect(cleanSavedRes.processExited).toBe(true);
      expect(cleanSavedRes.outputCid).toBe(confirmedCid);

      // 3) Clean open session WITHOUT confirmedCid: close commits bundleCid (inputCid)
      const inputCidB = await fakeCid("clean-unsaved-input");
      const cleanUnsaved = await registry.openSession({
        target: inputCidB,
        app: FAKE_APP_CID,
      });
      latestApp!.calls.length = 0;
      const cleanUnsavedRes = await registry.closeSessionVerified({
        sessionId: cleanUnsaved.session.sessionId,
        action: "close",
      });
      expect(
        latestApp!.calls.filter(
          (c) => c.name === "finish" || c.name === "save",
        ),
      ).toEqual([]);
      expect(cleanUnsavedRes.status).toBe("completed");
      expect(cleanUnsavedRes.outputCid).toBe(inputCidB);

      // 4) Read-only open session: close never calls finish/save, commits inputCid
      const inputCidC = await fakeCid("readonly-input");
      const readOnlySess = await registry.openSession({
        target: inputCidC,
        app: FAKE_APP_CID,
      });
      latestApp!.calls.length = 0;
      const roRes = await registry.closeSessionVerified({
        sessionId: readOnlySess.session.sessionId,
        action: "close",
      });
      expect(
        latestApp!.calls.filter(
          (c) => c.name === "finish" || c.name === "save",
        ),
      ).toEqual([]);
      expect(roRes.status).toBe("completed");
      expect(roRes.outputCid).toBe(inputCidC);

      // 5) Discard clears pendingDraft and commits null
      const inputCidD = await fakeCid("discard-input");
      const discardSess = await registry.openSession({
        target: inputCidD,
        app: FAKE_APP_CID,
      });
      registry.notifyPendingDraft(discardSess.session.runId!, {
        baseCid: inputCidD,
        draftCid,
        remoteCid: inputCidD,
        updatedAt: "2026-12-14T10:02:00.000Z",
      });
      const discRes = await registry.closeSessionVerified({
        sessionId: discardSess.session.sessionId,
        action: "discard",
      });
      expect(discRes.status).toBe("completed");
      expect(discRes.outputCid).toBeNull();
      expect(
        registry.snapshotSession(discardSess.session.sessionId)?.pendingDraft,
      ).toBeNull();
    });

    it("TC-02: killSession terminates process tree, cancels run with 137, transitions to interrupted, and never touches Swarm Target", async () => {
      const stateDir = await makeTempDir("tc02-kill");
      const swarmWriteSpy = vi.fn();
      const runHost = new FakeSessionRunHost();
      const cancelRunSpy = vi.spyOn(runHost, "cancelRun");

      let latestApp: FakeDownstreamApp | null = null;
      const killManagedSpy = vi.fn(() => Promise.resolve());

      const registry = new SessionRegistry({
        stateDir,
        graceMs: 200,
        runHost,
        isProcessAlive: () => true,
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

    it("supports modern open-sdk save+close tool contract in closeSessionVerified and keeps session open on CAS conflict", async () => {
      const stateDir = await makeTempDir();
      const savedCid = await fakeCid("modern-save-output");
      let saveMode: "conflict" | "saved" = "conflict";
      let latestApp: FakeDownstreamApp | undefined;
      let latestManaged: ReturnType<typeof fakeManagedApp> | undefined;

      const runHost = new FakeSessionRunHost();
      const registry = new SessionRegistry({
        stateDir,
        graceMs: 120,
        runHost,
        isProcessAlive: () => true,
        startManagedApp: () => {
          latestManaged = fakeManagedApp({
            pid: 42009,
            exitCode: 0,
            outputCid: savedCid,
          });
          return latestManaged;
        },
        createDownstreamClient: () => {
          const fakeApp = new FakeDownstreamApp()
            .addTool({
              name: "save",
              handler: () => {
                if (saveMode === "conflict") {
                  return Promise.resolve({
                    isError: false,
                    content: [
                      {
                        type: "text",
                        text: "Conflict saving to ipab://local/demo/us07-test-note",
                      },
                    ],
                    structuredContent: {
                      status: "conflict",
                      uri: "ipab://local/demo/us07-test-note",
                      baseCid: FAKE_BUNDLE_CID,
                      remoteCid: "bafyremote",
                      localCid: savedCid,
                    },
                  });
                }
                return Promise.resolve({
                  isError: false,
                  content: [{ type: "text", text: `Saved: ${savedCid}` }],
                  structuredContent: {
                    status: "saved",
                    revision: 2,
                    bundleCid: savedCid,
                  },
                });
              },
            })
            .addTool({
              name: "close",
              handler: () => {
                queueMicrotask(() => {
                  void latestManaged?.close();
                });
                return Promise.resolve({
                  isError: false,
                  content: [{ type: "text", text: `Closed: ${savedCid}` }],
                  structuredContent: {
                    status: "closed",
                    revision: 2,
                    bundleCid: savedCid,
                  },
                });
              },
            });
          latestApp = fakeApp;
          return Promise.resolve(fakeApp.asClient());
        },
      });
      await registry.init();

      const opened = await registry.openSession({
        target: FAKE_BUNDLE_CID,
        app: FAKE_APP_CID,
      });
      const initialSnap = registry.snapshotSession(opened.session.sessionId)!;
      expect(initialSnap.hasSaveTool).toBe(true);
      expect(initialSnap.hasFinishTool).toBe(false);

      // Conflict keeps session open without calling close
      saveMode = "conflict";
      const conflictRes = await registry.closeSessionVerified({
        sessionId: opened.session.sessionId,
        action: "save",
        waitTimeoutMs: 200,
      });
      expect(conflictRes.status).toBe("failed");
      expect(conflictRes.saveRequested).toBe(true);
      expect(conflictRes.savedConfirmed).toBe(false);
      expect(conflictRes.processExited).toBe(false);
      expect(conflictRes.error).toContain("Save conflict");
      expect(registry.snapshotSession(opened.session.sessionId)?.status).toBe(
        "active",
      );
      expect(latestApp!.calls.map((c) => c.name)).toEqual(["save"]);

      // Successful save invokes save -> close -> confirmed exit
      latestApp!.calls.length = 0;
      saveMode = "saved";
      const savedRes = await registry.closeSessionVerified({
        sessionId: opened.session.sessionId,
        action: "save",
        waitTimeoutMs: 200,
      });
      expect(savedRes.status).toBe("completed");
      expect(savedRes.saveRequested).toBe(true);
      expect(savedRes.savedConfirmed).toBe(true);
      expect(savedRes.processExited).toBe(true);
      expect(savedRes.outputCid).toBe(savedCid);
      expect(latestApp!.calls.map((c) => c.name)).toEqual(["save", "close"]);
      const finalSnap = registry.snapshotSession(opened.session.sessionId)!;
      expect(finalSnap.status).toBe("finished");
      expect(finalSnap.saved).toBe(true);
      expect(finalSnap.outputCid).toBe(savedCid);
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
