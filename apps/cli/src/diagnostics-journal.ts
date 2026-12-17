import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type * as sqlite from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";
import { isVerifiedPrivateDirectorySync } from "./private-parent-cache.js";
import { redactText } from "./redaction.js";
import { protectWindowsPrivateFiles } from "./state-storage-windows.js";

export type DiagnosticStatus = "succeeded" | "conflict" | "failed";
export type DiagnosticMergeEvidence = "unknown" | "explicit";

export interface DiagnosticSwarmIdentity {
  readonly alias: string | null;
  readonly url: string | null;
  readonly owner: string | null;
  readonly swarmId: string | null;
}

export interface DiagnosticJournalEntry {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly observedAt: string;
  readonly source: "cli-hub" | "daemon-hub" | "daemon-probe" | "daemon-swarm";
  readonly swarm: DiagnosticSwarmIdentity;
  readonly operation: string;
  readonly status: DiagnosticStatus;
  readonly path: string | null;
  readonly expectedCid: string | null;
  readonly actualCid: string | null;
  readonly seq: number | null;
  readonly headCid: string | null;
  readonly code: string | null;
  readonly message: string | null;
  readonly mergeEvidence: DiagnosticMergeEvidence;
}

export interface DiagnosticJournalInput {
  readonly eventId?: string;
  readonly observedAt?: string;
  readonly source: DiagnosticJournalEntry["source"];
  readonly swarm: DiagnosticSwarmIdentity;
  readonly operation: string;
  readonly status: DiagnosticStatus;
  readonly path?: string | null;
  readonly expectedCid?: string | null;
  readonly actualCid?: string | null;
  readonly seq?: number | null;
  readonly headCid?: string | null;
  readonly code?: string | null;
  readonly message?: string | null;
  readonly mergeEvidence?: DiagnosticMergeEvidence;
}

export interface HubHealthObservation {
  readonly key: string;
  readonly url: string;
  readonly owner: string;
  readonly swarmId: string | null;
  readonly observedAt: string;
  readonly reachability: "ok" | "error" | "unknown";
  readonly trust: "ok" | "denied" | "error" | "unknown";
  readonly read: "ok" | "denied" | "error" | "unknown";
  readonly write: "ok" | "denied" | "error" | "unknown";
  readonly lastSeq: number | null;
  readonly lastHeadCid: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export const DIAGNOSTICS_MAX_ENTRIES = 200;
export const DIAGNOSTICS_MAX_ENTRY_BYTES = 8 * 1024;
export const DIAGNOSTICS_SCHEMA_VERSION = 1;
export const DIAGNOSTICS_BUSY_TIMEOUT_MS = 250;

const require = createRequire(import.meta.url);
const protectedDiagnosticsIdentities = new Map<string, string>();

function diagnosticsFileCacheKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function diagnosticsFileIdentity(stat: {
  dev: number;
  ino: number;
  birthtimeMs: number;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

export function clearProtectedDiagnosticsCache(): void {
  protectedDiagnosticsIdentities.clear();
}

function ensureDiagnosticsFilePermissions(
  dbPath: string,
  existedBefore: boolean,
  parentVerified: boolean,
): void {
  const candidates = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  if (process.platform !== "win32") {
    for (const candidate of candidates) {
      const info = lstatSync(candidate, { throwIfNoEntry: false });
      if (!info) continue;
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(
          `Diagnostics journal path is not a regular file: ${candidate}`,
        );
      }
      if ((info.mode & 0o077) !== 0) {
        chmodSync(candidate, 0o600);
      }
    }
    return;
  }

  const dbInfo = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!dbInfo) return;
  if (dbInfo.isSymbolicLink() || !dbInfo.isFile()) {
    throw new Error(
      `Diagnostics journal path is not a regular file: ${dbPath}`,
    );
  }
  const dbKey = diagnosticsFileCacheKey(dbPath);
  const dbIdentity = diagnosticsFileIdentity(dbInfo);

  // When the parent stateDir already passed Windows inheritable account-only ACL
  // verification, newly created DB and ephemeral WAL/SHM sidecars inherit that ACL.
  if (parentVerified && !existedBefore) {
    protectedDiagnosticsIdentities.set(dbKey, dbIdentity);
    return;
  }
  if (protectedDiagnosticsIdentities.get(dbKey) === dbIdentity) {
    return;
  }

  const toProtect: string[] = [];
  for (const candidate of candidates) {
    const info = lstatSync(candidate, { throwIfNoEntry: false });
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(
        `Diagnostics journal path is not a regular file: ${candidate}`,
      );
    }
    toProtect.push(candidate);
  }
  if (toProtect.length > 0) {
    protectWindowsPrivateFiles(toProtect);
  }
  protectedDiagnosticsIdentities.set(dbKey, dbIdentity);
}

