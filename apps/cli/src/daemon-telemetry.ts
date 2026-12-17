import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  redactDaemonText,
  type DaemonActiveTask,
  type DaemonObservabilitySnapshot,
  type DaemonRequestSummary,
  type DaemonSlowEvent,
  type DaemonSqlStat,
  type DaemonTelemetryThresholds,
  type TelemetryCoordinationPhase,
  type TelemetryDbName,
  type TelemetryRequestStatus,
  type TelemetrySource,
} from "./daemon-ui.js";
import { redactText } from "./redaction.js";

export type {
  DaemonActiveTask,
  DaemonObservabilitySnapshot,
  DaemonRequestSummary,
  DaemonSlowEvent,
  DaemonSqlStat,
  DaemonTelemetryThresholds,
  TelemetryCoordinationPhase,
  TelemetryDbName,
  TelemetryRequestStatus,
  TelemetrySource,
};

export const defaultSlowSqlMs = 50;
export const defaultSlowCoordMs = 100;
export const defaultSlowOpMs = 2000;
export const defaultRecentRequestLimit = 200;
export const defaultSlowEventLimit = 200;
export const defaultSqlStatSnapshotLimit = 50;
export const defaultMaxSqlStatKeys = 1000;
export const defaultTelemetryLogMaxBytes = 5 * 1024 * 1024;
export const telemetryLogFilename = "telemetry.log";
export const REQUEST_ID_HEADER = "x-request-id";

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;

export function extractRequestId(
  headers:
    | IncomingHttpHeaders
    | Record<string, string | string[] | undefined>
    | undefined,
): string | undefined {
  if (!headers) return undefined;
  const raw = headers[REQUEST_ID_HEADER] ?? headers["X-Request-Id"];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  return SAFE_REQUEST_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export interface RequestTraceContext {
  readonly requestId: string;
  readonly source: TelemetrySource;
  readonly operation: string;
  readonly swarm: string | null;
  readonly startedAtMs: number;
  readonly startedAtPerf: number;
  sqlCount: number;
  sqlDurationMs: number;
  prepareDurationMs: number;
}

export interface RunWithContextMeta {
  source: TelemetrySource;
  operation: string;
  swarm?: string | null;
  requestId?: string;
}

export interface RecordSqlEvent {
  db: TelemetryDbName;
  op: string;
  sql: string;
  durationMs: number;
  error?: string;
}

export interface RecordCoordinationEvent {
  op: string;
  phase: TelemetryCoordinationPhase;
  durationMs: number;
  error?: string;
}

export interface DaemonTelemetryOptions {
  slowSqlMs?: number;
  slowCoordMs?: number;
  slowOpMs?: number;
  traceSql?: boolean;
  env?: NodeJS.ProcessEnv;
  logPath?: string;
  maxLogBytes?: number;
  maxRecentRequests?: number;
  maxSlowEvents?: number;
  maxSqlStats?: number;
  secrets?: () => readonly (string | undefined)[];
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 100) / 100;
}

function parseNonNegativeMs(
  explicit: number | undefined,
  envValue: string | undefined,
  fallback: number,
): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return explicit;
  }
  if (envValue !== undefined && envValue.trim() !== "") {
    const parsed = Number(envValue.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return fallback;
}

function parseBooleanFlag(
  explicit: boolean | undefined,
  envValue: string | undefined,
): boolean {
  if (explicit !== undefined) return explicit;
  if (envValue === undefined) return false;
  const normalized = envValue.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function resolveTelemetryThresholds(
  options: Pick<
    DaemonTelemetryOptions,
    "slowSqlMs" | "slowCoordMs" | "slowOpMs" | "traceSql" | "env"
  > = {},
): DaemonTelemetryThresholds {
  const env = options.env ?? process.env;
  return {
    slowSqlMs: parseNonNegativeMs(
      options.slowSqlMs,
      env.IPAB_DAEMON_SLOW_SQL_MS,
      defaultSlowSqlMs,
    ),
    slowCoordMs: parseNonNegativeMs(
      options.slowCoordMs,
      env.IPAB_DAEMON_SLOW_COORD_MS,
      defaultSlowCoordMs,
    ),
    slowOpMs: parseNonNegativeMs(
      options.slowOpMs,
      env.IPAB_DAEMON_SLOW_OP_MS,
      defaultSlowOpMs,
    ),
    traceSql: parseBooleanFlag(options.traceSql, env.IPAB_DAEMON_TRACE_SQL),
  };
}

export function normalizeSqlFingerprint(sql: string, maxLength = 240): string {
  const stripped = sql
    .replace(/'(?:''|[^'])*'/g, "'?'")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length <= maxLength) return stripped;
  return `${stripped.slice(0, Math.max(0, maxLength - 3))}...`;
}

function formatError(cause: unknown): string {
  if (cause instanceof Error) {
    const record = cause as Error & { code?: unknown; errstr?: unknown };
    const code =
      typeof record.code === "string" && record.code.length > 0
        ? record.code
        : typeof record.errstr === "string" && record.errstr.length > 0
          ? record.errstr
          : undefined;
    return code && !cause.message.includes(code)
      ? `${code}: ${cause.message}`
      : cause.message;
  }
  return String(cause);
}

function isAbortError(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    (cause.name === "AbortError" ||
      (cause as Error & { code?: unknown }).code === "ABORT_ERR")
  );
}

