import {
  KernelApiError,
  type KernelClient,
  type KernelSseEvent,
  type Verdict,
} from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import { L1Store } from "../src/l1-store.js";
import { L1TrustMonitor, verifyLaunchGates } from "../src/l1-trust-monitor.js";

function seedRunningService(
  store: L1Store,
  overrides?: {
    serviceId?: string;
    appCid?: string;
    deviceId?: string;
    epoch?: string;
    barrier?: string;
    sessionId?: string;
    runId?: string;
  },
) {
  const serviceId = overrides?.serviceId ?? "svc-a";
  const appCid = overrides?.appCid ?? "bafyappA";
  const deviceId = overrides?.deviceId ?? "dev-1";
  const epoch = overrides?.epoch ?? "1";
  const barrier = overrides?.barrier ?? "bar-1";
  const runId = overrides?.runId ?? "run-a";
  const sessionId = overrides?.sessionId ?? "sess-a";

  store.upsertService({
    serviceId,
    appCid,
    argvTemplate: ["--run"],
    restartPolicy: "always",
    desired: "running",
  });
  const grant = store.createLaunchGrant({
    ownerKind: "service",
    ownerId: serviceId,
    deviceId,
    appCid,
    argv: ["--run"],
    contractVersion: "1",
    approvedEpoch: epoch,
    approvedBarrier: barrier,
  });
  const run = store.createRunIntent({
    runId,
    ownerKind: "service",
    ownerId: serviceId,
    runGeneration: 1,
    appCid,
    argv: ["--run", `--ipab-run-id=${runId}`],
    grantId: grant.grantId,
    approvedEpoch: epoch,
    approvedBarrier: barrier,
    kernelBoot: "boot-1",
  });
  store.updateRun(run.runId, {
    kernelBoot: "boot-1",
    sessionId,
    status: "running",
  });
  return { grant, run: store.getRun(run.runId)! };
}

