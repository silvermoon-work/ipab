import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CID } from "multiformats/cid";
import type { StoreConfiguration } from "@ipab/ipfs-store";
import {
  BUILTIN_SCHEMA_CIDS,
  isBuiltinReference,
  parseBuiltinUri,
} from "./builtin-uri.js";
import type { BuiltinAppEntry } from "./builtins.js";
import {
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  isLocalSwarm,
  isReservedLocalHost,
  rejectLegacySwarmCid,
  validateUserConfig,
  swarmUrl,
  type ConfigKey,
  type ConfigValue,
} from "./config.js";
import { HostError, object, syntax } from "./host-error.js";
import {
  EMPTY_SESSION_NOTE_SNAPSHOT,
  isSqliteBusyError,
  normalizeSessionNote,
  normalizeSessionNoteHistoryParams,
  parseExpectedNoteVersion,
  type SessionNoteEvent,
  type SessionNoteHistoryParams,
  type SessionNoteHistoryResponse,
  type SessionNoteSnapshot,
  type SetSessionNoteResult,
} from "./session-note.js";
import { openStateStorage } from "./state-storage.js";

export interface Association {
  schemaCid: string;
  appCid: string;
  argv: string[];
}
export function createAssociation(
  schemaCid: string,
  appCid: string,
  argv: string[],
): Association {
  if (!argv.length || !argv.includes("%"))
    syntax('Argument template must contain a whole "%" argument.');
  return {
    schemaCid: exactCid(schemaCid, true),
    appCid: exactCid(appCid),
    argv: [...argv],
  };
}
export interface RegisteredSwarm {
  // Keep the storage column name, but values are configuration URLs; old CID rows are rejected.
  cid: string;
  alias: string | null;
  local?: boolean;
}
export interface LocalSwarmRecord {
  headCid: string;
  valueCid: string;
  createdAt: string;
  updatedAt: string;
}
export interface SwarmProjection {
  account: string;
  swarm: string;
  stateCid: string;
  root: string;
  valueCid: string;
  verifiedAt: number;
  headId: string;
  epoch: number;
  membership: string;
}
export type SearchEntryKind = "bundle" | "dir" | "file";
export type SearchFilterKind = "all" | SearchEntryKind;
export interface SearchIndexState {
  headCid: string;
  indexedAt: string;
}
export interface SearchIndexRow {
  path: string;
  cid: string;
  kind: SearchEntryKind;
  title: string | null;
  description: string | null;
  schemaCid: string | null;
}
export interface SearchIndexDelta {
  headCid: string;
  indexedAt: string;
  fullReset: boolean;
  deleteSubtrees: readonly string[];
  deleteChildrenOnly: readonly string[];
  upserts: readonly SearchIndexRow[];
}
export interface SearchIndexQuery {
  q: string;
  prefix?: string;
  kind: SearchFilterKind;
  schemaCid?: string;
  limit: number;
  offset: number;
}
export interface SearchIndexMatch {
  path: string;
  cid: string;
  kind: SearchEntryKind;
  bundle?: {
    title: string;
    description: string;
    schemaCid: string;
  };
}
export interface SearchIndexQueryResult {
  headCid: string;
  indexedAt: string;
  total: number;
  matches: SearchIndexMatch[];
}
const projectionVersion = 2;
export function swarmAlias(value: string): void {
  if (isBuiltinReference(value))
    syntax("Built-in names are reserved and cannot be used as a Swarm alias.");
  if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(value)) syntax("Invalid Swarm alias.");
  try {
    CID.parse(value);
  } catch {
    return;
  }
  syntax("A Swarm alias must not itself be a CID.");
}
export interface RunRecord {
  id: string;
  origin: "exec" | "open";
  appCid: string;
  argv: string[];
  startedAt: string;
  endedAt: string;
  status: "succeeded" | "failed" | "cancelled";
  outputCid: string | null;
  outputPath?: string | null;
  appExitCode: number | null;
  log?: "complete" | "incomplete";
  error: { phase: string; code: string; message: string } | null;
  retention: {
    owned: boolean;
    state: "none" | "retained" | "releasing" | "pending";
    owner?: string;
  };
}
export interface Hold {
  owner: string;
  backend: StoreConfiguration;
  roots: string[];
  pid: number | null;
  session: string | null;
  recordId: string | null;
}

export function exactCid(value: string, schema = false): string {
  let cid: CID;
  try {
    cid = CID.parse(value).toV1();
  } catch {
    syntax("Expected a valid CID.");
  }
  if (schema && (cid.code !== 0x71 || cid.multihash.code !== 0x12))
    syntax("Schema must be a DAG-CBOR SHA-256 block CID.");
  return cid.toString();
}

function persistedHold(value: string, owner: string): Hold {
  try {
    const data = object(JSON.parse(value) as unknown, "retention metadata");
    const backend = object(data.backend, "original Store configuration");
    if (backend.backend === "kubo")
      throw new HostError(
        "This retention record belongs to the removed Kubo RPC Store. It is not migrated or released. Create a new local pin and manage the old daemon pin independently.",
        1,
        "LEGACY_STORE",
      );
    if (
      data.owner !== owner ||
      !Array.isArray(data.roots) ||
      data.roots.some((root: unknown) => typeof root !== "string") ||
      (data.pid !== null &&
        (!Number.isSafeInteger(data.pid) || Number(data.pid) <= 0)) ||
      (data.session !== null && typeof data.session !== "string") ||
      (data.recordId !== null && typeof data.recordId !== "string")
    )
      throw new Error("Invalid retention fields.");
    for (const root of data.roots as string[]) exactCid(root);
    return data as unknown as Hold;
  } catch (error) {
    if (error instanceof HostError && error.code === "LEGACY_STORE")
      throw error;
    throw new HostError(
      "Invalid persisted retention metadata; cleanup is blocked.",
      1,
      "STATE_INVALID",
    );
  }
}