function pushBounded<T>(items: T[], entry: T, limit: number): void {
  items.push(entry);
  if (items.length > limit) {
    items.splice(0, items.length - limit);
  }
}

function isTransientRenameError(cause: unknown): boolean {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? (cause as { code?: unknown }).code
      : undefined;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

export async function rotateLogFileWithRetry(
  sourcePath: string,
  rotatedPath: string,
  options: {
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly renameFn?: (from: string, to: string) => Promise<void>;
    readonly unlinkFn?: (target: string) => Promise<void>;
    readonly sleepFn?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 20);
  const doRename = options.renameFn ?? rename;
  const doUnlink = options.unlinkFn ?? unlink;
  const doSleep =
    options.sleepFn ??
    (async (ms: number) => {
      if (ms > 0) await delay(ms);
    });

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await doRename(sourcePath, rotatedPath);
      return;
    } catch (cause) {
      lastError = cause;
      if (!isTransientRenameError(cause) || attempt >= maxAttempts) {
        throw cause;
      }
      // On Windows, replacing an existing rotated log file can transiently fail with EPERM/EBUSY.
      try {
        await doUnlink(rotatedPath);
      } catch {
        // Ignore missing/locked rotated file and retry rename after backoff.
      }
      await doSleep(baseDelayMs * attempt);
    }
  }
  throw lastError;
}

export class DaemonTelemetry {
  readonly thresholds: DaemonTelemetryThresholds;

  private readonly storage = new AsyncLocalStorage<RequestTraceContext>();
  private readonly activeTasks = new Map<number, RequestTraceContext>();
  private readonly recentRequests: DaemonRequestSummary[] = [];
  private readonly slowEvents: DaemonSlowEvent[] = [];
  private readonly sqlStats = new Map<string, DaemonSqlStat>();
  private readonly wrappedDatabases = new WeakMap<object, DatabaseSync>();

  private readonly logPath: string | undefined;
  private readonly maxLogBytes: number;
  private readonly maxRecentRequests: number;
  private readonly maxSlowEvents: number;
  private readonly maxSqlStats: number;
  private readonly getSecrets: () => readonly (string | undefined)[];

