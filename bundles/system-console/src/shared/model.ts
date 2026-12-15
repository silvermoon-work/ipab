import type {
  BundleCardLayout,
  BundleType,
  CardPreviewDegradedReason,
  SafeSnapshotMimeType,
  SafeThumbnailMimeType,
} from "@ipab/bundle/data";
import type {
  EmbedDetachRequest,
  EmbedDetachResult,
  EmbedEventsRequest,
  EmbedEventsResponse,
  EmbedRpcRequest,
  EmbedRpcResponse,
  EmbedSessionHandle,
  EmbedSessionOpenRequest,
} from "@ipab/mcp-apps-sdk/view";

export const CONSOLE_VIEW_URI = "ui://ipab/system-console";

export type PrimaryWorkspace = "files" | "runs";

export type SystemSettingsSection =
  "connections" | "storage" | "diagnostics" | "profile";

export type ConsoleTab =
  | "files"
  | "overview"
  | "runs"
  | "connections"
  | "storage"
  | "diagnostics"
  | "profile";

export type NormalizedConsoleTab = Exclude<ConsoleTab, "overview">;

export type GlobalConsoleTab = SystemSettingsSection;

export function normalizeConsoleTab(tab: ConsoleTab): NormalizedConsoleTab {
  return tab === "overview" ? "connections" : tab;
}

export function isSystemSettingsSection(
  tab: NormalizedConsoleTab,
): tab is SystemSettingsSection {
  return (
    tab === "connections" ||
    tab === "storage" ||
    tab === "diagnostics" ||
    tab === "profile"
  );
}

export interface ConsoleConfig {
  readonly schemaVersion: 1;
  readonly title: string;
  readonly defaultTab: ConsoleTab;
}

export const consoleConfigType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "title", "defaultTab"],
    properties: {
      schemaVersion: { const: 1 },
      title: { type: "string", minLength: 1, maxLength: 120 },
      defaultTab: {
        type: "string",
        enum: [
          "files",
          "overview",
          "runs",
          "connections",
          "storage",
          "diagnostics",
          "profile",
        ],
      },
    },
  },
};

export interface ObservationEnvelope<T> {
  readonly value: T | null;
  readonly source: string;
  readonly observedAt: string | null;
  readonly sampledAt: string;
  readonly completeness: "complete" | "partial" | "unknown";
  readonly stale: boolean;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface OverviewResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly generation: string;
  readonly callerRunId: string;
  readonly coverage: {
    readonly activeRuns: string;
    readonly sessions: string;
    readonly history: string;
    readonly externalProcesses: string;
  };
  readonly runs: ObservationEnvelope<{
    readonly activeCount: number;
    readonly attentionCount?: number;
    readonly historySampleCount: number;
    readonly sessionsCount: number;
    readonly closeOperationsCount: number;
  }>;
  readonly connections: ObservationEnvelope<{
    readonly total: number;
    readonly stale: number;
    readonly unhealthy: number;
  }>;
  readonly storage: ObservationEnvelope<{
    readonly cachedBytes: number;
    readonly pinnedBytes: number;
    readonly protectedBytes: number;
    readonly reclaimableBytes: null;
    readonly ownersCount: number;
    readonly complete: boolean;
  }>;
  readonly diagnostics: ObservationEnvelope<{
    readonly totalRetained: number;
    readonly recentConflicts: number;
    readonly coverageStart: string | null;
  }>;
}

export type RunScope = "all" | "active" | "attention" | "history";

export interface RunsSampleCounts {
  readonly all: number;
  readonly active: number;
  readonly attention: number;
  readonly history: number;
  readonly scope: "loaded-sample";
}

export interface RunPendingDraft {
  readonly baseCid: string;
  readonly draftCid: string;
  readonly updatedAt: string;
}

export interface RunPublishedInfo {
  readonly target: string;
  readonly cid: string;
}

export interface SessionNoteSnapshot {
  readonly note: string | null;
  readonly noteUpdatedAt: string | null;
  readonly noteVersion: number;
}

export interface SessionNoteEvent {
  readonly seq: number;
  readonly createdAt: string;
  readonly previousNote: string | null;
  readonly nextNote: string | null;
}

export interface SetSessionNoteInput {
  readonly sessionId: string;
  readonly note: string | null;
  readonly expectedNoteVersion: number;
}

