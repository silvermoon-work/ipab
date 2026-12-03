import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type * as sqlite from "node:sqlite";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { CID } from "multiformats/cid";
import { abortError, ContentError } from "./errors.js";

const coordinationQueues = new Map<string, Promise<void>>();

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

interface RetentionPort {
  prepare(root: string, signal?: AbortSignal): Promise<void>;
  prepareDirect?: (root: string, signal?: AbortSignal) => Promise<void>;
}
/** The separate SQLite mutex preserves durable intents during content acquisition. */
export class Retention {
  private readonly Database: typeof DatabaseSync;
  private readonly db: DatabaseSync;
  private readonly mutexPath: string;
  private readonly queueKey: string;
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;
  constructor(
    directory: string,
    private readonly port: RetentionPort,
  ) {
    this.Database = (
      createRequire(import.meta.url)("node:sqlite") as typeof sqlite
    ).DatabaseSync;
    mkdirSync(directory, { recursive: true });
    this.db = new this.Database(join(directory, "retention.sqlite"));
    this.mutexPath = join(directory, "mutex.sqlite");
    this.queueKey = queueKeyFor(this.mutexPath);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS owners (id TEXT PRIMARY KEY, roots TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stages (id TEXT NOT NULL, cid TEXT NOT NULL, PRIMARY KEY(id,cid));
      CREATE TABLE IF NOT EXISTS intents (
        id TEXT NOT NULL, cid TEXT NOT NULL, count INTEGER NOT NULL CHECK(count>0), PRIMARY KEY(id,cid));
      CREATE TABLE IF NOT EXISTS pins (cid TEXT PRIMARY KEY, phase TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS direct_owners (id TEXT PRIMARY KEY, roots TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS direct_intents (
        id TEXT NOT NULL, cid TEXT NOT NULL, count INTEGER NOT NULL CHECK(count>0), PRIMARY KEY(id,cid));
      CREATE TABLE IF NOT EXISTS direct_pins (cid TEXT PRIMARY KEY, phase TEXT NOT NULL);`);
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
    const row = this.db
      .prepare(`SELECT roots FROM ${table} WHERE id=?`)
      .get(owner);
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
    this.db
      .prepare(
        `INSERT INTO ${table} VALUES (?,?)
        ON CONFLICT(id) DO UPDATE SET roots=excluded.roots
        WHERE ${table}.roots<>excluded.roots`,
      )
      .run(owner, JSON.stringify(values));
  }
  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private begin(mutex: DatabaseSync): void {
    if (this.closed) throw new Error("Retention coordinator is closed.");
    mutex.exec("BEGIN IMMEDIATE");
  }
  register(owner: string, roots: readonly string[]): void {
    this.registerInTable(owner, roots, "owners");
  }
  registerDirect(owner: string, roots: readonly string[]): void {
    this.registerInTable(owner, roots, "direct_owners");
  }
  registerAsync(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.locked(signal, () => {
      this.publish(owner, roots, false, "owners");
    });
  }
  registerDirectAsync(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.locked(signal, () => {
      this.publish(owner, roots, false, "direct_owners");
    });
  }
  private registerInTable(
    owner: string,
    roots: readonly string[],
    table: "owners" | "direct_owners",
  ): void {
    const mutex = new this.Database(this.mutexPath);
    mutex.exec("PRAGMA busy_timeout=0");
    try {
      this.begin(mutex);
    } catch {
      mutex.close();
      throw new ContentError(
        "retention_unfinished",
        "Retention coordination is unavailable; retry.",
      );
    }
    try {
      this.publish(owner, roots, false, table);
    } finally {
      mutex.exec("ROLLBACK");
      mutex.close();
    }
  }
  private async locked<T>(
    signal: AbortSignal | undefined,
    action: () => Promise<T> | T,
  ): Promise<T> {
    const operation = this.lock(signal, action);
    this.pending.add(operation);
    void operation
      .finally(() => this.pending.delete(operation))
      .catch(() => {});
    return operation;
  }
  private async lock<T>(
    signal: AbortSignal | undefined,
    action: () => Promise<T> | T,
  ): Promise<T> {
    signal?.throwIfAborted();
    const previous = coordinationQueues.get(this.queueKey) ?? Promise.resolve();
    let releaseTurn!: () => void;
    const current = new Promise<void>((resolveTurn) => {
      releaseTurn = resolveTurn;
    });
    const tail = previous.then(() => current);
    coordinationQueues.set(this.queueKey, tail);
    const release = () => {
      releaseTurn();
      if (coordinationQueues.get(this.queueKey) === tail) {
        coordinationQueues.delete(this.queueKey);
      }
    };
    try {
      await waitForTurn(previous, signal);
    } catch (error) {
      release();
      throw error;
    }
    try {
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
            if (
              (error as { errcode?: number }).errcode !== 5 ||
              Date.now() >= deadline
            )
              throw new ContentError(
                "retention_unfinished",
                "Retention coordination is unavailable.",
              );
            await sleep(10, undefined, signal ? { signal } : {});
          }
        }
      } catch (error) {
        mutex.close();
        signal?.throwIfAborted();
        throw error;
      }
      try {
        return await action();
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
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
      } finally {
        mutex.exec("ROLLBACK");
        mutex.close();
      }
    } finally {
      release();
    }
  }
  private phase(
    root: string,
    phase: string,
    table: "pins" | "direct_pins" = "pins",
  ): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO ${table} VALUES (?,?)`)
      .run(root, phase);
  }
  private async ensure(root: string, signal?: AbortSignal): Promise<void> {
    this.phase(root, "pin-pending");
    await this.port.prepare(root, signal);
    this.phase(root, "pinned");
  }
  private async ensureDirect(
    root: string,
    signal?: AbortSignal,
  ): Promise<void> {
    this.phase(root, "pin-pending", "direct_pins");
    await (this.port.prepareDirect
      ? this.port.prepareDirect(root, signal)
      : this.port.prepare(root, signal));
    this.phase(root, "pinned", "direct_pins");
  }
  pin(root: string, signal?: AbortSignal): Promise<void> {
    root = this.roots([root])[0]!;
    return this.locked(signal, () => this.ensure(root, signal));
  }
  pinDirect(root: string, signal?: AbortSignal): Promise<void> {
    root = this.roots([root])[0]!;
    return this.locked(signal, () => this.ensureDirect(root, signal));
  }
  retain(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.locked(signal, async () => {
      this.transaction(() => {
        this.publish(owner, roots);
        for (const root of this.roots(roots)) this.intent(owner, root);
      });
      for (const root of this.roots(roots)) await this.ensure(root, signal);
    });
  }
  retainDirect(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.locked(signal, async () => {
      this.transaction(() => {
        this.publish(owner, roots, false, "direct_owners");
        for (const root of this.roots(roots))
          this.intent(owner, root, "direct_intents");
      });
      for (const root of this.roots(roots))
        await this.ensureDirect(root, signal);
    });
  }
  confirm(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.confirmInTable(owner, roots, "owners", "intents", signal);
  }
  confirmDirect(
    owner: string,
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    return this.confirmInTable(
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
    const row = this.db
      .prepare(`SELECT count FROM ${intentTable} WHERE id=? AND cid=?`)
      .get(owner, root);
    if (row && Number(row.count) > 1)
      this.db
        .prepare(`UPDATE ${intentTable} SET count=count-1 WHERE id=? AND cid=?`)
        .run(owner, root);
    else
      this.db
        .prepare(`DELETE FROM ${intentTable} WHERE id=? AND cid=?`)
        .run(owner, root);
  }
  private confirmInTable(
    owner: string,
    roots: readonly string[],
    ownerTable: "owners" | "direct_owners",
    intentTable: "intents" | "direct_intents",
    signal?: AbortSignal,
  ): Promise<void> {
    return this.locked(signal, () => {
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
    this.db
      .prepare(
        `INSERT INTO ${table} VALUES (?,?,1)
      ON CONFLICT(id,cid) DO UPDATE SET count=count+1`,
      )
      .run(owner, root);
  }
  discard(session: string, signal?: AbortSignal): Promise<void> {
    return this.locked(signal, () => {
      this.db.prepare("DELETE FROM stages WHERE id=?").run(session);
    });
  }
  recover(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    signal?: AbortSignal,
    isIdle?: () => boolean,
  ): Promise<void> {
    return this.locked(signal, () => {
      if (isIdle && !isIdle()) return;
      this.transaction(() => {
        this.publish(
          owner,
          typeof roots === "function" ? roots() : roots,
          true,
        );
        this.db.prepare("DELETE FROM intents WHERE id=?").run(owner);
        for (const row of this.db
          .prepare("SELECT DISTINCT id FROM stages")
          .all())
          if (String(row.id).startsWith(`${owner}/`))
            this.db
              .prepare("DELETE FROM stages WHERE id=?")
              .run(String(row.id));
      });
    });
  }
  private async stageEntries(
    session: string,
    entries: readonly { root: string; write: () => Promise<unknown> }[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (entries.length === 0) return;
    const uniqueRoots = [...new Set(entries.map((entry) => entry.root))];
    const alreadyPinned = new Set<string>();
    for (const root of uniqueRoots) {
      if (
        this.db.prepare("SELECT phase FROM pins WHERE cid=?").get(root)
          ?.phase === "pinned"
      ) {
        alreadyPinned.add(root);
      }
    }
    this.transaction(() => {
      const insertStage = this.db.prepare(
        "INSERT OR IGNORE INTO stages VALUES (?,?)",
      );
      for (const root of uniqueRoots) {
        insertStage.run(session, root);
        this.phase(root, "stage-pending");
      }
    });
    const written = new Set<string>();
    let failedRoot: string | undefined;
    try {
      for (const entry of entries) {
        signal?.throwIfAborted();
        failedRoot = entry.root;
        written.delete(entry.root);
        await entry.write();
        written.add(entry.root);
        failedRoot = undefined;
      }
    } catch (error) {
      this.transaction(() => {
        for (const root of written) {
          this.phase(root, alreadyPinned.has(root) ? "pinned" : "staged");
        }
        for (const root of alreadyPinned) {
          if (!written.has(root) && root !== failedRoot) {
            this.phase(root, "pinned");
          }
        }
      });
      throw error;
    }
    this.transaction(() => {
      for (const root of uniqueRoots) {
        this.phase(root, alreadyPinned.has(root) ? "pinned" : "staged");
      }
    });
  }
  stage(
    session: string,
    root: string,
    write: () => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    root = this.roots([root])[0]!;
    return this.locked(signal, () =>
      this.stageEntries(session, [{ root, write }], signal),
    );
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
    return this.locked(signal, () =>
      this.stageEntries(session, normalized, signal),
    );
  }
  finish(
    session: string,
    root: string,
    owner?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    root = this.roots([root])[0]!;
    return this.locked(signal, async () => {
      if (owner) {
        this.transaction(() => {
          this.publish(owner, [root]);
          this.intent(owner, root);
        });
      }
      await this.ensure(root, signal);
      this.db.prepare("DELETE FROM stages WHERE id=?").run(session);
    });
  }
  importBatch(
    session: string,
    entries: readonly { cid: string; write: () => Promise<unknown> }[],
    root: string,
    owner?: string,
    signal?: AbortSignal,
    onRetained?: () => Promise<void> | void,
  ): Promise<void> {
    root = this.roots([root])[0]!;
    const normalized = entries.map((entry) => ({
      root: this.roots([entry.cid])[0]!,
      write: entry.write,
    }));
    return this.locked(signal, async () => {
      await this.stageEntries(session, normalized, signal);
      signal?.throwIfAborted();
      if (owner) {
        this.transaction(() => {
          this.publish(owner, [root]);
          this.intent(owner, root);
        });
      }
      await this.ensure(root, signal);
      this.db.prepare("DELETE FROM stages WHERE id=?").run(session);
      if (owner && onRetained) {
        signal?.throwIfAborted();
        await onRetained();
        this.transaction(() => {
          this.decrementIntent(owner, root);
        });
      }
    });
  }
  private remove(
    root: string,
    signal?: AbortSignal,
    table: "pins" | "direct_pins" = "pins",
  ): boolean {
    const record = this.db
      .prepare(`SELECT phase FROM ${table} WHERE cid=?`)
      .get(root);
    if (!record) return false;
    this.phase(root, "unpin-pending", table);
    signal?.throwIfAborted();
    this.db.prepare(`DELETE FROM ${table} WHERE cid=?`).run(root);
    return true;
  }
  unpin(root: string, signal?: AbortSignal): Promise<void> {
    root = this.roots([root])[0]!;
    return this.locked(signal, () => {
      if (this.allRoots().includes(root))
        throw new Error("A participating owner still retains this root.");
      this.remove(root, signal);
    });
  }
  unpinDirect(root: string, signal?: AbortSignal): Promise<void> {
    root = this.roots([root])[0]!;
    return this.locked(signal, () => {
      if (this.allDirectRoots().includes(root))
        throw new Error(
          "A participating owner still retains this direct block.",
        );
      this.remove(root, signal, "direct_pins");
    });
  }
  private allRoots(): string[] {
    return this.roots([
      ...this.db
        .prepare("SELECT id FROM owners")
        .all()
        .flatMap((row) => this.readOwner(String(row.id))),
      ...this.db
        .prepare("SELECT cid FROM intents")
        .all()
        .map((row) => String(row.cid)),
      ...this.db
        .prepare("SELECT cid FROM stages")
        .all()
        .map((row) => String(row.cid)),
    ]);
  }
  private allDirectRoots(): string[] {
    return this.roots([
      ...this.db
        .prepare("SELECT id FROM direct_owners")
        .all()
        .flatMap((row) => this.readOwner(String(row.id), "direct_owners")),
      ...this.db
        .prepare("SELECT cid FROM direct_intents")
        .all()
        .map((row) => String(row.cid)),
    ]);
  }
  reconcile(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    signal?: AbortSignal,
  ): Promise<number> {
    return this.locked(signal, async () => {
      this.publish(owner, typeof roots === "function" ? roots() : roots, true);
      const marked = new Set(this.allRoots());
      // Complete the entire mark before removing any hint. Recheck real blocks, not reader caches.
      for (const root of marked) await this.ensure(root, signal);
      let removed = 0;
      for (const row of this.db.prepare("SELECT cid FROM pins").all()) {
        const root = String(row.cid);
        if (!marked.has(root) && this.remove(root, signal)) removed++;
      }
      return removed;
    });
  }
  reconcileDirect(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    signal?: AbortSignal,
  ): Promise<number> {
    return this.locked(signal, async () => {
      this.publish(
        owner,
        typeof roots === "function" ? roots() : roots,
        true,
        "direct_owners",
      );
      const marked = new Set(this.allDirectRoots());
      for (const root of marked) await this.ensureDirect(root, signal);
      let removed = 0;
      for (const row of this.db.prepare("SELECT cid FROM direct_pins").all()) {
        const root = String(row.cid);
        if (!marked.has(root) && this.remove(root, signal, "direct_pins"))
          removed++;
      }
      return removed;
    });
  }
  pins(): string[] {
    return this.db
      .prepare("SELECT cid FROM pins WHERE phase='pinned' ORDER BY cid")
      .all()
      .map((row) => String(row.cid));
  }
  directPins(): string[] {
    return this.db
      .prepare("SELECT cid FROM direct_pins WHERE phase='pinned' ORDER BY cid")
      .all()
      .map((row) => String(row.cid));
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
    return this.locked(signal, () =>
      action({
        pinned: this.pins(),
        roots: this.roots([
          ...this.db
            .prepare("SELECT id FROM owners")
            .all()
            .flatMap((row) => this.readOwner(String(row.id))),
          ...this.db
            .prepare("SELECT cid FROM intents")
            .all()
            .map((row) => String(row.cid)),
          ...this.db
            .prepare(
              "SELECT cid FROM pins WHERE phase NOT IN ('staged','stage-pending')",
            )
            .all()
            .map((row) => String(row.cid)),
        ]),
        directPinned: this.directPins(),
        directRoots: this.roots([
          ...this.db
            .prepare("SELECT id FROM direct_owners")
            .all()
            .flatMap((row) => this.readOwner(String(row.id), "direct_owners")),
          ...this.db
            .prepare("SELECT cid FROM direct_intents")
            .all()
            .map((row) => String(row.cid)),
          ...this.db
            .prepare(
              "SELECT cid FROM direct_pins WHERE phase NOT IN ('staged','stage-pending')",
            )
            .all()
            .map((row) => String(row.cid)),
        ]),
        // Import parents may arrive before their children; protect staged blocks individually.
        staged: this.db
          .prepare("SELECT DISTINCT cid FROM stages")
          .all()
          .map((row) => String(row.cid)),
      }),
    );
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.pending]);
    this.db.close();
  }
}
