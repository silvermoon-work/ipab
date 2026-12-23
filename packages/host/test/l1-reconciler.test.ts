import {
  KernelApiError,
  type KernelClient,
  type KernelSseEvent,
  type Process,
} from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import { L1Store } from "../src/l1-store.js";
import {
  buildLaunchArgv,
  L1Reconciler,
  launchWithIntent,
  minCursor,
  parseCursor,
  parseLaunchMarkers,
  reconcileSnapshot,
  waitForSessionExit,
} from "../src/l1-reconciler.js";

describe(
  "l1-reconciler cursor, launch intent, and snapshot/SSE reconciliation",
  { tags: ["mock"] },
  () => {
    it("waitForSessionExit polls stopping->exited, handles session.notFound, rethrows errors, and respects AbortSignal", async () => {
      // 1. stopping -> exited
      let calls = 0;
      const pollClient = {
        session: {
          inspect: vi.fn(() => {
            calls += 1;
            return Promise.resolve({
              cursor: "boot-1:1",
              process: {
                sessionId: "s1",
                appCid: "bafy1",
                argv: [],
                startedAt: "2026-12-20T00:00:00.000Z",
                state:
                  calls === 1
                    ? { kind: "stopping" as const }
                    : {
                        kind: "exited" as const,
                        endedAt: "2026-12-20T00:00:01.000Z",
                        exit: { kind: "code" as const, code: 0 },
                      },
              },
            });
          }),
        },
      } as unknown as Pick<KernelClient, "session">;
      await waitForSessionExit(pollClient, "s1", { pollMs: 5, maxWaitMs: 500 });
      expect(calls).toBe(2);

      // 2. session.notFound returns cleanly
      const nfClient = {
        session: {
          inspect: vi.fn(() =>
            Promise.reject(
              new KernelApiError({
                code: "session.notFound",
                message: "gone",
                httpStatus: 404,
                detail: null,
              }),
            ),
          ),
        },
      } as unknown as Pick<KernelClient, "session">;
      await waitForSessionExit(nfClient, "s-nf", { pollMs: 5, maxWaitMs: 500 });

      // 3. Unexpected error rethrows
      const errClient = {
        session: {
          inspect: vi.fn(() => Promise.reject(new Error("pipe broken"))),
        },
      } as unknown as Pick<KernelClient, "session">;
      await expect(
        waitForSessionExit(errClient, "s-err", { pollMs: 5, maxWaitMs: 500 }),
      ).rejects.toThrow(/pipe broken/);

      // 4. Pre-aborted and mid-sleep aborted AbortSignal return cleanly
      const preAborted = new AbortController();
      preAborted.abort();
      await waitForSessionExit(pollClient, "s-abort", {
        signal: preAborted.signal,
        pollMs: 5,
      });

      const midAc = new AbortController();
      const slowClient = {
        session: {
          inspect: vi.fn(() => {
            setTimeout(() => {
              midAc.abort();
            }, 5);
            return Promise.resolve({
              cursor: "boot-1:2",
              process: {
                sessionId: "s-slow",
                appCid: "bafy1",
                argv: [],
                startedAt: "2026-12-20T00:00:00.000Z",
                state: { kind: "stopping" as const },
              },
            });
          }),
        },
      } as unknown as Pick<KernelClient, "session">;
      await waitForSessionExit(slowClient, "s-slow", {
        signal: midAc.signal,
        pollMs: 500,
        maxWaitMs: 2_000,
      });
    });
    it("parses cursors, computes minCursor, and builds/parses non-secret launch markers", () => {
      expect(parseCursor("boot-a:15")).toEqual({
        boot: "boot-a",
        seq: 15n,
        raw: "boot-a:15",
      });
      expect(minCursor("boot-a:15", "boot-a:9")).toBe("boot-a:9");
      expect(() => parseCursor("malformed")).toThrow(/Invalid kernel cursor/);
      expect(() => minCursor("boot-a:1", "boot-b:2")).toThrow(
        /different kernel boots/,
      );

      const argv = buildLaunchArgv({
        baseArgv: ["--mode", "edit"],
        runId: "run-123",
        activityId: "act-456",
      });
      expect(argv).toEqual([
        "--mode",
        "edit",
        "--ipab-run-id=run-123",
        "--ipab-activity-id=act-456",
      ]);
      expect(parseLaunchMarkers(argv)).toEqual({
        runId: "run-123",
        activityId: "act-456",
        baseArgv: ["--mode", "edit"],
      });
    });

    it("writes LaunchIntent before session.start and handles success, kernel rejection, and lost response", async () => {
      const store = new L1Store(":memory:");
      try {
        const start = vi.fn();
        const client = { session: { start } } as unknown as Pick<
          KernelClient,
          "session"
        >;

        // 1. Success path
        start.mockResolvedValueOnce({
          cursor: "boot-1:10",
          process: {
            sessionId: "sess-1",
            appCid: "bafyapp1",
            argv: ["--flag", "--ipab-run-id=run-ok"],
            startedAt: "2026-12-20T00:00:00.000Z",
            state: { kind: "running" },
          },
        });
        const ok = await launchWithIntent(store, client, {
          runId: "run-ok",
          ownerKind: "service",
          ownerId: "svc-1",
          runGeneration: 1,
          appCid: "bafyapp1",
          baseArgv: ["--flag"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        expect(ok.startUnknown).toBe(false);
        expect(ok.run.status).toBe("running");
        expect(ok.run.sessionId).toBe("sess-1");

        // 2. Lost transport response -> marks start_unknown
        start.mockRejectedValueOnce(new Error("socket hang up"));
        const lost = await launchWithIntent(store, client, {
          runId: "run-lost",
          ownerKind: "service",
          ownerId: "svc-1",
          runGeneration: 2,
          appCid: "bafyapp1",
          baseArgv: ["--flag"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        expect(lost.startUnknown).toBe(true);
        expect(lost.run.status).toBe("start_unknown");

        // 3. Deterministic KernelApiError -> marks exited with attribution
        start.mockRejectedValueOnce(
          new KernelApiError({
            code: "trust.untrusted",
            message: "untrusted",
            httpStatus: 403,
            detail: null,
          }),
        );
        await expect(
          launchWithIntent(store, client, {
            runId: "run-denied",
            ownerKind: "service",
            ownerId: "svc-1",
            runGeneration: 3,
            appCid: "bafyapp1",
            baseArgv: ["--flag"],
            approvedEpoch: "1",
            approvedBarrier: "b1",
          }),
        ).rejects.toThrow(KernelApiError);
        expect(store.getRun("run-denied")?.status).toBe("exited");
        expect(store.getRun("run-denied")?.exitAttribution).toBe(
          "start_rejected:trust.untrusted",
        );
      } finally {
        store.close();
      }
    });

    it("reconciles snapshot: recovers start_unknown, deduplicates managed instances, isolates unknown processes, detects missing tombstones & boot changes", async () => {
      const store = new L1Store(":memory:");
      try {
        store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
          kernelBoot: "boot-1",
        });

        // Run 1 (older generation of svc-1, still running -> will be deduplicated)
        const r1 = store.createRunIntent({
          runId: "run-old",
          ownerKind: "service",
          ownerId: "svc-1",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: ["--ipab-run-id=run-old"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
          kernelBoot: "boot-1",
        });
        store.updateRun(r1.runId, {
          kernelBoot: "boot-1",
          sessionId: "sess-old",
          status: "running",
        });

        // Run 2 (newer generation of svc-1, start_unknown -> recovered as winner)
        const r2 = store.createRunIntent({
          runId: "run-new",
          ownerKind: "service",
          ownerId: "svc-1",
          runGeneration: 2,
          appCid: "bafyapp1",
          argv: ["--ipab-run-id=run-new"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
          kernelBoot: "boot-1",
        });
        store.updateRun(r2.runId, { status: "start_unknown" });

        // Run 3 (bound to boot-1, but vanished from session.list -> missing tombstone -> lost)
        const r3 = store.createRunIntent({
          runId: "run-missing",
          ownerKind: "activity",
          ownerId: "act-1",
          runGeneration: 1,
          appCid: "bafyapp2",
          argv: ["--ipab-run-id=run-missing"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
          kernelBoot: "boot-1",
        });
        store.updateRun(r3.runId, {
          kernelBoot: "boot-1",
          sessionId: "sess-gone",
          status: "running",
        });

        const processes: Process[] = [
          {
            sessionId: "sess-old",
            appCid: "bafyapp1",
            argv: ["--ipab-run-id=run-old"],
            startedAt: "2026-12-20T00:00:01.000Z",
            state: { kind: "running" },
          },
          {
            sessionId: "sess-new",
            appCid: "bafyapp1",
            argv: ["--ipab-run-id=run-new"],
            startedAt: "2026-12-20T00:00:05.000Z",
            state: { kind: "running" },
          },
          {
            sessionId: "sess-foreign",
            appCid: "bafyforeign",
            argv: ["--external"],
            startedAt: "2026-12-20T00:00:02.000Z",
            state: { kind: "running" },
          },
        ];

        const kill = vi.fn(() => Promise.resolve({}));
        const client = {
          kernel: {
            inspect: vi.fn(() =>
              Promise.resolve({
                headCid: "bafyhead",
                cursor: "boot-1:20",
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              }),
            ),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({ processes, cursor: "boot-1:18" }),
            ),
            kill,
          },
        } as unknown as Pick<KernelClient, "kernel" | "session">;

        const summary = await reconcileSnapshot(store, client);
        expect(summary.boot).toBe("boot-1");
        expect(summary.minCursor).toBe("boot-1:18");
        expect(summary.bootChanged).toBe(false);
        expect(summary.recoveredStartUnknownIds).toEqual(["run-new"]);
        expect(summary.deduplicatedSessionIds).toEqual(["sess-old"]);
        expect(summary.lostRunIds).toEqual(["run-missing"]);
        expect(summary.unmanagedProcesses.map((p) => p.sessionId)).toEqual([
          "sess-foreign",
        ]);

        expect(kill).toHaveBeenCalledWith({ sessionId: "sess-old" }, undefined);
        expect(store.getRun("run-new")?.status).toBe("running");
        expect(store.getRun("run-missing")?.status).toBe("lost");
        expect(store.getRun("run-missing")?.exitAttribution).toBe(
          "tombstone_missing",
        );
        expect(store.getWorkspace()?.lastCursor).toBe("boot-1:18");

        // Boot change marks prior-boot runs as lost
        const boot2Client = {
          kernel: {
            inspect: vi.fn(() =>
              Promise.resolve({
                headCid: "bafyhead",
                cursor: "boot-2:1",
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              }),
            ),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({ processes: [], cursor: "boot-2:1" }),
            ),
            kill: vi.fn(),
          },
        } as unknown as Pick<KernelClient, "kernel" | "session">;

        const boot2Summary = await reconcileSnapshot(store, boot2Client);
        expect(boot2Summary.bootChanged).toBe(true);
        expect(store.getRun("run-new")?.status).toBe("lost");
        expect(store.getRun("run-new")?.exitAttribution).toBe(
          "kernel_boot_changed",
        );
        expect(store.getWorkspace()?.kernelBoot).toBe("boot-2");

        // ISS-015: old-boot runs for both services and activities are settled even when workspace.kernelBoot already matches new boot
        store.upsertService({
          serviceId: "svc-stale",
          appCid: "bafyapp1",
          argvTemplate: [],
          restartPolicy: "always",
          enabled: true,
          desired: "running",
        });
        store.updateServiceRuntime("svc-stale", { status: "running" });
        const staleSvcRun = store.createRunIntent({
          runId: "run-stale-svc",
          ownerKind: "service",
          ownerId: "svc-stale",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: ["--ipab-run-id=run-stale-svc"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
          kernelBoot: "boot-1",
        });
        store.updateRun(staleSvcRun.runId, {
          kernelBoot: "boot-1",
          sessionId: "sess-stale-svc",
          status: "running",
        });

        store.createActivity({
          activityId: "act-stale",
          appCid: "bafyapp1",
          lifecycle: "active",
          processState: "running",
        });
        const staleActRun = store.createRunIntent({
          runId: "run-stale-act",
          ownerKind: "activity",
          ownerId: "act-stale",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: ["--ipab-run-id=run-stale-act"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
          kernelBoot: "boot-1",
        });
        store.updateRun(staleActRun.runId, {
          kernelBoot: "boot-1",
          sessionId: "sess-stale-act",
          status: "running",
        });

        store.createActivity({
          activityId: "act-stale-blocked",
          appCid: "bafyapp1",
          lifecycle: "blocked_trust",
          processState: "running",
        });
        const staleBlockedRun = store.createRunIntent({
          runId: "run-stale-blocked",
          ownerKind: "activity",
          ownerId: "act-stale-blocked",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: ["--ipab-run-id=run-stale-blocked"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
          kernelBoot: "boot-1",
        });
        store.updateRun(staleBlockedRun.runId, {
          kernelBoot: "boot-1",
          sessionId: "sess-stale-blocked",
          status: "running",
        });

        const staleSummary = await reconcileSnapshot(store, boot2Client);
        expect(staleSummary.bootChanged).toBe(true);
        expect(store.getRun("run-stale-svc")?.status).toBe("lost");
        expect(store.getServiceRuntime("svc-stale")?.status).toBe("stopped");
        expect(store.getRun("run-stale-act")?.status).toBe("lost");
        expect(store.getActivity("act-stale")?.lifecycle).toBe("stopped");
        expect(store.getActivity("act-stale")?.processState).toBe("exited");
        expect(store.getRun("run-stale-blocked")?.status).toBe("lost");
        expect(store.getActivity("act-stale-blocked")?.lifecycle).toBe(
          "blocked_trust",
        );
      } finally {
        store.close();
      }
    });

    it("L1Reconciler streams SSE events and recovers from 409 events.invalidCursor", async () => {
      const store = new L1Store(":memory:");
      try {
        store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
        });
        const r1 = store.createRunIntent({
          runId: "run-1",
          ownerKind: "service",
          ownerId: "svc-1",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: ["--ipab-run-id=run-1"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        store.updateRun(r1.runId, {
          kernelBoot: "boot-1",
          sessionId: "sess-1",
          status: "running",
        });

        let inspectCalls = 0;
        let subCalls = 0;
        let recoveredResolve: (() => void) | null = null;
        const recovered = new Promise<void>((resolve) => {
          recoveredResolve = resolve;
        });

        const client = {
          kernel: {
            inspect: vi.fn(() => {
              inspectCalls += 1;
              return Promise.resolve({
                headCid: "bafyhead",
                cursor: `boot-1:${String(inspectCalls * 10)}`,
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              });
            }),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({
                cursor: `boot-1:${String(inspectCalls * 10)}`,
                processes: [
                  {
                    sessionId: "sess-1",
                    appCid: "bafyapp1",
                    argv: ["--ipab-run-id=run-1"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: { kind: "running" as const },
                  },
                ],
              }),
            ),
            kill: vi.fn(),
          },
          subscribeEvents: vi.fn(async function* (opts: {
            signal?: AbortSignal;
          }): AsyncIterable<KernelSseEvent> {
            subCalls += 1;
            if (subCalls === 1) {
              throw new KernelApiError({
                code: "events.invalidCursor",
                message: "cursor evicted",
                httpStatus: 409,
                detail: {
                  kind: "cursor",
                  earliest: "boot-1:15",
                  current: "boot-1:20",
                },
              });
            }
            yield {
              id: "boot-1:25",
              event: "session.stateChanged",
              data: {
                sessionId: "sess-1",
                appCid: "bafyapp1",
                argv: ["--ipab-run-id=run-1"],
                startedAt: "2026-12-20T00:00:00.000Z",
                state: {
                  kind: "exited",
                  endedAt: "2026-12-20T00:01:00.000Z",
                  exit: { kind: "code", code: 0 },
                },
              },
            };
            recoveredResolve?.();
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
          "kernel" | "session" | "subscribeEvents"
        >;

        const reconciler = new L1Reconciler({
          store,
          client,
          reconcileIntervalMs: 60_000,
          reconnectDelayMs: 5,
        });

        await reconciler.start();
        await recovered;
        await reconciler.stop();

        expect(subCalls).toBeGreaterThanOrEqual(2);
        expect(inspectCalls).toBeGreaterThanOrEqual(2);
        expect(store.getRun("run-1")?.status).toBe("exited");
        expect(store.getRun("run-1")?.exitCode).toBe(0);
        expect(store.getWorkspace()?.lastCursor).toBe("boot-1:25");
      } finally {
        store.close();
      }
    });

    it("handles boot mismatch retries, stopping/signal/killed/unknown exit kinds, and events.checkpoint", async () => {
      const store = new L1Store(":memory:");
      try {
        store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
        });

        const makeRun = (runId: string, sessionId: string) => {
          const r = store.createRunIntent({
            runId,
            ownerKind: "activity",
            ownerId: `act-${runId}`,
            runGeneration: 1,
            appCid: "bafyapp",
            argv: [`--ipab-run-id=${runId}`],
            approvedEpoch: "1",
            approvedBarrier: "b1",
            kernelBoot: "boot-x",
          });
          store.updateRun(r.runId, {
            kernelBoot: "boot-x",
            sessionId,
            status: "running",
          });
        };

        makeRun("r-stop", "s-stop");
        makeRun("r-sig", "s-sig");
        makeRun("r-kill", "s-kill");
        makeRun("r-unk", "s-unk");

        let call = 0;
        const client = {
          kernel: {
            inspect: vi.fn(() => {
              call += 1;
              // First attempt has mismatched boot -> forces retry
              const boot = call === 1 ? "boot-old" : "boot-x";
              return Promise.resolve({
                headCid: "bafyhead",
                cursor: `${boot}:50`,
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              });
            }),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({
                cursor: "boot-x:50",
                processes: [
                  {
                    sessionId: "s-stop",
                    appCid: "bafyapp",
                    argv: ["--ipab-run-id=r-stop"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: { kind: "stopping" as const },
                  },
                  {
                    sessionId: "s-sig",
                    appCid: "bafyapp",
                    argv: ["--ipab-run-id=r-sig"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: {
                      kind: "exited" as const,
                      endedAt: "2026-12-20T00:01:00.000Z",
                      exit: { kind: "signal" as const, signal: 15 },
                    },
                  },
                  {
                    sessionId: "s-kill",
                    appCid: "bafyapp",
                    argv: ["--ipab-run-id=r-kill"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: {
                      kind: "exited" as const,
                      endedAt: "2026-12-20T00:01:00.000Z",
                      exit: { kind: "killed" as const },
                    },
                  },
                  {
                    sessionId: "s-unk",
                    appCid: "bafyapp",
                    argv: ["--ipab-run-id=r-unk"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: {
                      kind: "exited" as const,
                      endedAt: "2026-12-20T00:01:00.000Z",
                      exit: { kind: "unknown" as const },
                    },
                  },
                ],
              }),
            ),
            kill: vi.fn(),
          },
          subscribeEvents: vi.fn(),
        } as unknown as Pick<
          KernelClient,
          "kernel" | "session" | "subscribeEvents"
        >;

        const summary = await reconcileSnapshot(store, client);
        expect(summary.boot).toBe("boot-x");
        expect(store.getRun("r-stop")?.status).toBe("stopping");
        expect(store.getRun("r-sig")?.exitSignal).toBe(15);
        expect(store.getRun("r-kill")?.exitKind).toBe("killed");
        expect(store.getRun("r-unk")?.exitKind).toBe("unknown");

        const reconciler = new L1Reconciler({ store, client });
        reconciler.applyEvent({
          id: "boot-x:55",
          event: "events.checkpoint",
          data: {},
        });
        expect(store.getWorkspace()?.lastCursor).toBe("boot-x:55");

        // Persistent boot mismatch exhausts retries
        const alwaysMismatchClient = {
          kernel: {
            inspect: vi.fn(() =>
              Promise.resolve({
                headCid: "bafyhead",
                cursor: "boot-a:1",
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              }),
            ),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({ cursor: "boot-b:1", processes: [] }),
            ),
            kill: vi.fn(),
          },
        } as unknown as Pick<KernelClient, "kernel" | "session">;
        await expect(
          reconcileSnapshot(store, alwaysMismatchClient, {
            maxSnapshotRetries: 2,
          }),
        ).rejects.toThrow(/consistent kernel snapshot/);

        // Invalid cursor sequence formats
        expect(() => parseCursor("boot:01")).toThrow(
          /Invalid kernel cursor sequence/,
        );
        expect(() => parseCursor("boot:abc")).toThrow(
          /Invalid kernel cursor sequence/,
        );

        // Reconciler start() twice throws, stop() when idle is no-op, periodic sweep runs
        let sweepCount = 0;
        let sweepResolve: (() => void) | null = null;
        const sweepDone = new Promise<void>((r) => {
          sweepResolve = r;
        });
        const sweepClient = {
          kernel: {
            inspect: vi.fn(() =>
              Promise.resolve({
                headCid: "bafyhead",
                cursor: "boot-x:60",
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              }),
            ),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({ cursor: "boot-x:60", processes: [] }),
            ),
            kill: vi.fn(),
          },
          subscribeEvents: vi.fn(async function* (opts: {
            signal?: AbortSignal;
          }): AsyncIterable<KernelSseEvent> {
            yield* [];
            // End stream immediately once to exercise reconnect path, then wait for abort
            if (sweepCount === 1) return;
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
          "kernel" | "session" | "subscribeEvents"
        >;

        const sweepReconciler = new L1Reconciler({
          store,
          client: sweepClient,
          reconcileIntervalMs: 15,
          reconnectDelayMs: 5,
          onReconciled: () => {
            sweepCount += 1;
            if (sweepCount >= 3) sweepResolve?.();
          },
        });
        await sweepReconciler.stop();
        await sweepReconciler.start();
        await expect(sweepReconciler.start()).rejects.toThrow(
          /already running/,
        );
        await sweepDone;
        await sweepReconciler.stop();
        expect(sweepCount).toBeGreaterThanOrEqual(3);

        // Additional edge cases: minCursor a<=b, invalid empty boot/seq, applyEvent matching by runId
        expect(minCursor("boot-a:5", "boot-a:10")).toBe("boot-a:5");
        expect(() => parseCursor(":1")).toThrow(/Invalid kernel cursor/);
        expect(() => parseCursor("boot:")).toThrow(/Invalid kernel cursor/);

        const pendingRun = store.createRunIntent({
          runId: "run-by-marker",
          ownerKind: "activity",
          ownerId: "act-m",
          runGeneration: 1,
          appCid: "bafym",
          argv: ["--ipab-run-id=run-by-marker", "--ipab-activity-id=act-m"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        sweepReconciler.applyEvent({
          id: "boot-x:70",
          event: "session.stateChanged",
          data: {
            sessionId: "sess-marker",
            appCid: "bafym",
            argv: ["--ipab-run-id=run-by-marker", "--ipab-activity-id=act-m"],
            startedAt: "2026-12-20T00:02:00.000Z",
            state: { kind: "running" },
          },
        });
        expect(store.getRun(pendingRun.runId)?.sessionId).toBe("sess-marker");
        expect(store.getRun(pendingRun.runId)?.status).toBe("running");

        // Defense-in-depth (#44): activity run in stopping(shutdown) must not revert to running
        store.updateRun(pendingRun.runId, {
          status: "stopping",
          stopIntent: "shutdown",
        });
        sweepReconciler.applyEvent({
          id: "boot-x:71",
          event: "session.stateChanged",
          data: {
            sessionId: "sess-marker",
            appCid: "bafym",
            argv: ["--ipab-run-id=run-by-marker", "--ipab-activity-id=act-m"],
            startedAt: "2026-12-20T00:02:00.000Z",
            state: { kind: "running" },
          },
        });
        expect(store.getRun(pendingRun.runId)?.status).toBe("stopping");
        expect(store.getRun(pendingRun.runId)?.stopIntent).toBe("shutdown");

        // Tie-break equal runGeneration by startedAt and tolerate session.notFound on dedup kill
        const tie1 = store.createRunIntent({
          runId: "tie-1",
          ownerKind: "service",
          ownerId: "svc-tie",
          runGeneration: 1,
          appCid: "bafytie",
          argv: ["--ipab-run-id=tie-1"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        const tie2 = store.createRunIntent({
          runId: "tie-2",
          ownerKind: "service",
          ownerId: "svc-tie",
          runGeneration: 1,
          appCid: "bafytie",
          argv: ["--ipab-run-id=tie-2"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        const tieClient = {
          kernel: {
            inspect: vi.fn(() =>
              Promise.resolve({
                headCid: "bafyhead",
                cursor: "boot-x:80",
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              }),
            ),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({
                cursor: "boot-x:80",
                processes: [
                  {
                    sessionId: "s-tie-1",
                    appCid: "bafytie",
                    argv: ["--ipab-run-id=tie-1"],
                    startedAt: "2026-12-20T00:00:01.000Z",
                    state: { kind: "running" as const },
                  },
                  {
                    sessionId: "s-tie-2",
                    appCid: "bafytie",
                    argv: ["--ipab-run-id=tie-2"],
                    startedAt: "2026-12-20T00:00:09.000Z",
                    state: { kind: "running" as const },
                  },
                ],
              }),
            ),
            kill: vi.fn(() =>
              Promise.reject(
                new KernelApiError({
                  code: "session.notFound",
                  message: "already gone",
                  httpStatus: 404,
                  detail: null,
                }),
              ),
            ),
          },
        } as unknown as Pick<KernelClient, "kernel" | "session">;
        const tieSummary = await reconcileSnapshot(store, tieClient);
        expect(tieSummary.deduplicatedSessionIds).toEqual([]);
        expect(store.getRun(tie2.runId)?.status).toBe("running");
        expect(store.getRun(tie1.runId)?.status).toBe("stopping");

        // Launch with auto-generated runId, activityId, and AbortSignal
        const autoStart = vi.fn(() =>
          Promise.resolve({
            cursor: "boot-x:85",
            process: {
              sessionId: "s-auto",
              appCid: "bafyauto",
              argv: [],
              startedAt: "2026-12-20T00:00:00.000Z",
              state: { kind: "running" as const },
            },
          }),
        );
        const autoRes = await launchWithIntent(
          store,
          { session: { start: autoStart } } as unknown as Pick<
            KernelClient,
            "session"
          >,
          {
            ownerKind: "activity",
            ownerId: "act-auto",
            runGeneration: 1,
            appCid: "bafyauto",
            baseArgv: ["--ui"],
            activityId: "act-auto",
            approvedEpoch: "1",
            approvedBarrier: "b1",
          },
          { signal: new AbortController().signal },
        );
        expect(autoRes.run.runId.length).toBeGreaterThan(0);

        // Reconcile preserves blocked_trust and isolates argv-mismatched processes
        const blockedRun = store.createRunIntent({
          runId: "r-blocked",
          ownerKind: "service",
          ownerId: "svc-blk",
          runGeneration: 1,
          appCid: "bafyblk",
          argv: ["--ok", "--ipab-run-id=r-blocked"],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        store.updateRun(blockedRun.runId, {
          kernelBoot: "boot-x",
          sessionId: "s-blk",
          status: "blocked_trust",
        });
        const mismatchClient = {
          kernel: {
            inspect: vi.fn(() =>
              Promise.resolve({
                headCid: "bafyhead",
                cursor: "boot-x:90",
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              }),
            ),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({
                cursor: "boot-x:90",
                processes: [
                  {
                    sessionId: "s-blk",
                    appCid: "bafyblk",
                    argv: ["--ok", "--ipab-run-id=r-blocked"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: { kind: "running" as const },
                  },
                  {
                    sessionId: "s-bad-len",
                    appCid: "bafyblk",
                    argv: ["--ipab-run-id=r-blocked"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: { kind: "running" as const },
                  },
                  {
                    sessionId: "s-bad-arg",
                    appCid: "bafyblk",
                    argv: ["--tampered", "--ipab-run-id=r-blocked"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: { kind: "running" as const },
                  },
                ],
              }),
            ),
            kill: vi.fn(),
          },
        } as unknown as Pick<KernelClient, "kernel" | "session">;
        const blkSummary = await reconcileSnapshot(store, mismatchClient);
        expect(store.getRun("r-blocked")?.status).toBe("blocked_trust");
        expect(
          blkSummary.unmanagedProcesses.map((p) => p.sessionId).sort(),
        ).toEqual(["s-bad-arg", "s-bad-len"]);

        // Reconcile preserves blocked_trust on stopping process & applyEvent ignores unmanaged process
        const stoppingBlockedClient = {
          kernel: {
            inspect: vi.fn(() =>
              Promise.resolve({
                headCid: "bafyhead",
                cursor: "boot-x:91",
                abiVersion: "1.0.0",
                implementation: { name: "ipab-kernel", version: "0.1.0" },
                deviceId: "dev-1",
              }),
            ),
          },
          session: {
            list: vi.fn(() =>
              Promise.resolve({
                cursor: "boot-x:91",
                processes: [
                  {
                    sessionId: "s-blk",
                    appCid: "bafyblk",
                    argv: ["--ok", "--ipab-run-id=r-blocked"],
                    startedAt: "2026-12-20T00:00:00.000Z",
                    state: { kind: "stopping" as const },
                  },
                ],
              }),
            ),
            kill: vi.fn(),
          },
          subscribeEvents: vi.fn(),
        } as unknown as Pick<
          KernelClient,
          "kernel" | "session" | "subscribeEvents"
        >;
        const rec2 = new L1Reconciler({ store, client: stoppingBlockedClient });
        await rec2.reconcileOnce(new AbortController().signal);
        expect(store.getRun("r-blocked")?.status).toBe("blocked_trust");
        rec2.applyEvent({
          id: "boot-x:92",
          event: "session.stateChanged",
          data: {
            sessionId: "s-unmanaged",
            appCid: "bafyother",
            argv: ["--other"],
            startedAt: "2026-12-20T00:00:00.000Z",
            state: { kind: "running" },
          },
        });
        expect(store.getWorkspace()?.lastCursor).toBe("boot-x:92");
      } finally {
        store.close();
      }
    });
  },
);