export interface SetSessionNoteResult extends SessionNoteSnapshot {
  readonly sessionId: string;
  readonly changed: boolean;
  readonly event: SessionNoteEvent | null;
}

export type SessionNoteHistoryOrder = "desc" | "asc";

export interface SessionNoteHistoryInput {
  readonly sessionId: string;
  readonly limit?: number;
  readonly order?: SessionNoteHistoryOrder;
  readonly beforeSeq?: number;
  readonly afterSeq?: number;
}

export interface SessionNoteHistoryResponse extends SessionNoteSnapshot {
  readonly sessionId: string;
  readonly totalEvents: number;
  readonly order: SessionNoteHistoryOrder;
  readonly events: readonly SessionNoteEvent[];
  readonly nextCursorSeq: number | null;
}

export interface RunEntry {
  readonly key: string;
  readonly runId: string | null;
  readonly sessionId: string | null;
  readonly legacySessionId?: string | null;
  readonly origin: string;
  readonly appCid: string | null;
  readonly appTitle?: string | null;
  readonly contentTitle?: string | null;
  readonly sourceTarget?: string | null;
  readonly sourceSwarm?: string | null;
  readonly sourcePath?: string | null;
  readonly launchArgs?: readonly string[] | null;
  readonly launchArgsText?: string | null;
  readonly inputCid: string | null;
  readonly outputCid: string | null;
  readonly outputPath?: string | null;
  readonly outputTitle?: string | null;
  readonly outputSchemaCid?: string | null;
  readonly outputAvailable?: boolean | null;
  readonly candidateOutputCid: string | null;
  readonly candidateOutputTitle?: string | null;
  readonly candidateOutputAvailable?: boolean | null;
  readonly confirmedCid?: string | null;
  readonly lastSavedRevision?: number | null;
  readonly hasPendingDraft?: boolean;
  readonly pendingDraft?: RunPendingDraft | null;
  readonly published?: RunPublishedInfo | null;
  readonly phase: string;
  readonly sessionStatus: string | null;
  readonly sessionReason?: {
    readonly code: string;
    readonly source: string;
    readonly observedAt: string;
    readonly exitCode?: number | null;
    readonly signal?: string | null;
  };
  readonly readOnly: boolean | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly revision: number | null;
  readonly dirty: boolean | null;
  readonly submitted: boolean | null;
  readonly changedFromInput: boolean | null;
  readonly checkpointsCount: number;
  readonly metadataSource: string;
  readonly metadataObservedAt: string | null;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly pid: number | null;
  readonly processAlive: boolean | null;
  readonly historyEnabled: boolean | null;
  readonly logState: string;
  readonly retentionState: string;
  readonly error: string | null;
  readonly note: string | null;
  readonly noteUpdatedAt: string | null;
  readonly noteVersion: number;
}

export interface RunsResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly scope: RunScope;
  readonly items: readonly RunEntry[];
  readonly nextCursor: string | null;
  readonly counts?: RunsSampleCounts;
  readonly historyLimited?: boolean;
  readonly coverage?: {
    readonly daemonManaged: boolean;
    readonly cliRegistered: boolean;
    readonly unregisteredOsProcesses: boolean;
  };
}

export type ConsoleCloseAction =
  "close" | "cleanup" | "kill" | "remove" | "remove-with-output";

export type ShutdownNegotiationOutcome =
  "exited_gracefully" | "rejected" | "timed_out" | "exited_abnormally";

export interface ShutdownNegotiationDetail {
  readonly outcome: ShutdownNegotiationOutcome;
  readonly decision: "accepted" | "rejected" | "unhandled" | "no_response";
  readonly appReason: string | null;
  readonly appCode: string | null;
  readonly timeoutPhase: "negotiation_response" | "process_exit" | null;
  readonly usedLegacyFallback: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
}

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

export interface CloseActionOption {
  readonly action: ConsoleCloseAction;
  readonly label: string;
  readonly consequence: string;
}

