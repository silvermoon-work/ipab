import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { HostApiError, HostError } from "@ipab/host-client";
import { resolveKernelBinaryPath } from "@ipab/kernel";
import {
  KernelApiError,
  type KernelClient,
  type KernelInfo,
} from "@ipab/kernel-client";
import {
  inspectKernel,
  isKernelIdleError,
  KernelIncompatibleError,
  kernelProbeError,
} from "./kernel-abi.js";
import {
  buildKernelArgs,
  clearKernelPidFile,
  createKernelClient,
  deriveKernelEndpoint,
  persistKernelPidFile,
  resolveKernelStateDir,
  stopKernelProcess,
  type KernelProcessArgsOptions,
} from "./kernel-host.js";
import { parseCursor } from "./l1-reconciler.js";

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
  readonly onUnavailable?: (error: Error) => void;
  readonly onBusy?: (message: string) => void;
  readonly onDisconnected?: (error: Error, consecutiveFailures: number) => void;
  readonly onExited?: (
    exitCode: number | null,
    signalCode: NodeJS.Signals | null,
  ) => void;
  readonly onRestarting?: (attempt: number, backoffMs: number) => void;
  readonly onShutdownFence?: () => void | Promise<void>;
  readonly onKernelPidChanged?: (
    pid: number | null,
    info: KernelInfo | null,
  ) => void;
}

export interface PersistedKernelBinding {
  readonly deviceId: string;
  readonly kernelBoot: string | null;
  readonly kernelPid: number | null;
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
  readonly killPid?: (pid: number, signal?: NodeJS.Signals | number) => void;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

export interface L1WatchdogOptions extends KernelProcessArgsOptions {
  readonly binaryPath?: string;
  readonly supervised?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedDeviceId?: string;
  readonly beforeSpawn?: () => Promise<void>;
  readonly validateIdentity?: (info: KernelInfo) => void;
  readonly persistedKernel?: PersistedKernelBinding | null;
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
    return { state: "disconnected", error: toError(kernelProbeError(err)) };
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
  private readonly killPid: (
    pid: number,
    signal?: NodeJS.Signals | number,
  ) => void;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;

  private state: WatchdogLifecycleState = "idle";
  private client: KernelClient | null = null;
  private child: ChildProcess | null = null;
  private attachedPid: number | null = null;
  private attachedIdentity: {
    readonly deviceId: string;
    readonly boot: string;
  } | null = null;
  private info: KernelInfo | null = null;
  private unavailable: Error | null = null;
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
    this.killPid =
      options.deps?.killPid ??
      ((pid, signal) => {
        if (signal !== undefined) {
          process.kill(pid, signal);
        } else {
          process.kill(pid);
        }
      });
    this.sleep = options.deps?.sleep ?? defaultSleep;
    this.now = options.deps?.now ?? Date.now;
    this.platform = options.deps?.platform ?? process.platform;
  }

  getClient(): KernelClient {
    if (this.unavailable !== null) {
      throw new HostApiError(
        this.unavailable instanceof KernelIncompatibleError
          ? this.unavailable.code
          : "KERNEL_UNAVAILABLE",
        this.unavailable.message,
        503,
      );
    }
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
      pid: this.child?.pid ?? this.attachedPid ?? null,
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
    this.unavailable = null;
    this.info = info;
    this.state = "healthy";
    this.healthySinceMs = this.now();
    this.options.callbacks?.onKernelPidChanged?.(
      this.child?.pid ?? this.attachedPid ?? null,
      info,
    );
    this.options.callbacks?.onHealthy?.(info);

    this.loopAbort = new AbortController();
    this.loopPromise = this.runSupervisionLoop(this.loopAbort.signal);
    return info;
  }

