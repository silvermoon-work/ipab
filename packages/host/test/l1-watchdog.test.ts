import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  KernelApiError,
  type KernelClient,
  type KernelInfo,
} from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import { formatKernelPidFilename } from "../src/kernel-host.js";
import {
  computeRestartBackoffMs,
  L1KernelWatchdog,
  probeKernelHealth,
} from "../src/l1-watchdog.js";

function createFakeChild(pid = 4242): ChildProcess & {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
} {
  const ee = new EventEmitter() as ChildProcess & {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  };
  Object.defineProperty(ee, "pid", { value: pid, configurable: true });
  ee.exitCode = null;
  ee.signalCode = null;
  ee.kill = vi.fn(() => true);
  return ee;
}

const sampleInfo: KernelInfo = {
  cursor: "boot-1:1",
  abiVersion: "2.0.0",
  implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
  deviceId: "dev-expected",
};

describe(
  "l1-watchdog health probes and supervision",
  { tags: ["mock"] },
  () => {
    it("computes independent exponential restart backoff capped at maxBackoffMs", () => {
      expect(
        computeRestartBackoffMs(1, {
          initialBackoffMs: 200,
          maxBackoffMs: 1000,
        }),
      ).toBe(200);
      expect(
        computeRestartBackoffMs(2, {
          initialBackoffMs: 200,
          maxBackoffMs: 1000,
        }),
      ).toBe(400);
      expect(
        computeRestartBackoffMs(3, {
          initialBackoffMs: 200,
          maxBackoffMs: 1000,
        }),
      ).toBe(800);
      expect(
        computeRestartBackoffMs(4, {
          initialBackoffMs: 200,
          maxBackoffMs: 1000,
        }),
      ).toBe(1000);
    });

    it("distinguishes healthy, busy, disconnected, and exited in probeKernelHealth", async () => {
      const child = createFakeChild();
      const healthyClient = {
        kernel: { ping: vi.fn(() => Promise.resolve({})) },
      } as unknown as Pick<KernelClient, "kernel">;
      expect(await probeKernelHealth(healthyClient, child)).toEqual({
        state: "healthy",
      });

      const busyClient = {
        kernel: {
          ping: vi.fn(() =>
            Promise.reject(
              new KernelApiError({
                code: "kernel.busy",
                message: "overloaded",
                httpStatus: 503,
                detail: null,
              }),
            ),
          ),
        },
      } as unknown as Pick<KernelClient, "kernel">;
      expect(await probeKernelHealth(busyClient, child)).toEqual({
        state: "busy",
        message: "kernel.busy (HTTP 503): overloaded",
      });

      const discClient = {
        kernel: {
          ping: vi.fn(() =>
            Promise.reject(
              Object.assign(new Error("ECONNREFUSED"), {
                code: "ECONNREFUSED",
              }),
            ),
          ),
        },
      } as unknown as Pick<KernelClient, "kernel">;
      const disc = await probeKernelHealth(discClient, child);
      expect(disc.state).toBe("disconnected");

      child.exitCode = 137;
      expect(await probeKernelHealth(healthyClient, child)).toEqual({
        state: "exited",
        exitCode: 137,
        signalCode: null,
      });
    });

    it("enforces endpoint ownership and deviceId verification", async () => {
      const mockClient = {
        endpoint: "/wrong/endpoint.sock",
        kernel: {
          ping: vi.fn(() => Promise.resolve({})),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;

      const badEndpoint = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => mockClient,
        },
      });
      await expect(badEndpoint.start()).rejects.toThrow(
        /Endpoint ownership mismatch/,
      );

      const badDeviceClient = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping: vi.fn(() => Promise.resolve({})),
          inspect: vi.fn(() =>
            Promise.resolve({ ...sampleInfo, deviceId: "dev-other" }),
          ),
        },
      } as unknown as KernelClient;

      const badDevice = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        expectedDeviceId: "dev-expected",
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => badDeviceClient,
        },
      });
      await expect(badDevice.start()).rejects.toThrow(/deviceId mismatch/);
    });

    it("fences an attached client on an implementation mismatch without spawning or killing", async () => {
      let version = "0.4.0-rc.1";
      const spawnProcess = vi.fn();
      const killPid = vi.fn();
      const client = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping: vi.fn().mockResolvedValue({}),
          inspect: vi.fn(() =>
            Promise.resolve({
              ...sampleInfo,
              implementation: { name: "ipab-kernel", version },
            }),
          ),
        },
      } as unknown as KernelClient;
      const watchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        probeIntervalMs: 5,
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => client.endpoint,
          createClient: () => client,
          spawnProcess,
          killPid,
        },
      });
      await watchdog.start();
      try {
        version = "0.4.0-rc.2";
        await vi.waitFor(() => {
          expect(() => watchdog.getClient()).toThrow(
            expect.objectContaining({ code: "KERNEL_INCOMPATIBLE" }),
          );
        });
        expect(watchdog.getStatus().info).toBeNull();
        version = "0.4.0-rc.1";
        await vi.waitFor(() => {
          expect(watchdog.getClient()).toBe(client);
        });
      } finally {
        await watchdog.stop();
      }
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(killPid).not.toHaveBeenCalled();
    });

    it("does not restart on kernel.busy, restarts after confirmed exit with backoff, and stops with shutdown fence", async () => {
      const child1 = createFakeChild(1001);
      const child2 = createFakeChild(1002);
      let spawnCount = 0;

      let pingStep = 0;
      const ping = vi.fn(() => {
        pingStep += 1;
        // Call 1: initial attach check fails -> spawn child1
        if (pingStep === 1)
          return Promise.reject(
            Object.assign(new Error("not started"), { code: "ECONNREFUSED" }),
          );
        // Call 2: startup wait succeeds
        if (pingStep === 2) return Promise.resolve({});
        // Call 3: loop probe -> kernel.busy (must NOT restart!)
        if (pingStep === 3) {
          return Promise.reject(
            new KernelApiError({
              code: "kernel.busy",
              message: "busy",
              httpStatus: 503,
              detail: null,
            }),
          );
        }
        // Call 4: simulate child1 exited
        if (pingStep === 4) {
          child1.exitCode = 1;
          return Promise.reject(new Error("EOF"));
        }
        // Subsequent pings healthy
        return Promise.resolve({});
      });

      const client = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping,
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;

      const events: string[] = [];
      let restartResolve: (() => void) | null = null;
      const restarted = new Promise<void>((resolve) => {
        restartResolve = resolve;
      });

      const stopProcess = vi.fn((ch: ChildProcess) => {
        (ch as unknown as { exitCode: number | null }).exitCode = 0;
        return Promise.resolve();
      });

      const watchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        expectedDeviceId: "dev-expected",
        probeIntervalMs: 5,
        pollIntervalMs: 5,
        initialBackoffMs: 5,
        maxBackoffMs: 20,
        callbacks: {
          onBusy: () => events.push("busy"),
          onExited: () => events.push("exited"),
          onRestarting: () => events.push("restarting"),
          onHealthy: () => {
            events.push("healthy");
            if (spawnCount === 2) restartResolve?.();
          },
          onShutdownFence: () => {
            events.push("shutdownFence");
          },
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          resolveBinary: () => "/bin/ipab-kernel",
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => client,
          spawnProcess: () => {
            spawnCount += 1;
            return spawnCount === 1 ? child1 : child2;
          },
          stopProcess,
        },
      });

      const info = await watchdog.start();
      expect(info.deviceId).toBe("dev-expected");
      await restarted;

      expect(events).toContain("busy");
      expect(events).toContain("exited");
      expect(events).toContain("restarting");
      expect(watchdog.getStatus().restartCount).toBe(1);
      expect(watchdog.getStatus().pid).toBe(1002);

      await watchdog.stop();
      expect(events).toContain("shutdownFence");
      expect(watchdog.getStatus().shutdownFence).toBe(true);
      expect(watchdog.getStatus().state).toBe("stopped");
      expect(stopProcess).toHaveBeenCalledWith(
        child2,
        expect.objectContaining({ timeoutMs: 5000 }),
      );
    });

    it("handles attach to existing kernel, disconnect threshold recovery, spawn failure, and startup timeout", async () => {
      // 1. Attach to already running kernel
      const attachClient = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping: vi.fn(() => Promise.resolve({})),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;

      const attachWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        probeIntervalMs: 50,
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => attachClient,
        },
      });
      expect(() => attachWatchdog.getClient()).toThrow(/not been started/);
      await attachWatchdog.start();
      expect(attachWatchdog.getClient()).toBe(attachClient);
      await expect(attachWatchdog.start()).rejects.toThrow(/Cannot start/);
      await attachWatchdog.stop();
      // Second stop is a no-op
      await attachWatchdog.stop();

      // 2. Spawn error during startup
      const errChild = createFakeChild(5001);
      const failPingClient = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping: vi.fn(() =>
            Promise.reject(
              Object.assign(new Error("nope"), { code: "ECONNREFUSED" }),
            ),
          ),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;
      const spawnErrWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        startupTimeoutMs: 500,
        pollIntervalMs: 5,
        deps: {
          ensureDir: () => Promise.resolve(),
          resolveBinary: () => "/bin/ipab-kernel",
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => failPingClient,
          spawnProcess: () => {
            queueMicrotask(() => errChild.emit("error", new Error("ENOENT")));
            return errChild;
          },
          stopProcess: () => Promise.resolve(),
        },
      });
      await expect(spawnErrWatchdog.start()).rejects.toThrow(/Failed to spawn/);

      // 3. Startup timeout terminates child cleanly
      const timeoutChild = createFakeChild(5002);
      const stopOnTimeout = vi.fn(() => Promise.resolve());
      let fakeNow = 0;
      const timeoutWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        startupTimeoutMs: 50,
        pollIntervalMs: 20,
        deps: {
          ensureDir: () => Promise.resolve(),
          resolveBinary: () => "/bin/ipab-kernel",
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => failPingClient,
          spawnProcess: () => timeoutChild,
          stopProcess: stopOnTimeout,
          sleep: (ms) => {
            fakeNow += ms;
            return Promise.resolve();
          },
          now: () => fakeNow,
        },
      });
      await expect(timeoutWatchdog.start()).rejects.toThrow(/Timed out/);
      expect(stopOnTimeout).toHaveBeenCalledTimes(1);

      // 4. Child exits prematurely before ready
      const earlyExitChild = createFakeChild(5003);
      earlyExitChild.exitCode = 2;
      const earlyExitWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        startupTimeoutMs: 200,
        pollIntervalMs: 5,
        deps: {
          ensureDir: () => Promise.resolve(),
          resolveBinary: () => "/bin/ipab-kernel",
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => failPingClient,
          spawnProcess: () => earlyExitChild,
          stopProcess: () => Promise.resolve(),
        },
      });
      await expect(earlyExitWatchdog.start()).rejects.toThrow(
        /exited before ready/,
      );

      // 5. Disconnect threshold triggers stopProcess + restart
      const discChild1 = createFakeChild(6001);
      const discChild2 = createFakeChild(6002);
      let discSpawns = 0;
      let discPingCount = 0;
      let restartedResolve: (() => void) | null = null;
      const discRestarted = new Promise<void>((r) => {
        restartedResolve = r;
      });
      const discClient = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping: vi.fn(() => {
            discPingCount += 1;
            if (discPingCount === 1)
              return Promise.reject(
                Object.assign(new Error("init"), { code: "ECONNREFUSED" }),
              );
            if (discPingCount === 2) return Promise.resolve({});
            if (discPingCount <= 4)
              return Promise.reject(new Error("disconnect"));
            return Promise.resolve({});
          }),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;

      const onDisconnected = vi.fn();
      const discStop = vi.fn(() => Promise.resolve());
      const discWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        probeIntervalMs: 5,
        pollIntervalMs: 5,
        disconnectThreshold: 2,
        initialBackoffMs: 5,
        callbacks: {
          onDisconnected,
          onHealthy: () => {
            if (discSpawns === 2) restartedResolve?.();
          },
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          resolveBinary: () => "/bin/ipab-kernel",
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => discClient,
          spawnProcess: () => {
            discSpawns += 1;
            return discSpawns === 1 ? discChild1 : discChild2;
          },
          stopProcess: discStop,
        },
      });
      await discWatchdog.start();
      await discRestarted;
      await discWatchdog.stop();
      expect(onDisconnected).toHaveBeenCalledTimes(2);
      expect(discStop).toHaveBeenCalledWith(discChild1, expect.anything());

      // 6. AbortSignal during startup terminates spawned child cleanly
      const abortChild = createFakeChild(7001);
      const abortStop = vi.fn(() => Promise.resolve());
      const ac = new AbortController();
      ac.abort(new Error("cancelled"));
      const abortWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        startupTimeoutMs: 500,
        pollIntervalMs: 5,
        deps: {
          ensureDir: () => Promise.resolve(),
          resolveBinary: () => "/bin/ipab-kernel",
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => failPingClient,
          spawnProcess: () => abortChild,
          stopProcess: abortStop,
        },
      });
      await expect(abortWatchdog.start(ac.signal)).rejects.toThrow(/aborted/);
      expect(abortStop).toHaveBeenCalledTimes(1);

      // 7. probeKernelHealth detects child exit that occurs during ping rejection
      const dyingChild = createFakeChild(7002);
      const dyingClient = {
        kernel: {
          ping: vi.fn(() => {
            dyingChild.exitCode = 9;
            return Promise.reject(
              Object.assign(new Error("EPIPE"), { code: "ECONNREFUSED" }),
            );
          }),
        },
      } as unknown as Pick<KernelClient, "kernel">;
      expect(
        await probeKernelHealth(dyingClient, dyingChild, {
          signal: new AbortController().signal,
        }),
      ).toEqual({ state: "exited", exitCode: 9, signalCode: null });

      // 8. Default computeRestartBackoffMs & verifyIdentity mismatch after spawn kills child
      expect(computeRestartBackoffMs(1)).toBe(200);
      const mismatchChild = createFakeChild(7003);
      const mismatchStop = vi.fn(() => Promise.resolve());
      let mismatchPing = 0;
      const mismatchClient = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping: vi.fn(() => {
            mismatchPing += 1;
            return mismatchPing === 1
              ? Promise.reject(
                  Object.assign(new Error("not up"), { code: "ECONNREFUSED" }),
                )
              : Promise.resolve({});
          }),
          inspect: vi.fn(() =>
            Promise.resolve({ ...sampleInfo, deviceId: "wrong-dev" }),
          ),
        },
      } as unknown as KernelClient;
      const mismatchWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        expectedDeviceId: "dev-expected",
        pollIntervalMs: 5,
        deps: {
          ensureDir: () => Promise.resolve(),
          resolveBinary: () => "/bin/ipab-kernel",
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => mismatchClient,
          spawnProcess: () => mismatchChild,
          stopProcess: mismatchStop,
        },
      });
      await expect(mismatchWatchdog.start()).rejects.toThrow(
        /deviceId mismatch/,
      );
      expect(mismatchStop).toHaveBeenCalledWith(
        mismatchChild,
        expect.anything(),
      );

      // 9. Recovery from busy -> healthy and healthyResetMs reset
      let busyRecoveryPing = 0;
      let recoveredFromBusyResolve: (() => void) | null = null;
      const recoveredFromBusy = new Promise<void>((r) => {
        recoveredFromBusyResolve = r;
      });
      const busyRecClient = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping: vi.fn(() => {
            busyRecoveryPing += 1;
            if (busyRecoveryPing === 2) {
              return Promise.reject(
                new KernelApiError({
                  code: "kernel.busy",
                  message: "busy",
                  httpStatus: 503,
                  detail: null,
                }),
              );
            }
            if (busyRecoveryPing >= 5) {
              recoveredFromBusyResolve?.();
            }
            return Promise.resolve({});
          }),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;
      const busyRecWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        probeIntervalMs: 5,
        healthyResetMs: 1,
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => busyRecClient,
        },
      });
      await busyRecWatchdog.start();
      await recoveredFromBusy;
      expect(busyRecWatchdog.getStatus().state).toBe("healthy");
      await busyRecWatchdog.stop({ timeoutMs: 1000 });

      // 10. ISS-011: Watchdog spawns L0 detached with stdio='ignore', windowsHide=true, and unref()
      const detachedChild = createFakeChild(8001);
      const unrefSpy = vi.fn();
      (detachedChild as unknown as { unref: () => void }).unref = unrefSpy;
      const spawnSpy = vi.fn(() => detachedChild);
      let detPing = 0;
      const detClient = {
        endpoint: "/expected/endpoint.sock",
        kernel: {
          ping: vi.fn(() => {
            detPing += 1;
            return detPing === 1
              ? Promise.reject(
                  Object.assign(new Error("not up"), { code: "ECONNREFUSED" }),
                )
              : Promise.resolve({});
          }),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;
      const detWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state",
        probeIntervalMs: 60_000,
        pollIntervalMs: 5,
        deps: {
          ensureDir: () => Promise.resolve(),
          resolveBinary: () => "/bin/ipab-kernel",
          deriveEndpoint: () => "/expected/endpoint.sock",
          createClient: () => detClient,
          spawnProcess: spawnSpy,
          stopProcess: () => Promise.resolve(),
        },
      });
      await detWatchdog.start();
      expect(spawnSpy).toHaveBeenCalledWith(
        "/bin/ipab-kernel",
        expect.any(Array),
        expect.objectContaining({
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        }),
      );
      expect(unrefSpy).toHaveBeenCalledTimes(1);
      await detWatchdog.stop();
    });

    it("keeps supervised L0 in the manager's process tree and rejects an existing kernel", async () => {
      const stateDir = await mkdtemp(path.join(tmpdir(), "supervised-l0-"));
      const endpoint = "/expected/supervised.sock";
      const child = createFakeChild();
      const unref = vi.fn();
      child.unref = unref;
      const spawnProcess = vi.fn(() => child);
      const ping = vi.fn(() => Promise.resolve({}));
      const kernel = {
        endpoint,
        kernel: { ping, inspect: vi.fn(() => Promise.resolve(sampleInfo)) },
      } as unknown as KernelClient;
      const watchdog = new L1KernelWatchdog({
        stateDir,
        supervised: true,
        deps: {
          createClient: () => kernel,
          deriveEndpoint: () => endpoint,
          resolveBinary: () => "/bin/ipab-kernel",
          ensureDir: () => Promise.resolve(),
          spawnProcess,
          stopProcess: () => Promise.resolve(),
        },
      });
      try {
        await expect(watchdog.start()).rejects.toThrow(/already owns/);
        await watchdog.stop();
        ping.mockRejectedValueOnce(
          new KernelApiError({
            code: "kernel.busy",
            message: "overloaded",
            httpStatus: 503,
            detail: null,
          }),
        );
        await expect(watchdog.start()).rejects.toThrow(/already owns/);
        await watchdog.stop();
        await expect(watchdog.start(AbortSignal.abort())).rejects.toThrow(
          /startup aborted/,
        );
        await watchdog.stop();
        expect(spawnProcess).not.toHaveBeenCalled();

        ping.mockRejectedValueOnce(
          Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
        );
        await watchdog.start();
        expect(spawnProcess).toHaveBeenCalledExactlyOnceWith(
          "/bin/ipab-kernel",
          expect.any(Array),
          expect.objectContaining({
            detached: false,
            stdio: "ignore",
            windowsHide: true,
          }),
        );
        expect(unref).not.toHaveBeenCalled();
      } finally {
        await watchdog.stop();
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("inherits verified attached L0 PID and terminates it cleanly on stop() for Windows and POSIX (ISS-018)", async () => {
      // 1. Windows: attach to verified persisted L0 -> stop() calls killPid(pid) and waits for ping unreachable
      let winReachable = true;
      const winPidChanges: Array<number | null> = [];
      const winKillSpy = vi.fn(() => {
        winReachable = false;
      });
      const winClient = {
        endpoint: "\\\\.\\pipe\\ipab-win-attach",
        kernel: {
          ping: vi.fn(() =>
            winReachable
              ? Promise.resolve({})
              : Promise.reject(
                  Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
                ),
          ),
          inspect: vi.fn(() =>
            winReachable
              ? Promise.resolve(sampleInfo)
              : Promise.reject(
                  Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
                ),
          ),
        },
      } as unknown as KernelClient;

      const winWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state-win",
        probeIntervalMs: 60_000,
        pollIntervalMs: 5,
        persistedKernel: {
          deviceId: "dev-expected",
          kernelBoot: "boot-1",
          kernelPid: 32304,
        },
        callbacks: {
          onKernelPidChanged: (pid) => {
            winPidChanges.push(pid);
          },
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "\\\\.\\pipe\\ipab-win-attach",
          createClient: () => winClient,
          killPid: winKillSpy,
          platform: "win32",
        },
      });

      await winWatchdog.start();
      expect(winWatchdog.getStatus().pid).toBe(32304);
      expect(winPidChanges).toEqual([32304]);

      await winWatchdog.stop({ timeoutMs: 200 });
      expect(winKillSpy).toHaveBeenCalledWith(32304, undefined);
      expect(winWatchdog.getStatus().pid).toBeNull();
      expect(winPidChanges).toEqual([32304, null]);

      // 2. POSIX: SIGTERM ignored -> escalates to SIGKILL until ping unreachable (including kernel.busy while alive)
      let posixAlive = true;
      let posixBusyOnce = true;
      const posixSignals: Array<NodeJS.Signals | number | undefined> = [];
      const posixKillSpy = vi.fn(
        (_pid: number, signal?: NodeJS.Signals | number) => {
          posixSignals.push(signal);
          if (signal === "SIGKILL") {
            posixAlive = false;
          }
        },
      );
      const posixClient = {
        endpoint: "/tmp/posix-attach.sock",
        kernel: {
          ping: vi.fn(() => {
            if (!posixAlive) {
              return Promise.reject(
                Object.assign(
                  Object.assign(new Error("ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                  {
                    code: "ECONNREFUSED",
                  },
                ),
              );
            }
            if (posixBusyOnce && posixSignals.length > 0) {
              posixBusyOnce = false;
              return Promise.reject(
                new KernelApiError({
                  code: "kernel.busy",
                  message: "busy",
                  httpStatus: 503,
                  detail: null,
                }),
              );
            }
            return Promise.resolve({});
          }),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;

      const posixWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state-posix",
        probeIntervalMs: 60_000,
        pollIntervalMs: 5,
        persistedKernel: {
          deviceId: "dev-expected",
          kernelBoot: "boot-1",
          kernelPid: 44556,
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/tmp/posix-attach.sock",
          createClient: () => posixClient,
          killPid: posixKillSpy,
          platform: "linux",
        },
      });

      await posixWatchdog.start();
      expect(posixWatchdog.getStatus().pid).toBe(44556);
      await posixWatchdog.stop({ timeoutMs: 25 });
      expect(posixSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(posixWatchdog.getStatus().pid).toBeNull();

      // 3. Mismatched persisted boot/deviceId refuses to inherit or kill PID
      const mismatchKill = vi.fn();
      const mismatchClient = {
        endpoint: "/tmp/mismatch-attach.sock",
        kernel: {
          ping: vi.fn(() => Promise.resolve({})),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;
      const mismatchWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state-mismatch",
        probeIntervalMs: 60_000,
        persistedKernel: {
          deviceId: "dev-expected",
          kernelBoot: "different-boot",
          kernelPid: 77777,
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/tmp/mismatch-attach.sock",
          createClient: () => mismatchClient,
          killPid: mismatchKill,
          platform: "linux",
        },
      });
      await mismatchWatchdog.start();
      expect(mismatchWatchdog.getStatus().pid).toBeNull();
      await mismatchWatchdog.stop({ timeoutMs: 50 });
      expect(mismatchKill).not.toHaveBeenCalled();

      // 4. Identity changed at stop() time OR ESRCH during killPid handled safely
      let stopTimeBoot = "boot-1";
      const changedKill = vi.fn();
      const changedClient = {
        endpoint: "/tmp/changed-attach.sock",
        kernel: {
          ping: vi.fn(() => Promise.resolve({})),
          inspect: vi.fn(() =>
            Promise.resolve({ ...sampleInfo, cursor: `${stopTimeBoot}:5` }),
          ),
        },
      } as unknown as KernelClient;
      const changedWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state-changed",
        probeIntervalMs: 60_000,
        persistedKernel: {
          deviceId: "dev-expected",
          kernelBoot: "boot-1",
          kernelPid: 88888,
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/tmp/changed-attach.sock",
          createClient: () => changedClient,
          killPid: changedKill,
          platform: "linux",
        },
      });
      await changedWatchdog.start();
      expect(changedWatchdog.getStatus().pid).toBe(88888);
      stopTimeBoot = "boot-recycled";
      await changedWatchdog.stop({ timeoutMs: 50 });
      expect(changedKill).not.toHaveBeenCalled();

      // 5. ESRCH on killPid is treated as already-exited
      let esrchPingCount = 0;
      const esrchClient = {
        endpoint: "/tmp/esrch-attach.sock",
        kernel: {
          ping: vi.fn(() => {
            esrchPingCount += 1;
            return esrchPingCount === 1
              ? Promise.resolve({})
              : Promise.reject(
                  Object.assign(new Error("ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                );
          }),
          inspect: vi.fn(() => Promise.resolve(sampleInfo)),
        },
      } as unknown as KernelClient;
      const esrchWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state-esrch",
        probeIntervalMs: 60_000,
        persistedKernel: {
          deviceId: "dev-expected",
          kernelBoot: "boot-1",
          kernelPid: 99999,
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/tmp/esrch-attach.sock",
          createClient: () => esrchClient,
          killPid: () => {
            throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          },
          platform: "linux",
        },
      });
      await esrchWatchdog.start();
      await esrchWatchdog.stop({ timeoutMs: 50 });
      expect(esrchWatchdog.getStatus().state).toBe("stopped");

      // 6. Attached kernel already unreachable at stop() time -> skips killPid cleanly
      let goneInspectCount = 0;
      const goneKill = vi.fn();
      const goneClient = {
        endpoint: "/tmp/gone-attach.sock",
        kernel: {
          ping: vi.fn(() => Promise.resolve({})),
          inspect: vi.fn(() => {
            goneInspectCount += 1;
            return goneInspectCount === 1
              ? Promise.resolve(sampleInfo)
              : Promise.reject(
                  Object.assign(new Error("ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                );
          }),
        },
      } as unknown as KernelClient;
      const goneWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state-gone",
        probeIntervalMs: 60_000,
        persistedKernel: {
          deviceId: "dev-expected",
          kernelBoot: "boot-1",
          kernelPid: 55555,
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/tmp/gone-attach.sock",
          createClient: () => goneClient,
          killPid: goneKill,
          platform: "linux",
        },
      });
      await goneWatchdog.start();
      await goneWatchdog.stop({ timeoutMs: 50 });
      expect(goneKill).not.toHaveBeenCalled();

      // 7. Non-ESRCH killPid error propagates
      const epermWatchdog = new L1KernelWatchdog({
        stateDir: "/tmp/state-eperm",
        probeIntervalMs: 60_000,
        persistedKernel: {
          deviceId: "dev-expected",
          kernelBoot: "boot-1",
          kernelPid: 66666,
        },
        deps: {
          ensureDir: () => Promise.resolve(),
          deriveEndpoint: () => "/tmp/mismatch-attach.sock",
          createClient: () => mismatchClient,
          killPid: () => {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          },
          platform: "linux",
        },
      });
      await epermWatchdog.start();
      await expect(epermWatchdog.stop({ timeoutMs: 50 })).rejects.toThrow(
        /EPERM/,
      );
    });

    it("persists per-PID l1-kernel-<pid>.pid immediately upon detached spawn and removes it on stop()", async () => {
      const workBase = path.resolve(".test-work", "l1-watchdog-pidfile");
      await mkdir(workBase, { recursive: true });
      const stateDir = await mkdtemp(path.join(workBase, "state-"));
      const pidFilePath = path.join(stateDir, formatKernelPidFilename(51515));

      try {
        const fakeChild = createFakeChild(51515);
        let pingCount = 0;
        let pidObservedBeforeHealthy: string | null = null;
        const client = {
          endpoint: "/expected/pidfile.sock",
          kernel: {
            ping: vi.fn(async () => {
              pingCount += 1;
              if (pingCount === 1) {
                throw Object.assign(new Error("not up"), {
                  code: "ECONNREFUSED",
                });
              }
              if (pingCount === 2) {
                // Verify l1-kernel.pid is already written before health check completes.
                pidObservedBeforeHealthy = (
                  await readFile(pidFilePath, "utf8")
                ).trim();
              }
              return {};
            }),
            inspect: vi.fn(() => Promise.resolve(sampleInfo)),
          },
        } as unknown as KernelClient;

        const watchdog = new L1KernelWatchdog({
          stateDir,
          probeIntervalMs: 60_000,
          pollIntervalMs: 5,
          deps: {
            resolveBinary: () => "/bin/ipab-kernel",
            deriveEndpoint: () => "/expected/pidfile.sock",
            createClient: () => client,
            spawnProcess: () => fakeChild,
            stopProcess: () => Promise.resolve(),
          },
        });

        await watchdog.start();
        expect(pidObservedBeforeHealthy).toBe("51515");
        expect((await readFile(pidFilePath, "utf8")).trim()).toBe("51515");

        await watchdog.stop({ timeoutMs: 200 });
        await expect(access(pidFilePath)).rejects.toThrow();
      } finally {
        await rm(stateDir, { recursive: true, force: true });
      }
    });

    it("stop({ detachAttached: true }) detaches supervision without signaling an attached L0 or clearing its PID binding", async () => {
      const workBase = path.resolve(".test-work", "l1-watchdog-detach");
      await mkdir(workBase, { recursive: true });
      const stateDir = await mkdtemp(path.join(workBase, "state-"));
      const pidFilePath = path.join(stateDir, formatKernelPidFilename(42424));

      try {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(pidFilePath, "42424\n", "utf8");

        const killSpy = vi.fn();
        const onShutdownFence = vi.fn();
        const pidChanges: Array<number | null> = [];
        const client = {
          endpoint: "/expected/detach.sock",
          kernel: {
            ping: vi.fn(() => Promise.resolve({})),
            inspect: vi.fn(() => Promise.resolve(sampleInfo)),
          },
        } as unknown as KernelClient;

        const watchdog = new L1KernelWatchdog({
          stateDir,
          probeIntervalMs: 60_000,
          pollIntervalMs: 5,
          persistedKernel: {
            deviceId: "dev-expected",
            kernelBoot: "boot-1",
            kernelPid: 42424,
          },
          callbacks: {
            onShutdownFence,
            onKernelPidChanged: (pid) => {
              pidChanges.push(pid);
            },
          },
          deps: {
            deriveEndpoint: () => "/expected/detach.sock",
            createClient: () => client,
            killPid: killSpy,
            platform: "linux",
          },
        });

        await watchdog.start();
        expect(watchdog.getStatus().pid).toBe(42424);
        expect(pidChanges).toEqual([42424]);

        await watchdog.stop({ detachAttached: true });
        expect(watchdog.getStatus().state).toBe("stopped");
        expect(watchdog.getStatus().shutdownFence).toBe(false);
        expect(killSpy).not.toHaveBeenCalled();
        expect(onShutdownFence).not.toHaveBeenCalled();
        expect(pidChanges).toEqual([42424]);
        expect((await readFile(pidFilePath, "utf8")).trim()).toBe("42424");
      } finally {
        await rm(stateDir, { recursive: true, force: true });
      }
    });
  },
);
