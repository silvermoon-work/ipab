import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

type EventLoopDelayMonitor = ReturnType<typeof monitorEventLoopDelay>;

export interface ShutdownTraceEvent {
  readonly pid: number;
  readonly tsMonoMs: number;
  readonly sessionId?: string | undefined;
  readonly runId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly operation: string;
  readonly phase: string;
  readonly durationMs?: number | undefined;
  readonly count?: number | undefined;
  readonly ok?: boolean | undefined;
  readonly detail?: string | undefined;
  readonly elDelayMaxMs?: number | undefined;
  readonly elDelayMeanMs?: number | undefined;
}

export type ShutdownTraceInput = Omit<
  ShutdownTraceEvent,
  "pid" | "tsMonoMs" | "elDelayMaxMs" | "elDelayMeanMs"
>;

export type ShutdownTraceSink = (event: ShutdownTraceEvent) => void;

const INTERNAL_TRACE_ENV_VAR = "IPAB_INTERNAL_SHUTDOWN_TRACE_FILE";
const MAX_FILE_TRACE_EVENTS = 2048;

let activeSink: ShutdownTraceSink | null = null;
let fileEventCount = 0;
let eventLoopMonitor: EventLoopDelayMonitor | null = null;

function ensureEventLoopMonitor(): EventLoopDelayMonitor | null {
  if (eventLoopMonitor) return eventLoopMonitor;
  try {
    const monitor = monitorEventLoopDelay({ resolution: 10 });
    monitor.enable();
    eventLoopMonitor = monitor;
    return monitor;
  } catch {
    return null;
  }
}

export function setShutdownTraceSink(sink: ShutdownTraceSink | null): void {
  activeSink = sink;
  if (sink === null && !process.env[INTERNAL_TRACE_ENV_VAR]) {
    if (eventLoopMonitor) {
      eventLoopMonitor.disable();
      eventLoopMonitor = null;
    }
  }
}

export function resetShutdownTraceFileCounterForTest(): void {
  fileEventCount = 0;
}

export function isShutdownTraceEnabled(): boolean {
  if (activeSink !== null) return true;
  const traceFile = process.env[INTERNAL_TRACE_ENV_VAR];
  return typeof traceFile === "string" && traceFile.length > 0;
}

export function traceMonoNowMs(): number {
  return performance.now();
}

export function beginShutdownSpan(): number {
  return isShutdownTraceEnabled() ? performance.now() : 0;
}

export function endShutdownSpan(
  startMs: number,
  input: Omit<ShutdownTraceInput, "durationMs">,
): void {
  if (startMs <= 0) return;
  recordShutdownTrace({
    ...input,
    durationMs: performance.now() - startMs,
  });
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function recordShutdownTrace(input: ShutdownTraceInput): void {
  const traceFile = process.env[INTERNAL_TRACE_ENV_VAR];
  const hasFile = typeof traceFile === "string" && traceFile.length > 0;
  if (activeSink === null && !hasFile) return;

  const monitor = ensureEventLoopMonitor();
  let elDelayMaxMs: number | undefined;
  let elDelayMeanMs: number | undefined;
  if (monitor && monitor.count > 0) {
    elDelayMaxMs = roundMs(monitor.max / 1e6);
    elDelayMeanMs = roundMs(monitor.mean / 1e6);
    monitor.reset();
  }

  const event: ShutdownTraceEvent = {
    pid: process.pid,
    tsMonoMs: roundMs(performance.now()),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    operation: input.operation,
    phase: input.phase,
    ...(input.durationMs !== undefined
      ? { durationMs: roundMs(input.durationMs) }
      : {}),
    ...(input.count !== undefined ? { count: input.count } : {}),
    ...(input.ok !== undefined ? { ok: input.ok } : {}),
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    ...(elDelayMaxMs !== undefined ? { elDelayMaxMs } : {}),
    ...(elDelayMeanMs !== undefined ? { elDelayMeanMs } : {}),
  };

  if (activeSink !== null) {
    try {
      activeSink(event);
    } catch {
      // Trace sinks must never disrupt runtime behavior.
    }
  }

  if (hasFile && fileEventCount < MAX_FILE_TRACE_EVENTS) {
    fileEventCount += 1;
    try {
      appendFileSync(traceFile, `${JSON.stringify(event)}\n`, "utf8");
    } catch {
      // Trace file failures must never disrupt runtime behavior.
    }
  }
}
