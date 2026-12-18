import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type * as sqlite from "node:sqlite";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { CID } from "multiformats/cid";
import { abortError, ContentError } from "./errors.js";

const coordinationQueues = new Map<string, Promise<void>>();

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (typeof errcode === "number" && (errcode & 0xff) === 5) return true;
  return error instanceof Error && error.message.includes("database is locked");
}

function rollbackAndCloseMutex(mutex: DatabaseSync): void {
  try {
    mutex.exec("ROLLBACK");
  } catch {
    // Best-effort rollback before closing mutex handle.
  } finally {
    mutex.close();
  }
}

function queueKeyFor(mutexPath: string): string {
  return resolve(mutexPath);
}

function waitForTurn(
  previous: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) return previous;
  return new Promise<void>((resolveTurn, rejectTurn) => {
    const onAbort = () => {
      rejectTurn(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolveTurn();
    });
  });
}

export interface RetentionCoordinationEvent {
  op: string;
  phase: "wait" | "hold" | "prepare";
  durationMs: number;
  error?: string;
}

export interface RetentionSqlEvent {
  db: "retention";
  op: "exec" | "get" | "all" | "run" | "tx";
  sql: string;
  durationMs: number;
  error?: string;
}

export interface RetentionTelemetry {
  onCoordinationEvent?: (event: RetentionCoordinationEvent) => void;
  onSqlEvent?: (event: RetentionSqlEvent) => void;
}

export interface RetentionOptions extends RetentionTelemetry {
  singleProcessCoordination?: boolean;
}

export interface RetentionOwnerSnapshot {
  readonly id: string;
  readonly roots: readonly string[];
}

export interface RetentionSnapshot {
  readonly pinned: readonly string[];
  readonly directPinned: readonly string[];
  readonly owners: readonly RetentionOwnerSnapshot[];
  readonly directOwners: readonly RetentionOwnerSnapshot[];
  readonly intents: readonly string[];
  readonly directIntents: readonly string[];
  readonly staged: readonly string[];
}

export interface RetentionPort {
  prepare(root: string, signal?: AbortSignal): Promise<void>;
  prepareDirect?: (root: string, signal?: AbortSignal) => Promise<void>;
}

