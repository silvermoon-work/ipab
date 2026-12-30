import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { EventEmitter } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { CarReader } from "@ipld/car";
import type { KernelClient, KernelInfo } from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  buildKernelArgs,
  clearKernelPidFile,
  createKernelClient,
  deriveKernelEndpoint,
  ensureKernel,
  formatKernelPidFilename,
  isKernelResponsive,
  persistKernelPidFile,
  resolveKernelStateDir,
  stopKernelProcess,
} from "../src/kernel-host.js";

function sampleKernelInfo(deviceId = "dev-1"): KernelInfo {
  return {
    cursor: "1",
    abiVersion: "2.0.0",
    implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
    deviceId,
  };
}

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stderr: PassThrough | null;
  kill: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
}

function createFakeChild(options?: {
  pid?: number;
  exitOnKill?: boolean;
  withStderr?: boolean;
}): FakeChild {
  const emitter = new EventEmitter() as FakeChild;
  emitter.pid = options?.pid ?? 42_001;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.stderr = options?.withStderr === false ? null : new PassThrough();
  emitter.unref = vi.fn();
  const exitOnKill = options?.exitOnKill ?? true;
  emitter.kill = vi.fn((signal?: NodeJS.Signals | number) => {
    if (exitOnKill || signal === "SIGKILL") {
      emitter.signalCode = typeof signal === "string" ? signal : "SIGTERM";
      queueMicrotask(() => {
        emitter.emit("exit", null, emitter.signalCode);
      });
    }
    return true;
  });
  return emitter;
}

function createFakeClient(options: {
  endpoint?: string;
  ping?: () => Promise<Record<string, never>>;
  inspect?: () => Promise<KernelInfo>;
}): KernelClient {
  return {
    endpoint: options.endpoint ?? "\\\\.\\pipe\\ipab-fake-endpoint",
    kernel: {
      ping: options.ping ?? vi.fn(() => Promise.resolve({})),
      inspect:
        options.inspect ?? vi.fn(() => Promise.resolve(sampleKernelInfo())),
    },
  } as unknown as KernelClient;
}