export interface SessionDetailResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly session: {
    readonly sessionId: string;
    readonly legacySessionId?: string | null;
    readonly targetKind?: "session" | "history";
    readonly mode: string;
    readonly origin: string;
    readonly status: string;
    readonly reason?: RunEntry["sessionReason"];
    readonly endedAt?: string | null;
    readonly runId: string | null;
    readonly appCid: string | null;
    readonly bundleCid: string | null;
    readonly readOnly: boolean;
    readonly webUrl: string | null;
    readonly viewUri: string | null;
    readonly pid: number | null;
    readonly processAlive: boolean | null;
    readonly revision: number | null;
    readonly checkpoints: readonly {
      readonly bundleCid: string;
      readonly revision: number;
      readonly createdAt: string;
    }[];
    readonly attachedViewports: readonly string[];
    readonly metadataSource: string;
    readonly sdkMetadata: {
      readonly sequence: number;
      readonly revision: number;
      readonly status: string;
      readonly inputCid: string;
      readonly lastSavedRevision: number | null;
      readonly dirty: boolean;
      readonly changedFromInput: boolean;
      readonly outcomeStatus: string | null;
      readonly receivedAt: string;
    } | null;
    readonly candidateOutputCid: string | null;
    readonly outputPath?: string | null;
    readonly outputGuard?: OutputGuardAssessment | null;
    readonly swarm?: string | null;
    readonly target?: string | null;
    readonly confirmedCid?: string | null;
    readonly pendingDraft?: RunPendingDraft | null;
    readonly published?: RunPublishedInfo | null;
    readonly controlVersion: string;
    readonly isSelf: boolean;
    readonly allowedCloseActions: readonly CloseActionOption[];
    readonly supportsOpenSave?: boolean;
    readonly dirty?: boolean | null;
    readonly embeddedViewportCount?: number;
    readonly ephemeralOwnerSessionId?: string | null;
    readonly error?: string | null;
    readonly note: string | null;
    readonly noteUpdatedAt: string | null;
    readonly noteVersion: number;
  };
  readonly recentOperations: readonly CloseOperationResponse[];
}

export interface ConnectionEntry {
  readonly identityKey: string;
  readonly transport: "local" | "hub" | "legacy";
  readonly alias: string | null;
  readonly url: string | null;
  readonly owner: string | null;
  readonly swarmId: string | null;
  readonly reachability: string;
  readonly trust: string;
  readonly read: string;
  readonly write: string;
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

export interface SwarmCatalogEntry extends ConnectionEntry {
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

export interface ConnectionsResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly observedAt: string | null;
  readonly items: readonly ConnectionEntry[];
  readonly nextCursor: string | null;
}

export interface StorageOwnerRow {
  readonly ownerId: string;
  readonly category: string;
  readonly lifecycle: string;
  readonly recursiveRoots: readonly string[];
  readonly directRoots: readonly string[];
  readonly uniqueLocalBytes: number;
  readonly complete: boolean;
  readonly missingBlocks: readonly string[];
}

export interface StorageResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly observedAt: string;
  readonly completeness: "complete" | "partial";
  readonly storage: {
    readonly cachedBytes: number;
    readonly pinnedBytes: number;
    readonly protectedBytes: number;
    readonly reclaimableBytes: null;
    readonly complete: boolean;
    readonly incompleteReason: string | null;
    readonly truncated: boolean;
    readonly overlapNote: string;
    readonly reclaimableNote: string;
    readonly tempProtection: {
      readonly intentRoots: number;
      readonly directIntentRoots: number;
      readonly stagedBlocks: number;
      readonly uniqueLocalBytes: number;
    };
    readonly hostBuiltin: {
      readonly count: number;
      readonly names: readonly string[];
      readonly totalBlockBytes: number;
      readonly note: string;
    };
    readonly owners: readonly StorageOwnerRow[];
    readonly nextCursor: string | null;
  };
}

export interface DiagnosticEntry {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly observedAt: string;
  readonly source: string;
  readonly swarm: {
    readonly alias: string | null;
    readonly url: string | null;
    readonly owner: string | null;
    readonly swarmId: string | null;
  };
  readonly operation: string;
  readonly status: "succeeded" | "conflict" | "failed";
  readonly path: string | null;
  readonly expectedCid: string | null;
  readonly actualCid: string | null;
  readonly seq: number | null;
  readonly headCid: string | null;
  readonly code: string | null;
  readonly message: string | null;
  readonly mergeEvidence: "unknown" | "explicit";
}

export interface DiagnosticsResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly coverageStart: string | null;
  readonly totalRetained: number;
  readonly items: readonly DiagnosticEntry[];
  readonly nextCursor: string | null;
}

