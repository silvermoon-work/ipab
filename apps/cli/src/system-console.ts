import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type * as sqlite from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";
import type { StoreRetentionObservation } from "@ipab/ipfs-store";
import type {
  BundleCardLayout,
  CardPreviewDegradedReason,
  SafeSnapshotMimeType,
  SafeThumbnailMimeType,
} from "@ipab/bundle";
import { CID } from "multiformats/cid";
import { HostError } from "./host-error.js";
import { LOCAL_SWARM_URL } from "./config.js";
import {
  listHubHealthObservations,
  queryDiagnosticEvents,
  recordHubHealthObservation,
  type DiagnosticCursor,
  type HubHealthObservation,
} from "./diagnostics-journal.js";
import {
  listHubSwarms,
  readRawDefaultHubSwarmAlias,
  type HubSwarmEntry,
} from "./hub-store.js";
import {
  LOG_PAGE_MAX_BYTES,
  readRedactedLogPage,
  type RedactedLogPage,
} from "./logs.js";
import { MAX_SEARCH_OFFSET } from "./search-index.js";
import { validateSearchQuery } from "./search-query.js";
import { normalizeSwarmFsPath } from "./swarm-fs-path.js";
import {
  formatLaunchArgsPreview,
  LocalBundleMetaResolver,
  parseSourceTarget,
  redactLaunchArgs,
  type LocalBundleMeta,
} from "./system-console-sessions.js";
import {
  isSessionTerminal,
  type SessionBackgroundRetention,
  type SessionKillResult,
  type SessionLifecycleTier,
  type SessionPressureSnapshot,
  type SessionReadOnlySnapshot,
  type ShutdownNegotiationDetail,
  type VerifiedSessionCloseResult,
} from "./daemon-session-registry.js";
import type { MemorySampleSource } from "./process-memory.js";
import type { RegisteredSwarm, RunRecord } from "./state.js";
import {
  EMPTY_SESSION_NOTE_SNAPSHOT,
  type SessionNoteHistoryOrder,
  type SessionNoteHistoryResponse,
  type SessionNoteSnapshot,
  type SetSessionNoteResult,
} from "./session-note.js";

const consolePermissions = [
  "daemon.observe",
  "session.close",
  "session.embed",
  "session.note.edit",
] as const;
export type ConsolePermission = (typeof consolePermissions)[number];

export interface ConsoleGrant {
  readonly runId: string;
  readonly appCid: string;
  readonly permissions: readonly ConsolePermission[];
  readonly generation: string;
}

export type ConsoleErrorCode =
  | "CONSOLE_FORBIDDEN"
  | "CONSOLE_UNAVAILABLE"
  | "CONSOLE_INVALID_ARGUMENT"
  | "CONSOLE_STALE_TARGET"
  | "CONSOLE_CONFIRMATION_EXPIRED"
  | "CONSOLE_LIMIT_EXCEEDED";

export function consoleError(
  code: ConsoleErrorCode,
  message: string,
): HostError {
  return new HostError(message, 1, code, "execution");
}

export interface Observation<T> {
  readonly value: T | null;
  readonly source: string;
  readonly observedAt: string | null;
  readonly sampledAt: string;
  readonly completeness: "complete" | "partial" | "unknown";
  readonly stale: boolean;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface ActiveRunOpenTargetSnapshot {
  readonly uri: string;
  readonly swarmUrl: string;
  readonly path: string;
  readonly writable: boolean;
  readonly initialCid: string | null;
}

export interface ActiveRunSnapshot {
  readonly id: string;
  readonly origin: "exec" | "open";
  readonly appCid: string;
  readonly inputCid: string | null;
  readonly startedAt: string;
  readonly phase: "prepared" | "running" | "finalizing";
  readonly pid: number | null;
  readonly historyEnabled: boolean;
  readonly retainEnabled: boolean;
  readonly logEnabled: boolean;
  readonly historyWriteError: string | null;
  readonly argv?: readonly string[] | null;
  readonly openTarget?: ActiveRunOpenTargetSnapshot | null;
}

export interface ConsolePendingDraft {
  readonly baseCid: string;
  readonly draftCid: string;
  readonly updatedAt: string;
}

export interface ConsolePublishedRecord {
  readonly target: string;
  readonly cid: string;
}

export interface ConsoleRunEntry {
  readonly key: string;
  readonly runId: string | null;
  readonly sessionId: string | null;
  readonly origin: "exec" | "open" | "daemon" | "cli" | "unknown";
  readonly appCid: string | null;
  readonly appTitle: string | null;
  readonly inputCid: string | null;
  readonly contentTitle: string | null;
  readonly sourceTarget: string | null;
  readonly sourceSwarm: string | null;
  readonly sourcePath: string | null;
  readonly launchArgs: readonly string[] | null;
  readonly launchArgsText: string | null;
  readonly outputCid: string | null;
  readonly outputPath?: string | null;
  readonly targetKind?: "session" | "history";
  readonly outputGuard?: OutputGuardAssessment | null;
  readonly outputTitle: string | null;
  readonly outputSchemaCid: string | null;
  readonly outputAvailable: boolean | null;
  readonly candidateOutputCid: string | null;
  readonly candidateOutputTitle: string | null;
  readonly candidateOutputAvailable: boolean | null;
  readonly confirmedCid: string | null;
  readonly lastSavedRevision: number | null;
  readonly hasPendingDraft: boolean;
  readonly pendingDraft: ConsolePendingDraft | null;
  readonly published: ConsolePublishedRecord | null;
  readonly phase:
    | "prepared"
    | "running"
    | "finalizing"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "session-only";
  readonly sessionStatus: SessionReadOnlySnapshot["status"] | null;
  readonly sessionReason?: SessionReadOnlySnapshot["reason"];
  readonly lifecycleTier?: SessionLifecycleTier | null;
  readonly reclaimable?: boolean;
  readonly backgroundRetention?: SessionBackgroundRetention | null;
  readonly memoryBytes?: number | null;
  readonly memorySampledAt?: string | null;
  readonly memorySource?: MemorySampleSource | null;
  readonly readOnly: boolean | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly revision: number | null;
  readonly dirty: boolean | null;
  readonly submitted: boolean | null;
  readonly changedFromInput: boolean | null;
  readonly checkpointsCount: number;
  readonly metadataSource: "sdk-report" | "mcp-tool" | "none";
  readonly metadataObservedAt: string | null;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly pid: number | null;
  readonly processAlive: boolean | null;
  readonly historyEnabled: boolean | null;
  readonly logState:
    "enabled" | "disabled" | "complete" | "incomplete" | "unknown";
  readonly retentionState: string;
  readonly error: string | null;
  readonly note: string | null;
  readonly noteUpdatedAt: string | null;
  readonly noteVersion: number;
}

export type RunsScope = "all" | "active" | "attention" | "history";

export interface RunsSampleCounts {
  readonly all: number;
  readonly active: number;
  readonly attention: number;
  readonly history: number;
  readonly scope: "loaded-sample";
}

export interface RunsResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly scope: RunsScope;
  readonly items: readonly ConsoleRunEntry[];
  readonly nextCursor: string | null;
  readonly counts: RunsSampleCounts;
  readonly historyLimited: boolean;
  readonly coverage?: {
    readonly daemonManaged: boolean;
    readonly cliRegistered: boolean;
    readonly unregisteredOsProcesses: boolean;
  };
}

export interface SessionDetailResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly session: Omit<SessionReadOnlySnapshot, "mcpUrl" | "webUrl"> & {
    readonly mcpUrl: null;
    readonly webUrl: string | null;
    readonly controlVersion: string;
    readonly isSelf: boolean;
    readonly allowedCloseActions: readonly CloseActionOption[];
    readonly appTitle: string | null;
    readonly contentTitle: string | null;
    readonly sourceTarget: string | null;
    readonly sourceSwarm: string | null;
    readonly sourcePath: string | null;
    readonly launchArgs: readonly string[] | null;
    readonly launchArgsText: string | null;
    readonly confirmedCid: string | null;
    readonly lastSavedRevision: number | null;
    readonly hasPendingDraft: boolean;
    readonly pendingDraft: ConsolePendingDraft | null;
    readonly published: ConsolePublishedRecord | null;
    readonly outputTitle: string | null;
    readonly outputPath?: string | null;
    readonly targetKind?: "session" | "history";
    readonly outputGuard?: OutputGuardAssessment | null;
    readonly outputSchemaCid: string | null;
    readonly outputAvailable: boolean | null;
    readonly candidateOutputTitle: string | null;
    readonly candidateOutputAvailable: boolean | null;
    readonly note: string | null;
    readonly noteUpdatedAt: string | null;
    readonly noteVersion: number;
  };
  readonly recentOperations: readonly CloseOperationRecord[];
}

export type HealthLevel =
  "ok" | "denied" | "error" | "unknown" | "not-applicable";

export interface ConsoleConnectionEntry {
  readonly identityKey: string;
  readonly transport: "local" | "hub" | "legacy";
  readonly alias: string | null;
  readonly url: string | null;
  readonly owner: string | null;
  readonly swarmId: string | null;
  readonly reachability: HealthLevel;
  readonly trust: HealthLevel;
  readonly read: HealthLevel;
  readonly write: HealthLevel;
  readonly lastSeq: number | null;
  readonly lastHeadCid: string | null;
  readonly observedAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
  readonly stale: boolean;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export type SwarmAvailability =
  | "available"
  | "stale"
  | "unobserved"
  | "offline"
  | "unauthorized"
  | "error"
  | "unsupported";

export interface SwarmCatalogEntry extends ConsoleConnectionEntry {
  readonly displayName: string;
  readonly disambiguator: string;
  readonly availability: SwarmAvailability;
}

export type DefaultSwarmResolution =
  | {
      readonly status: "resolved";
      readonly source: "config" | "legacy-hub-default";
      readonly rawValue: string;
      readonly identityKey: string;
      readonly reason: null;
    }
  | {
      readonly status: "unset";
      readonly source: "none";
      readonly rawValue: null;
      readonly identityKey: "local:builtin";
      readonly reason: string;
    }
  | {
      readonly status: "invalid";
      readonly source: "config" | "legacy-hub-default";
      readonly rawValue: string;
      readonly identityKey: null;
      readonly reason: string;
    };

export interface SwarmsResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly observedAt: string | null;
  readonly items: readonly SwarmCatalogEntry[];
  readonly defaultResolution: DefaultSwarmResolution;
}

export interface ConsoleProfileResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly displayName: string | null;
}

export type ConsoleFsEntryKind = "bundle" | "dir" | "file" | "unknown";

export type ConsoleFsSource = "cache" | "network" | "offline-cache";

export interface ConsoleCardPreviewThumbnail {
  readonly mimeType: SafeThumbnailMimeType;
  readonly bytes: number;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly url: string;
}

export interface ConsoleCardPreviewSnapshot {
  readonly id: string;
  readonly title: string | null;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly mimeType: SafeSnapshotMimeType;
  readonly url: string;
}

export interface ConsoleCardPreview {
  readonly title: string;
  readonly description: string;
  readonly layout: BundleCardLayout;
  readonly thumbnail: ConsoleCardPreviewThumbnail | null;
  readonly snapshots: readonly ConsoleCardPreviewSnapshot[];
  readonly source: "preview-file" | "manifest-fallback";
  readonly degradedReason: CardPreviewDegradedReason | null;
}

export interface ConsoleFsEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: ConsoleFsEntryKind;
  readonly cid: string | null;
  readonly contentLink: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly schemaCid: string | null;
  readonly size: number | null;
  readonly entryCount: number | null;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly cardPreview?: ConsoleCardPreview | null;
}

export interface ConsoleFsListPayload {
  readonly path: string;
  readonly cid: string | null;
  readonly parentPath: string | null;
  readonly isInsideBundle: boolean;
  readonly entries: readonly ConsoleFsEntry[];
  readonly total: number | null;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  readonly source: ConsoleFsSource;
}

export interface ConsoleFsListResponse extends ConsoleFsListPayload {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
}

export interface ConsoleFsStatPayload {
  readonly entry: ConsoleFsEntry;
  readonly source: ConsoleFsSource;
}

export interface ConsoleFsStatResponse extends ConsoleFsStatPayload {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
}

export interface ConsoleFsSearchPayload {
  readonly indexedAt: string | null;
  readonly total: number;
  readonly hasMore: boolean;
  readonly nextOffset: number | null;
  readonly matches: readonly ConsoleFsEntry[];
}

export interface ConsoleFsSearchResponse extends ConsoleFsSearchPayload {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
  readonly query: string;
  readonly scope: "entire-swarm";
  readonly offset: number;
  readonly limit: number;
}

export type OwnerCategory =
  "pin" | "run-history" | "active-run" | "daemon-sync" | "builtin" | "unknown";

export interface ConsoleStorageOwnerRow {
  readonly ownerId: string;
  readonly category: OwnerCategory;
  readonly lifecycle: string;
  readonly recursiveRoots: readonly string[];
  readonly directRoots: readonly string[];
  readonly uniqueLocalBytes: number;
  readonly complete: boolean;
  readonly missingBlocks: readonly string[];
}

export interface ConsoleStorageView {
  readonly cachedBytes: number;
  readonly pinnedBytes: number;
  readonly protectedBytes: number;
  readonly reclaimableBytes: null;
  readonly complete: boolean;
  readonly incompleteReason: string | null;
  readonly truncated: boolean;
  readonly overlapNote: string;
  readonly reclaimableNote: string;
  readonly tempProtection: StoreRetentionObservation["tempProtection"];
  readonly hostBuiltin: {
    readonly count: number;
    readonly names: readonly string[];
    readonly totalBlockBytes: number;
    readonly note: string;
  };
  readonly owners: readonly ConsoleStorageOwnerRow[];
  readonly nextCursor: string | null;
}

export type ConsoleCloseAction =
  "close" | "cleanup" | "kill" | "remove" | "remove-with-output";

export type OutputCleanupStatus =
  "not-requested" | "deleted" | "missing" | "modified" | "protected" | "failed";

export interface OutputGuardAssessment {
  readonly eligible: boolean;
  readonly status: "safe" | "missing" | "modified" | "protected";
  readonly path: string | null;
  readonly expectedCid: string | null;
  readonly actualCid: string | null;
  readonly reason: string | null;
  readonly blockingRefs: readonly string[];
}

export interface OutputCleanupResult {
  readonly requested: boolean;
  readonly status: OutputCleanupStatus;
  readonly path: string | null;
  readonly reason: string | null;
  readonly blockingRefs?: readonly string[];
}

export interface ControlVersionInput {
  readonly targetKind: "session" | "history";
  readonly sessionId: string;
  readonly runId: string | null;
  readonly origin: string;
  readonly status: string;
  readonly pid: number | null;
  readonly processAlive: boolean | null;
  readonly outputCid: string | null;
  readonly outputPath: string | null;
  readonly localOutputActualCid: string | null;
  readonly retentionState: string | null;
}

export interface CloseActionOption {
  readonly action: ConsoleCloseAction;
  readonly label: string;
  readonly consequence: string;
}

export interface ConsoleClosePreviewResult {
  readonly ticket: string;
  readonly expiresAt: string;
  readonly controlVersion: string;
  readonly target: {
    readonly sessionId: string;
    readonly runId: string | null;
    readonly appCid: string | null;
    readonly origin: "daemon" | "cli";
    readonly mode: "open" | "exec";
    readonly status: SessionReadOnlySnapshot["status"];
    readonly readOnly: boolean;
    readonly pid: number | null;
    readonly processAlive: boolean | null;
    readonly revision: number | null;
    readonly dirty: boolean | null;
    readonly submitted: boolean | null;
    readonly isSelf: boolean;
  };
  readonly allowedActions: readonly CloseActionOption[];
  readonly warnings: readonly string[];
  readonly outputGuard?: OutputGuardAssessment | null;
}

