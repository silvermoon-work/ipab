import type { ChildProcess } from "node:child_process";
import type { ExecIpabOptions, ExecIpabResult } from "./env-isolation.mjs";

export interface CleanupResult {
  ok: boolean;
  errors: string[];
  hostStopAttempted: boolean;
  hostStopExitCode: number | null;
  stoppedPids: number[];
  killedPids: number[];
  residualPids: Array<{ pid: number; label: string }>;
  removedRootDir: boolean;
  durationMs: number;
}

export declare class CleanupError extends Error {
  details: CleanupResult;
  constructor(message: string, details: CleanupResult);
}

export interface ProcessOwnership {
  trackChild: (child: ChildProcess, label?: string) => void;
  trackPid: (pid: number, label?: string) => void;
  discoverStateDirPids: () => Promise<string[]>;
  cleanup: (options?: { timeoutMs?: number }) => Promise<CleanupResult>;
  getTrackedPids: () => number[];
}

export interface CreateProcessOwnershipOptions {
  stateDir?: string;
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  cliBinPath?: string;
  execFn?: (
    args: readonly string[],
    opts?: ExecIpabOptions,
  ) => Promise<ExecIpabResult>;
  stopHostFn?: (opts: {
    stateDir: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
  }) => Promise<void>;
  removeRootFn?: (rootDir: string) => Promise<void>;
  isPidAliveFn?: (pid: number) => boolean;
}

export declare function isPidAlive(pid: number): boolean;

export declare function createProcessOwnership(
  options: CreateProcessOwnershipOptions,
): ProcessOwnership;