/** The separate SQLite mutex preserves durable intents during content acquisition. */
export class Retention {
  private readonly Database: typeof DatabaseSync;
  private readonly db: DatabaseSync;
  private readonly mutexPath: string;
  private readonly queueKey: string;
  private readonly singleProcessCoordination: boolean;
  private readonly onCoordinationEvent:
    ((event: RetentionCoordinationEvent) => void) | undefined;
  private readonly onSqlEvent: ((event: RetentionSqlEvent) => void) | undefined;
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;
  constructor(
    directory: string,
    private readonly port: RetentionPort,
    options: RetentionOptions = {},
  ) {
    this.Database = (
      createRequire(import.meta.url)("node:sqlite") as typeof sqlite
    ).DatabaseSync;
    this.singleProcessCoordination = options.singleProcessCoordination ?? false;
    this.onCoordinationEvent = options.onCoordinationEvent;
    this.onSqlEvent = options.onSqlEvent;
    mkdirSync(directory, { recursive: true });
    this.db = new this.Database(join(directory, "retention.sqlite"));
    this.mutexPath = join(directory, "mutex.sqlite");
    this.queueKey = queueKeyFor(this.mutexPath);
    this.execSql(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    this.transaction(() => {
      this.execSql(`
      CREATE TABLE IF NOT EXISTS owners (id TEXT PRIMARY KEY, roots TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stages (id TEXT NOT NULL, cid TEXT NOT NULL, PRIMARY KEY(id,cid));
      CREATE TABLE IF NOT EXISTS intents (
        id TEXT NOT NULL, cid TEXT NOT NULL, count INTEGER NOT NULL CHECK(count>0), PRIMARY KEY(id,cid));
      CREATE TABLE IF NOT EXISTS pins (cid TEXT PRIMARY KEY, phase TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS direct_owners (id TEXT PRIMARY KEY, roots TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS direct_intents (
        id TEXT NOT NULL, cid TEXT NOT NULL, count INTEGER NOT NULL CHECK(count>0), PRIMARY KEY(id,cid));
      CREATE TABLE IF NOT EXISTS direct_pins (cid TEXT PRIMARY KEY, phase TEXT NOT NULL);`);
    });
  }
  private emitCoordination(event: RetentionCoordinationEvent): void {
    try {
      this.onCoordinationEvent?.(event);
    } catch {
      // Telemetry callbacks must never disrupt retention coordination.
    }
  }
  private emitSql(event: RetentionSqlEvent): void {
    try {
      this.onSqlEvent?.(event);
    } catch {
      // Telemetry callbacks must never disrupt retention SQL.
    }
  }
  private measureSql<T>(
    op: RetentionSqlEvent["op"],
    sql: string,
    action: () => T,
  ): T {
    if (!this.onSqlEvent) return action();
    const startedAt = performance.now();
    const normalized = sql.replace(/\s+/g, " ").trim();
    try {
      const result = action();
      this.emitSql({
        db: "retention",
        op,
        sql: normalized,
        durationMs: performance.now() - startedAt,
      });
      return result;
    } catch (error) {
      this.emitSql({
        db: "retention",
        op,
        sql: normalized,
        durationMs: performance.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
  private execSql(sql: string): void {
    this.measureSql("exec", sql, () => {
      this.db.exec(sql);
    });
  }
  private queryGet(
    sql: string,
    ...params: SQLInputValue[]
  ): Record<string, SQLOutputValue> | undefined {
    return this.measureSql("get", sql, () =>
      this.db.prepare(sql).get(...params),
    );
  }
  private queryAll(
    sql: string,
    ...params: SQLInputValue[]
  ): Record<string, SQLOutputValue>[] {
    return this.measureSql("all", sql, () =>
      this.db.prepare(sql).all(...params),
    );
  }
  private queryRun(sql: string, ...params: SQLInputValue[]): void {
    this.measureSql("run", sql, () => {
      this.db.prepare(sql).run(...params);
    });
  }
  private roots(values: readonly string[]): string[] {
    return [
      ...new Set(values.map((value) => CID.parse(value).toV1().toString())),
    ].sort();
  }
  private readOwner(
    owner: string,
    table: "owners" | "direct_owners" = "owners",
  ): string[] {
    const row = this.queryGet(`SELECT roots FROM ${table} WHERE id=?`, owner);
    if (!row) return [];
    const roots: unknown = JSON.parse(String(row.roots));
    if (!Array.isArray(roots) || roots.some((root) => typeof root !== "string"))
      throw new Error("Invalid retention owner references.");
    return this.roots(roots);
  }
  private publish(
    owner: string,
    roots: readonly string[],
    replace = false,
    table: "owners" | "direct_owners" = "owners",
  ): void {
    if (typeof owner !== "string" || !owner || owner.length > 4096)
      throw new Error("A stable retention owner is required.");
    const values = this.roots(
      replace ? roots : [...this.readOwner(owner, table), ...roots],
    );
    if (replace && values.length === 0) {
      this.queryRun(`DELETE FROM ${table} WHERE id=?`, owner);
      return;
    }
    this.queryRun(
      `INSERT INTO ${table} VALUES (?,?)
        ON CONFLICT(id) DO UPDATE SET roots=excluded.roots
        WHERE ${table}.roots<>excluded.roots`,
      owner,
      JSON.stringify(values),
    );
  }
  private transaction<T>(action: () => T): T {
    return this.measureSql("tx", "BEGIN IMMEDIATE ... COMMIT", () => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = action();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Preserve original error if SQLite already rolled back.
        }
        throw error;
      }
    });
  }
  private begin(mutex: DatabaseSync): void {
    if (this.closed) throw new Error("Retention coordinator is closed.");
    mutex.exec("BEGIN IMMEDIATE");
  }
  register(owner: string, roots: readonly string[]): void {
    this.registerInTable("register", owner, roots, "owners");
  }
  registerDirect(owner: string, roots: readonly string[]): void {
    this.registerInTable("registerDirect", owner, roots, "direct_owners");
  }
  registerAsync(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.locked("registerAsync", signal, () => {
      this.transaction(() => {
        this.publish(owner, roots, false, "owners");
      });
    });
  }
  registerDirectAsync(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.locked("registerDirectAsync", signal, () => {
      this.transaction(() => {
        this.publish(owner, roots, false, "direct_owners");
      });
    });
  }
  private registerInTable(
    op: string,
    owner: string,
    roots: readonly string[],
    table: "owners" | "direct_owners",
  ): void {
    if (this.singleProcessCoordination) {
      if (this.closed || coordinationQueues.has(this.queueKey))
        throw new ContentError(
          "retention_unfinished",
          "Retention coordination is unavailable; retry.",
        );
      const holdStart = performance.now();
      let errorMessage: string | undefined;
      try {
        this.transaction(() => {
          this.publish(owner, roots, false, table);
        });
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        this.emitCoordination({
          op,
          phase: "hold",
          durationMs: performance.now() - holdStart,
          ...(errorMessage !== undefined ? { error: errorMessage } : {}),
        });
      }
      return;
    }
    const waitStart = performance.now();
    const mutex = new this.Database(this.mutexPath);
    mutex.exec("PRAGMA busy_timeout=0");
    try {
      this.begin(mutex);
    } catch {
      mutex.close();
      this.emitCoordination({
        op,
        phase: "wait",
        durationMs: performance.now() - waitStart,
        error: "Retention coordination is unavailable; retry.",
      });
      throw new ContentError(
        "retention_unfinished",
        "Retention coordination is unavailable; retry.",
      );
    }
    this.emitCoordination({
      op,
      phase: "wait",
      durationMs: performance.now() - waitStart,
    });
    const holdStart = performance.now();
    let errorMessage: string | undefined;
    try {
      this.publish(owner, roots, false, table);
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      try {
        rollbackAndCloseMutex(mutex);
      } finally {
        this.emitCoordination({
          op,
          phase: "hold",
          durationMs: performance.now() - holdStart,
          ...(errorMessage !== undefined ? { error: errorMessage } : {}),
        });
      }
    }
  }
  private track<T>(operation: Promise<T>): Promise<T> {
    this.pending.add(operation);
    void operation
      .finally(() => this.pending.delete(operation))
      .catch(() => {});
    return operation;
  }
  private wrapUnfinished(error: unknown, signal?: AbortSignal): never {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof ContentError && error.code === "retention_unfinished")
      throw error;
    throw new ContentError(
      "retention_unfinished",
      `Retention hints are unfinished; durable intents remain for retry. ${
        error instanceof ContentError
          ? `${error.code}: ${error.message}`
          : error instanceof Error &&
              ["TimeoutError", "AbortError"].includes(error.name)
            ? error.name
            : "verification_or_storage_failure"
      }`,
      { cause: error },
    );
  }
  private locked<T>(
    op: string,
    signal: AbortSignal | undefined,
    action: () => Promise<T> | T,
  ): Promise<T> {
    return this.track(this.lock(op, signal, action));
  }
  private async lock<T>(
    op: string,
    signal: AbortSignal | undefined,
    action: () => Promise<T> | T,
  ): Promise<T> {
    signal?.throwIfAborted();
    const waitStart = performance.now();
    const previous = coordinationQueues.get(this.queueKey) ?? Promise.resolve();
    let releaseTurn!: () => void;
    const current = new Promise<void>((resolveTurn) => {
      releaseTurn = resolveTurn;
    });
    const tail = previous.then(() => current);
    coordinationQueues.set(this.queueKey, tail);
    void tail.finally(() => {
      if (coordinationQueues.get(this.queueKey) === tail) {
        coordinationQueues.delete(this.queueKey);
      }
    });
    const release = () => {
      releaseTurn();
    };
    try {
      await waitForTurn(previous, signal);
    } catch (error) {
      release();
      this.emitCoordination({
        op,
        phase: "wait",
        durationMs: performance.now() - waitStart,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    try {
      if (this.singleProcessCoordination) {
        if (this.closed) {
          this.emitCoordination({
            op,
            phase: "wait",
            durationMs: performance.now() - waitStart,
            error: "Retention coordination is unavailable.",
          });
          throw new ContentError(
            "retention_unfinished",
            "Retention coordination is unavailable.",
          );
        }
        this.emitCoordination({
          op,
          phase: "wait",
          durationMs: performance.now() - waitStart,
        });
        const holdStart = performance.now();
        let holdError: string | undefined;
        try {
          return await action();
        } catch (error) {
          holdError = error instanceof Error ? error.message : String(error);
          return this.wrapUnfinished(error, signal);
        } finally {
          this.emitCoordination({
            op,
            phase: "hold",
            durationMs: performance.now() - holdStart,
            ...(holdError !== undefined ? { error: holdError } : {}),
          });
        }
      }
      const mutex = new this.Database(this.mutexPath);
      mutex.exec("PRAGMA busy_timeout=0");
      const deadline = Date.now() + 30_000;
      try {
        for (;;) {
          signal?.throwIfAborted();
          try {
            this.begin(mutex);
            break;
          } catch (error) {
            if (!isSqliteBusyError(error) || Date.now() >= deadline)
              throw new ContentError(
                "retention_unfinished",
                "Retention coordination is unavailable.",
              );
            await sleep(10, undefined, signal ? { signal } : {});
          }
        }
      } catch (error) {
        mutex.close();
        this.emitCoordination({
          op,
          phase: "wait",
          durationMs: performance.now() - waitStart,
          error: error instanceof Error ? error.message : String(error),
        });
        signal?.throwIfAborted();
        throw error;
      }
      this.emitCoordination({
        op,
        phase: "wait",
        durationMs: performance.now() - waitStart,
      });
      const holdStart = performance.now();
      let holdError: string | undefined;
      try {
        return await action();
      } catch (error) {
        holdError = error instanceof Error ? error.message : String(error);
        return this.wrapUnfinished(error, signal);
      } finally {
        try {
          rollbackAndCloseMutex(mutex);
        } finally {
          this.emitCoordination({
            op,
            phase: "hold",
            durationMs: performance.now() - holdStart,
            ...(holdError !== undefined ? { error: holdError } : {}),
          });
        }
      }
    } finally {
      release();
    }
  }
  private pinPhase(
    root: string,
    table: "pins" | "direct_pins" = "pins",
  ): string | undefined {
    const row = this.queryGet(`SELECT phase FROM ${table} WHERE cid=?`, root);
    return row ? String(row.phase) : undefined;
  }
  private pinPhases(table: "pins" | "direct_pins"): Map<string, string> {
    const phases = new Map<string, string>();
    for (const row of this.queryAll(`SELECT cid, phase FROM ${table}`)) {
      phases.set(String(row.cid), String(row.phase));
    }
    return phases;
  }
  private phase(
    root: string,
    phase: string,
    table: "pins" | "direct_pins" = "pins",
  ): void {
    this.queryRun(`INSERT OR REPLACE INTO ${table} VALUES (?,?)`, root, phase);
  }
  private async runPrepare(
    op: string,
    root: string,
    signal: AbortSignal | undefined,
    port: RetentionPort | undefined,
    direct: boolean,
  ): Promise<void> {
    const activePort = port ?? this.port;
    const startedAt = performance.now();
    let errorMessage: string | undefined;
    try {
      signal?.throwIfAborted();
      if (direct && activePort.prepareDirect) {
        await activePort.prepareDirect(root, signal);
      } else {
        await activePort.prepare(root, signal);
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      this.wrapUnfinished(error, signal);
    } finally {
      this.emitCoordination({
        op,
        phase: "prepare",
        durationMs: performance.now() - startedAt,
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      });
    }
  }
  private rollbackTransientPinPending(
    root: string,
    table: "pins" | "direct_pins",
  ): void {
    if (this.pinPhase(root, table) !== "pin-pending") return;
    if (table === "pins") {
      if (this.allOwnerAndIntentRoots().includes(root)) return;
      const staged = this.queryGet(
        "SELECT 1 FROM stages WHERE cid=? LIMIT 1",
        root,
      );
      if (staged) {
        this.phase(root, "staged", "pins");
      } else {
        this.queryRun("DELETE FROM pins WHERE cid=?", root);
      }
      return;
    }
    if (this.allDirectRoots().includes(root)) return;
    this.queryRun("DELETE FROM direct_pins WHERE cid=?", root);
  }
  pin(root: string, signal?: AbortSignal, port?: RetentionPort): Promise<void> {
    root = this.roots([root])[0]!;
    return this.track(
      (async () => {
        const wasPinned = await this.lock("pin", signal, () =>
          this.transaction(() => {
            if (this.pinPhase(root, "pins") === "pinned") return true;
            this.phase(root, "pin-pending", "pins");
            return false;
          }),
        );
        try {
          await this.runPrepare("pin", root, signal, port, false);
        } catch (error) {
          if (!wasPinned) {
            await this.lock("pin:rollback", undefined, () => {
              this.transaction(() => {
                this.rollbackTransientPinPending(root, "pins");
              });
            }).catch(() => {});
          }
          throw error;
        }
        await this.lock("pin", signal, () => {
          this.transaction(() => {
            if (this.pinPhase(root, "pins") !== undefined) {
              this.phase(root, "pinned", "pins");
            }
          });
        });
      })(),
    );
  }
  pinDirect(
    root: string,
    signal?: AbortSignal,
    port?: RetentionPort,
  ): Promise<void> {
    root = this.roots([root])[0]!;
    return this.track(
      (async () => {
        const wasPinned = await this.lock("pinDirect", signal, () =>
          this.transaction(() => {
            if (this.pinPhase(root, "direct_pins") === "pinned") return true;
            this.phase(root, "pin-pending", "direct_pins");
            return false;
          }),
        );
        try {
          await this.runPrepare("pinDirect", root, signal, port, true);
        } catch (error) {
          if (!wasPinned) {
            await this.lock("pinDirect:rollback", undefined, () => {
              this.transaction(() => {
                this.rollbackTransientPinPending(root, "direct_pins");
              });
            }).catch(() => {});
          }
          throw error;
        }
        await this.lock("pinDirect", signal, () => {
          this.transaction(() => {
            if (this.pinPhase(root, "direct_pins") !== undefined) {
              this.phase(root, "pinned", "direct_pins");
            }
          });
        });
      })(),
    );
  }
  retain(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
    port?: RetentionPort,
  ): Promise<void> {
    return this.retainInTable(
      "retain",
      owner,
      roots,
      "owners",
      "intents",
      "pins",
      false,
      signal,
      port,
    );
  }
  retainDirect(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
    port?: RetentionPort,
  ): Promise<void> {
    return this.retainInTable(
      "retainDirect",
      owner,
      roots,
      "direct_owners",
      "direct_intents",
      "direct_pins",
      true,
      signal,
      port,
    );
  }
  private retainInTable(
    op: string,
    owner: string,
    roots: readonly string[],
    ownerTable: "owners" | "direct_owners",
    intentTable: "intents" | "direct_intents",
    pinTable: "pins" | "direct_pins",
    direct: boolean,
    signal?: AbortSignal,
    port?: RetentionPort,
  ): Promise<void> {
    return this.track(
      (async () => {
        const normalized = await this.lock(op, signal, () => {
          const unique = this.roots(roots);
          this.transaction(() => {
            this.publish(owner, unique, false, ownerTable);
            for (const root of unique) {
              this.intent(owner, root, intentTable);
              if (this.pinPhase(root, pinTable) !== "pinned") {
                this.phase(root, "pin-pending", pinTable);
              }
            }
          });
          return unique;
        });
        for (const root of normalized) {
          await this.runPrepare(op, root, signal, port, direct);
        }
        if (normalized.length === 0) return;
        await this.lock(op, signal, () => {
          this.transaction(() => {
            const referenced = new Set(
              direct ? this.allDirectRoots() : this.allRoots(),
            );
            for (const root of normalized) {
              if (referenced.has(root)) {
                this.phase(root, "pinned", pinTable);
              }
            }
          });
        });
      })(),
    );
  }
  confirm(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.confirmInTable(
      "confirm",
      owner,
      roots,
      "owners",
      "intents",
      signal,
    );
  }
  confirmDirect(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.confirmInTable(
      "confirmDirect",
      owner,
      roots,
      "direct_owners",
      "direct_intents",
      signal,
    );
  }
  private decrementIntent(
    owner: string,
    root: string,
    intentTable: "intents" | "direct_intents" = "intents",
  ): void {
    const row = this.queryGet(
      `SELECT count FROM ${intentTable} WHERE id=? AND cid=?`,
      owner,
      root,
    );
    if (row && Number(row.count) > 1)
      this.queryRun(
        `UPDATE ${intentTable} SET count=count-1 WHERE id=? AND cid=?`,
        owner,
        root,
      );
    else
      this.queryRun(
        `DELETE FROM ${intentTable} WHERE id=? AND cid=?`,
        owner,
        root,
      );
  }
  private confirmInTable(
    op: string,
    owner: string,
    roots: readonly string[],
    ownerTable: "owners" | "direct_owners",
    intentTable: "intents" | "direct_intents",
    signal?: AbortSignal,
  ): Promise<void> {
    return this.locked(op, signal, () => {
      this.transaction(() => {
        this.publish(owner, roots, false, ownerTable);
        for (const root of this.roots(roots)) {
          this.decrementIntent(owner, root, intentTable);
        }
      });
    });
  }
  private intent(
    owner: string,
    root: string,
    table: "intents" | "direct_intents" = "intents",
  ): void {
    this.queryRun(
      `INSERT INTO ${table} VALUES (?,?,1)
      ON CONFLICT(id,cid) DO UPDATE SET count=count+1`,
      owner,
      root,
    );
  }
  private cleanupSessionStages(session: string): void {
    const stagedCids = this.queryAll(
      "SELECT cid FROM stages WHERE id=?",
      session,
    ).map((row) => String(row.cid));
    this.queryRun("DELETE FROM stages WHERE id=?", session);
    if (stagedCids.length === 0) return;
    const referenced = new Set(this.allRoots());
    for (const cid of stagedCids) {
      if (referenced.has(cid)) continue;
      const phase = this.pinPhase(cid, "pins");
      if (phase === "staged" || phase === "stage-pending") {
        this.queryRun("DELETE FROM pins WHERE cid=?", cid);
      }
    }
  }
  discard(session: string, signal?: AbortSignal): Promise<void> {
    return this.locked("discard", signal, () => {
      this.transaction(() => {
        this.cleanupSessionStages(session);
      });
    });
  }
  recover(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    signal?: AbortSignal,
    isIdle?: () => boolean,
  ): Promise<void> {
    return this.locked("recover", signal, () => {
      if (isIdle && !isIdle()) return;
      this.transaction(() => {
        this.publish(
          owner,
          typeof roots === "function" ? roots() : roots,
          true,
        );
        this.queryRun("DELETE FROM intents WHERE id=?", owner);
        for (const row of this.queryAll("SELECT DISTINCT id FROM stages"))
          if (String(row.id).startsWith(`${owner}/`))
            this.cleanupSessionStages(String(row.id));
      });
    });
  }
  private async stageEntriesUnlocked(
    op: string,
    session: string,
    entries: readonly { root: string; write: () => Promise<unknown> }[],
    signal?: AbortSignal,
  ): Promise<{ uniqueRoots: string[]; alreadyPinned: Set<string> }> {
    signal?.throwIfAborted();
    if (entries.length === 0) {
      return { uniqueRoots: [], alreadyPinned: new Set() };
    }
    const uniqueRoots = [...new Set(entries.map((entry) => entry.root))];
    const alreadyPinned = await this.lock(op, signal, () => {
      const pinned = new Set<string>();
      this.transaction(() => {
        for (const root of uniqueRoots) {
          if (this.pinPhase(root, "pins") === "pinned") {
            pinned.add(root);
          }
        }
        for (const root of uniqueRoots) {
          this.queryRun(
            "INSERT OR IGNORE INTO stages VALUES (?,?)",
            session,
            root,
          );
          if (!pinned.has(root)) {
            this.phase(root, "stage-pending");
          }
        }
      });
      return pinned;
    });
    const written = new Set<string>();
    try {
      for (const entry of entries) {
        signal?.throwIfAborted();
        written.delete(entry.root);
        await entry.write();
        written.add(entry.root);
      }
    } catch (error) {
      if (written.size > 0) {
        await this.lock(`${op}:rollback`, undefined, () => {
          this.transaction(() => {
            for (const root of written) {
              if (!alreadyPinned.has(root)) {
                if (this.pinPhase(root, "pins") !== "pinned") {
                  this.phase(root, "staged");
                }
              }
            }
          });
        }).catch(() => {});
      }
      this.wrapUnfinished(error, signal);
    }
    return { uniqueRoots, alreadyPinned };
  }
  stage(
    session: string,
    root: string,
    write: () => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    root = this.roots([root])[0]!;
    return this.stageBatchInternal("stage", session, [{ root, write }], signal);
  }
  stageBatch(
    session: string,
    entries: readonly { cid: string; write: () => Promise<unknown> }[],
    signal?: AbortSignal,
  ): Promise<void> {
    const normalized = entries.map((entry) => ({
      root: this.roots([entry.cid])[0]!,
      write: entry.write,
    }));
    return this.stageBatchInternal("stageBatch", session, normalized, signal);
  }
  private stageBatchInternal(
    op: string,
    session: string,
    entries: readonly { root: string; write: () => Promise<unknown> }[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.track(
      (async () => {
        const { uniqueRoots, alreadyPinned } = await this.stageEntriesUnlocked(
          op,
          session,
          entries,
          signal,
        );
        if (uniqueRoots.length === 0) return;
        await this.lock(op, signal, () => {
          this.transaction(() => {
            for (const root of uniqueRoots) {
              if (
                !alreadyPinned.has(root) &&
                this.pinPhase(root, "pins") !== "pinned"
              ) {
                this.phase(root, "staged");
              }
            }
          });
        });
      })(),
    );
  }
  finish(
    session: string,
    root: string,
    owner?: string,
    signal?: AbortSignal,
    port?: RetentionPort,
  ): Promise<void> {
    root = this.roots([root])[0]!;
    return this.track(
      (async () => {
        const wasPinned = await this.lock("finish", signal, () =>
          this.transaction(() => {
            if (owner) {
              this.publish(owner, [root]);
              this.intent(owner, root);
            }
            if (this.pinPhase(root, "pins") === "pinned") return true;
            this.phase(root, "pin-pending");
            return false;
          }),
        );
        try {
          await this.runPrepare("finish", root, signal, port, false);
        } catch (error) {
          if (!owner && !wasPinned) {
            await this.lock("finish:rollback", undefined, () => {
              this.transaction(() => {
                this.rollbackTransientPinPending(root, "pins");
              });
            }).catch(() => {});
          }
          throw error;
        }
        await this.lock("finish", signal, () => {
          this.transaction(() => {
            if (!owner || this.allRoots().includes(root)) {
              this.phase(root, "pinned");
            }
            this.cleanupSessionStages(session);
          });
        });
      })(),
    );
  }
  importBatch(
    session: string,
    entries: readonly { cid: string; write: () => Promise<unknown> }[],
    root: string,
    owner?: string,
    signal?: AbortSignal,
    onRetained?: () => Promise<void> | void,
    port?: RetentionPort,
  ): Promise<void> {
    root = this.roots([root])[0]!;
    const normalized = entries.map((entry) => ({
      root: this.roots([entry.cid])[0]!,
      write: entry.write,
    }));
    return this.track(
      (async () => {
        const { uniqueRoots, alreadyPinned } = await this.stageEntriesUnlocked(
          "importBatch",
          session,
          normalized,
          signal,
        );
        signal?.throwIfAborted();
        await this.lock("importBatch", signal, () => {
          this.transaction(() => {
            for (const stagedRoot of uniqueRoots) {
              if (
                !alreadyPinned.has(stagedRoot) &&
                this.pinPhase(stagedRoot, "pins") !== "pinned"
              ) {
                this.phase(stagedRoot, "staged");
              }
            }
            if (owner) {
              this.publish(owner, [root]);
              this.intent(owner, root);
            }
            if (this.pinPhase(root, "pins") !== "pinned") {
              this.phase(root, "pin-pending");
            }
          });
        });
        await this.runPrepare("importBatch", root, signal, port, false);
        await this.lock("importBatch", signal, () => {
          this.transaction(() => {
            if (!owner || this.allRoots().includes(root)) {
              this.phase(root, "pinned");
            }
            this.cleanupSessionStages(session);
          });
        });
        if (owner && onRetained) {
          signal?.throwIfAborted();
          try {
            await onRetained();
          } catch (error) {
            this.wrapUnfinished(error, signal);
          }
          await this.lock("importBatch", signal, () => {
            this.transaction(() => {
              this.decrementIntent(owner, root);
            });
          });
        }
      })(),
    );
  }
  private remove(
    root: string,
    signal?: AbortSignal,
    table: "pins" | "direct_pins" = "pins",
  ): boolean {
    const record = this.queryGet(
      `SELECT phase FROM ${table} WHERE cid=?`,
      root,
    );
    if (!record) return false;
    this.phase(root, "unpin-pending", table);
    signal?.throwIfAborted();
    this.queryRun(`DELETE FROM ${table} WHERE cid=?`, root);
    return true;
  }
  unpin(root: string, signal?: AbortSignal): Promise<void> {
    root = this.roots([root])[0]!;
    return this.locked("unpin", signal, () => {
      if (this.allRoots().includes(root))
        throw new Error("A participating owner still retains this root.");
      this.remove(root, signal);
    });
  }
  unpinDirect(root: string, signal?: AbortSignal): Promise<void> {
    root = this.roots([root])[0]!;
    return this.locked("unpinDirect", signal, () => {
      if (this.allDirectRoots().includes(root))
        throw new Error(
          "A participating owner still retains this direct block.",
        );
      this.remove(root, signal, "direct_pins");
    });
  }
  private allOwnerAndIntentRoots(): string[] {
    return this.roots([
      ...this.queryAll("SELECT id FROM owners").flatMap((row) =>
        this.readOwner(String(row.id)),
      ),
      ...this.queryAll("SELECT cid FROM intents").map((row) => String(row.cid)),
    ]);
  }
  private allRoots(): string[] {
    return this.roots([
      ...this.allOwnerAndIntentRoots(),
      ...this.queryAll("SELECT cid FROM stages").map((row) => String(row.cid)),
    ]);
  }
  private allDirectRoots(): string[] {
    return this.roots([
      ...this.queryAll("SELECT id FROM direct_owners").flatMap((row) =>
        this.readOwner(String(row.id), "direct_owners"),
      ),
      ...this.queryAll("SELECT cid FROM direct_intents").map((row) =>
        String(row.cid),
      ),
    ]);
  }
  reconcile(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    signal?: AbortSignal,
    port?: RetentionPort,
  ): Promise<number> {
    return this.reconcileInTable(
      "reconcile",
      owner,
      roots,
      "owners",
      "intents",
      "pins",
      false,
      signal,
      port,
    );
  }
  reconcileDirect(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    signal?: AbortSignal,
    port?: RetentionPort,
  ): Promise<number> {
    return this.reconcileInTable(
      "reconcileDirect",
      owner,
      roots,
      "direct_owners",
      "direct_intents",
      "direct_pins",
      true,
      signal,
      port,
    );
  }
  private reconcileInTable(
    op: string,
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    ownerTable: "owners" | "direct_owners",
    intentTable: "intents" | "direct_intents",
    pinTable: "pins" | "direct_pins",
    direct: boolean,
    signal?: AbortSignal,
    port?: RetentionPort,
  ): Promise<number> {
    return this.track(
      (async () => {
        const phase1 = await this.lock(op, signal, () => {
          return this.transaction(() => {
            const ownerRoots = this.roots(
              typeof roots === "function" ? roots() : roots,
            );
            this.publish(owner, ownerRoots, true, ownerTable);
            const ownerIntents = this.queryAll(
              `SELECT cid FROM ${intentTable} WHERE id=?`,
              owner,
            ).map((row) => String(row.cid));
            const ownSet = new Set(
              this.roots([...ownerRoots, ...ownerIntents]),
            );
            const allMarked = direct ? this.allDirectRoots() : this.allRoots();
            const prepareCandidates = direct
              ? allMarked
              : this.allOwnerAndIntentRoots();
            const phases = this.pinPhases(pinTable);
            const toPrepareOwn: string[] = [];
            const toPrepareOther: string[] = [];
            for (const root of prepareCandidates) {
              const phase = phases.get(root);
              if (phase === "pinned" || phase === "stage-pending") continue;
              if (ownSet.has(root)) toPrepareOwn.push(root);
              else toPrepareOther.push(root);
            }
            if (toPrepareOwn.length === 0 && toPrepareOther.length === 0) {
              const referenced = new Set(allMarked);
              let removed = 0;
              for (const row of this.queryAll(`SELECT cid FROM ${pinTable}`)) {
                const root = String(row.cid);
                if (
                  !referenced.has(root) &&
                  this.remove(root, signal, pinTable)
                )
                  removed++;
              }
              return { toPrepareOwn, toPrepareOther, removed };
            }
            for (const root of toPrepareOwn) {
              this.phase(root, "pin-pending", pinTable);
            }
            for (const root of toPrepareOther) {
              this.phase(root, "pin-pending", pinTable);
            }
            return { toPrepareOwn, toPrepareOther, removed: undefined };
          });
        });
        if (phase1.removed !== undefined) return phase1.removed;
        const prepared: string[] = [];
        for (const root of phase1.toPrepareOwn) {
          await this.runPrepare(op, root, signal, port, direct);
          prepared.push(root);
        }
        for (const root of phase1.toPrepareOther) {
          try {
            await this.runPrepare(op, root, signal, port, direct);
            prepared.push(root);
          } catch (error) {
            if (signal?.aborted) throw error;
            // Do not head-of-line block this owner on another owner's broken root.
          }
        }
        return this.lock(op, signal, () => {
          return this.transaction(() => {
            const referenced = new Set(
              direct ? this.allDirectRoots() : this.allRoots(),
            );
            for (const root of prepared) {
              if (referenced.has(root)) {
                this.phase(root, "pinned", pinTable);
              }
            }
            let removed = 0;
            for (const row of this.queryAll(`SELECT cid FROM ${pinTable}`)) {
              const root = String(row.cid);
              if (!referenced.has(root) && this.remove(root, signal, pinTable))
                removed++;
            }
            return removed;
          });
        });
      })(),
    );
  }
  pins(): string[] {
    return this.queryAll(
      "SELECT cid FROM pins WHERE phase='pinned' ORDER BY cid",
    ).map((row) => String(row.cid));
  }
  directPins(): string[] {
    return this.queryAll(
      "SELECT cid FROM direct_pins WHERE phase='pinned' ORDER BY cid",
    ).map((row) => String(row.cid));
  }
  maintain<T>(
    action: (references: {
      pinned: readonly string[];
      roots: readonly string[];
      directPinned: readonly string[];
      directRoots: readonly string[];
      staged: readonly string[];
    }) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.locked("maintain", signal, () =>
      action({
        pinned: this.pins(),
        roots: this.roots([
          ...this.queryAll("SELECT id FROM owners").flatMap((row) =>
            this.readOwner(String(row.id)),
          ),
          ...this.queryAll("SELECT cid FROM intents").map((row) =>
            String(row.cid),
          ),
          ...this.queryAll(
            "SELECT cid FROM pins WHERE phase NOT IN ('staged','stage-pending')",
          ).map((row) => String(row.cid)),
        ]),
        directPinned: this.directPins(),
        directRoots: this.roots([
          ...this.queryAll("SELECT id FROM direct_owners").flatMap((row) =>
            this.readOwner(String(row.id), "direct_owners"),
          ),
          ...this.queryAll("SELECT cid FROM direct_intents").map((row) =>
            String(row.cid),
          ),
          ...this.queryAll(
            "SELECT cid FROM direct_pins WHERE phase NOT IN ('staged','stage-pending')",
          ).map((row) => String(row.cid)),
        ]),
        // Import parents may arrive before their children; protect staged blocks individually.
        staged: this.queryAll("SELECT DISTINCT cid FROM stages").map((row) =>
          String(row.cid),
        ),
      }),
    );
  }
  observe<T>(
    action: (snapshot: RetentionSnapshot) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.track(
      (async () => {
        const snapshot = await this.lock("observe", signal, () => {
          const owners = this.queryAll("SELECT id FROM owners ORDER BY id").map(
            (row) => {
              const id = String(row.id);
              return { id, roots: this.readOwner(id) };
            },
          );
          const directOwners = this.queryAll(
            "SELECT id FROM direct_owners ORDER BY id",
          ).map((row) => {
            const id = String(row.id);
            return { id, roots: this.readOwner(id, "direct_owners") };
          });
          return {
            pinned: this.pins(),
            directPinned: this.directPins(),
            owners,
            directOwners,
            intents: this.roots(
              this.queryAll("SELECT cid FROM intents").map((row) =>
                String(row.cid),
              ),
            ),
            directIntents: this.roots(
              this.queryAll("SELECT cid FROM direct_intents").map((row) =>
                String(row.cid),
              ),
            ),
            staged: this.queryAll(
              "SELECT DISTINCT cid FROM stages ORDER BY cid",
            ).map((row) => String(row.cid)),
          };
        });
        signal?.throwIfAborted();
        return await action(snapshot);
      })(),
    );
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.pending]);
    this.db.close();
  }
}