export interface CloseOperationRecord {
  readonly operationId: string;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly action: ConsoleCloseAction;
  readonly status:
    "closing" | "completed" | "rejected" | "timed_out" | "failed" | "uncertain";
  readonly negotiation?: ShutdownNegotiationDetail | null;
  readonly saveRequested?: boolean;
  readonly savedConfirmed?: boolean;
  readonly outputCid: string | null;
  readonly candidateOutputCid: string | null;
  readonly processExited: boolean;
  readonly historyState:
    "committed" | "disabled" | "pending" | "failed" | "unknown";
  readonly requestedAt: string;
  readonly updatedAt: string;
  readonly generation: string;
  readonly error: string | null;
  readonly recordRemoved?: boolean;
  readonly outputCleanup?: OutputCleanupResult;
}

interface CloseTicket {
  readonly ticket: string;
  readonly callerRunId: string;
  readonly callerAppCid: string;
  readonly generation: string;
  readonly targetId: string;
  readonly targetKind: "session" | "history";
  readonly action: ConsoleCloseAction;
  readonly controlVersion: string;
  readonly expiresAtMs: number;
}

interface ResolvedControlTarget {
  readonly targetKind: "session" | "history";
  readonly sessionId: string;
  readonly runId: string | null;
  readonly session: SessionReadOnlySnapshot;
  readonly activeRun: ActiveRunSnapshot | null;
  readonly historyRun: RunRecord | null;
  readonly outputCid: string | null;
  readonly outputPath: string | null;
  readonly retentionState: string | null;
}

