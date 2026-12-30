import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HostError } from "@ipab/host-client";
import {
  computeSidHash,
  computeStateHash,
  type KernelClient,
  type KernelInfo,
  type KernelSseEvent,
  type Process,
} from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  diagnoseGatewayConfig,
  GatewayLifecycle,
} from "../src/gateway-controller.js";
import { formatKernelPidFilename } from "../src/kernel-host.js";
import { L1ActivityManager } from "../src/l1-activity-manager.js";
import {
  ensureSecureDirectory,
  type DeriveL1EndpointDeps,
} from "../src/l1-endpoint.js";
import { L1Host } from "../src/l1-host.js";
import { L1IpcClient, L1IpcServer } from "../src/l1-ipc.js";
import { L1ServiceManager } from "../src/l1-service-manager.js";
import { L1Store } from "../src/l1-store.js";
import { validateTrustRootFile } from "../src/trust-root.js";

const SAMPLE_APP_CID =
  "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";

const FAST_WIN_ENDPOINT_DEPS: DeriveL1EndpointDeps | undefined =
  process.platform === "win32"
    ? {
        deriveKernelEndpointFn: (dir) =>
          `\\\\.\\pipe\\ipab-${computeSidHash("test-sid")}-${computeStateHash(dir)}`,
        canonicalize: (dir) => dir,
      }
    : undefined;

function createFakeChildProcess(): ChildProcess {
  const ee = new EventEmitter();
  return Object.assign(ee, {
    pid: 42424,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill: () => true,
  }) as unknown as ChildProcess;
}

class AsyncEventQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: ((res: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as T, done: true });
    }
  }

  async *stream(signal?: AbortSignal): AsyncGenerator<T> {
    const onAbort = () => {
      this.close();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (!this.closed && !signal?.aborted) {
        if (this.items.length > 0) {
          yield this.items.shift()!;
          continue;
        }
        const next = await new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
        if (next.done) break;
        yield next.value;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

class EventBroadcaster<T> {
  private readonly queues = new Set<AsyncEventQueue<T>>();

  push(item: T): void {
    for (const q of this.queues) {
      q.push(item);
    }
  }

  close(): void {
    for (const q of this.queues) {
      q.close();
    }
    this.queues.clear();
  }

  subscribe(signal?: AbortSignal): AsyncGenerator<T> {
    const q = new AsyncEventQueue<T>();
    this.queues.add(q);
    signal?.addEventListener(
      "abort",
      () => {
        q.close();
        this.queues.delete(q);
      },
      { once: true },
    );
    return q.stream(signal);
  }
}

async function waitForCondition(
  predicate: () => boolean,
  describeState?: () => string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(
    `Timed out waiting for condition.${describeState ? ` State: ${describeState()}` : ""}`,
  );
}

describe(
  "L1Host lifecycle scheduling closure (reconciler exit routing + maintenance timer)",
  { tags: ["mock"] },
  () => {
    it("routes reconciler run exits to ServiceManager & ActivityManager and schedules tick() + evictBackgroundLru() cleanly", async () => {
      const stateDir = await mkdtemp(
        path.join(tmpdir(), "ipab-l1-host-lifecycle-"),
      );
      const boot = "boot-lifecycle-1";
      let seq = 1;
      let sessionSeq = 0;
      const activeProcesses = new Map<string, Process>();
      const sseQueue = new EventBroadcaster<KernelSseEvent>();

      const kernelInfo: KernelInfo = {
        abiVersion: "2.0.0",
        implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
        deviceId: "dev-lifecycle",
        cursor: `${boot}:1`,
      };

      const sessionStart = vi.fn(
        (input: { appCid: string; argv?: readonly string[] }) => {
          sessionSeq += 1;
          seq += 1;
          const sessionId = `sess-${String(sessionSeq)}`;
          const proc: Process = {
            sessionId,
            appCid: input.appCid,
            argv: [...(input.argv ?? [])],
            startedAt: new Date().toISOString(),
            state: { kind: "running" },
          };
          activeProcesses.set(sessionId, proc);
          return Promise.resolve({
            cursor: `${boot}:${String(seq)}`,
            process: proc,
          });
        },
      );

      const sessionStop = vi.fn(
        (input: { sessionId: string }, options?: { signal: AbortSignal }) => {
          options?.signal.throwIfAborted();
          seq += 1;
          const existing = activeProcesses.get(input.sessionId);
          const proc: Process = {
            sessionId: input.sessionId,
            appCid: existing?.appCid ?? SAMPLE_APP_CID,
            argv: existing?.argv ?? [],
            startedAt: existing?.startedAt ?? new Date().toISOString(),
            state: {
              kind: "exited",
              endedAt: new Date().toISOString(),
              exit: { kind: "code", code: 0 },
            },
          };
          activeProcesses.set(input.sessionId, proc);
          return Promise.resolve({
            cursor: `${boot}:${String(seq)}`,
            process: proc,
          });
        },
      );

      const sessionKill = vi.fn((input: { sessionId: string }) =>
        sessionStop(input),
      );

      const mockKernelClient = {
        endpoint: "mock://kernel",
        root: {
          inspect: vi.fn(() =>
            Promise.resolve({
              rootId: "main",
              expiresAt: null,
              headCid: "bafyhead",
              cursor: `${boot}:${String(seq)}`,
            }),
          ),
        },
        kernel: {
          ping: vi.fn(() => Promise.resolve({ ok: true })),
          inspect: vi.fn(() =>
            Promise.resolve({
              ...kernelInfo,
              cursor: `${boot}:${String(seq)}`,
            }),
          ),
        },
        session: {
          list: vi.fn(() =>
            Promise.resolve({
              cursor: `${boot}:${String(seq)}`,
              processes: [...activeProcesses.values()],
            }),
          ),
          start: sessionStart,
          stop: sessionStop,
          kill: sessionKill,
        },
        trust: {
          evaluate: vi.fn(() =>
            Promise.resolve({
              trusted: true,
              epoch: "1",
              barrier: "bar-1",
            }),
          ),
          inspect: vi.fn(() =>
            Promise.resolve({
              root: "root-1",
              generation: "1",
              epoch: "1",
              roster: null,
            }),
          ),
        },
        subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
          sseQueue.subscribe(opts?.signal),
        ),
      } as unknown as KernelClient;

      const endpointDeps: DeriveL1EndpointDeps | undefined =
        process.platform === "win32"
          ? {
              deriveKernelEndpointFn: (dir) =>
                `\\\\.\\pipe\\ipab-${computeSidHash("test-sid")}-${computeStateHash(dir)}`,
              canonicalize: (dir) => dir,
            }
          : undefined;

      const host = new L1Host({
        stateDir,
        verifyDirectory: false,
        maintenanceIntervalMs: 30,
        ...(endpointDeps ? { endpointDeps } : {}),
        watchdogOptions: {
          probeIntervalMs: 60_000,
          deps: {
            resolveBinary: () => "mock-ipab-kernel",
            deriveEndpoint: () => "mock://kernel",
            spawnProcess: () => createFakeChildProcess(),
            createClient: () => mockKernelClient,
            stopProcess: () => Promise.resolve(),
          },
        },
      });

      try {
        await host.start();
        const store = host.getStore();
        const client = new L1IpcClient({ endpoint: host.getEndpoint() });

        // 1. Register + authorize + start a service with restartPolicy='always'
        await client.serviceRegister({
          serviceId: "svc-auto",
          appCid: SAMPLE_APP_CID,
          restartPolicy: "always",
        });
        await client.serviceAuthorize("svc-auto");
        const startedSvc = await client.serviceStart("svc-auto");
        expect(startedSvc.runtime.status).toBe("running");
        const svcRun = startedSvc.activeRun!;
        const svcProc = activeProcesses.get(svcRun.sessionId!)!;

        // 2. Open two interactive activities (native dual-gate grant issuance, no monkey-patch):
        //    - actCrash: will exit via reconciler SSE event
        //    - actIdle: will have expired lease + old lastInteractionAt -> evicted by maintenance timer
        const openedCrash = await client.activityOpen({
          appCid: SAMPLE_APP_CID,
          targetId: "/crash",
          canonicalTargetIdentity: "/crash",
          participantId: "p-crash",
        });
        const crashProc = activeProcesses.get(openedCrash.sessionId!)!;

        const openedIdle = await client.activityOpen({
          appCid: SAMPLE_APP_CID,
          targetId: "/idle",
          canonicalTargetIdentity: "/idle",
          participantId: "p-idle",
          leaseTtlMs: 1,
        });
        // Age detachedSince past the idle threshold so maintenance timer evicts it.
        store.updateActivity(openedIdle.activityId, {
          detachedSince: "2020-01-01T00:00:00.000Z",
          lastInteractionAt: "2020-01-01T00:00:00.000Z",
        });

        // 3. Emit SSE exit events for both the service run and the crashing activity run
        seq += 1;
        const exitedSvcProc: Process = {
          ...svcProc,
          state: {
            kind: "exited",
            endedAt: new Date().toISOString(),
            exit: { kind: "code", code: 1 },
          },
        };
        activeProcesses.set(svcProc.sessionId, exitedSvcProc);
        sseQueue.push({
          id: `${boot}:${String(seq)}`,
          event: "session.stateChanged",
          data: exitedSvcProc,
        });

        seq += 1;
        const exitedCrashProc: Process = {
          ...crashProc,
          state: {
            kind: "exited",
            endedAt: new Date().toISOString(),
            exit: { kind: "code", code: 2 },
          },
        };
        activeProcesses.set(crashProc.sessionId, exitedCrashProc);
        sseQueue.push({
          id: `${boot}:${String(seq)}`,
          event: "session.stateChanged",
          data: exitedCrashProc,
        });

        // Wait for reconciler exit routing to settle both managers
        await waitForCondition(
          () => {
            const rt = store.getServiceRuntime("svc-auto");
            const act = store.getActivity(openedCrash.activityId);
            return (
              rt?.status === "retrying" &&
              act?.lifecycle === "stopped" &&
              act.processState === "exited"
            );
          },
          () =>
            JSON.stringify({
              rt: store.getServiceRuntime("svc-auto"),
              act: store.getActivity(openedCrash.activityId),
              svcRun: store.getRun(svcRun.runId),
              crashRuns: store.listRunsByOwner(
                "activity",
                openedCrash.activityId,
              ),
            }),
        );

        // Push nextRetryAt into the past so the next periodic maintenance tick retries svc-auto immediately
        store.updateServiceRuntime("svc-auto", {
          nextRetryAt: "2020-01-01T00:00:00.000Z",
        });

        // Wait for the periodic maintenance timer to execute BOTH:
        // - serviceManager.tick() -> restarts svc-auto (status returns to 'running')
        // - activityManager.evictBackgroundLru() -> evicts idle detached activity via session.stop
        await waitForCondition(
          () => {
            const rt = store.getServiceRuntime("svc-auto");
            const idleAct = store.getActivity(openedIdle.activityId);
            return (
              rt?.status === "running" &&
              idleAct?.lifecycle === "stopped" &&
              idleAct.processState === "exited"
            );
          },
          () =>
            JSON.stringify({
              rt: store.getServiceRuntime("svc-auto"),
              idleAct: store.getActivity(openedIdle.activityId),
            }),
        );

        const [stoppedSession, stopOptions] = sessionStop.mock.calls[0] ?? [];
        expect(stoppedSession).toEqual({ sessionId: openedIdle.sessionId });
        expect(stopOptions?.signal).toBeInstanceOf(AbortSignal);

        // Concurrent runMaintenanceTick calls coalesce cleanly
        await Promise.all([
          host.runMaintenanceTick(),
          host.runMaintenanceTick(),
        ]);

        // Setting shutdownFence blocks runMaintenanceTick and reconciled exit routing
        const gen2SvcRun = store
          .listRunsByOwner("service", "svc-auto")
          .find((r) => r.status === "running")!;
        const gen2SvcProc = activeProcesses.get(gen2SvcRun.sessionId!)!;
        store.updateWorkspaceState({ shutdownFence: true });
        await host.runMaintenanceTick();
        sseQueue.push({
          id: `${boot}:${String(seq + 10)}`,
          event: "session.stateChanged",
          data: {
            ...gen2SvcProc,
            state: {
              kind: "exited",
              endedAt: new Date().toISOString(),
              exit: { kind: "code", code: 1 },
            },
          },
        });
        await waitForCondition(
          () => store.getRun(gen2SvcRun.runId)?.status === "exited",
        );
        // ServiceManager was NOT invoked for self-healing because shutdownFence is active
        expect(store.getServiceRuntime("svc-auto")?.status).toBe("running");

        // Shutdown fence stops periodic maintenance and prevents further ticks
        const callsBeforeStop = sessionStart.mock.calls.length;
        await host.stop();
        // Calling runMaintenanceTick after stop is a clean no-op
        await host.runMaintenanceTick();
        await new Promise((r) => setTimeout(r, 80));
        expect(sessionStart.mock.calls.length).toBe(callsBeforeStop);

        // Starting with maintenanceIntervalMs: 0 disables the automatic timer
        const hostNoTimer = new L1Host({
          stateDir,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
          ...(endpointDeps ? { endpointDeps } : {}),
          watchdogOptions: {
            probeIntervalMs: 60_000,
            deps: {
              resolveBinary: () => "mock-ipab-kernel",
              deriveEndpoint: () => "mock://kernel",
              spawnProcess: () => createFakeChildProcess(),
              createClient: () => mockKernelClient,
              stopProcess: () => Promise.resolve(),
            },
          },
        });
        await hostNoTimer.start();
        await hostNoTimer.stop();
      } finally {
        sseQueue.close();
        await host.stop().catch(() => {});
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("covers L1ActivityManager.handleRunExited edge cases (non-activity, missing activity, stale generation, blocked_trust)", () => {
      const store = new L1Store(":memory:");
      try {
        const mockClient = {
          session: {},
          trust: {},
        } as unknown as Pick<KernelClient, "session" | "trust">;
        const mgr = new L1ActivityManager({
          store,
          client: mockClient,
          workspaceHash: "ws-1",
          deviceId: "dev-1",
        });

        // Unknown runId -> null
        expect(mgr.handleRunExited("run-missing")).toBeNull();

        // Service-owned run -> null
        store.upsertService({
          serviceId: "svc-1",
          appCid: SAMPLE_APP_CID,
          argvTemplate: [],
          restartPolicy: "on-failure",
          enabled: false,
          desired: "stopped",
        });
        const svcRun = store.createRunIntent({
          ownerKind: "service",
          ownerId: "svc-1",
          runGeneration: 1,
          appCid: SAMPLE_APP_CID,
          argv: [],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        expect(mgr.handleRunExited(svcRun.runId)).toBeNull();

        // Activity run referencing missing activity -> null
        const orphanRun = store.createRunIntent({
          ownerKind: "activity",
          ownerId: "act-gone",
          runGeneration: 1,
          appCid: SAMPLE_APP_CID,
          argv: [],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        expect(mgr.handleRunExited(orphanRun.runId)).toBeNull();

        // Stale generation exit is ignored
        store.createActivity({
          activityId: "act-gen",
          appCid: SAMPLE_APP_CID,
          lifecycle: "active",
          processState: "running",
        });
        const gen1 = store.createRunIntent({
          ownerKind: "activity",
          ownerId: "act-gen",
          runGeneration: 1,
          appCid: SAMPLE_APP_CID,
          argv: [],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        const gen2 = store.createRunIntent({
          ownerKind: "activity",
          ownerId: "act-gen",
          runGeneration: 2,
          appCid: SAMPLE_APP_CID,
          argv: [],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        const afterStale = mgr.handleRunExited(gen1.runId)!;
        expect(afterStale.activity.lifecycle).toBe("active");
        expect(afterStale.activity.processState).toBe("running");

        // Trust revocation exit preserves blocked_trust
        store.updateRun(gen2.runId, {
          stopIntent: "trust_revoke",
          status: "exited",
        });
        const afterRevoke = mgr.handleRunExited(gen2.runId)!;
        expect(afterRevoke.activity.lifecycle).toBe("blocked_trust");
        expect(afterRevoke.activity.processState).toBe("exited");
      } finally {
        store.close();
      }
    });

    it("does not revive manually stopped enabled services on same-boot recovery and handles watchdog onHealthy recovery", async () => {
      const stateDir = await mkdtemp(
        path.join(tmpdir(), "ipab-l1-host-recovery-"),
      );
      let boot = "boot-recovery-1";
      let seq = 1;
      let sessionSeq = 0;
      const activeProcesses = new Map<string, Process>();
      const sseQueue = new EventBroadcaster<KernelSseEvent>();
      let fakeChild = createFakeChildProcess();
      let pingHealthy = true;

      const mockKernelClient = {
        endpoint: "mock://kernel-rec",
        root: {
          inspect: vi.fn(() =>
            Promise.resolve({
              rootId: "main",
              expiresAt: null,
              headCid: "bafyhead",
              cursor: `${boot}:${String(seq)}`,
            }),
          ),
        },
        kernel: {
          ping: vi.fn(() => {
            if (!pingHealthy) {
              return Promise.reject(new Error("kernel crashed"));
            }
            return Promise.resolve({ ok: true });
          }),
          inspect: vi.fn(() =>
            Promise.resolve({
              abiVersion: "2.0.0",
              implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
              deviceId: "dev-rec",
              cursor: `${boot}:${String(seq)}`,
            }),
          ),
        },
        session: {
          list: vi.fn(() =>
            Promise.resolve({
              cursor: `${boot}:${String(seq)}`,
              processes: [...activeProcesses.values()],
            }),
          ),
          start: vi.fn(
            (input: { appCid: string; argv?: readonly string[] }) => {
              sessionSeq += 1;
              seq += 1;
              const sessionId = `rec-sess-${String(sessionSeq)}`;
              const proc: Process = {
                sessionId,
                appCid: input.appCid,
                argv: [...(input.argv ?? [])],
                startedAt: new Date().toISOString(),
                state: { kind: "running" },
              };
              activeProcesses.set(sessionId, proc);
              return Promise.resolve({
                cursor: `${boot}:${String(seq)}`,
                process: proc,
              });
            },
          ),
          stop: vi.fn((input: { sessionId: string }) => {
            seq += 1;
            const existing = activeProcesses.get(input.sessionId);
            const proc: Process = {
              sessionId: input.sessionId,
              appCid: existing?.appCid ?? SAMPLE_APP_CID,
              argv: existing?.argv ?? [],
              startedAt: existing?.startedAt ?? new Date().toISOString(),
              state: {
                kind: "exited",
                endedAt: new Date().toISOString(),
                exit: { kind: "code", code: 0 },
              },
            };
            activeProcesses.set(input.sessionId, proc);
            return Promise.resolve({
              cursor: `${boot}:${String(seq)}`,
              process: proc,
            });
          }),
          kill: vi.fn((input: { sessionId: string }) =>
            Promise.resolve({
              cursor: `${boot}:${String(++seq)}`,
              process: {
                sessionId: input.sessionId,
                appCid: SAMPLE_APP_CID,
                argv: [],
                startedAt: new Date().toISOString(),
                state: {
                  kind: "exited",
                  endedAt: new Date().toISOString(),
                  exit: { kind: "killed" },
                },
              },
            }),
          ),
        },
        trust: {
          evaluate: vi.fn(() =>
            Promise.resolve({
              trusted: true,
              epoch: "1",
              barrier: "bar-1",
            }),
          ),
          inspect: vi.fn(() =>
            Promise.resolve({
              root: "root-1",
              generation: "1",
              epoch: "1",
              roster: null,
            }),
          ),
        },
        subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
          sseQueue.subscribe(opts?.signal),
        ),
      } as unknown as KernelClient;

      const makeHost = () =>
        new L1Host({
          stateDir,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
          ...(FAST_WIN_ENDPOINT_DEPS
            ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
            : {}),
          watchdogOptions: {
            probeIntervalMs: 20,
            initialBackoffMs: 10,
            maxBackoffMs: 20,
            disconnectThreshold: 1,
            deps: {
              resolveBinary: () => "mock-ipab-kernel",
              deriveEndpoint: () => "mock://kernel-rec",
              spawnProcess: () => {
                fakeChild = createFakeChildProcess();
                return fakeChild;
              },
              createClient: () => mockKernelClient,
              stopProcess: () => Promise.resolve(),
            },
          },
        });

      const host1 = makeHost();
      let host2: L1Host | null = null;
      try {
        const previousHostStatus = await host1.start();
        const client1 = new L1IpcClient({ endpoint: host1.getEndpoint() });

        // Register + enable two services:
        // - svc-stopped: user manually stops it (desired=stopped)
        // - svc-running: stays running (desired=running)
        await client1.serviceRegister({
          serviceId: "svc-stopped",
          appCid: SAMPLE_APP_CID,
          restartPolicy: "always",
        });
        await client1.serviceAuthorize("svc-stopped");
        await client1.serviceEnable("svc-stopped");
        await client1.serviceStart("svc-stopped");
        await client1.serviceStop("svc-stopped");

        await client1.serviceRegister({
          serviceId: "svc-running",
          appCid: SAMPLE_APP_CID,
          restartPolicy: "always",
        });
        await client1.serviceAuthorize("svc-running");
        await client1.serviceEnable("svc-running");
        await client1.serviceStart("svc-running");

        // Simulate abrupt L1 crash without orderly shutdownFence (reset shutdownFence=0 after stop)
        await host1.stop();
        const directStore = new L1Store(path.join(stateDir, "l1-host.sqlite"));
        directStore.updateWorkspaceState({ shutdownFence: false });
        directStore.close();

        // Restart L1Host reconnecting to the SAME L0 kernelBoot -> must run in "recovery" mode
        host2 = makeHost();
        await host2.start();
        const client2 = new L1IpcClient({ endpoint: host2.getEndpoint() });

        const stoppedView = await client2.serviceInspect("svc-stopped");
        expect(stoppedView.service.enabled).toBe(true);
        expect(stoppedView.service.desired).toBe("stopped");
        expect(stoppedView.runtime.status).toBe("stopped");
        expect(stoppedView.activeRun).toBeNull();

        // Now simulate L0 kernel crash & restart under Watchdog (new boot, old processes wiped)
        const genBeforeBoot2 = (await client2.serviceInspect("svc-running"))
          .runtime.runGeneration;
        boot = "boot-recovery-2";
        seq = 1;
        activeProcesses.clear();
        pingHealthy = false;
        (fakeChild as unknown as { exitCode: number | null }).exitCode = 1;
        // Allow watchdog to detect exit and respawn with new boot
        await new Promise((r) => setTimeout(r, 40));
        pingHealthy = true;

        // Wait for Watchdog onHealthy -> handleKernelRecovered to recover ONLY svc-running
        await waitForCondition(() => {
          const store = host2!.getStore();
          const rtRun = store.getServiceRuntime("svc-running");
          const runRecord = store
            .listRunsByOwner("service", "svc-running")
            .find((r) => r.status === "running");
          return rtRun?.status === "running" && runRecord?.kernelBoot === boot;
        });

        // ISS-019: Strictly 1 new run on boot-recovery-2, generation = prev + 1, 0 duplicate runs / reconcile_dedup
        const boot2Runs = host2
          .getStore()
          .listRunsByOwner("service", "svc-running")
          .filter((r) => r.kernelBoot === boot);
        expect(boot2Runs).toHaveLength(1);
        expect(boot2Runs[0]?.runGeneration).toBe(genBeforeBoot2 + 1);
        expect(
          host2
            .getStore()
            .listRunsByOwner("service", "svc-running")
            .some((r) => r.stopIntent === "reconcile_dedup"),
        ).toBe(false);
        expect(activeProcesses.size).toBe(1);

        // svc-stopped must STILL not be revived!
        const stillStopped = await client2.serviceInspect("svc-stopped");
        expect(stillStopped.runtime.status).toBe("stopped");
        expect(stillStopped.activeRun).toBeNull();

        // ISS-011 + ISS-015: Simulate abrupt L1 crash where L0 ALSO changes boot before L1 restarts.
        // Shutdown fence is false -> MUST enter recovery mode (never revive svc-stopped),
        // AND MUST settle svc-running's old-boot run to lost and relaunch svc-running on the new boot!
        const beforeCrashRun = (await client2.serviceInspect("svc-running"))
          .activeRun!;
        const beforeCrashGen = (await client2.serviceInspect("svc-running"))
          .runtime.runGeneration;
        await host2.stop();
        host2 = null;

        const crashStore = new L1Store(path.join(stateDir, "l1-host.sqlite"));
        crashStore.updateWorkspaceState({ shutdownFence: false });
        // Re-inject an old-boot running run for svc-running as if L1 crashed mid-flight
        const staleRun = crashStore.createRunIntent({
          ownerKind: "service",
          ownerId: "svc-running",
          runGeneration: beforeCrashGen,
          appCid: SAMPLE_APP_CID,
          argv: ["--ipab-run-id=stale-boot-run"],
          approvedEpoch: "1",
          approvedBarrier: "bar-1",
          kernelBoot: boot,
        });
        crashStore.updateRun(staleRun.runId, {
          kernelBoot: boot,
          sessionId: "stale-old-boot-session",
          status: "running",
        });
        crashStore.updateServiceRuntime("svc-running", {
          status: "running",
        });
        crashStore.close();

        // Switch to a brand-new L0 kernel boot with empty process table
        boot = "boot-recovery-3";
        seq = 1;
        activeProcesses.clear();

        host2 = makeHost();
        await host2.start();
        const client3 = new L1IpcClient({ endpoint: host2.getEndpoint() });

        // svc-stopped (enabled=true, desired=stopped) MUST NOT be revived despite boot change
        const stoppedAfterBootChange =
          await client3.serviceInspect("svc-stopped");
        expect(stoppedAfterBootChange.service.enabled).toBe(true);
        expect(stoppedAfterBootChange.service.desired).toBe("stopped");
        expect(stoppedAfterBootChange.runtime.status).toBe("stopped");
        expect(stoppedAfterBootChange.activeRun).toBeNull();

        // svc-running (desired=running) MUST have old-boot run settled to lost and new-boot run launched
        const runningAfterBootChange =
          await client3.serviceInspect("svc-running");
        expect(runningAfterBootChange.runtime.status).toBe("running");
        expect(runningAfterBootChange.runtime.runGeneration).toBe(
          beforeCrashGen + 1,
        );
        expect(runningAfterBootChange.activeRun?.kernelBoot).toBe(
          "boot-recovery-3",
        );
        expect(runningAfterBootChange.activeRun?.sessionId).not.toBe(
          "stale-old-boot-session",
        );
        expect(runningAfterBootChange.activeRun?.sessionId).not.toBe(
          beforeCrashRun.sessionId,
        );
        expect(host2.getStore().getRun(staleRun.runId)?.status).toBe("lost");
        expect(host2.getStore().getRun(staleRun.runId)?.exitAttribution).toBe(
          "kernel_boot_changed",
        );

        // ISS-012: host.waitForStop() resolves cleanly when IPC hostShutdown() is called
        const status = await client3.hostStatus();
        expect(status.capabilities?.shutdownExpectedWorkbenchRunId).toBe(true);
        await expect(
          client3.hostShutdown({
            expectedWorkbenchRunId: previousHostStatus.workbenchRunId,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });
        await expect(
          client3.hostShutdown({ expectedWorkbenchRunId: "" }),
        ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });
        await expect(client3.hostStatus()).resolves.toMatchObject({
          workbenchRunId: status.workbenchRunId,
          shutdownFence: false,
        });
        const stopWaiter = host2.waitForStop();
        const shutdownRes = await client3.hostShutdown({
          expectedWorkbenchRunId: status.workbenchRunId,
        });
        expect(shutdownRes).toEqual({ stopping: true });
        await stopWaiter;
        // Calling waitForStop() when already stopped resolves immediately
        await host2.waitForStop();
        host2 = null;
      } finally {
        sseQueue.close();
        await host2?.stop().catch(() => {});
        await host1.stop().catch(() => {});
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("fences an incompatible epoch and relaunches exactly once after new-boot reconciliation (ISS-019)", async () => {
      const stateDir = await mkdtemp(
        path.join(tmpdir(), "ipab-l1-host-boot-dedup-"),
      );
      let boot = "boot-dedup-1";
      let seq = 1;
      let sessionSeq = 0;
      let maxRunningSeen = 0;
      const activeProcesses = new Map<string, Process>();
      const sseQueue = new EventBroadcaster<KernelSseEvent>();
      let compatible = true;
      let listing = false;
      let completeReconciliation!: () => void;
      const reconciliation = new Promise<void>((resolve) => {
        completeReconciliation = resolve;
      });

      const mockKernelClient = {
        endpoint: "mock://kernel-dedup",
        root: {
          inspect: vi.fn(() =>
            Promise.resolve({
              rootId: "main",
              expiresAt: null,
              headCid: "bafyhead",
              cursor: `${boot}:${String(seq)}`,
            }),
          ),
        },
        kernel: {
          ping: vi.fn(() => Promise.resolve({ ok: true })),
          inspect: vi.fn(() =>
            Promise.resolve({
              abiVersion: "2.0.0",
              implementation: {
                name: "ipab-kernel",
                version: compatible ? "0.4.0-rc.1" : "0.3.0",
              },
              deviceId: "dev-dedup",
              cursor: `${boot}:${String(seq)}`,
            }),
          ),
        },
        session: {
          list: vi.fn(async () => {
            if (boot === "boot-dedup-2") {
              listing = true;
              await reconciliation;
            }
            return {
              cursor: `${boot}:${String(seq)}`,
              processes: [...activeProcesses.values()],
            };
          }),
          start: vi.fn(
            async (input: { appCid: string; argv?: readonly string[] }) => {
              // Deliberate async latency to expose any concurrent double-launch race
              await new Promise((r) => setTimeout(r, 35));
              sessionSeq += 1;
              seq += 1;
              const sessionId = `dedup-sess-${String(sessionSeq)}`;
              const proc: Process = {
                sessionId,
                appCid: input.appCid,
                argv: [...(input.argv ?? [])],
                startedAt: new Date().toISOString(),
                state: { kind: "running" },
              };
              activeProcesses.set(sessionId, proc);
              const runningCount = [...activeProcesses.values()].filter(
                (p) => p.state.kind === "running",
              ).length;
              if (runningCount > maxRunningSeen) {
                maxRunningSeen = runningCount;
              }
              return {
                cursor: `${boot}:${String(seq)}`,
                process: proc,
              };
            },
          ),
          stop: vi.fn((input: { sessionId: string }) => {
            seq += 1;
            const existing = activeProcesses.get(input.sessionId);
            const proc: Process = {
              sessionId: input.sessionId,
              appCid: existing?.appCid ?? SAMPLE_APP_CID,
              argv: existing?.argv ?? [],
              startedAt: existing?.startedAt ?? new Date().toISOString(),
              state: {
                kind: "exited",
                endedAt: new Date().toISOString(),
                exit: { kind: "code", code: 0 },
              },
            };
            activeProcesses.set(input.sessionId, proc);
            return Promise.resolve({
              cursor: `${boot}:${String(seq)}`,
              process: proc,
            });
          }),
          kill: vi.fn(),
        },
        trust: {
          evaluate: vi.fn(async () => {
            await new Promise((r) => setTimeout(r, 15));
            return { trusted: true, epoch: "1", barrier: "bar-1" };
          }),
          inspect: vi.fn(() =>
            Promise.resolve({
              root: "root-1",
              generation: "1",
              epoch: "1",
              roster: null,
            }),
          ),
        },
        subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
          sseQueue.subscribe(opts?.signal),
        ),
      } as unknown as KernelClient;

      const host = new L1Host({
        stateDir,
        verifyDirectory: false,
        maintenanceIntervalMs: 60_000,
        ...(FAST_WIN_ENDPOINT_DEPS
          ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
          : {}),
        watchdogOptions: {
          probeIntervalMs: 15,
          initialBackoffMs: 10,
          maxBackoffMs: 15,
          disconnectThreshold: 1,
          deps: {
            resolveBinary: () => "mock-ipab-kernel",
            deriveEndpoint: () => "mock://kernel-dedup",
            spawnProcess: () => createFakeChildProcess(),
            createClient: () => mockKernelClient,
            stopProcess: () => Promise.resolve(),
          },
        },
      });

      const maintenance = vi.spyOn(L1ServiceManager.prototype, "tick");
      try {
        await host.start(new AbortController().signal);
        const client = new L1IpcClient({ endpoint: host.getEndpoint() });
        await client.serviceRegister({
          serviceId: "svc-single",
          appCid: SAMPLE_APP_CID,
          restartPolicy: "on-failure",
        });
        await client.serviceAuthorize("svc-single");
        await client.serviceEnable("svc-single");
        await client.serviceStart("svc-single");

        expect(sessionSeq).toBe(1);

        compatible = false;
        await waitForCondition(() => host.getStatus().kernel === null);
        expect(host.getStatus().kernel).toBeNull();
        await expect(client.serviceStop("svc-single")).rejects.toMatchObject({
          code: "KERNEL_INCOMPATIBLE",
        });
        await host.runMaintenanceTick();
        expect.soft(maintenance).not.toHaveBeenCalled();
        expect.soft(mockKernelClient.session.stop).not.toHaveBeenCalled();

        boot = "boot-dedup-2";
        seq = 1;
        activeProcesses.clear();
        compatible = true;
        await waitForCondition(() => listing);
        await Promise.all([
          host.runMaintenanceTick(),
          host.runMaintenanceTick(),
        ]);
        expect(host.getStatus().kernel).toBeNull();
        await expect(client.serviceStop("svc-single")).rejects.toMatchObject({
          code: "KERNEL_UNAVAILABLE",
        });
        expect(mockKernelClient.session.stop).not.toHaveBeenCalled();
        expect.soft(maintenance).not.toHaveBeenCalled();
        expect(sessionSeq).toBe(1);
        completeReconciliation();

        await waitForCondition(() => {
          const runs = host
            .getStore()
            .listRunsByOwner("service", "svc-single")
            .filter((r) => r.kernelBoot === "boot-dedup-2");
          return runs.some((r) => r.status === "running");
        });
        await host.runMaintenanceTick();
        expect(host.getStatus().kernel).not.toBeNull();
        expect.soft(maintenance).toHaveBeenCalledTimes(1);

        const allRuns = host
          .getStore()
          .listRunsByOwner("service", "svc-single");
        const boot1Runs = allRuns.filter(
          (r) => r.kernelBoot === "boot-dedup-1",
        );
        const boot2Runs = allRuns.filter(
          (r) => r.kernelBoot === "boot-dedup-2",
        );

        expect(boot1Runs).toHaveLength(1);
        expect(boot1Runs[0]?.status).toBe("lost");
        expect(boot1Runs[0]?.exitAttribution).toBe("kernel_boot_changed");

        expect(boot2Runs).toHaveLength(1);
        expect(boot2Runs[0]?.runGeneration).toBe(2);
        expect(boot2Runs[0]?.status).toBe("running");
        expect(allRuns.some((r) => r.stopIntent === "reconcile_dedup")).toBe(
          false,
        );
        expect(maxRunningSeen).toBe(1);
        expect(sessionSeq).toBe(2);

        // Start a maintenance tick and stop while it is in-flight to cover teardown wait
        const inFlightTick = host.runMaintenanceTick();
        await host.stop();
        await inFlightTick;
      } finally {
        completeReconciliation();
        maintenance.mockRestore();
        sseQueue.close();
        await host.stop().catch(() => {});
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("isolates optional GatewayController lifecycle, config diagnostics, timeouts, late completions, and repeated stop (PC-11)", async () => {
      const stateDir = await mkdtemp(path.join(tmpdir(), "ipab-gw-iso-"));
      const cfgPath = path.join(stateDir, "config.json");
      try {
        // 1. Default absent config -> disabled
        expect((await diagnoseGatewayConfig(stateDir)).status).toEqual({
          enabled: false,
          state: "disabled",
          reason: null,
          listening: false,
        });

        // 2. Truncated JSON -> CONFIG_JSON_INVALID
        await writeFile(cfgPath, "{bad", "utf8");
        expect((await diagnoseGatewayConfig(stateDir)).status).toEqual({
          enabled: null,
          state: "unavailable",
          reason: "CONFIG_JSON_INVALID",
          listening: false,
        });

        // 3. Enabled without port -> PORT_REQUIRED
        await writeFile(
          cfgPath,
          JSON.stringify({ "gateway.enabled": true }),
          "utf8",
        );
        expect((await diagnoseGatewayConfig(stateDir)).status).toEqual({
          enabled: true,
          state: "unavailable",
          reason: "PORT_REQUIRED",
          listening: false,
        });

        // 4. Enabled with port, without identityRef -> IDENTITY_REQUIRED
        await writeFile(
          cfgPath,
          JSON.stringify({
            "gateway.enabled": true,
            "gateway.port": 43117,
          }),
          "utf8",
        );
        expect((await diagnoseGatewayConfig(stateDir)).status).toEqual({
          enabled: true,
          state: "unavailable",
          reason: "IDENTITY_REQUIRED",
          listening: false,
        });

        // 5. All valid without controller -> C5_NOT_IMPLEMENTED (zero network)
        await writeFile(
          cfgPath,
          JSON.stringify({
            "gateway.enabled": true,
            "gateway.host": "127.0.0.1",
            "gateway.port": 43117,
            "gateway.identityRef": "ref:qa",
          }),
          "utf8",
        );
        const noCtrl = new GatewayLifecycle();
        expect(noCtrl.getStatus().reason).toBe("INITIALIZING");
        await noCtrl.startAsync(stateDir);
        expect(noCtrl.getStatus()).toEqual({
          enabled: true,
          state: "unavailable",
          reason: "C5_NOT_IMPLEMENTED",
          listening: false,
        });
        expect(JSON.stringify(noCtrl.getStatus())).not.toContain("ref:qa");
        await noCtrl.stop();
        await noCtrl.stop(); // idempotent

        // 6. Injected controller: sync throw -> GATEWAY_FAILED
        const syncThrow = new GatewayLifecycle({
          controller: {
            start: () => {
              throw new Error("EADDRINUSE ref:qa");
            },
            stop: vi.fn(),
          },
        });
        await syncThrow.startAsync(stateDir);
        expect(syncThrow.getStatus()).toEqual({
          enabled: true,
          state: "unavailable",
          reason: "GATEWAY_FAILED",
          listening: false,
        });
        await syncThrow.stop();

        // 7. Injected controller: async reject -> GATEWAY_FAILED
        const asyncReject = new GatewayLifecycle({
          controller: {
            start: () => Promise.reject(new Error("EADDRINUSE")),
            stop: vi.fn(),
          },
        });
        await asyncReject.startAsync(stateDir);
        expect(asyncReject.getStatus()).toEqual({
          enabled: true,
          state: "unavailable",
          reason: "GATEWAY_FAILED",
          listening: false,
        });
        await asyncReject.stop();

        // 8. Injected controller: timeout -> GATEWAY_TIMEOUT, and late completion still stops late resource
        let resolveLate!: () => void;
        const lateStop = vi.fn();
        const timedOut = new GatewayLifecycle({
          initTimeoutMs: 40,
          stopTimeoutMs: 100,
          controller: {
            start: () =>
              new Promise<void>((resolve) => {
                resolveLate = resolve;
              }),
            stop: lateStop,
          },
        });
        await timedOut.startAsync(stateDir);
        expect(timedOut.getStatus()).toEqual({
          enabled: true,
          state: "unavailable",
          reason: "GATEWAY_TIMEOUT",
          listening: false,
        });
        // Late resolution after timeout + stop reclaims resource via stop()
        await timedOut.stop();
        resolveLate();
        await new Promise((r) => setTimeout(r, 40));
        expect(lateStop).toHaveBeenCalledTimes(1);

        // 9. Injected controller: custom status(), throwing status(), and stop() while active
        let throwStatus = false;
        const activeStop = vi.fn().mockResolvedValue(undefined);
        const activeCtrl = new GatewayLifecycle({
          controller: {
            start: () => Promise.resolve(),
            status: () => {
              if (throwStatus) throw new Error("status crash");
              return {
                enabled: true,
                state: "unavailable",
                reason: "CUSTOM_REASON",
                listening: false,
              };
            },
            stop: activeStop,
          },
        });
        await activeCtrl.startAsync(stateDir);
        expect(activeCtrl.getStatus()).toEqual({
          enabled: true,
          state: "unavailable",
          reason: "CUSTOM_REASON",
          listening: false,
        });
        throwStatus = true;
        expect(activeCtrl.getStatus()).toEqual({
          enabled: true,
          state: "unavailable",
          reason: "GATEWAY_FAILED",
          listening: false,
        });
        await activeCtrl.stop();
        expect(activeStop).toHaveBeenCalledTimes(1);

        // 10. L1Host starts cleanly even when injected controller fails, serving local IPC without restarting kernel
        const sseQueue = new EventBroadcaster<KernelSseEvent>();
        const mockKernelClient = {
          endpoint: "mock://kernel-gw",
          root: {
            inspect: vi.fn(() =>
              Promise.resolve({
                rootId: "main",
                expiresAt: null,
                headCid: "bafyhead",
                cursor: "boot-gw:1",
              }),
            ),
          },
          kernel: {
            ping: vi.fn().mockResolvedValue({}),
            inspect: vi.fn().mockResolvedValue({
              abiVersion: "2.0.0",
              implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
              deviceId: "dev-gw",
              cursor: "boot-gw:1",
            }),
          },
          session: {
            list: vi
              .fn()
              .mockResolvedValue({ cursor: "boot-gw:1", processes: [] }),
          },
          trust: {
            evaluate: vi
              .fn()
              .mockResolvedValue({ trusted: true, epoch: "1", barrier: "b1" }),
          },
          subscribeEvents: vi.fn((opts: { signal?: AbortSignal }) =>
            sseQueue.subscribe(opts.signal),
          ),
        } as unknown as KernelClient;

        const host = new L1Host({
          stateDir,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
          ...(FAST_WIN_ENDPOINT_DEPS
            ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
            : {}),
          gatewayOptions: {
            initTimeoutMs: 50,
            controller: {
              start: () => Promise.reject(new Error("EADDRINUSE")),
              stop: vi.fn(),
            },
          },
          watchdogOptions: {
            deps: {
              deriveEndpoint: () => "mock://kernel-gw",
              spawnProcess: () => createFakeChildProcess(),
              createClient: () => mockKernelClient,
              stopProcess: () => Promise.resolve(),
            },
          },
        });
        try {
          await host.start();
          await host.waitForGatewayInit();
          expect(host.getHostApi()).toBeDefined();
          const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
          const st = await ipc.hostStatus();
          expect(st.watchdog.state).toBe("healthy");
          expect(st.watchdog.restartCount).toBe(0);
          expect(st.gateway).toEqual({
            enabled: true,
            state: "unavailable",
            reason: "GATEWAY_FAILED",
            listening: false,
          });
        } finally {
          sseQueue.close();
          await host.stop();
        }
      } finally {
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("bounds initial trust.inspect() probe during host.start() so a hung trust RPC never blocks IPC startup", async () => {
      const stateDir = await mkdtemp(
        path.join(tmpdir(), "ipab-l1-host-trust-probe-timeout-"),
      );
      const sseQueue = new EventBroadcaster<KernelSseEvent>();
      let capturedSignal: AbortSignal | undefined;
      const neverResolvingInspect = vi.fn((opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return new Promise<never>(() => {
          // Deliberately never resolves or rejects even if signal aborts.
        });
      });

      const mockKernelClient = {
        endpoint: "mock://kernel-trust-hang",
        root: {
          inspect: vi.fn(() =>
            Promise.resolve({
              rootId: "main",
              expiresAt: null,
              headCid: "bafyhead",
              cursor: "boot-trust-hang:1",
            }),
          ),
        },
        kernel: {
          ping: vi.fn().mockResolvedValue({ ok: true }),
          inspect: vi.fn().mockResolvedValue({
            abiVersion: "2.0.0",
            implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
            deviceId: "dev-trust-hang",
            cursor: "boot-trust-hang:1",
          }),
        },
        session: {
          list: vi.fn().mockResolvedValue({
            cursor: "boot-trust-hang:1",
            processes: [],
          }),
        },
        trust: {
          inspect: neverResolvingInspect,
          evaluate: vi.fn().mockResolvedValue({
            trusted: true,
            epoch: "1",
            barrier: "b1",
          }),
        },
        subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
          sseQueue.subscribe(opts?.signal),
        ),
      } as unknown as KernelClient;

      const host = new L1Host({
        stateDir,
        verifyDirectory: false,
        maintenanceIntervalMs: 0,
        initialTrustProbeTimeoutMs: 80,
        ...(FAST_WIN_ENDPOINT_DEPS
          ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
          : {}),
        watchdogOptions: {
          deps: {
            deriveEndpoint: () => "mock://kernel-trust-hang",
            spawnProcess: () => createFakeChildProcess(),
            createClient: () => mockKernelClient,
            stopProcess: () => Promise.resolve(),
          },
        },
      });

      try {
        const startedAt = Date.now();
        const status = await host.start();
        const elapsedMs = Date.now() - startedAt;

        expect(neverResolvingInspect).toHaveBeenCalledTimes(1);
        expect(capturedSignal).toBeDefined();
        expect(capturedSignal?.aborted).toBe(true);
        expect(elapsedMs).toBeLessThan(1_500);
        expect(status.deviceId).toBe("dev-trust-hang");

        // IPC server must already be accepting requests immediately after start() returns.
        const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
        const ipcStatus = await ipc.hostStatus();
        expect(ipcStatus.deviceId).toBe("dev-trust-hang");
      } finally {
        sseQueue.close();
        await host.stop().catch(() => {});
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it(
      "pre-creates and hardens <stateDir>/runtime before spawning ipab-kernel when verifyDirectory is enabled",
      { timeout: process.platform === "win32" ? 120_000 : 30_000 },
      async () => {
        const parentDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-host-runtime-dir-"),
        );
        const stateDir = path.join(parentDir, "state");
        const runtimeDir = path.join(stateDir, "runtime");
        const sseQueue = new EventBroadcaster<KernelSseEvent>();
        let spawned = false;
        let runtimeExistsAtSpawn = false;

        const mockKernelClient = {
          endpoint: "mock://kernel-runtime-dir",
          root: {
            inspect: vi.fn(() =>
              Promise.resolve({
                rootId: "main",
                expiresAt: null,
                headCid: "bafyhead",
                cursor: "boot-runtime-dir:1",
              }),
            ),
          },
          kernel: {
            ping: vi.fn(() =>
              spawned
                ? Promise.resolve({ ok: true })
                : Promise.reject(
                    Object.assign(new Error("not started"), {
                      code: "ECONNREFUSED",
                    }),
                  ),
            ),
            inspect: vi.fn().mockResolvedValue({
              abiVersion: "2.0.0",
              implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
              deviceId: "dev-runtime-dir",
              cursor: "boot-runtime-dir:1",
            }),
          },
          session: {
            list: vi.fn().mockResolvedValue({
              cursor: "boot-runtime-dir:1",
              processes: [],
            }),
          },
          trust: {
            inspect: vi.fn().mockResolvedValue({
              root: "root-1",
              generation: "1",
              epoch: "1",
              roster: null,
            }),
            evaluate: vi.fn().mockResolvedValue({
              trusted: true,
              epoch: "1",
              barrier: "b1",
            }),
          },
          subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
            sseQueue.subscribe(opts?.signal),
          ),
        } as unknown as KernelClient;

        const host = new L1Host({
          stateDir,
          verifyDirectory: true,
          maintenanceIntervalMs: 0,
          ...(FAST_WIN_ENDPOINT_DEPS
            ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
            : {}),
          watchdogOptions: {
            deps: {
              resolveBinary: () => "mock-ipab-kernel",
              deriveEndpoint: () => "mock://kernel-runtime-dir",
              spawnProcess: () => {
                spawned = true;
                runtimeExistsAtSpawn = existsSync(runtimeDir);
                return createFakeChildProcess();
              },
              createClient: () => mockKernelClient,
              stopProcess: () => Promise.resolve(),
            },
          },
        });

        try {
          await host.start();
          expect(spawned).toBe(true);
          expect(runtimeExistsAtSpawn).toBe(true);
          // Re-validating with ensureSecureDirectory proves owner == current user SID
          // and private ACL/0700 permissions on both Windows and POSIX.
          await expect(ensureSecureDirectory(runtimeDir)).resolves.toBeTypeOf(
            "string",
          );
        } finally {
          sseQueue.close();
          await host.stop().catch(() => {});
          await rm(parentDir, { recursive: true, force: true });
        }
      },
    );

    it("retries transient session.stop failure during host.start() boot reconciliation, emits a single host_restarted terminal event, and leaves live services untouched", async () => {
      const stateDir = await mkdtemp(
        path.join(tmpdir(), "ipab-l1-host-boot-reconcile-transient-"),
      );
      const boot = "boot-same-transient";
      const actId = "act-orphan-transient";
      const actRunId = "run-act-transient";
      const actSessionId = "sess-act-transient";
      const actArgv = [
        "app",
        `--ipab-run-id=${actRunId}`,
        `--ipab-activity-id=${actId}`,
      ];
      const svcId = "svc-live-transient";
      const svcRunId = "run-svc-transient";
      const svcSessionId = "sess-svc-transient";
      const svcArgv = ["svc", `--ipab-run-id=${svcRunId}`];

      // Seed SQLite state simulating an abrupt previous Host crash under the SAME L0 boot.
      const seedStore = new L1Store(path.join(stateDir, "l1-host.sqlite"));
      seedStore.bindWorkspace({
        stateHash: computeStateHash(stateDir),
        deviceId: "dev-boot-transient",
        workbenchRunId: "wb-prev-1",
        kernelBoot: boot,
        kernelPid: 42424,
      });
      seedStore.updateWorkspaceState({ shutdownFence: false });
      seedStore.createActivity({
        activityId: actId,
        appCid: SAMPLE_APP_CID,
        lifecycle: "active",
        processState: "running",
      });
      seedStore.createRunIntent({
        runId: actRunId,
        ownerKind: "activity",
        ownerId: actId,
        runGeneration: 1,
        kernelBoot: boot,
        appCid: SAMPLE_APP_CID,
        argv: actArgv,
        approvedEpoch: "1",
        approvedBarrier: "b1",
      });
      seedStore.updateRun(actRunId, {
        sessionId: actSessionId,
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
      });
      seedStore.upsertService({
        serviceId: svcId,
        appCid: SAMPLE_APP_CID,
        argvTemplate: ["svc"],
        enabled: true,
        desired: "running",
        restartPolicy: "on-failure",
      });
      seedStore.createRunIntent({
        runId: svcRunId,
        ownerKind: "service",
        ownerId: svcId,
        runGeneration: 1,
        kernelBoot: boot,
        appCid: SAMPLE_APP_CID,
        argv: svcArgv,
        approvedEpoch: "1",
        approvedBarrier: "b1",
      });
      seedStore.updateRun(svcRunId, {
        sessionId: svcSessionId,
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
      });
      seedStore.updateServiceRuntime(svcId, {
        status: "running",
      });
      seedStore.close();

      const activeProcesses = new Map<string, Process>([
        [
          actSessionId,
          {
            sessionId: actSessionId,
            appCid: SAMPLE_APP_CID,
            argv: actArgv,
            startedAt: "2026-01-01T00:00:00.000Z",
            state: { kind: "running" },
          },
        ],
        [
          svcSessionId,
          {
            sessionId: svcSessionId,
            appCid: SAMPLE_APP_CID,
            argv: svcArgv,
            startedAt: "2026-01-01T00:00:00.000Z",
            state: { kind: "running" },
          },
        ],
      ]);

      let actStopAttempts = 0;
      let kernelAlive = true;
      const killPid = vi.fn(() => {
        kernelAlive = false;
      });
      const stopProcess = vi.fn(() => Promise.resolve());
      const stoppedSessionIds: string[] = [];
      const sseQueue = new EventBroadcaster<KernelSseEvent>();
      const mockKernelClient = {
        endpoint: "mock://kernel-boot-transient",
        root: {
          inspect: vi.fn(() =>
            Promise.resolve({
              rootId: "main",
              expiresAt: null,
              headCid: "bafyhead",
              cursor: `${boot}:5`,
            }),
          ),
        },
        kernel: {
          ping: vi.fn(() =>
            kernelAlive
              ? Promise.resolve({ ok: true })
              : Promise.reject(
                  Object.assign(new Error("ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                ),
          ),
          inspect: vi.fn(() =>
            kernelAlive
              ? Promise.resolve({
                  abiVersion: "2.0.0",
                  implementation: {
                    name: "ipab-kernel",
                    version: "0.4.0-rc.1",
                  },
                  deviceId: "dev-boot-transient",
                  cursor: `${boot}:5`,
                })
              : Promise.reject(
                  Object.assign(new Error("ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                ),
          ),
        },
        session: {
          list: vi.fn(() =>
            Promise.resolve({
              cursor: `${boot}:5`,
              processes: [...activeProcesses.values()],
            }),
          ),
          inspect: vi.fn((input: { sessionId: string }) => {
            const proc = activeProcesses.get(input.sessionId);
            if (!proc) {
              return Promise.reject(new Error(`missing ${input.sessionId}`));
            }
            return Promise.resolve({ cursor: `${boot}:5`, process: proc });
          }),
          stop: vi.fn((input: { sessionId: string }) => {
            stoppedSessionIds.push(input.sessionId);
            if (input.sessionId === actSessionId) {
              actStopAttempts += 1;
              if (actStopAttempts === 1) {
                return Promise.reject(new Error("transient L0 stop error"));
              }
            }
            const existing = activeProcesses.get(input.sessionId);
            const exited: Process = {
              sessionId: input.sessionId,
              appCid: existing?.appCid ?? SAMPLE_APP_CID,
              argv: existing?.argv ?? [],
              startedAt: existing?.startedAt ?? "2026-01-01T00:00:00.000Z",
              state: {
                kind: "exited",
                endedAt: new Date().toISOString(),
                exit: { kind: "code", code: 0 },
              },
            };
            activeProcesses.set(input.sessionId, exited);
            return Promise.resolve({ cursor: `${boot}:6`, process: exited });
          }),
        },
        trust: {
          inspect: vi.fn().mockResolvedValue({
            root: "root-1",
            generation: "1",
            epoch: "1",
            roster: null,
          }),
          evaluate: vi.fn().mockResolvedValue({
            trusted: true,
            epoch: "1",
            barrier: "b1",
          }),
        },
        subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
          sseQueue.subscribe(opts?.signal),
        ),
      } as unknown as KernelClient;

      const host = new L1Host({
        stateDir,
        verifyDirectory: false,
        maintenanceIntervalMs: 0,
        bootReconcileMaxAttempts: 3,
        bootReconcileRetryDelayMs: 10,
        ...(FAST_WIN_ENDPOINT_DEPS
          ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
          : {}),
        watchdogOptions: {
          deps: {
            resolveBinary: () => "mock-ipab-kernel",
            deriveEndpoint: () => "mock://kernel-boot-transient",
            spawnProcess: () => createFakeChildProcess(),
            createClient: () => mockKernelClient,
            stopProcess,
            killPid,
            platform: "linux",
          },
        },
      });

      try {
        await host.start();

        // Transient failure retried and succeeded before L1Reconciler/IPC started.
        expect(killPid).not.toHaveBeenCalled();
        expect(actStopAttempts).toBe(2);
        expect(stoppedSessionIds).toEqual([actSessionId, actSessionId]);
        expect(stoppedSessionIds).not.toContain(svcSessionId);

        const store = host.getStore();
        const actRun = store.getRun(actRunId);
        expect(actRun?.status).toBe("exited");
        expect(actRun?.exitAttribution).toBe("host_restarted");

        // Exactly one terminal event (`host_restarted`), immediately observable via IPC wait.
        const events = store.listActivityEventsRange(actId, 0);
        const terminals = events.filter((e) => e.kind === "terminal");
        expect(terminals).toHaveLength(1);
        expect(terminals[0]?.reason).toBe("host_restarted");

        const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
        const waitRes = await ipc.activityWait({
          activityId: actId,
          afterSeq: 0,
          timeoutMs: 500,
        });
        expect(waitRes.terminated).toBe(true);
        expect(waitRes.reason).toBe("host_restarted");
        expect(waitRes.events).toHaveLength(1);
        expect(waitRes.events[0]?.reason).toBe("host_restarted");

        // Live service on the same L0 boot was never stopped and remains running.
        expect(activeProcesses.get(svcSessionId)?.state.kind).toBe("running");
        expect(store.getRun(svcRunId)?.status).toBe("running");
        expect(store.getServiceRuntime(svcId)?.status).toBe("running");
      } finally {
        sseQueue.close();
        await host.stop().catch(() => {});
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("blocks host.start() when orphaned activity session.stop fails persistently, never re-adopting it or touching live services", async () => {
      const stateDir = await mkdtemp(
        path.join(tmpdir(), "ipab-l1-host-boot-reconcile-persistent-"),
      );
      const boot = "boot-same-persistent";
      const actId = "act-orphan-persistent";
      const actRunId = "run-act-persistent";
      const actSessionId = "sess-act-persistent";
      const actArgv = [
        "app",
        `--ipab-run-id=${actRunId}`,
        `--ipab-activity-id=${actId}`,
      ];
      const svcId = "svc-live-persistent";
      const svcRunId = "run-svc-persistent";
      const svcSessionId = "sess-svc-persistent";
      const svcArgv = ["svc", `--ipab-run-id=${svcRunId}`];

      const seedStore = new L1Store(path.join(stateDir, "l1-host.sqlite"));
      seedStore.bindWorkspace({
        stateHash: computeStateHash(stateDir),
        deviceId: "dev-boot-persistent",
        workbenchRunId: "wb-prev-2",
        kernelBoot: boot,
        kernelPid: 42424,
      });
      seedStore.updateWorkspaceState({ shutdownFence: false });
      seedStore.createActivity({
        activityId: actId,
        appCid: SAMPLE_APP_CID,
        lifecycle: "active",
        processState: "running",
      });
      seedStore.createRunIntent({
        runId: actRunId,
        ownerKind: "activity",
        ownerId: actId,
        runGeneration: 1,
        kernelBoot: boot,
        appCid: SAMPLE_APP_CID,
        argv: actArgv,
        approvedEpoch: "1",
        approvedBarrier: "b1",
      });
      seedStore.updateRun(actRunId, {
        sessionId: actSessionId,
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
      });
      seedStore.upsertService({
        serviceId: svcId,
        appCid: SAMPLE_APP_CID,
        argvTemplate: ["svc"],
        enabled: true,
        desired: "running",
        restartPolicy: "on-failure",
      });
      seedStore.createRunIntent({
        runId: svcRunId,
        ownerKind: "service",
        ownerId: svcId,
        runGeneration: 1,
        kernelBoot: boot,
        appCid: SAMPLE_APP_CID,
        argv: svcArgv,
        approvedEpoch: "1",
        approvedBarrier: "b1",
      });
      seedStore.updateRun(svcRunId, {
        sessionId: svcSessionId,
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
      });
      seedStore.updateServiceRuntime(svcId, {
        status: "running",
      });
      seedStore.close();

      const pidFilePath = path.join(stateDir, formatKernelPidFilename(42424));
      await writeFile(pidFilePath, "42424\n", "utf8");

      const activeProcesses = new Map<string, Process>([
        [
          actSessionId,
          {
            sessionId: actSessionId,
            appCid: SAMPLE_APP_CID,
            argv: actArgv,
            startedAt: "2026-01-01T00:00:00.000Z",
            state: { kind: "running" },
          },
        ],
        [
          svcSessionId,
          {
            sessionId: svcSessionId,
            appCid: SAMPLE_APP_CID,
            argv: svcArgv,
            startedAt: "2026-01-01T00:00:00.000Z",
            state: { kind: "running" },
          },
        ],
      ]);

      let kernelAlive = true;
      let allowActivityStop = false;
      const killPid = vi.fn(() => {
        kernelAlive = false;
      });
      const stopProcess = vi.fn(() => Promise.resolve());
      const stoppedSessionIds: string[] = [];
      const sseQueue = new EventBroadcaster<KernelSseEvent>();
      const mockKernelClient = {
        endpoint: "mock://kernel-boot-persistent",
        root: {
          inspect: vi.fn(() =>
            Promise.resolve({
              rootId: "main",
              expiresAt: null,
              headCid: "bafyhead",
              cursor: `${boot}:9`,
            }),
          ),
        },
        kernel: {
          ping: vi.fn(() =>
            kernelAlive
              ? Promise.resolve({ ok: true })
              : Promise.reject(
                  Object.assign(new Error("ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                ),
          ),
          inspect: vi.fn(() =>
            kernelAlive
              ? Promise.resolve({
                  abiVersion: "2.0.0",
                  implementation: {
                    name: "ipab-kernel",
                    version: "0.4.0-rc.1",
                  },
                  deviceId: "dev-boot-persistent",
                  cursor: `${boot}:9`,
                })
              : Promise.reject(
                  Object.assign(new Error("ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                ),
          ),
        },
        session: {
          list: vi.fn(() =>
            Promise.resolve({
              cursor: `${boot}:9`,
              processes: [...activeProcesses.values()],
            }),
          ),
          inspect: vi.fn((input: { sessionId: string }) => {
            const proc = activeProcesses.get(input.sessionId);
            if (!proc) {
              return Promise.reject(new Error(`missing ${input.sessionId}`));
            }
            return Promise.resolve({ cursor: `${boot}:9`, process: proc });
          }),
          stop: vi.fn((input: { sessionId: string }) => {
            stoppedSessionIds.push(input.sessionId);
            if (input.sessionId === actSessionId && !allowActivityStop) {
              return Promise.reject(new Error("persistent L0 stop error"));
            }
            const existing = activeProcesses.get(input.sessionId);
            const exited: Process = {
              sessionId: input.sessionId,
              appCid: existing?.appCid ?? SAMPLE_APP_CID,
              argv: existing?.argv ?? [],
              startedAt: existing?.startedAt ?? "2026-01-01T00:00:00.000Z",
              state: {
                kind: "exited",
                endedAt: new Date().toISOString(),
                exit: { kind: "code", code: 0 },
              },
            };
            activeProcesses.set(input.sessionId, exited);
            return Promise.resolve({ cursor: `${boot}:10`, process: exited });
          }),
        },
        trust: {
          inspect: vi.fn().mockResolvedValue({
            root: "root-1",
            generation: "1",
            epoch: "1",
            roster: null,
          }),
          evaluate: vi.fn().mockResolvedValue({
            trusted: true,
            epoch: "1",
            barrier: "b1",
          }),
        },
        subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
          sseQueue.subscribe(opts?.signal),
        ),
      } as unknown as KernelClient;

      const host = new L1Host({
        stateDir,
        verifyDirectory: false,
        maintenanceIntervalMs: 0,
        bootReconcileMaxAttempts: 3,
        bootReconcileRetryDelayMs: 5,
        ...(FAST_WIN_ENDPOINT_DEPS
          ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
          : {}),
        watchdogOptions: {
          deps: {
            resolveBinary: () => "mock-ipab-kernel",
            deriveEndpoint: () => "mock://kernel-boot-persistent",
            spawnProcess: () => createFakeChildProcess(),
            createClient: () => mockKernelClient,
            stopProcess,
            killPid,
            platform: "linux",
          },
        },
      });

      let host2: L1Host | null = null;
      const killPid2 = vi.fn(() => {
        kernelAlive = false;
      });
      const stopProcess2 = vi.fn(() => Promise.resolve());

      try {
        await expect(host.start()).rejects.toThrow(
          new RegExp(`Failed to stop orphaned activities.*${actId}`),
        );

        // Startup rollback must detach supervision without signaling the attached L0.
        expect(killPid).not.toHaveBeenCalled();
        expect(stopProcess).not.toHaveBeenCalled();
        expect(kernelAlive).toBe(true);

        // Exactly 3 bounded attempts on the stuck activity; live service never touched.
        expect(stoppedSessionIds).toEqual([
          actSessionId,
          actSessionId,
          actSessionId,
        ]);
        expect(stoppedSessionIds).not.toContain(svcSessionId);
        expect(activeProcesses.get(svcSessionId)?.state.kind).toBe("running");

        // Verify persisted state: PID binding & PID file preserved, run stayed stopping,
        // activity was NOT falsely sealed, and service/crash-recovery metadata stayed intact.
        expect((await readFile(pidFilePath, "utf8")).trim()).toBe("42424");
        const verifyStore = new L1Store(path.join(stateDir, "l1-host.sqlite"));
        try {
          const ws = verifyStore.getWorkspace();
          expect(ws?.kernelPid).toBe(42424);
          expect(ws?.kernelBoot).toBe(boot);
          expect(ws?.shutdownFence).toBe(false);
          const actRun = verifyStore.getRun(actRunId);
          expect(actRun?.status).toBe("stopping");
          expect(actRun?.stopIntent).toBe("shutdown");
          expect(verifyStore.getActivityTerminalEvent(actId)).toBeNull();
          expect(verifyStore.getRun(svcRunId)?.status).toBe("running");
          expect(verifyStore.getServiceRuntime(svcId)?.status).toBe("running");
        } finally {
          verifyStore.close();
        }

        // Host never started accepting IPC requests.
        expect(() => host.getHostApi()).toThrow();

        // Next Host startup once L0 stop recovers: re-attaches preserved PID 42424,
        // stops the orphaned activity, emits a single host_restarted terminal event,
        // and keeps the live service running uninterrupted.
        allowActivityStop = true;
        host2 = new L1Host({
          stateDir,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
          bootReconcileMaxAttempts: 3,
          bootReconcileRetryDelayMs: 5,
          ...(FAST_WIN_ENDPOINT_DEPS
            ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
            : {}),
          watchdogOptions: {
            deps: {
              resolveBinary: () => "mock-ipab-kernel",
              deriveEndpoint: () => "mock://kernel-boot-persistent",
              spawnProcess: () => createFakeChildProcess(),
              createClient: () => mockKernelClient,
              stopProcess: stopProcess2,
              killPid: killPid2,
              platform: "linux",
            },
          },
        });
        await host2.start();

        expect(killPid2).not.toHaveBeenCalled();
        expect(host2.getStatus().watchdog.pid).toBe(42424);
        expect(stoppedSessionIds).toEqual([
          actSessionId,
          actSessionId,
          actSessionId,
          actSessionId,
        ]);
        expect(stoppedSessionIds).not.toContain(svcSessionId);

        const store2 = host2.getStore();
        expect(store2.getRun(actRunId)?.status).toBe("exited");
        expect(store2.getRun(actRunId)?.exitAttribution).toBe("host_restarted");
        const events = store2.listActivityEventsRange(actId, 0);
        const terminals = events.filter((e) => e.kind === "terminal");
        expect(terminals).toHaveLength(1);
        expect(terminals[0]?.reason).toBe("host_restarted");

        const ipc2 = new L1IpcClient({ endpoint: host2.getEndpoint() });
        const waitRes = await ipc2.activityWait({
          activityId: actId,
          afterSeq: 0,
          timeoutMs: 500,
        });
        expect(waitRes.terminated).toBe(true);
        expect(waitRes.reason).toBe("host_restarted");
        expect(waitRes.events).toHaveLength(1);
        expect(waitRes.events[0]?.reason).toBe("host_restarted");

        expect(activeProcesses.get(svcSessionId)?.state.kind).toBe("running");
        expect(store2.getRun(svcRunId)?.status).toBe("running");
        expect(store2.getServiceRuntime(svcId)?.status).toBe("running");

        // Normal shutdown of a started Host still signals the attached L0 cleanly.
        await host2.stop();
        expect(killPid2).toHaveBeenCalledWith(42424, "SIGTERM");
      } finally {
        sseQueue.close();
        if (host2) {
          await host2.stop().catch(() => {});
        }
        await host.stop().catch(() => {});
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("fails fast before locking or spawning ipab-kernel when --trust-root is missing or invalid (STAB-04)", async () => {
      const parentDir = await mkdtemp(
        path.join(tmpdir(), "ipab-l1-host-trust-root-preflight-"),
      );
      const stateDir = path.join(parentDir, "state");
      const fixturesDir = path.join(parentDir, "fixtures");
      await mkdir(fixturesDir, { recursive: true });

      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const validJwk = publicKey.export({ format: "jwk" });
      const privateJwk = privateKey.export({ format: "jwk" });

      const validPath = path.join(fixturesDir, "valid.jwk.json");
      const missingPath = path.join(fixturesDir, "missing.jwk.json");
      const dirPath = path.join(fixturesDir, "subdir");
      const badJsonPath = path.join(fixturesDir, "bad.json");
      const privatePath = path.join(fixturesDir, "private.jwk.json");
      const wrongCurvePath = path.join(fixturesDir, "wrong-curve.jwk.json");
      const badXPath = path.join(fixturesDir, "bad-x.jwk.json");
      const additionalInvalidFiles = [
        ["empty", ""],
        ["oversize", " ".repeat(64 * 1024 + 1)],
        ["null", "null"],
        ["array", "[]"],
        ["wrong-key-type", JSON.stringify({ ...validJwk, kty: "RSA" })],
        ["empty-x", JSON.stringify({ ...validJwk, x: "" })],
        [
          "noncanonical-x",
          JSON.stringify({ ...validJwk, x: `${validJwk.x ?? ""}=` }),
        ],
      ] as const;

      await mkdir(dirPath, { recursive: true });
      await writeFile(validPath, JSON.stringify(validJwk), "utf8");
      await writeFile(badJsonPath, "{not-json", "utf8");
      await writeFile(privatePath, JSON.stringify(privateJwk), "utf8");
      await writeFile(
        wrongCurvePath,
        JSON.stringify({ kty: "OKP", crv: "X25519", x: validJwk.x }),
        "utf8",
      );
      await writeFile(
        badXPath,
        JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "AAAA" }),
        "utf8",
      );

      try {
        await expect(validateTrustRootFile(validPath)).resolves.toBeUndefined();
        const additionalPaths = [];
        for (const [name, data] of additionalInvalidFiles) {
          const invalidPath = path.join(fixturesDir, `${name}.json`);
          await writeFile(invalidPath, data, "utf8");
          additionalPaths.push(invalidPath);
        }

        const invalidCases = [
          "   ",
          missingPath,
          dirPath,
          badJsonPath,
          privatePath,
          wrongCurvePath,
          badXPath,
          ...additionalPaths,
        ];

        for (const badTrustRoot of invalidCases) {
          const spawnProcess = vi.fn(() => createFakeChildProcess());
          const host = new L1Host({
            stateDir,
            trustRoot: badTrustRoot,
            initTrust: true,
            verifyDirectory: false,
            maintenanceIntervalMs: 0,
            ...(FAST_WIN_ENDPOINT_DEPS
              ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
              : {}),
            watchdogOptions: {
              deps: {
                resolveBinary: () => "mock-ipab-kernel",
                deriveEndpoint: () => "mock://kernel-never-spawned",
                spawnProcess,
                createClient: () => {
                  throw new Error("createClient should not be called");
                },
                stopProcess: () => Promise.resolve(),
              },
            },
          });

          let caught: unknown;
          try {
            await host.start();
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(HostError);
          expect((caught as HostError).code).toBe("INVALID_TRUST_ROOT");
          expect((caught as HostError).phase).toBe("startup");
          expect(spawnProcess).not.toHaveBeenCalled();
          expect(existsSync(stateDir)).toBe(false);
        }
      } finally {
        await rm(parentDir, { recursive: true, force: true });
      }
    });

    it("stops newly spawned ipab-kernel and clears lock/PID when kernel trust engine fails to initialize --trust-root (STAB-04)", async () => {
      const stateDir = await mkdtemp(
        path.join(tmpdir(), "ipab-l1-host-trust-root-postspawn-"),
      );
      const trustRootPath = path.join(stateDir, "root.jwk.json");
      const { publicKey } = generateKeyPairSync("ed25519");
      await writeFile(
        trustRootPath,
        JSON.stringify(publicKey.export({ format: "jwk" })),
        "utf8",
      );

      const sseQueue = new EventBroadcaster<KernelSseEvent>();
      const fakeChild = createFakeChildProcess();
      let spawned = false;
      const stopProcess = vi.fn(() => Promise.resolve());
      const pidFilePath = path.join(stateDir, formatKernelPidFilename(42424));

      const mockKernelClient = {
        endpoint: "mock://kernel-trust-fail",
        root: {
          inspect: vi.fn(() =>
            Promise.resolve({
              rootId: "main",
              expiresAt: null,
              headCid: "bafyhead",
              cursor: "boot-trust-fail:1",
            }),
          ),
        },
        kernel: {
          ping: vi.fn(() =>
            spawned
              ? Promise.resolve({ ok: true })
              : Promise.reject(
                  Object.assign(new Error("not started"), {
                    code: "ECONNREFUSED",
                  }),
                ),
          ),
          inspect: vi.fn().mockResolvedValue({
            abiVersion: "2.0.0",
            implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
            deviceId: "dev-trust-fail",
            cursor: "boot-trust-fail:1",
          }),
        },
        session: {
          list: vi.fn().mockResolvedValue({
            cursor: "boot-trust-fail:1",
            processes: [],
          }),
        },
        trust: {
          inspect: vi
            .fn()
            .mockRejectedValue(new Error("trust engine unavailable")),
          evaluate: vi
            .fn()
            .mockRejectedValue(new Error("trust engine unavailable")),
        },
        subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
          sseQueue.subscribe(opts?.signal),
        ),
      } as unknown as KernelClient;

      const host = new L1Host({
        stateDir,
        trustRoot: trustRootPath,
        initTrust: true,
        verifyDirectory: false,
        maintenanceIntervalMs: 0,
        ...(FAST_WIN_ENDPOINT_DEPS
          ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
          : {}),
        watchdogOptions: {
          deps: {
            resolveBinary: () => "mock-ipab-kernel",
            deriveEndpoint: () => "mock://kernel-trust-fail",
            spawnProcess: () => {
              spawned = true;
              return fakeChild;
            },
            createClient: () => mockKernelClient,
            stopProcess,
          },
        },
      });

      try {
        let caught: unknown;
        try {
          await host.start();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(HostError);
        expect((caught as HostError).code).toBe("INVALID_TRUST_ROOT");
        expect(spawned).toBe(true);
        expect(stopProcess).toHaveBeenCalledTimes(1);
        expect(stopProcess).toHaveBeenCalledWith(fakeChild, expect.any(Object));
        expect(existsSync(pidFilePath)).toBe(false);
        expect(existsSync(path.join(stateDir, "workbench.lock"))).toBe(false);
      } finally {
        sseQueue.close();
        await host.stop().catch(() => {});
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("rolls back owned kernel, IPC server, PID file, and lock when signal aborts during ipcServer.start() or gatewayInit (STAB-04)", async () => {
      for (const abortPhase of ["ipcServer", "gatewayInit"] as const) {
        const stateDir = await mkdtemp(
          path.join(tmpdir(), `ipab-l1-host-late-abort-${abortPhase}-`),
        );
        const sseQueue = new EventBroadcaster<KernelSseEvent>();
        const fakeChild = createFakeChildProcess();
        let spawned = false;
        const stopProcess = vi.fn(() => Promise.resolve());
        const pidFilePath = path.join(stateDir, formatKernelPidFilename(42424));
        const lockPath = path.join(stateDir, "workbench.lock");
        const abortController = new AbortController();
        const abortError = new Error(
          `Host startup interrupted during ${abortPhase}`,
        );

        const mockKernelClient = {
          endpoint: `mock://kernel-late-abort-${abortPhase}`,
          root: {
            inspect: vi.fn(() =>
              Promise.resolve({
                rootId: "main",
                expiresAt: null,
                headCid: "bafyhead",
                cursor: `boot-late-abort-${abortPhase}:1`,
              }),
            ),
          },
          kernel: {
            ping: vi.fn(() =>
              spawned
                ? Promise.resolve({ ok: true })
                : Promise.reject(
                    Object.assign(new Error("not started"), {
                      code: "ECONNREFUSED",
                    }),
                  ),
            ),
            inspect: vi.fn().mockResolvedValue({
              abiVersion: "2.0.0",
              implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
              deviceId: `dev-late-abort-${abortPhase}`,
              cursor: `boot-late-abort-${abortPhase}:1`,
            }),
          },
          session: {
            list: vi.fn().mockResolvedValue({
              cursor: `boot-late-abort-${abortPhase}:1`,
              processes: [],
            }),
          },
          trust: {
            inspect: vi.fn().mockResolvedValue({
              root: "root-1",
              generation: "1",
              epoch: "1",
              roster: null,
            }),
            evaluate: vi.fn().mockResolvedValue({
              trusted: true,
              epoch: "1",
              barrier: "b1",
            }),
          },
          subscribeEvents: vi.fn((opts?: { signal?: AbortSignal }) =>
            sseQueue.subscribe(opts?.signal),
          ),
        } as unknown as KernelClient;

        const origIpcStart = Object.getOwnPropertyDescriptor(
          L1IpcServer.prototype,
          "start",
        )?.value as (this: L1IpcServer) => Promise<void>;
        const ipcStartSpy =
          abortPhase === "ipcServer"
            ? vi
                .spyOn(L1IpcServer.prototype, "start")
                .mockImplementation(async function (this: L1IpcServer) {
                  await origIpcStart.call(this);
                  abortController.abort(abortError);
                })
            : null;
        const gatewayResolvers: Array<() => void> = [];
        const gatewayStartSpy =
          abortPhase === "gatewayInit"
            ? vi
                .spyOn(GatewayLifecycle.prototype, "startAsync")
                .mockImplementation(() => {
                  const p = new Promise<void>((resolve) => {
                    gatewayResolvers.push(resolve);
                  });
                  queueMicrotask(() => {
                    abortController.abort(abortError);
                  });
                  return p;
                })
            : null;

        const host = new L1Host({
          stateDir,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
          ...(FAST_WIN_ENDPOINT_DEPS
            ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
            : {}),
          watchdogOptions: {
            deps: {
              resolveBinary: () => "mock-ipab-kernel",
              deriveEndpoint: () => `mock://kernel-late-abort-${abortPhase}`,
              spawnProcess: () => {
                spawned = true;
                return fakeChild;
              },
              createClient: () => mockKernelClient,
              stopProcess,
            },
          },
        });

        try {
          let resolvedStatus: unknown = null;
          let caught: unknown;
          try {
            resolvedStatus = await host.start(abortController.signal);
          } catch (err) {
            caught = err;
          }
          expect(resolvedStatus).toBeNull();
          expect(caught).toBe(abortError);
          expect(spawned).toBe(true);
          expect(stopProcess).toHaveBeenCalledTimes(1);
          expect(stopProcess).toHaveBeenCalledWith(
            fakeChild,
            expect.any(Object),
          );
          expect(existsSync(pidFilePath)).toBe(false);
          expect(existsSync(lockPath)).toBe(false);

          // IPC server must not remain listening after aborted startup.
          const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
          await expect(
            ipc.hostStatus({ signal: AbortSignal.timeout(500) }),
          ).rejects.toThrow();
        } finally {
          ipcStartSpy?.mockRestore();
          gatewayStartSpy?.mockRestore();
          for (const resolve of gatewayResolvers) {
            resolve();
          }
          sseQueue.close();
          await host.stop().catch(() => {});
          await rm(stateDir, { recursive: true, force: true });
        }
      }
    });
  },
);