  private taskSeq = 0;
  private eventSeq = 0;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: DaemonTelemetryOptions = {}) {
    this.thresholds = resolveTelemetryThresholds(options);
    this.logPath = options.logPath;
    this.maxLogBytes =
      options.maxLogBytes !== undefined &&
      Number.isFinite(options.maxLogBytes) &&
      options.maxLogBytes > 0
        ? options.maxLogBytes
        : defaultTelemetryLogMaxBytes;
    this.maxRecentRequests = Math.max(
      1,
      options.maxRecentRequests ?? defaultRecentRequestLimit,
    );
    this.maxSlowEvents = Math.max(
      1,
      options.maxSlowEvents ?? defaultSlowEventLimit,
    );
    this.maxSqlStats = Math.max(
      1,
      options.maxSqlStats ?? defaultSqlStatSnapshotLimit,
    );
    this.getSecrets = options.secrets ?? (() => []);
  }

  currentContext(): RequestTraceContext | undefined {
    return this.storage.getStore();
  }

  async runWithContext<T>(
    meta: RunWithContextMeta,
    fn: (ctx: RequestTraceContext) => Promise<T> | T,
  ): Promise<T> {
    const startedAtMs = Date.now();
    const ctx: RequestTraceContext = {
      requestId: meta.requestId ?? randomUUID(),
      source: meta.source,
      operation: this.sanitize(meta.operation),
      swarm: meta.swarm ? this.sanitize(meta.swarm) : null,
      startedAtMs,
      startedAtPerf: performance.now(),
      sqlCount: 0,
      sqlDurationMs: 0,
      prepareDurationMs: 0,
    };

    const taskKey = ++this.taskSeq;
    this.activeTasks.set(taskKey, ctx);
    let status: TelemetryRequestStatus = "ok";
    let errorText: string | null = null;
    try {
      return await this.storage.run(ctx, () => fn(ctx));
    } catch (cause) {
      status = isAbortError(cause) ? "cancelled" : "error";
      errorText = this.sanitize(formatError(cause));
      throw cause;
    } finally {
      this.activeTasks.delete(taskKey);
      const finishedAtMs = Date.now();
      const durationMs = roundMs(performance.now() - ctx.startedAtPerf);
      const summary: DaemonRequestSummary = {
        requestId: ctx.requestId,
        source: ctx.source,
        operation: ctx.operation,
        swarm: ctx.swarm,
        startedAt: new Date(ctx.startedAtMs).toISOString(),
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs,
        status,
        sqlCount: ctx.sqlCount,
        sqlDurationMs: roundMs(ctx.sqlDurationMs),
        prepareDurationMs: roundMs(ctx.prepareDurationMs),
        error: errorText,
      };
      pushBounded(this.recentRequests, summary, this.maxRecentRequests);

      if (status !== "ok" || durationMs >= this.thresholds.slowOpMs) {
        const event: DaemonSlowEvent = {
          seq: ++this.eventSeq,
          time: summary.finishedAt,
          kind: "request",
          requestId: ctx.requestId,
          source: ctx.source,
          operation: ctx.operation,
          swarm: ctx.swarm,
          db: null,
          sqlOp: null,
          phase: null,
          fingerprint: null,
          durationMs,
          error: errorText,
        };
        pushBounded(this.slowEvents, event, this.maxSlowEvents);
        this.enqueueLog(event);
      }
    }
  }

  recordSql(event: RecordSqlEvent): void {
    const durationMs = roundMs(event.durationMs);
    const fingerprint = this.sanitize(normalizeSqlFingerprint(event.sql));
    const isSlow = durationMs >= this.thresholds.slowSqlMs;
    const errorText = event.error ? this.sanitize(event.error) : null;
    const hasError = errorText !== null;

    const key = `${event.db}:${event.op}:${fingerprint}`;
    const existing = this.sqlStats.get(key);
    if (existing) {
      existing.count += 1;
      existing.totalMs = roundMs(existing.totalMs + durationMs);
      if (durationMs > existing.maxMs) existing.maxMs = durationMs;
      if (isSlow) existing.slowCount += 1;
      if (hasError) existing.errorCount += 1;
    } else if (this.sqlStats.size < defaultMaxSqlStatKeys) {
      this.sqlStats.set(key, {
        db: event.db,
        op: event.op,
        fingerprint,
        count: 1,
        totalMs: durationMs,
        maxMs: durationMs,
        slowCount: isSlow ? 1 : 0,
        errorCount: hasError ? 1 : 0,
      });
    }

    const ctx = this.storage.getStore();
    if (ctx) {
      ctx.sqlCount += 1;
      ctx.sqlDurationMs = roundMs(ctx.sqlDurationMs + durationMs);
    }

    if (isSlow || hasError || this.thresholds.traceSql) {
      const record: DaemonSlowEvent = {
        seq: ++this.eventSeq,
        time: new Date().toISOString(),
        kind: "sql",
        requestId: ctx?.requestId ?? null,
        source: ctx?.source ?? null,
        operation: ctx?.operation ?? `sql:${event.op}`,
        swarm: ctx?.swarm ?? null,
        db: event.db,
        sqlOp: event.op,
        phase: null,
        fingerprint,
        durationMs,
        error: errorText,
      };
      if (isSlow || hasError) {
        pushBounded(this.slowEvents, record, this.maxSlowEvents);
      }
      this.enqueueLog(record);
    }
  }

  recordCoordination(event: RecordCoordinationEvent): void {
    const durationMs = roundMs(event.durationMs);
    const ctx = this.storage.getStore();
    if (ctx && event.phase === "prepare") {
      ctx.prepareDurationMs = roundMs(ctx.prepareDurationMs + durationMs);
    }

    const threshold =
      event.phase === "prepare"
        ? this.thresholds.slowOpMs
        : this.thresholds.slowCoordMs;
    const isSlow = durationMs >= threshold;
    const errorText = event.error ? this.sanitize(event.error) : null;
    const hasError = errorText !== null;

    if (isSlow || hasError) {
      const record: DaemonSlowEvent = {
        seq: ++this.eventSeq,
        time: new Date().toISOString(),
        kind: "coordination",
        requestId: ctx?.requestId ?? null,
        source: ctx?.source ?? null,
        operation: this.sanitize(event.op),
        swarm: ctx?.swarm ?? null,
        db: null,
        sqlOp: null,
        phase: event.phase,
        fingerprint: null,
        durationMs,
        error: errorText,
      };
      pushBounded(this.slowEvents, record, this.maxSlowEvents);
      this.enqueueLog(record);
    }
  }

  wrapDatabase<T extends DatabaseSync>(db: T, dbName: TelemetryDbName): T {
    const existing = this.wrappedDatabases.get(db);
    if (existing) return existing as T;

    const wrapStatement = (
      statement: StatementSync,
      sql: string,
    ): StatementSync =>
      new Proxy(statement, {
        get: (target, prop) => {
          if (prop === "get") {
            return (
              ...args: Parameters<StatementSync["get"]>
            ): ReturnType<StatementSync["get"]> => {
              const start = performance.now();
              try {
                const result = target.get(...args);
                this.recordSql({
                  db: dbName,
                  op: "get",
                  sql,
                  durationMs: performance.now() - start,
                });
                return result;
              } catch (cause) {
                this.recordSql({
                  db: dbName,
                  op: "get",
                  sql,
                  durationMs: performance.now() - start,
                  error: formatError(cause),
                });
                throw cause;
              }
            };
          }
          if (prop === "all") {
            return (
              ...args: Parameters<StatementSync["all"]>
            ): ReturnType<StatementSync["all"]> => {
              const start = performance.now();
              try {
                const result = target.all(...args);
                this.recordSql({
                  db: dbName,
                  op: "all",
                  sql,
                  durationMs: performance.now() - start,
                });
                return result;
              } catch (cause) {
                this.recordSql({
                  db: dbName,
                  op: "all",
                  sql,
                  durationMs: performance.now() - start,
                  error: formatError(cause),
                });
                throw cause;
              }
            };
          }
          if (prop === "run") {
            return (
              ...args: Parameters<StatementSync["run"]>
            ): ReturnType<StatementSync["run"]> => {
              const start = performance.now();
              try {
                const result = target.run(...args);
                this.recordSql({
                  db: dbName,
                  op: "run",
                  sql,
                  durationMs: performance.now() - start,
                });
                return result;
              } catch (cause) {
                this.recordSql({
                  db: dbName,
                  op: "run",
                  sql,
                  durationMs: performance.now() - start,
                  error: formatError(cause),
                });
                throw cause;
              }
            };
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function"
            ? (value.bind(target) as unknown)
            : value;
        },
      });

    const proxy = new Proxy(db, {
      get: (target, prop) => {
        if (prop === "exec") {
          return (sql: string): void => {
            const start = performance.now();
            try {
              target.exec(sql);
              this.recordSql({
                db: dbName,
                op: "exec",
                sql,
                durationMs: performance.now() - start,
              });
            } catch (cause) {
              this.recordSql({
                db: dbName,
                op: "exec",
                sql,
                durationMs: performance.now() - start,
                error: formatError(cause),
              });
              throw cause;
            }
          };
        }
        if (prop === "prepare") {
          return (sql: string): StatementSync => {
            const start = performance.now();
            try {
              const statement = target.prepare(sql);
              return wrapStatement(statement, sql);
            } catch (cause) {
              this.recordSql({
                db: dbName,
                op: "prepare",
                sql,
                durationMs: performance.now() - start,
                error: formatError(cause),
              });
              throw cause;
            }
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function"
          ? (value.bind(target) as unknown)
          : value;
      },
    });

    this.wrappedDatabases.set(db, proxy);
    this.wrappedDatabases.set(proxy, proxy);
    return proxy;
  }

  snapshot(
    secrets: readonly (string | undefined)[] = [],
  ): DaemonObservabilitySnapshot {
    const allSecrets = this.collectSecrets(secrets);
    const redact = (value: string): string =>
      redactDaemonText(value, allSecrets);
    const redactNullable = (value: string | null): string | null =>
      value === null ? null : redact(value);

    const nowPerf = performance.now();
    const activeTasks: DaemonActiveTask[] = [...this.activeTasks.values()].map(
      (ctx) => ({
        requestId: ctx.requestId,
        source: ctx.source,
        operation: redact(ctx.operation),
        swarm: redactNullable(ctx.swarm),
        startedAt: new Date(ctx.startedAtMs).toISOString(),
        elapsedMs: roundMs(nowPerf - ctx.startedAtPerf),
        sqlCount: ctx.sqlCount,
        sqlDurationMs: roundMs(ctx.sqlDurationMs),
        prepareDurationMs: roundMs(ctx.prepareDurationMs),
      }),
    );

    const recentRequests: DaemonRequestSummary[] = this.recentRequests.map(
      (entry) => ({
        ...entry,
        operation: redact(entry.operation),
        swarm: redactNullable(entry.swarm),
        error: redactNullable(entry.error),
      }),
    );

    const slowEvents: DaemonSlowEvent[] = this.slowEvents.map((entry) => ({
      ...entry,
      operation: redact(entry.operation),
      swarm: redactNullable(entry.swarm),
      fingerprint: redactNullable(entry.fingerprint),
      error: redactNullable(entry.error),
    }));

    const sqlStats: DaemonSqlStat[] = [...this.sqlStats.values()]
      .sort(
        (a, b) =>
          b.totalMs - a.totalMs ||
          b.count - a.count ||
          a.fingerprint.localeCompare(b.fingerprint),
      )
      .slice(0, this.maxSqlStats)
      .map((entry) => ({
        ...entry,
        fingerprint: redact(entry.fingerprint),
      }));

    return {
      activeTasks,
      recentRequests,
      slowEvents,
      sqlStats,
      thresholds: { ...this.thresholds },
    };
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private collectSecrets(
    extra: readonly (string | undefined)[] = [],
  ): readonly (string | undefined)[] {
    const base = this.getSecrets();
    if (!extra.length) return base;
    if (!base.length) return extra;
    return [...base, ...extra];
  }

  private sanitize(text: string): string {
    return redactDaemonText(text, this.getSecrets());
  }

  private enqueueLog(record: DaemonSlowEvent): void {
    const targetPath = this.logPath;
    if (!targetPath) return;

    const rawLine = JSON.stringify(record);
    const sanitizedLine = `${redactText(rawLine, this.getSecrets(), { placeholder: "[redacted]", redactLongLines: false })}\n`;
    const byteLength = Buffer.byteLength(sanitizedLine, "utf8");

    this.writeChain = this.writeChain.then(async () => {
      try {
        await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
        try {
          const info = await stat(targetPath);
          if (info.size > 0 && info.size + byteLength > this.maxLogBytes) {
            await rotateLogFileWithRetry(targetPath, `${targetPath}.1`);
          }
        } catch {
          // File does not exist yet or cannot be rotated; proceed to append.
        }
        const handle = await open(targetPath, "a", 0o600);
        try {
          await handle.writeFile(sanitizedLine, "utf8");
        } finally {
          await handle.close();
        }
      } catch {
        // Non-blocking error-safe telemetry writer: never break business logic.
      }
    });
  }
}