describe("kernel-host unit helpers", { tags: ["unit"] }, () => {
  it("resolves valid state directories and rejects empty or NUL paths", () => {
    expect(resolveKernelStateDir("./state-a")).toBe(path.resolve("./state-a"));
    expect(() => resolveKernelStateDir("")).toThrow("must not be empty");
    expect(() => resolveKernelStateDir("   ")).toThrow("must not be empty");
    expect(() => resolveKernelStateDir("bad\0dir")).toThrow("NUL");
  });

  it("builds deterministic ipab-kernel CLI arguments", () => {
    expect(buildKernelArgs({ stateDir: "./work" })).toEqual([
      "--state-dir",
      path.resolve("./work"),
    ]);
    expect(
      buildKernelArgs({
        stateDir: "./work",
        trustRoot: "./root.jwk.json",
        initTrust: true,
        nodeBin: "./node",
      }),
    ).toEqual([
      "--state-dir",
      path.resolve("./work"),
      "--trust-root",
      path.resolve("./root.jwk.json"),
      "--init-trust",
      "--node-bin",
      path.resolve("./node"),
    ]);
  });

  it(
    "derives deterministic isolated endpoints per stateDir",
    { timeout: process.platform === "win32" ? 180_000 : 10_000 },
    async () => {
      const root = await mkdtemp(
        path.join(await realpath(tmpdir()), "ipab-kernel-unit-"),
      );
      const dirA = path.join(root, "state-a");
      const dirB = path.join(root, "state-b");
      await mkdir(dirA);
      await mkdir(dirB);
      try {
        const endpointA = deriveKernelEndpoint(dirA);
        const endpointB = deriveKernelEndpoint(dirB);
        expect(endpointA).not.toBe(endpointB);

        const clientA = createKernelClient(dirA);
        expect(clientA.endpoint).toBe(endpointA);

        const winSpy = vi.fn(
          () =>
            "\\\\.\\pipe\\ipab-0123456789abcdef-0123456789abcdef0123456789abcdef",
        );
        const posixSpy = vi.fn(() => "/tmp/ipab-1000/abc.sock");
        expect(
          deriveKernelEndpoint(dirA, {
            platform: "win32",
            deriveWindows: winSpy,
            derivePosix: posixSpy,
          }),
        ).toBe(
          "\\\\.\\pipe\\ipab-0123456789abcdef-0123456789abcdef0123456789abcdef",
        );
        expect(winSpy).toHaveBeenCalledWith(path.resolve(dirA));
        expect(posixSpy).not.toHaveBeenCalled();

        expect(
          deriveKernelEndpoint(dirB, {
            platform: "linux",
            deriveWindows: winSpy,
            derivePosix: posixSpy,
          }),
        ).toBe("/tmp/ipab-1000/abc.sock");
        expect(posixSpy).toHaveBeenCalledWith(path.resolve(dirB));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

const noopAsync = (): Promise<void> => Promise.resolve();

describe("kernel-host lifecycle & error boundaries", { tags: ["mock"] }, () => {
  it("rejects a reachable kernel with an incompatible implementation version without spawning", async () => {
    const client = createFakeClient({
      endpoint: "/tmp/ipab-existing.sock",
      ping: vi.fn(() => Promise.resolve({})),
      inspect: vi.fn(() =>
        Promise.resolve({
          ...sampleKernelInfo(),
          abiVersion: "2.0.0" as const,
          implementation: { name: "ipab-kernel", version: "0.4.0-rc.2" },
        }),
      ),
    });
    const spawnProcess = vi.fn();
    await expect(
      ensureKernel({
        stateDir: "/tmp/state-existing",
        deps: {
          ensureDir: noopAsync,
          createClient: () => client,
          spawnProcess,
        },
      }),
    ).rejects.toMatchObject({ code: "KERNEL_INCOMPATIBLE" });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("attaches to an already-running kernel without spawning", async () => {
    const info = sampleKernelInfo("existing-dev");
    const client = createFakeClient({
      endpoint: "/tmp/ipab-existing.sock",
      ping: vi.fn(() => Promise.resolve({})),
      inspect: vi.fn(() => Promise.resolve(info)),
    });
    const spawnProcess = vi.fn();

    const handle = await ensureKernel({
      stateDir: "/tmp/state-existing",
      deps: {
        ensureDir: vi.fn(noopAsync),
        createClient: () => client,
        spawnProcess,
      },
    });

    expect(spawnProcess).not.toHaveBeenCalled();
    expect(handle.started).toBe(false);
    expect(handle.pid).toBeNull();
    expect(handle.endpoint).toBe("/tmp/ipab-existing.sock");
    expect(handle.info).toEqual(info);
    await expect(handle.stop()).resolves.toBeUndefined();
  });

  it("spawns managed kernel, waits for ping readiness, and stops idempotently", async () => {
    const info = sampleKernelInfo("managed-dev");
    let attempts = 0;
    const client = createFakeClient({
      endpoint: "/tmp/ipab-managed.sock",
      ping: vi.fn(() => {
        attempts += 1;
        if (attempts < 3)
          return Promise.reject(
            Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
          );
        return Promise.resolve({});
      }),
      inspect: vi.fn(() => Promise.resolve(info)),
    });
    const child = createFakeChild({ pid: 51_001 });
    const spawnCalls: Array<{
      cmd: string;
      args: readonly string[];
      opts: SpawnOptions;
    }> = [];

    const handle = await ensureKernel({
      stateDir: "/tmp/state-managed",
      mode: "managed",
      pollIntervalMs: 1,
      deps: {
        ensureDir: vi.fn(noopAsync),
        resolveBinary: () => "/opt/bin/ipab-kernel",
        createClient: () => client,
        spawnProcess: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, opts });
          return child as unknown as ChildProcess;
        },
        sleep: noopAsync,
        platform: "linux",
      },
    });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.cmd).toBe("/opt/bin/ipab-kernel");
    expect(spawnCalls[0]?.opts.detached).toBe(false);
    expect(child.unref).not.toHaveBeenCalled();
    expect(handle.started).toBe(true);
    expect(handle.pid).toBe(51_001);
    expect(handle.info).toEqual(info);

    await Promise.all([handle.stop(), handle.stop()]);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("spawns detached kernel and unrefs the child process", async () => {
    let attempts = 0;
    const client = createFakeClient({
      ping: vi.fn(() => {
        attempts += 1;
        if (attempts === 1)
          return Promise.reject(
            Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
          );
        return Promise.resolve({});
      }),
    });
    const child = createFakeChild({ pid: 52_002, withStderr: false });
    let capturedOpts: SpawnOptions | undefined;

    const handle = await ensureKernel({
      stateDir: "/tmp/state-detached",
      mode: "detached",
      binaryPath: "/custom/ipab-kernel",
      deps: {
        ensureDir: vi.fn(noopAsync),
        createClient: () => client,
        spawnProcess: (_cmd, _args, opts) => {
          capturedOpts = opts;
          return child as unknown as ChildProcess;
        },
        sleep: noopAsync,
        platform: "win32",
      },
    });

    expect(capturedOpts?.detached).toBe(true);
    expect(capturedOpts?.stdio).toBe("ignore");
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(handle.started).toBe(true);

    await handle.stop();
    expect(child.kill).toHaveBeenCalledWith();
  });

  it("attaches gracefully if spawned child exits due to concurrent launcher winning the lock", async () => {
    let pingCount = 0;
    const info = sampleKernelInfo("winner-dev");
    const client = createFakeClient({
      ping: vi.fn(() => {
        pingCount += 1;
        if (pingCount === 1)
          return Promise.reject(
            Object.assign(new Error("not ready"), { code: "ECONNREFUSED" }),
          );
        return Promise.resolve({});
      }),
      inspect: vi.fn(() => Promise.resolve(info)),
    });
    const child = createFakeChild({ pid: 53_003 });
    child.exitCode = 1;

    const handle = await ensureKernel({
      stateDir: "/tmp/state-race",
      deps: {
        ensureDir: vi.fn(noopAsync),
        resolveBinary: () => "/opt/bin/ipab-kernel",
        createClient: () => client,
        spawnProcess: () => child as unknown as ChildProcess,
        sleep: noopAsync,
      },
    });

    expect(handle.started).toBe(false);
    expect(handle.pid).toBeNull();
    expect(handle.info).toEqual(info);
  });

  it("fails with exit status and bounded stderr when kernel exits before becoming ready", async () => {
    const child = createFakeChild({ pid: 54_004 });
    let pingCalls = 0;
    const client = createFakeClient({
      ping: vi.fn(() => {
        pingCalls += 1;
        if (pingCalls === 2) {
          child.stderr?.write("x".repeat(9000));
          child.stderr?.write("extra");
          child.exitCode = 2;
        }
        return Promise.reject(
          Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
        );
      }),
    });

    await expect(
      ensureKernel({
        stateDir: "/tmp/state-crash",
        deps: {
          ensureDir: vi.fn(noopAsync),
          resolveBinary: () => "/opt/bin/ipab-kernel",
          createClient: () => client,
          spawnProcess: () => child as unknown as ChildProcess,
          sleep: noopAsync,
        },
      }),
    ).rejects.toThrow(/exit code 2.*\(truncated\)/);
  });

  it("reports signal exit when kernel is terminated by signal before ready", async () => {
    const client = createFakeClient({
      ping: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
        ),
      ),
    });
    const child = createFakeChild({ pid: 54_005 });

    await expect(
      ensureKernel({
        stateDir: "/tmp/state-sig",
        deps: {
          ensureDir: vi.fn(noopAsync),
          resolveBinary: () => "/opt/bin/ipab-kernel",
          createClient: () => client,
          spawnProcess: () => {
            child.signalCode = "SIGABRT";
            return child as unknown as ChildProcess;
          },
          sleep: noopAsync,
        },
      }),
    ).rejects.toThrow(/signal SIGABRT/);
  });

  it("surfaces spawn errors cleanly", async () => {
    const client = createFakeClient({
      ping: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
        ),
      ),
    });
    const child = createFakeChild({ pid: 55_005 });

    await expect(
      ensureKernel({
        stateDir: "/tmp/state-spawn-err",
        deps: {
          ensureDir: vi.fn(noopAsync),
          resolveBinary: () => "/missing/ipab-kernel",
          createClient: () => client,
          spawnProcess: () => {
            queueMicrotask(() => {
              child.emit(
                "error",
                Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
              );
            });
            return child as unknown as ChildProcess;
          },
          sleep: async () => {
            await Promise.resolve();
          },
        },
      }),
    ).rejects.toThrow(/Failed to spawn ipab-kernel.*ENOENT/);
  });

  it("terminates spawned child on startup timeout and inspect failure", async () => {
    const timeoutChild = createFakeChild({ pid: 56_006 });
    let timeoutPings = 0;
    const clientTimeout = createFakeClient({
      endpoint: "/tmp/ipab-timeout.sock",
      ping: vi.fn(() => {
        timeoutPings += 1;
        if (timeoutPings === 2) {
          timeoutChild.stderr?.write("booting slowly");
        }
        return Promise.reject(
          Object.assign(new Error("still booting"), { code: "ECONNREFUSED" }),
        );
      }),
    });
    let tick = 0;

    await expect(
      ensureKernel({
        stateDir: "/tmp/state-timeout",
        startupTimeoutMs: 100,
        pollIntervalMs: 50,
        deps: {
          ensureDir: vi.fn(noopAsync),
          resolveBinary: () => "/opt/bin/ipab-kernel",
          createClient: () => clientTimeout,
          spawnProcess: () => timeoutChild as unknown as ChildProcess,
          now: () => {
            tick += 60;
            return tick;
          },
          sleep: noopAsync,
          platform: "linux",
        },
      }),
    ).rejects.toThrow(/Timed out after 100ms.*booting slowly/);
    expect(timeoutChild.kill).toHaveBeenCalledWith("SIGTERM");

    let pingAttempts = 0;
    const clientInspectFail = createFakeClient({
      ping: vi.fn(() => {
        pingAttempts += 1;
        if (pingAttempts === 1)
          return Promise.reject(
            Object.assign(new Error("not up yet"), { code: "ECONNREFUSED" }),
          );
        return Promise.resolve({});
      }),
      inspect: vi.fn(() => Promise.reject(new Error("inspect failed"))),
    });
    const inspectChild = createFakeChild({ pid: 57_007 });

    await expect(
      ensureKernel({
        stateDir: "/tmp/state-inspect-fail",
        deps: {
          ensureDir: vi.fn(noopAsync),
          resolveBinary: () => "/opt/bin/ipab-kernel",
          createClient: () => clientInspectFail,
          spawnProcess: () => inspectChild as unknown as ChildProcess,
          sleep: noopAsync,
          platform: "linux",
        },
      }),
    ).rejects.toThrow("inspect failed");
    expect(inspectChild.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("validates timeout options and respects AbortSignal", async () => {
    await expect(
      ensureKernel({ stateDir: "/tmp/state-bad", startupTimeoutMs: 0 }),
    ).rejects.toThrow("startupTimeoutMs");
    await expect(
      ensureKernel({ stateDir: "/tmp/state-bad", pollIntervalMs: -1 }),
    ).rejects.toThrow("pollIntervalMs");
    await expect(
      ensureKernel({
        stateDir: "/tmp/state-bad",
        shutdownTimeoutMs: Number.NaN,
      }),
    ).rejects.toThrow("shutdownTimeoutMs");

    const preAborted = new AbortController();
    preAborted.abort("cancelled");
    await expect(
      ensureKernel({ stateDir: "/tmp/state-abort", signal: preAborted.signal }),
    ).rejects.toThrow("cancelled");

    const client = createFakeClient({});
    await expect(isKernelResponsive(client, preAborted.signal)).rejects.toThrow(
      "cancelled",
    );

    const midAbort = new AbortController();
    const abortChild = createFakeChild({ pid: 58_008 });
    let pingStep = 0;
    const abortClient = createFakeClient({
      ping: vi.fn(() => {
        pingStep += 1;
        if (pingStep === 2) {
          midAbort.abort(new Error("aborted during ping"));
        }
        return Promise.reject(
          Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
        );
      }),
    });
    await expect(
      ensureKernel({
        stateDir: "/tmp/state-mid-abort",
        signal: midAbort.signal,
        deps: {
          ensureDir: vi.fn(noopAsync),
          resolveBinary: () => "/opt/bin/ipab-kernel",
          createClient: () => abortClient,
          spawnProcess: () => abortChild as unknown as ChildProcess,
          sleep: noopAsync,
          platform: "linux",
        },
      }),
    ).rejects.toThrow("aborted during ping");
    expect(abortChild.kill).toHaveBeenCalled();

    const sleepAbortChild = createFakeChild({ pid: 58_009 });
    const sleepAbortClient = createFakeClient({
      ping: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
        ),
      ),
    });
    await expect(
      ensureKernel({
        stateDir: "/tmp/state-sleep-abort",
        deps: {
          ensureDir: vi.fn(noopAsync),
          resolveBinary: () => "/opt/bin/ipab-kernel",
          createClient: () => sleepAbortClient,
          spawnProcess: () => sleepAbortChild as unknown as ChildProcess,
          sleep: () => Promise.reject(new Error("sleep interrupted")),
          platform: "linux",
        },
      }),
    ).rejects.toThrow("sleep interrupted");
    expect(sleepAbortChild.kill).toHaveBeenCalledWith("SIGTERM");

    const fallbackAbort = new AbortController();
    const fallbackClient = createFakeClient({
      ping: vi.fn(() => {
        fallbackAbort.abort("");
        return Promise.reject(new Error("aborted"));
      }),
    });
    await expect(
      isKernelResponsive(fallbackClient, fallbackAbort.signal),
    ).rejects.toThrow("Kernel ping aborted.");
  });

  it("stopKernelProcess escalates to SIGKILL when child ignores SIGTERM and skips exited or unspawned child", async () => {
    const alreadyExited = createFakeChild({ pid: 59_001 });
    alreadyExited.exitCode = 0;
    await stopKernelProcess(alreadyExited as unknown as ChildProcess);
    expect(alreadyExited.kill).not.toHaveBeenCalled();

    const unspawned = createFakeChild({ pid: 59_003 });
    (unspawned as { pid: number | undefined }).pid = undefined;
    await stopKernelProcess(unspawned as unknown as ChildProcess);
    expect(unspawned.kill).not.toHaveBeenCalled();

    const stubborn = createFakeChild({ pid: 59_002, exitOnKill: false });
    await stopKernelProcess(stubborn as unknown as ChildProcess, {
      timeoutMs: 15,
      platform: "linux",
    });
    expect(stubborn.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(stubborn.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
  });

  it("clears own per-PID file on detached early exit without deleting another live kernel PID", async () => {
    const root = await mkdtemp(
      path.join(await realpath(tmpdir()), "ipab-kernel-pidfile-"),
    );
    const stateDirEarlyExit = path.join(root, "early-exit");
    const stateDirTakeover = path.join(root, "takeover");
    const stateDirDirect = path.join(root, "direct");
    await mkdir(stateDirEarlyExit, { recursive: true });
    await mkdir(stateDirTakeover, { recursive: true });
    await mkdir(stateDirDirect, { recursive: true });

    try {
      // 1) Detached child exits before ready: its own l1-kernel-<pid>.pid must not remain.
      const crashingChild = createFakeChild({ pid: 61_001, withStderr: false });
      let crashPing = 0;
      const crashClient = createFakeClient({
        ping: vi.fn(() => {
          crashPing += 1;
          if (crashPing === 2) {
            crashingChild.exitCode = 1;
          }
          return Promise.reject(
            Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
          );
        }),
      });

      await expect(
        ensureKernel({
          stateDir: stateDirEarlyExit,
          mode: "detached",
          binaryPath: "/opt/bin/ipab-kernel",
          deps: {
            createClient: () => crashClient,
            spawnProcess: () => crashingChild as unknown as ChildProcess,
            sleep: noopAsync,
          },
        }),
      ).rejects.toThrow(/exited before becoming ready/);

      await expect(
        access(path.join(stateDirEarlyExit, formatKernelPidFilename(61_001))),
      ).rejects.toThrow(/ENOENT/);

      // 2) Detached child exits because another live kernel won and wrote its own per-PID file:
      // ensureKernel attaches, deletes only loser's l1-kernel-61002.pid, and preserves winner's l1-kernel-61999.pid.
      const losingChild = createFakeChild({ pid: 61_002, withStderr: false });
      const winnerPid = 61_999;
      const loserPidPath = path.join(
        stateDirTakeover,
        formatKernelPidFilename(61_002),
      );
      const winnerPidPath = path.join(
        stateDirTakeover,
        formatKernelPidFilename(winnerPid),
      );
      const winnerInfo = sampleKernelInfo("winner-live");
      let racePing = 0;
      const raceClient = createFakeClient({
        ping: vi.fn(async () => {
          racePing += 1;
          if (racePing === 1) {
            throw Object.assign(new Error("not ready yet"), {
              code: "ECONNREFUSED",
            });
          }
          if (racePing === 2) {
            await writeFile(winnerPidPath, `${String(winnerPid)}\n`, "utf8");
            losingChild.exitCode = 1;
            throw new Error("loser lost lock");
          }
          return {};
        }),
        inspect: vi.fn(() => Promise.resolve(winnerInfo)),
      });

      const attached = await ensureKernel({
        stateDir: stateDirTakeover,
        mode: "detached",
        binaryPath: "/opt/bin/ipab-kernel",
        deps: {
          createClient: () => raceClient,
          spawnProcess: () => losingChild as unknown as ChildProcess,
          sleep: noopAsync,
        },
      });
      expect(attached.started).toBe(false);
      expect(attached.info).toEqual(winnerInfo);
      await expect(access(loserPidPath)).rejects.toThrow(/ENOENT/);
      expect((await readFile(winnerPidPath, "utf8")).trim()).toBe(
        String(winnerPid),
      );

      // 3) Direct persistKernelPidFile / clearKernelPidFile contract:
      // preserves foreign PID file, ignores invalid PIDs, removes exact own PID file.
      const directPidPath = path.join(
        stateDirDirect,
        formatKernelPidFilename(62_000),
      );
      persistKernelPidFile(stateDirDirect, 62_000);
      persistKernelPidFile(stateDirDirect, -5);
      clearKernelPidFile(stateDirDirect, 62_001);
      clearKernelPidFile(stateDirDirect, -1);
      expect((await readFile(directPidPath, "utf8")).trim()).toBe("62000");

      clearKernelPidFile(stateDirDirect, 62_000);
      await expect(access(directPidPath)).rejects.toThrow(/ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("isolates concurrent multi-process per-PID files without locks or cross-deletion", async () => {
    const root = await mkdtemp(
      path.join(await realpath(tmpdir()), "ipab-kernel-pid-concurrent-"),
    );
    const stateDir = path.join(root, "state");
    await mkdir(stateDir, { recursive: true });

    try {
      const pidA = 63_001;
      const pidB = 63_002;
      const pidAPath = path.join(stateDir, formatKernelPidFilename(pidA));
      const pidBPath = path.join(stateDir, formatKernelPidFilename(pidB));

      persistKernelPidFile(stateDir, pidA);

      // Spawn a concurrent process writing and holding its own per-PID file while
      // this process removes pidA's file. Neither blocks nor interferes with the other.
      const helperScript = `
        const fs = require("node:fs");
        const path = require("node:path");
        const [dir, pid] = process.argv.slice(1);
        const target = path.join(dir, "l1-kernel-" + pid + ".pid");
        const tmp = target + ".tmp";
        fs.writeFileSync(tmp, pid + "\\n", "utf8");
        fs.renameSync(tmp, target);
        process.stdout.write("WRITTEN\\n");
      `;
      const helper = spawn(
        process.execPath,
        ["-e", helperScript, stateDir, String(pidB)],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      await new Promise<void>((resolve, reject) => {
        let out = "";
        helper.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("WRITTEN")) {
            resolve();
          }
        });
        helper.once("error", reject);
        helper.once("exit", (code) => {
          if (!out.includes("WRITTEN")) {
            reject(
              new Error(`PID helper exited early with code ${String(code)}`),
            );
          }
        });
      });

      clearKernelPidFile(stateDir, pidA);

      await new Promise<void>((resolve) => {
        if (helper.exitCode !== null) {
          resolve();
          return;
        }
        helper.once("exit", () => {
          resolve();
        });
      });

      await expect(access(pidAPath)).rejects.toThrow(/ENOENT/);
      expect((await readFile(pidBPath, "utf8")).trim()).toBe(String(pidB));

      // Verify lock-free invariant: no .lock file is ever created.
      const remainingEntries = await readdir(stateDir);
      expect(remainingEntries).toEqual([formatKernelPidFilename(pidB)]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe(
  "kernel-host real ipab-kernel multi-instance e2e",
  { tags: ["release-e2e"] },
  () => {
    it(
      "spawns two isolated ipab-kernel instances, verifies ping/inspect, and releases locks on stop",
      { timeout: 30_000 },
      async () => {
        const root = await mkdtemp(
          path.join(await realpath(tmpdir()), "ipab-kernel-e2e-"),
        );
        const stateDirA = path.join(root, "state-a");
        const stateDirB = path.join(root, "state-b");

        let handleA: Awaited<ReturnType<typeof ensureKernel>> | null = null;
        let handleB: Awaited<ReturnType<typeof ensureKernel>> | null = null;
        let handleARestarted: Awaited<ReturnType<typeof ensureKernel>> | null =
          null;

        try {
          [handleA, handleB] = await Promise.all([
            ensureKernel({ stateDir: stateDirA, mode: "managed" }),
            ensureKernel({ stateDir: stateDirB, mode: "managed" }),
          ]);

          expect(handleA.started).toBe(true);
          expect(handleB.started).toBe(true);
          expect(handleA.pid).not.toBeNull();
          expect(handleB.pid).not.toBeNull();
          expect(handleA.pid).not.toBe(handleB.pid);
          expect(handleA.endpoint).not.toBe(handleB.endpoint);

          expect(handleA.info.abiVersion).toBe("2.0.0");
          expect(handleB.info.abiVersion).toBe("2.0.0");
          expect(handleA.info.implementation.version).toBe("0.4.0-rc.1");
          expect(handleB.info.implementation.version).toBe(
            handleA.info.implementation.version,
          );
          expect(handleA.info.deviceId).not.toBe(handleB.info.deviceId);

          await expect(handleA.client.kernel.ping()).resolves.toEqual({});
          await expect(handleB.client.kernel.ping()).resolves.toEqual({});

          const clientA = handleA.client;
          const upload = (value: string) =>
            clientA.uploadFile(
              Readable.from([Buffer.from(value)], { objectMode: false }),
            );
          const { cid } = await upload("private preflight leaf");
          const { cid: siblingCid } = await upload("unrelated sibling");
          const bind = {
            kind: "bind",
            path: "/dir/leaf",
            cid,
            expect: { kind: "absent" },
          } as const;
          await expect(
            handleB.client.content.probe({ cids: [cid] }),
          ).resolves.toMatchObject({ states: ["missing"] });
          await expect(
            handleB.client.content.commit({
              rootId: "main",
              expectedHead: (
                await handleB.client.root.inspect({ rootId: "main" })
              ).headCid,
              changes: [bind],
            }),
          ).rejects.toThrow(/^content\./);
          const initial = await handleA.client.content.commit({
            rootId: "main",
            expectedHead: (
              await handleA.client.root.inspect({ rootId: "main" })
            ).headCid,
            changes: [bind, { ...bind, path: "/sibling", cid: siblingCid }],
          });
          const directory = await handleA.client.content.inspect({
            target: { cid: initial.headCid, path: "/dir" },
          });
          const car = await handleA.client.downloadCar({
            target: { cid: directory.cid, path: "/" },
          });
          const archive = await CarReader.fromIterable(car.stream);
          expect((await archive.getRoots()).map(String)).toEqual([
            directory.cid,
          ]);
          const dagNodes: string[] = [];
          const rawBodies: string[] = [];
          for await (const block of archive.blocks()) {
            if (block.cid.code === 0x55) {
              rawBodies.push(Buffer.from(block.bytes).toString("utf8"));
            } else {
              dagNodes.push(String(block.cid));
            }
          }
          expect(dagNodes.sort()).toEqual([directory.cid, cid].sort());
          expect(rawBodies).toEqual(["private preflight leaf"]);
          await handleA.client.content.commit({
            rootId: "main",
            expectedHead: initial.headCid,
            changes: [
              {
                kind: "remove",
                path: bind.path,
                expect: { kind: "equal", cid },
              },
              { ...bind, path: "/moved" },
            ],
          });
          await expect(
            handleA.client.content.inspect({
              target: { rootId: "main", path: "/moved" },
            }),
          ).resolves.toMatchObject({ cid });
          await expect(
            handleA.client.content.inspect({
              target: { rootId: "main", path: bind.path },
            }),
          ).rejects.toMatchObject({ code: "content.notFound" });

          // Re-entering ensureKernel on stateDirA attaches to the live instance
          const attachedA = await ensureKernel({ stateDir: stateDirA });
          expect(attachedA.started).toBe(false);
          expect(attachedA.pid).toBeNull();
          expect(attachedA.endpoint).toBe(handleA.endpoint);
          expect(attachedA.info.deviceId).toBe(handleA.info.deviceId);

          // Stopping A does not disturb B
          await handleA.stop();
          expect(await isKernelResponsive(handleA.client)).toBe(false);
          expect(await isKernelResponsive(handleB.client)).toBe(true);
          const infoB = await handleB.client.kernel.inspect();
          expect(infoB.deviceId).toBe(handleB.info.deviceId);

          // Re-starting on stateDirA proves the stateDir lock was cleanly released
          handleARestarted = await ensureKernel({
            stateDir: stateDirA,
            mode: "managed",
          });
          expect(handleARestarted.started).toBe(true);
          expect(handleARestarted.info.deviceId).toBe(handleA.info.deviceId);
          await expect(
            handleARestarted.client.content.inspect({
              target: { cid: initial.headCid, path: bind.path },
            }),
          ).resolves.toMatchObject({ cid });
        } finally {
          await handleARestarted?.stop();
          await handleA?.stop();
          await handleB?.stop();
          await rm(root, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );
  },
);