export interface SystemConsolePorts {
  readonly stateDir: string;
  readonly generation: string;
  readonly now?: () => number;
  readonly isRunActive: (runId: string, appCid: string) => boolean;
  readonly currentConfiguredConsoleCid: () => string | null;
  readonly listActiveRuns: () => readonly ActiveRunSnapshot[];
  readonly listHistoryRuns: (
    limit: number,
    beforeId?: string,
  ) => {
    readonly items: readonly RunRecord[];
    readonly nextBefore: string | null;
  };
  readonly getHistoryRun: (runId: string) => RunRecord | null;
  readonly listSessions: () => readonly SessionReadOnlySnapshot[];
  readonly getSession: (sessionId: string) => SessionReadOnlySnapshot | null;
  readonly observeSessionPressure?: (
    signal: AbortSignal,
  ) => Promise<SessionPressureSnapshot> | SessionPressureSnapshot;
  readonly closeSessionVerified: (params: {
    readonly sessionId: string;
    readonly action: "close" | "cleanup";
    readonly waitTimeoutMs?: number;
  }) => Promise<VerifiedSessionCloseResult>;
  readonly killSession?: (sessionId: string) => Promise<SessionKillResult>;
  readonly hasActiveRetentionHold?: (runId: string) => boolean;
  readonly inspectLocalOutputPath?: (
    outputPath: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly exists: boolean; readonly cid: string | null }>;
  readonly removeSessionAndHistory?: (params: {
    readonly sessionId: string | null;
    readonly runId: string | null;
    readonly deleteOutput: boolean;
    readonly expectedOutputPath: string | null;
    readonly expectedOutputCid: string | null;
    readonly assertGuards: () => Promise<OutputGuardAssessment>;
  }) => Promise<{
    readonly recordRemoved: boolean;
    readonly outputCleanup: OutputCleanupResult;
    readonly error: string | null;
  }>;
  readonly listSwarms: () => readonly RegisteredSwarm[];
  readonly listHubSwarms?: () => Promise<readonly HubSwarmEntry[]>;
  readonly getDefaultSwarmConfig?: () => string | null | undefined;
  readonly readRawDefaultHubAlias?: () => Promise<string | null>;
  readonly probeHub?: (
    entry: HubSwarmEntry,
    signal: AbortSignal,
  ) => Promise<{
    readonly swarmId: string;
    readonly seq: number;
    readonly headCid: string;
    readonly authorityEpoch: number;
  }>;
  readonly observeStorage: (
    signal: AbortSignal,
  ) => Promise<StoreRetentionObservation>;
  readonly builtinSummary: () => {
    readonly names: readonly string[];
    readonly totalBlockBytes: number;
  };
  readonly getLocalBlock?: (
    cid: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<Uint8Array>;
  readonly knownSecrets?: () => readonly string[];
  readonly readLogPage?: typeof readRedactedLogPage;
  readonly queryDiagnostics?: typeof queryDiagnosticEvents;
  readonly listHubHealth?: typeof listHubHealthObservations;
  readonly recordHubHealth?: typeof recordHubHealthObservation;
  readonly persistOperations?: boolean;
  readonly getProfile?: (
    signal: AbortSignal,
  ) => Promise<{ readonly displayName: string | null }>;
  readonly fsLs?: (
    params: {
      readonly target: SwarmCatalogEntry;
      readonly path: string;
      readonly limit: number;
      readonly cursor?: string;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ) => Promise<ConsoleFsListPayload>;
  readonly fsStat?: (
    params: {
      readonly target: SwarmCatalogEntry;
      readonly path: string;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ) => Promise<ConsoleFsStatPayload>;
  readonly fsSearch?: (
    params: {
      readonly target: SwarmCatalogEntry;
      readonly q: string;
      readonly kind: "all" | "bundle" | "dir" | "file";
      readonly limit: number;
      readonly offset: number;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ) => Promise<ConsoleFsSearchPayload>;
  readonly getSessionNotes?: (
    sessionIds?: readonly string[],
  ) => ReadonlyMap<string, SessionNoteSnapshot>;
  readonly getSessionNote?: (sessionId: string) => SessionNoteSnapshot;
  readonly setSessionNote?: (params: {
    readonly sessionId: string;
    readonly note: string | null;
    readonly expectedNoteVersion: number;
  }) => Promise<SetSessionNoteResult>;
  readonly getSessionNoteHistory?: (params: {
    readonly sessionId: string;
    readonly limit?: number;
    readonly order?: SessionNoteHistoryOrder;
    readonly beforeSeq?: number;
    readonly afterSeq?: number;
  }) => SessionNoteHistoryResponse | Promise<SessionNoteHistoryResponse>;
}

export const CONSOLE_MAX_RESPONSE_BYTES = 1024 * 1024;
export const CONSOLE_MAX_CONCURRENT_QUERIES = 4;
export const CONSOLE_TICKET_TTL_MS = 60_000;
export const CONSOLE_MAX_TICKETS_PER_CALLER = 16;
export const CONSOLE_FRESHNESS_MS = 60_000;
export const CONSOLE_REFRESH_CONCURRENCY = 4;
export const CONSOLE_REFRESH_TIMEOUT_MS = 5_000;
export const CONSOLE_MAX_OPERATIONS = 200;
export const CONSOLE_FS_LS_DEFAULT_LIMIT = 100;
export const CONSOLE_FS_LS_MAX_LIMIT = 200;
export const CONSOLE_FS_SEARCH_DEFAULT_LIMIT = 30;
export const CONSOLE_FS_SEARCH_MAX_LIMIT = 100;

const ALLOWED_QUERY_KINDS = new Set([
  "overview",
  "swarms",
  "profile",
  "fsLs",
  "fsStat",
  "fsSearch",
  "runs",
  "session",
  "sessionNoteHistory",
  "connections",
  "storage",
  "diagnostics",
  "log",
  "closeStatus",
]);

const require = createRequire(import.meta.url);

class CloseOperationStore {
  private readonly memory = new Map<string, CloseOperationRecord>();
  private readonly dbPath: string | null;
  private loaded = false;

  constructor(
    stateDir: string,
    persist: boolean,
    private readonly currentGeneration: string,
  ) {
    this.dbPath = persist ? join(stateDir, "console-operations.sqlite") : null;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.dbPath || !existsSync(this.dbPath)) return;
    this.initDb(this.currentGeneration);
  }

  private openDb(): DatabaseSync {
    mkdirSync(dirname(this.dbPath!), { recursive: true, mode: 0o700 });
    const { DatabaseSync: DbCtor } = require("node:sqlite") as typeof sqlite;
    const db = new DbCtor(this.dbPath!);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS close_operations (
        operation_id TEXT PRIMARY KEY,
        requested_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
    `);
    return db;
  }

  private initDb(currentGeneration: string): void {
    let db: DatabaseSync | undefined;
    try {
      db = this.openDb();
      const rows = db
        .prepare(
          "SELECT payload FROM close_operations ORDER BY requested_at DESC LIMIT ?",
        )
        .all(CONSOLE_MAX_OPERATIONS) as { payload: string }[];
      for (const row of rows) {
        const rawParsed = JSON.parse(row.payload) as CloseOperationRecord;
        // Backward-compatible deserialization for legacy SQLite rows lacking negotiation.
        const parsed: CloseOperationRecord = {
          ...rawParsed,
          negotiation: rawParsed.negotiation ?? null,
        };
        // Unfinished operations from an earlier Daemon generation become uncertain; never auto-replay.
        if (
          parsed.status === "closing" &&
          parsed.generation !== currentGeneration
        ) {
          const updated: CloseOperationRecord = {
            ...parsed,
            status: "uncertain",
            updatedAt: new Date().toISOString(),
            error:
              "Daemon restarted before close completion could be verified; re-inspect target before retrying.",
          };
          this.memory.set(updated.operationId, updated);
          db.prepare(
            "UPDATE close_operations SET payload = ? WHERE operation_id = ?",
          ).run(JSON.stringify(updated), updated.operationId);
        } else {
          this.memory.set(parsed.operationId, parsed);
        }
      }
    } catch {
      // Fall back to in-memory operation tracking if SQLite is unreadable.
    } finally {
      db?.close();
    }
  }

  save(record: CloseOperationRecord): void {
    this.ensureLoaded();
    this.memory.set(record.operationId, record);
    if (this.memory.size > CONSOLE_MAX_OPERATIONS) {
      const sorted = [...this.memory.values()].sort((a, b) =>
        a.requestedAt < b.requestedAt ? -1 : 1,
      );
      for (const old of sorted.slice(
        0,
        this.memory.size - CONSOLE_MAX_OPERATIONS,
      )) {
        this.memory.delete(old.operationId);
      }
    }
    if (!this.dbPath) return;
    let db: DatabaseSync | undefined;
    try {
      db = this.openDb();
      db.prepare(
        "INSERT OR REPLACE INTO close_operations(operation_id, requested_at, payload) VALUES(?, ?, ?)",
      ).run(record.operationId, record.requestedAt, JSON.stringify(record));
      db.prepare(
        `DELETE FROM close_operations WHERE operation_id NOT IN (
          SELECT operation_id FROM close_operations ORDER BY requested_at DESC LIMIT ?
        )`,
      ).run(CONSOLE_MAX_OPERATIONS);
    } catch {
      // Never lose in-memory progress on best-effort journal failure.
    } finally {
      db?.close();
    }
  }

  get(operationId: string): CloseOperationRecord | null {
    this.ensureLoaded();
    return this.memory.get(operationId) ?? null;
  }

  list(): readonly CloseOperationRecord[] {
    this.ensureLoaded();
    return [...this.memory.values()].sort((a, b) =>
      a.requestedAt > b.requestedAt ? -1 : 1,
    );
  }
}

function asPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      `${label} must be a JSON object.`,
    );
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowSet.has(key)) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        `Unknown field "${key}" in ${label}.`,
      );
    }
  }
}

function parseLimit(value: unknown, defaultValue = 25, maxValue = 100): number {
  if (value === undefined) return defaultValue;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > maxValue
  ) {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      `Field "limit" must be an integer between 1 and ${maxValue}.`,
    );
  }
  return value;
}

function parseOffset(value: unknown): number {
  if (value === undefined) return 0;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_SEARCH_OFFSET
  ) {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      `Field "offset" must be an integer between 0 and ${MAX_SEARCH_OFFSET}.`,
    );
  }
  return value;
}

function parseIdentityKeyArg(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim().length === 0 ||
    value !== value.trim()
  ) {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      'Field "identityKey" must be a non-empty string.',
    );
  }
  return value;
}

function parseConsoleFsPath(value: unknown, optional: boolean): string {
  if (value === undefined) {
    if (optional) return "";
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      'Field "path" is required and must be a string.',
    );
  }
  if (typeof value !== "string") {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      'Field "path" must be a string.',
    );
  }
  try {
    return normalizeSwarmFsPath(value, {
      allowRoot: true,
      allowTrailingSlash: false,
    }).path;
  } catch (error) {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function normalizeConsoleFsEntry(entry: ConsoleFsEntry): ConsoleFsEntry {
  const cid =
    typeof entry.cid === "string" && entry.cid.length > 0 ? entry.cid : null;
  return {
    ...entry,
    cid,
    contentLink: cid ? `ipfs://${cid}` : null,
    cardPreview: entry.cardPreview ?? null,
  };
}

function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(
  raw: unknown,
  expectedScope: string,
  expectedGeneration: string,
): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      "Invalid pagination cursor.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      "Malformed pagination cursor.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      "Malformed pagination cursor.",
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.scope !== expectedScope) {
    throw consoleError(
      "CONSOLE_INVALID_ARGUMENT",
      "Pagination cursor scope mismatch.",
    );
  }
  if (obj.generation !== expectedGeneration) {
    throw consoleError(
      "CONSOLE_STALE_TARGET",
      "Pagination cursor expired after Daemon restart; re-fetch from the start.",
    );
  }
  return obj;
}

export function classifyOwner(ownerId: string): {
  readonly category: OwnerCategory;
  readonly lifecycle: string;
} {
  if (ownerId.startsWith("builtin://") || ownerId.startsWith("builtin:")) {
    return { category: "builtin", lifecycle: "host-builtin-readonly" };
  }
  if (ownerId.startsWith("pin:")) {
    return { category: "pin", lifecycle: "explicit-pin" };
  }
  if (ownerId.startsWith("history:") || ownerId.startsWith("run-history:")) {
    return { category: "run-history", lifecycle: "history-retained" };
  }
  if (
    ownerId.startsWith("run:") ||
    ownerId.startsWith("exec:") ||
    ownerId.startsWith("open:")
  ) {
    return { category: "active-run", lifecycle: "execution-scoped" };
  }
  if (
    ownerId.startsWith("daemon-") ||
    ownerId.startsWith("swarm-") ||
    ownerId.startsWith("sync:")
  ) {
    return { category: "daemon-sync", lifecycle: "daemon-managed" };
  }
  return { category: "unknown", lifecycle: "unknown" };
}

function normalizeCidV1(cid: string): string {
  try {
    return CID.parse(cid).toV1().toString();
  } catch {
    return cid;
  }
}

export function computeControlVersion(
  input: ControlVersionInput | SessionReadOnlySnapshot,
): string {
  // Hashes ONLY OS-level control invariants; excludes App business/observation fields
  // (dirty, hasPendingDraft, pendingDraftCid, revision, outcomeStatus, attachedViewports, updatedAt).
  const normalized: ControlVersionInput =
    "targetKind" in input
      ? input
      : {
          targetKind: "session",
          sessionId: input.sessionId,
          runId: input.runId,
          origin: input.origin,
          status: input.status,
          pid: input.pid,
          processAlive: input.processAlive,
          outputCid: input.outputCid ?? null,
          outputPath: null,
          localOutputActualCid: null,
          retentionState: null,
        };
  const payload = JSON.stringify({
    targetKind: normalized.targetKind,
    sessionId: normalized.sessionId,
    runId: normalized.runId,
    origin: normalized.origin,
    status: normalized.status,
    pid: normalized.pid,
    processAlive: normalized.processAlive,
    outputCid: normalized.outputCid,
    outputPath: normalized.outputPath,
    localOutputActualCid: normalized.localOutputActualCid,
    retentionState: normalized.retentionState,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

function isSafeLoopbackUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const loopback =
      host === "127.0.0.1" || host === "localhost" || host === "[::1]";
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !loopback ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function validConsolePermissions(
  value: unknown,
): value is readonly ConsolePermission[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) =>
      consolePermissions.some((permission) => permission === item),
    )
  );
}

export function createConsoleGrant(params: {
  readonly runId: string;
  readonly appCid: string;
  readonly currentConfiguredConsoleCid: string | null;
  readonly generation: string;
  readonly permissions?: readonly ConsolePermission[];
}): ConsoleGrant | null {
  if (!params.currentConfiguredConsoleCid) return null;
  const permissions =
    params.permissions === undefined ? consolePermissions : params.permissions;
  if (!validConsolePermissions(permissions)) return null;
  let normalizedApp: string;
  let normalizedConfigured: string;
  try {
    normalizedApp = CID.parse(params.appCid).toV1().toString();
    normalizedConfigured = CID.parse(params.currentConfiguredConsoleCid)
      .toV1()
      .toString();
  } catch {
    return null;
  }
  if (normalizedApp !== normalizedConfigured) return null;
  return Object.freeze({
    runId: params.runId,
    appCid: normalizedApp,
    permissions: Object.freeze([...permissions]),
    generation: params.generation,
  });
}

function classifySwarmAvailability(
  entry: ConsoleConnectionEntry,
): SwarmAvailability {
  if (entry.transport === "local") return "available";
  if (entry.transport === "legacy") return "unsupported";
  if (entry.observedAt === null) return "unobserved";
  if (entry.reachability === "error") return "offline";
  if (
    entry.trust === "denied" ||
    entry.read === "denied" ||
    entry.trust === "error"
  ) {
    return "unauthorized";
  }
  if (entry.read === "error") return "error";
  if (entry.stale) return "stale";
  if (
    entry.reachability === "ok" &&
    entry.trust === "ok" &&
    entry.read === "ok"
  ) {
    return "available";
  }
  if (
    entry.reachability === "unknown" &&
    entry.trust === "unknown" &&
    entry.read === "unknown"
  ) {
    return "unobserved";
  }
  return "error";
}

function shortenToken(value: string, head = 8, tail = 4): string {
  if (value.length <= head + tail + 2) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function formatUrlDisplay(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const trimmedPath = parsed.pathname.replace(/\/+$/, "");
    return trimmedPath ? `${parsed.host}${trimmedPath}` : parsed.host;
  } catch {
    return url;
  }
}

function normalizeComparableUrl(value: string): string | null {
  try {
    const parsed = new URL(value);
    const trimmedPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${trimmedPath}`;
  } catch {
    return null;
  }
}

function toSwarmCatalogEntry(entry: ConsoleConnectionEntry): SwarmCatalogEntry {
  const availability = classifySwarmAvailability(entry);
  if (entry.transport === "local") {
    return {
      ...entry,
      displayName: "local",
      disambiguator: "本机空间",
      availability,
    };
  }
  if (entry.transport === "hub") {
    const displayName =
      entry.alias ?? formatUrlDisplay(entry.url) ?? entry.identityKey;
    const ownerPart = entry.owner ? shortenToken(entry.owner) : "unknown-owner";
    const idPart = entry.swarmId ? ` · ${shortenToken(entry.swarmId)}` : "";
    const disambiguator = `${entry.url ?? entry.identityKey} (${ownerPart}${idPart})`;
    return {
      ...entry,
      displayName,
      disambiguator,
      availability,
    };
  }
  const displayName = entry.alias ?? formatUrlDisplay(entry.url) ?? "(unnamed)";
  const disambiguator = entry.url ?? entry.identityKey;
  return {
    ...entry,
    displayName,
    disambiguator,
    availability,
  };
}

function resolveDefaultSwarm(
  items: readonly SwarmCatalogEntry[],
  source: "config" | "legacy-hub-default",
  rawValue: string,
): DefaultSwarmResolution {
  if (
    source === "config" &&
    (rawValue === "local" || rawValue === LOCAL_SWARM_URL)
  ) {
    const localEntry = items.find(
      (item) => item.identityKey === "local:builtin",
    );
    if (localEntry) {
      return {
        status: "resolved",
        source,
        rawValue,
        identityKey: localEntry.identityKey,
        reason: null,
      };
    }
    return {
      status: "invalid",
      source,
      rawValue,
      identityKey: null,
      reason: `Default Swarm "${rawValue}" could not resolve to local:builtin.`,
    };
  }

  if (source === "legacy-hub-default") {
    const hubMatches = items.filter(
      (item) => item.transport === "hub" && item.alias === rawValue,
    );
    if (hubMatches.length === 1) {
      return {
        status: "resolved",
        source,
        rawValue,
        identityKey: hubMatches[0]!.identityKey,
        reason: null,
      };
    }
    if (hubMatches.length > 1) {
      return {
        status: "invalid",
        source,
        rawValue,
        identityKey: null,
        reason: `AMBIGUOUS_DEFAULT: Legacy Hub defaultAlias "${rawValue}" matches multiple Hub Swarms.`,
      };
    }
    return {
      status: "invalid",
      source,
      rawValue,
      identityKey: null,
      reason: `Legacy Hub defaultAlias "${rawValue}" does not match any registered Hub Swarm.`,
    };
  }

  const normalizedRawUrl = normalizeComparableUrl(rawValue);
  if (normalizedRawUrl) {
    const urlMatches = items.filter(
      (item) =>
        item.url !== null &&
        normalizeComparableUrl(item.url) === normalizedRawUrl,
    );
    if (urlMatches.length === 1) {
      return {
        status: "resolved",
        source,
        rawValue,
        identityKey: urlMatches[0]!.identityKey,
        reason: null,
      };
    }
    if (urlMatches.length > 1) {
      return {
        status: "invalid",
        source,
        rawValue,
        identityKey: null,
        reason: `AMBIGUOUS_DEFAULT: Default Swarm URL "${rawValue}" matches multiple registered Swarms (${urlMatches.map((m) => m.identityKey).join(", ")}).`,
      };
    }
  }

  const exactMatches = items.filter(
    (item) => item.alias === rawValue || item.swarmId === rawValue,
  );
  if (exactMatches.length === 1) {
    return {
      status: "resolved",
      source,
      rawValue,
      identityKey: exactMatches[0]!.identityKey,
      reason: null,
    };
  }
  if (exactMatches.length > 1) {
    return {
      status: "invalid",
      source,
      rawValue,
      identityKey: null,
      reason: `AMBIGUOUS_DEFAULT: Default Swarm "${rawValue}" matches multiple registered Swarms (${exactMatches.map((m) => m.identityKey).join(", ")}).`,
    };
  }

  return {
    status: "invalid",
    source,
    rawValue,
    identityKey: null,
    reason: `Default Swarm "${rawValue}" does not match any registered Swarm.`,
  };
}

function parseSortableTimestamp(ts: string | null | undefined): number {
  if (!ts) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function compareTimestampDesc(
  aTs: string | null | undefined,
  bTs: string | null | undefined,
): number {
  const aMs = parseSortableTimestamp(aTs);
  const bMs = parseSortableTimestamp(bTs);
  if (aMs === bMs) return 0;
  return bMs - aMs;
}

function isAttentionEntry(entry: ConsoleRunEntry): boolean {
  return (
    entry.sessionStatus === "crashed" ||
    entry.sessionStatus === "interrupted" ||
    entry.sessionStatus === "disconnected" ||
    entry.phase === "failed"
  );
}

export class SystemConsoleHost {
  private readonly now: () => number;
  private readonly inFlightByCaller = new Map<string, number>();
  private readonly tickets = new Map<string, CloseTicket>();
  private readonly operations: CloseOperationStore;
  private readonly bundleMetaResolver: LocalBundleMetaResolver;
  private snapshotVersion = 0;

  constructor(private readonly ports: SystemConsolePorts) {
    this.now = ports.now ?? (() => Date.now());
    this.operations = new CloseOperationStore(
      ports.stateDir,
      ports.persistOperations ?? true,
      ports.generation,
    );
    this.bundleMetaResolver = new LocalBundleMetaResolver({
      ...(ports.getLocalBlock ? { getLocalBlock: ports.getLocalBlock } : {}),
      now: this.now,
    });
  }

  private assertAuthorized(
    grant: ConsoleGrant | null | undefined,
    permission: ConsolePermission,
  ): ConsoleGrant {
    if (!grant) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "Caller does not hold a System Console host capability grant.",
      );
    }
    if (grant.generation !== this.ports.generation) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "System Console grant expired after Daemon restart.",
      );
    }
    if (!this.ports.isRunActive(grant.runId, grant.appCid)) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "System Console grant is no longer active because the run has ended.",
      );
    }
    const expectedConsoleCid = this.ports.currentConfiguredConsoleCid();
    if (!expectedConsoleCid) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "Configured System Console CID (console.cid) is not set.",
      );
    }
    let normalizedExpected: string;
    let normalizedGrant: string;
    try {
      normalizedExpected = CID.parse(expectedConsoleCid).toV1().toString();
      normalizedGrant = CID.parse(grant.appCid).toV1().toString();
    } catch {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "Invalid System Console grant or configured console.cid.",
      );
    }
    if (normalizedGrant !== normalizedExpected) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "System Console grant appCid does not match the configured System Console CID (console.cid).",
      );
    }
    if (
      !validConsolePermissions(grant.permissions) ||
      !grant.permissions.includes(permission)
    ) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        `Caller lacks required "${permission}" System Console permission.`,
      );
    }
    return grant;
  }

  assertEmbedAuthorized(grant: ConsoleGrant | null | undefined): ConsoleGrant {
    return this.assertAuthorized(grant, "session.embed");
  }

  assertPreviewAuthorized(
    grant: ConsoleGrant | null | undefined,
  ): ConsoleGrant {
    return this.assertAuthorized(grant, "daemon.observe");
  }

  private async withConcurrencySlot<T>(
    runId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const current = this.inFlightByCaller.get(runId) ?? 0;
    if (current >= CONSOLE_MAX_CONCURRENT_QUERIES) {
      throw consoleError(
        "CONSOLE_LIMIT_EXCEEDED",
        `Caller exceeded maximum concurrent System Console queries (${CONSOLE_MAX_CONCURRENT_QUERIES}).`,
      );
    }
    this.inFlightByCaller.set(runId, current + 1);
    try {
      const result = await action();
      const size = Buffer.byteLength(JSON.stringify(result), "utf8");
      if (size > CONSOLE_MAX_RESPONSE_BYTES) {
        throw consoleError(
          "CONSOLE_LIMIT_EXCEEDED",
          "System Console response exceeded 1 MiB safety limit.",
        );
      }
      return result;
    } finally {
      const remaining = (this.inFlightByCaller.get(runId) ?? 1) - 1;
      if (remaining <= 0) this.inFlightByCaller.delete(runId);
      else this.inFlightByCaller.set(runId, remaining);
    }
  }

  private pruneExpiredTickets(): void {
    const currentMs = this.now();
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAtMs <= currentMs) {
        this.tickets.delete(id);
      }
    }
  }

  private sampledIso(): string {
    return new Date(this.now()).toISOString();
  }

  private async buildSwarmAliasByUrl(): Promise<ReadonlyMap<string, string>> {
    const map = new Map<string, string>();
    map.set(LOCAL_SWARM_URL, "local");
    map.set("local", "local");
    for (const swarm of this.ports.listSwarms()) {
      if (swarm.local || swarm.alias === "local") {
        map.set(swarm.cid, "local");
      } else if (swarm.alias) {
        map.set(swarm.cid, swarm.alias);
      }
    }
    if (this.ports.listHubSwarms) {
      try {
        const hubs = await this.ports.listHubSwarms();
        for (const hub of hubs) {
          if (hub.url && hub.alias) {
            map.set(hub.url, hub.alias);
          }
        }
      } catch {
        // Ignore hub registry read failures when resolving display aliases.
      }
    }
    return map;
  }

  private redactLaunchArgsOrNull(argv: readonly string[] | null | undefined): {
    readonly launchArgs: readonly string[] | null;
    readonly launchArgsText: string | null;
  } {
    if (argv === null || argv === undefined) {
      return { launchArgs: null, launchArgsText: null };
    }
    const secrets = this.ports.knownSecrets?.() ?? [];
    const launchArgs = redactLaunchArgs(argv, secrets);
    return {
      launchArgs,
      launchArgsText: formatLaunchArgsPreview(launchArgs),
    };
  }

  private applyBundleMeta(
    entry: ConsoleRunEntry,
    metaByCid: ReadonlyMap<string, LocalBundleMeta>,
  ): ConsoleRunEntry {
    const appMeta = entry.appCid ? metaByCid.get(entry.appCid) : undefined;
    const inputMeta = entry.inputCid
      ? metaByCid.get(entry.inputCid)
      : undefined;
    const outputMeta = entry.outputCid
      ? metaByCid.get(entry.outputCid)
      : undefined;
    const candidateMeta = entry.candidateOutputCid
      ? metaByCid.get(entry.candidateOutputCid)
      : undefined;
    return {
      ...entry,
      appTitle: appMeta?.title ?? null,
      contentTitle: entry.inputCid ? (inputMeta?.title ?? null) : null,
      outputTitle: entry.outputCid ? (outputMeta?.title ?? null) : null,
      outputSchemaCid: entry.outputCid ? (outputMeta?.schemaCid ?? null) : null,
      outputAvailable: entry.outputCid
        ? (outputMeta?.available ?? false)
        : null,
      candidateOutputTitle: entry.candidateOutputCid
        ? (candidateMeta?.title ?? null)
        : null,
      candidateOutputAvailable: entry.candidateOutputCid
        ? (candidateMeta?.available ?? false)
        : null,
    };
  }

  private async buildCombinedRuns(options: {
    readonly historyLimit: number;
    readonly beforeId?: string;
    readonly resolveMetadata: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly all: readonly ConsoleRunEntry[];
    readonly active: readonly ConsoleRunEntry[];
    readonly attention: readonly ConsoleRunEntry[];
    readonly history: readonly ConsoleRunEntry[];
    readonly historyPageOrder: readonly ConsoleRunEntry[];
    readonly counts: RunsSampleCounts;
    readonly nextHistoryBefore: string | null;
    readonly historyLimited: boolean;
  }> {
    const activeRuns = this.ports.listActiveRuns();
    const sessions = this.ports.listSessions();
    const swarmAliasByUrl = await this.buildSwarmAliasByUrl();
    const sessionByRunId = new Map<string, SessionReadOnlySnapshot>();

    for (const session of sessions) {
      if (session.runId) {
        sessionByRunId.set(session.runId, session);
      }
    }

    const historyPage = this.ports.listHistoryRuns(
      options.historyLimit,
      options.beforeId,
    );
    const noteLookupIds: string[] = [];
    for (const run of activeRuns) noteLookupIds.push(run.id);
    for (const session of sessions) {
      noteLookupIds.push(session.sessionId);
      if (session.runId) noteLookupIds.push(session.runId);
    }
    for (const rec of historyPage.items) noteLookupIds.push(rec.id);
    const notesById =
      this.ports.getSessionNotes?.(noteLookupIds) ??
      new Map<string, SessionNoteSnapshot>();
    const noteFor = (id: string | null): SessionNoteSnapshot =>
      (id ? notesById.get(id) : undefined) ?? EMPTY_SESSION_NOTE_SNAPSHOT;

    const activeEntries: ConsoleRunEntry[] = [];
    const seenRunIds = new Set<string>();

    for (const run of activeRuns) {
      seenRunIds.add(run.id);
      const linked = sessionByRunId.get(run.id);
      const sdk = linked?.sdkMetadata ?? null;
      const source = parseSourceTarget({
        openTarget: run.openTarget ?? null,
        sessionTarget: linked?.target ?? null,
        sessionSwarm: linked?.swarm ?? null,
        swarmAliasByUrl,
      });
      const { launchArgs, launchArgsText } = this.redactLaunchArgsOrNull(
        run.argv,
      );
      const inputCid = run.inputCid ?? sdk?.inputCid ?? null;
      const outputCid = linked?.outputCid ?? null;
      const candidateOutputCid = linked?.candidateOutputCid ?? null;
      const pendingDraft = linked?.pendingDraft ?? null;
      const noteSnap = noteFor(linked?.sessionId ?? run.id);

      activeEntries.push({
        key: `run:${run.id}`,
        runId: run.id,
        sessionId: linked?.sessionId ?? null,
        origin: run.origin,
        appCid: run.appCid,
        appTitle: null,
        inputCid,
        contentTitle: null,
        sourceTarget: source.sourceTarget,
        sourceSwarm: source.sourceSwarm,
        sourcePath: source.sourcePath,
        launchArgs,
        launchArgsText,
        outputCid,
        outputPath: null,
        targetKind: "session",
        outputTitle: null,
        outputSchemaCid: null,
        outputAvailable: null,
        candidateOutputCid,
        candidateOutputTitle: null,
        candidateOutputAvailable: null,
        confirmedCid: linked?.confirmedCid ?? sdk?.confirmedCid ?? null,
        lastSavedRevision: sdk?.lastSavedRevision ?? null,
        hasPendingDraft: Boolean(pendingDraft),
        pendingDraft,
        published: linked?.published ?? null,
        phase: run.phase,
        sessionStatus: linked?.status ?? null,
        ...(linked?.reason ? { sessionReason: linked.reason } : {}),
        ...(linked?.lifecycleTier !== undefined
          ? { lifecycleTier: linked.lifecycleTier }
          : {}),
        ...(linked?.reclaimable !== undefined
          ? { reclaimable: linked.reclaimable }
          : {}),
        ...(linked?.backgroundRetention !== undefined
          ? { backgroundRetention: linked.backgroundRetention }
          : {}),
        ...(linked?.memoryBytes !== undefined
          ? { memoryBytes: linked.memoryBytes }
          : {}),
        ...(linked?.memorySampledAt !== undefined
          ? { memorySampledAt: linked.memorySampledAt }
          : {}),
        ...(linked?.memorySource !== undefined
          ? { memorySource: linked.memorySource }
          : {}),
        readOnly: linked?.readOnly ?? run.origin === "exec",
        startedAt: run.startedAt || null,
        endedAt: null,
        revision: linked?.revision ?? null,
        dirty: sdk ? sdk.dirty : null,
        submitted: sdk ? sdk.outcomeStatus === "finished" : null,
        changedFromInput: sdk ? sdk.changedFromInput : null,
        checkpointsCount: linked?.checkpoints.length ?? 0,
        metadataSource: linked?.metadataSource ?? "none",
        metadataObservedAt: sdk?.receivedAt ?? linked?.updatedAt ?? null,
        webUrl: isSafeLoopbackUrl(linked?.webUrl ?? null),
        viewUri: linked?.viewUri ?? null,
        pid: linked?.pid ?? run.pid,
        processAlive: linked?.processAlive ?? null,
        historyEnabled: run.historyEnabled,
        logState: run.logEnabled ? "enabled" : "disabled",
        retentionState: run.retainEnabled ? "active-execution" : "none",
        error: run.historyWriteError ?? linked?.error ?? null,
        note: noteSnap.note,
        noteUpdatedAt: noteSnap.noteUpdatedAt,
        noteVersion: noteSnap.noteVersion,
      });
    }

    // Sessions whose runId is not in activeRuns (e.g., recovered after restart)
    for (const session of sessions) {
      if (session.runId && seenRunIds.has(session.runId)) continue;
      if (session.status === "finished") continue;
      const historyRec = session.runId
        ? this.ports.getHistoryRun(session.runId)
        : null;
      const sdk = session.sdkMetadata;
      const source = parseSourceTarget({
        openTarget: null,
        sessionTarget: session.target,
        sessionSwarm: session.swarm,
        swarmAliasByUrl,
      });
      const { launchArgs, launchArgsText } = this.redactLaunchArgsOrNull(
        historyRec ? historyRec.argv : null,
      );
      const inputCid =
        sdk?.inputCid ?? (session.mode === "open" ? session.bundleCid : null);
      const outputCid = historyRec?.outputCid ?? session.outputCid ?? null;
      const candidateOutputCid = session.candidateOutputCid;
      const pendingDraft = session.pendingDraft ?? null;
      const noteSnap = noteFor(session.sessionId);

      activeEntries.push({
        key: session.runId
          ? `run:${session.runId}`
          : `session:${session.sessionId}`,
        runId: session.runId,
        sessionId: session.sessionId,
        origin: session.origin,
        appCid: session.appCid,
        appTitle: null,
        inputCid,
        contentTitle: null,
        sourceTarget: source.sourceTarget,
        sourceSwarm: source.sourceSwarm,
        sourcePath: source.sourcePath,
        launchArgs,
        launchArgsText,
        outputCid,
        outputPath: historyRec?.outputPath ?? null,
        targetKind: "session",
        outputTitle: null,
        outputSchemaCid: null,
        outputAvailable: null,
        candidateOutputCid,
        candidateOutputTitle: null,
        candidateOutputAvailable: null,
        confirmedCid: session.confirmedCid ?? sdk?.confirmedCid ?? null,
        lastSavedRevision: sdk?.lastSavedRevision ?? null,
        hasPendingDraft: Boolean(pendingDraft),
        pendingDraft,
        published: session.published ?? null,
        phase: historyRec ? historyRec.status : "session-only",
        sessionStatus: session.status,
        ...(session.reason ? { sessionReason: session.reason } : {}),
        ...(session.lifecycleTier !== undefined
          ? { lifecycleTier: session.lifecycleTier }
          : {}),
        ...(session.reclaimable !== undefined
          ? { reclaimable: session.reclaimable }
          : {}),
        ...(session.backgroundRetention !== undefined
          ? { backgroundRetention: session.backgroundRetention }
          : {}),
        ...(session.memoryBytes !== undefined
          ? { memoryBytes: session.memoryBytes }
          : {}),
        ...(session.memorySampledAt !== undefined
          ? { memorySampledAt: session.memorySampledAt }
          : {}),
        ...(session.memorySource !== undefined
          ? { memorySource: session.memorySource }
          : {}),
        readOnly: session.readOnly,
        startedAt: historyRec?.startedAt ?? (session.openedAt || null),
        endedAt: session.endedAt ?? historyRec?.endedAt ?? null,
        revision: session.revision,
        dirty: sdk ? sdk.dirty : null,
        submitted: historyRec
          ? Boolean(historyRec.outputCid && historyRec.status === "succeeded")
          : sdk
            ? sdk.outcomeStatus === "finished"
            : null,
        changedFromInput: sdk ? sdk.changedFromInput : null,
        checkpointsCount: session.checkpoints.length,
        metadataSource: session.metadataSource,
        metadataObservedAt: sdk?.receivedAt ?? session.updatedAt,
        webUrl: isSafeLoopbackUrl(session.webUrl),
        viewUri: session.viewUri,
        pid: session.pid,
        processAlive: session.processAlive,
        historyEnabled: historyRec ? true : null,
        logState: historyRec?.log ?? "unknown",
        retentionState: historyRec ? historyRec.retention.state : "unknown",
        error: historyRec?.error?.message ?? session.error ?? null,
        note: noteSnap.note,
        noteUpdatedAt: noteSnap.noteUpdatedAt,
        noteVersion: noteSnap.noteVersion,
      });
    }

    const historyEntries: ConsoleRunEntry[] = [];
    for (const rec of historyPage.items) {
      // Confirmed terminal history takes precedence if a finalizing runId is already persisted.
      if (seenRunIds.has(rec.id)) {
        const idx = activeEntries.findIndex((item) => item.runId === rec.id);
        if (idx >= 0 && activeEntries[idx]!.phase === "finalizing") {
          activeEntries.splice(idx, 1);
        }
      }
      const linked = sessionByRunId.get(rec.id);
      const sdk = linked?.sdkMetadata ?? null;
      const source = parseSourceTarget({
        openTarget: null,
        sessionTarget: linked?.target ?? null,
        sessionSwarm: linked?.swarm ?? null,
        swarmAliasByUrl,
      });
      const { launchArgs, launchArgsText } = this.redactLaunchArgsOrNull(
        rec.argv,
      );
      const inputCid =
        sdk?.inputCid ?? (linked?.mode === "open" ? linked.bundleCid : null);
      const outputCid = rec.outputCid;
      const candidateOutputCid = linked?.candidateOutputCid ?? null;
      const pendingDraft = linked?.pendingDraft ?? null;
      const noteSnap = noteFor(linked?.sessionId ?? rec.id);

      historyEntries.push({
        key: `run:${rec.id}`,
        runId: rec.id,
        sessionId: linked?.sessionId ?? null,
        origin: rec.origin,
        appCid: rec.appCid,
        appTitle: null,
        inputCid,
        contentTitle: null,
        sourceTarget: source.sourceTarget,
        sourceSwarm: source.sourceSwarm,
        sourcePath: source.sourcePath,
        launchArgs,
        launchArgsText,
        outputCid,
        outputPath: rec.outputPath ?? null,
        targetKind: linked ? "session" : "history",
        outputTitle: null,
        outputSchemaCid: null,
        outputAvailable: null,
        candidateOutputCid,
        candidateOutputTitle: null,
        candidateOutputAvailable: null,
        confirmedCid: linked?.confirmedCid ?? sdk?.confirmedCid ?? null,
        lastSavedRevision: sdk?.lastSavedRevision ?? null,
        hasPendingDraft: Boolean(pendingDraft),
        pendingDraft,
        published: linked?.published ?? null,
        phase: rec.status,
        sessionStatus: linked?.status ?? null,
        ...(linked?.reason ? { sessionReason: linked.reason } : {}),
        ...(linked?.lifecycleTier !== undefined
          ? { lifecycleTier: linked.lifecycleTier }
          : {}),
        ...(linked?.reclaimable !== undefined
          ? { reclaimable: linked.reclaimable }
          : {}),
        ...(linked?.backgroundRetention !== undefined
          ? { backgroundRetention: linked.backgroundRetention }
          : {}),
        ...(linked?.memoryBytes !== undefined
          ? { memoryBytes: linked.memoryBytes }
          : {}),
        ...(linked?.memorySampledAt !== undefined
          ? { memorySampledAt: linked.memorySampledAt }
          : {}),
        ...(linked?.memorySource !== undefined
          ? { memorySource: linked.memorySource }
          : {}),
        readOnly: linked?.readOnly ?? null,
        startedAt: rec.startedAt || null,
        endedAt: rec.endedAt || null,
        revision: linked?.revision ?? null,
        dirty: sdk ? sdk.dirty : null,
        submitted: Boolean(rec.outputCid && rec.status === "succeeded"),
        changedFromInput: sdk ? sdk.changedFromInput : null,
        checkpointsCount: linked?.checkpoints.length ?? 0,
        metadataSource: linked?.metadataSource ?? "none",
        metadataObservedAt: sdk?.receivedAt ?? rec.endedAt,
        webUrl: null,
        viewUri: linked?.viewUri ?? null,
        pid: linked?.pid ?? null,
        processAlive: false,
        historyEnabled: true,
        logState: rec.log ?? "disabled",
        retentionState: rec.retention.state,
        error: rec.error?.message ?? null,
        note: noteSnap.note,
        noteUpdatedAt: noteSnap.noteUpdatedAt,
        noteVersion: noteSnap.noteVersion,
      });
    }

    let resolvedActive = activeEntries;
    let resolvedHistory = historyEntries;
    if (options.resolveMetadata) {
      const cidsToResolve: Array<string | null> = [];
      for (const entry of [...activeEntries, ...historyEntries]) {
        cidsToResolve.push(
          entry.appCid,
          entry.inputCid,
          entry.outputCid,
          entry.candidateOutputCid,
        );
      }
      const metaByCid = await this.bundleMetaResolver.resolveMany(
        cidsToResolve,
        options.signal,
      );
      resolvedActive = activeEntries.map((entry) =>
        this.applyBundleMeta(entry, metaByCid),
      );
      resolvedHistory = historyEntries.map((entry) =>
        this.applyBundleMeta(entry, metaByCid),
      );
    }

    const sortedNonTerminal = [...resolvedActive].sort((a, b) =>
      compareTimestampDesc(a.startedAt, b.startedAt),
    );
    const sortedHistory = [...resolvedHistory].sort((a, b) =>
      compareTimestampDesc(a.endedAt ?? a.startedAt, b.endedAt ?? b.startedAt),
    );

    const activeGroup = sortedNonTerminal.filter(
      (entry) => !isAttentionEntry(entry),
    );
    const nonTerminalAttention = sortedNonTerminal.filter(isAttentionEntry);
    const historyAttention = sortedHistory.filter(isAttentionEntry);
    const attentionMap = new Map<string, ConsoleRunEntry>();
    for (const entry of nonTerminalAttention) {
      attentionMap.set(entry.key, entry);
    }
    for (const entry of historyAttention) {
      if (!attentionMap.has(entry.key)) {
        attentionMap.set(entry.key, entry);
      }
    }
    const attentionGroup = [...attentionMap.values()];

    const allMap = new Map<string, ConsoleRunEntry>();
    for (const entry of sortedNonTerminal) {
      allMap.set(entry.key, entry);
    }
    for (const entry of sortedHistory) {
      if (!allMap.has(entry.key)) {
        allMap.set(entry.key, entry);
      }
    }
    const allGroup = [...allMap.values()];

    const historyLimited =
      historyPage.nextBefore !== null ||
      historyPage.items.length >= options.historyLimit;

    return {
      all: allGroup,
      active: activeGroup,
      attention: attentionGroup,
      history: sortedHistory,
      historyPageOrder: resolvedHistory,
      counts: {
        all: allGroup.length,
        active: activeGroup.length,
        attention: attentionGroup.length,
        history: sortedHistory.length,
        scope: "loaded-sample",
      },
      nextHistoryBefore: historyPage.nextBefore,
      historyLimited,
    };
  }

  private async buildConnections(sampledMs: number): Promise<{
    readonly items: readonly ConsoleConnectionEntry[];
    readonly observedAt: string | null;
  }> {
    const items: ConsoleConnectionEntry[] = [];
    const seen = new Set<string>();
    const healthMap =
      this.ports.listHubHealth?.(this.ports.stateDir) ??
      listHubHealthObservations(this.ports.stateDir);
    let latestObserved: string | null = null;
    const noteObserved = (ts: string | null) => {
      if (ts && (!latestObserved || ts > latestObserved)) latestObserved = ts;
    };

    // 1. Local & legacy registered swarms from State
    for (const swarm of this.ports.listSwarms()) {
      const isLocal = Boolean(swarm.local) || swarm.alias === "local";
      const identityKey = isLocal ? "local:builtin" : `legacy:${swarm.cid}`;
      if (seen.has(identityKey)) continue;
      seen.add(identityKey);
      items.push({
        identityKey,
        transport: isLocal ? "local" : "legacy",
        alias: swarm.alias,
        url: isLocal ? null : swarm.cid,
        owner: null,
        swarmId: isLocal ? "local" : null,
        reachability: isLocal ? "not-applicable" : "unknown",
        trust: isLocal ? "not-applicable" : "unknown",
        read: isLocal ? "ok" : "unknown",
        write: isLocal ? "ok" : "unknown",
        lastSeq: null,
        lastHeadCid: null,
        observedAt: isLocal ? new Date(sampledMs).toISOString() : null,
        lastSuccessAt: null,
        lastFailureAt: null,
        stale: !isLocal,
        errorCode: null,
        errorMessage: null,
      });
    }

    // 2. Independent Hub client registry (hub-swarms.json)
    const hubSwarms = this.ports.listHubSwarms
      ? await this.ports.listHubSwarms()
      : await listHubSwarms(this.ports.stateDir);
    for (const hub of hubSwarms) {
      const healthKey = `${hub.url}\n${hub.owner}`;
      const identityKey = `hub:${hub.url}:${hub.owner}:${hub.swarmId ?? "pending"}`;
      if (seen.has(identityKey)) continue;
      seen.add(identityKey);
      const obs = healthMap.get(healthKey);
      const obsMs = obs?.observedAt ? Date.parse(obs.observedAt) : NaN;
      const stale =
        !obs ||
        !Number.isFinite(obsMs) ||
        obsMs > sampledMs + 5_000 ||
        sampledMs - obsMs > CONSOLE_FRESHNESS_MS;
      noteObserved(obs?.observedAt ?? null);
      items.push({
        identityKey,
        transport: "hub",
        alias: hub.alias,
        url: hub.url,
        owner: hub.owner,
        swarmId: obs?.swarmId ?? hub.swarmId ?? null,
        reachability: obs?.reachability ?? "unknown",
        trust: obs?.trust ?? "unknown",
        read: obs?.read ?? "unknown",
        write: obs?.write ?? "unknown",
        lastSeq: obs?.lastSeq ?? hub.lastSeq ?? null,
        lastHeadCid: obs?.lastHeadCid ?? hub.lastHeadCid ?? null,
        observedAt: obs?.observedAt ?? null,
        lastSuccessAt: obs?.lastSuccessAt ?? null,
        lastFailureAt: obs?.lastFailureAt ?? null,
        stale,
        errorCode: obs?.errorCode ?? null,
        errorMessage: obs?.errorMessage ?? null,
      });
    }

    return { items, observedAt: latestObserved };
  }

  async query(
    grant: ConsoleGrant | null | undefined,
    rawRequest: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    const caller = this.assertAuthorized(grant, "daemon.observe");
    const req = asPlainObject(rawRequest, "console query");
    const kind = typeof req.kind === "string" ? req.kind : "";
    if (!ALLOWED_QUERY_KINDS.has(kind)) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        `Unsupported console query kind "${kind}".`,
      );
    }

    return this.withConcurrencySlot(caller.runId, async () => {
      signal.throwIfAborted();
      const sampledMs = this.now();
      const sampledAt = new Date(sampledMs).toISOString();
      const snapshotVersion = ++this.snapshotVersion;

      if (kind === "overview") {
        assertAllowedKeys(req, ["kind"], "overview query");
        const runs = await this.buildCombinedRuns({
          historyLimit: 100,
          resolveMetadata: false,
          signal,
        });
        let connectionsObs: Observation<{
          total: number;
          stale: number;
          unhealthy: number;
        }>;
        try {
          const conn = await this.buildConnections(sampledMs);
          connectionsObs = {
            value: {
              total: conn.items.length,
              stale: conn.items.filter((c) => c.stale).length,
              unhealthy: conn.items.filter(
                (c) =>
                  c.reachability === "error" ||
                  c.trust === "error" ||
                  c.trust === "denied" ||
                  c.read === "error" ||
                  c.read === "denied",
              ).length,
            },
            source: "state+hub-registry",
            observedAt: conn.observedAt,
            sampledAt,
            completeness: "complete",
            stale: conn.items.some((c) => c.stale),
            error: null,
          };
        } catch (error) {
          connectionsObs = {
            value: null,
            source: "state+hub-registry",
            observedAt: null,
            sampledAt,
            completeness: "unknown",
            stale: true,
            error: {
              code: "CONNECTIONS_UNAVAILABLE",
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }

        let storageObs: Observation<{
          cachedBytes: number;
          pinnedBytes: number;
          protectedBytes: number;
          reclaimableBytes: null;
          ownersCount: number;
          complete: boolean;
        }>;
        try {
          const st = await this.ports.observeStorage(signal);
          storageObs = {
            value: {
              cachedBytes: st.cachedBytes,
              pinnedBytes: st.pinnedBytes,
              protectedBytes: st.protectedBytes,
              reclaimableBytes: null,
              ownersCount: st.owners.length,
              complete: st.complete,
            },
            source: "ipfs-store-retention",
            observedAt: st.sampledAt,
            sampledAt,
            completeness: st.complete ? "complete" : "partial",
            stale: false,
            error: null,
          };
        } catch (error) {
          storageObs = {
            value: null,
            source: "ipfs-store-retention",
            observedAt: null,
            sampledAt,
            completeness: "unknown",
            stale: true,
            error: {
              code: "STORAGE_UNAVAILABLE",
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }

        let diagnosticsObs: Observation<{
          totalRetained: number;
          recentConflicts: number;
          coverageStart: string | null;
        }>;
        try {
          const diag = (this.ports.queryDiagnostics ?? queryDiagnosticEvents)(
            this.ports.stateDir,
            { limit: 50 },
          );
          diagnosticsObs = {
            value: {
              totalRetained: diag.totalRetained,
              recentConflicts: diag.items.filter(
                (item) => item.status === "conflict",
              ).length,
              coverageStart: diag.coverageStart,
            },
            source: "console-diagnostics-journal",
            observedAt: diag.items[0]?.observedAt ?? diag.coverageStart,
            sampledAt,
            completeness: "complete",
            stale: false,
            error: null,
          };
        } catch (error) {
          diagnosticsObs = {
            value: null,
            source: "console-diagnostics-journal",
            observedAt: null,
            sampledAt,
            completeness: "unknown",
            stale: true,
            error: {
              code: "DIAGNOSTICS_UNAVAILABLE",
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }

        let pressureObs: Observation<SessionPressureSnapshot> | undefined;
        if (this.ports.observeSessionPressure) {
          try {
            const snap = await this.ports.observeSessionPressure(signal);
            pressureObs = {
              value: snap,
              source: "session-registry+process-memory",
              observedAt: snap.sampledAt,
              sampledAt,
              completeness:
                snap.memoryPressure.unknownMemorySessions > 0
                  ? "partial"
                  : "complete",
              stale: false,
              error: null,
            };
          } catch (error) {
            pressureObs = {
              value: null,
              source: "session-registry+process-memory",
              observedAt: null,
              sampledAt,
              completeness: "unknown",
              stale: true,
              error: {
                code: "PRESSURE_UNAVAILABLE",
                message: error instanceof Error ? error.message : String(error),
              },
            };
          }
        }

        return {
          snapshotVersion,
          sampledAt,
          generation: this.ports.generation,
          callerRunId: caller.runId,
          coverage: {
            activeRuns: "current-daemon-only",
            sessions: "session-registry-snapshot",
            history: "local-state-sqlite",
            externalProcesses: "not-enumerated",
          },
          runs: {
            value: {
              activeCount: runs.active.length,
              attentionCount: runs.attention.length,
              historySampleCount: runs.history.length,
              sessionsCount: this.ports.listSessions().length,
              closeOperationsCount: this.operations.list().length,
            },
            source: "daemon+registry+history",
            observedAt: sampledAt,
            sampledAt,
            completeness: "complete",
            stale: false,
            error: null,
          },
          connections: connectionsObs,
          storage: storageObs,
          diagnostics: diagnosticsObs,
          ...(pressureObs !== undefined
            ? {
                pressure: pressureObs,
                pressureSummary: pressureObs.value,
              }
            : {}),
        };
      }

      if (kind === "swarms") {
        assertAllowedKeys(req, ["kind"], "swarms query");
        try {
          const conn = await this.buildConnections(sampledMs);
          const items = conn.items.map(toSwarmCatalogEntry);
          const rawConfig = this.ports.getDefaultSwarmConfig
            ? this.ports.getDefaultSwarmConfig()
            : undefined;
          const configValue =
            typeof rawConfig === "string" && rawConfig.trim().length > 0
              ? rawConfig.trim()
              : null;

          let defaultResolution: DefaultSwarmResolution;
          if (configValue !== null) {
            defaultResolution = resolveDefaultSwarm(
              items,
              "config",
              configValue,
            );
          } else {
            const rawLegacy = this.ports.readRawDefaultHubAlias
              ? await this.ports.readRawDefaultHubAlias()
              : this.ports.listHubSwarms
                ? null
                : await readRawDefaultHubSwarmAlias(this.ports.stateDir);
            const legacyValue =
              typeof rawLegacy === "string" && rawLegacy.trim().length > 0
                ? rawLegacy.trim()
                : null;
            if (legacyValue !== null) {
              defaultResolution = resolveDefaultSwarm(
                items,
                "legacy-hub-default",
                legacyValue,
              );
            } else {
              defaultResolution = {
                status: "unset",
                source: "none",
                rawValue: null,
                identityKey: "local:builtin",
                reason:
                  "CLI default Swarm is not set; defaulting viewport to local.",
              };
            }
          }

          const response: SwarmsResponse = {
            snapshotVersion,
            sampledAt,
            observedAt: conn.observedAt,
            items,
            defaultResolution,
          };
          return response;
        } catch (error) {
          if (error instanceof HostError && error.code.startsWith("CONSOLE_")) {
            throw error;
          }
          throw consoleError(
            "CONSOLE_UNAVAILABLE",
            `Failed to read Swarm registry: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (kind === "profile") {
        assertAllowedKeys(req, ["kind"], "profile query");
        let displayName: string | null = null;
        if (this.ports.getProfile) {
          const raw = await this.ports.getProfile(signal);
          const trimmed =
            typeof raw.displayName === "string" ? raw.displayName.trim() : "";
          displayName = trimmed.length > 0 ? trimmed : null;
        }
        const response: ConsoleProfileResponse = {
          snapshotVersion,
          sampledAt,
          displayName,
        };
        return response;
      }

      if (kind === "fsLs") {
        assertAllowedKeys(
          req,
          ["kind", "identityKey", "path", "limit", "cursor"],
          "fsLs query",
        );
        const identityKey = parseIdentityKeyArg(req.identityKey);
        const path = parseConsoleFsPath(req.path, true);
        const limit = parseLimit(
          req.limit,
          CONSOLE_FS_LS_DEFAULT_LIMIT,
          CONSOLE_FS_LS_MAX_LIMIT,
        );
        let cursor: string | undefined;
        if (req.cursor !== undefined && req.cursor !== null) {
          if (
            typeof req.cursor !== "string" ||
            req.cursor.length === 0 ||
            req.cursor.length > 512
          ) {
            throw consoleError(
              "CONSOLE_INVALID_ARGUMENT",
              'Field "cursor" must be a non-empty string.',
            );
          }
          cursor = req.cursor;
        }
        const conn = await this.buildConnections(sampledMs);
        const target = conn.items
          .map(toSwarmCatalogEntry)
          .find((item) => item.identityKey === identityKey);
        if (!target) {
          throw consoleError(
            "CONSOLE_STALE_TARGET",
            `Swarm "${identityKey}" is not in the current registered catalog.`,
          );
        }
        if (!this.ports.fsLs) {
          throw consoleError(
            "CONSOLE_UNAVAILABLE",
            "System Console filesystem listing is unavailable.",
          );
        }
        const payload = await this.ports.fsLs(
          {
            target,
            path,
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            scopeId: caller.runId,
          },
          signal,
        );
        const response: ConsoleFsListResponse = {
          snapshotVersion,
          sampledAt,
          identityKey: target.identityKey,
          path: payload.path,
          cid: payload.cid,
          parentPath: payload.parentPath,
          isInsideBundle: payload.isInsideBundle,
          entries: payload.entries.map(normalizeConsoleFsEntry),
          total: payload.total,
          truncated: payload.truncated,
          nextCursor: payload.nextCursor,
          source: payload.source,
        };
        return response;
      }

      if (kind === "fsStat") {
        assertAllowedKeys(req, ["kind", "identityKey", "path"], "fsStat query");
        const identityKey = parseIdentityKeyArg(req.identityKey);
        const path = parseConsoleFsPath(req.path, false);
        const conn = await this.buildConnections(sampledMs);
        const target = conn.items
          .map(toSwarmCatalogEntry)
          .find((item) => item.identityKey === identityKey);
        if (!target) {
          throw consoleError(
            "CONSOLE_STALE_TARGET",
            `Swarm "${identityKey}" is not in the current registered catalog.`,
          );
        }
        if (!this.ports.fsStat) {
          throw consoleError(
            "CONSOLE_UNAVAILABLE",
            "System Console filesystem stat is unavailable.",
          );
        }
        const payload = await this.ports.fsStat(
          { target, path, scopeId: caller.runId },
          signal,
        );
        const response: ConsoleFsStatResponse = {
          snapshotVersion,
          sampledAt,
          identityKey: target.identityKey,
          entry: normalizeConsoleFsEntry(payload.entry),
          source: payload.source,
        };
        return response;
      }

      if (kind === "fsSearch") {
        assertAllowedKeys(
          req,
          ["kind", "identityKey", "q", "entryKind", "limit", "offset"],
          "fsSearch query",
        );
        const identityKey = parseIdentityKeyArg(req.identityKey);
        if (typeof req.q !== "string") {
          throw consoleError(
            "CONSOLE_INVALID_ARGUMENT",
            'Field "q" must be a non-empty string.',
          );
        }
        let q: string;
        try {
          q = validateSearchQuery(req.q);
        } catch (error) {
          throw consoleError(
            "CONSOLE_INVALID_ARGUMENT",
            error instanceof Error ? error.message : String(error),
          );
        }
        const entryKind =
          req.entryKind === undefined
            ? "all"
            : req.entryKind === "all" ||
                req.entryKind === "bundle" ||
                req.entryKind === "dir" ||
                req.entryKind === "file"
              ? req.entryKind
              : (() => {
                  throw consoleError(
                    "CONSOLE_INVALID_ARGUMENT",
                    'Field "entryKind" must be one of "all", "bundle", "dir", "file".',
                  );
                })();
        const limit = parseLimit(
          req.limit,
          CONSOLE_FS_SEARCH_DEFAULT_LIMIT,
          CONSOLE_FS_SEARCH_MAX_LIMIT,
        );
        const offset = parseOffset(req.offset);
        const conn = await this.buildConnections(sampledMs);
        const target = conn.items
          .map(toSwarmCatalogEntry)
          .find((item) => item.identityKey === identityKey);
        if (!target) {
          throw consoleError(
            "CONSOLE_STALE_TARGET",
            `Swarm "${identityKey}" is not in the current registered catalog.`,
          );
        }
        if (!this.ports.fsSearch) {
          throw consoleError(
            "CONSOLE_UNAVAILABLE",
            "System Console filesystem search is unavailable.",
          );
        }
        const payload = await this.ports.fsSearch(
          {
            target,
            q,
            kind: entryKind,
            limit,
            offset,
            scopeId: caller.runId,
          },
          signal,
        );
        const response: ConsoleFsSearchResponse = {
          snapshotVersion,
          sampledAt,
          identityKey: target.identityKey,
          query: q,
          scope: "entire-swarm",
          indexedAt: payload.indexedAt,
          offset,
          limit,
          total: payload.total,
          hasMore: payload.hasMore,
          nextOffset: payload.nextOffset,
          matches: payload.matches.map(normalizeConsoleFsEntry),
        };
        return response;
      }

      if (kind === "runs") {
        assertAllowedKeys(
          req,
          ["kind", "scope", "limit", "cursor"],
          "runs query",
        );
        const scope: RunsScope =
          req.scope === undefined
            ? "active"
            : req.scope === "all" ||
                req.scope === "active" ||
                req.scope === "history" ||
                req.scope === "attention"
              ? req.scope
              : (() => {
                  throw consoleError(
                    "CONSOLE_INVALID_ARGUMENT",
                    'Field "scope" must be "all", "active", "attention" or "history".',
                  );
                })();
        const limit = parseLimit(req.limit, 25);
        const cursor = decodeCursor(
          req.cursor,
          `runs:${scope}`,
          this.ports.generation,
        );
        if (scope === "active" || scope === "attention") {
          const combined = await this.buildCombinedRuns({
            historyLimit: Math.max(limit, 100),
            resolveMetadata: true,
            signal,
          });
          const list = combined[scope];
          const offset =
            typeof cursor?.offset === "number" && cursor.offset >= 0
              ? cursor.offset
              : 0;
          const items = list.slice(offset, offset + limit);
          const nextCursor =
            offset + limit < list.length
              ? encodeCursor({
                  scope: `runs:${scope}`,
                  generation: this.ports.generation,
                  offset: offset + limit,
                })
              : null;
          const response: RunsResponse = {
            snapshotVersion,
            sampledAt,
            scope,
            items,
            nextCursor,
            counts: combined.counts,
            historyLimited: combined.historyLimited,
            coverage: {
              daemonManaged: true,
              cliRegistered: true,
              unregisteredOsProcesses: false,
            },
          };
          return response;
        }

        const beforeId =
          typeof cursor?.beforeId === "string" ? cursor.beforeId : undefined;
        const combined = await this.buildCombinedRuns({
          historyLimit: limit,
          ...(beforeId !== undefined ? { beforeId } : {}),
          resolveMetadata: true,
          signal,
        });
        const items =
          scope === "all"
            ? beforeId !== undefined
              ? combined.history
              : combined.all
            : combined.historyPageOrder;
        const nextCursor = combined.nextHistoryBefore
          ? encodeCursor({
              scope: `runs:${scope}`,
              generation: this.ports.generation,
              beforeId: combined.nextHistoryBefore,
            })
          : null;
        const response: RunsResponse = {
          snapshotVersion,
          sampledAt,
          scope,
          items,
          nextCursor,
          counts: combined.counts,
          historyLimited: combined.historyLimited,
          ...(scope === "all"
            ? {
                coverage: {
                  daemonManaged: true,
                  cliRegistered: true,
                  unregisteredOsProcesses: false,
                },
              }
            : {}),
        };
        return response;
      }

      if (kind === "session") {
        assertAllowedKeys(req, ["kind", "sessionId"], "session query");
        if (typeof req.sessionId !== "string" || !req.sessionId.trim()) {
          throw consoleError(
            "CONSOLE_INVALID_ARGUMENT",
            'Field "sessionId" is required.',
          );
        }
        const target = this.resolveControlTarget(req.sessionId.trim());
        if (!target) {
          throw consoleError(
            "CONSOLE_INVALID_ARGUMENT",
            `Session "${req.sessionId}" not found.`,
          );
        }
        const { session, activeRun, historyRun } = target;
        const isSelf = this.isSelfTarget(target, caller.runId);
        const allowedActions = this.allowedCloseActions(target, isSelf);
        const localOutputActualCid = await this.readLocalOutputActualCid(
          target.outputPath,
          signal,
        );
        const controlVersion = computeControlVersion(
          this.toControlVersionInput(target, localOutputActualCid),
        );
        const outputGuard =
          !isSelf &&
          this.isTerminalDeadTarget(target) &&
          target.outputPath &&
          target.outputCid
            ? await this.assessOutputGuard(target, signal)
            : null;
        const swarmAliasByUrl = await this.buildSwarmAliasByUrl();
        const source = parseSourceTarget({
          openTarget: activeRun?.openTarget ?? null,
          sessionTarget: session.target,
          sessionSwarm: session.swarm,
          swarmAliasByUrl,
        });
        const rawArgv = activeRun?.argv ?? historyRun?.argv ?? null;
        const { launchArgs, launchArgsText } =
          this.redactLaunchArgsOrNull(rawArgv);
        const sdk = session.sdkMetadata;
        const inputCid =
          activeRun?.inputCid ??
          sdk?.inputCid ??
          (session.mode === "open" ? session.bundleCid : null);
        const outputCid = target.outputCid;
        const candidateOutputCid = session.candidateOutputCid ?? null;
        const metaByCid = await this.bundleMetaResolver.resolveMany(
          [session.appCid, inputCid, outputCid, candidateOutputCid],
          signal,
        );
        const appMeta = session.appCid
          ? metaByCid.get(session.appCid)
          : undefined;
        const inputMeta = inputCid ? metaByCid.get(inputCid) : undefined;
        const outputMeta = outputCid ? metaByCid.get(outputCid) : undefined;
        const candidateMeta = candidateOutputCid
          ? metaByCid.get(candidateOutputCid)
          : undefined;
        const pendingDraft = session.pendingDraft ?? null;
        const noteCanonicalId = target.sessionId;
        const noteSnap =
          this.ports.getSessionNote?.(noteCanonicalId) ??
          EMPTY_SESSION_NOTE_SNAPSHOT;

        const response: SessionDetailResponse = {
          snapshotVersion,
          sampledAt,
          session: {
            ...session,
            // Never expose raw mcpUrl or internal transport secrets to browser/console views.
            mcpUrl: null,
            webUrl: isSafeLoopbackUrl(session.webUrl),
            controlVersion,
            isSelf,
            allowedCloseActions: allowedActions,
            appTitle: appMeta?.title ?? null,
            contentTitle: inputCid ? (inputMeta?.title ?? null) : null,
            sourceTarget: source.sourceTarget,
            sourceSwarm: source.sourceSwarm,
            sourcePath: source.sourcePath,
            launchArgs,
            launchArgsText,
            confirmedCid: session.confirmedCid ?? sdk?.confirmedCid ?? null,
            lastSavedRevision: sdk?.lastSavedRevision ?? null,
            hasPendingDraft: Boolean(pendingDraft),
            pendingDraft,
            published: session.published ?? null,
            outputPath: target.outputPath,
            targetKind: target.targetKind,
            outputGuard,
            outputTitle: outputCid ? (outputMeta?.title ?? null) : null,
            outputSchemaCid: outputCid ? (outputMeta?.schemaCid ?? null) : null,
            outputAvailable: outputCid
              ? (outputMeta?.available ?? false)
              : null,
            candidateOutputTitle: candidateOutputCid
              ? (candidateMeta?.title ?? null)
              : null,
            candidateOutputAvailable: candidateOutputCid
              ? (candidateMeta?.available ?? false)
              : null,
            note: noteSnap.note,
            noteUpdatedAt: noteSnap.noteUpdatedAt,
            noteVersion: noteSnap.noteVersion,
          },
          recentOperations: this.operations
            .list()
            .filter(
              (op) =>
                op.sessionId === target.sessionId ||
                (target.runId !== null && op.runId === target.runId),
            )
            .slice(0, 10),
        };
        return response;
      }

      if (kind === "sessionNoteHistory") {
        assertAllowedKeys(
          req,
          ["kind", "sessionId", "limit", "order", "beforeSeq", "afterSeq"],
          "sessionNoteHistory query",
        );
        if (typeof req.sessionId !== "string" || !req.sessionId.trim()) {
          throw consoleError(
            "CONSOLE_INVALID_ARGUMENT",
            'Field "sessionId" is required.',
          );
        }
        if (!this.ports.getSessionNoteHistory) {
          throw consoleError(
            "CONSOLE_UNAVAILABLE",
            "Session note history is not available on this host.",
          );
        }
        return await this.ports.getSessionNoteHistory({
          sessionId: req.sessionId.trim(),
          ...(req.limit !== undefined ? { limit: req.limit as number } : {}),
          ...(req.order !== undefined
            ? { order: req.order as SessionNoteHistoryOrder }
            : {}),
          ...(req.beforeSeq !== undefined
            ? { beforeSeq: req.beforeSeq as number }
            : {}),
          ...(req.afterSeq !== undefined
            ? { afterSeq: req.afterSeq as number }
            : {}),
        });
      }

      if (kind === "connections") {
        assertAllowedKeys(
          req,
          ["kind", "limit", "cursor"],
          "connections query",
        );
        const limit = parseLimit(req.limit, 25);
        const cursor = decodeCursor(
          req.cursor,
          "connections",
          this.ports.generation,
        );
        const offset =
          typeof cursor?.offset === "number" && cursor.offset >= 0
            ? cursor.offset
            : 0;
        const conn = await this.buildConnections(sampledMs);
        const items = conn.items.slice(offset, offset + limit);
        return {
          snapshotVersion,
          sampledAt,
          observedAt: conn.observedAt,
          items,
          nextCursor:
            offset + limit < conn.items.length
              ? encodeCursor({
                  scope: "connections",
                  generation: this.ports.generation,
                  offset: offset + limit,
                })
              : null,
        };
      }

      if (kind === "storage") {
        assertAllowedKeys(req, ["kind", "limit", "cursor"], "storage query");
        const limit = parseLimit(req.limit, 25);
        const cursor = decodeCursor(
          req.cursor,
          "storage",
          this.ports.generation,
        );
        const offset =
          typeof cursor?.offset === "number" && cursor.offset >= 0
            ? cursor.offset
            : 0;
        const raw = await this.ports.observeStorage(signal);
        const builtins = this.ports.builtinSummary();
        const mappedOwners: ConsoleStorageOwnerRow[] = raw.owners.map((row) => {
          const info = classifyOwner(row.ownerId);
          return {
            ownerId: row.ownerId,
            category: info.category,
            lifecycle: info.lifecycle,
            recursiveRoots: row.recursiveRoots,
            directRoots: row.directRoots,
            uniqueLocalBytes: row.uniqueLocalBytes,
            complete: row.complete,
            missingBlocks: row.missingBlocks,
          };
        });
        const pageOwners = mappedOwners.slice(offset, offset + limit);
        const view: ConsoleStorageView = {
          cachedBytes: raw.cachedBytes,
          pinnedBytes: raw.pinnedBytes,
          protectedBytes: raw.protectedBytes,
          reclaimableBytes: null,
          complete: raw.complete,
          incompleteReason: raw.incompleteReason,
          truncated: raw.truncated,
          overlapNote:
            "Each owner deduplicates blocks internally, while different owners may share blocks; do not sum owner bytes as total disk usage.",
          reclaimableNote:
            "Reclaimable bytes are intentionally unreported (null): cachedBytes includes pinned blocks, and GC also protects active intents and staged imports.",
          tempProtection: raw.tempProtection,
          hostBuiltin: {
            count: builtins.names.length,
            names: builtins.names,
            totalBlockBytes: builtins.totalBlockBytes,
            note: "Built-in CAR files are packaged with @ipab/cli and reported separately from local Store block inventory.",
          },
          owners: pageOwners,
          nextCursor:
            offset + limit < mappedOwners.length
              ? encodeCursor({
                  scope: "storage",
                  generation: this.ports.generation,
                  offset: offset + limit,
                })
              : null,
        };
        return {
          snapshotVersion,
          sampledAt,
          observedAt: raw.sampledAt,
          completeness: raw.complete ? "complete" : "partial",
          storage: view,
        };
      }

      if (kind === "diagnostics") {
        assertAllowedKeys(
          req,
          ["kind", "limit", "cursor"],
          "diagnostics query",
        );
        const limit = parseLimit(req.limit, 25);
        const cursorObj = decodeCursor(
          req.cursor,
          "diagnostics",
          this.ports.generation,
        );
        const diagCursor: DiagnosticCursor | null =
          cursorObj &&
          typeof cursorObj.observedAt === "string" &&
          typeof cursorObj.eventId === "string"
            ? {
                observedAt: cursorObj.observedAt,
                eventId: cursorObj.eventId,
              }
            : null;
        const page = (this.ports.queryDiagnostics ?? queryDiagnosticEvents)(
          this.ports.stateDir,
          { limit, cursor: diagCursor },
        );
        return {
          snapshotVersion,
          sampledAt,
          coverageStart: page.coverageStart,
          totalRetained: page.totalRetained,
          items: page.items,
          nextCursor: page.nextCursor
            ? encodeCursor({
                scope: "diagnostics",
                generation: this.ports.generation,
                observedAt: page.nextCursor.observedAt,
                eventId: page.nextCursor.eventId,
              })
            : null,
        };
      }

      if (kind === "log") {
        assertAllowedKeys(
          req,
          ["kind", "runId", "stream", "offsetBytes", "limitBytes"],
          "log query",
        );
        if (
          typeof req.runId !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(req.runId)
        ) {
          throw consoleError(
            "CONSOLE_INVALID_ARGUMENT",
            'Field "runId" must be a valid run identifier.',
          );
        }
        if (req.stream !== "stdout" && req.stream !== "stderr") {
          throw consoleError(
            "CONSOLE_INVALID_ARGUMENT",
            'Field "stream" must be "stdout" or "stderr".',
          );
        }
        const offsetBytes =
          req.offsetBytes === undefined
            ? 0
            : typeof req.offsetBytes === "number" &&
                Number.isSafeInteger(req.offsetBytes) &&
                req.offsetBytes >= 0
              ? req.offsetBytes
              : (() => {
                  throw consoleError(
                    "CONSOLE_INVALID_ARGUMENT",
                    'Field "offsetBytes" must be a non-negative integer.',
                  );
                })();
        const limitBytes =
          req.limitBytes === undefined
            ? LOG_PAGE_MAX_BYTES
            : typeof req.limitBytes === "number" &&
                Number.isSafeInteger(req.limitBytes) &&
                req.limitBytes >= 1 &&
                req.limitBytes <= LOG_PAGE_MAX_BYTES
              ? req.limitBytes
              : (() => {
                  throw consoleError(
                    "CONSOLE_INVALID_ARGUMENT",
                    `Field "limitBytes" must be between 1 and ${LOG_PAGE_MAX_BYTES}.`,
                  );
                })();
        const active = this.ports
          .listActiveRuns()
          .find((item) => item.id === req.runId);
        const history = active ? null : this.ports.getHistoryRun(req.runId);
        const logEnabled = active ? active.logEnabled : Boolean(history?.log);
        const page: RedactedLogPage = await (
          this.ports.readLogPage ?? readRedactedLogPage
        )(this.ports.stateDir, req.runId, req.stream, {
          logEnabled,
          offsetBytes,
          limitBytes,
          knownSecrets: this.ports.knownSecrets?.() ?? [],
        });
        return {
          snapshotVersion,
          sampledAt,
          runId: req.runId,
          stream: req.stream,
          page,
        };
      }

      // kind === "closeStatus"
      assertAllowedKeys(req, ["kind", "operationId"], "closeStatus query");
      if (typeof req.operationId !== "string" || !req.operationId.trim()) {
        throw consoleError(
          "CONSOLE_INVALID_ARGUMENT",
          'Field "operationId" is required.',
        );
      }
      const op = this.operations.get(req.operationId.trim());
      if (!op) {
        throw consoleError(
          "CONSOLE_INVALID_ARGUMENT",
          `Close operation "${req.operationId}" not found.`,
        );
      }
      return {
        snapshotVersion,
        sampledAt,
        operation: op,
      };
    });
  }

