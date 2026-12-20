import { KernelApiError, type KernelClient } from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  computeServiceBackoffMs,
  L1ServiceManager,
  SERVICE_FAILURE_WINDOW_MS,
  SERVICE_STABLE_RUN_RESET_MS,
  ServiceManagerError,
} from "../src/l1-service-manager.js";
import { L1Store } from "../src/l1-store.js";

function createMockKernelClient(
  overrides: {
    trusted?: boolean;
    epoch?: string;
    barrier?: string;
    trustError?: Error;
    startError?: Error;
    stopError?: Error;
    sessionPrefix?: string;
  } = {},
) {
  let sessionSeq = 0;
  const prefix = overrides.sessionPrefix ?? "sess";
  const startedSessions: {
    sessionId: string;
    appCid: string;
    argv: string[];
  }[] = [];
  const stoppedSessions: string[] = [];
  const killedSessions: string[] = [];

  const client: Pick<KernelClient, "session" | "trust"> = {
    trust: {
      inspect: vi.fn(),
      install: vi.fn(),
      apply: vi.fn(),
      list: vi.fn(),
      evaluate: vi.fn(() => {
        if (overrides.trustError) {
          return Promise.reject(overrides.trustError);
        }
        return Promise.resolve({
          trusted: overrides.trusted ?? true,
          epoch: overrides.epoch ?? "1",
          barrier: overrides.barrier ?? "bar-1",
        });
      }),
    },
    session: {
      inspect: vi.fn(),
      list: vi.fn(),
      request: vi.fn(),
      notify: vi.fn(),
      readLogs: vi.fn(),
      start: vi.fn((req: { appCid: string; argv: readonly string[] }) => {
        if (overrides.startError) {
          return Promise.reject(overrides.startError);
        }
        sessionSeq += 1;
        const sessionId = `${prefix}-${String(sessionSeq)}`;
        startedSessions.push({
          sessionId,
          appCid: req.appCid,
          argv: [...req.argv],
        });
        return Promise.resolve({
          cursor: `boot-1:${String(sessionSeq)}`,
          process: {
            sessionId,
            appCid: req.appCid,
            argv: [...req.argv],
            startedAt: "2026-12-20T00:00:00.000Z",
            state: { kind: "running" as const },
          },
        });
      }),
      stop: vi.fn((req: { sessionId: string }) => {
        if (overrides.stopError) {
          return Promise.reject(overrides.stopError);
        }
        stoppedSessions.push(req.sessionId);
        return Promise.resolve({
          cursor: "boot-1:99",
          process: {
            sessionId: req.sessionId,
            appCid: "bafyapp1",
            argv: [],
            startedAt: "2026-12-20T00:00:00.000Z",
            state: {
              kind: "exited" as const,
              endedAt: "2026-12-20T00:01:00.000Z",
              exit: { kind: "code" as const, code: 0 },
            },
          },
        });
      }),
      kill: vi.fn((req: { sessionId: string }) => {
        killedSessions.push(req.sessionId);
        return Promise.resolve({
          cursor: "boot-1:100",
          process: {
            sessionId: req.sessionId,
            appCid: "bafyapp1",
            argv: [],
            startedAt: "2026-12-20T00:00:00.000Z",
            state: {
              kind: "exited" as const,
              endedAt: "2026-12-20T00:01:00.000Z",
              exit: { kind: "killed" as const },
            },
          },
        });
      }),
    },
  };

  return { client, startedSessions, stoppedSessions, killedSessions };
}

function grantService(
  store: L1Store,
  serviceId: string,
  appCid = "bafyapp1",
  argv: readonly string[] = [],
  epoch = "1",
  barrier = "bar-1",
) {
  return store.createLaunchGrant({
    ownerKind: "service",
    ownerId: serviceId,
    deviceId: "dev-1",
    appCid,
    argv,
    contractVersion: "1",
    approvedEpoch: epoch,
    approvedBarrier: barrier,
  });
}

