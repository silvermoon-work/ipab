import type { ExecIpabResult } from "./env-isolation.mjs";
import type { CleanupResult } from "./process-ownership.mjs";

export interface PhaseBudgets {
  prepare?: number;
  run?: number;
  verify?: number;
  cleanup?: number;
}

export interface PhaseRecorder {
  setLastAction: (action: string) => void;
  recordCommandOutput: (result: Partial<ExecIpabResult>) => void;
}

export interface PhaseHelpers {
  signal: AbortSignal;
  recorder: PhaseRecorder;
}

export interface FailureReport {
  scenarioId: string;
  failedPhase: string;
  classification: string;
  phaseDurationsMs: Record<string, number>;
  lastAction: string;
  stdoutSummary: string;
  stderrSummary: string;
  businessError: unknown;
  cleanupError: unknown;
  cleanupResult: CleanupResult | null;
}

export declare const DEFAULT_PHASE_BUDGETS: Readonly<Required<PhaseBudgets>>;

export declare class PhaseTimeoutError extends Error {
  phase: string;
  timeoutMs: number;
  constructor(phase: string, timeoutMs: number);
}

export declare class ScenarioExecutionError extends Error {
  report: FailureReport;
  constructor(report: FailureReport, options?: ErrorOptions);
}

export declare function truncateOutput(text: string, maxBytes?: number): string;

export declare function runWithTimeout<T>(
  phase: string,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T> | T,
  options?: { settleGraceMs?: number },
): Promise<T>;

export declare function formatFailureReport(report: FailureReport): string;

export declare function executeScenarioLifecycle<TContext, TObservation>(opts: {
  scenarioId: string;
  budgets?: PhaseBudgets;
  settleGraceMs?: number;
  prepare: (helpers: PhaseHelpers) => Promise<TContext>;
  run: (ctx: TContext, helpers: PhaseHelpers) => Promise<void>;
  observe: (ctx: TContext, helpers: PhaseHelpers) => Promise<TObservation>;
  invariants: (
    observation: TObservation,
    ctx: TContext,
    helpers: PhaseHelpers,
  ) => Promise<void> | void;
  cleanup?: (
    ctx: TContext | null,
    helpers: PhaseHelpers,
  ) => Promise<CleanupResult | null>;
}): Promise<{
  ok: true;
  scenarioId: string;
  phaseDurationsMs: Record<string, number>;
  observation: TObservation;
  cleanupResult: CleanupResult | null;
}>;
