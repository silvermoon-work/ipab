import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import {
  closeSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveKernelBinaryPath } from "@ipab/kernel";
import {
  KernelClient,
  deriveEndpoint,
  type CallOptions,
  type KernelInfo,
} from "@ipab/kernel-client";

export type KernelHostMode = "managed" | "detached";

export interface KernelProcessArgsOptions {
  stateDir: string;
  trustRoot?: string | undefined;
  initTrust?: boolean | undefined;
  nodeBin?: string | undefined;
}

export interface KernelHostDeps {
  ensureDir?: (dir: string) => Promise<void>;
  resolveBinary?: (env: NodeJS.ProcessEnv) => string;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
  createClient?: (stateDir: string) => KernelClient;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  platform?: NodeJS.Platform;
}

export interface EnsureKernelOptions extends KernelProcessArgsOptions {
  mode?: KernelHostMode;
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
  shutdownTimeoutMs?: number;
  signal?: AbortSignal;
  deps?: KernelHostDeps;
}

export interface StopKernelOptions {
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

export interface KernelHandle {
  readonly client: KernelClient;
  readonly info: KernelInfo;
  readonly stateDir: string;
  readonly endpoint: string;
  readonly started: boolean;
  readonly pid: number | null;
  stop: (options?: { timeoutMs?: number }) => Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_STDERR_BYTES = 8 * 1024;

function toError(cause: unknown, fallbackMessage: string): Error {
  if (cause instanceof Error) return cause;
  if (typeof cause === "string" && cause.length > 0) return new Error(cause);
  return new Error(fallbackMessage);
}

function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number.`);
  }
}

export const L1_KERNEL_PID_FILENAME = "l1-kernel.pid";
export const L1_KERNEL_PID_LOCK_FILENAME = "l1-kernel.pid.lock";

const DEFAULT_PID_LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_PID_LOCK_STALE_MS = 5_000;
const DEFAULT_PID_LOCK_RETRY_MS = 10;
const PID_LOCK_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export interface KernelPidLockOptions {
  lockTimeoutMs?: number;
  staleLockMs?: number;
  retryIntervalMs?: number;
}

function sleepSync(ms: number): void {
  if (ms > 0) {
    Atomics.wait(PID_LOCK_SLEEP_ARRAY, 0, 0, ms);
  }
}

export function resolveKernelStateDir(stateDir: string): string {
  if (stateDir.trim().length === 0) {
    throw new Error("State directory path must not be empty.");
  }
  if (stateDir.includes("\0")) {
    throw new Error("State directory path must not contain NUL bytes.");
  }
  return path.resolve(stateDir);
}

function withKernelPidFileLock(
  resolvedStateDir: string,
  fn: () => void,
  options?: KernelPidLockOptions,
): boolean {
  const lockPath = path.join(resolvedStateDir, L1_KERNEL_PID_LOCK_FILENAME);
  const lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_PID_LOCK_TIMEOUT_MS;
  const staleLockMs = options?.staleLockMs ?? DEFAULT_PID_LOCK_STALE_MS;
  const retryIntervalMs = options?.retryIntervalMs ?? DEFAULT_PID_LOCK_RETRY_MS;
  const deadline = Date.now() + Math.max(0, lockTimeoutMs);

  for (;;) {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        // Best-effort: unit tests may inject a virtual ensureDir without a real directory.
        return false;
      }

      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs >= staleLockMs) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock disappeared between EEXIST and statSync; retry immediately.
        continue;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return false;
      }
      sleepSync(Math.min(retryIntervalMs, remainingMs));
      continue;
    }

    try {
      closeSync(fd);
    } catch {
      // Best-effort close before running critical section.
    }

    try {
      fn();
      return true;
    } catch {
      // Best-effort when pid file is absent or directory is virtual.
      return false;
    } finally {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // Best-effort lock release.
      }
    }
  }
}

export function persistKernelPidFile(
  stateDir: string,
  pid: number | undefined,
  options?: KernelPidLockOptions,
): void {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return;
  }
  const resolvedStateDir = resolveKernelStateDir(stateDir);
  withKernelPidFileLock(
    resolvedStateDir,
    () => {
      writeFileSync(
        path.join(resolvedStateDir, L1_KERNEL_PID_FILENAME),
        `${String(pid)}\n`,
        "utf8",
      );
    },
    options,
  );
}

export function clearKernelPidFile(
  stateDir: string,
  expectedPid?: number,
  options?: KernelPidLockOptions,
): void {
  if (
    expectedPid !== undefined &&
    (!Number.isInteger(expectedPid) || expectedPid <= 0)
  ) {
    return;
  }
  const resolvedStateDir = resolveKernelStateDir(stateDir);
  withKernelPidFileLock(
    resolvedStateDir,
    () => {
      const pidPath = path.join(resolvedStateDir, L1_KERNEL_PID_FILENAME);
      if (expectedPid !== undefined) {
        const raw = readFileSync(pidPath, "utf8").trim();
        if (!/^\d+$/.test(raw) || Number.parseInt(raw, 10) !== expectedPid) {
          return;
        }
      }
      rmSync(pidPath, {
        force: true,
      });
    },
    options,
  );
}

export function buildKernelArgs(options: KernelProcessArgsOptions): string[] {
  const args = ["--state-dir", resolveKernelStateDir(options.stateDir)];
  if (options.trustRoot !== undefined) {
    args.push("--trust-root", path.resolve(options.trustRoot));
  }
  if (options.initTrust === true) {
    args.push("--init-trust");
  }
  if (options.nodeBin !== undefined) {
    args.push("--node-bin", path.resolve(options.nodeBin));
  }
  return args;
}

export function deriveKernelEndpoint(stateDir: string): string {
  return deriveEndpoint(resolveKernelStateDir(stateDir));
}

export function createKernelClient(stateDir: string): KernelClient {
  return new KernelClient({ stateDir: resolveKernelStateDir(stateDir) });
}

export async function isKernelResponsive(
  client: Pick<KernelClient, "kernel">,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    throw toError(signal.reason, "Kernel ping aborted.");
  }
  try {
    await client.kernel.ping(signal ? { signal } : undefined);
    return true;
  } catch {
    if (signal?.aborted) {
      throw toError(signal.reason, "Kernel ping aborted.");
    }
    return false;
  }
}

export async function stopKernelProcess(
  child: ChildProcess,
  options: StopKernelOptions = {},
): Promise<void> {
  if (
    child.pid === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  ) {
    return;
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  assertPositiveFinite(timeoutMs, "shutdownTimeoutMs");
  const platform = options.platform ?? process.platform;

  if (typeof child.ref === "function") {
    child.ref();
  }

  const exited = new Promise<void>((resolve) => {
    const onDone = (): void => {
      child.off("exit", onDone);
      child.off("error", onDone);
      resolve();
    };
    child.once("exit", onDone);
    child.once("error", onDone);
  });

  if (platform === "win32") {
    child.kill();
  } else {
    child.kill("SIGTERM");
  }

  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, timeoutMs);
  timer.unref();

  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

async function defaultEnsureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await delay(ms, undefined, signal ? { signal } : undefined);
}

function attachStderrCollector(child: ChildProcess): () => string {
  const chunks: Buffer[] = [];
  let collected = 0;
  let truncated = false;
  child.stderr?.on("data", (chunk: Buffer | string) => {
    if (collected >= MAX_STDERR_BYTES) {
      truncated = true;
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    const remaining = MAX_STDERR_BYTES - collected;
    if (buf.length > remaining) {
      chunks.push(buf.subarray(0, remaining));
      collected = MAX_STDERR_BYTES;
      truncated = true;
    } else {
      chunks.push(buf);
      collected += buf.length;
    }
  });
  return () => {
    const text = Buffer.concat(chunks, collected).toString("utf8").trim();
    if (!text) return "";
    return truncated ? `${text} (truncated)` : text;
  };
}

export async function ensureKernel(
  options: EnsureKernelOptions,
): Promise<KernelHandle> {
  const stateDir = resolveKernelStateDir(options.stateDir);
  const mode: KernelHostMode = options.mode ?? "managed";
  const startupTimeoutMs =
    options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const defaultShutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  assertPositiveFinite(startupTimeoutMs, "startupTimeoutMs");
  assertPositiveFinite(pollIntervalMs, "pollIntervalMs");
  assertPositiveFinite(defaultShutdownTimeoutMs, "shutdownTimeoutMs");

  const signal = options.signal;
  if (signal?.aborted) {
    throw toError(signal.reason, "ensureKernel aborted.");
  }

  const ensureDir = options.deps?.ensureDir ?? defaultEnsureDir;
  const resolveBinary =
    options.deps?.resolveBinary ?? ((env) => resolveKernelBinaryPath({ env }));
  const spawnProcess =
    options.deps?.spawnProcess ??
    ((command, args, spawnOptions) => spawn(command, [...args], spawnOptions));
  const createClient = options.deps?.createClient ?? createKernelClient;
  const sleep = options.deps?.sleep ?? defaultSleep;
  const now = options.deps?.now ?? Date.now;
  const platform = options.deps?.platform ?? process.platform;

  await ensureDir(stateDir);
  const client = createClient(stateDir);
  const callOptions: CallOptions | undefined = signal ? { signal } : undefined;

  if (await isKernelResponsive(client, signal)) {
    const info = await client.kernel.inspect(callOptions);
    return {
      client,
      info,
      stateDir,
      endpoint: client.endpoint,
      started: false,
      pid: null,
      stop: async () => {},
    };
  }

  const env = options.env ?? process.env;
  const binaryPath = options.binaryPath ?? resolveBinary(env);
  const args = buildKernelArgs({
    stateDir,
    trustRoot: options.trustRoot,
    initTrust: options.initTrust,
    nodeBin: options.nodeBin,
  });

  const spawnOptions: SpawnOptions =
    mode === "detached"
      ? {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env,
        }
      : {
          detached: false,
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
          env,
        };

  const child = spawnProcess(binaryPath, args, spawnOptions);
  if (mode === "detached") {
    child.unref();
    persistKernelPidFile(stateDir, child.pid);
  }

  const readStderr = attachStderrCollector(child);
  const spawnState: { error: Error | null } = { error: null };
  child.once("error", (err) => {
    spawnState.error = err;
  });

  const clearOwnPidFile = (): void => {
    if (mode === "detached" && child.pid !== undefined) {
      clearKernelPidFile(stateDir, child.pid);
    }
  };

  let stopPromise: Promise<void> | null = null;
  const stopChild = (stopOpts?: { timeoutMs?: number }): Promise<void> => {
    stopPromise ??= stopKernelProcess(child, {
      timeoutMs: stopOpts?.timeoutMs ?? defaultShutdownTimeoutMs,
      platform,
    }).finally(() => {
      clearOwnPidFile();
    });
    return stopPromise;
  };

  const deadline = now() + startupTimeoutMs;
  let lastPingError: unknown;
  let ready = false;

  while (now() < deadline) {
    if (spawnState.error !== null) {
      clearOwnPidFile();
      throw new Error(
        `Failed to spawn ipab-kernel (${binaryPath}): ${spawnState.error.message}`,
      );
    }
    if (signal?.aborted) {
      await stopChild();
      throw toError(signal.reason, "ensureKernel aborted while waiting.");
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      clearOwnPidFile();
      if (await isKernelResponsive(client, signal)) {
        const info = await client.kernel.inspect(callOptions);
        return {
          client,
          info,
          stateDir,
          endpoint: client.endpoint,
          started: false,
          pid: null,
          stop: async () => {},
        };
      }
      const stderrText = readStderr();
      const status =
        child.exitCode !== null
          ? `exit code ${String(child.exitCode)}`
          : `signal ${String(child.signalCode)}`;
      const suffix = stderrText ? `: ${stderrText}` : "";
      throw new Error(
        `ipab-kernel exited before becoming ready (${status})${suffix}`,
      );
    }

    try {
      await client.kernel.ping(callOptions);
      ready = true;
      break;
    } catch (err) {
      lastPingError = err;
      if (signal?.aborted) {
        await stopChild();
        throw toError(signal.reason, "ensureKernel aborted while waiting.");
      }
    }

    const remaining = deadline - now();
    if (remaining <= 0) break;
    try {
      await sleep(Math.min(pollIntervalMs, remaining), signal);
    } catch (err) {
      await stopChild();
      throw toError(err, "ensureKernel aborted during startup wait.");
    }
  }

  if (!ready) {
    await stopChild();
    const stderrText = readStderr();
    const pingDetail =
      lastPingError instanceof Error ? lastPingError.message : "no response";
    const stderrSuffix = stderrText ? ` (stderr: ${stderrText})` : "";
    throw new Error(
      `Timed out after ${String(startupTimeoutMs)}ms waiting for ipab-kernel at ${client.endpoint}: ${pingDetail}${stderrSuffix}`,
    );
  }

  let info: KernelInfo;
  try {
    info = await client.kernel.inspect(callOptions);
  } catch (err) {
    await stopChild();
    throw err;
  }

  return {
    client,
    info,
    stateDir,
    endpoint: client.endpoint,
    started: true,
    pid: child.pid ?? null,
    stop: stopChild,
  };
}
