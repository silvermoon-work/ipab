import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { resolveKernelBinaryPath } from "@ipab/kernel";
import {
  KernelApiError,
  type KernelClient,
  type KernelInfo,
} from "@ipab/kernel-client";
import {
  buildKernelArgs,
  createKernelClient,
  deriveKernelEndpoint,
  resolveKernelStateDir,
  stopKernelProcess,
  type KernelProcessArgsOptions,
} from "./kernel-host.js";

export type KernelHealthProbeResult =
  | { readonly state: "healthy" }
  | { readonly state: "busy"; readonly message: string }
  | { readonly state: "disconnected"; readonly error: Error }
  | {
      readonly state: "exited";
      readonly exitCode: number | null;
      readonly signalCode: NodeJS.Signals | null;
    };

export type WatchdogLifecycleState =
  | "idle"
  | "starting"
  | "healthy"
  | "busy"
  | "restarting"
  | "stopping"
  | "stopped";

export interface L1WatchdogCallbacks {
  readonly onHealthy?: (info: KernelInfo) => void;
  readonly onBusy?: (message: string) => void;
  readonly onDisconnected?: (error: Error, consecutiveFailures: number) => void;
  readonly onExited?: (
    exitCode: number | null,
    signalCode: NodeJS.Signals | null,
  ) => void;
  readonly onRestarting?: (attempt: number, backoffMs: number) => void;
  readonly onShutdownFence?: () => void | Promise<void>;
}

export interface L1WatchdogDeps {
  readonly ensureDir?: (dir: string) => Promise<void>;
  readonly resolveBinary?: (env: NodeJS.ProcessEnv) => string;
  readonly spawnProcess?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
  readonly createClient?: (stateDir: string) => KernelClient;
  readonly deriveEndpoint?: (stateDir: string) => string;
  readonly stopProcess?: (
    child: ChildProcess,
    options?: { timeoutMs?: number; platform?: NodeJS.Platform },
  ) => Promise<void>;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

export interface L1WatchdogOptions extends KernelProcessArgsOptions {
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedDeviceId?: string;
  readonly startupTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly probeIntervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly disconnectThreshold?: number;
  readonly shutdownTimeoutMs?: number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly backoffMultiplier?: number;
  readonly healthyResetMs?: number;
  readonly callbacks?: L1WatchdogCallbacks;
  readonly deps?: L1WatchdogDeps;
}

export interface L1WatchdogStatus {
  readonly state: WatchdogLifecycleState;
  readonly stateDir: string;
  readonly endpoint: string | null;
  readonly pid: number | null;
  readonly info: KernelInfo | null;
  readonly restartCount: number;
  readonly shutdownFence: boolean;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_PROBE_INTERVAL_MS = 2_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_DISCONNECT_THRESHOLD = 3;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_INITIAL_BACKOFF_MS = 200;
const DEFAULT_MAX_BACKOFF_MS = 10_000;
const DEFAULT_BACKOFF_MULTIPLIER = 2;
const DEFAULT_HEALTHY_RESET_MS = 30_000;

function toError(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  return new Error(typeof cause === "string" ? cause : String(cause));
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await delay(ms, undefined, signal ? { signal } : undefined);
}

/**
 * Probe L0 kernel health, strictly distinguishing:
 * - `exited`: managed child process has exited
 * - `busy`: L0 responded with `kernel.busy` (alive and loaded — do NOT kill/restart)
 * - `healthy`: L0 responded to `kernel.ping`
 * - `disconnected`: transport failure or timeout
 */
export async function probeKernelHealth(
  client: Pick<KernelClient, "kernel">,
  child: ChildProcess | null,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<KernelHealthProbeResult> {
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return {
      state: "exited",
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  try {
    await client.kernel.ping({ signal: combinedSignal });
    return { state: "healthy" };
  } catch (err) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return {
        state: "exited",
        exitCode: child.exitCode,
        signalCode: child.signalCode,
      };
    }
    if (err instanceof KernelApiError && err.code === "kernel.busy") {
      return { state: "busy", message: err.message };
    }
    return { state: "disconnected", error: toError(err) };
  }
}

/**
 * Compute independent exponential backoff delay for L0 kernel restarts.
 */
export function computeRestartBackoffMs(
  attempt: number,
  options: {
    initialBackoffMs?: number;
    maxBackoffMs?: number;
    backoffMultiplier?: number;
  } = {},
): number {
  const initial = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const max = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const multiplier = options.backoffMultiplier ?? DEFAULT_BACKOFF_MULTIPLIER;
  const exponent = Math.max(0, attempt - 1);
  return Math.min(max, Math.round(initial * multiplier ** exponent));
}

/**
 * L1 watchdog supervising the L0 `ipab-kernel` process for a single `stateDir`.
 * - Enforces deterministic endpoint ownership & optional `deviceId` verification.
 * - Distinguishes `busy` vs `disconnected` vs real process exit.
 * - Always confirms old L0 exit before restarting on an independent backoff schedule.
 * - Supports orderly shutdown via shutdown fence + OS termination (no `kernel.shutdown` RPC).
 */
export class L1KernelWatchdog {
  readonly stateDir: string;
  private readonly options: L1WatchdogOptions;
  private readonly ensureDir: (dir: string) => Promise<void>;
  private readonly resolveBinary: (env: NodeJS.ProcessEnv) => string;
  private readonly spawnProcess: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
  private readonly createClient: (stateDir: string) => KernelClient;
  private readonly deriveEndpointFn: (stateDir: string) => string;
  private readonly stopProcess: (
    child: ChildProcess,
    options?: { timeoutMs?: number; platform?: NodeJS.Platform },
  ) => Promise<void>;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;

