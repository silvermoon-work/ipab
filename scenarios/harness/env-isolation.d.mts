import type { ChildProcess, spawn } from "node:child_process";

export declare const REPO_ROOT: string;
export declare const CLI_BIN_PATH: string;

export interface ExecIpabOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cliBinPath?: string;
  timeoutMs?: number;
  stdin?: string;
  trackChild?: (child: ChildProcess, label?: string) => void;
  signal?: AbortSignal;
  spawnFn?: typeof spawn;
  exitCloseDrainMs?: number;
}

export interface ExecIpabResult {
  args: string[];
  exitCode: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface ScenarioEnvironment {
  scenarioId: string;
  rootDir: string;
  homeDir: string;
  stateDir: string;
  workDir: string;
  blocksDir: string;
  storeConfigPath: string;
  env: NodeJS.ProcessEnv;
  cliBinPath: string;
  execIpab: (
    args: readonly string[],
    opts?: ExecIpabOptions,
  ) => Promise<ExecIpabResult>;
}

export interface CreateScenarioEnvironmentOptions {
  scenarioId: string;
  fixturesDir?: string;
  baseDir?: string;
  cliBinPath?: string;
  extraEnv?: Record<string, string>;
  trackChild?: (child: ChildProcess, label?: string) => void;
  signal?: AbortSignal;
  onRootCreated?: (rootDir: string) => void;
}

export declare function buildIsolatedEnv(options: {
  homeDir: string;
  stateDir: string;
  storeConfigPath: string;
  baseEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
}): NodeJS.ProcessEnv;

export declare function execIpab(
  args: readonly string[],
  options?: ExecIpabOptions,
): Promise<ExecIpabResult>;

export declare function parseJsonStdout(
  result: ExecIpabResult,
  label?: string,
): unknown;

export interface TempRootTracker {
  trackPrepare: <T>(fnOrPromise: (() => Promise<T>) | Promise<T>) => Promise<T>;
  onRootCreated: (dir: string) => void;
  markCleanupStarted: () => string | null;
  waitForPrepare: (options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }) => Promise<string[]>;
  waitForCompensations: (options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    skipPrepareWait?: boolean;
  }) => Promise<string[]>;
  getRootDir: () => string | null;
  isCleanupStarted: () => boolean;
  isPreparePending: () => boolean;
  getLateRoots: () => string[];
  getLateErrors: () => string[];
}

export declare function createTempRootTracker(options?: {
  removeRootFn?: (dir: string) => Promise<void>;
}): TempRootTracker;

export declare function runTrackedScenarioCleanup<
  TResult extends {
    ok: boolean;
    errors: string[];
    hostStopAttempted: boolean;
    hostStopExitCode: number | null;
    stoppedPids: number[];
    killedPids: number[];
    residualPids: Array<{ pid: number; label: string }>;
    removedRootDir: boolean;
    durationMs: number;
  },
>(options: {
  ctx?: {
    readonly ownership?: {
      cleanup: (opts: { timeoutMs?: number }) => Promise<TResult>;
    };
  } | null;
  ownershipRef?: {
    cleanup: (opts: { timeoutMs?: number }) => Promise<TResult>;
  } | null;
  rootTracker: TempRootTracker;
  cleanupBudgetMs?: number;
  signal?: AbortSignal;
  createFallbackOwnership?: (rootDir: string) => {
    cleanup: (opts: { timeoutMs?: number }) => Promise<TResult>;
  };
  createCleanupError?: (message: string, details: TResult) => Error;
}): Promise<TResult | null>;

export declare function bindPhaseContext<
  TContext extends {
    readonly execIpab: (
      args: readonly string[],
      opts?: ExecIpabOptions,
    ) => Promise<ExecIpabResult>;
  },
>(
  ctx: TContext,
  phaseLabel: string,
  helpers?: {
    signal?: AbortSignal;
    recorder?: {
      setLastAction: (action: string) => void;
      recordCommandOutput: (result: Partial<ExecIpabResult>) => void;
    };
  },
): TContext & { readonly signal?: AbortSignal };

export declare function createScenarioEnvironment(
  options: CreateScenarioEnvironmentOptions,
): Promise<ScenarioEnvironment>;