  async refresh(
    grant: ConsoleGrant | null | undefined,
    rawRequest: unknown,
    signal: AbortSignal,
  ): Promise<{
    readonly sampledAt: string;
    readonly refreshed: number;
    readonly failed: number;
    readonly connections: readonly ConsoleConnectionEntry[];
  }> {
    const caller = this.assertAuthorized(grant, "daemon.observe");
    const req =
      rawRequest === undefined || rawRequest === null
        ? {}
        : asPlainObject(rawRequest, "console refresh");
    assertAllowedKeys(req, ["targets", "identityKeys"], "console refresh");
    const isNonEmptyString = (item: unknown): item is string =>
      typeof item === "string" && item.trim().length > 0;
    const targetAliases =
      req.targets === undefined
        ? null
        : Array.isArray(req.targets) &&
            req.targets.length <= 64 &&
            req.targets.every(isNonEmptyString)
          ? new Set(req.targets.map((item) => item.trim()))
          : (() => {
              throw consoleError(
                "CONSOLE_INVALID_ARGUMENT",
                'Field "targets" must be an array of up to 64 non-empty strings.',
              );
            })();
    const targetIdentityKeys =
      req.identityKeys === undefined
        ? null
        : Array.isArray(req.identityKeys) &&
            req.identityKeys.length <= 64 &&
            req.identityKeys.every(isNonEmptyString)
          ? new Set(req.identityKeys.map((item) => item.trim()))
          : (() => {
              throw consoleError(
                "CONSOLE_INVALID_ARGUMENT",
                'Field "identityKeys" must be an array of up to 64 non-empty strings.',
              );
            })();

    return this.withConcurrencySlot(caller.runId, async () => {
      signal.throwIfAborted();
      const hubs = this.ports.listHubSwarms
        ? await this.ports.listHubSwarms()
        : await listHubSwarms(this.ports.stateDir);
      const selected = hubs.filter((entry) => {
        const entryIdentityKey = `hub:${entry.url}:${entry.owner}:${entry.swarmId ?? "pending"}`;
        if (targetIdentityKeys && targetAliases) {
          return (
            targetIdentityKeys.has(entryIdentityKey) ||
            targetAliases.has(entry.alias)
          );
        }
        if (targetIdentityKeys) {
          return targetIdentityKeys.has(entryIdentityKey);
        }
        if (targetAliases) {
          return targetAliases.has(entry.alias);
        }
        return true;
      });
      const existingHealth =
        this.ports.listHubHealth?.(this.ports.stateDir) ??
        listHubHealthObservations(this.ports.stateDir);
      const recordHealth =
        this.ports.recordHubHealth ?? recordHubHealthObservation;

      let refreshed = 0;
      let failed = 0;
      const queue = [...selected];
      const workers = Array.from(
        { length: Math.min(CONSOLE_REFRESH_CONCURRENCY, queue.length) },
        async () => {
          while (queue.length > 0) {
            signal.throwIfAborted();
            const entry = queue.shift()!;
            const key = `${entry.url}\n${entry.owner}`;
            const prev = existingHealth.get(key);
            const timeoutSignal = AbortSignal.any([
              signal,
              AbortSignal.timeout(CONSOLE_REFRESH_TIMEOUT_MS),
            ]);
            const obsTime = this.sampledIso();
            if (!this.ports.probeHub) {
              failed++;
              continue;
            }
            try {
              const verified = await this.ports.probeHub(entry, timeoutSignal);
              refreshed++;
              recordHealth(this.ports.stateDir, {
                key,
                url: entry.url,
                owner: entry.owner,
                swarmId: verified.swarmId,
                observedAt: obsTime,
                reachability: "ok",
                trust: "ok",
                read: "ok",
                // Read-only probe never proves write permissions!
                write: prev?.write ?? "unknown",
                lastSeq: verified.seq,
                lastHeadCid: verified.headCid,
                lastSuccessAt: obsTime,
                lastFailureAt: prev?.lastFailureAt ?? null,
                errorCode: null,
                errorMessage: null,
              });
            } catch (error) {
              if (signal.aborted) throw error;
              failed++;
              const code =
                error &&
                typeof error === "object" &&
                "code" in error &&
                typeof (error as { code?: unknown }).code === "string"
                  ? (error as { code: string }).code
                  : "PROBE_FAILED";
              const msg =
                error instanceof Error ? error.message : String(error);
              const isTrust =
                code === "INVALID_AUTHORITY_EPOCH" ||
                code === "UNAUTHORIZED" ||
                msg.includes("owner mismatch") ||
                msg.includes("headSignature") ||
                msg.includes("swarmId mismatch");
              const isDenied = code === "FORBIDDEN" || code === "UNAUTHORIZED";
              const isUnreachable =
                code === "HUB_UNAVAILABLE" ||
                (error instanceof DOMException &&
                  error.name === "TimeoutError");
              const next: HubHealthObservation = {
                key,
                url: entry.url,
                owner: entry.owner,
                swarmId: prev?.swarmId ?? entry.swarmId ?? null,
                observedAt: obsTime,
                reachability: isUnreachable ? "error" : "ok",
                trust: isUnreachable
                  ? "unknown"
                  : isTrust
                    ? "error"
                    : code === "FORBIDDEN"
                      ? "ok"
                      : "unknown",
                read: isUnreachable ? "unknown" : isDenied ? "denied" : "error",
                write: prev?.write ?? "unknown",
                lastSeq: prev?.lastSeq ?? entry.lastSeq ?? null,
                lastHeadCid: prev?.lastHeadCid ?? entry.lastHeadCid ?? null,
                lastSuccessAt: prev?.lastSuccessAt ?? null,
                lastFailureAt: obsTime,
                errorCode: code,
                errorMessage: msg,
              };
              recordHealth(this.ports.stateDir, next);
            }
          }
        },
      );
      await Promise.all(workers);

      const sampledMs = this.now();
      const connections = await this.buildConnections(sampledMs);
      return {
        sampledAt: new Date(sampledMs).toISOString(),
        refreshed,
        failed,
        connections: connections.items,
      };
    });
  }

