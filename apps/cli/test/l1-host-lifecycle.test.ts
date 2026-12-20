import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  computeSidHash,
  computeStateHash,
  type KernelClient,
  type KernelInfo,
  type KernelSseEvent,
  type Process,
} from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import { L1ActivityManager } from "../src/l1-activity-manager.js";
import type { DeriveL1EndpointDeps } from "../src/l1-endpoint.js";
import { L1Host } from "../src/l1-host.js";
import { L1IpcClient } from "../src/l1-ipc.js";
import { L1Store } from "../src/l1-store.js";

const SAMPLE_APP_CID =
  "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";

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
        headCid: "bafyhead",
        abiVersion: "1.0.0",
        implementation: { name: "ipab-kernel", version: "0.3.0-mock" },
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

      const sessionStop = vi.fn((input: { sessionId: string }) => {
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
      });

      const sessionKill = vi.fn((input: { sessionId: string }) =>
        sessionStop(input),
      );

      const mockKernelClient = {
        endpoint: "mock://kernel",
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

        // 1. Register + grant + start a service with restartPolicy='always'
        await client.serviceRegister({
          serviceId: "svc-auto",
          appCid: SAMPLE_APP_CID,
          restartPolicy: "always",
        });
        store.createLaunchGrant({
          grantId: "grant-svc-auto",
          ownerKind: "service",
          ownerId: "svc-auto",
          deviceId: "dev-lifecycle",
          appCid: SAMPLE_APP_CID,
          argv: [],
          contractVersion: "1",
          approvedEpoch: "1",
          approvedBarrier: "bar-1",
        });
        const startedSvc = await client.serviceStart("svc-auto");
        expect(startedSvc.runtime.status).toBe("running");
        const svcRun = startedSvc.activeRun!;
        const svcProc = activeProcesses.get(svcRun.sessionId!)!;

        // 2. Auto-grant newly created activities and open two interactive activities:
        //    - actCrash: will exit via reconciler SSE event
        //    - actIdle: will have expired lease + old lastInteractionAt -> evicted by maintenance timer
        const origCreateActivity = store.createActivity.bind(store);
        store.createActivity = (input) => {
          const act = origCreateActivity(input);
          store.createLaunchGrant({
            ownerKind: "activity",
            ownerId: act.activityId,
            deviceId: "dev-lifecycle",
            appCid: input.appCid,
            argv: [],
            contractVersion: "1",
            approvedEpoch: "1",
            approvedBarrier: "bar-1",
          });
          return act;
        };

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
        // Age lastInteractionAt past the 30m idle threshold so maintenance timer evicts it.
        store.updateActivity(openedIdle.activityId, {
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

        expect(sessionStop).toHaveBeenCalledWith(
          { sessionId: openedIdle.sessionId },
          undefined,
        );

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
  },
);