export interface LogPageResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly runId: string;
  readonly stream: "stdout" | "stderr";
  readonly page: {
    readonly state: "ok" | "disabled" | "missing" | "error";
    readonly text: string;
    readonly offsetBytes: number;
    readonly nextOffsetBytes: number | null;
    readonly totalBytes: number | null;
    readonly truncated: boolean;
    readonly error: string | null;
  };
}

export interface ClosePreviewResponse {
  readonly ticket: string;
  readonly expiresAt: string;
  readonly controlVersion: string;
  readonly target: {
    readonly sessionId: string;
    readonly targetKind?: "session" | "history";
    readonly runId: string | null;
    readonly appCid: string | null;
    readonly origin: string;
    readonly mode: string;
    readonly status: string;
    readonly readOnly: boolean;
    readonly pid: number | null;
    readonly processAlive: boolean | null;
    readonly revision: number | null;
    readonly dirty: boolean | null;
    readonly submitted: boolean | null;
    readonly isSelf: boolean;
    readonly outputPath?: string | null;
  };
  readonly allowedActions: readonly CloseActionOption[];
  readonly warnings: readonly string[];
  readonly outputGuard?: OutputGuardAssessment | null;
}

export type ClosePreviewResult = ClosePreviewResponse;

export interface CloseOperationResponse {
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
  readonly historyState: string;
  readonly requestedAt: string;
  readonly updatedAt: string;
  readonly error: string | null;
  readonly recordRemoved?: boolean;
  readonly outputCleanup?: OutputCleanupResult;
}

export type CloseOperationRecord = CloseOperationResponse;

export interface RefreshResponse {
  readonly sampledAt: string;
  readonly refreshed: number;
  readonly failed: number;
  readonly connections: readonly ConnectionEntry[];
}

export interface ConsoleProfileResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly displayName: string | null;
}

export type ProfileLoadState =
  | {
      readonly status: "loading";
      readonly displayName: null;
      readonly sampledAt: null;
      readonly error: null;
    }
  | {
      readonly status: "ready";
      readonly displayName: string | null;
      readonly sampledAt: string | null;
      readonly error: null;
    }
  | {
      readonly status: "error";
      readonly displayName: null;
      readonly sampledAt: null;
      readonly error: string;
    };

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
  readonly snapshots?: readonly ConsoleCardPreviewSnapshot[];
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

export interface ConsoleFsListResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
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

export interface ConsoleFsStatResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
  readonly entry: ConsoleFsEntry;
  readonly source: ConsoleFsSource;
}

export interface ConsoleFsSearchResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
  readonly query: string;
  readonly scope: "entire-swarm";
  readonly indexedAt: string | null;
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
  readonly hasMore: boolean;
  readonly nextOffset: number | null;
  readonly matches: readonly ConsoleFsEntry[];
}