export function diagnosticsJournalPath(stateDir: string): string {
  return join(stateDir, "console-diagnostics.sqlite");
}

function openJournalDb(stateDir: string): DatabaseSync {
  const path = diagnosticsJournalPath(stateDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const preInfo = lstatSync(path, { throwIfNoEntry: false });
  if (preInfo && (preInfo.isSymbolicLink() || !preInfo.isFile())) {
    throw new Error(`Diagnostics journal path is not a regular file: ${path}`);
  }
  const existedBefore = Boolean(preInfo);
  const parentVerified = isVerifiedPrivateDirectorySync(stateDir);
  const { DatabaseSync: DbCtor } = require("node:sqlite") as typeof sqlite;
  const db = new DbCtor(path);
  try {
    db.exec(
      `PRAGMA busy_timeout = ${String(DIAGNOSTICS_BUSY_TIMEOUT_MS)}; PRAGMA synchronous = FULL;`,
    );
    const schemaVersion = Number(
      (
        db.prepare("PRAGMA user_version").get() as
          { user_version?: unknown } | undefined
      )?.user_version ?? 0,
    );
    const journalMode = (
      db.prepare("PRAGMA journal_mode").get() as
        { journal_mode?: unknown } | undefined
    )?.journal_mode;
    if (schemaVersion !== DIAGNOSTICS_SCHEMA_VERSION || journalMode !== "wal") {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS diagnostics_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS diagnostics_events (
          event_id TEXT PRIMARY KEY,
          observed_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_diagnostics_events_order
          ON diagnostics_events(observed_at DESC, event_id DESC);
        CREATE TABLE IF NOT EXISTS hub_health_observations (
          key TEXT PRIMARY KEY,
          payload TEXT NOT NULL
        );
        PRAGMA user_version = ${String(DIAGNOSTICS_SCHEMA_VERSION)};
      `);
    }
    ensureDiagnosticsFilePermissions(path, existedBefore, parentVerified);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8");
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return `${buf.subarray(0, end).toString("utf8")}...`;
}

function sanitizeOptionalString(
  value: unknown,
  maxBytes: number,
  knownSecrets: readonly (string | undefined)[] = [],
  redact = true,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const clean = redact
    ? redactText(trimmed, knownSecrets, { placeholder: "[REDACTED]" })
    : trimmed;
  return truncateUtf8(clean, maxBytes);
}

function sanitizeSeq(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

export function projectDiagnosticEntry(
  input: DiagnosticJournalInput,
  knownSecrets: readonly (string | undefined)[] = [],
): DiagnosticJournalEntry {
  const base: DiagnosticJournalEntry = {
    schemaVersion: 1,
    eventId:
      sanitizeOptionalString(input.eventId, 128, [], false) ?? randomUUID(),
    observedAt:
      sanitizeOptionalString(input.observedAt, 64, [], false) ??
      new Date().toISOString(),
    source: input.source,
    swarm: {
      alias: sanitizeOptionalString(input.swarm.alias, 128, knownSecrets),
      url: sanitizeOptionalString(input.swarm.url, 512, knownSecrets),
      owner: sanitizeOptionalString(input.swarm.owner, 256, knownSecrets),
      swarmId: sanitizeOptionalString(input.swarm.swarmId, 64, [], false),
    },
    operation:
      sanitizeOptionalString(input.operation, 128, knownSecrets) ?? "unknown",
    status: input.status,
    path: sanitizeOptionalString(input.path, 1024, knownSecrets),
    expectedCid: sanitizeOptionalString(input.expectedCid, 128, [], false),
    actualCid: sanitizeOptionalString(input.actualCid, 128, [], false),
    seq: sanitizeSeq(input.seq),
    headCid: sanitizeOptionalString(input.headCid, 128, [], false),
    code: sanitizeOptionalString(input.code, 128, knownSecrets),
    message: sanitizeOptionalString(input.message, 2048, knownSecrets),
    mergeEvidence: input.mergeEvidence === "explicit" ? "explicit" : "unknown",
  };
  if (
    Buffer.byteLength(JSON.stringify(base), "utf8") <=
    DIAGNOSTICS_MAX_ENTRY_BYTES
  ) {
    return base;
  }
  return {
    ...base,
    path: base.path ? truncateUtf8(base.path, 512) : null,
    message: base.message ? truncateUtf8(base.message, 512) : null,
  };
}

export function recordDiagnosticEvent(
  stateDir: string,
  input: DiagnosticJournalInput,
  options: {
    onDiagnostic?: (message: string) => void;
    secrets?: readonly (string | undefined)[];
  } = {},
): DiagnosticJournalEntry | null {
  const entry = projectDiagnosticEntry(input, options.secrets);
  let db: DatabaseSync | undefined;
  try {
    db = openJournalDb(stateDir);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "INSERT OR IGNORE INTO diagnostics_meta(key, value) VALUES('coverageStart', ?)",
      ).run(entry.observedAt);
      db.prepare(
        "INSERT OR REPLACE INTO diagnostics_events(event_id, observed_at, payload) VALUES(?, ?, ?)",
      ).run(entry.eventId, entry.observedAt, JSON.stringify(entry));
      db.prepare(
        `DELETE FROM diagnostics_events WHERE event_id NOT IN (
          SELECT event_id FROM diagnostics_events
          ORDER BY observed_at DESC, event_id DESC
          LIMIT ?
        )`,
      ).run(DIAGNOSTICS_MAX_ENTRIES);
      db.exec("COMMIT");
      return entry;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    options.onDiagnostic?.(
      `Diagnostics journal write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  } finally {
    db?.close();
  }
}

export interface DiagnosticCursor {
  readonly observedAt: string;
  readonly eventId: string;
}

export function queryDiagnosticEvents(
  stateDir: string,
  options: { limit?: number; cursor?: DiagnosticCursor | null } = {},
): {
  readonly items: readonly DiagnosticJournalEntry[];
  readonly nextCursor: DiagnosticCursor | null;
  readonly coverageStart: string | null;
  readonly totalRetained: number;
} {
  const limit = Math.max(1, Math.min(100, options.limit ?? 25));
  if (!existsSync(diagnosticsJournalPath(stateDir))) {
    return {
      items: [],
      nextCursor: null,
      coverageStart: null,
      totalRetained: 0,
    };
  }
  let db: DatabaseSync | undefined;
  try {
    db = openJournalDb(stateDir);
    db.exec("BEGIN DEFERRED");
    try {
      const metaRow = db
        .prepare(
          "SELECT value FROM diagnostics_meta WHERE key = 'coverageStart'",
        )
        .get() as { value?: unknown } | undefined;
      const coverageStart =
        typeof metaRow?.value === "string" ? metaRow.value : null;
      const countRow = db
        .prepare("SELECT COUNT(*) AS count FROM diagnostics_events")
        .get() as { count?: unknown } | undefined;
      const totalRetained = Number(countRow?.count ?? 0);

      const rows = options.cursor
        ? (db
            .prepare(
              `SELECT payload FROM diagnostics_events
               WHERE observed_at < ? OR (observed_at = ? AND event_id < ?)
               ORDER BY observed_at DESC, event_id DESC
               LIMIT ?`,
            )
            .all(
              options.cursor.observedAt,
              options.cursor.observedAt,
              options.cursor.eventId,
              limit + 1,
            ) as { payload: string }[])
        : (db
            .prepare(
              `SELECT payload FROM diagnostics_events
               ORDER BY observed_at DESC, event_id DESC
               LIMIT ?`,
            )
            .all(limit + 1) as { payload: string }[]);

      db.exec("COMMIT");
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const items = slice.map(
        (row) => JSON.parse(row.payload) as DiagnosticJournalEntry,
      );
      const last = items[items.length - 1];
      return {
        items,
        nextCursor:
          hasMore && last
            ? { observedAt: last.observedAt, eventId: last.eventId }
            : null,
        coverageStart,
        totalRetained,
      };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve original query error.
      }
      throw error;
    }
  } finally {
    db?.close();
  }
}

export function recordHubHealthObservation(
  stateDir: string,
  observation: HubHealthObservation,
  options: {
    onDiagnostic?: (message: string) => void;
    secrets?: readonly (string | undefined)[];
  } = {},
): void {
  const secrets = options.secrets ?? [];
  const sanitized: HubHealthObservation = {
    ...observation,
    url:
      sanitizeOptionalString(observation.url, 512, secrets) ?? observation.url,
    errorCode: sanitizeOptionalString(observation.errorCode, 128, secrets),
    errorMessage: sanitizeOptionalString(
      observation.errorMessage,
      2048,
      secrets,
    ),
  };
  let db: DatabaseSync | undefined;
  try {
    db = openJournalDb(stateDir);
    db.prepare(
      "INSERT OR REPLACE INTO hub_health_observations(key, payload) VALUES(?, ?)",
    ).run(sanitized.key, JSON.stringify(sanitized));
  } catch (error) {
    options.onDiagnostic?.(
      `Hub health observation write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    db?.close();
  }
}

export function listHubHealthObservations(
  stateDir: string,
): ReadonlyMap<string, HubHealthObservation> {
  const result = new Map<string, HubHealthObservation>();
  if (!existsSync(diagnosticsJournalPath(stateDir))) {
    return result;
  }
  let db: DatabaseSync | undefined;
  try {
    db = openJournalDb(stateDir);
    const rows = db
      .prepare("SELECT key, payload FROM hub_health_observations")
      .all() as { key: string; payload: string }[];
    for (const row of rows) {
      result.set(row.key, JSON.parse(row.payload) as HubHealthObservation);
    }
    return result;
  } finally {
    db?.close();
  }
}