  private state: WatchdogLifecycleState = "idle";
  private client: KernelClient | null = null;
  private child: ChildProcess | null = null;
  private info: KernelInfo | null = null;
  private endpoint: string | null = null;
  private shutdownFence = false;
  private restartCount = 0;
  private consecutiveRestarts = 0;
  private healthySinceMs: number | null = null;
  private loopAbort: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(options: L1WatchdogOptions) {
    this.options = options;
    this.stateDir = resolveKernelStateDir(options.stateDir);
    this.ensureDir =
      options.deps?.ensureDir ??
      (async (dir) => {
        await mkdir(dir, { recursive: true });
      });
    this.resolveBinary =
      options.deps?.resolveBinary ??
      ((env) => resolveKernelBinaryPath({ env }));
    this.spawnProcess =
      options.deps?.spawnProcess ??
      ((command, args, spawnOpts) => spawn(command, [...args], spawnOpts));
    this.createClient = options.deps?.createClient ?? createKernelClient;
    this.deriveEndpointFn =
      options.deps?.deriveEndpoint ?? deriveKernelEndpoint;
    this.stopProcess = options.deps?.stopProcess ?? stopKernelProcess;
    this.sleep = options.deps?.sleep ?? defaultSleep;
    this.now = options.deps?.now ?? Date.now;
    this.platform = options.deps?.platform ?? process.platform;
  }

  getClient(): KernelClient {
    if (!this.client) {
      throw new Error("L1KernelWatchdog has not been started.");
    }
    return this.client;
  }

  getStatus(): L1WatchdogStatus {
    return {
      state: this.state,
      stateDir: this.stateDir,
      endpoint: this.endpoint,
      pid: this.child?.pid ?? null,
      info: this.info,
      restartCount: this.restartCount,
      shutdownFence: this.shutdownFence,
    };
  }

