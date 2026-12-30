import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { ManagedHomeStore } from "./managed-home-store.js";

export type L1StoreErrorCode =
  | "IDENTITY_UNKNOWN"
  | "WORKSPACE_MISMATCH"
  | "NOT_FOUND"
  | "CONFLICT"
  | "VERSION_CONFLICT"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE";

export class L1StoreError extends Error {
  readonly code: L1StoreErrorCode;

  constructor(code: L1StoreErrorCode, message: string) {
    super(message);
    this.name = "L1StoreError";
    this.code = code;
  }
}

export type OwnerKind = "service" | "activity";
export type RestartPolicy = "always" | "on-failure" | "never";
export type ServiceDesired = "running" | "stopped";
export type ServiceRuntimeStatus =
  | "stopped"
  | "starting"
  | "running"
  | "retrying"
  | "reconciling"
  | "failed"
  | "blocked_trust";

export type ActivityLifecycle =
  "active" | "idle" | "stopping" | "stopped" | "blocked_trust";
export type ActivityProcessState =
  "absent" | "starting" | "running" | "stopping" | "exited" | "lost";
export type ActivityLinkState = "detached" | "attached" | "degraded";
export type ActivityOperationState = "idle" | "busy" | "failed";

export type InstanceClaimPhase =
  "claiming" | "launching" | "running" | "stopping";

export type RunStatus =
  | "intent"
  | "starting"
  | "running"
  | "stopping"
  | "exited"
  | "lost"
  | "start_unknown"
  | "blocked_trust";

export type StopIntent =
  | "none"
  | "user_stop"
  | "user_suspend"
  | "trust_revoke"
  | "shutdown"
  | "reconcile_dedup"
  | "evict";

export type OperationStatus = "pending" | "succeeded" | "failed";

export interface WorkspaceRecord {
  readonly stateHash: string;
  readonly deviceId: string;
  readonly workbenchRunId: string;
  readonly kernelBoot: string | null;
  readonly kernelPid: number | null;
  readonly lastCursor: string | null;
  readonly trustPendingRevision: string | null;
  readonly shutdownFence: boolean;
  readonly updatedAt: string;
}

export interface BindWorkspaceResult {
  readonly workspace: WorkspaceRecord;
  readonly deviceChanged: boolean;
  readonly isolatedPreviousGrants: number;
}

export interface ServiceRecord {
  readonly serviceId: string;
  readonly configRevision: number;
  readonly appCid: string;
  readonly argvTemplate: readonly string[];
  readonly restartPolicy: RestartPolicy;
  readonly contractVersion: string;
  readonly enabled: boolean;
  readonly desired: ServiceDesired;
  readonly updatedAt: string;
}