// SQLite can report BUSY immediately when concurrent first opens both try to
// upgrade their read lock to switch journal mode, even with a busy timeout.
function enableWal(db: DatabaseSync): void {
  const until = performance.now() + 5000;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode=WAL");
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal")
        throw new HostError(
          "Cannot enable WAL for the private state database.",
        );
      return;
    } catch (error) {
      if (
        (((error as { errcode?: number }).errcode ?? 0) & 0xff) !== 5 ||
        performance.now() >= until
      )
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export interface OpenDraftRecord {
  readonly targetKey: string;
  readonly draftPath: string;
  readonly targetUri: string | null;
  readonly appCid: string;
  readonly baseCid: string;
  readonly draftCid: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export const STATE_SCHEMA_VERSION = 3;

export class State {
  readonly db: DatabaseSync;
  readonly identity: string;
  readonly directory: string;
  readonly legacyRegistrationCount: number;
  constructor(
    directory: string,
    private readonly builtins: readonly BuiltinAppEntry[] = [],
    env: NodeJS.ProcessEnv = process.env,
    wrapDb?: (db: DatabaseSync) => DatabaseSync,
  ) {
    this.directory = resolve(directory);
    const rawDb = new DatabaseSync(openStateStorage(this.directory, env));
    this.db = wrapDb ? wrapDb(rawDb) : rawDb;
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
      const schemaVersion = Number(
        this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0,
      );
      let fastOpen = false;
      let hasLegacyUserRegistrations = false;
      let identityRow: Record<string, unknown> | undefined;
      if (
        schemaVersion === STATE_SCHEMA_VERSION &&
        this.db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal"
      ) {
        const legacyTables = new Set(
          this.db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('aliases','registrations','legacy_user_registrations')",
            )
            .all()
            .map((row) => String(row.name)),
        );
        if (
          !legacyTables.has("aliases") &&
          !legacyTables.has("registrations")
        ) {
          identityRow = this.db.prepare("SELECT id FROM identity").get();
          if (identityRow?.id !== undefined) {
            fastOpen = true;
            hasLegacyUserRegistrations = legacyTables.has(
              "legacy_user_registrations",
            );
          }
        }
      }
      if (!fastOpen) {
        enableWal(this.db);
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS identity (id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      DROP TABLE IF EXISTS aliases;
      CREATE TABLE IF NOT EXISTS swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS swarm_headers (account TEXT NOT NULL, swarm TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (account,swarm));
      CREATE TABLE IF NOT EXISTS swarm_projection_checkpoints (account TEXT NOT NULL, swarm TEXT NOT NULL, version INTEGER NOT NULL, state_cid TEXT NOT NULL, binding TEXT NOT NULL, PRIMARY KEY (account,swarm));
      CREATE TABLE IF NOT EXISTS swarm_projection_names (account TEXT NOT NULL, swarm TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, normalized TEXT NOT NULL, target_cid TEXT NOT NULL, PRIMARY KEY (account,swarm,name));
      CREATE TABLE IF NOT EXISTS swarm_projection_registrations (account TEXT NOT NULL, swarm TEXT NOT NULL, version INTEGER NOT NULL, schema_cid TEXT NOT NULL, app_cid TEXT NOT NULL, argv TEXT NOT NULL, PRIMARY KEY (account,swarm,schema_cid));
      CREATE TABLE IF NOT EXISTS swarm_search_state (swarm TEXT PRIMARY KEY, head_cid TEXT NOT NULL, indexed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS swarm_search_entries (swarm TEXT NOT NULL, path TEXT NOT NULL, cid TEXT NOT NULL, kind TEXT NOT NULL, title TEXT, description TEXT, schema_cid TEXT, path_lower TEXT NOT NULL, title_lower TEXT, description_lower TEXT, PRIMARY KEY (swarm,path));
      CREATE INDEX IF NOT EXISTS idx_swarm_search_entries_swarm_kind ON swarm_search_entries (swarm,kind);
      CREATE INDEX IF NOT EXISTS idx_swarm_search_entries_swarm_schema ON swarm_search_entries (swarm,schema_cid);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_swarm (id INTEGER PRIMARY KEY CHECK (id = 1), head_cid TEXT NOT NULL, value_cid TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS open_drafts (target_key TEXT PRIMARY KEY, draft_path TEXT NOT NULL, target_uri TEXT, app_cid TEXT NOT NULL, base_cid TEXT NOT NULL, draft_cid TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_notes (session_id TEXT PRIMARY KEY, note TEXT, updated_at TEXT NOT NULL, version INTEGER NOT NULL CHECK (version >= 1));
      CREATE TABLE IF NOT EXISTS session_note_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK (seq >= 1), created_at TEXT NOT NULL, previous_note TEXT, next_note TEXT, PRIMARY KEY (session_id, seq));`);
        this.transaction(() => {
          if (
            this.db
              .prepare(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='registrations'",
              )
              .get()
          ) {
            if (
              this.db
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_user_registrations'",
                )
                .get()
            )
              throw new HostError(
                "Both registrations and legacy_user_registrations exist in the state database. Preserve both tables and resolve the archive conflict before retrying; no User registrations were uploaded or deleted.",
              );
            this.db.exec(
              "ALTER TABLE registrations RENAME TO legacy_user_registrations",
            );
          }
          if (!this.db.prepare("SELECT id FROM identity").get())
            this.db
              .prepare("INSERT INTO identity VALUES (?)")
              .run(randomUUID());
          this.db.exec(`PRAGMA user_version = ${STATE_SCHEMA_VERSION}`);
        });
        hasLegacyUserRegistrations = Boolean(
          this.db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_user_registrations'",
            )
            .get(),
        );
        identityRow = this.db.prepare("SELECT id FROM identity").get();
      }
      this.legacyRegistrationCount = hasLegacyUserRegistrations
        ? Number(
            this.db
              .prepare(
                "SELECT COUNT(*) AS count FROM legacy_user_registrations",
              )
              .get()!.count,
          )
        : 0;
      this.identity = String(identityRow!.id);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve original write failure if rollback also fails on a broken connection.
      }
      throw error;
    }
  }
  config({ includeSecrets = true }: { includeSecrets?: boolean } = {}): Partial<
    Record<ConfigKey, ConfigValue>
  > {
    void includeSecrets;
    const entries = this.db.prepare("SELECT key,value FROM config").all();
    if (entries.some((row) => row.key === "store.rpc"))
      throw new HostError(
        "store.rpc is no longer supported. Run ipab config reset store.rpc, then configure store.gateway with an HTTP gateway URL. Existing Kubo pins are not migrated or released.",
      );
    try {
      return validateUserConfig(
        Object.fromEntries(
          entries.map((row) => [
            row.key,
            JSON.parse(String(row.value)) as unknown,
          ]),
        ),
      );
    } catch {
      throw new HostError(
        "Malformed user configuration; inspect the state database configuration.",
      );
    }
  }
  setConfig(key: ConfigKey, value: ConfigValue): void {
    this.db
      .prepare("INSERT OR REPLACE INTO config VALUES (?,?)")
      .run(key, JSON.stringify(value));
  }
  resetConfig(key: ConfigKey | "store.rpc"): void {
    this.db.prepare("DELETE FROM config WHERE key=?").run(key);
  }
  localSwarmHead(): LocalSwarmRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT head_cid, value_cid, created_at, updated_at FROM local_swarm WHERE id = 1",
      )
      .get();
    if (!row) return undefined;
    if (
      typeof row.head_cid !== "string" ||
      typeof row.value_cid !== "string" ||
      typeof row.created_at !== "string" ||
      typeof row.updated_at !== "string"
    )
      throw new HostError("Invalid persisted local Swarm HEAD.");
    return {
      headCid: exactCid(row.head_cid),
      valueCid: exactCid(row.value_cid),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  initLocalSwarmHead(record: LocalSwarmRecord): {
    record: LocalSwarmRecord;
    inserted: boolean;
  } {
    const headCid = exactCid(record.headCid);
    const valCid = exactCid(record.valueCid);
    return this.transaction(() => {
      const result = this.db
        .prepare(
          "INSERT OR IGNORE INTO local_swarm (id, head_cid, value_cid, created_at, updated_at) VALUES (1, ?, ?, ?, ?)",
        )
        .run(headCid, valCid, record.createdAt, record.updatedAt);
      if (result.changes > 0) {
        return {
          record: {
            headCid,
            valueCid: valCid,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          },
          inserted: true,
        };
      }
      return {
        record: this.localSwarmHead()!,
        inserted: false,
      };
    });
  }
  compareAndSwapLocalSwarmHead(
    expectedValueCid: string,
    next: { headCid: string; valueCid: string; updatedAt: string },
  ): boolean {
    const headCid = exactCid(next.headCid);
    const valCid = exactCid(next.valueCid);
    const expected = exactCid(expectedValueCid);
    return this.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE local_swarm SET head_cid = ?, value_cid = ?, updated_at = ? WHERE id = 1 AND value_cid = ?",
        )
        .run(headCid, valCid, next.updatedAt, expected);
      return result.changes > 0;
    });
  }
  private rejectReservedRemoteAlias(alias: string): void {
    if (alias === LOCAL_SWARM_ALIAS)
      throw new HostError(
        `Swarm alias "${LOCAL_SWARM_ALIAS}" is reserved for the built-in local Swarm.`,
      );
  }
  private rejectReservedRemoteUrl(url: string): void {
    if (isLocalSwarm(url) || isReservedLocalHost(url))
      throw new HostError(
        `Swarm URL "${url}" uses the reserved .invalid domain and cannot be registered as a remote Swarm.`,
      );
  }
  swarms(): RegisteredSwarm[] {
    return this.db
      .prepare("SELECT cid,alias FROM swarms ORDER BY cid")
      .all()
      .map((row) => {
        if (
          typeof row.cid !== "string" ||
          (row.alias !== null && typeof row.alias !== "string")
        )
          throw new HostError("Invalid persisted swarm registration.");
        const cid = swarmUrl(row.cid);
        if (isLocalSwarm(cid) || isReservedLocalHost(cid))
          throw new HostError("Invalid persisted swarm registration.");
        if (row.alias !== null) {
          swarmAlias(row.alias);
          if (row.alias === LOCAL_SWARM_ALIAS)
            throw new HostError("Invalid persisted swarm registration.");
        }
        return { cid, alias: row.alias };
      });
  }
  allSwarms(): RegisteredSwarm[] {
    return [
      { cid: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS, local: true },
      ...this.swarms(),
    ];
  }
  resolveSwarm(reference: string): string {
    if (reference === LOCAL_SWARM_ALIAS || reference === LOCAL_SWARM_URL)
      return LOCAL_SWARM_URL;
    if (/^https?:/.test(reference)) return swarmUrl(reference);
    const entry = this.swarms().find((entry) => entry.alias === reference);
    if (entry) return entry.cid;
    rejectLegacySwarmCid(reference);
    throw new HostError(
      `Unknown swarm alias "${reference}". Run ipab swarm list.`,
    );
  }
  registeredSwarm(reference: string): RegisteredSwarm {
    const cid = this.resolveSwarm(reference);
    if (isLocalSwarm(cid))
      return { cid: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS, local: true };
    const entry = this.swarms().find((entry) => entry.cid === cid);
    if (!entry)
      throw new HostError(
        `Swarm "${reference}" is not registered. Run ipab swarm set ALIAS ${cid}.`,
      );
    return entry;
  }
  checkSwarmAlias(alias: string, cid?: string): void {
    swarmAlias(alias);
    this.rejectReservedRemoteAlias(alias);
    const existing = this.swarms().find((entry) => entry.alias === alias);
    if (existing && existing.cid !== cid)
      throw new HostError(
        `Swarm alias "${alias}" is already assigned to "${existing.cid}". Choose a different alias, or explicitly retarget it with ipab swarm set ${alias} CONFIG_URL.`,
      );
  }
  registerSwarm(cid: string, alias?: string): RegisteredSwarm {
    cid = swarmUrl(cid);
    this.rejectReservedRemoteUrl(cid);
    return this.transaction(() => {
      if (alias !== undefined) this.checkSwarmAlias(alias, cid);
      return this.saveSwarmRegistration(cid, alias);
    });
  }
  setSwarm(
    alias: string,
    url: string,
    expectedTarget: string | null,
  ): RegisteredSwarm {
    swarmAlias(alias);
    this.rejectReservedRemoteAlias(alias);
    url = swarmUrl(url);
    this.rejectReservedRemoteUrl(url);
    return this.transaction(() => {
      const current = this.swarms().find((entry) => entry.alias === alias);
      if ((current?.cid ?? null) !== expectedTarget)
        throw new HostError(
          `Swarm alias "${alias}" changed while setting it. Run ipab swarm list and retry.`,
        );
      if (current && current.cid !== url)
        this.db
          .prepare("UPDATE swarms SET alias=NULL WHERE cid=?")
          .run(current.cid);
      return this.saveSwarmRegistration(url, alias);
    });
  }
  private saveSwarmRegistration(cid: string, alias?: string): RegisteredSwarm {
    const previous = this.swarms().find((entry) => entry.cid === cid);
    const entry = { cid, alias: alias ?? previous?.alias ?? null };
    this.db
      .prepare("INSERT OR REPLACE INTO swarms VALUES (?,?)")
      .run(cid, entry.alias);
    if (this.config({ includeSecrets: false })["swarm.default"] == null)
      this.setConfig("swarm.default", cid);
    return entry;
  }
  useSwarm(reference: string): string {
    return this.transaction(() => {
      const entry = this.registeredSwarm(reference);
      this.setConfig("swarm.default", entry.cid);
      return entry.cid;
    });
  }
  removeSwarm(reference: string): string {
    return this.transaction(() => {
      const cid = this.resolveSwarm(reference);
      if (isLocalSwarm(cid))
        throw new HostError(
          `Cannot remove the built-in "${LOCAL_SWARM_ALIAS}" Swarm.`,
        );
      const entry = this.registeredSwarm(reference);
      this.db.prepare("DELETE FROM swarms WHERE cid=?").run(entry.cid);
      this.deleteSwarmCache(entry.cid);
      if (this.config({ includeSecrets: false })["swarm.default"] === entry.cid)
        this.resetConfig("swarm.default");
      return entry.cid;
    });
  }
  swarmHeader(account: string, swarm: string): unknown {
    const row = this.db
      .prepare("SELECT value FROM swarm_headers WHERE account=? AND swarm=?")
      .get(account, swarm);
    if (!row) return undefined;
    try {
      return JSON.parse(String(row.value)) as unknown;
    } catch {
      throw new HostError("Malformed persisted swarm header cache.");
    }
  }
  saveSwarmHeader(account: string, swarm: string, value: unknown): void {
    this.db
      .prepare("INSERT OR REPLACE INTO swarm_headers VALUES (?,?,?)")
      .run(account, swarm, JSON.stringify(value));
  }
  invalidateSwarmHeader(swarm: string): void {
    this.transaction(() => {
      this.deleteSwarmCache(swarm);
    });
  }
  private deleteSwarmCache(swarm: string): void {
    this.db.prepare("DELETE FROM swarm_headers WHERE swarm=?").run(swarm);
    for (const table of [
      "swarm_projection_checkpoints",
      "swarm_projection_names",
      "swarm_projection_registrations",
    ])
      this.db.prepare(`DELETE FROM ${table} WHERE swarm=?`).run(swarm);
  }
  private checkProjectionHeader(binding: SwarmProjection): void {
    const cached = this.swarmHeader(binding.account, binding.swarm) as
      | {
          head: { root: string; cid: string };
          stateCid?: string;
          verifiedAt: number;
          headId: string;
          epoch?: number;
        }
      | undefined;
    if (
      !cached ||
      cached.head.root !== binding.root ||
      cached.head.cid !== binding.valueCid ||
      cached.verifiedAt !== binding.verifiedAt ||
      cached.headId !== binding.headId ||
      (cached.epoch !== undefined && cached.epoch !== binding.epoch) ||
      (cached.stateCid !== undefined && cached.stateCid !== binding.stateCid)
    )
      throw new HostError("Swarm header changed; retry the verified read.");
  }
  projectSwarm(
    binding: SwarmProjection,
    names: Readonly<Record<string, CID>>,
    registrations: () => readonly Association[],
  ): void {
    this.transaction(() => {
      this.checkProjectionHeader(binding);
      const cached = this.swarmHeader(binding.account, binding.swarm) as Record<
        string,
        unknown
      >;
      if (cached.stateCid === undefined)
        this.saveSwarmHeader(binding.account, binding.swarm, {
          ...cached,
          stateCid: binding.stateCid,
        });
      const old = this.db
        .prepare(
          "SELECT version,state_cid,binding FROM swarm_projection_checkpoints WHERE account=? AND swarm=?",
        )
        .get(binding.account, binding.swarm);
      const encoded = JSON.stringify(binding);
      if (old?.version === projectionVersion && old.binding === encoded) return;
      // A new Publication may reference the same State: only provenance changes.
      if (
        old?.version !== projectionVersion ||
        old.state_cid !== binding.stateCid
      ) {
        for (const table of [
          "swarm_projection_names",
          "swarm_projection_registrations",
        ])
          this.db
            .prepare(`DELETE FROM ${table} WHERE account=? AND swarm=?`)
            .run(binding.account, binding.swarm);
        const insertName = this.db.prepare(
          "INSERT INTO swarm_projection_names VALUES (?,?,?,?,?,?)",
        );
        for (const [name, target] of Object.entries(names))
          insertName.run(
            binding.account,
            binding.swarm,
            projectionVersion,
            name,
            name.toLowerCase(),
            target.toString(),
          );
        const insertRegistration = this.db.prepare(
          "INSERT INTO swarm_projection_registrations VALUES (?,?,?,?,?,?)",
        );
        for (const item of registrations())
          insertRegistration.run(
            binding.account,
            binding.swarm,
            projectionVersion,
            item.schemaCid,
            item.appCid,
            JSON.stringify(item.argv),
          );
      }
      this.db
        .prepare(
          "INSERT OR REPLACE INTO swarm_projection_checkpoints VALUES (?,?,?,?,?)",
        )
        .run(
          binding.account,
          binding.swarm,
          projectionVersion,
          binding.stateCid,
          encoded,
        );
    });
  }
  private checkProjection(binding: SwarmProjection): void {
    this.checkProjectionHeader(binding);
    if (
      !this.db
        .prepare(
          "SELECT 1 FROM swarm_projection_checkpoints WHERE account=? AND swarm=? AND version=? AND binding=?",
        )
        .get(
          binding.account,
          binding.swarm,
          projectionVersion,
          JSON.stringify(binding),
        )
    )
      throw new HostError("Swarm projection changed; retry the verified read.");
  }
  searchSwarmNames(
    binding: SwarmProjection,
    query: string,
  ): { name: string; targetCid: string }[] {
    return this.transaction(() => {
      this.checkProjection(binding);
      return this.db
        .prepare(
          "SELECT name,target_cid FROM swarm_projection_names WHERE account=? AND swarm=? AND version=? AND instr(normalized,?)>0",
        )
        .all(
          binding.account,
          binding.swarm,
          projectionVersion,
          query.toLowerCase(),
        )
        .map((row) => ({
          name: String(row.name),
          targetCid: String(row.target_cid),
        }))
        .sort((left, right) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
        );
    });
  }
  searchIndexState(swarm: string): SearchIndexState | null {
    const row = this.db
      .prepare(
        "SELECT head_cid, indexed_at FROM swarm_search_state WHERE swarm = ?",
      )
      .get(swarm);
    if (!row) return null;
    return {
      headCid: String(row.head_cid),
      indexedAt: String(row.indexed_at),
    };
  }
  applySearchIndexDelta(swarm: string, delta: SearchIndexDelta): void {
    this.transaction(() => {
      if (delta.fullReset) {
        this.db
          .prepare("DELETE FROM swarm_search_entries WHERE swarm = ?")
          .run(swarm);
      } else {
        const deleteSubtree = this.db.prepare(
          "DELETE FROM swarm_search_entries WHERE swarm = ? AND (path = ? OR (path >= ? AND path < ?))",
        );
        for (const prefix of delta.deleteSubtrees) {
          deleteSubtree.run(swarm, prefix, `${prefix}/`, `${prefix}0`);
        }
        const deleteChildren = this.db.prepare(
          "DELETE FROM swarm_search_entries WHERE swarm = ? AND path >= ? AND path < ?",
        );
        for (const prefix of delta.deleteChildrenOnly) {
          deleteChildren.run(swarm, `${prefix}/`, `${prefix}0`);
        }
      }
      const upsert = this.db.prepare(
        "INSERT OR REPLACE INTO swarm_search_entries (swarm, path, cid, kind, title, description, schema_cid, path_lower, title_lower, description_lower) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const entry of delta.upserts) {
        upsert.run(
          swarm,
          entry.path,
          entry.cid,
          entry.kind,
          entry.title,
          entry.description,
          entry.schemaCid,
          entry.path.toLowerCase(),
          entry.title !== null ? entry.title.toLowerCase() : null,
          entry.description !== null ? entry.description.toLowerCase() : null,
        );
      }
      this.db
        .prepare(
          "INSERT OR REPLACE INTO swarm_search_state (swarm, head_cid, indexed_at) VALUES (?, ?, ?)",
        )
        .run(swarm, delta.headCid, delta.indexedAt);
    });
  }
  querySearchIndex(
    swarm: string,
    params: SearchIndexQuery,
  ): SearchIndexQueryResult | null {
    this.db.exec("BEGIN");
    try {
      const stateRow = this.db
        .prepare(
          "SELECT head_cid, indexed_at FROM swarm_search_state WHERE swarm = ?",
        )
        .get(swarm);
      if (!stateRow) {
        this.db.exec("COMMIT");
        return null;
      }
      const needle = params.q.toLowerCase();
      const conditions: string[] = [
        "swarm = ?",
        "(instr(path_lower, ?) > 0 OR (title_lower IS NOT NULL AND instr(title_lower, ?) > 0) OR (description_lower IS NOT NULL AND instr(description_lower, ?) > 0))",
      ];
      const whereValues: (string | number)[] = [swarm, needle, needle, needle];
      if (params.prefix !== undefined) {
        conditions.push("(path = ? OR (path >= ? AND path < ?))");
        whereValues.push(
          params.prefix,
          `${params.prefix}/`,
          `${params.prefix}0`,
        );
      }
      if (params.kind !== "all") {
        conditions.push("kind = ?");
        whereValues.push(params.kind);
      }
      if (params.schemaCid !== undefined) {
        conditions.push("schema_cid = ?");
        whereValues.push(params.schemaCid);
      }
      const whereSql = conditions.join(" AND ");
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM swarm_search_entries WHERE ${whereSql}`,
        )
        .get(...whereValues);
      const total = Number(countRow?.total ?? 0);
      const needleLen = needle.length;
      const rows = this.db
        .prepare(
          `SELECT path, cid, kind, title, description, schema_cid
           FROM swarm_search_entries
           WHERE ${whereSql}
           ORDER BY
             CASE
               WHEN path_lower = ? THEN 0
               WHEN substr(path_lower, 1, ?) = ? THEN 1
               WHEN title_lower IS NOT NULL AND title_lower = ? THEN 2
               WHEN title_lower IS NOT NULL AND substr(title_lower, 1, ?) = ? THEN 3
               WHEN instr(path_lower, ?) > 0 THEN 4
               WHEN title_lower IS NOT NULL AND instr(title_lower, ?) > 0 THEN 5
               ELSE 6
             END ASC,
             path ASC
           LIMIT ? OFFSET ?`,
        )
        .all(
          ...whereValues,
          needle,
          needleLen,
          needle,
          needle,
          needleLen,
          needle,
          needle,
          needle,
          params.limit,
          params.offset,
        );
      this.db.exec("COMMIT");
      const matches: SearchIndexMatch[] = rows.map((row) => {
        const kind = String(row.kind) as SearchEntryKind;
        const match: SearchIndexMatch = {
          path: String(row.path),
          cid: String(row.cid),
          kind,
        };
        if (
          kind === "bundle" &&
          typeof row.title === "string" &&
          typeof row.description === "string" &&
          typeof row.schema_cid === "string"
        ) {
          match.bundle = {
            title: row.title,
            description: row.description,
            schemaCid: row.schema_cid,
          };
        }
        return match;
      });
      return {
        headCid: String(stateRow.head_cid),
        indexedAt: String(stateRow.indexed_at),
        total,
        matches,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  projectedSwarmRegistrations(
    binding: SwarmProjection,
    schemaCid?: string,
  ): Association[] {
    return this.transaction(() => {
      this.checkProjection(binding);
      const rows =
        schemaCid === undefined
          ? this.db
              .prepare(
                "SELECT schema_cid,app_cid,argv FROM swarm_projection_registrations WHERE account=? AND swarm=? AND version=?",
              )
              .all(binding.account, binding.swarm, projectionVersion)
          : this.db
              .prepare(
                "SELECT schema_cid,app_cid,argv FROM swarm_projection_registrations WHERE account=? AND swarm=? AND version=? AND schema_cid=?",
              )
              .all(
                binding.account,
                binding.swarm,
                projectionVersion,
                schemaCid,
              );
      return rows
        .map((row) => ({
          schemaCid: String(row.schema_cid),
          appCid: String(row.app_cid),
          argv: JSON.parse(String(row.argv)) as string[],
        }))
        .sort((left, right) => left.schemaCid.localeCompare(right.schemaCid));
    });
  }
  resolve(value: string, schema = false): string {
    try {
      return exactCid(value, schema);
    } catch (error) {
      try {
        CID.parse(value);
      } catch {
        if (isBuiltinReference(value)) {
          const parsed = parseBuiltinUri(value)!;
          if (parsed.kind === "app") {
            const entry = this.builtinApp(parsed.uri);
            if (entry) {
              if (schema) return entry.schemaCid;
              return exactCid(entry.cid, schema);
            }
          } else {
            const schemaCid = BUILTIN_SCHEMA_CIDS.get(parsed.uri);
            if (schemaCid) return exactCid(schemaCid, schema);
          }
        }
        throw new HostError(
          `Unknown CID or packaged builtin reference "${value}". Local content aliases are unsupported; use an exact CID, builtin://<app>, builtin://schema/<name>, or a Swarm IPAB URI.`,
        );
      }
      throw error;
    }
  }
  builtinApps(): BuiltinAppEntry[] {
    return [...this.builtins];
  }
  builtinApp(uriOrName: string): BuiltinAppEntry | undefined {
    return this.builtins.find(
      (entry) => entry.uri === uriOrName || entry.name === uriOrName,
    );
  }
  isLegacyPinHoldOwner(owner: string): boolean {
    return (
      owner.startsWith(`ipab:${this.identity}:pin:`) ||
      /^ipab:[^:]+:pin:/i.test(owner)
    );
  }
  dropLegacyPinTables(): void {
    this.db.exec(`
      DROP TABLE IF EXISTS content_pins;
      DROP TABLE IF EXISTS legacy_named_pins;
      DROP TABLE IF EXISTS named_pins;
    `);
  }
  runs(): RunRecord[] {
    return this.db
      .prepare("SELECT value FROM runs")
      .all()
      .map((row) => JSON.parse(String(row.value)) as RunRecord);
  }
  private matchingRunIds(prefix: string): string[] {
    // Prefixes are literal identifiers, not GLOB patterns.
    const pattern = `${prefix.replaceAll("[", "[[]").replaceAll("*", "[*]").replaceAll("?", "[?]")}*`;
    return this.db
      .prepare("SELECT id FROM runs WHERE id GLOB ? ORDER BY id LIMIT 2")
      .all(pattern)
      .map((row) => String(row.id));
  }
  shortRunId(id: string): string {
    let length = Math.min(8, id.length);
    while (
      length < id.length &&
      this.matchingRunIds(id.slice(0, length)).length > 1
    )
      length++;
    return id.slice(0, length);
  }
  resolveRunId(value: string): string {
    if (this.db.prepare("SELECT id FROM runs WHERE id=?").get(value))
      return value;
    if (value.length >= 8) {
      const matches = this.matchingRunIds(value);
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1)
        throw new HostError(
          `Ambiguous run ID prefix "${value}"; use more characters or the full ID.`,
        );
    }
    throw new HostError(
      `Execution record "${value}" does not exist. Run ipab history list.`,
    );
  }
  run(id: string): RunRecord {
    const row = this.db.prepare("SELECT value FROM runs WHERE id=?").get(id);
    if (!row)
      throw new HostError(
        `Execution record "${id}" does not exist. Run ipab history list.`,
      );
    return JSON.parse(String(row.value)) as RunRecord;
  }
  saveRun(record: RunRecord): void {
    this.db
      .prepare("INSERT OR REPLACE INTO runs VALUES (?,?)")
      .run(record.id, JSON.stringify(record));
  }
  deleteRun(id: string): void {
    this.db.prepare("DELETE FROM runs WHERE id=?").run(id);
  }
  holds(): Hold[] {
    return this.db
      .prepare("SELECT owner,value FROM holds")
      .all()
      .map((row) => persistedHold(String(row.value), String(row.owner)));
  }
  hold(owner: string): Hold | undefined {
    const row = this.db
      .prepare("SELECT value FROM holds WHERE owner=?")
      .get(owner);
    return row ? persistedHold(String(row.value), owner) : undefined;
  }
  saveHold(hold: Hold): void {
    this.db
      .prepare("INSERT OR REPLACE INTO holds VALUES (?,?)")
      .run(hold.owner, JSON.stringify(hold));
  }
  deleteHold(owner: string): void {
    this.db.prepare("DELETE FROM holds WHERE owner=?").run(owner);
  }
  getOpenDraft(targetKey: string): OpenDraftRecord | null {
    const row = this.db
      .prepare(
        "SELECT target_key, draft_path, target_uri, app_cid, base_cid, draft_cid, revision, updated_at FROM open_drafts WHERE target_key = ?",
      )
      .get(targetKey);
    if (!row) return null;
    return {
      targetKey: String(row.target_key),
      draftPath: String(row.draft_path),
      targetUri: typeof row.target_uri === "string" ? row.target_uri : null,
      appCid: String(row.app_cid),
      baseCid: String(row.base_cid),
      draftCid: String(row.draft_cid),
      revision: Number(row.revision),
      updatedAt: String(row.updated_at),
    };
  }
  upsertOpenDraft(record: OpenDraftRecord): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO open_drafts (target_key, draft_path, target_uri, app_cid, base_cid, draft_cid, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        record.targetKey,
        record.draftPath,
        record.targetUri,
        record.appCid,
        record.baseCid,
        record.draftCid,
        record.revision,
        record.updatedAt,
      );
  }
  deleteOpenDraft(targetKey: string): boolean {
    const result = this.db
      .prepare("DELETE FROM open_drafts WHERE target_key = ?")
      .run(targetKey);
    return Number(result.changes) > 0;
  }
  listOpenDrafts(): OpenDraftRecord[] {
    const rows = this.db
      .prepare(
        "SELECT target_key, draft_path, target_uri, app_cid, base_cid, draft_cid, revision, updated_at FROM open_drafts ORDER BY updated_at DESC, target_key ASC",
      )
      .all();
    return rows.map((row) => ({
      targetKey: String(row.target_key),
      draftPath: String(row.draft_path),
      targetUri: typeof row.target_uri === "string" ? row.target_uri : null,
      appCid: String(row.app_cid),
      baseCid: String(row.base_cid),
      draftCid: String(row.draft_cid),
      revision: Number(row.revision),
      updatedAt: String(row.updated_at),
    }));
  }
  getSessionNote(sessionId: string): SessionNoteSnapshot {
    const row = this.db
      .prepare(
        "SELECT note, updated_at, version FROM session_notes WHERE session_id = ?",
      )
      .get(sessionId);
    if (!row) return EMPTY_SESSION_NOTE_SNAPSHOT;
    return {
      note: typeof row.note === "string" ? row.note : null,
      noteUpdatedAt: String(row.updated_at),
      noteVersion: Number(row.version),
    };
  }
  getSessionNotes(
    sessionIds?: readonly string[],
  ): Map<string, SessionNoteSnapshot> {
    const map = new Map<string, SessionNoteSnapshot>();
    if (sessionIds === undefined) {
      const rows = this.db
        .prepare(
          "SELECT session_id, note, updated_at, version FROM session_notes",
        )
        .all();
      for (const row of rows) {
        map.set(String(row.session_id), {
          note: typeof row.note === "string" ? row.note : null,
          noteUpdatedAt: String(row.updated_at),
          noteVersion: Number(row.version),
        });
      }
      return map;
    }
    const uniqueIds = [...new Set(sessionIds)];
    if (uniqueIds.length === 0) return map;
    const chunkSize = 500;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT session_id, note, updated_at, version FROM session_notes WHERE session_id IN (${placeholders})`,
        )
        .all(...chunk);
      for (const row of rows) {
        map.set(String(row.session_id), {
          note: typeof row.note === "string" ? row.note : null,
          noteUpdatedAt: String(row.updated_at),
          noteVersion: Number(row.version),
        });
      }
    }
    return map;
  }
  setSessionNote(
    sessionId: string,
    rawNote: unknown,
    rawExpectedNoteVersion: unknown,
  ): SetSessionNoteResult {
    const normalizedNote = normalizeSessionNote(rawNote);
    const expectedNoteVersion = parseExpectedNoteVersion(
      rawExpectedNoteVersion,
    );
    try {
      return this.transaction(() => {
        const row = this.db
          .prepare(
            "SELECT note, updated_at, version FROM session_notes WHERE session_id = ?",
          )
          .get(sessionId);
        const currentNote =
          row && typeof row.note === "string" ? row.note : null;
        const currentUpdatedAt = row ? String(row.updated_at) : null;
        const currentVersion = row ? Number(row.version) : 0;

        if (currentVersion !== expectedNoteVersion) {
          throw new HostError(
            `Session note version conflict for "${sessionId}": expected ${String(expectedNoteVersion)}, current ${String(currentVersion)}.`,
            1,
            "NOTE_VERSION_CONFLICT",
            "session",
            {
              sessionId,
              expectedNoteVersion,
              currentNoteVersion: currentVersion,
              currentNote,
              currentNoteUpdatedAt: currentUpdatedAt,
            },
          );
        }

        if (normalizedNote === currentNote) {
          return {
            sessionId,
            note: currentNote,
            noteUpdatedAt: currentUpdatedAt,
            noteVersion: currentVersion,
            changed: false,
            event: null,
          };
        }

        const nextVersion = currentVersion + 1;
        const now = new Date().toISOString();

        this.db
          .prepare(
            `INSERT INTO session_notes (session_id, note, updated_at, version)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET
               note = excluded.note,
               updated_at = excluded.updated_at,
               version = excluded.version`,
          )
          .run(sessionId, normalizedNote, now, nextVersion);

        this.db
          .prepare(
            `INSERT INTO session_note_events (session_id, seq, created_at, previous_note, next_note)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(sessionId, nextVersion, now, currentNote, normalizedNote);

        const event: SessionNoteEvent = {
          seq: nextVersion,
          createdAt: now,
          previousNote: currentNote,
          nextNote: normalizedNote,
        };

        return {
          sessionId,
          note: normalizedNote,
          noteUpdatedAt: now,
          noteVersion: nextVersion,
          changed: true,
          event,
        };
      });
    } catch (cause) {
      if (cause instanceof HostError) throw cause;
      const busy = isSqliteBusyError(cause);
      throw new HostError(
        `Failed to persist session note: ${cause instanceof Error ? cause.message : String(cause)}`,
        1,
        "NOTE_PERSIST_FAILED",
        "session",
        {
          sessionId,
          ...(busy ? { busy: true } : {}),
        },
      );
    }
  }
  listSessionNoteEvents(
    sessionId: string,
    params: SessionNoteHistoryParams = {},
  ): SessionNoteHistoryResponse {
    const normalized = normalizeSessionNoteHistoryParams(params);
    const current = this.getSessionNote(sessionId);
    const countRow = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM session_note_events WHERE session_id = ?",
      )
      .get(sessionId);
    const totalEvents = Number(countRow?.count ?? 0);

    const fetchLimit = normalized.limit + 1;
    let rawRows: Record<string, unknown>[];
    if (normalized.order === "desc") {
      if (normalized.beforeSeq !== undefined) {
        rawRows = this.db
          .prepare(
            "SELECT seq, created_at, previous_note, next_note FROM session_note_events WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
          )
          .all(sessionId, normalized.beforeSeq, fetchLimit);
      } else {
        rawRows = this.db
          .prepare(
            "SELECT seq, created_at, previous_note, next_note FROM session_note_events WHERE session_id = ? ORDER BY seq DESC LIMIT ?",
          )
          .all(sessionId, fetchLimit);
      }
    } else if (normalized.afterSeq !== undefined) {
      rawRows = this.db
        .prepare(
          "SELECT seq, created_at, previous_note, next_note FROM session_note_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
        )
        .all(sessionId, normalized.afterSeq, fetchLimit);
    } else {
      rawRows = this.db
        .prepare(
          "SELECT seq, created_at, previous_note, next_note FROM session_note_events WHERE session_id = ? ORDER BY seq ASC LIMIT ?",
        )
        .all(sessionId, fetchLimit);
    }

    const hasMore = rawRows.length > normalized.limit;
    const sliced = hasMore ? rawRows.slice(0, normalized.limit) : rawRows;
    const events: SessionNoteEvent[] = sliced.map((row) => ({
      seq: Number(row.seq),
      createdAt: String(row.created_at),
      previousNote:
        typeof row.previous_note === "string" ? row.previous_note : null,
      nextNote: typeof row.next_note === "string" ? row.next_note : null,
    }));
    const nextCursorSeq =
      hasMore && events.length > 0 ? events.at(-1)!.seq : null;

    return {
      sessionId,
      note: current.note,
      noteUpdatedAt: current.noteUpdatedAt,
      noteVersion: current.noteVersion,
      totalEvents,
      order: normalized.order,
      events,
      nextCursorSeq,
    };
  }
  deleteSessionNotes(sessionId: string): void {
    this.db
      .prepare("DELETE FROM session_notes WHERE session_id = ?")
      .run(sessionId);
    this.db
      .prepare("DELETE FROM session_note_events WHERE session_id = ?")
      .run(sessionId);
  }
}
