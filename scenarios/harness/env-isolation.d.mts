import type { ChildProcess } from "node:child_process";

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

export declare function createScenarioEnvironment(
  options: CreateScenarioEnvironmentOptions,
): Promise<ScenarioEnvironment>;