  private resolveControlTarget(targetId: string): ResolvedControlTarget | null {
    const directSession =
      this.ports.getSession(targetId) ??
      this.ports.listSessions().find((s) => s.runId === targetId) ??
      null;
    if (directSession) {
      const activeRun = directSession.runId
        ? (this.ports
            .listActiveRuns()
            .find((run) => run.id === directSession.runId) ?? null)
        : null;
      const historyRun = directSession.runId
        ? this.ports.getHistoryRun(directSession.runId)
        : null;
      const outputCid =
        directSession.outputCid ?? historyRun?.outputCid ?? null;
      const outputPath = historyRun?.outputPath ?? null;
      const retentionState = historyRun
        ? historyRun.retention.state
        : activeRun
          ? activeRun.retainEnabled
            ? "active-execution"
            : "none"
          : null;
      return {
        targetKind: "session",
        sessionId: directSession.sessionId,
        runId: directSession.runId,
        session: directSession,
        activeRun,
        historyRun,
        outputCid,
        outputPath,
        retentionState,
      };
    }

    const historyRun = this.ports.getHistoryRun(targetId);
    if (!historyRun) return null;
    const mappedStatus: SessionReadOnlySnapshot["status"] =
      historyRun.status === "succeeded"
        ? "finished"
        : historyRun.status === "cancelled"
          ? "interrupted"
          : "crashed";
    const syntheticSession: SessionReadOnlySnapshot = {
      sessionId: historyRun.id,
      mode: historyRun.origin,
      origin: "daemon",
      status: mappedStatus,
      target: null,
      swarm: null,
      confirmedCid: historyRun.outputCid,
      pendingDraft: null,
      targetBaseCid: null,
      bundleCid: null,
      appCid: historyRun.appCid,
      runId: historyRun.id,
      readOnly: historyRun.origin === "exec",
      webUrl: null,
      mcpUrl: null,
      viewUri: null,
      pid: null,
      revision: null,
      checkpointsCount: 0,
      checkpoints: [],
      attachedViewports: [],
      dirty: false,
      openedAt: historyRun.startedAt,
      updatedAt: historyRun.endedAt,
      endedAt: historyRun.endedAt,
      saved: historyRun.status === "succeeded" && Boolean(historyRun.outputCid),
      outputCid: historyRun.outputCid,
      error: historyRun.error?.message ?? null,
      metadataSource: "none",
      sdkMetadata: null,
      candidateOutputCid: null,
      processAlive: false,
      embeddedViewportCount: 0,
      ephemeralOwnerSessionId: null,
    };
    return {
      targetKind: "history",
      sessionId: historyRun.id,
      runId: historyRun.id,
      session: syntheticSession,
      activeRun: null,
      historyRun,
      outputCid: historyRun.outputCid ?? null,
      outputPath: historyRun.outputPath ?? null,
      retentionState: historyRun.retention.state,
    };
  }

