import type { ChildProcess } from "node:child_process";

export function waitForPidExit(
  pid: number,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<boolean>;

export function startHostRun(
  ctx: unknown,
  extraArgs?: readonly string[],
): Promise<{ child: ChildProcess; startedStatus: Record<string, unknown> }>;

export function stopHostRun(
  ctx: unknown,
  child: ChildProcess | null | undefined,
): Promise<void>;

export function withObservationHost<T>(
  ctx: unknown,
  fn: (info: { hostWasRunning: boolean }) => Promise<T>,
  extraArgs?: readonly string[],
): Promise<T>;
