import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CID } from "multiformats/cid";
import type { StoreConfiguration } from "@ipab/ipfs-store";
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
  pinName(value);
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
export type PinMetadata =
  | { kind: "bundle"; title: string; schemaCid: string }
  | { kind: "schema"; title: string; schemaCid: string }
  | { kind: "content"; title: null; schemaCid: null };
export interface NamedPin {
  name: string;
  cid: string;
  owner: string;
  status: "pending" | "ready" | "deleting";
  metadata: PinMetadata | null;
  builtin?: true;
}
export interface ContentPin {
  reference: string;
  owner: string;
  cid: string | null;
  targetCid: string | null;
  swarm: string | null;
  name: string | null;
  status: "pending" | "ready" | "deleting";
  freshness: "current" | "stale" | "missing";
  error: string | null;
}
export function bundlePinMetadata(pin: NamedPin) {
  if (pin.status !== "ready" || !pin.metadata)
    throw new HostError(
      `Packaged reference "${pin.name}" is ${pin.status}; reinstall a verified CLI package before using it.`,
    );
  if (pin.metadata.kind !== "bundle")
    throw new HostError(`Packaged reference "${pin.name}" is not a Bundle.`);
  return pin.metadata;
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

export function pinName(value: string, builtin = false): void {
  if (value.startsWith("builtin:")) {
    if (builtin && /^builtin:[A-Za-z][A-Za-z0-9._-]*$/.test(value)) return;
    syntax(
      "Built-in pins are read-only and cannot be added, deleted or renamed.",
    );
  }
  if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(value))
    syntax("Invalid pin name; builtin names are reserved.");
  try {
    CID.parse(value);
  } catch {
    return;
  }
  syntax("A pin name must not itself be a CID.");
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

const STATE_SCHEMA_VERSION = 1;

export class State {
  readonly db: DatabaseSync;
  readonly identity: string;
  readonly directory: string;
  readonly legacyRegistrationCount: number;
  readonly legacyPinCount: number;
  constructor(
    directory: string,
    private readonly builtins: readonly NamedPin[] = [],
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
              "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('aliases','named_pins','registrations','legacy_user_registrations')",
            )
            .all()
            .map((row) => String(row.name)),
        );
        if (
          !legacyTables.has("aliases") &&
          !legacyTables.has("named_pins") &&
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
      CREATE TABLE IF NOT EXISTS content_pins (reference TEXT PRIMARY KEY, owner TEXT UNIQUE NOT NULL, value TEXT NOT NULL);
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
      CREATE TABLE IF NOT EXISTS local_swarm (id INTEGER PRIMARY KEY CHECK (id = 1), head_cid TEXT NOT NULL, value_cid TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
        this.transaction(() => {
          if (
            this.db
              .prepare(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_pins'",
              )
              .get()
          ) {
            if (
              this.db
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_named_pins'",
                )
                .get()
            )
              throw new HostError(
                "Both named_pins and legacy_named_pins exist; preserve both and resolve the archive conflict before retrying.",
              );
            this.db.exec("ALTER TABLE named_pins RENAME TO legacy_named_pins");
          }
          this.db.exec(
            "CREATE TABLE IF NOT EXISTS legacy_named_pins (name TEXT PRIMARY KEY, owner TEXT UNIQUE NOT NULL, value TEXT NOT NULL)",
          );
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
      this.legacyPinCount = Number(
        this.db
          .prepare("SELECT COUNT(*) AS count FROM legacy_named_pins")
          .get()!.count,
      );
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
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  config({ includeSecrets = true }: { includeSecrets?: boolean } = {}): Partial<
    Record<ConfigKey, ConfigValue>
  > {
    const entries = this.db
      .prepare(
        includeSecrets
          ? "SELECT key,value FROM config"
          : "SELECT key,value FROM config WHERE key != 'pointers.apiKey'",
      )
      .all();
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
        const pin = value.startsWith("builtin:") ? this.pin(value) : undefined;
        if (pin) {
          const metadata = bundlePinMetadata(pin);
          if (schema) return metadata.schemaCid;
          return exactCid(pin.cid, schema);
        }
        throw new HostError(
          `Unknown CID or packaged builtin reference "${value}". Local content aliases are unsupported; use an exact CID or a Swarm IPAB URI.`,
        );
      }
      throw error;
    }
  }
  pins(): NamedPin[] {
    return [...this.builtins];
  }
  pin(name: string): NamedPin | undefined {
    const builtin = this.builtins.find((pin) => pin.name === name);
    if (builtin) return builtin;
    return undefined;
  }
  private readPin(name: string, owner: string, value: string): NamedPin {
    const data = object(JSON.parse(value) as unknown, "named pin");
    if (
      data.name !== name ||
      data.owner !== owner ||
      typeof data.cid !== "string" ||
      (data.status !== "pending" &&
        data.status !== "ready" &&
        data.status !== "deleting")
    )
      throw new HostError("Invalid persisted named pin; recovery is blocked.");
    exactCid(data.cid);
    let metadata: PinMetadata | null = null;
    if (data.metadata !== null) {
      const value = object(data.metadata, "pin type metadata");
      if (value.kind === "content") {
        if (value.title !== null || value.schemaCid !== null)
          throw new HostError("Invalid persisted pin type metadata.");
        metadata = { kind: "content", title: null, schemaCid: null };
      } else {
        if (
          (value.kind !== "bundle" && value.kind !== "schema") ||
          typeof value.title !== "string" ||
          !value.title.trim() ||
          typeof value.schemaCid !== "string"
        )
          throw new HostError("Invalid persisted pin type metadata.");
        metadata = {
          kind: value.kind,
          title: value.title,
          schemaCid: exactCid(value.schemaCid, true),
        };
      }
    } else if (data.status === "ready")
      throw new HostError("Ready pin is missing type metadata.");
    return {
      name,
      cid: data.cid,
      owner,
      status: data.status,
      metadata,
    };
  }
  archivedPins(): NamedPin[] {
    return this.db
      .prepare("SELECT name,owner,value FROM legacy_named_pins ORDER BY name")
      .all()
      .map((row) =>
        this.readPin(String(row.name), String(row.owner), String(row.value)),
      );
  }
  contentPins(): ContentPin[] {
    return this.db
      .prepare(
        "SELECT reference,owner,value FROM content_pins ORDER BY reference",
      )
      .all()
      .map((row) => {
        const pin = JSON.parse(String(row.value)) as ContentPin;
        if (
          pin.reference !== row.reference ||
          pin.owner !== row.owner ||
          !["pending", "ready", "deleting"].includes(pin.status) ||
          !["current", "stale", "missing"].includes(pin.freshness) ||
          (pin.error !== null && typeof pin.error !== "string") ||
          (pin.cid !== null && typeof pin.cid !== "string") ||
          (pin.targetCid !== null && typeof pin.targetCid !== "string") ||
          (pin.swarm !== null && typeof pin.swarm !== "string") ||
          (pin.name !== null && typeof pin.name !== "string")
        )
          throw new HostError(
            "Invalid persisted content pin; recovery is blocked.",
          );
        if (pin.cid) exactCid(pin.cid);
        if (pin.targetCid) exactCid(pin.targetCid);
        if (pin.swarm) swarmUrl(pin.swarm);
        if (
          (pin.swarm === null) !== (pin.name === null) ||
          (pin.swarm === null &&
            (exactCid(pin.reference) !== pin.reference ||
              (pin.cid !== null && pin.cid !== pin.reference))) ||
          (pin.swarm !== null &&
            (!pin.reference.startsWith("ipab://") ||
              (pin.name === "" &&
                !/^ipab:\/\/[^/]+\/$/u.test(pin.reference)))) ||
          (pin.status === "ready" && (!pin.cid || !pin.targetCid))
        )
          throw new HostError(
            "Invalid persisted pin reference/version binding; recovery is blocked.",
          );
        return pin;
      });
  }
  contentPin(reference: string): ContentPin | undefined {
    return this.contentPins().find((pin) => pin.reference === reference);
  }
  saveContentPin(pin: ContentPin): void {
    if (
      !this.db
        .prepare(
          "INSERT INTO content_pins VALUES (?,?,?) ON CONFLICT(reference) DO UPDATE SET value=excluded.value WHERE owner=excluded.owner",
        )
        .run(pin.reference, pin.owner, JSON.stringify(pin)).changes
    )
      throw new HostError("Content pin reference is occupied.");
  }
  deleteContentPin(reference: string): void {
    this.db
      .prepare("DELETE FROM content_pins WHERE reference=?")
      .run(reference);
  }
  isPinOwner(owner: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM content_pins WHERE owner=? UNION ALL SELECT 1 FROM legacy_named_pins WHERE owner=?",
        )
        .get(owner, owner),
    );
  }
  deletePin(name: string): void {
    pinName(name);
    this.db.prepare("DELETE FROM legacy_named_pins WHERE name=?").run(name);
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
}