  private isSelfTarget(
    target: ResolvedControlTarget,
    callerRunId: string,
  ): boolean {
    if (target.runId === callerRunId || target.sessionId === callerRunId) {
      return true;
    }
    const selfSessionId =
      this.ports.listSessions().find((s) => s.runId === callerRunId)
        ?.sessionId ?? null;
    return selfSessionId !== null && target.sessionId === selfSessionId;
  }

  private isTerminalDeadTarget(target: ResolvedControlTarget): boolean {
    const { status, processAlive, pid } = target.session;
    if (status === "finished") {
      return processAlive !== true;
    }
    if (status === "crashed" || status === "interrupted") {
      return (
        target.targetKind === "history" ||
        (pid !== null && processAlive === false)
      );
    }
    return false;
  }

  private async readLocalOutputActualCid(
    outputPath: string | null,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!outputPath || !this.ports.inspectLocalOutputPath) return null;
    let normalizedPath: string;
    try {
      normalizedPath = normalizeSwarmFsPath(outputPath, {
        allowRoot: false,
        allowTrailingSlash: false,
      }).path;
    } catch {
      return null;
    }
    try {
      const inspected = await this.ports.inspectLocalOutputPath(
        normalizedPath,
        signal,
      );
      return inspected.exists && inspected.cid
        ? normalizeCidV1(inspected.cid)
        : null;
    } catch {
      return null;
    }
  }

  private toControlVersionInput(
    target: ResolvedControlTarget,
    localOutputActualCid: string | null,
  ): ControlVersionInput {
    const { session } = target;
    if (target.targetKind === "history") {
      return {
        targetKind: "history",
        sessionId: target.sessionId,
        runId: target.runId,
        origin: session.origin,
        status: session.status,
        pid: null,
        processAlive: false,
        outputCid: target.outputCid,
        outputPath: target.outputPath,
        localOutputActualCid,
        retentionState: target.retentionState,
      };
    }
    return {
      targetKind: "session",
      sessionId: session.sessionId,
      runId: session.runId,
      origin: session.origin,
      status: session.status,
      pid: session.pid,
      processAlive: session.processAlive,
      outputCid: target.outputCid,
      outputPath: target.outputPath,
      localOutputActualCid,
      retentionState: target.retentionState,
    };
  }

  private allowedCloseActions(
    target: ResolvedControlTarget,
    isSelf: boolean,
  ): readonly CloseActionOption[] {
    if (isSelf) return [];
    const { session } = target;
    const status = session.status;
    const knownPid = session.pid !== null;
    const processAlive = knownPid && session.processAlive === true;
    const knownDead = knownPid && session.processAlive === false;
    const isRunning =
      status === "starting" || status === "active" || status === "detached";
    const isClosing = status === "closing";
    const isAbnormal =
      status === "crashed" ||
      status === "interrupted" ||
      status === "disconnected";

    const actions: CloseActionOption[] = [];

    if (isRunning) {
      actions.push({
        action: "close",
        label: "Close session",
        consequence:
          "Sends an OS-style graceful shutdown request to the application so it can safely finalize (e.g. suspend a local recovery draft or reject closing). Never publishes automatically or silently escalates to Force Kill.",
      });
      actions.push({
        action: "kill",
        label: "Force Kill",
        consequence:
          "Forcefully terminates the process tree without saving unsaved drafts or producing a normal confirmed output; status becomes interrupted while previously saved Swarm Target content remains intact.",
      });
      return actions;
    }

    if (isClosing) {
      if (processAlive) {
        actions.push({
          action: "kill",
          label: "Force Kill",
          consequence:
            "Forcefully terminates the stuck closing process tree without saving unsaved drafts; status becomes interrupted while previously saved Swarm Target content remains intact.",
        });
      } else if (target.targetKind === "session" && knownDead) {
        actions.push({
          action: "cleanup",
          label: "Archive inactive record",
          consequence:
            "Archives the record only after its known PID is confirmed no longer alive, without deleting checkpoints, killing processes or publishing outputs.",
        });
      }
      return actions;
    }

    if (isAbnormal) {
      if (processAlive) {
        actions.push({
          action: "kill",
          label: "Force Kill",
          consequence:
            "Forcefully terminates the remaining live process tree without saving unsaved drafts; status becomes interrupted while previously saved Swarm Target content remains intact.",
        });
        return actions;
      }
      // Strict unknown-PID guard: only allow cleanup when PID is known and confirmed dead.
      if (target.targetKind === "session" && knownDead) {
        actions.push({
          action: "cleanup",
          label: "Archive inactive record",
          consequence:
            "Archives the record only after its known PID is confirmed no longer alive, without deleting checkpoints, killing processes or publishing outputs.",
        });
      }
    }

    if (this.isTerminalDeadTarget(target)) {
      const hasActiveHold = target.runId
        ? (this.ports.hasActiveRetentionHold?.(target.runId) ?? false)
        : false;
      if (!hasActiveHold) {
        actions.push({
          action: "remove",
          label: "Remove record",
          consequence:
            "Removes the local session/history record, internal retention hold, and logs while preserving the local Swarm output path.",
        });
        if (target.outputPath && target.outputCid) {
          actions.push({
            action: "remove-with-output",
            label: "Remove record & delete output",
            consequence:
              "Verifies path/CID consistency and cross-session references, unmounts the local Swarm output path, and removes the local record.",
          });
        }
      }
    }

    return actions;
  }

  private async assessOutputGuard(
    target: ResolvedControlTarget,
    signal?: AbortSignal,
  ): Promise<OutputGuardAssessment> {
    const rawPath = target.outputPath;
    const rawExpectedCid = target.outputCid;
    if (!rawPath || !rawExpectedCid) {
      return {
        eligible: false,
        status: "missing",
        path: rawPath,
        expectedCid: rawExpectedCid,
        actualCid: null,
        reason: "local Swarm 中未找到对应输出路径（可能已被移动或删除）。",
        blockingRefs: [],
      };
    }

    let normalizedPath: string;
    try {
      normalizedPath = normalizeSwarmFsPath(rawPath, {
        allowRoot: false,
        allowTrailingSlash: false,
      }).path;
    } catch {
      return {
        eligible: false,
        status: "missing",
        path: rawPath,
        expectedCid: rawExpectedCid,
        actualCid: null,
        reason: "输出路径格式无效，无法在 local Swarm 中定位。",
        blockingRefs: [],
      };
    }

    const normalizedExpected = normalizeCidV1(rawExpectedCid);

    // Guard 1: path existence & CID consistency
    const inspected = this.ports.inspectLocalOutputPath
      ? await this.ports.inspectLocalOutputPath(normalizedPath, signal)
      : { exists: false, cid: null };

    if (!inspected.exists || !inspected.cid) {
      return {
        eligible: false,
        status: "missing",
        path: rawPath,
        expectedCid: rawExpectedCid,
        actualCid: null,
        reason: "local Swarm 中未找到对应输出路径（可能已被移动或删除）。",
        blockingRefs: [],
      };
    }

    const normalizedActual = normalizeCidV1(inspected.cid);
    if (normalizedActual !== normalizedExpected) {
      return {
        eligible: false,
        status: "modified",
        path: rawPath,
        expectedCid: rawExpectedCid,
        actualCid: inspected.cid,
        reason:
          "该输出路径当前内容 CID 与历史记录不一致，可能已被后续编辑或覆盖。",
        blockingRefs: [],
      };
    }

    // Guard 2: cross-session & undeleted history reference check
    const refs = new Set<string>();
    const activeRuns = this.ports.listActiveRuns();
    const activeRunById = new Map(activeRuns.map((r) => [r.id, r]));
    const seenActiveRunIds = new Set<string>();

    const normalizeOptionalPath = (
      p: string | null | undefined,
    ): string | null => {
      if (!p) return null;
      try {
        return normalizeSwarmFsPath(p, {
          allowRoot: false,
          allowTrailingSlash: false,
        }).path;
      } catch {
        return null;
      }
    };

    for (const s of this.ports.listSessions()) {
      if (
        s.sessionId === target.sessionId ||
        (target.runId !== null && s.runId === target.runId)
      ) {
        if (s.runId) seenActiveRunIds.add(s.runId);
        continue;
      }
      if (isSessionTerminal(s.status) && s.processAlive !== true) {
        continue;
      }
      const activeRun = s.runId ? activeRunById.get(s.runId) : undefined;
      if (s.runId) seenActiveRunIds.add(s.runId);
      const inputCid =
        activeRun?.inputCid ?? s.sdkMetadata?.inputCid ?? s.bundleCid;
      if (inputCid && normalizeCidV1(inputCid) === normalizedExpected) {
        refs.add(`active-session:${s.sessionId} (inputCid)`);
      }
      if (s.outputCid && normalizeCidV1(s.outputCid) === normalizedExpected) {
        refs.add(`active-session:${s.sessionId} (outputCid)`);
      }
      const confirmedCid =
        s.confirmedCid ?? s.sdkMetadata?.confirmedCid ?? null;
      if (confirmedCid && normalizeCidV1(confirmedCid) === normalizedExpected) {
        refs.add(`active-session:${s.sessionId} (confirmedCid)`);
      }
      if (
        s.candidateOutputCid &&
        normalizeCidV1(s.candidateOutputCid) === normalizedExpected
      ) {
        refs.add(`active-session:${s.sessionId} (candidateOutputCid)`);
      }
      const openTarget = activeRun?.openTarget ?? null;
      if (openTarget && openTarget.swarmUrl === LOCAL_SWARM_URL) {
        if (normalizeOptionalPath(openTarget.path) === normalizedPath) {
          refs.add(`active-session:${s.sessionId} (openTarget.path)`);
        }
        if (
          openTarget.initialCid &&
          normalizeCidV1(openTarget.initialCid) === normalizedExpected
        ) {
          refs.add(`active-session:${s.sessionId} (openTarget.initialCid)`);
        }
      }
    }

    for (const run of activeRuns) {
      if (run.id === target.runId || seenActiveRunIds.has(run.id)) continue;
      if (run.inputCid && normalizeCidV1(run.inputCid) === normalizedExpected) {
        refs.add(`active-run:${run.id} (inputCid)`);
      }
      const openTarget = run.openTarget ?? null;
      if (openTarget && openTarget.swarmUrl === LOCAL_SWARM_URL) {
        if (normalizeOptionalPath(openTarget.path) === normalizedPath) {
          refs.add(`active-run:${run.id} (openTarget.path)`);
        }
        if (
          openTarget.initialCid &&
          normalizeCidV1(openTarget.initialCid) === normalizedExpected
        ) {
          refs.add(`active-run:${run.id} (openTarget.initialCid)`);
        }
      }
    }

    // Scan undeleted history runs across pages
    let beforeId: string | undefined;
    for (let page = 0; page < 20; page++) {
      const historyPage = this.ports.listHistoryRuns(200, beforeId);
      for (const rec of historyPage.items) {
        if (rec.id === target.runId) continue;
        if (normalizeOptionalPath(rec.outputPath) === normalizedPath) {
          refs.add(`history-run:${rec.id} (outputPath)`);
        }
        if (
          rec.outputCid &&
          normalizeCidV1(rec.outputCid) === normalizedExpected
        ) {
          refs.add(`history-run:${rec.id} (outputCid)`);
        }
      }
      if (!historyPage.nextBefore || historyPage.items.length === 0) break;
      beforeId = historyPage.nextBefore;
    }

    const allRefs = [...refs];
    if (allRefs.length > 0) {
      const cappedRefs = allRefs.slice(0, 10);
      return {
        eligible: false,
        status: "protected",
        path: rawPath,
        expectedCid: rawExpectedCid,
        actualCid: inspected.cid,
        reason:
          allRefs.length > 10
            ? `该输出路径或内容仍被其他活跃会话或未删除历史记录引用（共 ${allRefs.length} 处，已展示前 10 处），已拒绝静默删除。建议改用「仅移除记录」。`
            : "该输出路径或内容仍被其他活跃会话或未删除历史记录引用，已拒绝静默删除。建议改用「仅移除记录」。",
        blockingRefs: cappedRefs,
      };
    }

    return {
      eligible: true,
      status: "safe",
      path: rawPath,
      expectedCid: rawExpectedCid,
      actualCid: inspected.cid,
      reason: null,
      blockingRefs: [],
    };
  }

  async setSessionNote(
    grant: ConsoleGrant | null | undefined,
    rawRequest: unknown,
    signal: AbortSignal,
  ): Promise<SetSessionNoteResult> {
    this.assertAuthorized(grant, "session.note.edit");
    signal.throwIfAborted();
    const req = asPlainObject(rawRequest, "set session note");
    assertAllowedKeys(
      req,
      ["sessionId", "note", "expectedNoteVersion"],
      "set session note",
    );
    if (typeof req.sessionId !== "string" || !req.sessionId.trim()) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        'Field "sessionId" is required.',
      );
    }
    if (!Object.hasOwn(req, "note")) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        'Field "note" is required (string or null).',
      );
    }
    if (!Object.hasOwn(req, "expectedNoteVersion")) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        'Field "expectedNoteVersion" is required.',
      );
    }
    if (!this.ports.setSessionNote) {
      throw consoleError(
        "CONSOLE_UNAVAILABLE",
        "Session note editing is not available on this host.",
      );
    }
    return await this.ports.setSessionNote({
      sessionId: req.sessionId.trim(),
      note: req.note as string | null,
      expectedNoteVersion: req.expectedNoteVersion as number,
    });
  }

  async closePreview(
    grant: ConsoleGrant | null | undefined,
    rawRequest: unknown,
    signal: AbortSignal,
  ): Promise<ConsoleClosePreviewResult> {
    const caller = this.assertAuthorized(grant, "session.close");
    signal.throwIfAborted();
    const req = asPlainObject(rawRequest, "close preview");
    assertAllowedKeys(req, ["sessionId", "action"], "close preview");
    if (typeof req.sessionId !== "string" || !req.sessionId.trim()) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        'Field "sessionId" is required.',
      );
    }
    if (
      req.action !== "close" &&
      req.action !== "cleanup" &&
      req.action !== "kill" &&
      req.action !== "remove" &&
      req.action !== "remove-with-output"
    ) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        'Field "action" must be "close", "cleanup", "kill", "remove", or "remove-with-output".',
      );
    }
    const target = this.resolveControlTarget(req.sessionId.trim());
    if (!target) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        `Session "${req.sessionId}" not found.`,
      );
    }
    const isSelf = this.isSelfTarget(target, caller.runId);
    if (isSelf) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "System Console cannot close, kill, or remove its own session.",
      );
    }
    const allowed = this.allowedCloseActions(target, false);
    if (!allowed.some((option) => option.action === req.action)) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        `Action "${req.action}" is not allowed for session "${target.sessionId}" in status "${target.session.status}".`,
      );
    }

    this.pruneExpiredTickets();
    let callerTicketCount = 0;
    for (const existing of this.tickets.values()) {
      if (existing.callerRunId === caller.runId) callerTicketCount++;
    }
    if (callerTicketCount >= CONSOLE_MAX_TICKETS_PER_CALLER) {
      throw consoleError(
        "CONSOLE_LIMIT_EXCEEDED",
        `Maximum pending close confirmation tickets (${CONSOLE_MAX_TICKETS_PER_CALLER}) exceeded.`,
      );
    }

    const localOutputActualCid = await this.readLocalOutputActualCid(
      target.outputPath,
      signal,
    );
    const controlVersion = computeControlVersion(
      this.toControlVersionInput(target, localOutputActualCid),
    );
    const outputGuard =
      req.action === "remove-with-output"
        ? await this.assessOutputGuard(target, signal)
        : null;

    const ticketId = randomBytes(18).toString("base64url");
    const expiresAtMs = this.now() + CONSOLE_TICKET_TTL_MS;
    this.tickets.set(ticketId, {
      ticket: ticketId,
      callerRunId: caller.runId,
      callerAppCid: caller.appCid,
      generation: this.ports.generation,
      targetId: target.sessionId,
      targetKind: target.targetKind,
      action: req.action,
      controlVersion,
      expiresAtMs,
    });

    const { session } = target;
    const warnings: string[] = [];
    if (target.targetKind === "session" && session.revision === null) {
      warnings.push(
        "Session revision is unknown; cross-operation edits cannot be atomically guaranteed.",
      );
    }
    if (session.sdkMetadata?.dirty || session.dirty || session.pendingDraft) {
      warnings.push(
        "Session currently reports unsaved edits or a pending draft.",
      );
    }
    if (req.action === "kill") {
      warnings.push(
        "强制终止将直接结束底层进程树、未保存改动可能丢失、不产出本次正常确认输出，会话状态将变为 interrupted；此前已成功保存的内容不受影响。",
      );
    } else if (req.action === "close") {
      warnings.push(
        "将向应用发送预先退出通知，由应用自行决定如何安全收尾（例如暂存本机草稿或拒绝关闭）；绝不自动发布，也不会在失败或超时时自动强杀。",
      );
    } else if (req.action === "remove") {
      warnings.push(
        "仅移除本机记录、内部 retention 与日志，local Swarm 中的输出内容将被完整保留。",
      );
    } else if (req.action === "remove-with-output") {
      if (outputGuard && !outputGuard.eligible && outputGuard.reason) {
        warnings.push(outputGuard.reason);
      } else {
        warnings.push(
          "将先在 local Swarm 中卸载对应输出路径，再移除本机历史记录与日志。",
        );
      }
    }
    warnings.push(
      "Closing never publishes to a Swarm or modifies independent pins.",
    );

    return {
      ticket: ticketId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      controlVersion,
      target: {
        sessionId: target.sessionId,
        runId: target.runId,
        appCid: session.appCid,
        origin: session.origin,
        mode: session.mode,
        status: session.status,
        readOnly: session.readOnly,
        pid: session.pid,
        processAlive: session.processAlive,
        revision: session.revision,
        dirty: session.sdkMetadata?.dirty ?? session.dirty ?? null,
        submitted: session.sdkMetadata
          ? session.sdkMetadata.outcomeStatus === "finished"
          : null,
        isSelf: false,
      },
      allowedActions: allowed,
      warnings,
      ...(outputGuard !== null ? { outputGuard } : {}),
    };
  }

  async closeCommit(
    grant: ConsoleGrant | null | undefined,
    rawRequest: unknown,
    signal: AbortSignal,
  ): Promise<CloseOperationRecord> {
    const caller = this.assertAuthorized(grant, "session.close");
    signal.throwIfAborted();
    const req = asPlainObject(rawRequest, "close commit");
    assertAllowedKeys(
      req,
      ["ticket", "expectedControlVersion", "confirmed"],
      "close commit",
    );
    if (req.confirmed !== true) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        'Explicit confirmation "confirmed: true" is required.',
      );
    }
    if (typeof req.ticket !== "string" || !req.ticket) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        'Field "ticket" is required.',
      );
    }
    if (
      typeof req.expectedControlVersion !== "string" ||
      !req.expectedControlVersion
    ) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        'Field "expectedControlVersion" is required.',
      );
    }

    const ticket = this.tickets.get(req.ticket);
    if (!ticket) {
      throw consoleError(
        "CONSOLE_CONFIRMATION_EXPIRED",
        "Close confirmation ticket is unknown, expired, or already consumed.",
      );
    }
    const currentMs = this.now();
    // Strict boundary: valid only while now < expiresAtMs.
    if (currentMs >= ticket.expiresAtMs) {
      this.tickets.delete(req.ticket);
      throw consoleError(
        "CONSOLE_CONFIRMATION_EXPIRED",
        "Close confirmation ticket has expired; request a fresh preview.",
      );
    }
    if (
      ticket.callerRunId !== caller.runId ||
      ticket.callerAppCid !== caller.appCid ||
      ticket.generation !== this.ports.generation
    ) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "Close confirmation ticket does not belong to this caller or Daemon generation.",
      );
    }

    // Consume ticket atomically before executing any close side effect.
    this.tickets.delete(req.ticket);

    const target = this.resolveControlTarget(ticket.targetId);
    if (!target) {
      throw consoleError(
        "CONSOLE_STALE_TARGET",
        `Target session "${ticket.targetId}" no longer exists.`,
      );
    }
    if (this.isSelfTarget(target, caller.runId)) {
      throw consoleError(
        "CONSOLE_FORBIDDEN",
        "System Console cannot close, kill, or remove its own session.",
      );
    }
    const localOutputActualCid = await this.readLocalOutputActualCid(
      target.outputPath,
      signal,
    );
    const latestControlVersion = computeControlVersion(
      this.toControlVersionInput(target, localOutputActualCid),
    );
    if (
      req.expectedControlVersion !== ticket.controlVersion ||
      latestControlVersion !== ticket.controlVersion
    ) {
      throw consoleError(
        "CONSOLE_STALE_TARGET",
        "Target session state or revision changed after preview; request a fresh close preview.",
      );
    }

    const { session } = target;
    const operationId = randomUUID();
    const requestedAt = this.sampledIso();
    const initialOp: CloseOperationRecord = {
      operationId,
      sessionId: target.sessionId,
      runId: target.runId,
      action: ticket.action,
      status: "closing",
      negotiation: null,
      outputCid: null,
      candidateOutputCid: session.candidateOutputCid,
      processExited: false,
      historyState: "pending",
      requestedAt,
      updatedAt: requestedAt,
      generation: this.ports.generation,
      error: null,
    };
    this.operations.save(initialOp);

    if (ticket.action === "kill") {
      if (!this.ports.killSession) {
        const failedOp: CloseOperationRecord = {
          ...initialOp,
          status: "failed",
          updatedAt: this.sampledIso(),
          error: "Kill session port is not available on this host.",
        };
        this.operations.save(failedOp);
        return failedOp;
      }
      try {
        const killRes = await this.ports.killSession(target.sessionId);
        const latest = this.ports.getSession(target.sessionId);
        const stillAlive =
          killRes.status === "uncertain" ||
          killRes.processExited === false ||
          (latest !== null && latest.processAlive === true);
        const historyRec = target.runId
          ? this.ports.getHistoryRun(target.runId)
          : null;
        const finalOp: CloseOperationRecord = {
          ...initialOp,
          status: stillAlive ? "uncertain" : "completed",
          negotiation: null,
          outputCid: null,
          processExited: !stillAlive,
          historyState: historyRec
            ? "committed"
            : stillAlive
              ? "pending"
              : "unknown",
          updatedAt: this.sampledIso(),
          error: stillAlive
            ? "已发送强制终止信号，但底层进程仍显示存活，请刷新状态核验。"
            : null,
        };
        this.operations.save(finalOp);
        return finalOp;
      } catch (error) {
        const failedOp: CloseOperationRecord = {
          ...initialOp,
          status: "failed",
          negotiation: null,
          outputCid: null,
          processExited: false,
          historyState: "unknown",
          updatedAt: this.sampledIso(),
          error: error instanceof Error ? error.message : String(error),
        };
        this.operations.save(failedOp);
        return failedOp;
      }
    }

    if (ticket.action === "remove" || ticket.action === "remove-with-output") {
      const deleteOutput = ticket.action === "remove-with-output";
      if (!this.ports.removeSessionAndHistory) {
        const failedOp: CloseOperationRecord = {
          ...initialOp,
          status: "failed",
          negotiation: null,
          processExited: true,
          recordRemoved: false,
          outputCleanup: {
            requested: deleteOutput,
            status: deleteOutput ? "failed" : "not-requested",
            path: target.outputPath,
            reason: deleteOutput
              ? "Remove port is not available on this host."
              : null,
          },
          historyState: "unknown",
          updatedAt: this.sampledIso(),
          error: "Remove port is not available on this host.",
        };
        this.operations.save(failedOp);
        return failedOp;
      }
      try {
        const res = await this.ports.removeSessionAndHistory({
          sessionId: target.targetKind === "session" ? target.sessionId : null,
          runId: target.runId,
          deleteOutput,
          expectedOutputPath: target.outputPath,
          expectedOutputCid: target.outputCid,
          assertGuards: () => this.assessOutputGuard(target, signal),
        });
        const succeeded = deleteOutput
          ? res.recordRemoved &&
            res.outputCleanup.status === "deleted" &&
            !res.error
          : res.recordRemoved && !res.error;
        const finalOp: CloseOperationRecord = {
          ...initialOp,
          status: succeeded ? "completed" : "failed",
          negotiation: null,
          outputCid: null,
          processExited: true,
          recordRemoved: res.recordRemoved,
          outputCleanup: res.outputCleanup,
          historyState: res.recordRemoved ? "committed" : "failed",
          updatedAt: this.sampledIso(),
          error:
            res.error ??
            (deleteOutput && res.outputCleanup.status !== "deleted"
              ? res.outputCleanup.reason
              : null),
        };
        this.operations.save(finalOp);
        return finalOp;
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        const failedOp: CloseOperationRecord = {
          ...initialOp,
          status: "failed",
          negotiation: null,
          outputCid: null,
          processExited: true,
          recordRemoved: false,
          outputCleanup: {
            requested: deleteOutput,
            status: deleteOutput ? "failed" : "not-requested",
            path: target.outputPath,
            reason: deleteOutput ? errMsg : null,
          },
          historyState: "failed",
          updatedAt: this.sampledIso(),
          error: errMsg,
        };
        this.operations.save(failedOp);
        return failedOp;
      }
    }

    const outcome = await this.ports.closeSessionVerified({
      sessionId: target.sessionId,
      action: ticket.action,
    });
    const historyRec = target.runId
      ? this.ports.getHistoryRun(target.runId)
      : null;
    const historyState: CloseOperationRecord["historyState"] = historyRec
      ? "committed"
      : outcome.processExited
        ? "unknown"
        : "pending";
    const finalOp: CloseOperationRecord = {
      ...initialOp,
      status: outcome.status,
      negotiation: outcome.negotiation ?? null,
      outputCid: outcome.outputCid ?? historyRec?.outputCid ?? null,
      candidateOutputCid: outcome.candidateOutputCid,
      processExited: outcome.processExited,
      historyState,
      updatedAt: this.sampledIso(),
      error: outcome.error,
    };
    this.operations.save(finalOp);
    return finalOp;
  }
}