  /**
   * Verify endpoint ownership and start (or attach to) L0 `ipab-kernel`, then begin supervision.
   */
  async start(signal?: AbortSignal): Promise<KernelInfo> {
    if (this.state !== "idle" && this.state !== "stopped") {
      throw new Error(
        `Cannot start L1KernelWatchdog from state "${this.state}".`,
      );
    }
    this.shutdownFence = false;
    this.state = "starting";

    await this.ensureDir(this.stateDir);
    const expectedEndpoint = this.deriveEndpointFn(this.stateDir);
    const client = this.createClient(this.stateDir);
    if (client.endpoint !== expectedEndpoint) {
      this.state = "stopped";
      throw new Error(
        `Endpoint ownership mismatch: client endpoint "${client.endpoint}" does not match expected "${expectedEndpoint}".`,
      );
    }

    this.client = client;
    this.endpoint = expectedEndpoint;

    const info = await this.launchOrAttachKernel(signal);
    this.info = info;
    this.state = "healthy";
    this.healthySinceMs = this.now();
    this.options.callbacks?.onHealthy?.(info);

    this.loopAbort = new AbortController();
    this.loopPromise = this.runSupervisionLoop(this.loopAbort.signal);
    return info;
  }

  /**
   * Engage the shutdown fence, stop the supervision loop, and terminate managed L0 cleanly via OS signal.
   */
  async stop(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.state === "idle" || this.state === "stopped") {
      this.shutdownFence = true;
      return;
    }
    this.shutdownFence = true;
    this.state = "stopping";
    await this.options.callbacks?.onShutdownFence?.();

    this.loopAbort?.abort();
    if (this.loopPromise) {
      try {
        await this.loopPromise;
      } catch {
        // Loop cancellation is expected during stop().
      }
      this.loopPromise = null;
    }
    this.loopAbort = null;

    if (this.child) {
      const target = this.child;
      this.child = null;
      await this.stopProcess(target, {
        timeoutMs:
          options.timeoutMs ??
          this.options.shutdownTimeoutMs ??
          DEFAULT_SHUTDOWN_TIMEOUT_MS,
        platform: this.platform,
      });
    }

    this.state = "stopped";
  }

  private async verifyIdentity(
    client: KernelClient,
    signal?: AbortSignal,
  ): Promise<KernelInfo> {
    const info = await client.kernel.inspect(signal ? { signal } : undefined);
    if (
      this.options.expectedDeviceId !== undefined &&
      info.deviceId !== this.options.expectedDeviceId
    ) {
      throw new Error(
        `Kernel endpoint deviceId mismatch: expected "${this.options.expectedDeviceId}", got "${info.deviceId}".`,
      );
    }
    return info;
  }