describe(
  "l1-service-manager systemd-style orchestration, backoff, circuit breaker, and trust gating",
  { tags: ["mock"] },
  () => {
    it("computes jittered exponential backoff capped at 60s", () => {
      expect(computeServiceBackoffMs(1, () => 0)).toBe(800);
      expect(computeServiceBackoffMs(1, () => 0.5)).toBe(1000);
      expect(computeServiceBackoffMs(1, () => 1)).toBe(1200);
      expect(computeServiceBackoffMs(2, () => 0.5)).toBe(2000);
      expect(computeServiceBackoffMs(4, () => 0.5)).toBe(8000);
      expect(computeServiceBackoffMs(10, () => 1)).toBe(60_000);
    });

    it("separates enabled/desired/observed and distinguishes full boot vs crash recovery via workbenchRunId", async () => {
      const store = new L1Store(":memory:");
      store.bindWorkspace({
        stateHash: "h1",
        deviceId: "dev-1",
        workbenchRunId: "wb-1",
        kernelBoot: "boot-1",
      });
      const mock = createMockKernelClient();
      const mgr = new L1ServiceManager({
        store,
        client: mock.client,
        deviceId: "dev-1",
      });

      try {
        // register defaults to enabled=false, desired=stopped, never auto-executes
        const reg = mgr.register({
          serviceId: "indexer",
          appCid: "bafyapp1",
          argvTemplate: ["--watch"],
          restartPolicy: "always",
        });
        expect(reg.service.enabled).toBe(false);
        expect(reg.service.desired).toBe("stopped");
        expect(reg.runtime.status).toBe("stopped");
        expect(mock.startedSessions).toHaveLength(0);

        // Duplicate register & invalid input rejected
        expect(() =>
          mgr.register({ serviceId: "indexer", appCid: "bafyapp1" }),
        ).toThrow(ServiceManagerError);
        expect(() => mgr.register({ serviceId: "", appCid: "x" })).toThrow(
          ServiceManagerError,
        );

        // enable without prior authorize is rejected with TRUST_DENIED (ISS-023)
        await expect(mgr.enable("indexer")).rejects.toMatchObject({
          code: "TRUST_DENIED",
        });
        expect(mgr.inspect("indexer").service.enabled).toBe(false);
        expect(mgr.inspect("indexer").activeGrant).toBeNull();

        // authorize issues launch_grant without setting enabled=true or launching
        const authed = await mgr.authorize("indexer");
        expect(authed.service.enabled).toBe(false);
        expect(authed.activeGrant).not.toBeNull();
        expect(mock.startedSessions).toHaveLength(0);

        // enable verifies existing activeGrant and sets enabled=true without replacing the grant
        const enabled = await mgr.enable("indexer");
        expect(enabled.service.enabled).toBe(true);
        expect(enabled.service.desired).toBe("stopped");
        expect(enabled.activeGrant?.grantId).toBe(authed.activeGrant?.grantId);
        expect(mock.startedSessions).toHaveLength(0);

        // Full boot (new workbenchRunId) starts enabled services
        const boot1 = await mgr.reconcileBoot("wb-1");
        expect(boot1.mode).toBe("full_boot");
        expect(boot1.started).toEqual(["indexer"]);
        expect(mgr.inspect("indexer").runtime.status).toBe("running");

        // User manually stops service -> desired=stopped, stopIntent=user_stop
        await mgr.stop("indexer");
        expect(mgr.inspect("indexer").service.desired).toBe("stopped");
        expect(mgr.inspect("indexer").runtime.status).toBe("stopped");
        expect(mock.stoppedSessions).toEqual(["sess-1"]);

        // Crash recovery (SAME workbenchRunId) must NOT revive manually stopped service
        const recovery = await mgr.reconcileBoot("wb-1");
        expect(recovery.mode).toBe("recovery");
        expect(recovery.started).toEqual([]);
        expect(mock.startedSessions).toHaveLength(1);

        // Next full boot (NEW workbenchRunId) starts enabled service again
        const boot2 = await mgr.reconcileBoot("wb-2");
        expect(boot2.mode).toBe("full_boot");
        expect(boot2.started).toEqual(["indexer"]);
        expect(mock.startedSessions).toHaveLength(2);

        // restart stops old generation and starts new generation
        const restarted = await mgr.restart("indexer");
        expect(restarted.runtime.runGeneration).toBe(3);
        expect(mock.stoppedSessions).toContain("sess-2");

        // update with different argv length revokes grant
        const updatedLen = mgr.update("indexer", {
          argvTemplate: ["--fast", "--verbose"],
        });
        expect(updatedLen.activeGrant).toBeNull();

        // update revokes stale grant when argv changes (same length)
        grantService(store, "indexer", "bafyapp1", ["--fast", "--verbose"]);
        const updated = mgr.update("indexer", {
          argvTemplate: ["--fast", "--quiet"],
        });
        expect(updated.service.configRevision).toBeGreaterThan(1);
        expect(updated.activeGrant).toBeNull();

        // disable & remove
        await mgr.disable("indexer");
        expect(mgr.inspect("indexer").service.enabled).toBe(false);
        expect(mgr.list()).toHaveLength(1);
        const removed = await mgr.remove("indexer");
        expect(removed.removed).toBe(true);
        expect(mgr.list()).toHaveLength(0);
      } finally {
        store.close();
      }
    });

    it("trips circuit breaker on 5 failures in 120s or 8 consecutive failures, and resets after 300s stable run", async () => {
      let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
      const store = new L1Store(":memory:", {
        now: () => new Date(nowMs).toISOString(),
      });
      store.bindWorkspace({
        stateHash: "h1",
        deviceId: "dev-1",
        workbenchRunId: "wb-1",
        kernelBoot: "boot-1",
      });
      const mock = createMockKernelClient();
      const mgr = new L1ServiceManager({
        store,
        client: mock.client,
        deviceId: "dev-1",
        now: () => nowMs,
        random: () => 0.5,
      });

      try {
        mgr.register({
          serviceId: "worker",
          appCid: "bafyapp1",
          restartPolicy: "on-failure",
        });
        grantService(store, "worker");

        // 5 rapid crashes within 120s -> circuit opens (failed)
        for (let i = 1; i <= 5; i++) {
          await mgr.start("worker");
          const active = mgr.inspect("worker").activeRun!;
          nowMs += 5_000;
          store.updateRun(active.runId, {
            status: "exited",
            exitKind: "code",
            exitCode: 1,
            startedAt: new Date(nowMs - 5_000).toISOString(),
            endedAt: new Date(nowMs).toISOString(),
          });
          const view = (await mgr.handleRunExited(active.runId))!;
          if (i < 5) {
            expect(view.runtime.status).toBe("retrying");
            expect(view.runtime.nextRetryAt).not.toBeNull();
            // Advance past backoff so tick/start can retry
            nowMs = Date.parse(view.runtime.nextRetryAt!) + 1;
          } else {
            expect(view.runtime.status).toBe("failed");
            expect(view.runtime.nextRetryAt).toBeNull();
          }
        }

        // Circuit open rejects start until resetFailed
        await expect(mgr.start("worker")).rejects.toMatchObject({
          code: "CIRCUIT_OPEN",
        });

        const reset = mgr.resetFailed("worker");
        expect(reset.runtime.status).toBe("stopped");
        expect(reset.runtime.consecutiveFailures).toBe(0);

        // Spread 8 consecutive failures > 120s apart (each < 300s runtime) -> trips 8-consecutive limit
        for (let i = 1; i <= 8; i++) {
          await mgr.start("worker");
          const active = mgr.inspect("worker").activeRun!;
          nowMs += SERVICE_FAILURE_WINDOW_MS + 10_000; // 130s (> 120s window, < 300s stable)
          store.updateRun(active.runId, {
            status: "exited",
            exitKind: "code",
            exitCode: 2,
            startedAt: new Date(nowMs - 130_000).toISOString(),
            endedAt: new Date(nowMs).toISOString(),
          });
          const view = (await mgr.handleRunExited(active.runId))!;
          if (i < 8) {
            expect(view.runtime.status).toBe("retrying");
            nowMs = Date.parse(view.runtime.nextRetryAt!) + 1;
          } else {
            expect(view.runtime.status).toBe("failed");
          }
        }

        // Reset, fail once, then run stably for >= 300s -> tick() resets consecutiveFailures to 0
        mgr.resetFailed("worker");
        await mgr.start("worker");
        const runFail = mgr.inspect("worker").activeRun!;
        nowMs += 2_000;
        store.updateRun(runFail.runId, {
          status: "exited",
          exitKind: "code",
          exitCode: 1,
          startedAt: new Date(nowMs - 2_000).toISOString(),
          endedAt: new Date(nowMs).toISOString(),
        });
        await mgr.handleRunExited(runFail.runId);
        expect(mgr.inspect("worker").runtime.consecutiveFailures).toBe(1);

        // Advance past retry due time and let tick() restart it
        nowMs += 5_000;
        const tickRestart = await mgr.tick();
        expect(tickRestart.retriedIds).toEqual(["worker"]);
        const stableRun = mgr.inspect("worker").activeRun!;
        store.updateRun(stableRun.runId, {
          startedAt: new Date(nowMs).toISOString(),
        });

        // Advance >= 300s while running -> tick() clears consecutiveFailures
        nowMs += SERVICE_STABLE_RUN_RESET_MS + 1_000;
        const tickStable = await mgr.tick();
        expect(tickStable.resetStableIds).toEqual(["worker"]);
        expect(mgr.inspect("worker").runtime.consecutiveFailures).toBe(0);
      } finally {
        store.close();
      }
    });

    it("enforces trust dual-gate, never self-heals after manual stop/revoke, and maps disconnects to reconciling", async () => {
      const store = new L1Store(":memory:");
      store.bindWorkspace({
        stateHash: "h1",
        deviceId: "dev-1",
        workbenchRunId: "wb-1",
        kernelBoot: "boot-1",
      });

      const untrustedMock = createMockKernelClient({ trusted: false });
      const mgrUntrusted = new L1ServiceManager({
        store,
        client: untrustedMock.client,
        deviceId: "dev-1",
      });

      try {
        mgrUntrusted.register({ serviceId: "svc-trust", appCid: "bafyapp1" });
        grantService(store, "svc-trust");

        // Untrusted -> blocked_trust
        await expect(mgrUntrusted.start("svc-trust")).rejects.toMatchObject({
          code: "TRUST_DENIED",
        });
        expect(mgrUntrusted.inspect("svc-trust").runtime.status).toBe(
          "blocked_trust",
        );

        // trust.unavailable -> reconciling (NOT crash, consecutiveFailures stays 0)
        const unavailMock = createMockKernelClient({
          trustError: new KernelApiError({
            code: "trust.unavailable",
            message: "offline",
            httpStatus: 503,
            detail: null,
          }),
        });
        const mgrUnavail = new L1ServiceManager({
          store,
          client: unavailMock.client,
          deviceId: "dev-1",
        });
        await expect(mgrUnavail.start("svc-trust")).rejects.toMatchObject({
          code: "TRUST_UNAVAILABLE",
        });
        expect(mgrUnavail.inspect("svc-trust").runtime.status).toBe(
          "reconciling",
        );
        expect(
          mgrUnavail.inspect("svc-trust").runtime.consecutiveFailures,
        ).toBe(0);

        // Start response lost (transport error) -> startUnknown -> reconciling without crash
        const lostStartMock = createMockKernelClient({
          startError: new Error("socket closed"),
        });
        const mgrLost = new L1ServiceManager({
          store,
          client: lostStartMock.client,
          deviceId: "dev-1",
        });
        const lostView = await mgrLost.start("svc-trust");
        expect(lostView.runtime.status).toBe("reconciling");
        expect(lostView.runtime.consecutiveFailures).toBe(0);

        // shutdownAll stops running services with stopIntent=shutdown and does NOT revive on exit
        const okMock = createMockKernelClient();
        const mgrOk = new L1ServiceManager({
          store,
          client: okMock.client,
          deviceId: "dev-1",
        });
        mgrOk.register({ serviceId: "svc-ok", appCid: "bafyapp1" });
        grantService(store, "svc-ok");
        await mgrOk.start("svc-ok");
        // Calling start while already running returns current view without duplicate launch
        await mgrOk.start("svc-ok");
        expect(okMock.startedSessions).toHaveLength(1);
        const run = mgrOk.inspect("svc-ok").activeRun!;
        await mgrOk.shutdownAll();
        expect(store.getRun(run.runId)?.stopIntent).toBe("shutdown");
        const afterExit = await mgrOk.handleRunExited(run.runId);
        expect(afterExit?.runtime.status).toBe("stopped");
        expect(afterExit?.runtime.consecutiveFailures).toBe(0);

        // restartPolicy='never' and 'on-failure' with code 0 do not restart
        mgrOk.register({
          serviceId: "svc-never",
          appCid: "bafyapp1",
          restartPolicy: "never",
        });
        grantService(store, "svc-never");
        await mgrOk.start("svc-never");
        const runNever = mgrOk.inspect("svc-never").activeRun!;
        store.updateRun(runNever.runId, {
          status: "exited",
          exitKind: "code",
          exitCode: 1,
        });
        expect(
          (await mgrOk.handleRunExited(runNever.runId))?.runtime.status,
        ).toBe("stopped");

        mgrOk.register({
          serviceId: "svc-clean",
          appCid: "bafyapp1",
          restartPolicy: "on-failure",
        });
        grantService(store, "svc-clean");
        await mgrOk.start("svc-clean");
        const runClean = mgrOk.inspect("svc-clean").activeRun!;
        store.updateRun(runClean.runId, {
          status: "exited",
          exitKind: "code",
          exitCode: 0,
        });
        expect(
          (await mgrOk.handleRunExited(runClean.runId))?.runtime.status,
        ).toBe("stopped");

        // Stale generation exit and trust_revoke exit never trigger self-healing
        await mgrOk.start("svc-ok");
        const oldRun = mgrOk.inspect("svc-ok").activeRun!;
        await mgrOk.restart("svc-ok");
        expect(
          (await mgrOk.handleRunExited(oldRun.runId))?.runtime.status,
        ).toBe("running");

        // KernelApiError on session.start counts as crash failure
        const rejMock = createMockKernelClient({
          startError: new KernelApiError({
            code: "session.startFailed",
            message: "bad entrypoint",
            httpStatus: 500,
            detail: null,
          }),
        });
        const mgrRej = new L1ServiceManager({
          store,
          client: rejMock.client,
          deviceId: "dev-1",
        });
        mgrRej.register({ serviceId: "svc-rej", appCid: "bafyapp1" });
        grantService(store, "svc-rej");
        await expect(mgrRej.start("svc-rej")).rejects.toThrow(/bad entrypoint/);
        expect(mgrRej.inspect("svc-rej").runtime.consecutiveFailures).toBe(1);

        // Transport error on session.stop transitions to reconciling (no crash)
        const stopErrMock = createMockKernelClient({
          stopError: new Error("pipe broken"),
          sessionPrefix: "stoperr",
        });
        const mgrStopErr = new L1ServiceManager({
          store,
          client: stopErrMock.client,
          deviceId: "dev-1",
        });
        mgrStopErr.register({ serviceId: "svc-stoperr", appCid: "bafyapp1" });
        grantService(store, "svc-stoperr");
        await mgrStopErr.start("svc-stoperr");
        await mgrStopErr.stop("svc-stoperr");
        expect(mgrStopErr.inspect("svc-stoperr").runtime.status).toBe(
          "reconciling",
        );
        expect(
          mgrStopErr.inspect("svc-stoperr").runtime.consecutiveFailures,
        ).toBe(0);

        // session.notFound on session.stop cleanly marks stopped
        const notFoundMock = createMockKernelClient({
          stopError: new KernelApiError({
            code: "session.notFound",
            message: "gone",
            httpStatus: 404,
            detail: null,
          }),
          sessionPrefix: "nf",
        });
        const mgrNf = new L1ServiceManager({
          store,
          client: notFoundMock.client,
          deviceId: "dev-1",
        });
        mgrNf.register({ serviceId: "svc-nf", appCid: "bafyapp1" });
        grantService(store, "svc-nf");
        await mgrNf.start("svc-nf");
        await mgrNf.stop("svc-nf");
        expect(mgrNf.inspect("svc-nf").runtime.status).toBe("stopped");

        // Unknown service throws SERVICE_NOT_FOUND
        expect(() => mgrOk.inspect("does-not-exist")).toThrow(
          ServiceManagerError,
        );
        expect(await mgrOk.handleRunExited("missing-run")).toBeNull();

        // stopIntent='trust_revoke' calls session.kill and sets blocked_trust
        mgrOk.register({ serviceId: "svc-revoke", appCid: "bafyapp1" });
        grantService(store, "svc-revoke");
        await mgrOk.start("svc-revoke");
        const revRun = mgrOk.inspect("svc-revoke").activeRun!;
        await mgrOk.stop("svc-revoke", { stopIntent: "trust_revoke" });
        expect(okMock.killedSessions).toContain(revRun.sessionId);
        expect(mgrOk.inspect("svc-revoke").runtime.status).toBe(
          "blocked_trust",
        );
        expect(
          (await mgrOk.handleRunExited(revRun.runId))?.runtime.status,
        ).toBe("blocked_trust");

        // reconcileBoot skips blocked_trust / already-running and captures start errors
        mgrOk.register({ serviceId: "svc-nogrant", appCid: "bafyapp1" });
        store.upsertService({
          serviceId: "svc-nogrant",
          appCid: "bafyapp1",
          argvTemplate: [],
          restartPolicy: "on-failure",
          enabled: true,
          desired: "stopped",
        });
        const bootErr = await mgrOk.reconcileBoot("wb-err-boot");
        expect(bootErr.errors["svc-nogrant"]).toBeTruthy();

        // Stable run >= 300s resets consecutiveFailures inside handleRunExited
        mgrOk.register({
          serviceId: "svc-stable-exit",
          appCid: "bafyapp1",
          restartPolicy: "always",
        });
        grantService(store, "svc-stable-exit");
        await mgrOk.start("svc-stable-exit");
        store.updateServiceRuntime("svc-stable-exit", {
          consecutiveFailures: 3,
        });
        const stableExitRun = mgrOk.inspect("svc-stable-exit").activeRun!;
        store.updateRun(stableExitRun.runId, {
          status: "exited",
          exitKind: "code",
          exitCode: 1,
          startedAt: "2026-12-20T00:00:00.000Z",
          endedAt: "2026-12-20T00:06:00.000Z",
        });
        const afterStableExit = (await mgrOk.handleRunExited(
          stableExitRun.runId,
        ))!;
        // Reset 3 -> 0 before recording the new failure -> 1
        expect(afterStableExit.runtime.consecutiveFailures).toBe(1);

        // update without changing appCid/argv/contractVersion keeps active launch_grant
        const keptGrant = mgrOk.update("svc-stable-exit", {
          restartPolicy: "on-failure",
        });
        expect(keptGrant.activeGrant).not.toBeNull();
        // update appCid and contractVersion revokes grant
        const updatedCid = mgrOk.update("svc-stable-exit", {
          appCid: "bafyapp2",
          contractVersion: "2",
        });
        expect(updatedCid.service.appCid).toBe("bafyapp2");
        expect(updatedCid.activeGrant).toBeNull();

        // handleRunExited with signal exit (exitCode === null) and with desired='stopped'
        mgrOk.register({
          serviceId: "svc-sig",
          appCid: "bafyapp1",
          restartPolicy: "always",
          contractVersion: "1",
        });
        grantService(store, "svc-sig");
        await mgrOk.start("svc-sig");
        const sigRun = mgrOk.inspect("svc-sig").activeRun!;
        store.updateRun(sigRun.runId, {
          status: "exited",
          exitKind: "signal",
          exitCode: null,
          exitSignal: 9,
        });
        expect(
          (await mgrOk.handleRunExited(sigRun.runId))?.runtime.status,
        ).toBe("retrying");

        // reconcileBoot skips failed services
        store.updateServiceRuntime("svc-sig", { status: "failed" });
        await mgrOk.authorize("svc-sig");
        await mgrOk.enable("svc-sig");
        const bootSkipFailed = await mgrOk.reconcileBoot("wb-skip-failed");
        expect(bootSkipFailed.started).not.toContain("svc-sig");

        // handleRunExited ignores activity-owned runs and desired='stopped' runs
        store.createActivity({
          activityId: "act-for-svc-test",
          appCid: "bafyapp1",
        });
        const actRun = store.createRunIntent({
          ownerKind: "activity",
          ownerId: "act-for-svc-test",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: [],
          approvedEpoch: "1",
          approvedBarrier: "bar-1",
        });
        expect(await mgrOk.handleRunExited(actRun.runId)).toBeNull();

        store.upsertService({
          serviceId: "svc-sig",
          appCid: "bafyapp1",
          argvTemplate: [],
          restartPolicy: "always",
          enabled: false,
          desired: "stopped",
        });
        store.updateServiceRuntime("svc-sig", { status: "running" });
        expect(
          (await mgrOk.handleRunExited(sigRun.runId))?.runtime.status,
        ).toBe("stopped");

        // reconcileBoot with explicit AbortSignal skips already-running services
        await mgrOk.authorize("svc-ok");
        await mgrOk.enable("svc-ok");
        const bootSkip = await mgrOk.reconcileBoot("wb-skip-running", {
          signal: AbortSignal.timeout(5_000),
        });
        expect(bootSkip.started).not.toContain("svc-ok");

        // enable() and authorize() dual-gate error & recovery paths
        mgrUntrusted.register({
          serviceId: "svc-deny-en",
          appCid: "bafyapp1",
        });
        await expect(mgrUntrusted.enable("svc-deny-en")).rejects.toMatchObject({
          code: "TRUST_DENIED",
        });
        expect(mgrUntrusted.inspect("svc-deny-en").service.enabled).toBe(false);
        expect(mgrUntrusted.inspect("svc-deny-en").activeGrant).toBeNull();

        await expect(mgrUnavail.authorize("svc-deny-en")).rejects.toMatchObject(
          {
            code: "TRUST_UNAVAILABLE",
          },
        );

        // Non-unavailable KernelApiError during evaluateTrustForGrant rethrows
        const badEvalMock = createMockKernelClient({
          trustError: new KernelApiError({
            code: "protocol.invalidRequest",
            message: "bad cid",
            httpStatus: 400,
            detail: null,
          }),
        });
        const mgrBadEval = new L1ServiceManager({
          store,
          client: badEvalMock.client,
          deviceId: "dev-1",
        });
        await expect(
          mgrBadEval.authorize("svc-deny-en", {
            signal: AbortSignal.timeout(5_000),
          }),
        ).rejects.toThrow(KernelApiError);

        // authorize() issues a fresh grant, clears blocked_trust to stopped, keeps enabled=false & failed untouched
        store.updateServiceRuntime("svc-deny-en", { status: "blocked_trust" });
        const authed = await mgrOk.authorize("svc-deny-en");
        expect(authed.service.enabled).toBe(false);
        expect(authed.runtime.status).toBe("stopped");
        expect(authed.activeGrant).not.toBeNull();

        // enable() with active grant when trust is unavailable returns TRUST_UNAVAILABLE
        await expect(mgrUnavail.enable("svc-deny-en")).rejects.toMatchObject({
          code: "TRUST_UNAVAILABLE",
        });

        // enable() verifies existing grant, clears blocked_trust to stopped, and keeps the same grant
        store.updateServiceRuntime("svc-deny-en", { status: "blocked_trust" });
        const reEnabled = await mgrOk.enable("svc-deny-en");
        expect(reEnabled.service.enabled).toBe(true);
        expect(reEnabled.runtime.status).toBe("stopped");
        expect(reEnabled.activeGrant?.grantId).toBe(
          authed.activeGrant?.grantId,
        );

        // Mid-stop trust revocation race: stop() must NOT overwrite blocked_trust / trust_revoke
        const midRevokeMock = createMockKernelClient({ sessionPrefix: "mid" });
        const mgrMid = new L1ServiceManager({
          store,
          client: midRevokeMock.client,
          deviceId: "dev-1",
        });
        mgrMid.register({ serviceId: "svc-mid-rev", appCid: "bafyapp1" });
        await mgrMid.authorize("svc-mid-rev");
        await mgrMid.start("svc-mid-rev");
        const midRun = mgrMid.inspect("svc-mid-rev").activeRun!;
        midRevokeMock.client.session.stop = vi.fn(() => {
          // Simulate L1TrustMonitor marking run blocked_trust + trust_revoke during 5s stop window
          store.updateRun(midRun.runId, {
            status: "blocked_trust",
            stopIntent: "trust_revoke",
          });
          store.updateServiceRuntime("svc-mid-rev", {
            status: "blocked_trust",
          });
          return Promise.resolve({
            cursor: "boot-1:101",
            process: {
              sessionId: midRun.sessionId!,
              appCid: "bafyapp1",
              argv: [],
              startedAt: "2026-12-20T00:00:00.000Z",
              state: {
                kind: "exited" as const,
                endedAt: "2026-12-20T00:01:00.000Z",
                exit: { kind: "killed" as const },
              },
            },
          });
        });
        const afterMidStop = await mgrMid.stop("svc-mid-rev");
        expect(afterMidStop.runtime.status).toBe("blocked_trust");
        expect(store.getRun(midRun.runId)?.status).toBe("blocked_trust");
        expect(store.getRun(midRun.runId)?.stopIntent).toBe("trust_revoke");

        // Unexpected synchronous store failure during launch enters reconciling
        const origCreateIntent = store.createRunIntent.bind(store);
        store.createRunIntent = () => {
          throw new Error("disk busy");
        };
        mgrOk.register({ serviceId: "svc-disk-err", appCid: "bafyapp1" });
        grantService(store, "svc-disk-err");
        await expect(mgrOk.start("svc-disk-err")).rejects.toMatchObject({
          code: "RECONCILING",
        });
        store.createRunIntent = origCreateIntent;

        // stop on a service whose active run has no sessionId (intent) cleanly stops without IPC
        mgrOk.register({ serviceId: "svc-intent", appCid: "bafyapp1" });
        store.createRunIntent({
          runId: "run-intent-only",
          ownerKind: "service",
          ownerId: "svc-intent",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: [],
          approvedEpoch: "1",
          approvedBarrier: "bar-1",
        });
        const stoppedIntent = await mgrOk.stop("svc-intent");
        expect(stoppedIntent.runtime.status).toBe("stopped");
        // Calling stop again when no active run exists is idempotent
        expect((await mgrOk.stop("svc-intent")).runtime.status).toBe("stopped");

        // remove() with an active launch grant revokes it before deleting the service
        mgrOk.register({ serviceId: "svc-rm-grant", appCid: "bafyapp1" });
        const grantToRevoke = grantService(store, "svc-rm-grant");
        expect((await mgrOk.remove("svc-rm-grant")).removed).toBe(true);
        expect(
          store.getActiveLaunchGrant("service", "svc-rm-grant"),
        ).toBeNull();
        expect(grantToRevoke.grantId).toBeTruthy();

        // Missing service_runtime row triggers SERVICE_NOT_FOUND in requireService
        const origGetRuntime = store.getServiceRuntime.bind(store);
        store.getServiceRuntime = () => null;
        expect(() => mgrOk.inspect("svc-intent")).toThrow(/runtime/i);
        store.getServiceRuntime = origGetRuntime;
      } finally {
        store.close();
      }
    });

    it("serializes concurrent reconcileBoot, start, tick, and handleRunExited per serviceId without double launch (ISS-019)", async () => {
      const nowMs = Date.parse("2026-12-20T00:00:00.000Z");
      const store = new L1Store(":memory:", {
        now: () => new Date(nowMs).toISOString(),
      });
      store.bindWorkspace({
        stateHash: "h-serial",
        deviceId: "dev-1",
        workbenchRunId: "wb-1",
        kernelBoot: "boot-1",
      });

      let startCount = 0;
      let releaseFirstStart!: () => void;
      let notifyFirstStartEntered!: () => void;
      const firstStartGate = new Promise<void>((resolve) => {
        notifyFirstStartEntered = resolve;
      });

      const delayedClient = {
        trust: {
          evaluate: vi.fn(async () => {
            await new Promise((r) => setTimeout(r, 15));
            return { trusted: true, epoch: "1", barrier: "bar-1" };
          }),
        },
        session: {
          start: vi.fn(
            async (input: { appCid: string; argv?: readonly string[] }) => {
              startCount += 1;
              if (startCount === 1) {
                notifyFirstStartEntered();
                await new Promise<void>((resolve) => {
                  releaseFirstStart = resolve;
                });
              }
              return {
                cursor: `boot-2:${String(startCount)}`,
                process: {
                  sessionId: `sess-boot2-${String(startCount)}`,
                  appCid: input.appCid,
                  argv: [...(input.argv ?? [])],
                  startedAt: new Date(nowMs).toISOString(),
                  state: { kind: "running" as const },
                },
              };
            },
          ),
          stop: vi.fn(),
          kill: vi.fn(),
        },
      } as unknown as Pick<KernelClient, "session" | "trust">;

      const mgr = new L1ServiceManager({
        store,
        client: delayedClient,
        deviceId: "dev-1",
        now: () => nowMs,
      });

      try {
        mgr.register({
          serviceId: "svc-keep",
          appCid: "bafyapp1",
          restartPolicy: "on-failure",
        });
        grantService(store, "svc-keep");

        // Simulate gen 1 run lost due to kernel boot change
        store.upsertService({
          serviceId: "svc-keep",
          appCid: "bafyapp1",
          argvTemplate: [],
          restartPolicy: "on-failure",
          enabled: true,
          desired: "running",
        });
        store.updateServiceRuntime("svc-keep", {
          runGeneration: 1,
          status: "retrying",
          nextRetryAt: new Date(nowMs - 1_000).toISOString(),
        });
        const oldRun = store.createRunIntent({
          runId: "run-old-boot1",
          ownerKind: "service",
          ownerId: "svc-keep",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: [],
          approvedEpoch: "1",
          approvedBarrier: "bar-1",
          kernelBoot: "boot-1",
        });
        store.updateRun(oldRun.runId, {
          status: "lost",
          exitAttribution: "kernel_boot_changed",
        });
        store.updateWorkspaceState({ kernelBoot: "boot-2" });

        // Fire handleRunExited + two concurrent reconcileBoot("recovery") + tick() + start() simultaneously
        const pExit = mgr.handleRunExited(oldRun.runId);
        const pRec1 = mgr.reconcileBoot("wb-1", { modeOverride: "recovery" });
        const pRec2 = mgr.reconcileBoot("wb-1", { modeOverride: "recovery" });
        const pTick = mgr.tick();
        const pStart = mgr.start("svc-keep");

        await firstStartGate;
        releaseFirstStart();

        const [exitView, rec1, rec2, tickRes, startView] = await Promise.all([
          pExit,
          pRec1,
          pRec2,
          pTick,
          pStart,
        ]);

        expect(exitView?.runtime.status).toBe("stopped");
        expect(startCount).toBe(1);
        expect([...rec1.started, ...rec2.started]).toEqual(["svc-keep"]);
        expect(tickRes.retriedIds).toEqual([]);
        expect(startView.runtime.runGeneration).toBe(2);
        expect(startView.runtime.status).toBe("running");

        const runs = store.listRunsByOwner("service", "svc-keep");
        const boot2Runs = runs.filter((r) => r.kernelBoot === "boot-2");
        expect(boot2Runs).toHaveLength(1);
        expect(boot2Runs[0]?.runGeneration).toBe(2);
        expect(boot2Runs[0]?.status).toBe("running");

        // tick() skips retrying a service that already has an active run
        store.updateServiceRuntime("svc-keep", {
          status: "retrying",
          nextRetryAt: new Date(nowMs - 500).toISOString(),
        });
        const skippedTick = await mgr.tick();
        expect(skippedTick.retriedIds).toEqual([]);
        expect(startCount).toBe(1);
      } finally {
        store.close();
      }
    });
  },
);