export class ConsoleToolError extends Error {
  readonly code?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    options?: {
      readonly code?: string;
      readonly details?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = "ConsoleToolError";
    if (options?.code !== undefined) {
      this.code = options.code;
    }
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export interface ConsoleEmbedClientPort {
  embedOpen(
    this: void,
    request: EmbedSessionOpenRequest,
    signal?: AbortSignal,
  ): Promise<EmbedSessionHandle>;
  embedDetach(
    this: void,
    request: EmbedDetachRequest,
    signal?: AbortSignal,
  ): Promise<EmbedDetachResult>;
  embedRpc(
    this: void,
    request: EmbedRpcRequest,
    signal?: AbortSignal,
  ): Promise<EmbedRpcResponse>;
  embedEvents(
    this: void,
    request: EmbedEventsRequest,
    signal?: AbortSignal,
  ): Promise<EmbedEventsResponse>;
}

/** Shared transport-neutral port used by both Web UI and MCP App View. */
export interface ConsoleClientPort {
  overview(this: void, signal?: AbortSignal): Promise<OverviewResponse>;
  swarms(this: void, signal?: AbortSignal): Promise<SwarmsResponse>;
  profile(this: void, signal?: AbortSignal): Promise<ConsoleProfileResponse>;
  fsLs(
    this: void,
    input: {
      identityKey: string;
      path?: string;
      limit?: number;
      cursor?: string;
    },
    signal?: AbortSignal,
  ): Promise<ConsoleFsListResponse>;
  fsStat(
    this: void,
    input: {
      identityKey: string;
      path: string;
    },
    signal?: AbortSignal,
  ): Promise<ConsoleFsStatResponse>;
  fsSearch(
    this: void,
    input: {
      identityKey: string;
      q: string;
      entryKind?: "all" | "bundle" | "dir" | "file";
      limit?: number;
      offset?: number;
    },
    signal?: AbortSignal,
  ): Promise<ConsoleFsSearchResponse>;
  runs(
    this: void,
    input: {
      scope?: RunScope;
      limit?: number;
      cursor?: string;
    },
    signal?: AbortSignal,
  ): Promise<RunsResponse>;
  session(
    this: void,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionDetailResponse>;
  setSessionNote(
    this: void,
    input: SetSessionNoteInput,
    signal?: AbortSignal,
  ): Promise<SetSessionNoteResult>;
  sessionNoteHistory(
    this: void,
    input: SessionNoteHistoryInput,
    signal?: AbortSignal,
  ): Promise<SessionNoteHistoryResponse>;
  connections(
    this: void,
    input?: { limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<ConnectionsResponse>;
  storage(
    this: void,
    input?: { limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<StorageResponse>;
  diagnostics(
    this: void,
    input?: { limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<DiagnosticsResponse>;
  log(
    this: void,
    input: {
      runId: string;
      stream: "stdout" | "stderr";
      offsetBytes?: number;
      limitBytes?: number;
    },
    signal?: AbortSignal,
  ): Promise<LogPageResponse>;
  refresh(
    this: void,
    input?: { targets?: string[]; identityKeys?: string[] },
    signal?: AbortSignal,
  ): Promise<RefreshResponse>;
  closePreview(
    this: void,
    input: {
      sessionId: string;
      action: ConsoleCloseAction;
    },
    signal?: AbortSignal,
  ): Promise<ClosePreviewResponse>;
  closeCommit(
    this: void,
    input: {
      ticket: string;
      expectedControlVersion: string;
      confirmed: true;
    },
    signal?: AbortSignal,
  ): Promise<CloseOperationResponse>;
  closeStatus(
    this: void,
    operationId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly operation: CloseOperationResponse }>;
  embedOpen?: ConsoleEmbedClientPort["embedOpen"];
  embedDetach?: ConsoleEmbedClientPort["embedDetach"];
  embedRpc?: ConsoleEmbedClientPort["embedRpc"];
  embedEvents?: ConsoleEmbedClientPort["embedEvents"];
}

export function toEmbedClient(
  client: ConsoleClientPort | undefined,
): ConsoleEmbedClientPort | null {
  if (
    !client ||
    typeof client.embedOpen !== "function" ||
    typeof client.embedDetach !== "function" ||
    typeof client.embedRpc !== "function" ||
    typeof client.embedEvents !== "function"
  ) {
    return null;
  }
  const { embedOpen, embedDetach, embedRpc, embedEvents } = client;
  return {
    embedOpen,
    embedDetach,
    embedRpc,
    embedEvents,
  };
}

export interface InitialConsoleBootstrap {
  readonly config: ConsoleConfig;
  readonly overview: OverviewResponse | null;
  readonly swarms?: SwarmsResponse | null;
  readonly profile?: ConsoleProfileResponse | null;
  readonly error: string | null;
}

export function formatCidContentLink(
  cid: string | null | undefined,
): string | null {
  if (!cid) return null;
  const trimmed = cid.trim();
  return trimmed.length > 0 ? `ipfs://${trimmed}` : null;
}

export function parentDirPath(path: string): string {
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? "" : trimmed.slice(0, idx);
}

export function entryDisplayName(entry: ConsoleFsEntry): string {
  if (entry.kind === "bundle" && entry.title && entry.title.trim().length > 0) {
    return entry.title.trim();
  }
  return entry.name;
}

export function entryKindLabel(kind: ConsoleFsEntryKind): string {
  if (kind === "bundle") return "Bundle";
  if (kind === "dir") return "目录";
  if (kind === "file") return "文件";
  return "未知";
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return "unknown";
  }
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[idx]}`;
}

export function shortCid(cid: string | null | undefined): string {
  if (!cid) return "—";
  if (cid.length <= 20) return cid;
  return `${cid.slice(0, 10)}…${cid.slice(-8)}`;
}

export function safeLoopbackHref(
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === "127.0.0.1" || host === "localhost" || host === "[::1]";
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !isLoopback ||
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