  /**
   * Engage the shutdown fence, stop the supervision loop, and terminate managed L0 cleanly via OS signal.
   * When `detachAttached` is true and L0 was attached (not spawned by this watchdog), stop supervision
   * without signaling L0, clearing its PID file, or wiping its persisted PID binding.
   */
  async stop(
    options: { timeoutMs?: number; detachAttached?: boolean } = {},
  ): Promise<void> {
    if (this.state === "idle" || this.state === "stopped") {
      if (!options.detachAttached) {
        this.shutdownFence = true;
      }
      return;
    }
    const detachRequested = Boolean(options.detachAttached);
    if (!detachRequested) {
      this.shutdownFence = true;
    }
    this.state = "stopping";
    if (!detachRequested) {
      await this.options.callbacks?.onShutdownFence?.();
    }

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

    const timeoutMs =
      options.timeoutMs ??
      this.options.shutdownTimeoutMs ??
      DEFAULT_SHUTDOWN_TIMEOUT_MS;

    let stoppedPid: number | undefined;
    let preservedAttached = false;
    if (this.child) {
      if (detachRequested) {
        this.shutdownFence = true;
        await this.options.callbacks?.onShutdownFence?.();
      }
      const target = this.child;
      stoppedPid = target.pid;
      this.child = null;
      await this.stopProcess(target, {
        timeoutMs,
        platform: this.platform,
      });
    } else if (detachRequested) {
      preservedAttached = true;
    } else if (this.attachedPid !== null && this.attachedIdentity !== null) {
      stoppedPid = this.attachedPid;
      await this.stopAttachedKernel(
        this.attachedPid,
        this.attachedIdentity,
        timeoutMs,
      );
    }

    this.attachedPid = null;
    this.attachedIdentity = null;
    if (!preservedAttached) {
      clearKernelPidFile(this.stateDir, stoppedPid);
      this.options.callbacks?.onKernelPidChanged?.(null, null);
    }
    this.state = "stopped";
  }

  private async verifyIdentity(
    client: KernelClient,
    signal?: AbortSignal,
  ): Promise<KernelInfo> {
    const info = await inspectKernel(client, signal ? { signal } : undefined);
    if (
      this.options.expectedDeviceId !== undefined &&
      info.deviceId !== this.options.expectedDeviceId
    ) {
      throw new Error(
        `Kernel endpoint deviceId mismatch: expected "${this.options.expectedDeviceId}", got "${info.deviceId}".`,
      );
    }
    this.options.validateIdentity?.(info);
    return info;
  }

  private inheritAttachedPid(info: KernelInfo): void {
    this.attachedPid = null;
    this.attachedIdentity = null;
    const persisted = this.options.persistedKernel;
    if (
      !persisted ||
      persisted.kernelPid === null ||
      !Number.isInteger(persisted.kernelPid) ||
      persisted.kernelPid <= 0 ||
      !persisted.kernelBoot
    ) {
      return;
    }
    const boot = parseCursor(info.cursor).boot;
    if (persisted.deviceId === info.deviceId && persisted.kernelBoot === boot) {
      this.attachedPid = persisted.kernelPid;
      this.attachedIdentity = { deviceId: info.deviceId, boot };
    }
  }

  private async isKernelEndpointUnreachable(
    client: KernelClient,
    timeoutMs: number,
  ): Promise<boolean> {
    try {
      await client.kernel.ping({ signal: AbortSignal.timeout(timeoutMs) });
      return false;
    } catch (err) {
      if (err instanceof KernelApiError && err.code === "kernel.busy") {
        return false;
      }
      return true;
    }
  }