  private async launchOrAttachKernel(
    signal?: AbortSignal,
  ): Promise<KernelInfo> {
    const client = this.client!;
    const initialProbe = await probeKernelHealth(client, null, {
      timeoutMs: this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    if (initialProbe.state === "healthy") {
      return this.verifyIdentity(client, signal);
    }

    return this.spawnAndWaitForReady(signal);
  }

  private async spawnAndWaitForReady(
    signal?: AbortSignal,
  ): Promise<KernelInfo> {
    const client = this.client!;
    const env = this.options.env ?? process.env;
    const binaryPath = this.options.binaryPath ?? this.resolveBinary(env);
    const args = buildKernelArgs({
      stateDir: this.stateDir,
      trustRoot: this.options.trustRoot,
      initTrust: this.options.initTrust,
      nodeBin: this.options.nodeBin,
    });

    const child = this.spawnProcess(binaryPath, args, {
      detached: false,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env,
    });
    this.child = child;

    const spawnState: { error: Error | null } = { error: null };
    child.once("error", (err) => {
      spawnState.error = err;
    });

    const startupTimeoutMs =
      this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const pollIntervalMs =
      this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const deadline = this.now() + startupTimeoutMs;

    while (this.now() < deadline) {
      if (spawnState.error !== null) {
        this.child = null;
        throw new Error(
          `Failed to spawn ipab-kernel (${binaryPath}): ${spawnState.error.message}`,
        );
      }
      if (signal?.aborted || this.shutdownFence) {
        await this.terminateCurrentChild();
        throw new Error("Kernel startup aborted.");
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        this.child = null;
        throw new Error(
          `ipab-kernel exited before ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)}).`,
        );
      }

      const probe = await probeKernelHealth(client, child, {
        timeoutMs: Math.min(
          this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
          Math.max(100, deadline - this.now()),
        ),
        ...(signal ? { signal } : {}),
      });
      if (probe.state === "healthy") {
        try {
          return await this.verifyIdentity(client, signal);
        } catch (err) {
          await this.terminateCurrentChild();
          throw err;
        }
      }

      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      await this.sleep(Math.min(pollIntervalMs, remaining), signal);
    }

    await this.terminateCurrentChild();
    throw new Error(
      `Timed out after ${String(startupTimeoutMs)}ms waiting for ipab-kernel at ${client.endpoint}.`,
    );
  }

  private async terminateCurrentChild(): Promise<void> {
    const target = this.child;
    if (!target) return;
    this.child = null;
    await this.stopProcess(target, {
      timeoutMs: this.options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
      platform: this.platform,
    });
  }

  private shouldStopLoop(signal: AbortSignal): boolean {
    return signal.aborted || this.shutdownFence;
  }

  private async runSupervisionLoop(signal: AbortSignal): Promise<void> {
    const probeIntervalMs =
      this.options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    const probeTimeoutMs =
      this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const disconnectThreshold =
      this.options.disconnectThreshold ?? DEFAULT_DISCONNECT_THRESHOLD;
    const healthyResetMs =
      this.options.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS;

    let consecutiveDisconnects = 0;

    while (!this.shouldStopLoop(signal)) {
      try {
        await this.sleep(probeIntervalMs, signal);
      } catch {
        break;
      }
      if (this.shouldStopLoop(signal)) break;

      const probe = await probeKernelHealth(this.client!, this.child, {
        timeoutMs: probeTimeoutMs,
        signal,
      });
      if (this.shouldStopLoop(signal)) break;

      if (probe.state === "healthy") {
        consecutiveDisconnects = 0;
        if (this.state !== "healthy") {
          this.state = "healthy";
          this.healthySinceMs = this.now();
        } else if (
          this.healthySinceMs !== null &&
          this.now() - this.healthySinceMs >= healthyResetMs
        ) {
          this.consecutiveRestarts = 0;
        }
        continue;
      }

      if (probe.state === "busy") {
        // L0 is alive and busy — reset disconnect counter and never kill/restart.
        consecutiveDisconnects = 0;
        this.state = "busy";
        this.options.callbacks?.onBusy?.(probe.message);
        continue;
      }

      if (probe.state === "disconnected") {
        consecutiveDisconnects += 1;
        this.options.callbacks?.onDisconnected?.(
          probe.error,
          consecutiveDisconnects,
        );
        if (consecutiveDisconnects < disconnectThreshold) {
          continue;
        }
        // Confirmed unresponsive after threshold: ensure old child exits before restart.
        await this.terminateCurrentChild();
      } else {
        this.child = null;
        this.options.callbacks?.onExited?.(probe.exitCode, probe.signalCode);
      }

      if (this.shouldStopLoop(signal)) break;

      // Schedule restart with independent exponential backoff.
      this.state = "restarting";
      this.healthySinceMs = null;
      this.consecutiveRestarts += 1;
      const backoffMs = computeRestartBackoffMs(this.consecutiveRestarts, {
        ...(this.options.initialBackoffMs !== undefined
          ? { initialBackoffMs: this.options.initialBackoffMs }
          : {}),
        ...(this.options.maxBackoffMs !== undefined
          ? { maxBackoffMs: this.options.maxBackoffMs }
          : {}),
        ...(this.options.backoffMultiplier !== undefined
          ? { backoffMultiplier: this.options.backoffMultiplier }
          : {}),
      });
      this.options.callbacks?.onRestarting?.(
        this.consecutiveRestarts,
        backoffMs,
      );

      try {
        await this.sleep(backoffMs, signal);
      } catch {
        break;
      }
      if (this.shouldStopLoop(signal)) break;

      try {
        const info = await this.spawnAndWaitForReady(signal);
        this.info = info;
        this.restartCount += 1;
        consecutiveDisconnects = 0;
        this.state = "healthy";
        this.healthySinceMs = this.now();
        this.options.callbacks?.onHealthy?.(info);
      } catch {
        // Failed restart attempt; next loop iteration will retry with higher backoff.
      }
    }
  }
}
