import type { ChildProcess } from "node:child_process";

export function waitForPidExit(
  pid: number,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<boolean>;

export function startHostRun(
  ctx: unknown,
  extraArgs?: readonly string[],
  options?: { stateDir?: string; label?: string },
): Promise<{ child: ChildProcess; startedStatus: Record<string, unknown> }>;

export function stopHostRun(
  ctx: unknown,
  child: ChildProcess | null | undefined,
  options?: { stateDir?: string; kernelPid?: number },
): Promise<void>;

export function observeHostStopped(ctx: unknown): Promise<{
  hostStatusExitCode: number;
  hostNotRunning: boolean;
  hostStopped: boolean;
  hostPid: number | null;
  hostPidAlive: boolean;
  kernelPid: number | null;
  kernelPidAlive: boolean;
  lockFilePresent: boolean;
  lockPid: number | null;
  lockPidAlive: boolean;
  aliveKernelPids: number[];
}>;