export interface LaunchGrantRecord {
  readonly grantId: string;
  readonly ownerKind: OwnerKind;
  readonly ownerId: string;
  readonly deviceId: string;
  readonly appCid: string;
  readonly argv: readonly string[];
  readonly contractVersion: string;
  readonly approvedEpoch: string;
  readonly approvedBarrier: string;
  readonly active: boolean;
  readonly revokedReason: string | null;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface ServiceRuntimeRecord {
  readonly serviceId: string;
  readonly runGeneration: number;
  readonly status: ServiceRuntimeStatus;
  readonly failureWindowStartedAt: string | null;
  readonly consecutiveFailures: number;
  readonly totalRestarts: number;
  readonly nextRetryAt: string | null;
  readonly lastError: string | null;
  readonly updatedAt: string;
}

export interface ActivityRecord {
  readonly activityId: string;
  readonly appCid: string;
  readonly targetId: string | null;
  readonly lifecycle: ActivityLifecycle;
  readonly processState: ActivityProcessState;
  readonly linkState: ActivityLinkState;
  readonly operationState: ActivityOperationState;
  readonly detachedSince: string | null;
  readonly lastInteractionAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ActivityEventKind = "message" | "context" | "terminal";

export type ActivityTerminalReason =
  | "killed"
  | "suspended"
  | "reclaimed"
  | "exited"
  | "trust_revoked"
  | "host_restarted"
  | "host_shutdown"
  | "legacy_stopped";

export interface ActivityEventRecord {
  readonly activityId: string;
  readonly seq: number;
  readonly kind: ActivityEventKind;
  readonly at: string;
  readonly payload: unknown;
  readonly reason: ActivityTerminalReason | null;
  readonly submissionId: string | null;
}

export interface AppendActivityEventResult {
  readonly event: ActivityEventRecord;
  readonly idempotentReplay: boolean;
}

export interface AppendTerminalActivityEventResult {
  readonly event: ActivityEventRecord;
  readonly inserted: boolean;
}

export interface ActivityEventPageResult {
  readonly events: readonly ActivityEventRecord[];
  readonly nextSeq: number;
  readonly hasMore: boolean;
}

export interface AttachmentRecord {
  readonly attachmentId: string;
  readonly activityId: string;
  readonly participantId: string;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface InstanceClaimRecord {
  readonly instanceKey: string;
  readonly ownerKind: OwnerKind;
  readonly ownerId: string;
  readonly runGeneration: number;
  readonly phase: InstanceClaimPhase;
  readonly claimedAt: string;
  readonly updatedAt: string;
}

export interface RunRecord {
  readonly runId: string;
  readonly ownerKind: OwnerKind;
  readonly ownerId: string;
  readonly runGeneration: number;
  readonly appCid: string;
  readonly argv: readonly string[];
  readonly grantId: string | null;
  readonly approvedEpoch: string;
  readonly approvedBarrier: string;
  readonly kernelBoot: string | null;
  readonly sessionId: string | null;
  readonly status: RunStatus;
  readonly stopIntent: StopIntent;
  readonly exitKind: string | null;
  readonly exitCode: number | null;
  readonly exitSignal: number | null;
  readonly exitAttribution: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OperationRecord {
  readonly operationId: string;
  readonly kind: string;
  readonly targetId: string;
  readonly payloadHash: string;
  readonly status: OperationStatus;
  readonly resultJson: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NoteRecord {
  readonly activityId: string;
  readonly version: number;
  readonly content: string | null;
  readonly author: string;
  readonly operationId: string;
  readonly timestamp: string;
}

export interface AppendNoteResult {
  readonly note: NoteRecord;
  readonly idempotentReplay: boolean;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state_hash TEXT NOT NULL,
  device_id TEXT NOT NULL,
  workbench_run_id TEXT NOT NULL,
  kernel_boot TEXT,
  kernel_pid INTEGER,
  last_cursor TEXT,
  trust_pending_revision TEXT,
  shutdown_fence INTEGER NOT NULL DEFAULT 0 CHECK (shutdown_fence IN (0, 1)),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS service (
  service_id TEXT PRIMARY KEY,
  config_revision INTEGER NOT NULL DEFAULT 1 CHECK (config_revision >= 1),
  app_cid TEXT NOT NULL,
  argv_template_json TEXT NOT NULL,
  restart_policy TEXT NOT NULL CHECK (restart_policy IN ('always', 'on-failure', 'never')),
  contract_version TEXT NOT NULL DEFAULT '1',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  desired TEXT NOT NULL DEFAULT 'stopped' CHECK (desired IN ('running', 'stopped')),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS launch_grant (
  grant_id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('service', 'activity')),
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  app_cid TEXT NOT NULL,
  argv_json TEXT NOT NULL,
  contract_version TEXT NOT NULL,
  approved_epoch TEXT NOT NULL,
  approved_barrier TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  revoked_reason TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_launch_grant_active_owner
  ON launch_grant (owner_kind, owner_id)
  WHERE active = 1;

CREATE TABLE IF NOT EXISTS service_runtime (
  service_id TEXT PRIMARY KEY REFERENCES service(service_id) ON DELETE CASCADE,
  run_generation INTEGER NOT NULL DEFAULT 0 CHECK (run_generation >= 0),
  status TEXT NOT NULL DEFAULT 'stopped'
    CHECK (status IN ('stopped', 'starting', 'running', 'retrying', 'reconciling', 'failed', 'blocked_trust')),
  failure_window_started_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  total_restarts INTEGER NOT NULL DEFAULT 0 CHECK (total_restarts >= 0),
  next_retry_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity (
  activity_id TEXT PRIMARY KEY,
  app_cid TEXT NOT NULL,
  target_id TEXT,
  lifecycle TEXT NOT NULL
    CHECK (lifecycle IN ('active', 'idle', 'stopping', 'stopped', 'blocked_trust')),
  process_state TEXT NOT NULL
    CHECK (process_state IN ('absent', 'starting', 'running', 'stopping', 'exited', 'lost')),
  link_state TEXT NOT NULL
    CHECK (link_state IN ('detached', 'attached', 'degraded')),
  operation_state TEXT NOT NULL
    CHECK (operation_state IN ('idle', 'busy', 'failed')),
  detached_since TEXT,
  last_interaction_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_event (
  activity_id TEXT NOT NULL REFERENCES activity(activity_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('message', 'context', 'terminal')),
  at TEXT NOT NULL,
  payload_json TEXT,
  reason TEXT,
  submission_id TEXT,
  PRIMARY KEY (activity_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_activity_event_one_terminal
  ON activity_event (activity_id)
  WHERE kind = 'terminal';

CREATE UNIQUE INDEX IF NOT EXISTS idx_activity_event_submission
  ON activity_event (activity_id, submission_id)
  WHERE submission_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS attachment (
  attachment_id TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL REFERENCES activity(activity_id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attachment_activity_expiry
  ON attachment (activity_id, expires_at);

CREATE TABLE IF NOT EXISTS instance_claim (
  instance_key TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('service', 'activity')),
  owner_id TEXT NOT NULL,
  run_generation INTEGER NOT NULL CHECK (run_generation >= 0),
  phase TEXT NOT NULL CHECK (phase IN ('claiming', 'launching', 'running', 'stopping')),
  claimed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run (
  run_id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('service', 'activity')),
  owner_id TEXT NOT NULL,
  run_generation INTEGER NOT NULL CHECK (run_generation >= 0),
  app_cid TEXT NOT NULL,
  argv_json TEXT NOT NULL,
  grant_id TEXT REFERENCES launch_grant(grant_id),
  approved_epoch TEXT NOT NULL,
  approved_barrier TEXT NOT NULL,
  kernel_boot TEXT,
  session_id TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('intent', 'starting', 'running', 'stopping', 'exited', 'lost', 'start_unknown', 'blocked_trust')),
  stop_intent TEXT NOT NULL DEFAULT 'none'
    CHECK (stop_intent IN ('none', 'user_stop', 'user_suspend', 'trust_revoke', 'shutdown', 'reconcile_dedup', 'evict')),
  exit_kind TEXT,
  exit_code INTEGER,
  exit_signal INTEGER,
  exit_attribution TEXT,
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_run_boot_session
  ON run (kernel_boot, session_id)
  WHERE kernel_boot IS NOT NULL AND session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS operation (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS note_current (
  activity_id TEXT PRIMARY KEY REFERENCES activity(activity_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  content TEXT,
  author TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS note_history (
  activity_id TEXT NOT NULL REFERENCES activity(activity_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  content TEXT,
  author TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (activity_id, version)
);
`;

type SqlRow = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function optNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value);
}

function parseArgv(raw: unknown): string[] {
  const parsed: unknown = JSON.parse(str(raw));
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
    throw new L1StoreError(
      "INVALID_STATE",
      "Stored argv JSON is not a string array.",
    );
  }
  return parsed;
}

function mapWorkspace(row: SqlRow): WorkspaceRecord {
  return {
    stateHash: str(row.state_hash),
    deviceId: str(row.device_id),
    workbenchRunId: str(row.workbench_run_id),
    kernelBoot: optStr(row.kernel_boot),
    kernelPid: optNum(row.kernel_pid),
    lastCursor: optStr(row.last_cursor),
    trustPendingRevision: optStr(row.trust_pending_revision),
    shutdownFence: num(row.shutdown_fence) === 1,
    updatedAt: str(row.updated_at),
  };
}

function mapService(row: SqlRow): ServiceRecord {
  return {
    serviceId: str(row.service_id),
    configRevision: num(row.config_revision),
    appCid: str(row.app_cid),
    argvTemplate: parseArgv(row.argv_template_json),
    restartPolicy: str(row.restart_policy) as RestartPolicy,
    contractVersion: str(row.contract_version),
    enabled: num(row.enabled) === 1,
    desired: str(row.desired) as ServiceDesired,
    updatedAt: str(row.updated_at),
  };
}

function mapGrant(row: SqlRow): LaunchGrantRecord {
  return {
    grantId: str(row.grant_id),
    ownerKind: str(row.owner_kind) as OwnerKind,
    ownerId: str(row.owner_id),
    deviceId: str(row.device_id),
    appCid: str(row.app_cid),
    argv: parseArgv(row.argv_json),
    contractVersion: str(row.contract_version),
    approvedEpoch: str(row.approved_epoch),
    approvedBarrier: str(row.approved_barrier),
    active: num(row.active) === 1,
    revokedReason: optStr(row.revoked_reason),
    createdAt: str(row.created_at),
    revokedAt: optStr(row.revoked_at),
  };
}

function mapServiceRuntime(row: SqlRow): ServiceRuntimeRecord {
  return {
    serviceId: str(row.service_id),
    runGeneration: num(row.run_generation),
    status: str(row.status) as ServiceRuntimeStatus,
    failureWindowStartedAt: optStr(row.failure_window_started_at),
    consecutiveFailures: num(row.consecutive_failures),
    totalRestarts: num(row.total_restarts),
    nextRetryAt: optStr(row.next_retry_at),
    lastError: optStr(row.last_error),
    updatedAt: str(row.updated_at),
  };
}

function mapActivity(row: SqlRow): ActivityRecord {
  return {
    activityId: str(row.activity_id),
    appCid: str(row.app_cid),
    targetId: optStr(row.target_id),
    lifecycle: str(row.lifecycle) as ActivityLifecycle,
    processState: str(row.process_state) as ActivityProcessState,
    linkState: str(row.link_state) as ActivityLinkState,
    operationState: str(row.operation_state) as ActivityOperationState,
    detachedSince: optStr(row.detached_since),
    lastInteractionAt: str(row.last_interaction_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapActivityEvent(row: SqlRow): ActivityEventRecord {
  const rawPayload = optStr(row.payload_json);
  let payload: unknown = null;
  if (rawPayload !== null) {
    try {
      payload = JSON.parse(rawPayload) as unknown;
    } catch {
      payload = rawPayload;
    }
  }
  return {
    activityId: str(row.activity_id),
    seq: num(row.seq),
    kind: str(row.kind) as ActivityEventKind,
    at: str(row.at),
    payload,
    reason: optStr(row.reason) as ActivityTerminalReason | null,
    submissionId: optStr(row.submission_id),
  };
}

function mapAttachment(row: SqlRow): AttachmentRecord {
  return {
    attachmentId: str(row.attachment_id),
    activityId: str(row.activity_id),
    participantId: str(row.participant_id),
    expiresAt: str(row.expires_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapInstanceClaim(row: SqlRow): InstanceClaimRecord {
  return {
    instanceKey: str(row.instance_key),
    ownerKind: str(row.owner_kind) as OwnerKind,
    ownerId: str(row.owner_id),
    runGeneration: num(row.run_generation),
    phase: str(row.phase) as InstanceClaimPhase,
    claimedAt: str(row.claimed_at),
    updatedAt: str(row.updated_at),
  };
}

function mapRun(row: SqlRow): RunRecord {
  return {
    runId: str(row.run_id),
    ownerKind: str(row.owner_kind) as OwnerKind,
    ownerId: str(row.owner_id),
    runGeneration: num(row.run_generation),
    appCid: str(row.app_cid),
    argv: parseArgv(row.argv_json),
    grantId: optStr(row.grant_id),
    approvedEpoch: str(row.approved_epoch),
    approvedBarrier: str(row.approved_barrier),
    kernelBoot: optStr(row.kernel_boot),
    sessionId: optStr(row.session_id),
    status: str(row.status) as RunStatus,
    stopIntent: str(row.stop_intent) as StopIntent,
    exitKind: optStr(row.exit_kind),
    exitCode: optNum(row.exit_code),
    exitSignal: optNum(row.exit_signal),
    exitAttribution: optStr(row.exit_attribution),
    startedAt: optStr(row.started_at),
    endedAt: optStr(row.ended_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapOperation(row: SqlRow): OperationRecord {
  return {
    operationId: str(row.operation_id),
    kind: str(row.kind),
    targetId: str(row.target_id),
    payloadHash: str(row.payload_hash),
    status: str(row.status) as OperationStatus,
    resultJson: optStr(row.result_json),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function getL1StorePath(stateDir: string): string {
  return path.join(path.resolve(stateDir), "l1-host.sqlite");
}

export interface L1StoreOptions {
  readonly now?: () => string;
}

/**
 * Independent local SQLite store for L1 host shell using Node built-in `node:sqlite`.
 * Enforces WAL + FULL sync + foreign_keys and short transactions across all 7 entity groups.
 */
export class L1Store {
  readonly homes: ManagedHomeStore;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  private closed = false;
  private inTransaction = false;

  constructor(dbPath: string, options: L1StoreOptions = {}) {
    this.dbPath = dbPath;
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.homes = new ManagedHomeStore(this.db);
    this.db.exec(SCHEMA_SQL);
    this.ensureWorkspaceKernelPidColumn();
    this.ensureActivityDetachedSinceColumn();
    this.ensureRunStopIntentConstraint();
    this.sealLegacyStoppedActivities();
  }

  private ensureRunStopIntentConstraint(): void {
    const row = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run';",
      )
      .get() as SqlRow | undefined;
    const ddl = row ? optStr(row.sql) : null;
    if (!ddl || ddl.includes("'user_suspend'")) {
      return;
    }
    this.db.exec("PRAGMA foreign_keys = OFF;");
    try {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE run_migrated (
            run_id TEXT PRIMARY KEY,
            owner_kind TEXT NOT NULL CHECK (owner_kind IN ('service', 'activity')),
            owner_id TEXT NOT NULL,
            run_generation INTEGER NOT NULL CHECK (run_generation >= 0),
            app_cid TEXT NOT NULL,
            argv_json TEXT NOT NULL,
            grant_id TEXT REFERENCES launch_grant(grant_id),
            approved_epoch TEXT NOT NULL,
            approved_barrier TEXT NOT NULL,
            kernel_boot TEXT,
            session_id TEXT,
            status TEXT NOT NULL
              CHECK (status IN ('intent', 'starting', 'running', 'stopping', 'exited', 'lost', 'start_unknown', 'blocked_trust')),
            stop_intent TEXT NOT NULL DEFAULT 'none'
              CHECK (stop_intent IN ('none', 'user_stop', 'user_suspend', 'trust_revoke', 'shutdown', 'reconcile_dedup', 'evict')),
            exit_kind TEXT,
            exit_code INTEGER,
            exit_signal INTEGER,
            exit_attribution TEXT,
            started_at TEXT,
            ended_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          INSERT INTO run_migrated SELECT * FROM run;
          DROP TABLE run;
          ALTER TABLE run_migrated RENAME TO run;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_run_boot_session
            ON run (kernel_boot, session_id)
            WHERE kernel_boot IS NOT NULL AND session_id IS NOT NULL;
        `);
      });
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  private ensureWorkspaceKernelPidColumn(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(workspace);")
      .all() as SqlRow[];
    if (!columns.some((col) => str(col.name) === "kernel_pid")) {
      this.db.exec("ALTER TABLE workspace ADD COLUMN kernel_pid INTEGER;");
    }
  }

  private ensureActivityDetachedSinceColumn(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(activity);")
      .all() as SqlRow[];
    if (!columns.some((col) => str(col.name) === "detached_since")) {
      this.db.exec("ALTER TABLE activity ADD COLUMN detached_since TEXT;");
    }
  }

  private sealLegacyStoppedActivities(): void {
    this.transaction(() => {
      const legacyStopped = this.db
        .prepare(
          `SELECT a.activity_id, a.updated_at
           FROM activity a
           WHERE a.lifecycle IN ('stopped', 'blocked_trust')
             AND NOT EXISTS (
               SELECT 1 FROM activity_event e
               WHERE e.activity_id = a.activity_id AND e.kind = 'terminal'
             )`,
        )
        .all() as SqlRow[];
      for (const row of legacyStopped) {
        const activityId = str(row.activity_id);
        const at = str(row.updated_at) || this.now();
        const tail = this.db
          .prepare(
            "SELECT COALESCE(MAX(seq), 0) AS tail_seq FROM activity_event WHERE activity_id = ?",
          )
          .get(activityId) as SqlRow | undefined;
        const nextSeq = num(tail?.tail_seq ?? 0) + 1;
        this.db
          .prepare(
            `INSERT INTO activity_event
             (activity_id, seq, kind, at, payload_json, reason, submission_id)
             VALUES (?, ?, 'terminal', ?, NULL, 'legacy_stopped', NULL)`,
          )
          .run(activityId, nextSeq, at);
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  getPragmas(): {
    journalMode: string;
    synchronous: number;
    foreignKeys: number;
  } {
    const jm = this.db.prepare("PRAGMA journal_mode;").get() as
      SqlRow | undefined;
    const sync = this.db.prepare("PRAGMA synchronous;").get() as
      SqlRow | undefined;
    const fk = this.db.prepare("PRAGMA foreign_keys;").get() as
      SqlRow | undefined;
    return {
      journalMode: str(jm?.journal_mode).toLowerCase(),
      synchronous: num(sync?.synchronous ?? 0),
      foreignKeys: num(fk?.foreign_keys ?? 0),
    };
  }

  transaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }
    this.inTransaction = true;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  // ── 1. Workspace & Identity Binding ────────────────────────────────────────

  getWorkspace(): WorkspaceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM workspace WHERE id = 1")
      .get() as SqlRow | undefined;
    return row ? mapWorkspace(row) : null;
  }

  bindWorkspace(input: {
    stateHash: string;
    deviceId: string;
    workbenchRunId: string;
    kernelBoot?: string | null;
    kernelPid?: number | null;
  }): BindWorkspaceResult {
    const stateHash = input.stateHash.trim();
    const deviceId = input.deviceId.trim();
    const workbenchRunId = input.workbenchRunId.trim();
    if (!stateHash || !deviceId || !workbenchRunId) {
      throw new L1StoreError(
        "IDENTITY_UNKNOWN",
        "Refusing workbench takeover without valid stateHash, deviceId, and workbenchRunId.",
      );
    }

    return this.transaction(() => {
      const existing = this.getWorkspace();
      const ts = this.now();

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO workspace
             (id, state_hash, device_id, workbench_run_id, kernel_boot, kernel_pid, last_cursor, trust_pending_revision, shutdown_fence, updated_at)
             VALUES (1, ?, ?, ?, ?, ?, NULL, NULL, 0, ?)`,
          )
          .run(
            stateHash,
            deviceId,
            workbenchRunId,
            input.kernelBoot ?? null,
            input.kernelPid ?? null,
            ts,
          );
        return {
          workspace: this.getWorkspace()!,
          deviceChanged: false,
          isolatedPreviousGrants: 0,
        };
      }

      if (existing.stateHash !== stateHash) {
        throw new L1StoreError(
          "WORKSPACE_MISMATCH",
          `L1 store belongs to stateHash ${existing.stateHash}, refusing takeover by ${stateHash}.`,
        );
      }

      if (existing.deviceId !== deviceId) {
        const res = this.db
          .prepare(
            `UPDATE launch_grant
             SET active = 0, revoked_reason = 'device_id_changed', revoked_at = ?
             WHERE active = 1`,
          )
          .run(ts);
        this.db
          .prepare(
            `UPDATE workspace
             SET device_id = ?, workbench_run_id = ?, kernel_boot = ?, kernel_pid = ?, last_cursor = NULL,
                 trust_pending_revision = NULL, shutdown_fence = 0, updated_at = ?
             WHERE id = 1`,
          )
          .run(
            deviceId,
            workbenchRunId,
            input.kernelBoot ?? null,
            input.kernelPid ?? null,
            ts,
          );
        return {
          workspace: this.getWorkspace()!,
          deviceChanged: true,
          isolatedPreviousGrants: Number(res.changes),
        };
      }

      const nextKernelPid =
        input.kernelPid !== undefined ? input.kernelPid : existing.kernelPid;
      this.db
        .prepare(
          `UPDATE workspace
           SET workbench_run_id = ?,
               kernel_boot = COALESCE(?, kernel_boot),
               kernel_pid = ?,
               shutdown_fence = 0,
               updated_at = ?
           WHERE id = 1`,
        )
        .run(workbenchRunId, input.kernelBoot ?? null, nextKernelPid, ts);
      return {
        workspace: this.getWorkspace()!,
        deviceChanged: false,
        isolatedPreviousGrants: 0,
      };
    });
  }

  updateWorkspaceState(patch: {
    kernelBoot?: string | null;
    kernelPid?: number | null;
    lastCursor?: string | null;
    trustPendingRevision?: string | null;
    shutdownFence?: boolean;
  }): WorkspaceRecord {
    return this.transaction(() => {
      const existing = this.getWorkspace();
      if (!existing) {
        throw new L1StoreError("NOT_FOUND", "Workspace is not initialized.");
      }
      const ts = this.now();
      this.db
        .prepare(
          `UPDATE workspace
           SET kernel_boot = ?,
               kernel_pid = ?,
               last_cursor = ?,
               trust_pending_revision = ?,
               shutdown_fence = ?,
               updated_at = ?
           WHERE id = 1`,
        )
        .run(
          patch.kernelBoot !== undefined
            ? patch.kernelBoot
            : existing.kernelBoot,
          patch.kernelPid !== undefined ? patch.kernelPid : existing.kernelPid,
          patch.lastCursor !== undefined
            ? patch.lastCursor
            : existing.lastCursor,
          patch.trustPendingRevision !== undefined
            ? patch.trustPendingRevision
            : existing.trustPendingRevision,
          (
            patch.shutdownFence !== undefined
              ? patch.shutdownFence
              : existing.shutdownFence
          )
            ? 1
            : 0,
          ts,
        );
      return this.getWorkspace()!;
    });
  }

  // ── 2. Service & LaunchGrant ───────────────────────────────────────────────

  upsertService(input: {
    serviceId: string;
    appCid: string;
    argvTemplate: readonly string[];
    restartPolicy: RestartPolicy;
    contractVersion?: string;
    enabled?: boolean;
    desired?: ServiceDesired;
  }): ServiceRecord {
    return this.transaction(() => {
      const ts = this.now();
      const existing = this.getService(input.serviceId);
      const argvJson = JSON.stringify([...input.argvTemplate]);
      const contractVersion = input.contractVersion ?? "1";
      const enabled = (input.enabled ?? true) ? 1 : 0;
      const desired = input.desired ?? "stopped";

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO service
             (service_id, config_revision, app_cid, argv_template_json, restart_policy, contract_version, enabled, desired, updated_at)
             VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.serviceId,
            input.appCid,
            argvJson,
            input.restartPolicy,
            contractVersion,
            enabled,
            desired,
            ts,
          );
        this.db
          .prepare(
            `INSERT INTO service_runtime
             (service_id, run_generation, status, consecutive_failures, total_restarts, updated_at)
             VALUES (?, 0, 'stopped', 0, 0, ?)`,
          )
          .run(input.serviceId, ts);
      } else {
        this.db
          .prepare(
            `UPDATE service
             SET config_revision = config_revision + 1,
                 app_cid = ?,
                 argv_template_json = ?,
                 restart_policy = ?,
                 contract_version = ?,
                 enabled = ?,
                 desired = ?,
                 updated_at = ?
             WHERE service_id = ?`,
          )
          .run(
            input.appCid,
            argvJson,
            input.restartPolicy,
            contractVersion,
            enabled,
            desired,
            ts,
            input.serviceId,
          );
      }
      return this.getService(input.serviceId)!;
    });
  }

  getService(serviceId: string): ServiceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM service WHERE service_id = ?")
      .get(serviceId) as SqlRow | undefined;
    return row ? mapService(row) : null;
  }

  listServices(): ServiceRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM service ORDER BY service_id ASC")
      .all() as SqlRow[];
    return rows.map(mapService);
  }

  deleteService(serviceId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM service WHERE service_id = ?")
      .run(serviceId);
    return Number(res.changes) > 0;
  }

  createLaunchGrant(input: {
    grantId?: string;
    ownerKind: OwnerKind;
    ownerId: string;
    deviceId: string;
    appCid: string;
    argv: readonly string[];
    contractVersion: string;
    approvedEpoch: string;
    approvedBarrier: string;
  }): LaunchGrantRecord {
    return this.transaction(() => {
      const ts = this.now();
      const grantId = input.grantId ?? randomUUID();
      this.db
        .prepare(
          `UPDATE launch_grant
           SET active = 0, revoked_reason = 'superseded', revoked_at = ?
           WHERE owner_kind = ? AND owner_id = ? AND active = 1`,
        )
        .run(ts, input.ownerKind, input.ownerId);

      this.db
        .prepare(
          `INSERT INTO launch_grant
           (grant_id, owner_kind, owner_id, device_id, app_cid, argv_json, contract_version, approved_epoch, approved_barrier, active, revoked_reason, created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, NULL)`,
        )
        .run(
          grantId,
          input.ownerKind,
          input.ownerId,
          input.deviceId,
          input.appCid,
          JSON.stringify([...input.argv]),
          input.contractVersion,
          input.approvedEpoch,
          input.approvedBarrier,
          ts,
        );
      return this.getLaunchGrantById(grantId)!;
    });
  }

  getLaunchGrantById(grantId: string): LaunchGrantRecord | null {
    const row = this.db
      .prepare("SELECT * FROM launch_grant WHERE grant_id = ?")
      .get(grantId) as SqlRow | undefined;
    return row ? mapGrant(row) : null;
  }

  getActiveLaunchGrant(
    ownerKind: OwnerKind,
    ownerId: string,
  ): LaunchGrantRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM launch_grant
         WHERE owner_kind = ? AND owner_id = ? AND active = 1`,
      )
      .get(ownerKind, ownerId) as SqlRow | undefined;
    return row ? mapGrant(row) : null;
  }

  listActiveLaunchGrants(appCid?: string): LaunchGrantRecord[] {
    const rows = (
      appCid !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM launch_grant WHERE active = 1 AND app_cid = ? ORDER BY created_at ASC`,
            )
            .all(appCid)
        : this.db
            .prepare(
              `SELECT * FROM launch_grant WHERE active = 1 ORDER BY created_at ASC`,
            )
            .all()
    ) as SqlRow[];
    return rows.map(mapGrant);
  }

  revokeLaunchGrant(grantId: string, reason: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE launch_grant
         SET active = 0, revoked_reason = ?, revoked_at = ?
         WHERE grant_id = ? AND active = 1`,
      )
      .run(reason, this.now(), grantId);
    return Number(res.changes) > 0;
  }

  // ── 3. ServiceRuntime ──────────────────────────────────────────────────────

  getServiceRuntime(serviceId: string): ServiceRuntimeRecord | null {
    const row = this.db
      .prepare("SELECT * FROM service_runtime WHERE service_id = ?")
      .get(serviceId) as SqlRow | undefined;
    return row ? mapServiceRuntime(row) : null;
  }

  updateServiceRuntime(
    serviceId: string,
    patch: {
      runGeneration?: number;
      status?: ServiceRuntimeStatus;
      failureWindowStartedAt?: string | null;
      consecutiveFailures?: number;
      totalRestarts?: number;
      nextRetryAt?: string | null;
      lastError?: string | null;
    },
  ): ServiceRuntimeRecord {
    return this.transaction(() => {
      const existing = this.getServiceRuntime(serviceId);
      if (!existing) {
        throw new L1StoreError(
          "NOT_FOUND",
          `Service runtime not found for "${serviceId}".`,
        );
      }
      const ts = this.now();
      this.db
        .prepare(
          `UPDATE service_runtime
           SET run_generation = ?,
               status = ?,
               failure_window_started_at = ?,
               consecutive_failures = ?,
               total_restarts = ?,
               next_retry_at = ?,
               last_error = ?,
               updated_at = ?
           WHERE service_id = ?`,
        )
        .run(
          patch.runGeneration ?? existing.runGeneration,
          patch.status ?? existing.status,
          patch.failureWindowStartedAt !== undefined
            ? patch.failureWindowStartedAt
            : existing.failureWindowStartedAt,
          patch.consecutiveFailures ?? existing.consecutiveFailures,
          patch.totalRestarts ?? existing.totalRestarts,
          patch.nextRetryAt !== undefined
            ? patch.nextRetryAt
            : existing.nextRetryAt,
          patch.lastError !== undefined ? patch.lastError : existing.lastError,
          ts,
          serviceId,
        );
      return this.getServiceRuntime(serviceId)!;
    });
  }

  // ── 4. Activity & Attachment ───────────────────────────────────────────────

  createActivity(input: {
    activityId?: string;
    appCid: string;
    targetId?: string | null;
    lifecycle?: ActivityLifecycle;
    processState?: ActivityProcessState;
    linkState?: ActivityLinkState;
    operationState?: ActivityOperationState;
    detachedSince?: string | null;
  }): ActivityRecord {
    const activityId = input.activityId ?? randomUUID();
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO activity
         (activity_id, app_cid, target_id, lifecycle, process_state, link_state, operation_state, detached_since, last_interaction_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        activityId,
        input.appCid,
        input.targetId ?? null,
        input.lifecycle ?? "active",
        input.processState ?? "absent",
        input.linkState ?? "detached",
        input.operationState ?? "idle",
        input.detachedSince ?? null,
        ts,
        ts,
        ts,
      );
    return this.getActivity(activityId)!;
  }

  getActivity(activityId: string): ActivityRecord | null {
    const row = this.db
      .prepare("SELECT * FROM activity WHERE activity_id = ?")
      .get(activityId) as SqlRow | undefined;
    return row ? mapActivity(row) : null;
  }

  listActivities(): ActivityRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM activity ORDER BY created_at ASC, activity_id ASC",
      )
      .all() as SqlRow[];
    return rows.map(mapActivity);
  }

  updateActivity(
    activityId: string,
    patch: {
      lifecycle?: ActivityLifecycle;
      processState?: ActivityProcessState;
      linkState?: ActivityLinkState;
      operationState?: ActivityOperationState;
      detachedSince?: string | null;
      lastInteractionAt?: string;
    },
  ): ActivityRecord {
    return this.transaction(() => {
      const existing = this.getActivity(activityId);
      if (!existing) {
        throw new L1StoreError(
          "NOT_FOUND",
          `Activity "${activityId}" not found.`,
        );
      }
      const ts = this.now();
      this.db
        .prepare(
          `UPDATE activity
           SET lifecycle = ?,
               process_state = ?,
               link_state = ?,
               operation_state = ?,
               detached_since = ?,
               last_interaction_at = ?,
               updated_at = ?
           WHERE activity_id = ?`,
        )
        .run(
          patch.lifecycle ?? existing.lifecycle,
          patch.processState ?? existing.processState,
          patch.linkState ?? existing.linkState,
          patch.operationState ?? existing.operationState,
          patch.detachedSince !== undefined
            ? patch.detachedSince
            : existing.detachedSince,
          patch.lastInteractionAt ?? existing.lastInteractionAt,
          ts,
          activityId,
        );
      return this.getActivity(activityId)!;
    });
  }

  deleteActivity(activityId: string): boolean {
    return this.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM run WHERE owner_kind = 'activity' AND owner_id = ?",
        )
        .run(activityId);
      this.db
        .prepare(
          "DELETE FROM launch_grant WHERE owner_kind = 'activity' AND owner_id = ?",
        )
        .run(activityId);
      this.db
        .prepare(
          "DELETE FROM instance_claim WHERE owner_kind = 'activity' AND owner_id = ?",
        )
        .run(activityId);
      const res = this.db
        .prepare("DELETE FROM activity WHERE activity_id = ?")
        .run(activityId);
      return Number(res.changes) > 0;
    });
  }

  upsertAttachment(input: {
    attachmentId?: string;
    activityId: string;
    participantId: string;
    expiresAt: string;
  }): AttachmentRecord {
    const attachmentId = input.attachmentId ?? randomUUID();
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO attachment
         (attachment_id, activity_id, participant_id, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(attachment_id) DO UPDATE SET
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        attachmentId,
        input.activityId,
        input.participantId,
        input.expiresAt,
        ts,
        ts,
      );
    const row = this.db
      .prepare("SELECT * FROM attachment WHERE attachment_id = ?")
      .get(attachmentId) as SqlRow;
    return mapAttachment(row);
  }

  listActiveAttachments(
    activityId: string,
    nowIso: string = this.now(),
  ): AttachmentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM attachment
         WHERE activity_id = ? AND expires_at > ?
         ORDER BY created_at ASC`,
      )
      .all(activityId, nowIso) as SqlRow[];
    return rows.map(mapAttachment);
  }

  getAttachment(attachmentId: string): AttachmentRecord | null {
    const row = this.db
      .prepare("SELECT * FROM attachment WHERE attachment_id = ?")
      .get(attachmentId) as SqlRow | undefined;
    return row ? mapAttachment(row) : null;
  }

  deleteAttachment(attachmentId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM attachment WHERE attachment_id = ?")
      .run(attachmentId);
    return Number(res.changes) > 0;
  }

  pruneExpiredAttachments(nowIso: string = this.now()): number {
    const res = this.db
      .prepare("DELETE FROM attachment WHERE expires_at <= ?")
      .run(nowIso);
    return Number(res.changes);
  }

  // ── 5. InstanceClaim ───────────────────────────────────────────────────────

  acquireInstanceClaim(input: {
    instanceKey: string;
    ownerKind: OwnerKind;
    ownerId: string;
    runGeneration: number;
    phase?: InstanceClaimPhase;
  }): InstanceClaimRecord {
    const ts = this.now();
    try {
      this.db
        .prepare(
          `INSERT INTO instance_claim
           (instance_key, owner_kind, owner_id, run_generation, phase, claimed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.instanceKey,
          input.ownerKind,
          input.ownerId,
          input.runGeneration,
          input.phase ?? "claiming",
          ts,
          ts,
        );
    } catch (err) {
      throw new L1StoreError(
        "CONFLICT",
        `Instance claim "${input.instanceKey}" is already held: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return this.getInstanceClaim(input.instanceKey)!;
  }

  getInstanceClaim(instanceKey: string): InstanceClaimRecord | null {
    const row = this.db
      .prepare("SELECT * FROM instance_claim WHERE instance_key = ?")
      .get(instanceKey) as SqlRow | undefined;
    return row ? mapInstanceClaim(row) : null;
  }

  listInstanceClaims(): InstanceClaimRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM instance_claim ORDER BY instance_key ASC")
      .all() as SqlRow[];
    return rows.map(mapInstanceClaim);
  }

  updateInstanceClaimPhase(
    instanceKey: string,
    phase: InstanceClaimPhase,
  ): InstanceClaimRecord {
    const res = this.db
      .prepare(
        `UPDATE instance_claim SET phase = ?, updated_at = ? WHERE instance_key = ?`,
      )
      .run(phase, this.now(), instanceKey);
    if (Number(res.changes) === 0) {
      throw new L1StoreError(
        "NOT_FOUND",
        `Instance claim "${instanceKey}" not found.`,
      );
    }
    return this.getInstanceClaim(instanceKey)!;
  }

  releaseInstanceClaim(instanceKey: string): boolean {
    const res = this.db
      .prepare("DELETE FROM instance_claim WHERE instance_key = ?")
      .run(instanceKey);
    return Number(res.changes) > 0;
  }

  // ── 6. Run & Operation ─────────────────────────────────────────────────────

  createRunIntent(input: {
    runId?: string;
    ownerKind: OwnerKind;
    ownerId: string;
    runGeneration: number;
    appCid: string;
    argv: readonly string[];
    grantId?: string | null;
    approvedEpoch: string;
    approvedBarrier: string;
    kernelBoot?: string | null;
  }): RunRecord {
    const runId = input.runId ?? randomUUID();
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO run
         (run_id, owner_kind, owner_id, run_generation, app_cid, argv_json, grant_id, approved_epoch, approved_barrier,
          kernel_boot, session_id, status, stop_intent, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'intent', 'none', ?, ?)`,
      )
      .run(
        runId,
        input.ownerKind,
        input.ownerId,
        input.runGeneration,
        input.appCid,
        JSON.stringify([...input.argv]),
        input.grantId ?? null,
        input.approvedEpoch,
        input.approvedBarrier,
        input.kernelBoot ?? null,
        ts,
        ts,
      );
    return this.getRun(runId)!;
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM run WHERE run_id = ?")
      .get(runId) as SqlRow | undefined;
    return row ? mapRun(row) : null;
  }

  findRunBySession(kernelBoot: string, sessionId: string): RunRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM run WHERE kernel_boot = ? AND session_id = ?`)
      .get(kernelBoot, sessionId) as SqlRow | undefined;
    return row ? mapRun(row) : null;
  }

  listRunsByOwner(ownerKind: OwnerKind, ownerId: string): RunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM run WHERE owner_kind = ? AND owner_id = ? ORDER BY run_generation DESC, created_at DESC`,
      )
      .all(ownerKind, ownerId) as SqlRow[];
    return rows.map(mapRun);
  }

  listRuns(filter?: {
    statuses?: readonly RunStatus[];
    appCid?: string;
    kernelBoot?: string;
  }): RunRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
    }
    if (filter?.appCid !== undefined) {
      clauses.push("app_cid = ?");
      params.push(filter.appCid);
    }
    if (filter?.kernelBoot !== undefined) {
      clauses.push("kernel_boot = ?");
      params.push(filter.kernelBoot);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM run ${where} ORDER BY created_at ASC`)
      .all(...params) as SqlRow[];
    return rows.map(mapRun);
  }

  updateRun(
    runId: string,
    patch: {
      kernelBoot?: string | null;
      sessionId?: string | null;
      status?: RunStatus;
      stopIntent?: StopIntent;
      exitKind?: string | null;
      exitCode?: number | null;
      exitSignal?: number | null;
      exitAttribution?: string | null;
      startedAt?: string | null;
      endedAt?: string | null;
    },
  ): RunRecord {
    return this.transaction(() => {
      const existing = this.getRun(runId);
      if (!existing) {
        throw new L1StoreError("NOT_FOUND", `Run "${runId}" not found.`);
      }
      const ts = this.now();
      try {
        this.db
          .prepare(
            `UPDATE run
             SET kernel_boot = ?,
                 session_id = ?,
                 status = ?,
                 stop_intent = ?,
                 exit_kind = ?,
                 exit_code = ?,
                 exit_signal = ?,
                 exit_attribution = ?,
                 started_at = ?,
                 ended_at = ?,
                 updated_at = ?
             WHERE run_id = ?`,
          )
          .run(
            patch.kernelBoot !== undefined
              ? patch.kernelBoot
              : existing.kernelBoot,
            patch.sessionId !== undefined
              ? patch.sessionId
              : existing.sessionId,
            patch.status ?? existing.status,
            patch.stopIntent ?? existing.stopIntent,
            patch.exitKind !== undefined ? patch.exitKind : existing.exitKind,
            patch.exitCode !== undefined ? patch.exitCode : existing.exitCode,
            patch.exitSignal !== undefined
              ? patch.exitSignal
              : existing.exitSignal,
            patch.exitAttribution !== undefined
              ? patch.exitAttribution
              : existing.exitAttribution,
            patch.startedAt !== undefined
              ? patch.startedAt
              : existing.startedAt,
            patch.endedAt !== undefined ? patch.endedAt : existing.endedAt,
            ts,
            runId,
          );
      } catch (err) {
        throw new L1StoreError(
          "CONFLICT",
          `Run update violated uniqueness constraint: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return this.getRun(runId)!;
    });
  }

  recordOperation(input: {
    operationId: string;
    kind: string;
    targetId: string;
    payloadHash: string;
    status?: OperationStatus;
    resultJson?: string | null;
  }): { operation: OperationRecord; idempotentReplay: boolean } {
    return this.transaction(() => {
      const existing = this.getOperation(input.operationId);
      if (existing) {
        if (
          existing.kind === input.kind &&
          existing.targetId === input.targetId &&
          existing.payloadHash === input.payloadHash
        ) {
          return { operation: existing, idempotentReplay: true };
        }
        throw new L1StoreError(
          "IDEMPOTENCY_CONFLICT",
          `Operation "${input.operationId}" already exists with different parameters.`,
        );
      }
      const ts = this.now();
      this.db
        .prepare(
          `INSERT INTO operation
           (operation_id, kind, target_id, payload_hash, status, result_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.operationId,
          input.kind,
          input.targetId,
          input.payloadHash,
          input.status ?? "pending",
          input.resultJson ?? null,
          ts,
          ts,
        );
      return {
        operation: this.getOperation(input.operationId)!,
        idempotentReplay: false,
      };
    });
  }

  getOperation(operationId: string): OperationRecord | null {
    const row = this.db
      .prepare("SELECT * FROM operation WHERE operation_id = ?")
      .get(operationId) as SqlRow | undefined;
    return row ? mapOperation(row) : null;
  }

  completeOperation(
    operationId: string,
    status: "succeeded" | "failed",
    resultJson: string | null = null,
  ): OperationRecord {
    const res = this.db
      .prepare(
        `UPDATE operation SET status = ?, result_json = ?, updated_at = ? WHERE operation_id = ?`,
      )
      .run(status, resultJson, this.now(), operationId);
    if (Number(res.changes) === 0) {
      throw new L1StoreError(
        "NOT_FOUND",
        `Operation "${operationId}" not found.`,
      );
    }
    return this.getOperation(operationId)!;
  }

  // ── 7. NoteCurrent & NoteHistory ───────────────────────────────────────────

  getCurrentNote(activityId: string): NoteRecord | null {
    const row = this.db
      .prepare("SELECT * FROM note_current WHERE activity_id = ?")
      .get(activityId) as SqlRow | undefined;
    if (!row) return null;
    return {
      activityId: str(row.activity_id),
      version: num(row.version),
      content: optStr(row.content),
      author: str(row.author),
      operationId: str(row.operation_id),
      timestamp: str(row.updated_at),
    };
  }

  listNoteHistory(activityId: string): NoteRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM note_history WHERE activity_id = ? ORDER BY version ASC`,
      )
      .all(activityId) as SqlRow[];
    return rows.map((row) => ({
      activityId: str(row.activity_id),
      version: num(row.version),
      content: optStr(row.content),
      author: str(row.author),
      operationId: str(row.operation_id),
      timestamp: str(row.created_at),
    }));
  }

  appendNote(input: {
    activityId: string;
    expectedVersion: number;
    content: string | null;
    author: string;
    operationId: string;
  }): AppendNoteResult {
    return this.transaction(() => {
      const existingOp = this.db
        .prepare("SELECT * FROM note_history WHERE operation_id = ?")
        .get(input.operationId) as SqlRow | undefined;

      if (existingOp) {
        if (
          str(existingOp.activity_id) === input.activityId &&
          optStr(existingOp.content) === input.content &&
          str(existingOp.author) === input.author
        ) {
          return {
            note: {
              activityId: str(existingOp.activity_id),
              version: num(existingOp.version),
              content: optStr(existingOp.content),
              author: str(existingOp.author),
              operationId: str(existingOp.operation_id),
              timestamp: str(existingOp.created_at),
            },
            idempotentReplay: true,
          };
        }
        throw new L1StoreError(
          "IDEMPOTENCY_CONFLICT",
          `Note operation "${input.operationId}" already recorded with different payload.`,
        );
      }

      if (!this.getActivity(input.activityId)) {
        throw new L1StoreError(
          "NOT_FOUND",
          `Activity "${input.activityId}" not found.`,
        );
      }

      const current = this.getCurrentNote(input.activityId);
      const currentVersion = current ? current.version : 0;
      if (input.expectedVersion !== currentVersion) {
        throw new L1StoreError(
          "VERSION_CONFLICT",
          `Note version conflict for activity "${input.activityId}": expected ${String(input.expectedVersion)}, actual ${String(currentVersion)}.`,
        );
      }

      const nextVersion = currentVersion + 1;
      const ts = this.now();
      this.db
        .prepare(
          `INSERT INTO note_history (activity_id, version, content, author, operation_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.activityId,
          nextVersion,
          input.content,
          input.author,
          input.operationId,
          ts,
        );

      this.db
        .prepare(
          `INSERT INTO note_current (activity_id, version, content, author, operation_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(activity_id) DO UPDATE SET
             version = excluded.version,
             content = excluded.content,
             author = excluded.author,
             operation_id = excluded.operation_id,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.activityId,
          nextVersion,
          input.content,
          input.author,
          input.operationId,
          ts,
        );

      return {
        note: {
          activityId: input.activityId,
          version: nextVersion,
          content: input.content,
          author: input.author,
          operationId: input.operationId,
          timestamp: ts,
        },
        idempotentReplay: false,
      };
    });
  }

  // ── 8. Activity Events ─────────────────────────────────────────────────────

  deleteActivityAttachments(activityId: string): number {
    const res = this.db
      .prepare("DELETE FROM attachment WHERE activity_id = ?")
      .run(activityId);
    return Number(res.changes);
  }

  appendActivityEvent(input: {
    activityId: string;
    kind: "message" | "context";
    payload: unknown;
    submissionId?: string | null;
    at?: string;
  }): AppendActivityEventResult {
    return this.transaction(() => {
      const activity = this.getActivity(input.activityId);
      if (!activity) {
        throw new L1StoreError(
          "NOT_FOUND",
          `Activity "${input.activityId}" not found.`,
        );
      }

      const submissionId =
        typeof input.submissionId === "string" && input.submissionId.length > 0
          ? input.submissionId
          : null;

      if (submissionId !== null) {
        const existing = this.db
          .prepare(
            `SELECT * FROM activity_event
             WHERE activity_id = ? AND submission_id = ?`,
          )
          .get(input.activityId, submissionId) as SqlRow | undefined;
        if (existing) {
          return {
            event: mapActivityEvent(existing),
            idempotentReplay: true,
          };
        }
      }

      const terminal = this.db
        .prepare(
          `SELECT seq FROM activity_event
           WHERE activity_id = ? AND kind = 'terminal'
           LIMIT 1`,
        )
        .get(input.activityId) as SqlRow | undefined;
      if (terminal) {
        throw new L1StoreError(
          "INVALID_STATE",
          `Activity "${input.activityId}" has already terminated and its event stream is sealed.`,
        );
      }

      const tail = this.db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) AS tail_seq FROM activity_event WHERE activity_id = ?",
        )
        .get(input.activityId) as SqlRow | undefined;
      const nextSeq = num(tail?.tail_seq ?? 0) + 1;
      const at = input.at ?? this.now();
      const payloadJson = JSON.stringify(input.payload);

      this.db
        .prepare(
          `INSERT INTO activity_event
           (activity_id, seq, kind, at, payload_json, reason, submission_id)
           VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          input.activityId,
          nextSeq,
          input.kind,
          at,
          payloadJson,
          submissionId,
        );

      const inserted = this.db
        .prepare(
          "SELECT * FROM activity_event WHERE activity_id = ? AND seq = ?",
        )
        .get(input.activityId, nextSeq) as SqlRow;
      return {
        event: mapActivityEvent(inserted),
        idempotentReplay: false,
      };
    });
  }

  appendTerminalActivityEvent(input: {
    activityId: string;
    reason: ActivityTerminalReason;
    at?: string;
  }): AppendTerminalActivityEventResult {
    return this.transaction(() => {
      const activity = this.getActivity(input.activityId);
      if (!activity) {
        throw new L1StoreError(
          "NOT_FOUND",
          `Activity "${input.activityId}" not found.`,
        );
      }

      const existing = this.db
        .prepare(
          `SELECT * FROM activity_event
           WHERE activity_id = ? AND kind = 'terminal'
           LIMIT 1`,
        )
        .get(input.activityId) as SqlRow | undefined;
      if (existing) {
        return {
          event: mapActivityEvent(existing),
          inserted: false,
        };
      }

      const tail = this.db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) AS tail_seq FROM activity_event WHERE activity_id = ?",
        )
        .get(input.activityId) as SqlRow | undefined;
      const nextSeq = num(tail?.tail_seq ?? 0) + 1;
      const at = input.at ?? this.now();

      this.db
        .prepare(
          `INSERT INTO activity_event
           (activity_id, seq, kind, at, payload_json, reason, submission_id)
           VALUES (?, ?, 'terminal', ?, NULL, ?, NULL)`,
        )
        .run(input.activityId, nextSeq, at, input.reason);

      const inserted = this.db
        .prepare(
          "SELECT * FROM activity_event WHERE activity_id = ? AND seq = ?",
        )
        .get(input.activityId, nextSeq) as SqlRow;
      return {
        event: mapActivityEvent(inserted),
        inserted: true,
      };
    });
  }

  getActivityEventTailSeq(activityId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS tail_seq FROM activity_event WHERE activity_id = ?",
      )
      .get(activityId) as SqlRow | undefined;
    return num(row?.tail_seq ?? 0);
  }

  getActivityTerminalEvent(activityId: string): ActivityEventRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM activity_event
         WHERE activity_id = ? AND kind = 'terminal'
         LIMIT 1`,
      )
      .get(activityId) as SqlRow | undefined;
    return row ? mapActivityEvent(row) : null;
  }

  listActivityEventsRange(
    activityId: string,
    afterSeq: number,
    upToSeq?: number,
  ): ActivityEventRecord[] {
    const rows = (
      upToSeq !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM activity_event
               WHERE activity_id = ? AND seq > ? AND seq <= ?
               ORDER BY seq ASC`,
            )
            .all(activityId, afterSeq, upToSeq)
        : this.db
            .prepare(
              `SELECT * FROM activity_event
               WHERE activity_id = ? AND seq > ?
               ORDER BY seq ASC`,
            )
            .all(activityId, afterSeq)
    ) as SqlRow[];
    return rows.map(mapActivityEvent);
  }

  listActivityEventsPage(
    activityId: string,
    afterSeq: number,
    upToSeq: number,
    maxBytes: number,
  ): ActivityEventPageResult {
    const rows = this.db
      .prepare(
        `SELECT * FROM activity_event
         WHERE activity_id = ? AND seq > ? AND seq <= ?
         ORDER BY seq ASC`,
      )
      .all(activityId, afterSeq, upToSeq) as SqlRow[];

    const events: ActivityEventRecord[] = [];
    let usedBytes = 0;
    let nextSeq = afterSeq;
    let hasMore = false;

    for (let i = 0; i < rows.length; i += 1) {
      const ev = mapActivityEvent(rows[i]!);
      const evBytes = Buffer.byteLength(JSON.stringify(ev), "utf8");
      if (events.length > 0 && usedBytes + evBytes > maxBytes) {
        hasMore = true;
        break;
      }
      events.push(ev);
      usedBytes += evBytes;
      nextSeq = ev.seq;
    }

    return { events, nextSeq, hasMore };
  }

  listActivitiesWithoutTerminalEvent(): ActivityRecord[] {
    const rows = this.db
      .prepare(
        `SELECT a.*
         FROM activity a
         WHERE NOT EXISTS (
           SELECT 1 FROM activity_event e
           WHERE e.activity_id = a.activity_id AND e.kind = 'terminal'
         )
         ORDER BY a.created_at ASC, a.activity_id ASC`,
      )
      .all() as SqlRow[];
    return rows.map(mapActivity);
  }
}