  private sendKillSignal(pid: number, signal?: NodeJS.Signals): void {
    try {
      this.killPid(pid, signal);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "ESRCH") {
        return;
      }
      throw err;
    }
  }

  private async stopAttachedKernel(
    pid: number,
    expectedIdentity: { readonly deviceId: string; readonly boot: string },
    timeoutMs: number,
  ): Promise<void> {
    const client = this.client!;

    const probeTimeoutMs = Math.min(
      this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      Math.max(100, timeoutMs),
    );
    let inspected: KernelInfo;
    try {
      inspected = await inspectKernel(client, {
        signal: AbortSignal.timeout(probeTimeoutMs),
      });
    } catch {
      // Attached kernel is already unreachable; nothing to terminate.
      return;
    }

    const currentBoot = parseCursor(inspected.cursor).boot;
    if (
      inspected.deviceId !== expectedIdentity.deviceId ||
      currentBoot !== expectedIdentity.boot
    ) {
      // Endpoint identity changed; refuse to terminate an unverified PID.
      return;
    }

    if (this.platform === "win32") {
      this.sendKillSignal(pid);
    } else {
      this.sendKillSignal(pid, "SIGTERM");
    }

    const pollIntervalMs =
      this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const waitUntilUnreachable = async (waitMs: number): Promise<boolean> => {
      const deadline = this.now() + waitMs;
      for (;;) {
        if (await this.isKernelEndpointUnreachable(client, probeTimeoutMs)) {
          return true;
        }
        const remaining = deadline - this.now();
        if (remaining <= 0) {
          return false;
        }
        await this.sleep(Math.min(pollIntervalMs, remaining));
      }
    };

    const stopped = await waitUntilUnreachable(timeoutMs);
    if (!stopped && this.platform !== "win32") {
      this.sendKillSignal(pid, "SIGKILL");
      await waitUntilUnreachable(Math.min(timeoutMs, 2_000));
    }
  }

  private async launchOrAttachKernel(
    signal?: AbortSignal,
  ): Promise<KernelInfo> {
    const client = this.client!;
    const initialProbe = await probeKernelHealth(client, null, {
      timeoutMs: this.options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    if (this.options.supervised && (signal?.aborted || this.shutdownFence)) {
      throw new Error("Kernel startup aborted.");
    }
    if (
      this.options.supervised &&
      (initialProbe.state === "healthy" || initialProbe.state === "busy")
    ) {
      throw new HostError(
        "A kernel already owns this workbench. Stop the existing kernel before starting the supervised host.",
        3,
        "CONFLICT",
      );
    }
    if (initialProbe.state === "healthy") {
      const info = await this.verifyIdentity(client, signal);
      this.inheritAttachedPid(info);
      return info;
    }
    if (initialProbe.state === "busy") {
      throw new Error(initialProbe.message);
    }
    if (
      initialProbe.state === "disconnected" &&
      !isKernelIdleError(initialProbe.error)
    ) {
      throw initialProbe.error;
    }

    return this.spawnAndWaitForReady(signal);
  }

  private async spawnAndWaitForReady(
    signal?: AbortSignal,
  ): Promise<KernelInfo> {
    if (this.options.beforeSpawn) {
      await this.options.beforeSpawn();
      signal?.throwIfAborted();
    }
    this.attachedPid = null;
    this.attachedIdentity = null;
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
      detached: !this.options.supervised,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    if (!this.options.supervised && typeof child.unref === "function") {
      child.unref();
    }
    this.child = child;
    persistKernelPidFile(this.stateDir, child.pid);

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
        clearKernelPidFile(this.stateDir, child.pid);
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
        clearKernelPidFile(this.stateDir, child.pid);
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
      if (
        probe.state === "disconnected" &&
        probe.error instanceof KernelIncompatibleError
      ) {
        await this.terminateCurrentChild();
        throw probe.error;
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
    clearKernelPidFile(this.stateDir, target.pid);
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

      let probe = await probeKernelHealth(this.client!, this.child, {
        timeoutMs: probeTimeoutMs,
        signal,
      });
      if (this.shouldStopLoop(signal)) break;

      if (probe.state === "healthy") {
        try {
          const info = await this.verifyIdentity(
            this.client!,
            AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
          );
          if (this.shouldStopLoop(signal)) break;
          const recovered =
            this.unavailable !== null ||
            (this.info !== null &&
              parseCursor(info.cursor).boot !==
                parseCursor(this.info.cursor).boot);
          this.info = info;
          this.unavailable = null;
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
          if (recovered) this.options.callbacks?.onHealthy?.(info);
          continue;
        } catch (error) {
          if (this.shouldStopLoop(signal)) break;
          probe = { state: "disconnected", error: toError(error) };
        }
      }

      if (probe.state === "busy") {
        // L0 is alive and busy — reset disconnect counter and never kill/restart.
        consecutiveDisconnects = 0;
        this.state = "busy";
        this.options.callbacks?.onBusy?.(probe.message);
        continue;
      }

      if (probe.state === "disconnected") {
        this.markUnavailable(probe.error);
        if (probe.error instanceof KernelIncompatibleError) {
          this.attachedPid = null;
          this.attachedIdentity = null;
          consecutiveDisconnects = 0;
          continue;
        }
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
        this.attachedPid = null;
        this.attachedIdentity = null;
      } else {
        this.markUnavailable(new Error("Kernel process exited."));
        const exitedPid = this.child?.pid ?? this.attachedPid ?? undefined;
        this.child = null;
        this.attachedPid = null;
        this.attachedIdentity = null;
        clearKernelPidFile(this.stateDir, exitedPid);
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
        this.unavailable = null;
        this.restartCount += 1;
        consecutiveDisconnects = 0;
        this.state = "healthy";
        this.healthySinceMs = this.now();
        this.options.callbacks?.onKernelPidChanged?.(
          this.child?.pid ?? null,
          info,
        );
        this.options.callbacks?.onHealthy?.(info);
      } catch (error) {
        this.markUnavailable(toError(error));
      }
    }
  }

  private markUnavailable(error: Error): void {
    if (this.unavailable?.message !== error.message) {
      this.options.callbacks?.onUnavailable?.(error);
    }
    this.unavailable = error;
    this.info = null;
    this.state = "restarting";
  }
}