describe(
  "l1-trust-monitor dual-gate and real-time revocation",
  { tags: ["mock"] },
  () => {
    it("enforces dual-gate launch checks and distinguishes trust.unavailable from revocation", async () => {
      const store = new L1Store(":memory:");
      try {
        const evaluate = vi.fn<() => Promise<Verdict>>();
        const client = {
          trust: { evaluate },
        } as unknown as Pick<KernelClient, "trust">;

        // Missing grant
        const missing = await verifyLaunchGates(store, client, {
          ownerKind: "service",
          ownerId: "svc-a",
          deviceId: "dev-1",
          appCid: "bafyappA",
          argv: ["--run"],
        });
        expect(missing).toMatchObject({
          allowed: false,
          reason: "missing_grant",
        });

        seedRunningService(store);

        // Grant mismatch (different argv order/content) and contractVersion mismatch
        const contractMismatch = await verifyLaunchGates(store, client, {
          ownerKind: "service",
          ownerId: "svc-a",
          deviceId: "dev-1",
          appCid: "bafyappA",
          argv: ["--run"],
          contractVersion: "2",
        });
        expect(contractMismatch).toMatchObject({
          allowed: false,
          reason: "grant_mismatch",
        });

        const mismatch = await verifyLaunchGates(store, client, {
          ownerKind: "service",
          ownerId: "svc-a",
          deviceId: "dev-1",
          appCid: "bafyappA",
          argv: ["--other"],
        });
        expect(mismatch).toMatchObject({
          allowed: false,
          reason: "grant_mismatch",
        });

        // trust.unavailable pauses launches without revoking
        evaluate.mockRejectedValueOnce(
          new KernelApiError({
            code: "trust.unavailable",
            message: "trust db offline",
            httpStatus: 503,
            detail: null,
          }),
        );
        const unavailable = await verifyLaunchGates(store, client, {
          ownerKind: "service",
          ownerId: "svc-a",
          deviceId: "dev-1",
          appCid: "bafyappA",
          argv: ["--run"],
        });
        expect(unavailable).toMatchObject({
          allowed: false,
          reason: "trust_unavailable",
        });

        // Untrusted verdict
        evaluate.mockResolvedValueOnce({
          trusted: false,
          epoch: "1",
          barrier: "bar-1",
        });
        const untrusted = await verifyLaunchGates(store, client, {
          ownerKind: "service",
          ownerId: "svc-a",
          deviceId: "dev-1",
          appCid: "bafyappA",
          argv: ["--run"],
        });
        expect(untrusted).toMatchObject({
          allowed: false,
          reason: "untrusted",
        });

        // Stale epoch/barrier
        evaluate.mockResolvedValueOnce({
          trusted: true,
          epoch: "2",
          barrier: "bar-2",
        });
        const stale = await verifyLaunchGates(store, client, {
          ownerKind: "service",
          ownerId: "svc-a",
          deviceId: "dev-1",
          appCid: "bafyappA",
          argv: ["--run"],
        });
        expect(stale).toMatchObject({ allowed: false, reason: "grant_stale" });

        // Exact dual-gate pass
        evaluate.mockResolvedValueOnce({
          trusted: true,
          epoch: "1",
          barrier: "bar-1",
        });
        const allowed = await verifyLaunchGates(store, client, {
          ownerKind: "service",
          ownerId: "svc-a",
          deviceId: "dev-1",
          appCid: "bafyappA",
          argv: ["--run"],
        });
        expect(allowed.allowed).toBe(true);
      } finally {
        store.close();
      }
    });

    it("scans deduplicated appCids, immediately kills revoked sessions, and never kills on trust.unavailable", async () => {
      const store = new L1Store(":memory:");
      try {
        store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
        });
        // Two running instances sharing the same appCid
        seedRunningService(store, {
          serviceId: "svc-1",
          appCid: "bafyshared",
          runId: "run-1",
          sessionId: "sess-1",
        });
        seedRunningService(store, {
          serviceId: "svc-2",
          appCid: "bafyshared",
          runId: "run-2",
          sessionId: "sess-2",
        });

        const evaluate = vi.fn();
        const kill = vi.fn(() => Promise.resolve({}));
        const client = {
          trust: { evaluate },
          session: { kill },
          subscribeEvents: vi.fn(),
        } as unknown as Pick<
          KernelClient,
          "trust" | "session" | "subscribeEvents"
        >;

        const onTrustUnavailableChanged = vi.fn();
        const monitor = new L1TrustMonitor({
          store,
          client,
          deviceId: "dev-1",
          onTrustUnavailableChanged,
        });

        // 1. trust.unavailable -> pauses launches, does NOT kill or revoke
        evaluate.mockRejectedValueOnce(
          new KernelApiError({
            code: "trust.unavailable",
            message: "unavailable",
            httpStatus: 503,
            detail: null,
          }),
        );
        const unavailSummary = await monitor.scanOnce();
        expect(unavailSummary.trustUnavailable).toBe(true);
        expect(unavailSummary.evaluatedAppCids).toEqual(["bafyshared"]);
        expect(evaluate).toHaveBeenCalledTimes(1);
        expect(kill).not.toHaveBeenCalled();
        expect(store.getRun("run-1")?.status).toBe("running");
        expect(monitor.isTrustUnavailable()).toBe(true);

        // 2. Confirmed revocation -> persists blocked_trust and immediately kills both sessions
        evaluate.mockResolvedValueOnce({
          trusted: false,
          epoch: "1",
          barrier: "bar-1",
        });
        const revokedSummary = await monitor.triggerScan({ revision: "7" });
        expect(revokedSummary.trustUnavailable).toBe(false);
        expect([...revokedSummary.blockedRunIds].sort()).toEqual([
          "run-1",
          "run-2",
        ]);
        expect([...revokedSummary.killedSessionIds].sort()).toEqual([
          "sess-1",
          "sess-2",
        ]);
        expect(revokedSummary.revokedGrantIds).toHaveLength(2);
        expect(store.getRun("run-1")?.status).toBe("blocked_trust");
        expect(store.getServiceRuntime("svc-1")?.status).toBe("blocked_trust");
        expect(store.getWorkspace()?.trustPendingRevision).toBeNull();
        expect(monitor.isTrustUnavailable()).toBe(false);
      } finally {
        store.close();
      }
    });

    it("tracks SSE cursor across reconnects, recovers from 409 events.invalidCursor, and covers start_unknown runs", async () => {
      const store = new L1Store(":memory:");
      try {
        seedRunningService(store);
        // Also seed a start_unknown run for another appCid to verify ACTIVE_RUN_STATUSES coverage
        store.upsertService({
          serviceId: "svc-unk",
          appCid: "bafyunk",
          argvTemplate: [],
          restartPolicy: "never",
          desired: "running",
        });
        const unkRun = store.createRunIntent({
          runId: "run-unk",
          ownerKind: "service",
          ownerId: "svc-unk",
          runGeneration: 1,
          appCid: "bafyunk",
          argv: ["--ipab-run-id=run-unk"],
          approvedEpoch: "1",
          approvedBarrier: "bar-1",
        });
        store.updateRun(unkRun.runId, { status: "start_unknown" });

        const evaluate = vi.fn((req: { appCid: string }) =>
          Promise.resolve({
            trusted: req.appCid !== "bafyunk",
            epoch: "1",
            barrier: "bar-1",
          }),
        );
        const kill = vi.fn();
        const receivedLastEventIds: (string | undefined)[] = [];
        let attempt = 0;
        let thirdAttemptResolve: (() => void) | null = null;
        const thirdAttemptReached = new Promise<void>((resolve) => {
          thirdAttemptResolve = resolve;
        });

        const subscribeEvents = vi.fn(async function* (opts: {
          topics: readonly string[];
          lastEventId?: string;
          signal?: AbortSignal;
        }): AsyncIterable<KernelSseEvent> {
          attempt += 1;
          receivedLastEventIds.push(opts.lastEventId);
          expect(opts.topics).toEqual([
            "trust.changed",
            "session.stateChanged",
          ]);
          if (attempt === 1) {
            yield {
              id: "boot-1:10",
              event: "events.checkpoint",
              data: {},
            };
            // Drop connection to force reconnect with lastEventId="boot-1:10"
            return;
          }
          if (attempt === 2) {
            throw new KernelApiError({
              code: "events.invalidCursor",
              message: "cursor evicted",
              httpStatus: 409,
              detail: null,
            });
          }
          yield {
            id: "boot-2:1",
            event: "events.checkpoint",
            data: {},
          };
          thirdAttemptResolve?.();
          if (opts.signal?.aborted) return;
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
        });

        const client = {
          trust: { evaluate },
          session: { kill },
          subscribeEvents,
        } as unknown as Pick<
          KernelClient,
          "trust" | "session" | "subscribeEvents"
        >;

        const monitor = new L1TrustMonitor({
          store,
          client,
          deviceId: "dev-1",
          reconnectDelayMs: 5,
          fullSweepIntervalMs: 60_000,
        });

        monitor.start();
        await thirdAttemptReached;
        await monitor.stop();

        expect(receivedLastEventIds.slice(0, 3)).toEqual([
          undefined,
          "boot-1:10",
          undefined,
        ]);
        expect(store.getRun("run-unk")?.status).toBe("blocked_trust");
        expect(store.getServiceRuntime("svc-unk")?.status).toBe(
          "blocked_trust",
        );
      } finally {
        store.close();
      }
    });

    it("handles SSE trust.changed coalescing, activity blocked_trust, epoch change, and session.notFound on kill", async () => {
      const store = new L1Store(":memory:");
      try {
        store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
        });
        store.createActivity({ activityId: "act-1", appCid: "bafyact" });
        const grant = store.createLaunchGrant({
          ownerKind: "activity",
          ownerId: "act-1",
          deviceId: "dev-1",
          appCid: "bafyact",
          argv: ["--edit"],
          contractVersion: "1",
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        const run = store.createRunIntent({
          runId: "run-act-1",
          ownerKind: "activity",
          ownerId: "act-1",
          runGeneration: 1,
          appCid: "bafyact",
          argv: ["--edit", "--ipab-run-id=run-act-1"],
          grantId: grant.grantId,
          approvedEpoch: "1",
          approvedBarrier: "b1",
          kernelBoot: "boot-1",
        });
        store.updateRun(run.runId, {
          kernelBoot: "boot-1",
          sessionId: "sess-act-1",
          status: "running",
        });

        let scanCount = 0;
        let doneResolve: (() => void) | null = null;
        const done = new Promise<void>((r) => {
          doneResolve = r;
        });

        const evaluate = vi.fn(async () => {
          await Promise.resolve();
          // Epoch changed -> stale grant & run must be blocked_trust
          return { trusted: true, epoch: "2", barrier: "b2" };
        });
        const kill = vi.fn(() =>
          Promise.reject(
            new KernelApiError({
              code: "session.notFound",
              message: "already exited",
              httpStatus: 404,
              detail: null,
            }),
          ),
        );

        const subscribeEvents = vi.fn(async function* (opts: {
          signal?: AbortSignal;
        }): AsyncIterable<KernelSseEvent> {
          // Emit two rapid strongly-typed trust.changed events (coalesced) and a running session.stateChanged
          yield {
            id: "boot-1:1",
            event: "trust.changed",
            data: {
              revision: "10",
              epoch: "2",
              generation: "1",
            },
          };
          yield {
            id: "boot-1:2",
            event: "trust.changed",
            data: {
              revision: "11",
              epoch: "2",
              generation: "1",
            },
          };
          yield {
            id: "boot-1:3",
            event: "session.stateChanged",
            data: {
              sessionId: "sess-act-1",
              appCid: "bafyact",
              argv: ["--edit"],
              startedAt: "2026-12-20T00:00:00.000Z",
              state: { kind: "running" },
            },
          };
          if (opts.signal?.aborted) return;
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
        });

        const client = {
          trust: { evaluate },
          session: { kill },
          subscribeEvents,
        } as unknown as Pick<
          KernelClient,
          "trust" | "session" | "subscribeEvents"
        >;

        const monitor = new L1TrustMonitor({
          store,
          client,
          deviceId: "dev-1",
          fullSweepIntervalMs: 60_000,
          onScanCompleted: () => {
            scanCount += 1;
            if (scanCount >= 1) doneResolve?.();
          },
        });

        monitor.start();
        await done;
        await monitor.stop();

        expect(store.getRun("run-act-1")?.status).toBe("blocked_trust");
        expect(store.getActivity("act-1")?.lifecycle).toBe("blocked_trust");
        expect(kill).toHaveBeenCalledWith(
          { sessionId: "sess-act-1" },
          expect.anything(),
        );
      } finally {
        store.close();
      }
    });

    it("coalesces in-flight triggerScan calls, runs fullSweepLoop, and handles idempotent start/stop", async () => {
      const store = new L1Store(":memory:");
      try {
        store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
        });
        seedRunningService(store);

        const gate = { release: () => {} };
        let evalCalls = 0;
        const evaluate = vi.fn(async () => {
          evalCalls += 1;
          if (evalCalls === 1) {
            await new Promise<void>((resolve) => {
              gate.release = resolve;
            });
          }
          return { trusted: true, epoch: "1", barrier: "bar-1" };
        });

        let sweepDoneResolve: (() => void) | null = null;
        const sweepDone = new Promise<void>((r) => {
          sweepDoneResolve = r;
        });

        const client = {
          trust: { evaluate },
          session: { kill: vi.fn() },
          subscribeEvents: vi.fn(async function* (opts: {
            signal?: AbortSignal;
          }): AsyncIterable<KernelSseEvent> {
            yield* [];
            if (opts.signal?.aborted) return;
            await new Promise<void>((resolve) => {
              opts.signal?.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                { once: true },
              );
            });
          }),
        } as unknown as Pick<
          KernelClient,
          "trust" | "session" | "subscribeEvents"
        >;

        const monitor = new L1TrustMonitor({
          store,
          client,
          deviceId: "dev-1",
          fullSweepIntervalMs: 15,
          onScanCompleted: () => {
            if (evalCalls >= 3) sweepDoneResolve?.();
          },
        });

        // stop before start is a no-op
        await monitor.stop();

        // Coalesce concurrent triggerScan while first scan is in flight
        const p1 = monitor.triggerScan({ revision: "1" });
        const p2 = monitor.triggerScan({ revision: "2" });
        expect(p1).toBe(p2);
        gate.release();
        await p1;
        expect(evalCalls).toBe(2);

        // Start twice (second is no-op) and wait for periodic full sweep
        monitor.start();
        monitor.start();
        await sweepDone;
        await monitor.stop();
        expect(evalCalls).toBeGreaterThanOrEqual(3);

        // argv length mismatch & non-unavailable KernelApiError rethrow in verifyLaunchGates
        const lenMismatch = await verifyLaunchGates(
          store,
          client,
          {
            ownerKind: "service",
            ownerId: "svc-a",
            deviceId: "dev-1",
            appCid: "bafyappA",
            argv: ["--run", "--extra"],
          },
          { signal: new AbortController().signal },
        );
        expect(lenMismatch).toMatchObject({
          allowed: false,
          reason: "grant_mismatch",
        });

        const badReqClient = {
          trust: {
            evaluate: vi.fn(() =>
              Promise.reject(
                new KernelApiError({
                  code: "protocol.invalidRequest",
                  message: "bad cid",
                  httpStatus: 400,
                  detail: null,
                }),
              ),
            ),
          },
        } as unknown as Pick<KernelClient, "trust">;
        await expect(
          verifyLaunchGates(
            store,
            badReqClient,
            {
              ownerKind: "service",
              ownerId: "svc-a",
              deviceId: "dev-1",
              appCid: "bafyappA",
              argv: ["--run"],
            },
            { signal: new AbortController().signal },
          ),
        ).rejects.toThrow(KernelApiError);

        // Revoking an unbound intent (sessionId === null) marks blocked_trust without calling kill
        const unboundRun = store.createRunIntent({
          runId: "run-unbound",
          ownerKind: "service",
          ownerId: "svc-a",
          runGeneration: 2,
          appCid: "bafyunbound",
          argv: ["--ipab-run-id=run-unbound"],
          approvedEpoch: "1",
          approvedBarrier: "bar-1",
        });
        const killNotRunning = vi.fn(() =>
          Promise.reject(
            new KernelApiError({
              code: "session.notRunning",
              message: "stopped",
              httpStatus: 409,
              detail: null,
            }),
          ),
        );
        const revClient = {
          trust: {
            evaluate: vi.fn(() =>
              Promise.resolve({ trusted: false, epoch: "1", barrier: "bar-1" }),
            ),
          },
          session: { kill: killNotRunning },
          subscribeEvents: vi.fn(async function* (opts: {
            signal?: AbortSignal;
          }): AsyncIterable<KernelSseEvent> {
            await Promise.resolve();
            // Emit exited session event (ignored) then throw transient error to test reconnect
            yield {
              id: "boot-1:9",
              event: "session.stateChanged",
              data: {
                sessionId: "s-exited",
                appCid: "bafyunbound",
                argv: [],
                startedAt: "2026-12-20T00:00:00.000Z",
                state: {
                  kind: "exited",
                  endedAt: "2026-12-20T00:00:01.000Z",
                  exit: { kind: "code", code: 0 },
                },
              },
            };
            if (!opts.signal?.aborted) {
              throw new Error("transient stream drop");
            }
          }),
        } as unknown as Pick<
          KernelClient,
          "trust" | "session" | "subscribeEvents"
        >;
        const revMonitor = new L1TrustMonitor({
          store,
          client: revClient,
          deviceId: "dev-1",
          reconnectDelayMs: 5,
          fullSweepIntervalMs: 60_000,
        });
        // Seed a running session whose kill throws a transport error (best-effort)
        seedRunningService(store, {
          serviceId: "svc-kill-err",
          appCid: "bafykillerr",
          runId: "run-kill-err",
          sessionId: "sess-kill-err",
        });
        killNotRunning.mockRejectedValueOnce(new Error("pipe broken"));
        const revSummary = await revMonitor.scanOnce();
        expect(revSummary.blockedRunIds).toContain(unboundRun.runId);
        expect(store.getRun(unboundRun.runId)?.status).toBe("blocked_trust");
        revMonitor.start();
        await new Promise((r) => setTimeout(r, 20));
        await revMonitor.stop();

        // scanOnce with aborted signal breaks cleanly & non-unavailable KernelApiError rethrows
        seedRunningService(store, {
          serviceId: "svc-err",
          appCid: "bafyerr",
          runId: "run-err",
          sessionId: "sess-err",
        });
        const aborted = new AbortController();
        aborted.abort();
        const abortedSummary = await revMonitor.scanOnce(aborted.signal);
        expect(abortedSummary.blockedRunIds).toEqual([]);

        const badScanMonitor = new L1TrustMonitor({
          store,
          client: {
            trust: {
              evaluate: vi.fn(() =>
                Promise.reject(
                  new KernelApiError({
                    code: "protocol.invalidRequest",
                    message: "bad",
                    httpStatus: 400,
                    detail: null,
                  }),
                ),
              ),
            },
            session: { kill: vi.fn() },
            subscribeEvents: vi.fn(),
          } as unknown as Pick<
            KernelClient,
            "trust" | "session" | "subscribeEvents"
          >,
          deviceId: "dev-1",
        });
        await expect(badScanMonitor.scanOnce()).rejects.toThrow(KernelApiError);
      } finally {
        store.close();
      }
    });

    it("probes trust.inspect when there are no active runs or grants and reflects trust.unavailable accurately", async () => {
      const store = new L1Store(":memory:");
      try {
        const inspect = vi.fn();
        const client = {
          trust: { evaluate: vi.fn(), inspect },
          session: { kill: vi.fn() },
          subscribeEvents: vi.fn(),
        } as unknown as Pick<
          KernelClient,
          "trust" | "session" | "subscribeEvents"
        >;

        const onTrustUnavailableChanged = vi.fn();
        const monitor = new L1TrustMonitor({
          store,
          client,
          deviceId: "dev-1",
          onTrustUnavailableChanged,
        });

        // 1. Without --trust-root, trust.inspect returns 503 trust.unavailable
        inspect.mockRejectedValueOnce(
          new KernelApiError({
            code: "trust.unavailable",
            message: "trust root public key is not configured",
            httpStatus: 503,
            detail: null,
          }),
        );
        const unavail = await monitor.scanOnce();
        expect(unavail.evaluatedAppCids).toEqual([]);
        expect(unavail.trustUnavailable).toBe(true);
        expect(monitor.isTrustUnavailable()).toBe(true);
        expect(onTrustUnavailableChanged).toHaveBeenLastCalledWith(true);

        // 2. Once trust authority becomes available, trustUnavailable flips back to false
        inspect.mockResolvedValueOnce({
          root: "r1",
          generation: "1",
          epoch: "1",
          roster: null,
        });
        const avail = await monitor.scanOnce();
        expect(avail.trustUnavailable).toBe(false);
        expect(monitor.isTrustUnavailable()).toBe(false);
        expect(onTrustUnavailableChanged).toHaveBeenLastCalledWith(false);

        // 3. Non-unavailable errors from trust.inspect are rethrown
        inspect.mockRejectedValueOnce(
          new KernelApiError({
            code: "protocol.invalidRequest",
            message: "bad",
            httpStatus: 400,
            detail: null,
          }),
        );
        await expect(monitor.scanOnce()).rejects.toThrow(KernelApiError);
      } finally {
        store.close();
      }
    });
  },
);
