import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  IPAB_BACKGROUND_RETENTION_CAPABILITY,
  IPAB_RETENTION_MIN_TTL_MS,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
  type OpenSessionReport,
  type SessionBackgroundRetention,
  type SessionRetentionOwner,
  type ShutdownRequestReason,
} from "@ipab/app-protocol";
import {
  IPAB_MCP_CHANNEL_NAME,
  IPAB_RETENTION_REQUEST_ID_MAX_CHARS,
  isRetentionReleaseFrame,
  isRetentionSetFrame,
  isShutdownResponseFrame,
  isValidRetentionReason,
  type RetentionResponseFrame,
  type ShutdownCancelFrame,
  type ShutdownRequestFrame,
  type ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import {
  clampShutdownGraceMs,
  classifyLegacyUnhandledShutdown,
  raceWithTimeout,
} from "./shutdown-negotiation.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ErrorCode,
  McpError,
  type CallToolResult,
  type ClientCapabilities,
  type JSONRPCMessage,
  type ReadResourceResult,
  type Resource,
  type Tool,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { resolveLocalPathIfPresent } from "./cli-daemon.js";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "./app-reference.js";
import {
  requestFrame,
  type OpenPendingDraftDescriptor,
  type Reply,
} from "./context.js";
import type { PreparedOpenTargetInfo, PreparedRun } from "./daemon-client.js";
import {
  createEmbedKernelChannelHandler,
  EmbedSessionError,
  EmbedSessionManager,
  IPAB_EMBED_CHANNEL_NAME,
  type EmbedAttachment,
  type EmbedHostSessionRecord,
  type EmbedLimitsConfig,
  type EmbedRegistryHost,
  type EmbedSessionTargetSpec,
  type EphemeralSessionLifecycle,
} from "./daemon-embed-session.js";
import {
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
} from "./daemon-mcp-shell.js";
import type { UnixfsNode } from "@ipab/ipfs-store";
import {
  DEFAULT_APP_ASSET_ROOT,
  normalizeAssetRootPath,
  normalizeRelativeAssetPath,
  STATIC_ASSET_ROUTE_PREFIX,
} from "./daemon-static-assets.js";
import {
  createStaticContentKernelChannelHandler,
  IPAB_STATIC_CHANNEL_NAME,
  SessionStaticContentRegistry,
} from "./daemon-static-content.js";
import { HostError } from "./host-error.js";
import { ExecutionLogs } from "./logs.js";
import {
  killProcessTreeAsync,
  waitForProcessExit,
  type KillProcessTreeResult,
} from "./process-kill.js";
import {
  createPlatformProcessMemorySampler,
  type MemorySampleSource,
  type MemorySnapshotBatch,
  type ProcessMemorySampler,
  type SessionMemorySample,
} from "./process-memory.js";
import {
  DEFAULT_LAUNCH_ATTACH_GRACE_MS,
  DEFAULT_RECLAIM_COOLDOWN_MS,
  DEFAULT_SESSION_POLICY_CONFIG,
  DEFAULT_VIEWPORT_IDLE_TTL_MS,
  DEFAULT_VIEWPORT_SWEEP_INTERVAL_MS,
  evaluateBudgetHysteresis,
  evaluateHostHysteresis,
  MAX_RECENT_RECLAIM_EVENTS,
  MAX_RECLAIM_PER_CYCLE,
  MAX_RETAINED_RECLAIM_ON_CRITICAL,
  maxPressureState,
  rankReclaimCandidates,
  type BlockedCapacitySummary,
  type MemoryPressureState,
  type ReclaimCandidateEntry,
  type ReclaimCandidateExplanation,
  type ReclaimCandidateInput,
  type ReclaimEventNegotiationSummary,
  type ReclaimEventRecord,
  type ReclaimOutcome,
  type ReclaimTrigger,
  type SessionLifecycleTier,
  type SessionPressureMemorySummary,
  type SessionPressureSnapshot,
  type SessionTierCounts,
} from "./session-pressure.js";
import type { SessionPolicyConfig } from "./config.js";
import type {
  ContextRetentionHandler,
  ContextServer,
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "./ipc.js";
import { readPrivate, writePrivate } from "./swarm-files.js";
import { parseFsReadTarget } from "./swarm-fs-path.js";
import { isUuid } from "./session-note.js";
import type { RunRecord } from "./state.js";

function canonicalizeSwarmTarget(
  target: string | null | undefined,
  defaultSwarm: string | null | undefined,
): { readonly swarm: string | null; readonly path: string } | null {
  if (!target) return null;
  try {
    const parsed = parseFsReadTarget(target.trim(), {
      allowRoot: false,
      allowTrailingSlash: false,
      allowEmpty: false,
    });
    if (parsed.mode !== "swarm") return null;
    const swarm =
      parsed.swarm?.trim() ||
      (defaultSwarm && defaultSwarm.trim().length > 0
        ? defaultSwarm.trim()
        : null);
    return { swarm, path: parsed.path };
  } catch {
    return null;
  }
}

export { IPAB_MCP_CHANNEL_NAME };
export {
  DEFAULT_LAUNCH_ATTACH_GRACE_MS,
  DEFAULT_RECLAIM_COOLDOWN_MS,
  DEFAULT_SESSION_POLICY_CONFIG,
  DEFAULT_VIEWPORT_IDLE_TTL_MS,
  DEFAULT_VIEWPORT_SWEEP_INTERVAL_MS,
  MAX_RECENT_RECLAIM_EVENTS,
  MAX_RECLAIM_PER_CYCLE,
  MAX_RETAINED_RECLAIM_ON_CRITICAL,
  rankReclaimCandidates,
  type BlockedCapacitySummary,
  type MemoryPressureState,
  type ReclaimCandidateEntry,
  type ReclaimCandidateExplanation,
  type ReclaimCandidateInput,
  type ReclaimEventNegotiationSummary,
  type ReclaimEventRecord,
  type ReclaimOutcome,
  type ReclaimTrigger,
  type SessionLifecycleTier,
  type SessionPressureMemorySummary,
  type SessionPressureSnapshot,
  type SessionTierCounts,
};
export type { SessionBackgroundRetention, SessionRetentionOwner };

export const DEFAULT_MAX_MANAGED_SESSIONS = 8;
export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
export const DEFAULT_DOWNSTREAM_TIMEOUT_MS = 30_000;
export const DEFAULT_SHUTDOWN_NEGOTIATION_TIMEOUT_MS = 5_000;
export const DEFAULT_CLOSE_EXIT_GRACE_MS = 3_000;
export const DEFAULT_CLOSE_GRACE_MS = DEFAULT_CLOSE_EXIT_GRACE_MS;
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const SESSIONS_PERSIST_FILE = "sessions.json";

export type SessionMode = "open" | "exec";
export type SessionOrigin = "daemon" | "cli";
export type SessionStatus =
  | "starting"
  | "active"
  | "detached"
  | "disconnected"
  | "closing"
  | "finished"
  | "interrupted"
  | "crashed";

export interface SessionStatusReason {
  readonly code:
    | "completed"
    | "user_cancelled"
    | "idle_timeout"
    | "embed_parent_cleanup"
    | "daemon_shutdown"
    | "resource_pressure"
    | "resource_pressure_killed"
    | "channel_disconnected"
    | "daemon_restart_lost_process"
    | "daemon_restart_lost_ipc"
    | "app_exit_nonzero"
    | "app_error"
    | "external_interrupt";
  readonly source: "app_exit" | "cli_ack" | "daemon" | "startup_probe";
  readonly observedAt: string;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

export function isSessionTerminal(status: SessionStatus): boolean {
  return (
    status === "finished" || status === "interrupted" || status === "crashed"
  );
}

export function isSessionUnavailable(status: SessionStatus): boolean {
  return (
    isSessionTerminal(status) ||
    status === "disconnected" ||
    status === "closing"
  );
}

export function isExternalInterruption(
  code: number | null,
  signal: string | null,
): boolean {
  return (
    code === 3221225786 ||
    code === -1073741510 ||
    (signal !== null &&
      [
        "SIGINT",
        "SIGTERM",
        "SIGHUP",
        "SIGKILL",
        "SIGQUIT",
        "SIGBREAK",
      ].includes(signal))
  );
}

export function isSessionStatus(value: unknown): value is SessionStatus {
  return (
    typeof value === "string" &&
    [
      "starting",
      "active",
      "detached",
      "disconnected",
      "closing",
      "finished",
      "interrupted",
      "crashed",
    ].includes(value)
  );
}

const REASON_CODES: readonly SessionStatusReason["code"][] = [
  "completed",
  "user_cancelled",
  "idle_timeout",
  "embed_parent_cleanup",
  "daemon_shutdown",
  "resource_pressure",
  "resource_pressure_killed",
  "channel_disconnected",
  "daemon_restart_lost_process",
  "daemon_restart_lost_ipc",
  "app_exit_nonzero",
  "app_error",
  "external_interrupt",
];

function isStatusReason(value: unknown): value is SessionStatusReason {
  return (
    isRecord(value) &&
    REASON_CODES.some((code) => code === value.code) &&
    ["app_exit", "cli_ack", "daemon", "startup_probe"].some(
      (source) => source === value.source,
    ) &&
    typeof value.observedAt === "string" &&
    Number.isFinite(Date.parse(value.observedAt)) &&
    (value.exitCode === undefined ||
      value.exitCode === null ||
      (typeof value.exitCode === "number" &&
        Number.isSafeInteger(value.exitCode))) &&
    (value.signal === undefined ||
      value.signal === null ||
      typeof value.signal === "string")
  );
}

export interface SessionCheckpoint {
  readonly bundleCid: string;
  readonly revision: number;
  readonly createdAt: string;
}

export interface AppToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: ToolAnnotations;
  readonly visibility: readonly string[];
  readonly uiResourceUri?: string;
}

export interface SessionBrowserSnapshot {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly status: SessionStatus;
  readonly target: string | null;
  readonly bundleCid: string | null;
  readonly appCid: string | null;
  readonly readOnly: boolean;
  readonly confirmedCid: string | null;
  readonly dirty: boolean;
  readonly pendingDraft: OpenPendingDraftDescriptor | null;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly preferredViewUri: string | null;
  readonly views: readonly AppViewSpec[];
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly error?: string | null;
  readonly updatedAt: string;
  readonly reason?: SessionStatusReason;
  readonly endedAt?: string | null;
}

export interface AppToolInlineSummary {
  readonly name: string;
  readonly description: string;
  readonly parameters?: readonly string[];
  readonly inputSchema?: Record<string, unknown>;
}

export interface AppViewSpec {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly assetRoot?: string;
  readonly assetEntry?: string;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly origin: SessionOrigin;
  readonly status: SessionStatus;
  readonly target: string | null;
  readonly bundleCid: string | null;
  readonly appCid: string | null;
  readonly assetsBundleCids?: readonly string[];
  readonly runId: string | null;
  readonly readOnly: boolean;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly pid: number | null;
  readonly revision: number | null;
  readonly checkpointsCount: number;
  readonly openedAt: string;
  readonly updatedAt: string;
  readonly lifecycleTier?: SessionLifecycleTier | null;
  readonly reclaimable?: boolean;
  readonly backgroundRetention?: SessionBackgroundRetention | null;
  readonly memoryBytes?: number | null;
  readonly memorySampledAt?: string | null;
  readonly memorySource?: MemorySampleSource | null;
  readonly lastActivityAt?: string;
  readonly detachedAt?: string | null;
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly error?: string | null;
  readonly reason?: SessionStatusReason;
  readonly endedAt?: string | null;
}

export interface SessionSdkMetadata {
  readonly sequence: number;
  readonly revision: number;
  readonly status:
    | "open"
    | "finishing"
    | "finished"
    | "cancelled"
    | "closing"
    | "closed"
    | "aborted";
  readonly inputCid: string;
  readonly confirmedCid?: string;
  readonly lastSavedRevision: number | null;
  readonly dirty: boolean;
  readonly changedFromInput: boolean;
  readonly outcomeStatus:
    "finished" | "cancelled" | "closed" | "aborted" | null;
  readonly receivedAt: string;
}

export interface SessionReadOnlySnapshot extends SessionDetail {
  readonly swarm: string | null;
  readonly confirmedCid: string | null;
  readonly dirty?: boolean;
  readonly pendingDraft: {
    readonly baseCid: string;
    readonly draftCid: string;
    readonly updatedAt: string;
  } | null;
  readonly targetBaseCid: string | null;
  readonly metadataSource: "sdk-report" | "mcp-tool" | "none";
  readonly sdkMetadata: SessionSdkMetadata | null;
  readonly candidateOutputCid: string | null;
  readonly processAlive: boolean | null;
  readonly embeddedViewportCount: number;
  readonly ephemeralOwnerSessionId: string | null;
}

export type PreparedOpenTarget = PreparedOpenTargetInfo;

export interface ResolvedOpenTarget {
  readonly reuseKey: string;
  readonly kind: "uri" | "cid" | "local";
  readonly targetLabel: string;
  readonly normalizedTarget: string;
  readonly bundleCid: string;
  readonly appCid: string;
  readonly inputSchema?: string;
  readonly swarmUrl: string | null;
  readonly openTarget: PreparedOpenTarget | null;
}

export interface SessionStateEvent {
  readonly sessionId: string;
  readonly eventSeq: number;
  readonly status: SessionStatus;
  readonly revision: number | null;
  readonly confirmedCid: string | null;
  readonly dirty: boolean;
  readonly pendingDraft: OpenPendingDraftDescriptor | null;
  readonly targetBaseCid: string | null;
  readonly saved: boolean;
  readonly outputCid: string | null;
  readonly error: string | null;
  readonly updatedAt: string;
  readonly reason?: SessionStatusReason;
  readonly endedAt?: string | null;
}

export interface SessionWaitResult {
  readonly sessionId: string;
  readonly status: "finished" | "crashed" | "interrupted" | "disconnected";
  readonly exitCode: number;
  readonly saved: boolean;
  readonly outputCid: string | null;
  readonly error: string | null;
}

export type OpenSessionMetadataReportInput = OpenSessionReport;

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

export interface GracefulShutdownOptions {
  readonly reason?: ShutdownRequestReason;
  readonly negotiationTimeoutMs?: number;
  readonly exitGraceMs?: number;
  readonly publishTarget?: string;
}

export interface DaemonShutdownRejectedSession {
  readonly sessionId: string;
  readonly outcome: "rejected" | "timed_out";
  readonly appReason: string | null;
  readonly appCode: string | null;
  readonly timeoutPhase: "negotiation_response" | "process_exit" | null;
}

export interface DaemonShutdownResult {
  readonly accepted: boolean;
  readonly rejectedSessions: readonly DaemonShutdownRejectedSession[];
  readonly timedOutSessions: readonly DaemonShutdownRejectedSession[];
}

export interface VerifiedSessionCloseResult {
  readonly sessionId: string;
  readonly status:
    "completed" | "rejected" | "timed_out" | "failed" | "uncertain";
  readonly action: "close" | "cleanup";
  readonly processExited: boolean;
  readonly outputCid: string | null;
  readonly candidateOutputCid: string | null;
  readonly negotiation: ShutdownNegotiationDetail | null;
  readonly error: string | null;
}

export interface SessionDetail extends SessionSummary {
  readonly mcpUrl: string | null;
  readonly checkpoints: readonly SessionCheckpoint[];
  readonly attachedViewports: readonly string[];
  readonly published?: { readonly target: string; readonly cid: string } | null;
}

export interface SessionCloseRequestSignal {
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  readonly graceMs: number;
  readonly requestedAt: string;
}

export interface SessionShutdownAckInput {
  readonly requestId: string;
  readonly decision: "accepted" | "rejected" | "unhandled";
  readonly reason?: string;
  readonly code?: string;
}

export interface SessionCloseResult {
  readonly sessionId: string;
  readonly status: SessionStatus;
  readonly saved: boolean;
  readonly outputCid: string | null;
  readonly negotiation: ShutdownNegotiationDetail;
  readonly published?: { readonly target: string; readonly cid: string } | null;
}

export interface SessionKillResult {
  readonly sessionId: string;
  readonly status: SessionStatus | "uncertain";
  readonly pid: number | null;
  readonly killed: boolean;
  readonly processExited: boolean;
  readonly reason: SessionStatusReason | null;
}

export interface SessionViewResult {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly status: SessionStatus;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly frameUrl?: string | null;
  readonly summary: string;
}

export interface SessionFetchViewResult {
  readonly sessionId: string;
  readonly webUrl: string | null;
  readonly viewUri: string;
  readonly frameUrl?: string | null;
  readonly mimeType: string;
  readonly html: string;
  readonly meta?: Record<string, unknown>;
}

export interface SessionOpenParams {
  readonly target: string;
  readonly swarm?: string;
  readonly swarmExplicit?: boolean;
  readonly app?: string;
  readonly appLocalFallbackPath?: string;
  readonly refresh?: boolean;
  readonly openBrowser?: boolean;
  readonly newSession?: boolean;
  readonly raw?: boolean;
  readonly log?: boolean;
}

export interface SessionExecParams {
  readonly app: string;
  readonly appLocalFallbackPath?: string;
  readonly swarm?: string;
  readonly swarmExplicit?: boolean;
  readonly argv?: readonly string[];
  readonly refresh?: boolean;
  readonly openBrowser?: boolean;
  readonly log?: boolean;
}

export interface RegisterCliSessionParams {
  readonly sessionId?: string;
  readonly mode: SessionMode;
  readonly runId?: string | null;
  readonly mcpUrl?: string | null;
  readonly webUrl?: string | null;
  readonly target?: string | null;
  readonly bundleCid?: string | null;
  readonly appCid?: string | null;
  readonly pid?: number | null;
  readonly readOnly?: boolean;
  readonly revision?: number | null;
  readonly capabilities?: readonly string[];
}

export interface RegisterCliChannelSessionParams {
  readonly sessionId?: string;
  readonly mode: SessionMode;
  readonly runId: string;
  readonly channelEndpoint: KernelChannelEndpoint;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly target?: string | null;
  readonly bundleCid?: string | null;
  readonly appCid?: string | null;
  readonly pid?: number | null;
  readonly readOnly?: boolean;
  readonly capabilities?: readonly string[];
}

export interface HeartbeatCliSessionParams {
  readonly revision?: number | null;
  readonly checkpoint?: {
    readonly bundleCid: string;
    readonly revision: number;
  };
  readonly webUrl?: string | null;
  readonly mcpUrl?: string | null;
  readonly shutdownAck?: SessionShutdownAckInput;
}

export interface UnregisterCliSessionParams {
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly crashed?: boolean;
  readonly error?: string | null;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly cancelled?: boolean;
}

export interface DownstreamMcpClient {
  listTools(options?: { readonly signal?: AbortSignal }): Promise<{
    readonly tools: Tool[];
  }>;
  listResources(options?: { readonly signal?: AbortSignal }): Promise<{
    readonly resources: Resource[];
  }>;
  callTool(
    params: {
      readonly name: string;
      readonly arguments?: Record<string, unknown>;
    },
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<CallToolResult>;
  readResource(
    params: { readonly uri: string },
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<ReadResourceResult>;
  close(): Promise<void>;
}

export interface ManagedDaemonAppExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly exitCode: number;
  readonly cancelled: boolean;
  readonly outputCid: string | null;
  readonly error?: string | null;
}

export interface ManagedAppEndpointReady {
  readonly version?: 1;
  readonly appCid?: string;
  readonly bundleCid?: string;
  readonly interfaces: {
    readonly mcp?: {
      readonly transport: "streamable-http";
      readonly url: string;
    };
    readonly web?: { readonly url: string };
  };
}

export type ManagedAppReadyResult =
  | ManagedAppEndpointReady
  | {
      readonly kind: "channel";
      readonly endpoint: KernelChannelEndpoint;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    };

export interface ManagedDaemonAppShutdownParams {
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  readonly graceMs: number;
  readonly requestedAt?: string;
  readonly signal?: AbortSignal;
}

export interface ManagedDaemonApp {
  readonly pid: number | null;
  readonly ready: Promise<ManagedAppReadyResult>;
  readonly exited: Promise<ManagedDaemonAppExit>;
  readonly supportsShutdownNegotiation?: boolean;
  readonly hasActivatedOpenSession?: boolean;
  requestShutdown?(
    params: ManagedDaemonAppShutdownParams,
  ): Promise<ShutdownResponseFrame | null>;
  cancelShutdown?(requestId: string): void;
  fallbackCloseChannel?(reason?: string): Promise<void>;
  close(options?: {
    readonly cancel?: boolean;
    readonly reason?: string;
  }): Promise<void>;
  kill?(reason?: string): Promise<void>;
  didCancelRun?(): boolean;
}

export interface ResolvedAppAssetsBundle {
  readonly assetsBundleCid: string;
  readonly htmlEntries: readonly string[];
}

export const DEFAULT_MAX_INLINE_ASSET_VIEW_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_INLINE_ASSET_TOTAL_BYTES = 16 * 1024 * 1024;

export type ReadAssetBundleFileResult =
  | { readonly kind: "file"; readonly bytes: Uint8Array }
  | {
      readonly kind: "stream";
      readonly size: number;
      readonly openStream: (options?: {
        readonly offset?: number;
        readonly length?: number;
        readonly signal?: AbortSignal;
      }) => AsyncIterable<Uint8Array>;
    }
  | { readonly kind: "not-found" }
  | { readonly kind: "directory" }
  | { readonly kind: "too-large"; readonly maxBytes: number };

export interface VerifiedViewGrant {
  readonly allowEmbedFrames: boolean;
  readonly staticAssetsPrefix?: string;
  readonly staticDocumentPrefix?: string;
}

export interface SessionRunHost {
  resolveExecAppReference?(params: {
    readonly app: string;
    readonly appLocalFallbackPath?: string;
    readonly swarm?: string;
    readonly swarmExplicit?: boolean;
    readonly refresh?: boolean;
  }): Promise<string>;
  readExecAppSessionPolicy?(appCid: string): Promise<boolean>;
  resolveAppAssetsBundle?(
    appCid: string,
    assetRoot?: string,
  ): Promise<ResolvedAppAssetsBundle | null>;
  readAssetBundleFile?(
    assetsBundleCid: string,
    relativePath: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<ReadAssetBundleFileResult>;
  readStaticContentNode?(
    path: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<UnixfsNode | null>;
  retainStaticContentCid?(
    runId: string,
    cid: string,
    signal?: AbortSignal,
  ): Promise<void>;
  resolveOpenTarget?(params: {
    readonly target: string;
    readonly swarm?: string;
    readonly swarmExplicit?: boolean;
    readonly appCid?: string;
    readonly appLocalFallbackPath?: string;
    readonly refresh?: boolean;
    readonly raw?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ResolvedOpenTarget>;
  prepareRun(params: {
    readonly origin: "open" | "exec";
    readonly target?: string;
    readonly swarm?: string;
    readonly swarmExplicit?: boolean;
    readonly appCid?: string;
    readonly appLocalFallbackPath?: string;
    readonly argv?: readonly string[];
    readonly refresh?: boolean;
    readonly raw?: boolean;
    readonly log?: boolean;
    readonly history?: boolean;
    readonly retain?: boolean;
    readonly preResolved?: ResolvedOpenTarget;
    readonly signal?: AbortSignal;
  }): Promise<PreparedRun>;
  runIpc(
    runId: string,
    operation: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<unknown>;
  attachContextServer?(
    runId: string,
    child: ChildProcess,
    options: {
      readonly sessionId: string;
      readonly fatal: (error: Error) => void;
      readonly channels?: ReadonlyMap<string, KernelChannelHandler>;
      readonly retentionHandler?: ContextRetentionHandler;
    },
  ): ContextServer;
  finishRun(
    runId: string,
    params: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly fatalError?: string;
      readonly cancellation?: number;
      readonly logComplete?: boolean;
    },
  ): Promise<{ readonly exitCode: number; readonly record: RunRecord }>;
  cancelRun(
    runId: string,
    params: { readonly exitCode?: number; readonly reason?: string },
  ): Promise<{ readonly exitCode: number; readonly record: RunRecord }>;
  publishOutput?(
    publishTarget: string,
    outputCid: string,
    swarm?: string,
    options?: { readonly expectCid?: string },
  ): Promise<{ readonly target: string; readonly cid: string }>;
  clearOpenDraftForRun?(runId: string): Promise<void>;
}

export interface SessionRegistryOptions {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxSessions?: number;
  readonly startupTimeoutMs?: number;
  readonly downstreamTimeoutMs?: number;
  readonly shutdownNegotiationTimeoutMs?: number;
  readonly graceMs?: number;
  readonly idleTimeoutMs?: number;
  readonly viewportIdleTtlMs?: number;
  readonly launchAttachGraceMs?: number;
  readonly getSessionPolicyConfig?: () => SessionPolicyConfig;
  readonly memorySampler?: ProcessMemorySampler;
  readonly now?: () => number;
  readonly isConfiguredConsoleApp?: (appCid: string) => boolean;
  readonly enableBackgroundTimers?: boolean;
  readonly memoryMonitor?: boolean;
  readonly runHost?: SessionRunHost;
  readonly resolveTarget?: (input: string) => Promise<string>;
  readonly startManagedApp?: (
    prepared: PreparedRun,
    options: {
      readonly sessionId: string;
      readonly openBrowser?: boolean;
      readonly graceMs: number;
      readonly onDiagnostic: (text: string) => void;
      readonly retentionHandler?: ContextRetentionHandler;
    },
  ) => ManagedDaemonApp;
  readonly createDownstreamClient?: (
    url: string,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  readonly createDownstreamClientFromChannel?: (
    endpoint: KernelChannelEndpoint,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly killProcessTree?: (
    pid: number,
    child?: Pick<ChildProcess, "kill">,
  ) => KillProcessTreeResult | Promise<KillProcessTreeResult>;
  readonly onDiagnostic?: (text: string) => void;
  readonly getDaemonPort?: () => number | null;
  readonly openBrowserUrl?: (url: string) => void;
  readonly getRunRecord?: (runId: string) => RunRecord | undefined;
  readonly getPendingDraft?: (session: {
    readonly target: string | null;
    readonly bundleCid: string | null;
    readonly appCid: string | null;
  }) => OpenPendingDraftDescriptor | null;
  readonly maxPersistedTerminalSessions?: number;
  readonly maxPersistedSessionsBytes?: number;
  readonly maxInlineAssetViewBytes?: number;
  readonly maxInlineAssetTotalBytes?: number;
  readonly embedLimits?: Partial<EmbedLimitsConfig>;
  readonly getMaxEmbedsPerParent?: () => number;
  readonly getConfiguredConsoleCid?: () => string | null;
  readonly isRunEmbedCapable?: (runId: string, appCid: string) => boolean;
  readonly resolveScopedTarget?: (
    runId: string,
    spec: EmbedSessionTargetSpec,
    signal: AbortSignal,
  ) => Promise<ResolvedOpenTarget>;
  readonly retainEmbedSave?: NonNullable<EmbedRegistryHost["retainEmbedSave"]>;
  readonly beginEmbedSave?: (child: string) => void;
  readonly onSessionScopeReleased?: (
    sessionId: string,
    runId: string | null,
  ) => void;
}

export class SessionRegistryError extends HostError {
  constructor(
    code: string,
    messageText: string,
    details?: Record<string, unknown>,
    exitCode = 1,
  ) {
    super(messageText, exitCode, code, "session", details);
    this.name = "SessionRegistryError";
  }
}

interface PersistedSessionRecord {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly origin: SessionOrigin;
  readonly status: SessionStatus;
  readonly target: string | null;
  readonly bundleCid: string | null;
  readonly appCid: string | null;
  readonly runId: string | null;
  readonly readOnly: boolean;
  readonly webUrl: string | null;
  readonly mcpUrl: string | null;
  readonly viewUri: string | null;
  readonly pid: number | null;
  readonly revision: number | null;
  readonly checkpoints: readonly SessionCheckpoint[];
  readonly openedAt: string;
  readonly updatedAt: string;
  readonly error?: string | null;
  readonly reason?: SessionStatusReason;
  readonly endedAt?: string | null;
  readonly saved?: boolean;
  readonly outputCid?: string | null;
}

interface PersistedSessionsFile {
  readonly v: 1;
  readonly sessions: readonly PersistedSessionRecord[];
}

interface InternalSession {
  readonly sessionId: string;
  readonly uiToken: string;
  readonly mode: SessionMode;
  readonly origin: SessionOrigin;
  status: SessionStatus;
  target: string | null;
  swarm: string | null;
  bundleCid: string | null;
  appCid: string | null;
  assetsBundleCids: string[];
  primaryAssetsBundleCid: string | null;
  resolvedAssetBundles: Map<string, ResolvedAppAssetsBundle>;
  inlineAssetViews: Map<
    string,
    { readonly cid: string; readonly bytes: Uint8Array }
  >;
  assetsBundleResolvedRoots: Set<string>;
  invalidAssetRootViewUris: Set<string>;
  assetsBundleResolvedForAppCid: string | null;
  assetsBundleResolvePromise?: Promise<void> | undefined;
  assetsBundleResolvingKey?: string | null | undefined;
  runId: string | null;
  readOnly: boolean;
  webUrl: string | null;
  mcpUrl: string | null;
  viewUri: string | null;
  pid: number | null;
  revision: number | null;
  checkpoints: SessionCheckpoint[];
  openedAt: string;
  updatedAt: string;
  saved?: boolean;
  outputCid?: string | null;
  published?: { readonly target: string; readonly cid: string } | null;
  error?: string | null;
  reason?: SessionStatusReason;
  endedAt?: string | null;
  owned?: boolean;
  allTools: AppToolSpec[];
  views: AppViewSpec[];
  declaredResources: Set<string>;
  supportsOpenSave: boolean;
  toolsLoaded: boolean;
  attachedViewports: Map<string, number>;
  attachedBrowserClients: Set<string>;
  embeddedViewports: Map<string, EmbedAttachment>;
  childEmbedIds: Set<string>;
  ephemeralLifecycle: EphemeralSessionLifecycle;
  embedReservation?: boolean;
  openedAtMs: number;
  hasEverAttachedClient: boolean;
  lastActivityAt: number;
  detachedAt: number | null;
  idleTimer?: NodeJS.Timeout | undefined;
  backgroundRetention: SessionBackgroundRetention | null;
  retentionTimer?: NodeJS.Timeout | undefined;
  lifecycleEpoch: number;
  userCloseRequested: boolean;
  lastUserCloseEpoch: number;
  userCloseInFlightCount: number;
  reclaimInProgress: boolean;
  usedConsoleReservedSlot: boolean;
  lastMemorySample: SessionMemorySample | null;
  confirmedCid: string | null;
  dirty: boolean;
  pendingDraft: OpenPendingDraftDescriptor | null;
  managedApp?: ManagedDaemonApp | undefined;
  settledExit?: ManagedDaemonAppExit | undefined;
  pendingKillReasonCode: "user_cancelled" | "resource_pressure_killed" | null;
  pendingKillError: string | null;
  activeShutdownController?: AbortController | undefined;
  activeShutdownRequestId?: string | undefined;
  channelEndpoint?: KernelChannelEndpoint | undefined;
  unsubChannelClose?: (() => void) | undefined;
  downstreamClient?: DownstreamMcpClient | undefined;
  connectingPromise?: Promise<DownstreamMcpClient> | undefined;
  cliCapabilities: Set<string>;
  pendingCloseRequest?: SessionCloseRequestSignal | undefined;
  pendingCancelRequestId?: string | undefined;
  cliShutdownAck?: SessionShutdownAckInput | undefined;
  cliAckWaiters: Array<(ack: SessionShutdownAckInput) => void>;
  cliUnregisterOutcome?:
    | {
        readonly exitCode: number | null;
        readonly signal: string | null;
        readonly cancelled: boolean;
        readonly crashed: boolean;
        readonly outputCid: string | null;
        readonly error: string | null;
      }
    | undefined;
  cliCloseWaiters: Array<() => void>;
  startupPromise?: Promise<void> | undefined;
  closingPromise?: Promise<SessionCloseResult> | undefined;
  closingNegotiationMeta?:
    | {
        readonly decision: "accepted" | "unhandled";
        readonly appReason: string | null;
        readonly appCode: string | null;
        readonly usedLegacyFallback: boolean;
      }
    | undefined;
  sdkMetadata?: SessionSdkMetadata | undefined;
  candidateOutputCid?: string | null | undefined;
  metadataSource?: "sdk-report" | "mcp-tool" | "none" | undefined;
  reuseKey: string | null;
  execArgv?: readonly string[];
  targetBaseCid: string | null;
  eventSeq: number;
  eventListeners: Set<(event: SessionStateEvent) => void>;
  exitCode: number | null;
  exitWaiters: Set<(result: SessionWaitResult) => void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isGracefulManagedExit(exit: ManagedDaemonAppExit): boolean {
  return (
    exit.code === 0 && exit.exitCode === 0 && !exit.signal && !exit.cancelled
  );
}

function isCleanCancelledManagedExit(exit: ManagedDaemonAppExit): boolean {
  return (
    exit.cancelled &&
    exit.code === 0 &&
    !exit.signal &&
    (exit.exitCode === 0 || exit.exitCode === 130)
  );
}

function isCleanManagedExit(exit: ManagedDaemonAppExit): boolean {
  return isGracefulManagedExit(exit) || isCleanCancelledManagedExit(exit);
}

function effectiveManagedExitCode(exit: ManagedDaemonAppExit): number | null {
  return exit.code === 0 && exit.exitCode !== 0 ? exit.exitCode : exit.code;
}

function canonicalizeCid(value: string): string | null {
  try {
    return CID.parse(value).toV1().toString();
  } catch {
    return null;
  }
}

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function parseMaxSessions(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (
    explicit !== undefined &&
    Number.isSafeInteger(explicit) &&
    explicit > 0
  ) {
    return explicit;
  }
  const raw = env.IPAB_MAX_MANAGED_SESSIONS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_MANAGED_SESSIONS;
}

function parseIdleTimeoutMs(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (
    explicit !== undefined &&
    Number.isSafeInteger(explicit) &&
    explicit >= 0
  ) {
    return explicit;
  }
  const raw = env.IPAB_SESSION_IDLE_TIMEOUT_MS?.trim();
  if (raw !== undefined && raw.length > 0) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause as { code?: unknown }).code === "EPERM"
    ) {
      return true;
    }
    return false;
  }
}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
  externalSignal?: AbortSignal,
): Promise<T> {
  if (externalSignal?.aborted) {
    throw externalSignal.reason instanceof Error
      ? externalSignal.reason
      : new Error(`${label} was cancelled.`);
  }
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let timeoutError: Error | undefined;
  let onExternalAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation(controller.signal).catch((error: unknown) => {
        throw timeoutError ?? error;
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timeoutError = new Error(`${label} timed out after ${timeoutMs}ms.`);
          reject(timeoutError);
          controller.abort(timeoutError);
        }, timeoutMs);
        timer.unref();
        if (externalSignal) {
          onExternalAbort = () => {
            const abortErr =
              externalSignal.reason instanceof Error
                ? externalSignal.reason
                : new Error(`${label} was cancelled.`);
            timeoutError ??= abortErr;
            reject(abortErr);
            controller.abort(abortErr);
          };
          externalSignal.addEventListener("abort", onExternalAbort, {
            once: true,
          });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidJsonRpcMessage(value: unknown): value is JSONRPCMessage {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0") {
    return false;
  }
  if (typeof value.method === "string") {
    return value.method.length > 0;
  }
  const id = value.id;
  if (typeof id !== "string" && typeof id !== "number") {
    return false;
  }
  return "result" in value || isPlainObject(value.error);
}

export function createKernelChannelTransport(
  endpoint: KernelChannelEndpoint,
): Transport {
  let started = false;
  let closed = false;
  let closeNotified = false;
  let closePromise: Promise<void> | undefined;
  let unsubMessage: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;

  const unsubscribeAll = (): void => {
    const msgUnsub = unsubMessage;
    const clsUnsub = unsubClose;
    unsubMessage = undefined;
    unsubClose = undefined;
    msgUnsub?.();
    clsUnsub?.();
  };

  const notifyClose = (): void => {
    if (closeNotified) return;
    closeNotified = true;
    transport.onclose?.();
  };

  const transport: Transport = {
    start(): Promise<void> {
      if (closed || endpoint.closed) {
        closed = true;
        unsubscribeAll();
        notifyClose();
        return Promise.resolve();
      }
      if (started) return Promise.resolve();
      started = true;
      unsubMessage = endpoint.onMessage((payload) => {
        if (closed) return;
        if (!isValidJsonRpcMessage(payload)) {
          transport.onerror?.(
            new Error(
              "Received invalid JSON-RPC 2.0 message on IPAB MCP channel.",
            ),
          );
          return;
        }
        try {
          transport.onmessage?.(payload);
        } catch (error) {
          transport.onerror?.(
            error instanceof Error
              ? error
              : new Error("Unhandled error in MCP transport onmessage handler"),
          );
        }
      });
      unsubClose = endpoint.onClose(() => {
        closed = true;
        unsubscribeAll();
        notifyClose();
      });
      return Promise.resolve();
    },
    async send(message: JSONRPCMessage): Promise<void> {
      if (closed || endpoint.closed) {
        throw new IpabAbiError(
          "CHANNEL_CLOSED",
          "Cannot send message on a closed IPAB MCP transport.",
        );
      }
      await endpoint.send(
        JSON.parse(JSON.stringify(message)) as JSONRPCMessage,
      );
    },
    close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      unsubscribeAll();
      closePromise = (async () => {
        try {
          if (!endpoint.closed) {
            await endpoint.close();
          }
        } finally {
          notifyClose();
        }
      })();
      return closePromise;
    },
  };

  return transport;
}

function wrapMcpClient(client: Client): DownstreamMcpClient {
  return {
    async listTools(callOptions) {
      const response = await client.listTools(undefined, {
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      });
      return { tools: response.tools };
    },
    async listResources(callOptions) {
      try {
        const response = await client.listResources(undefined, {
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });
        return { resources: response.resources };
      } catch (error) {
        if (
          error instanceof McpError &&
          error.code === Number(ErrorCode.MethodNotFound)
        ) {
          return { resources: [] };
        }
        throw error;
      }
    },
    async callTool(params, callOptions) {
      const response = await client.callTool(
        {
          name: params.name,
          ...(params.arguments !== undefined
            ? { arguments: params.arguments }
            : {}),
        },
        undefined,
        {
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
          ...(callOptions?.timeoutMs !== undefined
            ? { timeout: callOptions.timeoutMs }
            : {}),
        },
      );
      return response as CallToolResult;
    },
    async readResource(params, callOptions) {
      return await client.readResource(
        { uri: params.uri },
        {
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
          ...(callOptions?.timeoutMs !== undefined
            ? { timeout: callOptions.timeoutMs }
            : {}),
        },
      );
    },
    async close() {
      await client.close();
    },
  };
}

export async function defaultCreateDownstreamClient(
  url: string,
  capabilities: ClientCapabilities,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<DownstreamMcpClient> {
  const client = new Client(
    { name: "ipab-daemon-session", version: "0.1.0" },
    { capabilities },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  });
  return wrapMcpClient(client);
}

export async function defaultCreateDownstreamClientFromChannel(
  endpoint: KernelChannelEndpoint,
  capabilities: ClientCapabilities,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<DownstreamMcpClient> {
  const client = new Client(
    { name: "ipab-daemon-session", version: "0.1.0" },
    { capabilities },
  );
  const transport = createKernelChannelTransport(endpoint);
  await client.connect(transport, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  });
  return wrapMcpClient(client);
}

function extractToolVisibility(tool: Tool): readonly string[] {
  if (isRecord(tool._meta) && isRecord(tool._meta.ui)) {
    const raw = tool._meta.ui.visibility;
    if (Array.isArray(raw)) {
      const strings = raw.filter((v): v is string => typeof v === "string");
      if (strings.length > 0) return strings;
    }
  }
  return ["model", "app"];
}

function toAppToolSpec(tool: Tool): AppToolSpec {
  const uiResourceUri = extractToolResourceUri(tool);
  return {
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: isRecord(tool.inputSchema)
      ? tool.inputSchema
      : { type: "object", properties: {} },
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    visibility: extractToolVisibility(tool),
    ...(uiResourceUri ? { uiResourceUri } : {}),
  };
}

function extractToolResourceUri(tool: Tool): string | null {
  if (!isRecord(tool._meta)) return null;
  if (
    isRecord(tool._meta.ui) &&
    typeof tool._meta.ui.resourceUri === "string" &&
    tool._meta.ui.resourceUri.startsWith("ui://")
  ) {
    return tool._meta.ui.resourceUri;
  }
  const legacy = tool._meta["ui/resourceUri"];
  if (typeof legacy === "string" && legacy.startsWith("ui://")) {
    return legacy;
  }
  return null;
}

const OFFLINE_CSP_KEYS = [
  "connectDomains",
  "resourceDomains",
  "frameDomains",
  "baseUriDomains",
] as const;

function validateOfflineViewMeta(
  sessionId: string,
  viewUri: string,
  meta: Record<string, unknown> | undefined,
): void {
  if (!meta || !isRecord(meta.ui)) return;
  const uiMeta = meta.ui;
  if (isRecord(uiMeta.csp)) {
    for (const key of OFFLINE_CSP_KEYS) {
      const domains = uiMeta.csp[key];
      if (Array.isArray(domains) && domains.length > 0) {
        throw new SessionRegistryError(
          "VIEW_CSP_UNSUPPORTED",
          `View "${viewUri}" declares non-empty CSP ${key} (${domains.map(String).join(", ")}), which is unsupported by the offline self-contained Session Shell. Use pure-text session_call instead.`,
          { sessionId, viewUri, field: `csp.${key}`, domains },
        );
      }
    }
  }
  if (isRecord(uiMeta.permissions)) {
    const enabledPermissions = Object.entries(uiMeta.permissions)
      .filter(([, val]) => val !== false && val !== null && val !== undefined)
      .map(([key]) => key);
    if (enabledPermissions.length > 0) {
      throw new SessionRegistryError(
        "VIEW_CSP_UNSUPPORTED",
        `View "${viewUri}" requests browser permissions (${enabledPermissions.join(", ")}), which are unsupported by the offline self-contained Session Shell. Use pure-text session_call instead.`,
        {
          sessionId,
          viewUri,
          field: "permissions",
          permissions: enabledPermissions,
        },
      );
    }
  }
  if (typeof uiMeta.domain === "string" && uiMeta.domain.trim().length > 0) {
    throw new SessionRegistryError(
      "VIEW_CSP_UNSUPPORTED",
      `View "${viewUri}" requires dedicated domain "${uiMeta.domain}", which is unsupported by the offline self-contained Session Shell. Use pure-text session_call instead.`,
      { sessionId, viewUri, field: "domain", domain: uiMeta.domain },
    );
  }
}

function inferReadOnly(
  tools: readonly AppToolSpec[],
  mode: SessionMode,
): boolean {
  if (mode === "exec") {
    return (
      tools.length > 0 &&
      tools.every((tool) => tool.annotations?.readOnlyHint === true)
    );
  }
  const hasWriteLifecycle = tools.some(
    (tool) =>
      tool.name === "save" ||
      tool.name === "checkpoint" ||
      tool.name === "finish",
  );
  if (hasWriteLifecycle) return false;
  const hasWritableHint = tools.some(
    (tool) => tool.annotations?.readOnlyHint === false,
  );
  if (hasWritableHint) return false;
  return tools.length > 0;
}

export function summarizeToolsForInline(
  tools: readonly AppToolSpec[],
): AppToolInlineSummary[] {
  const inlineFull = tools.length <= 8;
  return tools.map((tool) => {
    const props = isRecord(tool.inputSchema.properties)
      ? Object.keys(tool.inputSchema.properties)
      : [];
    return {
      name: tool.name,
      description: tool.description,
      ...(inlineFull
        ? { inputSchema: tool.inputSchema }
        : { parameters: props }),
    };
  });
}

function matchesJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return true;
  }
}

export function validateJsonSchema(
  schema: Record<string, unknown>,
  value: unknown,
  path = "$",
): { readonly valid: boolean; readonly errors: readonly string[] } {
  const errors: string[] = [];

  const check = (node: Record<string, unknown>, val: unknown, loc: string) => {
    if ("const" in node && JSON.stringify(val) !== JSON.stringify(node.const)) {
      errors.push(`${loc}: must equal ${JSON.stringify(node.const)}`);
      return;
    }

    if (Array.isArray(node.enum)) {
      const matched = node.enum.some(
        (candidate) => JSON.stringify(candidate) === JSON.stringify(val),
      );
      if (!matched) {
        errors.push(
          `${loc}: must be one of ${node.enum.map((e) => JSON.stringify(e)).join(", ")}`,
        );
        return;
      }
    }

    if (typeof node.type === "string") {
      if (!matchesJsonType(val, node.type)) {
        errors.push(`${loc}: expected type "${node.type}"`);
        return;
      }
    } else if (Array.isArray(node.type)) {
      const allowed = node.type.filter(
        (t): t is string => typeof t === "string",
      );
      if (allowed.length > 0 && !allowed.some((t) => matchesJsonType(val, t))) {
        errors.push(`${loc}: expected one of types ${allowed.join(", ")}`);
        return;
      }
    }

    if (typeof val === "string") {
      if (typeof node.minLength === "number" && val.length < node.minLength) {
        errors.push(`${loc}: string length must be >= ${node.minLength}`);
      }
      if (typeof node.maxLength === "number" && val.length > node.maxLength) {
        errors.push(`${loc}: string length must be <= ${node.maxLength}`);
      }
      if (typeof node.pattern === "string") {
        try {
          if (!new RegExp(node.pattern).test(val)) {
            errors.push(`${loc}: string must match pattern ${node.pattern}`);
          }
        } catch {
          // Ignore invalid regex in downstream schema.
        }
      }
    }

    if (typeof val === "number") {
      if (typeof node.minimum === "number" && val < node.minimum) {
        errors.push(`${loc}: must be >= ${node.minimum}`);
      }
      if (typeof node.maximum === "number" && val > node.maximum) {
        errors.push(`${loc}: must be <= ${node.maximum}`);
      }
      if (
        typeof node.exclusiveMinimum === "number" &&
        val <= node.exclusiveMinimum
      ) {
        errors.push(`${loc}: must be > ${node.exclusiveMinimum}`);
      }
      if (
        typeof node.exclusiveMaximum === "number" &&
        val >= node.exclusiveMaximum
      ) {
        errors.push(`${loc}: must be < ${node.exclusiveMaximum}`);
      }
    }

    if (Array.isArray(val)) {
      if (typeof node.minItems === "number" && val.length < node.minItems) {
        errors.push(`${loc}: array length must be >= ${node.minItems}`);
      }
      if (typeof node.maxItems === "number" && val.length > node.maxItems) {
        errors.push(`${loc}: array length must be <= ${node.maxItems}`);
      }
      if (isRecord(node.items)) {
        for (let i = 0; i < val.length; i++) {
          check(node.items, val[i], `${loc}[${i}]`);
        }
      }
    }

    if (isRecord(val)) {
      if (Array.isArray(node.required)) {
        for (const reqKey of node.required) {
          if (typeof reqKey === "string" && !Object.hasOwn(val, reqKey)) {
            errors.push(`${loc}: missing required property "${reqKey}"`);
          }
        }
      }
      const props = isRecord(node.properties) ? node.properties : undefined;
      for (const [k, propVal] of Object.entries(val)) {
        if (props && Object.hasOwn(props, k)) {
          const propSchema = props[k];
          if (isRecord(propSchema)) {
            check(propSchema, propVal, `${loc}.${k}`);
          }
        } else if (node.additionalProperties === false) {
          errors.push(`${loc}: unexpected property "${k}"`);
        } else if (isRecord(node.additionalProperties)) {
          check(node.additionalProperties, propVal, `${loc}.${k}`);
        }
      }
    }

    if (Array.isArray(node.allOf)) {
      for (const sub of node.allOf) {
        if (isRecord(sub)) check(sub, val, loc);
      }
    }
    if (Array.isArray(node.anyOf)) {
      const subSchemas = node.anyOf.filter(isRecord);
      if (
        subSchemas.length > 0 &&
        !subSchemas.some((sub) => validateJsonSchema(sub, val, loc).valid)
      ) {
        errors.push(`${loc}: value does not match any allowed schema in anyOf`);
      }
    }
    if (Array.isArray(node.oneOf)) {
      const subSchemas = node.oneOf.filter(isRecord);
      if (subSchemas.length > 0) {
        const matchCount = subSchemas.filter(
          (sub) => validateJsonSchema(sub, val, loc).valid,
        ).length;
        if (matchCount !== 1) {
          errors.push(
            `${loc}: value must match exactly one schema in oneOf (matched ${matchCount})`,
          );
        }
      }
    }
  };

  check(schema, value, path);
  return { valid: errors.length === 0, errors };
}

const MAX_HOST_RETENTION_TTL_MS = 604_800_000;

function hasRetentionControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function extractFallbackRetentionHeader(frame: unknown): {
  readonly kind: "lifecycle.retention.set" | "lifecycle.retention.release";
  readonly requestId: string;
} | null {
  if (!isRecord(frame)) return null;
  if (
    frame.version !== 1 ||
    (frame.kind !== "lifecycle.retention.set" &&
      frame.kind !== "lifecycle.retention.release")
  ) {
    return null;
  }
  if (
    typeof frame.requestId !== "string" ||
    frame.requestId.trim().length === 0 ||
    frame.requestId.length > IPAB_RETENTION_REQUEST_ID_MAX_CHARS ||
    hasRetentionControlChars(frame.requestId)
  ) {
    return null;
  }
  return {
    kind: frame.kind,
    requestId: frame.requestId,
  };
}

export function startInProcessManagedApp(
  runHost: SessionRunHost,
  prepared: PreparedRun,
  options: {
    readonly sessionId: string;
    readonly openBrowser?: boolean;
    readonly graceMs: number;
    readonly onDiagnostic: (text: string) => void;
    readonly extraChannels?: ReadonlyMap<string, KernelChannelHandler>;
    readonly retentionHandler?: ContextRetentionHandler;
    readonly spawnChild?: (
      command: string,
      args: readonly string[],
      spawnOptions: SpawnOptions,
    ) => ChildProcess;
  },
): ManagedDaemonApp {
  const spawnFn =
    options.spawnChild ??
    ((command: string, args: readonly string[], spawnOptions: SpawnOptions) =>
      spawn(command, [...args], spawnOptions));

  const appArgv = [...prepared.argv];

  let resolveReady!: (readyResult: ManagedAppReadyResult) => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  const ready = new Promise<ManagedAppReadyResult>((res, rej) => {
    resolveReady = (readyResult) => {
      if (!readySettled) {
        readySettled = true;
        res(readyResult);
      }
    };
    rejectReady = (err) => {
      if (!readySettled) {
        readySettled = true;
        rej(err);
      }
    };
  });
  ready.catch(() => {});

  let resolveExited!: (exit: ManagedDaemonAppExit) => void;
  const exited = new Promise<ManagedDaemonAppExit>((res) => {
    resolveExited = res;
  });

  const useContextServer = typeof runHost.attachContextServer === "function";
  let contextServer: ContextServer | undefined;
  let mcpChannelEndpoint: KernelChannelEndpoint | undefined;
  let childSupportsShutdownFrames = false;
  let openSessionActivated = false;
  let pendingShutdown:
    | {
        readonly requestId: string;
        readonly promise: Promise<ShutdownResponseFrame | null>;
        readonly settle: (response: ShutdownResponseFrame | null) => void;
      }
    | undefined;

  const ipcRequests = new Map<number, AbortController>();
  const ipcTasks = new Set<Promise<void>>();
  let logFailed = false;
  let executionLogs: ExecutionLogs | undefined;
  const earlyLogChunks: Array<{
    readonly stream: "stdout" | "stderr";
    readonly chunk: Buffer;
  }> = [];
  let earlyLogBytes = 0;
  const MAX_EARLY_LOG_BYTES = 256 * 1024;
  const logsReady: Promise<void> = prepared.logConfig.enabled
    ? ExecutionLogs.create(
        prepared.logConfig.stateDir,
        prepared.logConfig.runId,
      )
        .then((opened) => {
          executionLogs = opened;
          for (const pending of earlyLogChunks.splice(0)) {
            opened.enqueue(pending.stream, pending.chunk);
          }
          earlyLogBytes = 0;
        })
        .catch(() => {
          logFailed = true;
          earlyLogChunks.length = 0;
          earlyLogBytes = 0;
        })
    : Promise.resolve();
  const appendLogChunk = (
    stream: "stdout" | "stderr",
    chunk: Buffer,
    source?: Readable | null,
  ): void => {
    if (!prepared.logConfig.enabled || logFailed) return;
    if (executionLogs) {
      executionLogs.enqueue(stream, chunk, source);
      return;
    }
    if (earlyLogBytes + chunk.byteLength <= MAX_EARLY_LOG_BYTES) {
      earlyLogChunks.push({ stream, chunk });
      earlyLogBytes += chunk.byteLength;
    }
  };
  let child: ChildProcess | undefined;
  let ipcClosed = false;
  let fatalError: Error | undefined;
  let cancellation = 0;
  let killReason: string | undefined;
  let runCancelStarted = false;
  let finalizeStarted = false;
  let childExited = false;

  const sendIpcFrame = (
    frame:
      | Reply
      | ShutdownRequestFrame
      | ShutdownCancelFrame
      | RetentionResponseFrame,
    callback?: (error: Error | null) => void,
  ) => {
    if (child?.connected) {
      child.send(frame, (error) => {
        if (callback) {
          callback(error);
        } else if (error && !ipcClosed) {
          terminateChild(false, error);
        }
      });
    } else {
      callback?.(new HostError("IPAB child IPC channel is disconnected."));
    }
  };

  const requestFallbackShutdown = (
    params: ManagedDaemonAppShutdownParams,
  ): Promise<ShutdownResponseFrame | null> => {
    if (ipcClosed || !child?.connected || params.signal?.aborted) {
      return Promise.resolve(null);
    }
    if (pendingShutdown?.requestId === params.requestId) {
      return pendingShutdown.promise;
    }
    if (pendingShutdown) {
      pendingShutdown.settle(null);
    }
    const rawGraceMs = Number.isFinite(params.graceMs)
      ? Math.trunc(params.graceMs)
      : DEFAULT_SHUTDOWN_NEGOTIATION_TIMEOUT_MS;
    const graceMs = Math.min(
      IPAB_SHUTDOWN_GRACE_MAX_MS,
      Math.max(IPAB_SHUTDOWN_GRACE_MIN_MS, rawGraceMs),
    );
    const frame: ShutdownRequestFrame = {
      version: 1,
      kind: "lifecycle.shutdown.request",
      requestId: params.requestId,
      reason: params.reason,
      graceMs,
      requestedAt: params.requestedAt ?? new Date().toISOString(),
    };
    let settled = false;
    let onAbort: (() => void) | undefined;
    let resolvePromise!: (response: ShutdownResponseFrame | null) => void;
    const settle = (response: ShutdownResponseFrame | null) => {
      if (settled) return;
      settled = true;
      if (params.signal && onAbort) {
        params.signal.removeEventListener("abort", onAbort);
      }
      if (pendingShutdown?.requestId === params.requestId) {
        pendingShutdown = undefined;
      }
      resolvePromise(response);
    };
    const promise = new Promise<ShutdownResponseFrame | null>((resolve) => {
      resolvePromise = resolve;
    });
    pendingShutdown = {
      requestId: params.requestId,
      promise,
      settle,
    };
    if (params.signal) {
      onAbort = () => {
        cancelFallbackShutdown(params.requestId);
      };
      params.signal.addEventListener("abort", onAbort, { once: true });
    }
    sendIpcFrame(frame, (error) => {
      if (error) {
        settle(null);
      }
    });
    return promise;
  };

  const cancelFallbackShutdown = (requestId: string): void => {
    if (pendingShutdown?.requestId === requestId) {
      pendingShutdown.settle(null);
    }
    if (ipcClosed || !child?.connected) {
      return;
    }
    const cancelFrame: ShutdownCancelFrame = {
      version: 1,
      kind: "lifecycle.shutdown.cancel",
      requestId,
    };
    sendIpcFrame(cancelFrame, () => {});
  };

  const terminateChild = (cancel: boolean, error?: Error) => {
    if (cancel) {
      if (!cancellation) cancellation = 130;
    } else if (error) {
      fatalError ??= error;
    }
    if (error) {
      for (const req of ipcRequests.values()) req.abort(error);
    }
    // Never silently escalate to SIGKILL in graceful/termination paths;
    // only explicit managedApp.kill() invokes killProcessTree.
    if (
      child &&
      !childExited &&
      child.exitCode === null &&
      child.signalCode === null &&
      error
    ) {
      child.kill("SIGTERM");
    }
  };

  const reply = (frame: Reply) => {
    sendIpcFrame(frame);
  };

  const onMessage = (frame: unknown) => {
    // Intercept ShutdownResponseFrame BEFORE generic requestFrame() validation.
    if (isShutdownResponseFrame(frame)) {
      if (pendingShutdown && pendingShutdown.requestId === frame.requestId) {
        pendingShutdown.settle(frame);
      }
      return;
    }
    const retentionHeader = extractFallbackRetentionHeader(frame);
    if (retentionHeader) {
      const sendRetentionReply = (replyFrame: RetentionResponseFrame): void => {
        sendIpcFrame(replyFrame, () => {});
      };
      if (ipcClosed) {
        sendRetentionReply({
          version: 1,
          kind: "lifecycle.retention.response",
          requestId: retentionHeader.requestId,
          ok: false,
          code: "OPERATION_FAILED",
          error: "Context server is closed.",
        });
        return;
      }
      const handler = options.retentionHandler;
      if (!handler) {
        sendRetentionReply({
          version: 1,
          kind: "lifecycle.retention.response",
          requestId: retentionHeader.requestId,
          ok: false,
          code: "OPERATION_FAILED",
          error:
            "Background retention is not supported in this execution mode.",
        });
        return;
      }
      if (retentionHeader.kind === "lifecycle.retention.set") {
        if (!isRetentionSetFrame(frame, MAX_HOST_RETENTION_TTL_MS)) {
          sendRetentionReply({
            version: 1,
            kind: "lifecycle.retention.response",
            requestId: retentionHeader.requestId,
            ok: false,
            code: "VALIDATION_ERROR",
            error:
              "Invalid background retention request (reason or ttlMs out of bounds).",
          });
          return;
        }
        const controller = new AbortController();
        const task = Promise.resolve()
          .then(() =>
            handler.set(
              {
                reason: frame.reason,
                ...(frame.ttlMs !== undefined ? { ttlMs: frame.ttlMs } : {}),
              },
              controller.signal,
            ),
          )
          .then(
            (retention) => {
              if (ipcClosed) return;
              sendRetentionReply({
                version: 1,
                kind: "lifecycle.retention.response",
                requestId: retentionHeader.requestId,
                ok: true,
                retention,
              });
            },
            (error: unknown) => {
              if (ipcClosed) return;
              const code =
                error instanceof IpabAbiError
                  ? error.code
                  : error instanceof HostError
                    ? error.code
                    : "OPERATION_FAILED";
              sendRetentionReply({
                version: 1,
                kind: "lifecycle.retention.response",
                requestId: retentionHeader.requestId,
                ok: false,
                code,
                error: formatError(error),
              });
            },
          )
          .finally(() => {
            ipcTasks.delete(task);
          });
        ipcTasks.add(task);
        return;
      }
      if (!isRetentionReleaseFrame(frame)) {
        sendRetentionReply({
          version: 1,
          kind: "lifecycle.retention.response",
          requestId: retentionHeader.requestId,
          ok: false,
          code: "VALIDATION_ERROR",
          error: "Invalid background retention release request.",
        });
        return;
      }
      const controller = new AbortController();
      const task = Promise.resolve()
        .then(() => handler.release(controller.signal))
        .then(
          () => {
            if (ipcClosed) return;
            sendRetentionReply({
              version: 1,
              kind: "lifecycle.retention.response",
              requestId: retentionHeader.requestId,
              ok: true,
              retention: null,
            });
          },
          (error: unknown) => {
            if (ipcClosed) return;
            const code =
              error instanceof IpabAbiError
                ? error.code
                : error instanceof HostError
                  ? error.code
                  : "OPERATION_FAILED";
            sendRetentionReply({
              version: 1,
              kind: "lifecycle.retention.response",
              requestId: retentionHeader.requestId,
              ok: false,
              code,
              error: formatError(error),
            });
          },
        )
        .finally(() => {
          ipcTasks.delete(task);
        });
      ipcTasks.add(task);
      return;
    }
    if (!requestFrame(frame)) {
      terminateChild(false, new HostError("Invalid IPAB context frame."));
      return;
    }
    if (ipcClosed) {
      reply({
        version: 1,
        kind: "rpc.reply",
        id: frame.id,
        error: "Context server is closed.",
        errorCode: "OPERATION_FAILED",
      });
      return;
    }
    if (frame.operation === "cancel") {
      ipcRequests
        .get(Number(frame.args))
        ?.abort(new HostError("Context operation cancelled."));
      return;
    }
    if (ipcRequests.size >= 32 || ipcRequests.has(frame.id)) {
      terminateChild(
        false,
        new HostError("Context request capacity or identity violation."),
      );
      return;
    }
    if (frame.operation === "handshake" && isRecord(frame.args)) {
      const clientCaps = frame.args.clientCapabilities;
      childSupportsShutdownFrames =
        Array.isArray(clientCaps) &&
        clientCaps.some((cap) => cap === IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY);
    }
    const controller = new AbortController();
    ipcRequests.set(frame.id, controller);
    const task = runHost
      .runIpc(prepared.runId, frame.operation, frame.args, controller.signal)
      .then(
        (result) => {
          if (frame.operation === "beginOpenSession") {
            openSessionActivated = true;
          }
          let outResult = result;
          if (
            frame.operation === "handshake" &&
            isRecord(result) &&
            Array.isArray(result.capabilities)
          ) {
            const caps = [...(result.capabilities as unknown[])];
            if (!caps.includes(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY)) {
              caps.push(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY);
            }
            if (
              options.retentionHandler &&
              !caps.includes(IPAB_BACKGROUND_RETENTION_CAPABILITY)
            ) {
              caps.push(IPAB_BACKGROUND_RETENTION_CAPABILITY);
            }
            outResult = {
              ...result,
              capabilities: caps,
            };
          }
          reply({
            version: 1,
            kind: "rpc.reply",
            id: frame.id,
            result: outResult,
          });
        },
        (error: unknown) => {
          const errorCode =
            error instanceof IpabAbiError
              ? error.code
              : error instanceof HostError
                ? error.code
                : undefined;
          reply({
            version: 1,
            kind: "rpc.reply",
            id: frame.id,
            error: formatError(error),
            ...(errorCode ? { errorCode } : {}),
          });
        },
      )
      .finally(() => {
        ipcRequests.delete(frame.id);
        ipcTasks.delete(task);
      });
    ipcTasks.add(task);
  };

  const finalize = (
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ) => {
    if (finalizeStarted) return;
    finalizeStarted = true;
    childExited = true;
    pendingShutdown?.settle(null);
    if (spawnError) fatalError ??= spawnError;

    ipcClosed = true;
    child?.off("message", onMessage);
    const drainError = new HostError(
      cancellation ? "Session app cancelled." : "Session app finished.",
      cancellation || 1,
      cancellation ? "CANCELLED" : "CLOSED",
      "execution",
    );
    for (const req of ipcRequests.values()) req.abort(drainError);

    if (!readySettled) {
      if (
        useContextServer &&
        !spawnError &&
        !fatalError &&
        (prepared.origin === "exec" || (code === 0 && !signal))
      ) {
        resolveReady({ kind: "exited", code, signal });
      } else {
        rejectReady(
          spawnError ??
            fatalError ??
            new HostError(
              `App exited before opening ${IPAB_MCP_CHANNEL_NAME} channel (code=${String(code)}, signal=${String(signal)}).`,
              code ?? 1,
              "APP_EXITED_EARLY",
              "execution",
            ),
        );
      }
    }

    void (async () => {
      await logsReady;
      if (executionLogs) {
        await executionLogs.close().catch(() => {
          logFailed = true;
        });
      }
      if (contextServer) {
        await contextServer.close().catch(() => {});
      }
      await Promise.allSettled([...ipcTasks]);
      let exitCode = code ?? (cancellation || (signal ? 143 : 1));
      let outputCid: string | null = null;
      let runCancelled = cancellation !== 0;
      let runErrorMessage: string | null = fatalError
        ? formatError(fatalError)
        : null;
      try {
        if (cancellation) {
          runCancelStarted = true;
          const cancelled = await runHost.cancelRun(prepared.runId, {
            exitCode: cancellation,
            reason:
              killReason ??
              (fatalError ? formatError(fatalError) : "Session cancelled."),
          });
          exitCode = cancelled.exitCode;
          outputCid = null;
          runCancelled = true;
          runErrorMessage = cancelled.record.error?.message ?? runErrorMessage;
        } else {
          const finished = await runHost.finishRun(prepared.runId, {
            code,
            signal,
            ...(fatalError ? { fatalError: formatError(fatalError) } : {}),
            ...(prepared.logConfig.enabled
              ? { logComplete: !(logFailed || executionLogs?.failed) }
              : {}),
          });
          exitCode = finished.exitCode;
          outputCid = finished.record.outputCid ?? null;
          if (finished.record.status === "cancelled") {
            runCancelled = true;
          }
          runErrorMessage = finished.record.error?.message ?? runErrorMessage;
        }
      } catch (finishError) {
        options.onDiagnostic(
          `[session][${options.sessionId}] Failed to finalize run ${prepared.runId}: ${formatError(finishError)}`,
        );
      }
      resolveExited({
        code,
        signal,
        exitCode,
        cancelled: runCancelled,
        outputCid,
        error: runErrorMessage,
      });
    })();
  };

  try {
    child = spawnFn(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/child.js", import.meta.url)),
        prepared.entryPath,
        ...appArgv,
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: { ...process.env },
        serialization: "advanced",
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
      },
    );
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    finalize(null, null, err);
    return {
      pid: null,
      ready,
      exited,
      close: async () => {
        await exited;
      },
    };
  }

  if (useContextServer) {
    const channels = new Map<string, KernelChannelHandler>([
      [
        IPAB_MCP_CHANNEL_NAME,
        {
          onOpen(endpoint, ctx) {
            mcpChannelEndpoint = endpoint;
            resolveReady({
              kind: "channel",
              endpoint,
              ...(ctx.metadata !== undefined ? { metadata: ctx.metadata } : {}),
            });
          },
        },
      ],
    ]);
    if (options.extraChannels) {
      for (const [channelName, channelHandler] of options.extraChannels) {
        if (!channels.has(channelName)) {
          channels.set(channelName, channelHandler);
        }
      }
    }
    try {
      contextServer = runHost.attachContextServer!(prepared.runId, child, {
        sessionId: options.sessionId,
        fatal: (error) => {
          terminateChild(false, error);
        },
        channels,
        ...(options.retentionHandler
          ? { retentionHandler: options.retentionHandler }
          : {}),
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      terminateChild(false, err);
      finalize(null, null, err);
      return {
        pid: child.pid ?? null,
        ready,
        exited,
        close: async () => {
          await exited;
        },
      };
    }

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      appendLogChunk("stdout", chunk, child.stdout);
      const text = chunk.toString("utf8").trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) {
            options.onDiagnostic(
              `[session][${options.sessionId}][stdout] ${trimmed}`,
            );
          }
        }
      }
    });
  } else {
    child.on("message", onMessage);

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      appendLogChunk("stdout", chunk, child.stdout);
      const text = chunk.toString("utf8").trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) {
            options.onDiagnostic(
              `[session][${options.sessionId}][stdout] ${trimmed}`,
            );
          }
        }
      }
    });
  }

  child.stderr?.on("data", (rawChunk: Buffer | string) => {
    const chunk =
      typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
    appendLogChunk("stderr", chunk, child.stderr);
    const text = chunk.toString("utf8");
    const trimmed = text.trim();
    if (trimmed) {
      options.onDiagnostic(`[session][${options.sessionId}] ${trimmed}`);
    }
  });

  child.once("disconnect", () => {
    pendingShutdown?.settle(null);
  });
  child.once("error", (error) => {
    finalize(null, null, error);
  });
  child.once("close", (code, signal) => {
    finalize(code, signal);
  });

  return {
    pid: child.pid ?? null,
    ready,
    exited,
    get supportsShutdownNegotiation(): boolean {
      return contextServer
        ? contextServer.supportsShutdownNegotiation
        : childSupportsShutdownFrames;
    },
    get hasActivatedOpenSession(): boolean {
      return contextServer
        ? contextServer.hasActivatedOpenSession
        : openSessionActivated;
    },
    requestShutdown(params) {
      if (contextServer) {
        return contextServer.requestShutdown(params);
      }
      return requestFallbackShutdown(params);
    },
    cancelShutdown(requestId) {
      if (contextServer) {
        contextServer.cancelShutdown(requestId);
        return;
      }
      cancelFallbackShutdown(requestId);
    },
    async fallbackCloseChannel(reason = "graceful_shutdown_fallback") {
      if (mcpChannelEndpoint && !mcpChannelEndpoint.closed) {
        await mcpChannelEndpoint.close(reason).catch(() => {});
      }
    },
    async close(closeOptions) {
      const cancel = closeOptions?.cancel ?? false;
      const reason = closeOptions?.reason
        ? new HostError(
            closeOptions.reason,
            cancel ? 130 : 0,
            cancel ? "CANCELLED" : "CLOSED",
            "execution",
          )
        : undefined;
      terminateChild(cancel, cancel ? reason : undefined);
      await exited;
    },
    async kill(reasonText?: string) {
      cancellation = 137;
      killReason = reasonText ?? "Killed by user.";
      pendingShutdown?.settle(null);
      const err = new HostError(killReason, 137, "CANCELLED", "execution");
      for (const req of ipcRequests.values()) req.abort(err);
      if (!childExited) {
        if (child.pid !== undefined) {
          await killProcessTreeAsync(child.pid, child);
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }
      }
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1000);
          t.unref();
        }),
      ]);
    },
    didCancelRun() {
      return runCancelStarted;
    },
  };
}

export class SessionRegistry implements EmbedRegistryHost {
  readonly maxSessions: number;
  readonly embedManager: EmbedSessionManager;
  private readonly stateDir: string;
  private readonly startupTimeoutMs: number;
  private readonly downstreamTimeoutMs: number;
  private readonly shutdownNegotiationTimeoutMs: number;
  private readonly graceMs: number;
  private readonly idleTimeoutMs: number;
  private readonly defaultViewportIdleTtlMs: number;
  private readonly launchAttachGraceMs: number;
  private readonly getSessionPolicyConfigFn:
    (() => SessionPolicyConfig) | undefined;
  private readonly memorySampler: ProcessMemorySampler;
  private readonly nowFn: () => number;
  private readonly isConfiguredConsoleAppFn:
    ((appCid: string) => boolean) | undefined;
  private readonly enableBackgroundTimers: boolean;
  private readonly runHost: SessionRunHost | undefined;
  private readonly resolveTarget: (input: string) => Promise<string>;
  private readonly startManagedAppFn:
    | ((
        prepared: PreparedRun,
        options: {
          readonly sessionId: string;
          readonly openBrowser?: boolean;
          readonly graceMs: number;
          readonly onDiagnostic: (text: string) => void;
          readonly retentionHandler?: ContextRetentionHandler;
        },
      ) => ManagedDaemonApp)
    | undefined;
  private readonly createDownstreamClientFn: (
    url: string,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  private readonly createDownstreamClientFromChannelFn: (
    endpoint: KernelChannelEndpoint,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly killProcessTreeFn: (
    pid: number,
    child?: Pick<ChildProcess, "kill">,
  ) => KillProcessTreeResult | Promise<KillProcessTreeResult>;
  private readonly onDiagnostic: (text: string) => void;
  private readonly getDaemonPortFn: (() => number | null) | undefined;
  private readonly openBrowserUrlFn: ((url: string) => void) | undefined;
  private readonly getRunRecord:
    ((runId: string) => RunRecord | undefined) | undefined;
  private readonly getPendingDraftFn: SessionRegistryOptions["getPendingDraft"];
  private readonly maxPersistedTerminalSessions: number;
  private readonly maxPersistedSessionsBytes: number;
  private readonly getMaxEmbedsPerParentFn: (() => number) | undefined;
  private readonly hasExplicitMaxEmbedsPerParent: boolean;
  private readonly getConfiguredConsoleCidFn: (() => string | null) | undefined;
  private readonly isRunEmbedCapableFn: SessionRegistryOptions["isRunEmbedCapable"];
  private readonly resolveScopedTarget: SessionRegistryOptions["resolveScopedTarget"];
  readonly retainEmbedSave?: NonNullable<EmbedRegistryHost["retainEmbedSave"]>;
  readonly beginEmbedSave?: (child: string) => void;
  readonly staticContentRegistry: SessionStaticContentRegistry;
  private readonly onSessionScopeReleased:
    ((sessionId: string, runId: string | null) => void) | undefined;
  private readonly sessionDisposedListeners = new Set<
    (sessionId: string) => void
  >();
  private readonly pendingEmbedCleanups = new Set<Promise<void>>();
  private readonly maxInlineAssetViewBytes: number;
  private readonly maxInlineAssetTotalBytes: number;
  private shuttingDown = false;
  private disposed = false;
  private shutdownCompleted = false;
  private inFlightShutdown: Promise<DaemonShutdownResult> | undefined;

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  private trackEmbedCleanup(task: Promise<void>): Promise<void> {
    const tracked = task
      .catch(() => {})
      .finally(() => {
        this.pendingEmbedCleanups.delete(tracked);
      });
    this.pendingEmbedCleanups.add(tracked);
    return tracked;
  }

  async drainPendingEmbedCleanups(): Promise<void> {
    while (this.pendingEmbedCleanups.size > 0) {
      await Promise.allSettled([...this.pendingEmbedCleanups]);
    }
    await this.embedManager.drainPendingCleanups();
  }

  private readonly sessions = new Map<string, InternalSession>();
  private readonly inFlightOpenByKey = new Map<
    string,
    {
      readonly promise: Promise<{
        readonly session: SessionSummary;
        readonly tools: AppToolInlineSummary[];
        readonly views: readonly AppViewSpec[];
        readonly reused: boolean;
      }>;
      readonly ownerSessionId: string | null;
      readonly attachWaiter?: (signal?: AbortSignal) => void;
    }
  >();
  private readonly inFlightSingletonByCid = new Map<
    string,
    {
      readonly promise: Promise<{
        readonly session: SessionSummary;
        readonly tools: AppToolInlineSummary[];
        readonly views: readonly AppViewSpec[];
      }>;
      readonly argv: readonly string[];
    }
  >();
  private pendingNormalSessionStarts = 0;
  private pendingConsoleReservedStart = false;
  private budgetPressureState: MemoryPressureState = "normal";
  private hostPressureState: MemoryPressureState = "normal";
  private combinedPressureState: MemoryPressureState = "normal";
  private lastMemoryReclaimAtMs: number | null = null;
  private memoryPressureCycleRunning = false;
  private lastMemoryBatch: MemorySnapshotBatch | null = null;
  private readonly recentReclaims: ReclaimEventRecord[] = [];
  private viewportSweepTimer?: NodeJS.Timeout | undefined;
  private memoryMonitorTimer?: NodeJS.Timeout | undefined;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: SessionRegistryOptions) {
    this.stateDir = options.stateDir;
    this.getRunRecord = options.getRunRecord;
    this.getPendingDraftFn = options.getPendingDraft;
    const rawMaxTerminal = options.maxPersistedTerminalSessions ?? 200;
    this.maxPersistedTerminalSessions =
      Number.isFinite(rawMaxTerminal) && rawMaxTerminal >= 0
        ? Math.floor(rawMaxTerminal)
        : 200;
    const rawMaxBytes = options.maxPersistedSessionsBytes ?? 1_536 * 1024;
    this.maxPersistedSessionsBytes =
      Number.isFinite(rawMaxBytes) && rawMaxBytes >= 1024
        ? Math.floor(rawMaxBytes)
        : 1_536 * 1024;
    const rawMaxInlineView =
      options.maxInlineAssetViewBytes ?? DEFAULT_MAX_INLINE_ASSET_VIEW_BYTES;
    this.maxInlineAssetViewBytes =
      Number.isFinite(rawMaxInlineView) && rawMaxInlineView >= 1
        ? Math.floor(rawMaxInlineView)
        : DEFAULT_MAX_INLINE_ASSET_VIEW_BYTES;
    const rawMaxInlineTotal =
      options.maxInlineAssetTotalBytes ?? DEFAULT_MAX_INLINE_ASSET_TOTAL_BYTES;
    this.maxInlineAssetTotalBytes =
      Number.isFinite(rawMaxInlineTotal) && rawMaxInlineTotal >= 1
        ? Math.floor(rawMaxInlineTotal)
        : DEFAULT_MAX_INLINE_ASSET_TOTAL_BYTES;
    const env = options.env ?? process.env;
    this.maxSessions = parseMaxSessions(options.maxSessions, env);
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.downstreamTimeoutMs =
      options.downstreamTimeoutMs ?? DEFAULT_DOWNSTREAM_TIMEOUT_MS;
    this.shutdownNegotiationTimeoutMs =
      options.shutdownNegotiationTimeoutMs ??
      DEFAULT_SHUTDOWN_NEGOTIATION_TIMEOUT_MS;
    this.graceMs = options.graceMs ?? DEFAULT_CLOSE_GRACE_MS;
    this.idleTimeoutMs = parseIdleTimeoutMs(options.idleTimeoutMs, env);
    const rawViewportTtl = options.viewportIdleTtlMs;
    this.defaultViewportIdleTtlMs =
      rawViewportTtl !== undefined &&
      Number.isSafeInteger(rawViewportTtl) &&
      rawViewportTtl >= 0
        ? rawViewportTtl
        : DEFAULT_VIEWPORT_IDLE_TTL_MS;
    const rawLaunchGrace = options.launchAttachGraceMs;
    this.launchAttachGraceMs =
      rawLaunchGrace !== undefined &&
      Number.isSafeInteger(rawLaunchGrace) &&
      rawLaunchGrace >= 0
        ? rawLaunchGrace
        : DEFAULT_LAUNCH_ATTACH_GRACE_MS;
    this.getSessionPolicyConfigFn = options.getSessionPolicyConfig;
    this.nowFn = options.now ?? (() => Date.now());
    this.memorySampler =
      options.memorySampler ??
      createPlatformProcessMemorySampler({ now: this.nowFn });
    this.isConfiguredConsoleAppFn = options.isConfiguredConsoleApp;
    this.enableBackgroundTimers =
      options.enableBackgroundTimers ??
      options.memoryMonitor ??
      env.VITEST !== "true";
    this.runHost = options.runHost;
    this.resolveTarget = options.resolveTarget ?? resolveLocalPathIfPresent;
    this.startManagedAppFn = options.startManagedApp;
    this.createDownstreamClientFn =
      options.createDownstreamClient ?? defaultCreateDownstreamClient;
    this.createDownstreamClientFromChannelFn =
      options.createDownstreamClientFromChannel ??
      defaultCreateDownstreamClientFromChannel;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.killProcessTreeFn = options.killProcessTree ?? killProcessTreeAsync;
    this.onDiagnostic = options.onDiagnostic ?? (() => {});
    this.getDaemonPortFn = options.getDaemonPort;
    this.openBrowserUrlFn = options.openBrowserUrl;
    this.getMaxEmbedsPerParentFn = options.getMaxEmbedsPerParent;
    this.hasExplicitMaxEmbedsPerParent =
      options.embedLimits?.maxEmbedsPerParent !== undefined;
    this.getConfiguredConsoleCidFn = options.getConfiguredConsoleCid;
    this.isRunEmbedCapableFn = options.isRunEmbedCapable;
    this.resolveScopedTarget = options.resolveScopedTarget;
    if (options.retainEmbedSave) this.retainEmbedSave = options.retainEmbedSave;
    if (options.beginEmbedSave) this.beginEmbedSave = options.beginEmbedSave;
    this.onSessionScopeReleased = options.onSessionScopeReleased;
    this.embedManager = new EmbedSessionManager(this, options.embedLimits);
    this.staticContentRegistry = new SessionStaticContentRegistry({
      onSessionGrantChanged: (sessionId) => {
        this.revokeViewGrants(sessionId);
      },
    });
    if (this.enableBackgroundTimers) {
      this.startBackgroundTimers();
    }
  }

  private nowMs(): number {
    return this.nowFn();
  }

  private getPolicyConfig(): SessionPolicyConfig {
    if (this.getSessionPolicyConfigFn) {
      return this.getSessionPolicyConfigFn();
    }
    return {
      ...DEFAULT_SESSION_POLICY_CONFIG,
      maxManaged: this.maxSessions,
      idleTimeoutMs: this.idleTimeoutMs,
      viewportIdleTtlMs: this.defaultViewportIdleTtlMs,
    };
  }

  getMaxSessions(): number {
    return this.getPolicyConfig().maxManaged;
  }

  private getIdleTimeoutMs(): number {
    return this.getPolicyConfig().idleTimeoutMs;
  }

  private getViewportIdleTtlMs(): number {
    return this.getPolicyConfig().viewportIdleTtlMs;
  }

  private shouldRunMemoryMonitor(): boolean {
    return (
      this.enableBackgroundTimers &&
      !this.disposed &&
      !this.shuttingDown &&
      this.getPolicyConfig().memorySampleIntervalMs > 0
    );
  }

  private ensureMemoryMonitorArmed(): void {
    if (
      !this.disposed &&
      !this.shuttingDown &&
      this.memoryMonitorTimer === undefined &&
      !this.memoryPressureCycleRunning &&
      this.shouldRunMemoryMonitor()
    ) {
      this.scheduleNextMemoryMonitorTick();
    }
  }

  private ensureViewportSweepTimer(): void {
    if (this.disposed || this.shuttingDown) return;
    if (this.viewportSweepTimer !== undefined) return;
    this.viewportSweepTimer = setInterval(() => {
      if (this.disposed || this.shuttingDown) return;
      const result = this.pruneStaleViewportAttachments();
      if (result.changed) {
        void this.persist();
      }
      this.ensureMemoryMonitorArmed();
    }, DEFAULT_VIEWPORT_SWEEP_INTERVAL_MS);
    this.viewportSweepTimer.unref();
  }

  private startBackgroundTimers(): void {
    if (this.disposed || this.shuttingDown) return;
    this.stopBackgroundTimers();
    this.ensureViewportSweepTimer();
    this.scheduleNextMemoryMonitorTick();
  }

  private scheduleNextMemoryMonitorTick(): void {
    if (this.memoryMonitorTimer !== undefined) {
      clearTimeout(this.memoryMonitorTimer);
      this.memoryMonitorTimer = undefined;
    }
    if (this.disposed || this.shuttingDown || !this.shouldRunMemoryMonitor()) {
      return;
    }
    const policy = this.getPolicyConfig();
    const intervalMs = policy.memorySampleIntervalMs;
    if (intervalMs <= 0) return;
    this.memoryMonitorTimer = setTimeout(() => {
      this.memoryMonitorTimer = undefined;
      if (this.disposed || this.shuttingDown) return;
      const latestPolicy = this.getPolicyConfig();
      const triggersEnabled =
        latestPolicy.memoryLimitMb !== null ||
        latestPolicy.memoryPressureHighPercent !== null;
      const hasLiveDaemonSession = [...this.sessions.values()].some(
        (s) => s.origin === "daemon" && !isSessionTerminal(s.status),
      );
      if (triggersEnabled && hasLiveDaemonSession) {
        void this.evaluateMemoryPressure()
          .catch((cause: unknown) => {
            this.onDiagnostic(
              `[session] Memory pressure cycle failed: ${formatError(cause)}`,
            );
          })
          .finally(() => {
            this.scheduleNextMemoryMonitorTick();
          });
      } else {
        this.scheduleNextMemoryMonitorTick();
      }
    }, intervalMs);
    this.memoryMonitorTimer.unref();
  }

  private stopBackgroundTimers(): void {
    if (this.viewportSweepTimer !== undefined) {
      clearInterval(this.viewportSweepTimer);
      this.viewportSweepTimer = undefined;
    }
    if (this.memoryMonitorTimer !== undefined) {
      clearTimeout(this.memoryMonitorTimer);
      this.memoryMonitorTimer = undefined;
    }
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    this.disposed = true;
    this.stopBackgroundTimers();
    for (const session of this.sessions.values()) {
      this.clearIdleTimer(session);
      this.clearRetentionTimer(session);
      this.clearEphemeralGraceTimer(session);
    }
  }

  /** Restore observations without inferring an App crash from lost control. */
  async init(): Promise<void> {
    let raw: unknown;
    try {
      raw = await readPrivate<unknown>(
        join(this.stateDir, "swarm-daemon"),
        SESSIONS_PERSIST_FILE,
      );
    } catch (cause) {
      this.onDiagnostic(
        `[session] Cannot restore sessions: ${formatError(cause)}`,
      );
      if (cause instanceof SyntaxError) {
        throw new SessionRegistryError(
          "INVALID_SESSION_STATE",
          `Invalid persisted session state JSON: ${cause.message}`,
        );
      }
      throw cause;
    }
    if (raw === undefined) return;
    if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.sessions)) {
      throw new SessionRegistryError(
        "INVALID_SESSION_STATE",
        "Invalid or unsupported persisted session state.",
      );
    }
    const now = new Date().toISOString();
    let changed = false;
    const loadedSessions = new Map<string, InternalSession>();

    for (const item of raw.sessions) {
      if (
        !isRecord(item) ||
        typeof item.sessionId !== "string" ||
        item.sessionId.trim().length === 0 ||
        !isSessionStatus(item.status) ||
        (item.reason !== undefined && !isStatusReason(item.reason)) ||
        (item.runId !== undefined &&
          item.runId !== null &&
          typeof item.runId !== "string")
      ) {
        throw new SessionRegistryError(
          "INVALID_SESSION_STATE",
          "Invalid persisted session status or reason.",
        );
      }
      const canonicalId = item.sessionId.trim();
      const rawRunId =
        typeof item.runId === "string" && item.runId.trim().length > 0
          ? item.runId.trim()
          : null;
      const mode: SessionMode = item.mode === "exec" ? "exec" : "open";
      const origin: SessionOrigin = item.origin === "cli" ? "cli" : "daemon";
      const persistedStatus = item.status;

      const pid = typeof item.pid === "number" ? item.pid : null;
      const alive = pid !== null && this.isProcessAlive(pid);

      let nextStatus: SessionStatus = persistedStatus;
      let errorMsg: string | null =
        typeof item.error === "string" ? item.error : null;
      let reason = isStatusReason(item.reason) ? item.reason : undefined;
      let recordChanged = false;
      const run = rawRunId ? this.getRunRecord?.(rawRunId) : undefined;
      const shutdownIntent = reason?.code === "daemon_shutdown";
      if (run && !isSessionTerminal(persistedStatus)) {
        const externalInterrupt =
          run.appExitCode === 3221225786 || run.appExitCode === -1073741510;
        nextStatus = externalInterrupt
          ? "interrupted"
          : run.status === "failed"
            ? "crashed"
            : "finished";
        reason = {
          code: externalInterrupt
            ? "external_interrupt"
            : run.status === "succeeded"
              ? "completed"
              : run.status === "cancelled"
                ? "user_cancelled"
                : "app_error",
          source: "startup_probe",
          observedAt: now,
          exitCode: run.appExitCode,
        };
        if (
          run.status === "cancelled" &&
          (shutdownIntent || run.error?.message === "Daemon shutting down.")
        ) {
          reason = { ...reason, code: "daemon_shutdown" };
        }
        errorMsg =
          run.status === "failed" || externalInterrupt
            ? (run.error?.message ?? errorMsg)
            : null;
        recordChanged = true;
        changed = true;
      } else if (!isSessionTerminal(persistedStatus)) {
        nextStatus = alive ? "disconnected" : "interrupted";
        reason = {
          code:
            reason?.code === "daemon_shutdown"
              ? "daemon_shutdown"
              : alive
                ? "daemon_restart_lost_ipc"
                : "daemon_restart_lost_process",
          source: "startup_probe",
          observedAt: now,
        };
        errorMsg = alive
          ? "Session control was lost after daemon restart; the process may still be running."
          : "Session was interrupted before its exit could be confirmed.";
        recordChanged = true;
        changed = true;
      }

      const checkpoints: SessionCheckpoint[] = Array.isArray(item.checkpoints)
        ? item.checkpoints
            .filter(isRecord)
            .filter(
              (cp) =>
                typeof cp.bundleCid === "string" &&
                typeof cp.revision === "number",
            )
            .map((cp) => ({
              bundleCid: cp.bundleCid as string,
              revision: cp.revision as number,
              createdAt: typeof cp.createdAt === "string" ? cp.createdAt : now,
            }))
        : [];

      const openedAt = typeof item.openedAt === "string" ? item.openedAt : now;
      const sourceUpdatedAt =
        typeof item.updatedAt === "string" ? item.updatedAt : now;

      const targetValue = typeof item.target === "string" ? item.target : null;
      const bundleCidValue =
        typeof item.bundleCid === "string" ? item.bundleCid : null;
      const appCidValue = typeof item.appCid === "string" ? item.appCid : null;
      const restoredPendingDraft =
        mode === "open"
          ? (this.getPendingDraftFn?.({
              target: targetValue,
              bundleCid: bundleCidValue,
              appCid: appCidValue,
            }) ?? null)
          : null;

      const session: InternalSession = {
        sessionId: canonicalId,
        uiToken: randomBytes(32).toString("hex"),
        mode,
        origin,
        status: nextStatus,
        ...(reason ? { reason } : {}),
        endedAt: isSessionTerminal(nextStatus)
          ? typeof item.endedAt === "string"
            ? item.endedAt
            : (run?.endedAt ?? now)
          : null,
        ...(typeof item.saved === "boolean" ? { saved: item.saved } : {}),
        ...(typeof item.outputCid === "string"
          ? { outputCid: item.outputCid }
          : run?.outputCid
            ? { outputCid: run.outputCid }
            : {}),
        target: targetValue,
        swarm: null,
        bundleCid: bundleCidValue,
        appCid: appCidValue,
        assetsBundleCids: [],
        primaryAssetsBundleCid: null,
        resolvedAssetBundles: new Map(),
        inlineAssetViews: new Map(),
        assetsBundleResolvedRoots: new Set(),
        invalidAssetRootViewUris: new Set(),
        assetsBundleResolvedForAppCid: null,
        runId: rawRunId,
        readOnly: typeof item.readOnly === "boolean" ? item.readOnly : false,
        webUrl: typeof item.webUrl === "string" ? item.webUrl : null,
        mcpUrl: typeof item.mcpUrl === "string" ? item.mcpUrl : null,
        viewUri: typeof item.viewUri === "string" ? item.viewUri : null,
        pid,
        revision: typeof item.revision === "number" ? item.revision : null,
        checkpoints,
        openedAt,
        updatedAt: recordChanged ? now : sourceUpdatedAt,
        error: errorMsg,
        allTools: [],
        views: [],
        declaredResources: new Set<string>(),
        supportsOpenSave: mode === "open",
        toolsLoaded: false,
        attachedViewports: new Map<string, number>(),
        attachedBrowserClients: new Set<string>(),
        embeddedViewports: new Map<string, EmbedAttachment>(),
        childEmbedIds: new Set<string>(),
        ephemeralLifecycle: { kind: "managed" },
        openedAtMs: Number.isFinite(Date.parse(openedAt))
          ? Date.parse(openedAt)
          : this.nowMs(),
        hasEverAttachedClient: false,
        lastActivityAt: this.nowMs(),
        detachedAt: null,
        backgroundRetention: null,
        lifecycleEpoch: 0,
        userCloseRequested: false,
        lastUserCloseEpoch: -1,
        userCloseInFlightCount: 0,
        reclaimInProgress: false,
        usedConsoleReservedSlot: false,
        lastMemorySample: null,
        pendingKillReasonCode: null,
        pendingKillError: null,
        confirmedCid: bundleCidValue,
        dirty: false,
        pendingDraft: restoredPendingDraft,
        cliCapabilities: new Set<string>(),
        cliAckWaiters: [],
        cliCloseWaiters: [],
        reuseKey: null,
        targetBaseCid: null,
        eventSeq: 0,
        eventListeners: new Set(),
        exitCode: nextStatus === "crashed" ? 1 : null,
        exitWaiters: new Set(),
      };

      loadedSessions.set(canonicalId, session);
    }

    if (changed) {
      const payload = this.buildPersistedPayload(loadedSessions.values());
      try {
        await writePrivate(
          join(this.stateDir, "swarm-daemon"),
          SESSIONS_PERSIST_FILE,
          payload,
        );
      } catch (cause) {
        this.onDiagnostic(
          `[session] Failed to persist updated sessions.json: ${formatError(cause)}`,
        );
        throw new SessionRegistryError(
          "INVALID_SESSION_STATE",
          `Failed to persist updated session state: ${formatError(cause)}`,
        );
      }
    }

    this.sessions.clear();
    for (const [id, session] of loadedSessions) {
      this.sessions.set(id, session);
    }
  }

  private buildPersistedPayload(
    sessions: Iterable<InternalSession>,
  ): PersistedSessionsFile {
    const active: InternalSession[] = [];
    const terminal: InternalSession[] = [];
    for (const s of sessions) {
      if (isSessionTerminal(s.status)) {
        terminal.push(s);
      } else {
        active.push(s);
      }
    }
    const sortKey = (s: InternalSession): string => s.endedAt ?? s.updatedAt;
    terminal.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
    const keptTerminal = terminal.slice(0, this.maxPersistedTerminalSessions);

    const toRecord = (s: InternalSession): PersistedSessionRecord => ({
      sessionId: s.sessionId,
      mode: s.mode,
      origin: s.origin,
      status: s.status,
      target: s.target,
      bundleCid: s.bundleCid,
      appCid: s.appCid,
      runId: s.runId,
      readOnly: s.readOnly,
      webUrl: s.webUrl,
      mcpUrl: s.mcpUrl,
      viewUri: s.viewUri,
      pid: s.pid,
      revision: s.revision,
      checkpoints: s.checkpoints.slice(-50),
      openedAt: s.openedAt,
      updatedAt: s.updatedAt,
      ...(s.error !== undefined ? { error: s.error } : {}),
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
      ...(s.saved !== undefined ? { saved: s.saved } : {}),
      ...(s.outputCid !== undefined ? { outputCid: s.outputCid } : {}),
    });

    const activeRecords = active.map(toRecord);
    const terminalRecords = keptTerminal.map(toRecord);

    // Guarantee serialized sessions.json stays strictly below readPrivate's 2 MiB limit.
    let payload: PersistedSessionsFile = {
      v: 1,
      sessions: [...activeRecords, ...terminalRecords],
    };
    while (
      terminalRecords.length > 0 &&
      Buffer.byteLength(JSON.stringify(payload), "utf8") >
        this.maxPersistedSessionsBytes
    ) {
      terminalRecords.pop();
      payload = {
        v: 1,
        sessions: [...activeRecords, ...terminalRecords],
      };
    }
    return payload;
  }

  private pruneExcessTerminalSessions(): void {
    const terminal: InternalSession[] = [];
    for (const s of this.sessions.values()) {
      if (isSessionTerminal(s.status)) {
        terminal.push(s);
      }
    }
    if (terminal.length <= this.maxPersistedTerminalSessions) return;
    const sortKey = (s: InternalSession): string => s.endedAt ?? s.updatedAt;
    terminal.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
    for (const stale of terminal.slice(this.maxPersistedTerminalSessions)) {
      this.sessions.delete(stale.sessionId);
    }
  }

  private persist(): Promise<void> {
    this.pruneExcessTerminalSessions();
    const payload = this.buildPersistedPayload(this.sessions.values());
    this.persistChain = this.persistChain
      .then(() =>
        writePrivate(
          join(this.stateDir, "swarm-daemon"),
          SESSIONS_PERSIST_FILE,
          payload,
        ),
      )
      .catch((cause: unknown) => {
        this.onDiagnostic(
          `[session] Failed to persist sessions.json: ${formatError(cause)}`,
        );
      });
    return this.persistChain;
  }

  resolveSessionId(id: string): string | null {
    if (this.sessions.has(id)) return id;
    for (const s of this.sessions.values()) {
      if (s.runId === id) return s.sessionId;
    }
    return null;
  }

  private lookupSession(idOrLegacy: string): InternalSession | undefined {
    const canonical = this.resolveSessionId(idOrLegacy);
    return canonical ? this.sessions.get(canonical) : undefined;
  }

  private setStatus(
    session: InternalSession,
    status: SessionStatus,
    code: SessionStatusReason["code"],
    source: SessionStatusReason["source"],
    error: string | null = null,
    exit?: { code: number | null; signal: string | null },
  ): void {
    const now = new Date().toISOString();
    session.status = status;
    session.updatedAt = now;
    session.endedAt = isSessionTerminal(status) ? now : null;
    session.reason = {
      code,
      source,
      observedAt: now,
      ...(exit ? { exitCode: exit.code, signal: exit.signal } : {}),
    };
    session.error = error;
    if (isSessionTerminal(status) || status === "disconnected") {
      this.clearIdleTimer(session);
      this.clearRetentionTimer(session);
      this.clearEphemeralGraceTimer(session);
      session.backgroundRetention = null;
      session.detachedAt = null;
      session.exitCode = status === "finished" ? 0 : exit?.code || 1;
    } else if (status === "closing") {
      this.clearIdleTimer(session);
      this.clearEphemeralGraceTimer(session);
    }
    if (isSessionTerminal(status)) {
      session.owned = false;
      session.closingNegotiationMeta = undefined;
      this.resetSessionAssetBundles(session);
      this.releaseSessionScope(session);
      if (session.embeddedViewports.size > 0) {
        this.embedManager.revokeAllForChild(session.sessionId, status);
      }
      void this.trackEmbedCleanup(
        this.embedManager
          .detachAllForParent(session.sessionId, {
            graceMs: 0,
            dirtyPolicy: "negotiate-close",
          })
          .catch((cause: unknown) => {
            this.onDiagnostic(
              `[session][${session.sessionId}] Cascade embed cleanup failed: ${formatError(cause)}`,
            );
          }),
      );
    }
  }

  private clearEphemeralGraceTimer(session: InternalSession): void {
    if (session.ephemeralLifecycle.kind === "ephemeral-grace-pending") {
      clearTimeout(session.ephemeralLifecycle.timer);
      session.ephemeralLifecycle = { kind: "managed" };
    }
  }

  promoteEphemeralSession(sessionId: string): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    if (session.ephemeralLifecycle.kind === "ephemeral-grace-pending") {
      clearTimeout(session.ephemeralLifecycle.timer);
    }
    if (session.ephemeralLifecycle.kind !== "managed") {
      session.ephemeralLifecycle = { kind: "managed" };
    }
  }

  onSessionDisposed(listener: (sessionId: string) => void): () => void {
    this.sessionDisposedListeners.add(listener);
    return () => {
      this.sessionDisposedListeners.delete(listener);
    };
  }

  private releaseSessionScope(session: InternalSession): void {
    this.staticContentRegistry.revokeSession(session.sessionId);
    if (session.runId && session.runId !== session.sessionId) {
      this.staticContentRegistry.revokeSession(session.runId);
    }
    session.inlineAssetViews.clear();
    this.onSessionScopeReleased?.(session.sessionId, session.runId);
    for (const listener of [...this.sessionDisposedListeners]) {
      try {
        listener(session.sessionId);
      } catch {
        // Ignore individual listener cleanup errors.
      }
    }
  }

  private clearIdleTimer(session: InternalSession): void {
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  private clearRetentionTimer(session: InternalSession): void {
    if (session.retentionTimer !== undefined) {
      clearTimeout(session.retentionTimer);
      session.retentionTimer = undefined;
    }
  }

  private scheduleRetentionTimer(session: InternalSession): void {
    this.clearRetentionTimer(session);
    const retention = session.backgroundRetention;
    if (!retention || this.disposed || this.shuttingDown) return;
    const expiresAtMs = Date.parse(retention.expiresAt);
    if (!Number.isFinite(expiresAtMs)) return;
    const delayMs = Math.max(0, expiresAtMs - this.nowMs());
    const timer = setTimeout(() => {
      session.retentionTimer = undefined;
      if (this.disposed || this.shuttingDown || !session.backgroundRetention) {
        return;
      }
      const now = this.nowMs();
      if (Date.parse(session.backgroundRetention.expiresAt) > now) {
        this.scheduleRetentionTimer(session);
        return;
      }
      session.backgroundRetention = null;
      session.updatedAt = new Date(now).toISOString();
      this.onDiagnostic(
        `[session][${session.sessionId}] Background retention lease expired.`,
      );
      if (
        session.status === "detached" &&
        !this.isSessionEffectivelyForeground(session, now)
      ) {
        session.detachedAt = now;
        this.scheduleIdleTimer(session);
      }
      this.emitSessionState(session);
    }, delayMs);
    timer.unref();
    session.retentionTimer = timer;
  }

  private hasActiveBackgroundRetention(
    session: InternalSession,
    now = this.nowMs(),
  ): boolean {
    const retention = session.backgroundRetention;
    if (!retention) return false;
    const expiresAtMs = Date.parse(retention.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      this.clearRetentionTimer(session);
      session.backgroundRetention = null;
      this.onDiagnostic(
        `[session][${session.sessionId}] Background retention lease expired (lazy check).`,
      );
      if (
        session.status === "detached" &&
        !this.isSessionEffectivelyForeground(session, now)
      ) {
        session.detachedAt = now;
        this.scheduleIdleTimer(session);
      }
      return false;
    }
    return true;
  }

  private hasRetainedParent(
    session: InternalSession,
    now: number,
    visited: Set<string> = new Set(),
  ): boolean {
    if (visited.has(session.sessionId)) return false;
    visited.add(session.sessionId);
    for (const embedEntry of session.embeddedViewports.values()) {
      const parent = this.sessions.get(embedEntry.parentSessionId);
      if (!parent || isSessionTerminal(parent.status)) continue;
      if (this.hasActiveBackgroundRetention(parent, now)) {
        return true;
      }
      if (this.hasRetainedParent(parent, now, visited)) {
        return true;
      }
    }
    return false;
  }

  isSessionEffectivelyForeground(
    sessionOrId: InternalSession | string,
    now = this.nowMs(),
    visited: Set<string> = new Set(),
  ): boolean {
    const session =
      typeof sessionOrId === "string"
        ? this.lookupSession(sessionOrId)
        : sessionOrId;
    if (!session) return false;
    if (visited.has(session.sessionId)) {
      return false;
    }
    visited.add(session.sessionId);

    if (session.attachedBrowserClients.size > 0) {
      return true;
    }

    const ttlMs = this.getViewportIdleTtlMs();
    for (const lastActiveAtMs of session.attachedViewports.values()) {
      if (ttlMs === 0 || now - lastActiveAtMs < ttlMs) {
        return true;
      }
    }

    for (const embedEntry of session.embeddedViewports.values()) {
      const parent = this.sessions.get(embedEntry.parentSessionId);
      if (
        parent &&
        !isSessionTerminal(parent.status) &&
        (this.isSessionEffectivelyForeground(parent, now, visited) ||
          this.isWithinLaunchAttachGrace(parent, now))
      ) {
        return true;
      }
    }

    return false;
  }

  private isWithinLaunchAttachGrace(
    session: InternalSession,
    now: number,
  ): boolean {
    return (
      session.origin === "daemon" &&
      session.status === "active" &&
      !session.hasEverAttachedClient &&
      session.detachedAt === null &&
      this.launchAttachGraceMs > 0 &&
      now - session.openedAtMs < this.launchAttachGraceMs
    );
  }

  classifySessionTier(
    sessionOrId: InternalSession | string,
    now = this.nowMs(),
  ): SessionLifecycleTier | null {
    const session =
      typeof sessionOrId === "string"
        ? this.lookupSession(sessionOrId)
        : sessionOrId;
    if (!session) return null;
    if (
      isSessionTerminal(session.status) ||
      session.status === "disconnected"
    ) {
      return null;
    }
    if (session.origin === "cli") {
      return "foreground";
    }
    if (session.status === "starting" || session.status === "closing") {
      return "foreground";
    }
    if (
      this.isSessionEffectivelyForeground(session, now) ||
      this.isWithinLaunchAttachGrace(session, now)
    ) {
      return "foreground";
    }
    if (
      this.hasActiveBackgroundRetention(session, now) ||
      this.hasRetainedParent(session, now)
    ) {
      return "background_retained";
    }
    return "background_reclaimable";
  }

  pruneStaleViewportAttachments(now = this.nowMs()): {
    readonly changed: boolean;
    readonly prunedViewports: number;
    readonly detachedSessions: readonly string[];
    readonly expiredRetentions: readonly string[];
  } {
    const ttlMs = this.getViewportIdleTtlMs();
    let prunedViewports = 0;
    const detachedSessions: string[] = [];
    const expiredRetentions: string[] = [];

    for (const session of this.sessions.values()) {
      if (isSessionTerminal(session.status)) continue;

      if (session.backgroundRetention) {
        if (!this.hasActiveBackgroundRetention(session, now)) {
          expiredRetentions.push(session.sessionId);
          session.updatedAt = new Date(now).toISOString();
          this.emitSessionState(session);
        }
      }

      let removedFromSession = false;
      if (ttlMs > 0 && session.attachedViewports.size > 0) {
        for (const [viewportId, lastActiveAtMs] of [
          ...session.attachedViewports.entries(),
        ]) {
          if (now - lastActiveAtMs >= ttlMs) {
            session.attachedViewports.delete(viewportId);
            prunedViewports += 1;
            removedFromSession = true;
          }
        }
      }

      if (
        session.origin === "daemon" &&
        session.status === "active" &&
        !this.isSessionEffectivelyForeground(session, now) &&
        !this.isWithinLaunchAttachGrace(session, now)
      ) {
        if (this.maybeTransitionToDetached(session, now, removedFromSession)) {
          detachedSessions.push(session.sessionId);
        }
      }
    }

    return {
      changed:
        prunedViewports > 0 ||
        detachedSessions.length > 0 ||
        expiredRetentions.length > 0,
      prunedViewports,
      detachedSessions,
      expiredRetentions,
    };
  }

  setSessionRetention(
    sessionId: string,
    params: {
      readonly reason: string;
      readonly ttlMs?: number;
      readonly ttlSeconds?: number;
      readonly owner: SessionRetentionOwner;
    },
  ): {
    readonly sessionId: string;
    readonly retention: SessionBackgroundRetention;
    readonly lifecycleTier: SessionLifecycleTier | null;
  } {
    const session = this.requireSession(sessionId);
    if (isSessionTerminal(session.status)) {
      throw new SessionRegistryError(
        "SESSION_CLOSED",
        `Session "${session.sessionId}" is in terminal status "${session.status}" and cannot be retained.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.status === "disconnected") {
      throw new SessionRegistryError(
        "SESSION_DISCONNECTED",
        `Session "${session.sessionId}" is disconnected and cannot be retained.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.origin !== "daemon") {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Background retention only applies to Daemon-managed sessions (session "${session.sessionId}" has origin "${session.origin}").`,
        { sessionId: session.sessionId, origin: session.origin },
        2,
      );
    }

    if (!isValidRetentionReason(params.reason)) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        "Background retention reason must be a non-empty string up to 256 characters without control characters.",
        { sessionId: session.sessionId },
        2,
      );
    }
    const cleanReason = params.reason.trim();

    const policy = this.getPolicyConfig();
    const maxTtlMs = Math.max(
      IPAB_RETENTION_MIN_TTL_MS,
      policy.retentionMaxTtlSeconds * 1000,
    );
    const defaultTtlMs = Math.min(
      maxTtlMs,
      Math.max(
        IPAB_RETENTION_MIN_TTL_MS,
        policy.retentionDefaultTtlSeconds * 1000,
      ),
    );

    let ttlMs: number;
    if (params.ttlMs !== undefined) {
      if (
        typeof params.ttlMs !== "number" ||
        !Number.isSafeInteger(params.ttlMs) ||
        params.ttlMs < IPAB_RETENTION_MIN_TTL_MS ||
        params.ttlMs > maxTtlMs
      ) {
        throw new SessionRegistryError(
          "VALIDATION_ERROR",
          `Background retention ttlMs must be a safe integer between ${String(IPAB_RETENTION_MIN_TTL_MS)} and ${String(maxTtlMs)}.`,
          { sessionId: session.sessionId, maxTtlMs },
          2,
        );
      }
      ttlMs = params.ttlMs;
    } else if (params.ttlSeconds !== undefined) {
      if (
        typeof params.ttlSeconds !== "number" ||
        !Number.isSafeInteger(params.ttlSeconds) ||
        params.ttlSeconds < 1 ||
        params.ttlSeconds * 1000 > maxTtlMs
      ) {
        throw new SessionRegistryError(
          "VALIDATION_ERROR",
          `Background retention ttlSeconds must be a safe integer between 1 and ${String(Math.floor(maxTtlMs / 1000))}.`,
          { sessionId: session.sessionId, maxTtlMs },
          2,
        );
      }
      ttlMs = params.ttlSeconds * 1000;
    } else {
      ttlMs = defaultTtlMs;
    }

    const now = this.nowMs();
    this.hasActiveBackgroundRetention(session, now);

    if (
      params.owner === "app" &&
      session.backgroundRetention &&
      session.backgroundRetention.owner === "operator"
    ) {
      throw new SessionRegistryError(
        "RETENTION_OWNED_BY_OPERATOR",
        `Background retention on session "${session.sessionId}" is currently owned by an operator and cannot be overwritten by the app.`,
        { sessionId: session.sessionId },
      );
    }

    const nowIso = new Date(now).toISOString();
    const grantedAt =
      session.backgroundRetention &&
      session.backgroundRetention.owner === params.owner
        ? session.backgroundRetention.grantedAt
        : nowIso;
    const expiresAt = new Date(now + ttlMs).toISOString();
    const retention: SessionBackgroundRetention = {
      active: true,
      reason: cleanReason,
      owner: params.owner,
      grantedAt,
      updatedAt: nowIso,
      expiresAt,
      ttlMs,
    };

    session.backgroundRetention = retention;
    session.lifecycleEpoch += 1;
    session.updatedAt = nowIso;
    this.clearIdleTimer(session);
    this.scheduleRetentionTimer(session);
    this.onDiagnostic(
      `[session][${session.sessionId}] Background retention set by ${params.owner} (ttlMs=${String(ttlMs)}): ${cleanReason}`,
    );
    this.emitSessionState(session);

    return {
      sessionId: session.sessionId,
      retention,
      lifecycleTier: this.classifySessionTier(session, now),
    };
  }

  releaseSessionRetention(
    sessionId: string,
    params: { readonly owner: SessionRetentionOwner },
  ): {
    readonly sessionId: string;
    readonly released: boolean;
    readonly lifecycleTier: SessionLifecycleTier | null;
  } {
    const session = this.requireSession(sessionId);
    if (isSessionTerminal(session.status)) {
      throw new SessionRegistryError(
        "SESSION_CLOSED",
        `Session "${session.sessionId}" is in terminal status "${session.status}".`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.status === "disconnected") {
      throw new SessionRegistryError(
        "SESSION_DISCONNECTED",
        `Session "${session.sessionId}" is disconnected.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }

    const now = this.nowMs();
    if (!this.hasActiveBackgroundRetention(session, now)) {
      return {
        sessionId: session.sessionId,
        released: false,
        lifecycleTier: this.classifySessionTier(session, now),
      };
    }

    if (
      params.owner === "app" &&
      session.backgroundRetention?.owner === "operator"
    ) {
      throw new SessionRegistryError(
        "RETENTION_OWNED_BY_OPERATOR",
        `Background retention on session "${session.sessionId}" is owned by an operator and cannot be released by the app.`,
        { sessionId: session.sessionId },
      );
    }

    this.clearRetentionTimer(session);
    session.backgroundRetention = null;
    session.updatedAt = new Date(now).toISOString();
    this.onDiagnostic(
      `[session][${session.sessionId}] Background retention released by ${params.owner}.`,
    );
    if (
      session.status === "detached" &&
      !this.isSessionEffectivelyForeground(session, now)
    ) {
      session.detachedAt = now;
      this.scheduleIdleTimer(session);
    }
    this.emitSessionState(session);

    return {
      sessionId: session.sessionId,
      released: true,
      lifecycleTier: this.classifySessionTier(session, now),
    };
  }

  private hasAttachedClients(session: InternalSession): boolean {
    return this.isSessionEffectivelyForeground(session, this.nowMs());
  }

  private isIdleTimeoutEligible(session: InternalSession): boolean {
    const now = this.nowMs();
    return (
      session.origin === "daemon" &&
      !this.isSessionEffectivelyForeground(session, now) &&
      !this.hasActiveBackgroundRetention(session, now) &&
      !this.hasRetainedParent(session, now) &&
      (session.status === "detached" ||
        (session.mode === "open" && session.status === "active"))
    );
  }

  private idleBaselineMs(session: InternalSession): number {
    const parsedOpenedAt = Date.parse(session.openedAt);
    const createdAt = Number.isFinite(parsedOpenedAt) ? parsedOpenedAt : 0;
    return Math.max(session.detachedAt ?? 0, session.lastActivityAt, createdAt);
  }

  private scheduleIdleTimer(
    session: InternalSession,
    overrideDelayMs?: number,
  ): void {
    this.clearIdleTimer(session);
    const idleTimeoutMs = this.getIdleTimeoutMs();
    if (this.disposed || this.shuttingDown || idleTimeoutMs <= 0) return;
    if (!this.isIdleTimeoutEligible(session)) return;
    const baseline = this.idleBaselineMs(session);
    const remaining =
      overrideDelayMs !== undefined
        ? Math.max(0, overrideDelayMs)
        : Math.max(0, idleTimeoutMs - (this.nowMs() - baseline));
    const timer = setTimeout(() => {
      session.idleTimer = undefined;
      if (
        this.disposed ||
        this.shuttingDown ||
        !this.isIdleTimeoutEligible(session)
      ) {
        return;
      }
      const latestIdleTimeoutMs = this.getIdleTimeoutMs();
      if (latestIdleTimeoutMs <= 0) return;
      const latestBaseline = this.idleBaselineMs(session);
      if (
        overrideDelayMs === undefined &&
        this.nowMs() - latestBaseline < latestIdleTimeoutMs
      ) {
        this.scheduleIdleTimer(session);
        return;
      }
      void this.requestGracefulShutdown(session.sessionId, {
        reason: "idle_timeout",
      })
        .then((res) => {
          if (res.negotiation.outcome === "rejected") {
            this.onDiagnostic(
              `[session][${session.sessionId}] Idle timeout shutdown rejected by app (${res.negotiation.appCode ?? "REJECTED"}): ${res.negotiation.appReason ?? "no reason"}`,
            );
          } else if (res.negotiation.outcome === "timed_out") {
            this.onDiagnostic(
              `[session][${session.sessionId}] Idle timeout shutdown timed out in phase ${res.negotiation.timeoutPhase ?? "unknown"}; process left running without force kill.`,
            );
          }
        })
        .catch((cause: unknown) => {
          this.onDiagnostic(
            `[session][${session.sessionId}] Idle timeout close failed: ${formatError(cause)}`,
          );
        });
    }, remaining);
    timer.unref();
    session.idleTimer = timer;
  }

  private activateSession(session: InternalSession): boolean {
    session.lastActivityAt = this.nowMs();
    session.detachedAt = null;
    let reactivated = false;
    if (session.status === "detached") {
      session.status = "active";
      reactivated = true;
    }
    if (this.isSessionEffectivelyForeground(session, session.lastActivityAt)) {
      this.clearIdleTimer(session);
    } else {
      this.scheduleIdleTimer(session);
    }
    return reactivated;
  }

  private maybeTransitionToDetached(
    session: InternalSession,
    now = this.nowMs(),
    forceResetIdleTimer = true,
  ): boolean {
    if (
      session.origin === "daemon" &&
      session.status === "active" &&
      !this.isSessionEffectivelyForeground(session, now)
    ) {
      session.status = "detached";
      session.detachedAt = now;
      session.updatedAt = new Date(now).toISOString();
      if (forceResetIdleTimer || session.idleTimer === undefined) {
        this.scheduleIdleTimer(session);
      }
      this.emitSessionState(session);
      return true;
    }
    return false;
  }

  async disconnectSession(sessionId: string, reason: string): Promise<void> {
    if (this.shuttingDown) return;
    const session = this.requireSession(sessionId);
    if (isSessionTerminal(session.status) || session.status === "closing")
      return;
    this.setStatus(
      session,
      "disconnected",
      "channel_disconnected",
      "daemon",
      reason,
    );
    session.channelEndpoint = undefined;
    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    try {
      await client?.close();
    } finally {
      await this.persist();
      this.emitSessionState(session);
    }
  }

  async reconcileCliRun(
    record: RunRecord,
    observation?: { signal: string | null; cancelled: boolean },
  ): Promise<void> {
    const changed: InternalSession[] = [];
    for (const session of this.sessions.values()) {
      if (
        session.origin !== "cli" ||
        session.runId !== record.id ||
        isSessionTerminal(session.status)
      )
        continue;
      const failed =
        record.status === "failed" ||
        (Boolean(observation?.signal) &&
          !observation?.cancelled &&
          !isExternalInterruption(
            record.appExitCode,
            observation?.signal ?? null,
          ));
      const cancelled = record.status === "cancelled";
      const shutdown = record.error?.message === "Daemon shutting down.";
      const interrupted =
        !shutdown &&
        !observation?.cancelled &&
        isExternalInterruption(record.appExitCode, observation?.signal ?? null);
      const nextStatus: SessionStatus =
        failed && !interrupted
          ? "crashed"
          : interrupted || (cancelled && !shutdown)
            ? "interrupted"
            : "finished";
      const signal = observation?.signal ?? null;
      const isCancelled = cancelled || observation?.cancelled === true;
      this.setStatus(
        session,
        nextStatus,
        shutdown
          ? "daemon_shutdown"
          : interrupted
            ? "external_interrupt"
            : failed
              ? "app_error"
              : cancelled
                ? "user_cancelled"
                : "completed",
        "cli_ack",
        failed || interrupted || (cancelled && !shutdown)
          ? (record.error?.message ??
              (cancelled && !shutdown
                ? "CLI session cancelled."
                : "App execution failed."))
          : null,
        { code: record.appExitCode, signal },
      );
      if (record.appExitCode !== null) {
        session.exitCode = record.appExitCode;
      }
      session.cliUnregisterOutcome = {
        exitCode: record.appExitCode ?? null,
        signal,
        cancelled: isCancelled,
        crashed: nextStatus === "crashed",
        outputCid: record.outputCid ?? null,
        error: record.error?.message ?? null,
      };
      session.outputCid = record.outputCid;
      session.saved = Boolean(record.outputCid);
      changed.push(session);
      for (const wake of session.cliCloseWaiters.splice(0)) wake();
    }
    await this.persist();
    for (const session of changed) this.emitSessionState(session);
  }

  private normalizeAppCidCandidate(
    appRef: string | null | undefined,
  ): string | null {
    if (!appRef) return null;
    const trimmed = appRef.trim();
    if (!trimmed) return null;
    const stripped = /^ipfs:\/\//i.test(trimmed)
      ? trimmed.slice("ipfs://".length)
      : trimmed;
    return canonicalizeCid(stripped) ?? stripped;
  }

  isConfiguredConsoleApp(appCid: string | null | undefined): boolean {
    if (!appCid) return false;
    const trimmed = appCid.trim();
    if (!trimmed) return false;
    const normalized = this.normalizeAppCidCandidate(trimmed);
    if (this.isConfiguredConsoleAppFn) {
      return (
        this.isConfiguredConsoleAppFn(trimmed) ||
        (normalized !== null &&
          normalized !== trimmed &&
          this.isConfiguredConsoleAppFn(normalized))
      );
    }
    const configuredCid = this.getConfiguredConsoleCid();
    if (!configuredCid) return false;
    const normalizedConfigured =
      canonicalizeCid(configuredCid) ?? configuredCid;
    return normalized !== null && normalized === normalizedConfigured;
  }

  private isSessionConsumingSlot(s: InternalSession): boolean {
    return (
      s.status === "starting" ||
      s.status === "active" ||
      s.status === "detached" ||
      s.status === "closing" ||
      (s.status === "disconnected" && Boolean(s.owned))
    );
  }

  private findConsoleReservedSessionId(): string | null {
    for (const s of this.sessions.values()) {
      if (!this.isSessionConsumingSlot(s)) continue;
      if (s.usedConsoleReservedSlot) {
        return s.sessionId;
      }
    }
    return null;
  }

  private hasActiveConfiguredConsoleSession(): boolean {
    for (const s of this.sessions.values()) {
      if (!this.isSessionConsumingSlot(s)) continue;
      if (this.isConfiguredConsoleApp(s.appCid)) {
        return true;
      }
    }
    return false;
  }

  private isProtectedConsoleSession(s: InternalSession): boolean {
    if (!this.isSessionConsumingSlot(s)) return false;
    if (!this.isConfiguredConsoleApp(s.appCid)) return false;
    if (s.usedConsoleReservedSlot) return true;
    // Also protect the primary (earliest) configured Console session from automatic eviction.
    let earliest: InternalSession | null = null;
    for (const candidate of this.sessions.values()) {
      if (!this.isSessionConsumingSlot(candidate)) continue;
      if (!this.isConfiguredConsoleApp(candidate.appCid)) continue;
      if (
        !earliest ||
        candidate.openedAtMs < earliest.openedAtMs ||
        (candidate.openedAtMs === earliest.openedAtMs &&
          candidate.sessionId < earliest.sessionId)
      ) {
        earliest = candidate;
      }
    }
    return earliest?.sessionId === s.sessionId;
  }

  private normalActiveSlotCount(): number {
    const reservedConsoleId = this.findConsoleReservedSessionId();
    let count = this.pendingNormalSessionStarts;
    for (const s of this.sessions.values()) {
      if (!this.isSessionConsumingSlot(s)) continue;
      if (reservedConsoleId !== null && s.sessionId === reservedConsoleId) {
        continue;
      }
      count += 1;
    }
    return count;
  }

  private activeSlotCount(): number {
    let count =
      this.pendingNormalSessionStarts +
      (this.pendingConsoleReservedStart ? 1 : 0);
    for (const s of this.sessions.values()) {
      if (this.isSessionConsumingSlot(s)) {
        count += 1;
      }
    }
    return count;
  }

  private computeBlockedCapacitySummary(now: number): BlockedCapacitySummary {
    const reservedConsoleId = this.findConsoleReservedSessionId();
    let foreground = 0;
    let backgroundRetained = 0;
    let cliOrigin = 0;
    let starting = 0;
    let closing = 0;
    let disconnectedOwned = 0;

    for (const s of this.sessions.values()) {
      if (!this.isSessionConsumingSlot(s)) continue;
      if (reservedConsoleId !== null && s.sessionId === reservedConsoleId) {
        continue;
      }
      if (s.origin === "cli") {
        cliOrigin += 1;
        continue;
      }
      if (s.status === "starting") {
        starting += 1;
        continue;
      }
      if (s.status === "closing") {
        closing += 1;
        continue;
      }
      if (s.status === "disconnected" && s.owned) {
        disconnectedOwned += 1;
        continue;
      }
      const tier = this.classifySessionTier(s, now);
      if (tier === "foreground") {
        foreground += 1;
      } else if (tier === "background_retained") {
        backgroundRetained += 1;
      }
    }

    return {
      foreground,
      backgroundRetained,
      cliOrigin,
      starting,
      closing,
      disconnectedOwned,
    };
  }

  private computeTierCounts(now: number): SessionTierCounts {
    let foreground = 0;
    let backgroundRetained = 0;
    let backgroundReclaimable = 0;

    for (const s of this.sessions.values()) {
      const tier = this.classifySessionTier(s, now);
      if (tier === "foreground") foreground += 1;
      else if (tier === "background_retained") backgroundRetained += 1;
      else if (tier === "background_reclaimable") backgroundReclaimable += 1;
    }

    return { foreground, backgroundRetained, backgroundReclaimable };
  }

  private collectReclaimCandidateInputs(now: number): ReclaimCandidateInput[] {
    const reservedConsoleId = this.findConsoleReservedSessionId();
    const result: ReclaimCandidateInput[] = [];
    for (const s of this.sessions.values()) {
      const isConsoleReserved = this.isProtectedConsoleSession(s);
      const excludedFromNormalSlots =
        reservedConsoleId !== null && s.sessionId === reservedConsoleId;
      const tier = this.classifySessionTier(s, now);
      const sample = s.lastMemorySample;
      const idleSinceMs = s.detachedAt ?? s.lastActivityAt;
      result.push({
        sessionId: s.sessionId,
        origin: s.origin,
        status: s.status,
        hasManagedApp: Boolean(s.managedApp),
        reclaimInProgress: s.reclaimInProgress,
        isConsoleReserved,
        lifecycleTier: tier,
        consumesSlot:
          this.isSessionConsumingSlot(s) && !excludedFromNormalSlots,
        memoryBytes: sample ? sample.memoryBytes : null,
        memorySource: sample ? sample.source : "unavailable",
        idleSinceMs,
      });
    }
    return result;
  }

  private async refreshSessionMemorySamples(options?: {
    readonly bypassCache?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<MemorySnapshotBatch> {
    const pidSet = new Set<number>();
    for (const s of this.sessions.values()) {
      if (
        !isSessionTerminal(s.status) &&
        s.pid !== null &&
        Number.isSafeInteger(s.pid) &&
        s.pid > 0
      ) {
        pidSet.add(s.pid);
      }
    }
    const batch = await this.memorySampler.sample([...pidSet], options);
    this.lastMemoryBatch = batch;
    for (const s of this.sessions.values()) {
      if (isSessionTerminal(s.status) || s.pid === null) {
        continue;
      }
      const sample = batch.sessions.get(s.pid);
      if (sample) {
        s.lastMemorySample = sample;
      }
    }
    return batch;
  }

  private recordReclaimEvent(record: ReclaimEventRecord): void {
    this.recentReclaims.push(record);
    while (this.recentReclaims.length > MAX_RECENT_RECLAIM_EVENTS) {
      this.recentReclaims.shift();
    }
    this.onDiagnostic(
      `[session][${record.sessionId}] Reclaim event (${record.trigger} -> ${record.outcome}, finalStatus=${record.finalStatus}, tier=${String(record.lifecycleTier)}, memoryBytes=${String(record.memoryBytes)})${record.error ? `: ${record.error}` : ""}`,
    );
  }

  getRecentReclaims(): readonly ReclaimEventRecord[] {
    return [...this.recentReclaims];
  }

  async reclaimSession(
    sessionId: string,
    options: {
      readonly trigger: ReclaimTrigger;
      readonly claimedEpoch?: number;
      readonly reclaimRetainedOnCritical?: boolean;
      readonly alreadyClaimed?: boolean;
    },
  ): Promise<{
    readonly outcome: ReclaimOutcome;
    readonly event: ReclaimEventRecord;
  }> {
    const session = this.lookupSession(sessionId);
    const eventTimestamp = new Date(this.nowMs()).toISOString();
    if (!session) {
      const event: ReclaimEventRecord = {
        eventId: randomUUID(),
        timestamp: eventTimestamp,
        sessionId,
        appCid: null,
        trigger: options.trigger,
        lifecycleTier: null,
        memoryBytes: null,
        memorySource: "unavailable",
        negotiation: null,
        outcome: "skipped_ineligible",
        finalStatus: "missing",
        error: "Session not found.",
      };
      this.recordReclaimEvent(event);
      return { outcome: "skipped_ineligible", event };
    }

    if (!options.alreadyClaimed) {
      if (session.reclaimInProgress) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: eventTimestamp,
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: this.classifySessionTier(session),
          memoryBytes: session.lastMemorySample?.memoryBytes ?? null,
          memorySource: session.lastMemorySample?.source ?? "unavailable",
          negotiation: null,
          outcome: "skipped_ineligible",
          finalStatus: session.status,
          error: "Reclamation already in progress for this session.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "skipped_ineligible", event };
      }
      session.reclaimInProgress = true;
    }

    try {
      // Step 1: Pre-negotiation guard (short synchronous check)
      const now = this.nowMs();
      this.pruneStaleViewportAttachments(now);
      const claimedEpoch = options.claimedEpoch ?? session.lifecycleEpoch;
      const tier = this.classifySessionTier(session, now);
      const isConsoleReserved = this.isProtectedConsoleSession(session);
      const allowRetained =
        options.trigger === "manual" ||
        (options.trigger === "memory_critical" &&
          options.reclaimRetainedOnCritical === true);
      const tierEligible =
        tier === "background_reclaimable" ||
        (allowRetained && tier === "background_retained");

      const memoryBytes = session.lastMemorySample?.memoryBytes ?? null;
      const memorySource: MemorySampleSource =
        session.lastMemorySample?.source ?? "unavailable";

      if (
        session.origin !== "daemon" ||
        isSessionTerminal(session.status) ||
        session.status === "starting" ||
        session.status === "closing" ||
        session.status === "disconnected" ||
        !session.managedApp ||
        session.closingPromise !== undefined ||
        isConsoleReserved ||
        session.lifecycleEpoch !== claimedEpoch ||
        session.userCloseRequested ||
        session.lastUserCloseEpoch > claimedEpoch ||
        this.isSessionEffectivelyForeground(session, now) ||
        !tierEligible
      ) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(this.nowMs()).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: null,
          outcome: "skipped_ineligible",
          finalStatus: session.status,
          error: null,
        };
        this.recordReclaimEvent(event);
        return { outcome: "skipped_ineligible", event };
      }

      // Step 2: Bounded negotiation strictly outside any capacity lock
      const policy = this.getPolicyConfig();
      const closeRes = await this.requestGracefulShutdown(session.sessionId, {
        reason: "resource_pressure",
        negotiationTimeoutMs: policy.reclaimNegotiationTimeoutMs,
        exitGraceMs: policy.reclaimExitGraceMs,
      });

      const neg = closeRes.negotiation;
      const negSummary: ReclaimEventNegotiationSummary = {
        outcome: neg.outcome,
        decision: neg.decision,
        appReason: neg.appReason,
        appCode: neg.appCode,
        timeoutPhase: neg.timeoutPhase,
        usedLegacyFallback: neg.usedLegacyFallback,
      };

      // Step 3: Branch on negotiation outcome
      if (neg.outcome === "exited_gracefully") {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(this.nowMs()).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "graceful",
          finalStatus: session.status,
          error: null,
        };
        this.recordReclaimEvent(event);
        return { outcome: "graceful", event };
      }

      if (neg.outcome === "exited_abnormally") {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(this.nowMs()).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "exited_abnormally",
          finalStatus: session.status,
          error: session.error ?? null,
        };
        this.recordReclaimEvent(event);
        return { outcome: "exited_abnormally", event };
      }

      // Step 4: Pre-kill atomic secondary guard
      const preKillNow = this.nowMs();
      this.pruneStaleViewportAttachments(preKillNow);

      if (isSessionTerminal(session.status)) {
        const terminalOutcome: ReclaimOutcome =
          session.status === "finished" ? "graceful" : "exited_abnormally";
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: terminalOutcome,
          finalStatus: session.status,
          error: session.error ?? null,
        };
        this.recordReclaimEvent(event);
        return { outcome: terminalOutcome, event };
      }

      if (this.isUserCloseActive(session, claimedEpoch)) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: this.classifySessionTier(session, preKillNow),
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "aborted_user_close",
          finalStatus: session.status,
          error:
            "Force-kill escalation aborted: concurrent user_close preempted reclamation.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "aborted_user_close", event };
      }

      if (this.isSessionEffectivelyForeground(session, preKillNow)) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: "foreground",
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "aborted_reattached",
          finalStatus: session.status,
          error:
            "Force-kill escalation aborted: session re-attached to foreground during negotiation.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "aborted_reattached", event };
      }

      const preKillHasRetention =
        this.hasActiveBackgroundRetention(session, preKillNow) ||
        this.hasRetainedParent(session, preKillNow);
      const retentionProtectsNow =
        preKillHasRetention &&
        (!allowRetained || session.lifecycleEpoch !== claimedEpoch);
      if (retentionProtectsNow) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: "background_retained",
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "aborted_retained",
          finalStatus: session.status,
          error:
            "Force-kill escalation aborted: active background retention lease granted or renewed during negotiation.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "aborted_retained", event };
      }

      if (session.lifecycleEpoch !== claimedEpoch) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: this.classifySessionTier(session, preKillNow),
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "aborted_reattached",
          finalStatus: session.status,
          error:
            "Force-kill escalation aborted: session lifecycleEpoch advanced during negotiation.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "aborted_reattached", event };
      }

      const legacyHint =
        neg.appCode === "LEGACY_APP_NO_SHUTDOWN_HANDLER" ||
        neg.usedLegacyFallback
          ? " [LEGACY_APP_NO_SHUTDOWN_HANDLER: upgrade @ipab/app-protocol and register onShutdownRequest / optional setBackgroundRetention]"
          : "";
      const detailParts = [
        `Force-killed under ${options.trigger} pressure after negotiation ${neg.outcome} (decision=${neg.decision}`,
      ];
      if (neg.appCode) detailParts.push(`, code=${neg.appCode}`);
      if (neg.timeoutPhase) detailParts.push(`, phase=${neg.timeoutPhase}`);
      detailParts.push(")");
      if (neg.appReason) detailParts.push(`: ${neg.appReason}`);
      detailParts.push(legacyHint);
      const errorDetail = detailParts.join("");

      // Atomically claim force-kill attribution before invoking kill
      session.pendingKillReasonCode = "resource_pressure_killed";
      session.pendingKillError = errorDetail;

      // Step 5: Controlled force kill outside capacity lock
      const killResult = await this.killSessionInternal(session, {
        reasonCode: "resource_pressure_killed",
        errorDetail,
      });

      if (!killResult.processExited) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(this.nowMs()).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "uncertain",
          finalStatus: session.status,
          error:
            "Force kill signal sent under resource pressure, but root PID exit could not be verified within timeout.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "uncertain", event };
      }

      const event: ReclaimEventRecord = {
        eventId: randomUUID(),
        timestamp: new Date(this.nowMs()).toISOString(),
        sessionId: session.sessionId,
        appCid: session.appCid,
        trigger: options.trigger,
        lifecycleTier: tier,
        memoryBytes,
        memorySource,
        negotiation: negSummary,
        outcome: "force_killed",
        finalStatus: session.status,
        error: errorDetail,
      };
      this.recordReclaimEvent(event);
      return { outcome: "force_killed", event };
    } finally {
      if (!options.alreadyClaimed) {
        session.reclaimInProgress = false;
      }
    }
  }

  private async killSessionInternal(
    session: InternalSession,
    options: {
      readonly reasonCode: "user_cancelled" | "resource_pressure_killed";
      readonly errorDetail: string;
    },
  ): Promise<{ readonly killed: boolean; readonly processExited: boolean }> {
    session.pendingKillReasonCode = options.reasonCode;
    session.pendingKillError = options.errorDetail;

    const activeRequestId = session.activeShutdownRequestId;
    if (activeRequestId) {
      if (session.origin === "daemon") {
        session.managedApp?.cancelShutdown?.(activeRequestId);
      } else {
        session.pendingCancelRequestId = activeRequestId;
        session.pendingCloseRequest = undefined;
      }
    }
    session.activeShutdownController?.abort(
      new HostError(options.errorDetail, 137, "CANCELLED", "session"),
    );

    session.unsubChannelClose?.();
    session.unsubChannelClose = undefined;
    session.channelEndpoint = undefined;
    session.attachedViewports.clear();
    if (session.embeddedViewports.size > 0) {
      this.embedManager.revokeAllForChild(session.sessionId, "killed");
    }
    this.revokeViewGrants(session.sessionId);
    await this.embedManager.detachAllForParent(session.sessionId, {
      graceMs: 0,
      dirtyPolicy: "negotiate-close",
    });

    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    await client?.close().catch(() => {});

    let killed = false;
    const app = session.managedApp;
    if (app) {
      if (app.kill) {
        await app.kill(options.errorDetail);
        killed = true;
      } else if (session.pid !== null) {
        killed = (await this.killProcessTreeFn(session.pid)).killed;
      }
    } else if (session.pid !== null) {
      killed = (await this.killProcessTreeFn(session.pid)).killed;
    }

    if (session.runId && this.runHost && !app?.didCancelRun?.()) {
      await this.runHost
        .cancelRun(session.runId, {
          exitCode: 137,
          reason: options.errorDetail,
        })
        .catch(() => {});
    }

    const exitedCleanly =
      session.pid === null ||
      (await waitForProcessExit(session.pid, 300, 25, (pid) =>
        this.isProcessAlive(pid),
      ));
    if (!exitedCleanly) {
      if (
        options.reasonCode === "resource_pressure_killed" &&
        session.status !== "closing" &&
        !isSessionTerminal(session.status)
      ) {
        session.status = "disconnected";
        session.owned = true;
      }
      session.error =
        options.reasonCode === "resource_pressure_killed"
          ? "Force kill signal sent under resource pressure, but target process PID still appears alive."
          : "Force kill signal sent, but target process PID still appears alive.";
      session.updatedAt = new Date(this.nowMs()).toISOString();
      await this.persist();
      this.emitSessionState(session);
      return { killed, processExited: false };
    }

    session.managedApp = undefined;
    if (!isSessionTerminal(session.status)) {
      this.setStatus(
        session,
        "interrupted",
        options.reasonCode,
        "daemon",
        options.errorDetail,
        { code: null, signal: "SIGKILL" },
      );
      session.saved = false;
      session.outputCid = null;
    }
    await this.drainPendingEmbedCleanups();
    await this.persist();
    this.emitSessionState(session);
    return { killed, processExited: true };
  }

  private async acquireCapacitySlot(
    options: {
      readonly resolvedAppCid?: string | null | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<{
    readonly release: () => void;
    readonly consoleReserved: boolean;
  }> {
    options.signal?.throwIfAborted();
    if (this.shuttingDown) {
      throw new SessionRegistryError(
        "DAEMON_SHUTTING_DOWN",
        "Daemon is shutting down; retry after it restarts.",
      );
    }

    this.ensureMemoryMonitorArmed();

    const maxAttempts = Math.max(1, this.getMaxSessions());
    let reclaimedCount = 0;
    const attemptedSessionIds = new Set<string>();
    const reclaimFailures: Array<{
      readonly sessionId: string;
      readonly outcome: ReclaimOutcome;
    }> = [];

    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      options.signal?.throwIfAborted();
      if (this.isShuttingDown()) {
        throw new SessionRegistryError(
          "DAEMON_SHUTTING_DOWN",
          "Daemon is shutting down; retry after it restarts.",
        );
      }

      // Phase 1: Synchronous critical section (no awaits inside)
      const now = this.nowMs();
      const prune = this.pruneStaleViewportAttachments(now);
      if (prune.changed) {
        void this.persist();
      }

      // Grant the 1 dedicated Console management slot before consuming normal quota,
      // if this is the configured Console app and no configured Console is currently running.
      if (
        this.isConfiguredConsoleApp(options.resolvedAppCid) &&
        !this.pendingConsoleReservedStart &&
        !this.hasActiveConfiguredConsoleSession()
      ) {
        this.pendingConsoleReservedStart = true;
        let released = false;
        return {
          consoleReserved: true,
          release: () => {
            if (!released) {
              released = true;
              this.pendingConsoleReservedStart = false;
            }
          },
        };
      }

      const maxSessions = this.getMaxSessions();
      if (this.normalActiveSlotCount() < maxSessions) {
        this.pendingNormalSessionStarts += 1;
        let released = false;
        return {
          consoleReserved: false,
          release: () => {
            if (!released) {
              released = true;
              this.pendingNormalSessionStarts = Math.max(
                0,
                this.pendingNormalSessionStarts - 1,
              );
            }
          },
        };
      }

      if (attempt >= maxAttempts) {
        break;
      }

      const preCandidates = rankReclaimCandidates(
        this.collectReclaimCandidateInputs(now),
        { trigger: "quota" },
      ).filter((c) => !attemptedSessionIds.has(c.sessionId));
      if (preCandidates.length === 0) {
        break;
      }

      // Refresh memory snapshot outside synchronous critical section
      await this.refreshSessionMemorySamples({ signal: options.signal });
      options.signal?.throwIfAborted();
      if (this.isShuttingDown()) {
        throw new SessionRegistryError(
          "DAEMON_SHUTTING_DOWN",
          "Daemon is shutting down; retry after it restarts.",
        );
      }

      // Re-enter Phase 1 synchronous section after memory sampling
      const nowAfterSample = this.nowMs();
      const pruneAfter = this.pruneStaleViewportAttachments(nowAfterSample);
      if (pruneAfter.changed) {
        void this.persist();
      }

      if (
        this.isConfiguredConsoleApp(options.resolvedAppCid) &&
        !this.pendingConsoleReservedStart &&
        !this.hasActiveConfiguredConsoleSession()
      ) {
        this.pendingConsoleReservedStart = true;
        let released = false;
        return {
          consoleReserved: true,
          release: () => {
            if (!released) {
              released = true;
              this.pendingConsoleReservedStart = false;
            }
          },
        };
      }

      if (this.normalActiveSlotCount() < this.getMaxSessions()) {
        this.pendingNormalSessionStarts += 1;
        let released = false;
        return {
          consoleReserved: false,
          release: () => {
            if (!released) {
              released = true;
              this.pendingNormalSessionStarts = Math.max(
                0,
                this.pendingNormalSessionStarts - 1,
              );
            }
          },
        };
      }

      const ranked = rankReclaimCandidates(
        this.collectReclaimCandidateInputs(nowAfterSample),
        { trigger: "quota" },
      ).filter((c) => !attemptedSessionIds.has(c.sessionId));
      const top = ranked[0];
      if (!top) {
        break;
      }
      const victim = this.sessions.get(top.sessionId);
      if (!victim || victim.reclaimInProgress) {
        attemptedSessionIds.add(top.sessionId);
        continue;
      }

      victim.reclaimInProgress = true;
      attemptedSessionIds.add(victim.sessionId);
      const claimedEpoch = victim.lifecycleEpoch;

      // Phase 2: Async reclamation strictly outside capacity lock
      let outcome: ReclaimOutcome;
      try {
        const res = await this.reclaimSession(victim.sessionId, {
          trigger: "quota",
          claimedEpoch,
          alreadyClaimed: true,
        });
        outcome = res.outcome;
      } finally {
        // Phase 3: Synchronously release victim claim
        victim.reclaimInProgress = false;
      }

      if (
        outcome === "graceful" ||
        outcome === "force_killed" ||
        outcome === "exited_abnormally"
      ) {
        reclaimedCount += 1;
      } else {
        reclaimFailures.push({ sessionId: victim.sessionId, outcome });
      }
    }

    const finalNow = this.nowMs();
    const maxSessions = this.getMaxSessions();
    const activeCount = this.normalActiveSlotCount();
    const blockedSummary = this.computeBlockedCapacitySummary(finalNow);
    throw new SessionRegistryError(
      "MAX_SESSIONS_REACHED",
      `Maximum concurrent managed sessions (${String(maxSessions)}) reached (${String(activeCount)} active, no reclaimable background sessions available). Inspect with session_list, close a session with session_close, or release background retention with session_retention_set.`,
      {
        maxSessions,
        activeCount,
        reclaimAttempted: true,
        reclaimedCount,
        reclaimFailures,
        blockedSummary,
      },
    );
  }

  private evaluatePressureFromBatch(
    batch: MemorySnapshotBatch,
    policy: SessionPolicyConfig,
  ): SessionPressureMemorySummary {
    let managedSessionsMemoryBytes = 0;
    let knownMemorySessions = 0;
    let unknownMemorySessions = 0;

    for (const s of this.sessions.values()) {
      if (s.origin !== "daemon" || isSessionTerminal(s.status)) continue;
      const sample =
        s.pid !== null
          ? (batch.sessions.get(s.pid) ?? s.lastMemorySample)
          : null;
      if (sample && sample.memoryBytes !== null) {
        managedSessionsMemoryBytes += sample.memoryBytes;
        knownMemorySessions += 1;
      } else {
        unknownMemorySessions += 1;
      }
    }

    const nextBudgetState = evaluateBudgetHysteresis(
      this.budgetPressureState,
      managedSessionsMemoryBytes,
      policy.memoryLimitMb,
    );
    const nextHostState = evaluateHostHysteresis(
      this.hostPressureState,
      batch.host.usedPercent,
      policy.memoryPressureHighPercent,
      policy.memoryPressureLowPercent,
    );
    const nextCombined = maxPressureState(nextBudgetState, nextHostState);

    if (nextCombined !== this.combinedPressureState) {
      this.onDiagnostic(
        `[session] Memory pressure state transition: ${this.combinedPressureState} -> ${nextCombined} (budget=${nextBudgetState}, host=${nextHostState}, managedBytes=${String(managedSessionsMemoryBytes)}, hostUsedPercent=${String(batch.host.usedPercent)})`,
      );
    }

    this.budgetPressureState = nextBudgetState;
    this.hostPressureState = nextHostState;
    this.combinedPressureState = nextCombined;

    return {
      state: nextCombined,
      budgetState: nextBudgetState,
      hostState: nextHostState,
      sampledAt: batch.sampledAt,
      daemonRssBytes: batch.daemonRssBytes,
      managedSessionsMemoryBytes,
      knownMemorySessions,
      unknownMemorySessions,
      hostMemoryTotalBytes: batch.host.totalBytes,
      hostMemoryAvailableBytes: batch.host.availableBytes,
      hostMemoryUsedPercent: batch.host.usedPercent,
      hostMemorySource: batch.host.source,
      memoryLimitMb: policy.memoryLimitMb,
      memoryPressureHighPercent: policy.memoryPressureHighPercent,
      memoryPressureLowPercent: policy.memoryPressureLowPercent,
    };
  }

  private buildPressureSnapshotFromSummary(
    memoryPressure: SessionPressureMemorySummary,
    now: number,
    policy: SessionPolicyConfig,
  ): SessionPressureSnapshot {
    const candidates = this.collectReclaimCandidateInputs(now);
    const quotaCandidates = rankReclaimCandidates(candidates, {
      trigger: "quota",
    });
    const memoryTrigger: ReclaimTrigger =
      memoryPressure.state === "critical"
        ? "memory_critical"
        : "memory_pressure";
    const memoryCandidates = rankReclaimCandidates(candidates, {
      trigger: memoryTrigger,
      reclaimRetainedOnCritical: policy.reclaimRetainedOnCritical,
    });
    const consoleReservedActive =
      this.findConsoleReservedSessionId() !== null ||
      this.pendingConsoleReservedStart;

    return {
      sampledAt: memoryPressure.sampledAt,
      maxSessions: policy.maxManaged,
      activeSlots: this.activeSlotCount(),
      normalActiveSlots: this.normalActiveSlotCount(),
      consoleReservedActive,
      tierCounts: this.computeTierCounts(now),
      blockedSummary: this.computeBlockedCapacitySummary(now),
      memoryPressure,
      quotaCandidates,
      memoryCandidates,
      recentReclaims: this.getRecentReclaims(),
    };
  }

  async getPressureSnapshot(options?: {
    readonly refreshMemory?: boolean;
    readonly sampleMemory?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<SessionPressureSnapshot> {
    this.ensureMemoryMonitorArmed();
    const now = this.nowMs();
    const prune = this.pruneStaleViewportAttachments(now);
    if (prune.changed) {
      void this.persist();
    }
    const policy = this.getPolicyConfig();
    const batch =
      options?.sampleMemory === false
        ? (this.lastMemoryBatch ?? {
            sampledAt: new Date(now).toISOString(),
            daemonRssBytes: process.memoryUsage().rss,
            host: {
              totalBytes: null,
              availableBytes: null,
              usedPercent: null,
              sampledAt: new Date(now).toISOString(),
              source: "unavailable" as const,
            },
            sessions: new Map(),
          })
        : await this.refreshSessionMemorySamples({
            bypassCache: options?.refreshMemory === true,
            signal: options?.signal,
          });
    const memoryPressure = this.evaluatePressureFromBatch(batch, policy);
    return this.buildPressureSnapshotFromSummary(
      memoryPressure,
      this.nowMs(),
      policy,
    );
  }

  async evaluateMemoryPressure(options?: {
    readonly bypassCache?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly skipped: boolean;
    readonly state: MemoryPressureState;
    readonly reclaimed: readonly ReclaimEventRecord[];
    readonly snapshot: SessionPressureSnapshot;
  }> {
    if (this.memoryPressureCycleRunning || this.disposed || this.shuttingDown) {
      const now = this.nowMs();
      const policy = this.getPolicyConfig();
      const fallbackBatch: MemorySnapshotBatch = this.lastMemoryBatch ?? {
        sampledAt: new Date(now).toISOString(),
        daemonRssBytes: process.memoryUsage().rss,
        host: {
          totalBytes: null,
          availableBytes: null,
          usedPercent: null,
          sampledAt: new Date(now).toISOString(),
          source: "unavailable",
        },
        sessions: new Map(),
      };
      const memoryPressure = this.evaluatePressureFromBatch(
        fallbackBatch,
        policy,
      );
      return {
        skipped: true,
        state: this.combinedPressureState,
        reclaimed: [],
        snapshot: this.buildPressureSnapshotFromSummary(
          memoryPressure,
          now,
          policy,
        ),
      };
    }

    this.memoryPressureCycleRunning = true;
    try {
      const initialSnapshot = await this.getPressureSnapshot({
        refreshMemory: options?.bypassCache ?? true,
        ...(options?.signal ? { signal: options.signal } : {}),
      });

      let currentState = initialSnapshot.memoryPressure.state;
      if (currentState === "normal") {
        return {
          skipped: false,
          state: "normal",
          reclaimed: [],
          snapshot: initialSnapshot,
        };
      }

      const now = this.nowMs();
      if (
        this.lastMemoryReclaimAtMs !== null &&
        now - this.lastMemoryReclaimAtMs < DEFAULT_RECLAIM_COOLDOWN_MS
      ) {
        return {
          skipped: true,
          state: currentState,
          reclaimed: [],
          snapshot: initialSnapshot,
        };
      }

      const reclaimed: ReclaimEventRecord[] = [];
      let normalReclaimed = 0;
      let retainedReclaimed = 0;
      let attemptedAny = false;
      const attemptedSessionIds = new Set<string>();

      for (;;) {
        if (
          this.isDisposed() ||
          this.isShuttingDown() ||
          options?.signal?.aborted
        ) {
          break;
        }

        if (attemptedAny) {
          const updatedBatch = await this.refreshSessionMemorySamples({
            bypassCache: true,
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          const updatedPressure = this.evaluatePressureFromBatch(
            updatedBatch,
            this.getPolicyConfig(),
          );
          currentState = updatedPressure.state;
          if (currentState === "normal") {
            break;
          }
        }

        const latestPolicy = this.getPolicyConfig();
        const cycleNow = this.nowMs();
        const prune = this.pruneStaleViewportAttachments(cycleNow);
        if (prune.changed) {
          void this.persist();
        }

        const candidates = this.collectReclaimCandidateInputs(cycleNow);
        const normalRanked = rankReclaimCandidates(candidates, {
          trigger: "memory_pressure",
        }).filter((c) => !attemptedSessionIds.has(c.sessionId));

        let selected: ReclaimCandidateExplanation | undefined;
        let selectedTier: "background_reclaimable" | "background_retained" =
          "background_reclaimable";

        if (
          normalReclaimed < MAX_RECLAIM_PER_CYCLE &&
          normalRanked.length > 0
        ) {
          selected = normalRanked[0];
          selectedTier = "background_reclaimable";
        } else if (
          currentState === "critical" &&
          latestPolicy.reclaimRetainedOnCritical &&
          retainedReclaimed < MAX_RETAINED_RECLAIM_ON_CRITICAL
        ) {
          const allNormalRemaining = rankReclaimCandidates(candidates, {
            trigger: "memory_pressure",
          });
          if (allNormalRemaining.length === 0) {
            const criticalRanked = rankReclaimCandidates(candidates, {
              trigger: "memory_critical",
              reclaimRetainedOnCritical: true,
            }).filter(
              (c) =>
                c.lifecycleTier === "background_retained" &&
                !attemptedSessionIds.has(c.sessionId),
            );
            selected = criticalRanked[0];
            selectedTier = "background_retained";
          }
        }

        if (!selected) {
          break;
        }

        const victim = this.sessions.get(selected.sessionId);
        if (!victim || victim.reclaimInProgress) {
          attemptedSessionIds.add(selected.sessionId);
          continue;
        }

        victim.reclaimInProgress = true;
        const claimedEpoch = victim.lifecycleEpoch;
        attemptedAny = true;
        attemptedSessionIds.add(victim.sessionId);

        let res: {
          readonly outcome: ReclaimOutcome;
          readonly event: ReclaimEventRecord;
        };
        try {
          res = await this.reclaimSession(victim.sessionId, {
            trigger:
              currentState === "critical"
                ? "memory_critical"
                : "memory_pressure",
            claimedEpoch,
            reclaimRetainedOnCritical: latestPolicy.reclaimRetainedOnCritical,
            alreadyClaimed: true,
          });
        } finally {
          victim.reclaimInProgress = false;
        }

        reclaimed.push(res.event);
        if (
          res.outcome === "graceful" ||
          res.outcome === "force_killed" ||
          res.outcome === "exited_abnormally"
        ) {
          if (selectedTier === "background_retained") {
            retainedReclaimed += 1;
          } else {
            normalReclaimed += 1;
          }
        }
      }

      if (attemptedAny) {
        this.lastMemoryReclaimAtMs = this.nowMs();
      }

      const finalSnapshot = await this.getPressureSnapshot({
        refreshMemory: false,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      return {
        skipped: false,
        state: finalSnapshot.memoryPressure.state,
        reclaimed,
        snapshot: finalSnapshot,
      };
    } finally {
      this.memoryPressureCycleRunning = false;
    }
  }

  runMemoryPressureCycle(options?: {
    readonly bypassCache?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly skipped: boolean;
    readonly state: MemoryPressureState;
    readonly reclaimed: readonly ReclaimEventRecord[];
    readonly snapshot: SessionPressureSnapshot;
  }> {
    return this.evaluateMemoryPressure(options);
  }

  hasActiveWork(): boolean {
    if (
      this.pendingNormalSessionStarts > 0 ||
      this.pendingConsoleReservedStart
    ) {
      return true;
    }
    for (const s of this.sessions.values()) {
      if (this.isSessionConsumingSlot(s)) {
        return true;
      }
    }
    return false;
  }

  counts(): {
    readonly activeSessions: number;
    readonly detachedSessions: number;
    readonly crashedSessions: number;
    readonly disconnectedSessions: number;
    readonly interruptedSessions: number;
  } {
    let activeSessions = 0;
    let detachedSessions = 0;
    let crashedSessions = 0;
    let disconnectedSessions = 0;
    let interruptedSessions = 0;
    for (const s of this.sessions.values()) {
      if (s.status === "active" || s.status === "starting") activeSessions++;
      else if (s.status === "detached") detachedSessions++;
      else if (s.status === "crashed") crashedSessions++;
      else if (s.status === "disconnected") disconnectedSessions++;
      else if (s.status === "interrupted") interruptedSessions++;
    }
    return {
      activeSessions,
      detachedSessions,
      crashedSessions,
      disconnectedSessions,
      interruptedSessions,
    };
  }

  private toSummary(s: InternalSession): SessionSummary {
    const now = this.nowMs();
    const lifecycleTier = this.classifySessionTier(s, now);
    const activeRetention = this.hasActiveBackgroundRetention(s, now)
      ? s.backgroundRetention
      : null;
    const sample = s.lastMemorySample;
    return {
      sessionId: s.sessionId,
      mode: s.mode,
      origin: s.origin,
      status: s.status,
      target: s.target,
      bundleCid: s.bundleCid,
      appCid: s.appCid,
      assetsBundleCids: [...s.assetsBundleCids],
      runId: s.runId,
      readOnly: s.readOnly,
      webUrl: s.webUrl,
      viewUri: s.viewUri,
      pid: s.pid,
      revision: s.revision,
      checkpointsCount: s.checkpoints.length,
      openedAt: s.openedAt,
      updatedAt: s.updatedAt,
      lifecycleTier,
      reclaimable: lifecycleTier === "background_reclaimable",
      backgroundRetention: activeRetention,
      memoryBytes: sample ? sample.memoryBytes : null,
      memorySampledAt: sample ? sample.sampledAt : null,
      memorySource: sample ? sample.source : null,
      lastActivityAt: new Date(s.lastActivityAt).toISOString(),
      detachedAt:
        s.detachedAt !== null ? new Date(s.detachedAt).toISOString() : null,
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
      ...(s.saved !== undefined ? { saved: s.saved } : {}),
      ...(s.outputCid !== undefined ? { outputCid: s.outputCid } : {}),
      ...(s.error !== undefined ? { error: s.error } : {}),
    };
  }

  private toDetail(s: InternalSession): SessionDetail {
    return {
      ...this.toSummary(s),
      mcpUrl: s.mcpUrl,
      checkpoints: [...s.checkpoints],
      attachedViewports: [...s.attachedViewports.keys()],
      ...(s.published !== undefined ? { published: s.published } : {}),
    };
  }

  private toReadOnlySnapshot(s: InternalSession): SessionReadOnlySnapshot {
    const processAlive =
      s.pid === null
        ? null
        : s.status === "finished"
          ? false
          : this.isProcessAlive(s.pid);
    return {
      ...this.toDetail(s),
      swarm: s.swarm,
      confirmedCid: s.confirmedCid,
      dirty: s.dirty,
      pendingDraft: s.pendingDraft
        ? {
            baseCid: s.pendingDraft.baseCid,
            draftCid: s.pendingDraft.draftCid,
            updatedAt: s.pendingDraft.updatedAt,
          }
        : null,
      targetBaseCid: s.targetBaseCid,
      metadataSource:
        s.metadataSource ?? (s.revision !== null ? "mcp-tool" : "none"),
      sdkMetadata: s.sdkMetadata ?? null,
      candidateOutputCid: s.candidateOutputCid ?? null,
      processAlive,
      embeddedViewportCount: s.embeddedViewports.size,
      ephemeralOwnerSessionId:
        s.ephemeralLifecycle.kind === "managed"
          ? null
          : s.ephemeralLifecycle.ownerSessionId,
    };
  }

  /** Pure read-only snapshot; never connects downstream or mutates detached state. */
  snapshotSessions(options?: {
    readonly includeFinished?: boolean;
  }): readonly SessionReadOnlySnapshot[] {
    const includeFinished = options?.includeFinished ?? true;
    const result: SessionReadOnlySnapshot[] = [];
    for (const s of this.sessions.values()) {
      if (!includeFinished && s.status === "finished") continue;
      result.push(this.toReadOnlySnapshot(s));
    }
    return result;
  }

  snapshotSession(sessionId: string): SessionReadOnlySnapshot | null {
    const s = this.lookupSession(sessionId);
    return s ? this.toReadOnlySnapshot(s) : null;
  }

  verifySessionUiToken(sessionId: string, candidate: string): boolean {
    const session = this.lookupSession(sessionId);
    if (!session || !candidate) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(session.uiToken, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  getSessionUiToken(sessionId: string): string | null {
    return this.lookupSession(sessionId)?.uiToken ?? null;
  }

  getSessionBrowserHostPath(sessionId: string): string | null {
    const session = this.lookupSession(sessionId);
    if (!session) return null;
    if (
      !session.channelEndpoint &&
      !session.mcpUrl &&
      session.views.length === 0
    ) {
      return null;
    }
    return `/ui/sessions/${encodeURIComponent(session.sessionId)}?token=${session.uiToken}`;
  }

  getPreferredViewUri(sessionId: string): string | null {
    const session = this.lookupSession(sessionId);
    if (!session) return null;
    const toolViewUri =
      session.allTools.find((t) => t.uiResourceUri !== undefined)
        ?.uiResourceUri ?? null;
    return toolViewUri ?? session.viewUri ?? session.views[0]?.uri ?? null;
  }

  getSessionBrowserSnapshot(sessionId: string): SessionBrowserSnapshot | null {
    const session = this.lookupSession(sessionId);
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      status: session.status,
      target: session.target,
      bundleCid: session.bundleCid,
      appCid: session.appCid,
      readOnly: session.readOnly,
      confirmedCid: session.confirmedCid ?? session.bundleCid,
      dirty: session.dirty,
      pendingDraft: session.pendingDraft,
      webUrl: session.webUrl,
      viewUri: session.viewUri,
      preferredViewUri: this.getPreferredViewUri(session.sessionId),
      views: [...session.views],
      ...(session.saved !== undefined ? { saved: session.saved } : {}),
      ...(session.outputCid !== undefined
        ? { outputCid: session.outputCid }
        : {}),
      ...(session.error !== undefined ? { error: session.error } : {}),
      updatedAt: session.updatedAt,
      ...(session.reason ? { reason: session.reason } : {}),
      ...(session.endedAt !== undefined ? { endedAt: session.endedAt } : {}),
    };
  }

  private resetSessionAssetBundles(session: InternalSession): void {
    this.revokeViewGrants(session.sessionId);
    session.assetsBundleCids = [];
    session.primaryAssetsBundleCid = null;
    session.resolvedAssetBundles.clear();
    session.inlineAssetViews.clear();
    session.assetsBundleResolvedRoots.clear();
    session.assetsBundleResolvedForAppCid = null;
  }

  private getRequiredAssetRoots(session: InternalSession): string[] {
    if (session.views.length === 0) {
      return [DEFAULT_APP_ASSET_ROOT];
    }
    const roots = new Set<string>();
    for (const view of session.views) {
      if (session.invalidAssetRootViewUris.has(view.uri)) {
        continue;
      }
      const root =
        view.assetRoot !== undefined
          ? normalizeAssetRootPath(view.assetRoot)
          : DEFAULT_APP_ASSET_ROOT;
      if (root !== null) {
        roots.add(root);
      }
    }
    return [...roots];
  }

  private syncSessionAssetBundleSummary(
    session: InternalSession,
    requiredRoots: readonly string[],
  ): void {
    const uniqueCids: string[] = [];
    const seen = new Set<string>();
    for (const root of requiredRoots) {
      const bundle = session.resolvedAssetBundles.get(root);
      if (bundle && !seen.has(bundle.assetsBundleCid)) {
        seen.add(bundle.assetsBundleCid);
        uniqueCids.push(bundle.assetsBundleCid);
      }
    }
    session.assetsBundleCids = uniqueCids;

    const preferredUri = this.getPreferredViewUri(session.sessionId);
    const preferredView = preferredUri
      ? session.views.find((v) => v.uri === preferredUri)
      : session.views[0];
    const preferredRoot =
      preferredView && !session.invalidAssetRootViewUris.has(preferredView.uri)
        ? (preferredView.assetRoot ?? DEFAULT_APP_ASSET_ROOT)
        : DEFAULT_APP_ASSET_ROOT;
    session.primaryAssetsBundleCid =
      session.resolvedAssetBundles.get(preferredRoot)?.assetsBundleCid ??
      session.resolvedAssetBundles.get(DEFAULT_APP_ASSET_ROOT)
        ?.assetsBundleCid ??
      uniqueCids[0] ??
      null;
  }

  private async ensureAppAssetsBundleResolved(
    session: InternalSession,
  ): Promise<void> {
    if (!this.runHost?.resolveAppAssetsBundle) return;

    for (;;) {
      if (isSessionTerminal(session.status)) {
        this.resetSessionAssetBundles(session);
        return;
      }

      const appCidToResolve = session.appCid;
      if (!appCidToResolve) {
        this.resetSessionAssetBundles(session);
        return;
      }

      if (
        session.assetsBundleResolvedForAppCid !== null &&
        session.assetsBundleResolvedForAppCid !== appCidToResolve
      ) {
        this.resetSessionAssetBundles(session);
      }

      const requiredRoots = this.getRequiredAssetRoots(session);
      const missingRoots = requiredRoots.filter(
        (root) => !session.assetsBundleResolvedRoots.has(root),
      );

      if (missingRoots.length === 0) {
        session.assetsBundleResolvedForAppCid = appCidToResolve;
        this.syncSessionAssetBundleSummary(session, requiredRoots);
        return;
      }

      const resolveKey = `${appCidToResolve}::${missingRoots.join(",")}`;
      if (
        session.assetsBundleResolvePromise &&
        session.assetsBundleResolvingKey === resolveKey
      ) {
        try {
          await session.assetsBundleResolvePromise;
        } catch {
          return;
        }
        if (
          session.appCid === appCidToResolve &&
          !isSessionTerminal(session.status)
        ) {
          const updatedRoots = this.getRequiredAssetRoots(session);
          const stillMissing = updatedRoots.filter(
            (root) => !session.assetsBundleResolvedRoots.has(root),
          );
          if (stillMissing.length === 0) {
            this.syncSessionAssetBundleSummary(session, updatedRoots);
            return;
          }
        }
        continue;
      }

      if (session.assetsBundleResolvePromise) {
        try {
          await session.assetsBundleResolvePromise;
        } catch {
          // Re-evaluate after previous in-flight resolution finishes.
        }
        continue;
      }

      const runHost = this.runHost;
      const rootsToFetch = [...missingRoots];
      const task = (async (): Promise<void> => {
        const results = await Promise.all(
          rootsToFetch.map(async (root) => {
            const resolved = await runHost.resolveAppAssetsBundle!(
              appCidToResolve,
              root,
            );
            return { root, resolved };
          }),
        );
        if (
          session.appCid !== appCidToResolve ||
          isSessionTerminal(session.status)
        ) {
          if (isSessionTerminal(session.status)) {
            this.resetSessionAssetBundles(session);
          }
          return;
        }
        session.assetsBundleResolvedForAppCid = appCidToResolve;
        for (const { root, resolved } of results) {
          session.assetsBundleResolvedRoots.add(root);
          if (!resolved) {
            session.resolvedAssetBundles.delete(root);
            continue;
          }
          const canonical = canonicalizeCid(resolved.assetsBundleCid);
          if (!canonical) {
            session.resolvedAssetBundles.delete(root);
            continue;
          }
          session.resolvedAssetBundles.set(root, {
            assetsBundleCid: canonical,
            htmlEntries: [...resolved.htmlEntries],
          });
        }
        const currentRequired = this.getRequiredAssetRoots(session);
        this.syncSessionAssetBundleSummary(session, currentRequired);
      })();

      session.assetsBundleResolvePromise = task;
      session.assetsBundleResolvingKey = resolveKey;

      try {
        await task;
      } catch {
        return;
      } finally {
        if (session.assetsBundleResolvePromise === task) {
          session.assetsBundleResolvePromise = undefined;
          session.assetsBundleResolvingKey = null;
        }
      }

      if (
        session.appCid === appCidToResolve &&
        !isSessionTerminal(session.status)
      ) {
        const updatedRoots = this.getRequiredAssetRoots(session);
        const stillMissing = updatedRoots.filter(
          (root) => !session.assetsBundleResolvedRoots.has(root),
        );
        if (stillMissing.length === 0) {
          this.syncSessionAssetBundleSummary(session, updatedRoots);
          return;
        }
      }
    }
  }

  hasActiveAssetBundleCid(cid: string): boolean {
    const canonical = canonicalizeCid(cid);
    if (!canonical) return false;
    for (const s of this.sessions.values()) {
      if (s.status !== "active" && s.status !== "detached") continue;
      if (s.assetsBundleCids.includes(canonical)) {
        return true;
      }
      for (const inline of s.inlineAssetViews.values()) {
        if (inline.cid === canonical) return true;
      }
    }
    return false;
  }

  private readonly viewGrants = new Map<
    string,
    {
      sessionId: string;
      runId: string;
      viewUri: string;
      path: string;
      embedId?: string;
      staticSessionToken?: string;
      staticModesKey?: string;
      expires: number;
    }
  >();

  revokeViewGrants(sessionId: string, embedId?: string): void {
    for (const [key, g] of this.viewGrants) {
      if (g.sessionId === sessionId && (!embedId || g.embedId === embedId))
        this.viewGrants.delete(key);
    }
  }

  renewViewGrantsForEmbed(
    sessionId: string,
    embedId: string,
    expiresAtMs: number,
  ): void {
    for (const g of this.viewGrants.values()) {
      if (
        g.sessionId === sessionId &&
        g.embedId === embedId &&
        expiresAtMs > g.expires
      ) {
        g.expires = expiresAtMs;
      }
    }
  }

  sweepExpiredViewGrants(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, g] of this.viewGrants) {
      if (g.expires <= nowMs) {
        this.viewGrants.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  resolveViewGrant(key: string, path: string): VerifiedViewGrant | null {
    const g = this.viewGrants.get(key);
    if (!g || g.path !== path) return null;
    const nowMs = Date.now();
    const s = this.sessions.get(g.sessionId);
    const att = g.embedId ? s?.embeddedViewports.get(g.embedId) : undefined;
    if (
      !s ||
      s.runId !== g.runId ||
      g.expires <= nowMs ||
      (g.embedId &&
        (att?.viewUri !== g.viewUri ||
          att.surfaceToken.kind !== "scoped-token" ||
          att.surfaceToken.expiresAtMs <= nowMs)) ||
      !s.views.some((view) => view.uri === g.viewUri) ||
      this.assetEntryPath(g.sessionId, g.viewUri) !== path
    ) {
      this.viewGrants.delete(key);
      return null;
    }
    const allowEmbedFrames = this.isSessionEmbedCapable(g.sessionId);
    const staticGrant = this.staticContentRegistry.getSessionGrantInfo(
      g.sessionId,
    );
    if (!allowEmbedFrames && !staticGrant) {
      this.viewGrants.delete(key);
      return null;
    }
    if (
      (g.staticSessionToken ?? undefined) !==
        (staticGrant?.sessionToken ?? undefined) ||
      (g.staticModesKey ?? "") !== (staticGrant?.modesKey ?? "")
    ) {
      this.viewGrants.delete(key);
      return null;
    }
    // Slide viewGrant TTL on valid access in lockstep with embedToken's sliding window.
    const slidingExpires = nowMs + this.embedManager.limits.surfaceTokenTtlMs;
    const embedExpires =
      att?.surfaceToken.kind === "scoped-token"
        ? att.surfaceToken.expiresAtMs
        : 0;
    g.expires = Math.max(g.expires, slidingExpires, embedExpires);
    return {
      allowEmbedFrames,
      ...(staticGrant?.assetsPrefix !== undefined
        ? { staticAssetsPrefix: staticGrant.assetsPrefix }
        : {}),
      ...(staticGrant?.documentPrefix !== undefined
        ? { staticDocumentPrefix: staticGrant.documentPrefix }
        : {}),
    };
  }

  verifyViewGrant(key: string, path: string): boolean {
    return this.resolveViewGrant(key, path) !== null;
  }

  async readStaticContentNode(
    path: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<UnixfsNode | null> {
    if (!this.runHost?.readStaticContentNode) {
      return null;
    }
    return await this.runHost.readStaticContentNode(path, options);
  }

  createStaticContentChannel(
    sessionId: string,
    runId: string | null = null,
  ): KernelChannelHandler {
    return createStaticContentKernelChannelHandler(this.staticContentRegistry, {
      sessionId,
      runId,
      getPort: () => this.getDaemonPortFn?.() ?? null,
      readNode: (path, options) => this.readStaticContentNode(path, options),
      retainCid: async (cid, signal) => {
        const effectiveRunId =
          runId ?? this.lookupSession(sessionId)?.runId ?? null;
        if (effectiveRunId && this.runHost?.retainStaticContentCid) {
          await this.runHost.retainStaticContentCid(
            effectiveRunId,
            cid,
            signal,
          );
        }
      },
    });
  }

  async registerInlineAssetHtml(
    sessionId: string,
    viewUri: string,
    html: string,
  ): Promise<string> {
    const session = this.requireSession(sessionId);
    const bytes = new TextEncoder().encode(html);
    if (bytes.byteLength > this.maxInlineAssetViewBytes) {
      throw new SessionRegistryError(
        "INLINE_ASSET_TOO_LARGE",
        `Inline UI HTML view "${viewUri}" (${String(bytes.byteLength)} bytes) exceeds per-view limit of ${String(this.maxInlineAssetViewBytes)} bytes.`,
        {
          sessionId: session.sessionId,
          viewUri,
          byteLength: bytes.byteLength,
          maxBytes: this.maxInlineAssetViewBytes,
        },
      );
    }
    const previous = session.inlineAssetViews.get(viewUri);
    let existingTotal = 0;
    for (const [uri, entry] of session.inlineAssetViews) {
      if (uri !== viewUri) {
        existingTotal += entry.bytes.byteLength;
      }
    }
    if (existingTotal + bytes.byteLength > this.maxInlineAssetTotalBytes) {
      throw new SessionRegistryError(
        "INLINE_ASSET_TOO_LARGE",
        `Session "${session.sessionId}" inline UI HTML views (${String(existingTotal + bytes.byteLength)} bytes) exceed per-session limit of ${String(this.maxInlineAssetTotalBytes)} bytes.`,
        {
          sessionId: session.sessionId,
          viewUri,
          totalBytes: existingTotal + bytes.byteLength,
          maxTotalBytes: this.maxInlineAssetTotalBytes,
        },
      );
    }
    const digest = await sha256.digest(bytes);
    const cid = CID.createV1(0x55, digest).toString();
    if (previous && previous.cid !== cid) {
      for (const [key, grant] of this.viewGrants) {
        if (grant.sessionId === session.sessionId && grant.viewUri === viewUri)
          this.viewGrants.delete(key);
      }
    }
    session.inlineAssetViews.set(viewUri, { cid, bytes });
    if (previous && previous.cid !== cid)
      session.assetsBundleCids = session.assetsBundleCids.filter(
        (asset) => asset !== previous.cid,
      );
    if (!session.assetsBundleCids.includes(cid)) {
      session.assetsBundleCids.push(cid);
    }
    return cid;
  }

  async readActiveAssetBundleFile(
    cid: string,
    relativePath: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<ReadAssetBundleFileResult> {
    const canonical = canonicalizeCid(cid);
    if (!canonical || !this.hasActiveAssetBundleCid(canonical)) {
      return { kind: "not-found" };
    }
    for (const s of this.sessions.values()) {
      if (s.status !== "active" && s.status !== "detached") continue;
      for (const inline of s.inlineAssetViews.values()) {
        if (inline.cid !== canonical) continue;
        if (relativePath !== "index.html") {
          return { kind: "not-found" };
        }
        if (
          options?.maxBytes !== undefined &&
          inline.bytes.byteLength > options.maxBytes
        ) {
          return { kind: "too-large", maxBytes: options.maxBytes };
        }
        return { kind: "file", bytes: inline.bytes };
      }
    }
    if (!this.runHost?.readAssetBundleFile) {
      return { kind: "not-found" };
    }
    return await this.runHost.readAssetBundleFile(
      canonical,
      relativePath,
      options,
    );
  }

  resolveViewFramePath(
    sessionId: string,
    viewUri?: string,
    embedId?: string | null,
  ): string | null {
    const uri = viewUri ?? this.getPreferredViewUri(sessionId);
    const path = this.assetEntryPath(sessionId, uri ?? undefined);
    const s = this.lookupSession(sessionId);
    const allowEmbedFrames = s
      ? this.isSessionEmbedCapable(s.sessionId)
      : false;
    const staticGrant = s
      ? this.staticContentRegistry.getSessionGrantInfo(s.sessionId)
      : null;
    if (
      !path ||
      !uri ||
      !s?.runId ||
      (!allowEmbedFrames && !staticGrant) ||
      embedId === null ||
      !s.views.some((view) => view.uri === uri) ||
      !/\.html?$/i.test(path)
    )
      return path;
    if (embedId && s.embeddedViewports.get(embedId)?.viewUri !== uri)
      return null;
    const staticSessionToken = staticGrant?.sessionToken;
    const staticModesKey = staticGrant?.modesKey ?? "";
    const nowMs = Date.now();
    const att = embedId ? s.embeddedViewports.get(embedId) : undefined;
    const embedExpires =
      att?.surfaceToken.kind === "scoped-token"
        ? att.surfaceToken.expiresAtMs
        : 0;
    const nextExpires = Math.max(
      nowMs + this.embedManager.limits.surfaceTokenTtlMs,
      embedExpires,
    );
    for (const [key, g] of this.viewGrants) {
      if (g.expires <= nowMs) this.viewGrants.delete(key);
      else if (
        g.sessionId === s.sessionId &&
        g.viewUri === uri &&
        g.embedId === embedId &&
        g.path === path &&
        (g.staticSessionToken ?? undefined) === staticSessionToken &&
        (g.staticModesKey ?? "") === staticModesKey
      ) {
        g.expires = Math.max(g.expires, nextExpires);
        return `${path}?viewGrant=${key}`;
      }
    }
    const key = randomBytes(24).toString("base64url");
    this.viewGrants.set(key, {
      sessionId: s.sessionId,
      runId: s.runId,
      viewUri: uri,
      path,
      ...(embedId ? { embedId } : {}),
      ...(staticSessionToken !== undefined ? { staticSessionToken } : {}),
      ...(staticModesKey.length > 0 ? { staticModesKey } : {}),
      expires: nextExpires,
    });
    return `${path}?viewGrant=${key}`;
  }

  private assetEntryPath(sessionId: string, viewUri?: string): string | null {
    const session = this.lookupSession(sessionId);
    if (!session) return null;
    if (session.status !== "active" && session.status !== "detached") {
      return null;
    }

    const effectiveViewUri =
      viewUri ?? this.getPreferredViewUri(session.sessionId);
    const view = effectiveViewUri
      ? session.views.find((v) => v.uri === effectiveViewUri)
      : undefined;

    if (view && session.invalidAssetRootViewUris.has(view.uri)) {
      return null;
    }

    const effectiveRoot =
      view?.assetRoot !== undefined
        ? normalizeAssetRootPath(view.assetRoot)
        : DEFAULT_APP_ASSET_ROOT;
    if (effectiveRoot) {
      const resolvedBundle = session.resolvedAssetBundles.get(effectiveRoot);
      if (resolvedBundle) {
        let entryPath: string | null = null;
        if (view?.assetEntry !== undefined) {
          entryPath = normalizeRelativeAssetPath(view.assetEntry);
          if (entryPath !== null) {
            const rootPrefix = `${effectiveRoot}/`;
            if (entryPath.startsWith(rootPrefix)) {
              entryPath = entryPath.slice(rootPrefix.length);
            } else if (entryPath.startsWith("resources/")) {
              entryPath = null;
            }
          }
        }
        if (entryPath === null && session.views.length <= 1) {
          if (resolvedBundle.htmlEntries.includes("index.html")) {
            entryPath = "index.html";
          } else if (resolvedBundle.htmlEntries.length === 1) {
            entryPath = normalizeRelativeAssetPath(
              resolvedBundle.htmlEntries[0],
            );
          }
        }
        if (entryPath !== null) {
          const encodedEntry = entryPath
            .split("/")
            .map((seg) => encodeURIComponent(seg))
            .join("/");
          return `${STATIC_ASSET_ROUTE_PREFIX}${encodeURIComponent(resolvedBundle.assetsBundleCid)}/${encodedEntry}`;
        }
      }
    }

    if (effectiveViewUri) {
      const inline = session.inlineAssetViews.get(effectiveViewUri);
      if (inline) {
        return `${STATIC_ASSET_ROUTE_PREFIX}${encodeURIComponent(inline.cid)}/index.html`;
      }
    }

    return null;
  }

  resolveViewFrameUrl(sessionId: string, viewUri?: string): string | null {
    const framePath = this.resolveViewFramePath(sessionId, viewUri);
    if (!framePath) return null;
    const port = this.getDaemonPortFn?.() ?? null;
    if (!port || port <= 0) return null;
    return `http://127.0.0.1:${String(port)}${framePath}`;
  }

  /** Accept typed SDK metadata bound strictly to the caller's own runId. */
  reportOpenSessionMetadata(
    runId: string,
    report: OpenSessionMetadataReportInput,
  ): boolean {
    let target: InternalSession | undefined;
    for (const candidate of this.sessions.values()) {
      if (candidate.runId === runId) {
        target = candidate;
        break;
      }
    }
    if (!target) return false;
    if (
      !Number.isSafeInteger(report.sequence) ||
      report.sequence < 1 ||
      !Number.isSafeInteger(report.revision) ||
      report.revision < 0
    ) {
      return false;
    }
    const previous = target.sdkMetadata;
    if (previous) {
      if (report.sequence <= previous.sequence) return false;
      if (report.revision < previous.revision) return false;
    }
    const receivedAt = new Date().toISOString();
    const resolvedConfirmedCid =
      typeof report.confirmedCid === "string" && report.confirmedCid.length > 0
        ? report.confirmedCid
        : (target.confirmedCid ?? report.inputCid);
    target.sdkMetadata = {
      sequence: report.sequence,
      revision: report.revision,
      status: report.status,
      inputCid: report.inputCid,
      confirmedCid: resolvedConfirmedCid,
      lastSavedRevision: report.lastSavedRevision ?? null,
      dirty: report.dirty,
      changedFromInput: report.changedFromInput,
      outcomeStatus: report.outcome?.status ?? null,
      receivedAt,
    };
    target.metadataSource = "sdk-report";
    target.revision = report.revision;
    target.confirmedCid = resolvedConfirmedCid;
    target.dirty = Boolean(report.dirty);
    if (report.checkpoint) {
      const exists = target.checkpoints.some(
        (cp) =>
          cp.bundleCid === report.checkpoint!.bundleCid &&
          cp.revision === report.checkpoint!.revision,
      );
      if (!exists) {
        target.checkpoints.push({
          bundleCid: report.checkpoint.bundleCid,
          revision: report.checkpoint.revision,
          createdAt: receivedAt,
        });
      }
    }
    if (
      (report.outcome?.status === "finished" ||
        report.outcome?.status === "closed") &&
      "bundleCid" in report.outcome &&
      typeof report.outcome.bundleCid === "string"
    ) {
      target.candidateOutputCid = report.outcome.bundleCid;
      target.confirmedCid = report.outcome.bundleCid;
    } else if (resolvedConfirmedCid) {
      target.candidateOutputCid = resolvedConfirmedCid;
    }
    if (report.targetBaseCid !== undefined) {
      target.targetBaseCid = report.targetBaseCid;
    }
    target.updatedAt = receivedAt;
    this.emitSessionState(target);
    return true;
  }

  /** Update live targetBaseCid and confirmedCid after a successful host saveOpenTarget and broadcast. */
  notifyOpenTargetSaved(
    runId: string,
    newCid: string,
    confirmedCid: string = newCid,
  ): boolean {
    for (const candidate of this.sessions.values()) {
      if (candidate.runId === runId) {
        candidate.targetBaseCid = newCid;
        candidate.confirmedCid = confirmedCid;
        candidate.pendingDraft = null;
        candidate.updatedAt = new Date().toISOString();
        this.emitSessionState(candidate);
        return true;
      }
    }
    return false;
  }

  /** Update live pendingDraft metadata for a session bound to runId and broadcast. */
  notifyPendingDraft(
    runId: string,
    draft: OpenPendingDraftDescriptor | null,
  ): boolean {
    for (const candidate of this.sessions.values()) {
      if (candidate.runId === runId) {
        candidate.pendingDraft = draft;
        candidate.updatedAt = new Date().toISOString();
        this.emitSessionState(candidate);
        return true;
      }
    }
    return false;
  }

  private buildSessionStateEvent(s: InternalSession): SessionStateEvent {
    return {
      sessionId: s.sessionId,
      eventSeq: s.eventSeq,
      status: s.status,
      revision: s.revision,
      confirmedCid: s.confirmedCid ?? s.bundleCid,
      dirty: s.dirty,
      pendingDraft: s.pendingDraft,
      targetBaseCid: s.targetBaseCid,
      saved: Boolean(s.saved),
      outputCid: s.outputCid ?? null,
      error: s.error ?? null,
      updatedAt: s.updatedAt,
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
    };
  }

  private buildWaitResult(s: InternalSession): SessionWaitResult {
    const status =
      s.status === "interrupted"
        ? "interrupted"
        : s.status === "disconnected"
          ? "disconnected"
          : s.status === "crashed"
            ? "crashed"
            : "finished";
    const exitCode =
      status !== "finished" ? s.exitCode || 1 : (s.exitCode ?? 0);
    return {
      sessionId: s.sessionId,
      status,
      exitCode,
      saved: Boolean(s.saved),
      outputCid: s.outputCid ?? null,
      error: s.error ?? null,
    };
  }

  private emitSessionState(s: InternalSession): void {
    s.eventSeq += 1;
    const event = this.buildSessionStateEvent(s);
    for (const listener of [...s.eventListeners]) {
      try {
        listener(event);
      } catch {
        // Ignore individual subscriber errors.
      }
    }
    if (isSessionTerminal(s.status) || s.status === "disconnected") {
      const waitResult = this.buildWaitResult(s);
      const waiters = [...s.exitWaiters];
      s.exitWaiters.clear();
      for (const wake of waiters) {
        try {
          wake(waitResult);
        } catch {
          // Ignore waiter callback errors.
        }
      }
    }
  }

  getSessionStateEvent(sessionId: string): SessionStateEvent | null {
    const s = this.lookupSession(sessionId);
    return s ? this.buildSessionStateEvent(s) : null;
  }

  subscribeSessionEvents(
    sessionId: string,
    listener: (event: SessionStateEvent) => void,
  ): () => void {
    const s = this.requireSession(sessionId);
    s.eventListeners.add(listener);
    return () => {
      s.eventListeners.delete(listener);
    };
  }

  waitForSessionEvent(
    sessionId: string,
    afterSeq = 0,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<{ readonly event: SessionStateEvent; readonly changed: boolean }> {
    const s = this.requireSession(sessionId);
    const clampedTimeout = Math.max(0, Math.min(25_000, Math.floor(timeoutMs)));
    if (
      s.eventSeq > afterSeq ||
      isSessionTerminal(s.status) ||
      s.status === "disconnected" ||
      clampedTimeout === 0
    ) {
      return Promise.resolve({
        event: this.buildSessionStateEvent(s),
        changed: s.eventSeq > afterSeq,
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({
        event: this.buildSessionStateEvent(s),
        changed: false,
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (event: SessionStateEvent, changed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.eventListeners.delete(onEvent);
        signal?.removeEventListener("abort", onAbort);
        resolve({ event, changed });
      };
      const onEvent = (event: SessionStateEvent) => {
        if (
          event.eventSeq > afterSeq ||
          isSessionTerminal(event.status) ||
          event.status === "disconnected"
        ) {
          finish(event, event.eventSeq > afterSeq);
        }
      };
      const onAbort = () => {
        finish(this.buildSessionStateEvent(s), s.eventSeq > afterSeq);
      };
      const timer = setTimeout(() => {
        finish(this.buildSessionStateEvent(s), s.eventSeq > afterSeq);
      }, clampedTimeout);
      timer.unref();
      s.eventListeners.add(onEvent);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  waitForSessionExit(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionWaitResult> {
    const s = this.requireSession(sessionId);
    if (isSessionTerminal(s.status) || s.status === "disconnected") {
      return Promise.resolve(this.buildWaitResult(s));
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new HostError("Wait aborted.", 130, "CANCELLED", "session"),
      );
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onExit = (result: SessionWaitResult) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        s.exitWaiters.delete(onExit);
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new HostError("Wait aborted.", 130, "CANCELLED", "session"),
        );
      };
      s.exitWaiters.add(onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private modelVisibleTools(s: InternalSession): AppToolSpec[] {
    return s.allTools.filter((tool) => tool.visibility.includes("model"));
  }

  private requireSession(sessionId: string): InternalSession {
    const s = this.lookupSession(sessionId);
    if (!s) {
      throw new SessionRegistryError(
        "SESSION_NOT_FOUND",
        `Session "${sessionId}" not found. Call session_list to inspect available sessions.`,
        { sessionId },
      );
    }
    return s;
  }

  private async ensureDownstreamConnected(
    session: InternalSession,
  ): Promise<DownstreamMcpClient> {
    if (isSessionUnavailable(session.status)) {
      throw new SessionRegistryError(
        "SESSION_CLOSED",
        `Session "${session.sessionId}" is in status "${session.status}" and cannot connect to downstream MCP.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.downstreamClient && session.toolsLoaded) {
      return session.downstreamClient;
    }
    if (session.connectingPromise) {
      return session.connectingPromise;
    }
    if (!session.mcpUrl && !session.channelEndpoint) {
      throw new SessionRegistryError(
        "SESSION_NO_MCP",
        `Session "${session.sessionId}" does not expose a downstream MCP endpoint.`,
        { sessionId: session.sessionId },
      );
    }

    const connectTask = (async (): Promise<DownstreamMcpClient> => {
      let client = session.downstreamClient;
      let createdHere = false;
      try {
        if (!client) {
          const capabilities: ClientCapabilities = {
            extensions: {
              [MCP_APPS_EXTENSION_ID]: {
                mimeTypes: [MCP_APPS_MIME_TYPE],
              },
            },
          };
          const channelEndpoint = session.channelEndpoint;
          client = await withTimeout(
            (signal) =>
              channelEndpoint
                ? this.createDownstreamClientFromChannelFn(
                    channelEndpoint,
                    capabilities,
                    {
                      signal,
                      timeoutMs: this.startupTimeoutMs,
                    },
                  )
                : this.createDownstreamClientFn(session.mcpUrl!, capabilities, {
                    signal,
                    timeoutMs: this.startupTimeoutMs,
                  }),
            this.startupTimeoutMs,
            `Downstream MCP connect for session ${session.sessionId}`,
          );
          createdHere = true;
          if (isSessionUnavailable(session.status)) {
            throw new SessionRegistryError(
              "SESSION_CLOSED",
              `Session "${session.sessionId}" transitioned to "${session.status}" while connecting to downstream MCP.`,
              { sessionId: session.sessionId, status: session.status },
            );
          }
        }
        if (!session.toolsLoaded) {
          const [toolsRes, resourcesRes] = await withTimeout(
            (signal) =>
              Promise.all([
                client!.listTools({ signal }),
                client!.listResources({ signal }),
              ]),
            this.startupTimeoutMs,
            `Downstream MCP discovery for session ${session.sessionId}`,
          );
          if (isSessionUnavailable(session.status)) {
            throw new SessionRegistryError(
              "SESSION_CLOSED",
              `Session "${session.sessionId}" transitioned to "${session.status}" during downstream MCP discovery.`,
              { sessionId: session.sessionId, status: session.status },
            );
          }
          session.allTools = toolsRes.tools.map(toAppToolSpec);
          const viewsMap = new Map<string, AppViewSpec>();
          const declaredResources = new Set<string>();
          const invalidAssetRootViewUris = new Set<string>();
          for (const r of resourcesRes.resources) {
            declaredResources.add(r.uri);
            if (r.uri.startsWith("ui://")) {
              const uiMeta =
                isRecord(r._meta) && isRecord(r._meta.ui)
                  ? r._meta.ui
                  : undefined;
              const rawAssetEntry = uiMeta?.assetEntry;
              const assetEntry = normalizeRelativeAssetPath(rawAssetEntry);
              const rawAssetRoot = uiMeta?.assetRoot;
              const assetRoot = normalizeAssetRootPath(rawAssetRoot);
              if (rawAssetRoot !== undefined && assetRoot === null) {
                invalidAssetRootViewUris.add(r.uri);
              }
              viewsMap.set(r.uri, {
                uri: r.uri,
                name: r.name,
                ...(r.description !== undefined
                  ? { description: r.description }
                  : {}),
                ...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
                ...(assetRoot !== null ? { assetRoot } : {}),
                ...(assetEntry !== null ? { assetEntry } : {}),
              });
            }
          }
          for (const tool of toolsRes.tools) {
            const toolViewUri = extractToolResourceUri(tool);
            if (toolViewUri) {
              declaredResources.add(toolViewUri);
              if (!viewsMap.has(toolViewUri)) {
                viewsMap.set(toolViewUri, {
                  uri: toolViewUri,
                  name: tool.name,
                  mimeType: MCP_APPS_MIME_TYPE,
                });
              }
            }
          }
          this.revokeViewGrants(session.sessionId);
          session.views = [...viewsMap.values()];
          session.invalidAssetRootViewUris = invalidAssetRootViewUris;
          session.declaredResources = declaredResources;
          const primaryToolViewUri =
            session.allTools.find((t) => t.uiResourceUri !== undefined)
              ?.uiResourceUri ?? null;
          session.viewUri = primaryToolViewUri ?? session.views[0]?.uri ?? null;
          session.readOnly = inferReadOnly(session.allTools, session.mode);
          session.toolsLoaded = true;
        }
        await this.ensureAppAssetsBundleResolved(session);
        session.downstreamClient = client;
        return client;
      } catch (cause) {
        if (createdHere && client) {
          await client.close().catch(() => {});
        }
        throw cause;
      }
    })().finally(() => {
      if (session.connectingPromise === connectTask) {
        session.connectingPromise = undefined;
      }
    });

    session.connectingPromise = connectTask;
    return connectTask;
  }

  private isUserCloseActive(
    session: InternalSession,
    claimedEpoch: number,
  ): boolean {
    return (
      session.userCloseRequested || session.lastUserCloseEpoch > claimedEpoch
    );
  }

  private createSessionRetentionHandler(
    sessionId: string,
  ): ContextRetentionHandler {
    return {
      set: (params) => {
        const res = this.setSessionRetention(sessionId, {
          reason: params.reason,
          ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
          owner: "app",
        });
        return res.retention;
      },
      release: () => {
        this.releaseSessionRetention(sessionId, { owner: "app" });
      },
    };
  }

  private startManagedAppFor(
    prepared: PreparedRun,
    sessionId: string,
    openBrowser?: boolean,
  ): ManagedDaemonApp {
    const retentionHandler = this.createSessionRetentionHandler(sessionId);
    if (this.startManagedAppFn) {
      return this.startManagedAppFn(prepared, {
        sessionId,
        ...(openBrowser !== undefined ? { openBrowser } : {}),
        graceMs: this.graceMs,
        onDiagnostic: this.onDiagnostic,
        retentionHandler,
      });
    }
    if (!this.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const embedChannel = this.createEmbedChannel(sessionId);
    const staticChannel = this.createStaticContentChannel(
      sessionId,
      prepared.runId,
    );
    const extraChannels = new Map<string, KernelChannelHandler>([
      [IPAB_EMBED_CHANNEL_NAME, embedChannel],
      [IPAB_STATIC_CHANNEL_NAME, staticChannel],
    ]);
    return startInProcessManagedApp(this.runHost, prepared, {
      sessionId,
      ...(openBrowser !== undefined ? { openBrowser } : {}),
      graceMs: this.graceMs,
      onDiagnostic: this.onDiagnostic,
      extraChannels,
      retentionHandler,
    });
  }

  private maybeOpenBrowserForSession(session: InternalSession): void {
    if (session.webUrl) {
      try {
        this.openBrowserUrlFn?.(session.webUrl);
      } catch (cause) {
        this.onDiagnostic(
          `[session][${session.sessionId}] Failed to open browser URL: ${formatError(cause)}`,
        );
      }
      return;
    }
    if (session.channelEndpoint || session.mcpUrl) {
      const hostPath = this.getSessionBrowserHostPath(session.sessionId);
      const daemonPort = this.getDaemonPortFn?.() ?? null;
      if (hostPath && daemonPort && daemonPort > 0) {
        const browserUrl = `http://127.0.0.1:${daemonPort}${hostPath}`;
        try {
          this.openBrowserUrlFn?.(browserUrl);
        } catch (cause) {
          this.onDiagnostic(
            `[session][${session.sessionId}] Failed to open browser host URL: ${formatError(cause)}`,
          );
        }
      }
    }
  }

  private findReusableSession(
    reuseKey: string,
    eligible?: (id: string) => boolean,
  ): InternalSession | undefined {
    for (const s of this.sessions.values()) {
      if (s.mode !== "open") continue;
      if (s.reuseKey !== reuseKey) continue;
      if (eligible && !eligible(s.sessionId)) continue;
      if (s.status !== "active" && s.status !== "detached") continue;
      if (s.pid !== null && !this.isProcessAlive(s.pid)) continue;
      return s;
    }
    return undefined;
  }

  private async resolveExecSingletonApp(params: SessionExecParams): Promise<{
    readonly cid: string;
    readonly singleton: boolean;
  } | null> {
    const classified = classifyAppReference(params.app);
    if (classified.kind === "builtin") {
      rejectBuiltinAppReference(classified.raw);
    }
    if (classified.kind === "invalid") {
      throw invalidAppReferenceError(classified.raw);
    }
    if (classified.kind === "explicit-local-path") {
      return null;
    }
    let resolved: string | null =
      classified.kind === "cid" || classified.kind === "ipfs-cid"
        ? classified.cid
        : null;
    if (!resolved && this.runHost?.resolveExecAppReference) {
      resolved = canonicalizeCid(
        await this.runHost.resolveExecAppReference({
          app: classified.raw,
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(params.swarmExplicit !== undefined
            ? { swarmExplicit: params.swarmExplicit }
            : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
        }),
      );
    }
    if (!resolved) return null;
    return {
      cid: resolved,
      singleton:
        (await this.runHost?.readExecAppSessionPolicy?.(resolved)) ?? false,
    };
  }

  private findReusableSingletonSession(
    cid: string,
  ): InternalSession | undefined {
    let selected: InternalSession | undefined;
    for (const session of this.sessions.values()) {
      if (
        session.mode !== "exec" ||
        session.origin !== "daemon" ||
        !session.owned ||
        (session.status !== "active" && session.status !== "detached") ||
        !session.appCid ||
        canonicalizeCid(session.appCid) !== cid ||
        (session.pid !== null && !this.isProcessAlive(session.pid))
      ) {
        continue;
      }
      if (
        !selected ||
        (session.status === "active" && selected.status !== "active") ||
        (session.status === selected.status &&
          (session.openedAt < selected.openedAt ||
            (session.openedAt === selected.openedAt &&
              session.sessionId < selected.sessionId)))
      ) {
        selected = session;
      }
    }
    return selected;
  }

  private assertSingletonExecArgv(
    requested: readonly string[] | undefined,
    running: readonly string[] | undefined,
  ): void {
    if (
      requested?.length &&
      running !== undefined &&
      (requested.length !== running.length ||
        requested.some((arg, index) => arg !== running[index]))
    ) {
      throw new SessionRegistryError(
        "SESSION_ID_CONFLICT",
        "This singleton App already has an active session with different App arguments; close it explicitly before starting with new arguments.",
      );
    }
  }

  private async attachReusableSession(
    session: InternalSession,
    options: {
      readonly viewportId?: string;
      readonly openBrowser?: boolean;
    },
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: true;
  }> {
    let changed = false;
    this.promoteEphemeralSession(session.sessionId);
    const now = this.nowMs();
    if (options.viewportId) {
      session.attachedViewports.set(options.viewportId, now);
      session.hasEverAttachedClient = true;
      session.lifecycleEpoch += 1;
    }
    if (this.activateSession(session)) {
      changed = true;
    }
    session.updatedAt = new Date(now).toISOString();
    if (changed) {
      await this.persist();
      this.emitSessionState(session);
    }
    await this.ensureAppAssetsBundleResolved(session);
    if (options.openBrowser === true) {
      this.maybeOpenBrowserForSession(session);
    }
    return {
      session: this.toSummary(session),
      tools: summarizeToolsForInline(this.modelVisibleTools(session)),
      views: [...session.views],
      reused: true,
    };
  }

  private async launchDaemonSession(
    mode: SessionMode,
    prepared: PreparedRun,
    meta: {
      readonly target: string | null;
      readonly swarm: string | null;
      readonly openBrowser?: boolean;
      readonly viewportId?: string;
      readonly reuseKey?: string | null;
      readonly targetBaseCid?: string | null;
      readonly ephemeralLifecycle?: EphemeralSessionLifecycle;
      readonly signal?: AbortSignal;
      readonly execArgv?: readonly string[];
    },
    reservedSlot?: {
      readonly release: () => void;
      readonly consoleReserved: boolean;
    },
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
  }> {
    let localSlot:
      | { readonly release: () => void; readonly consoleReserved: boolean }
      | undefined;
    if (!reservedSlot) {
      localSlot = await this.acquireCapacitySlot({
        resolvedAppCid: prepared.appCid,
        signal: meta.signal,
      });
    }
    const effectiveSlot = reservedSlot ?? localSlot;
    const sessionId = prepared.runId.trim();
    if (!sessionId) {
      localSlot?.release();
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        "Prepared run is missing a canonical runId.",
      );
    }
    if (this.sessions.has(sessionId)) {
      localSlot?.release();
      throw new SessionRegistryError(
        "SESSION_ID_CONFLICT",
        `Session "${sessionId}" already exists in registry.`,
        { sessionId },
      );
    }
    const nowMs = this.nowMs();
    const now = new Date(nowMs).toISOString();
    const initialViewports = new Map<string, number>();
    if (meta.viewportId) {
      initialViewports.set(meta.viewportId, nowMs);
    }

    const session: InternalSession = {
      sessionId,
      uiToken: randomBytes(32).toString("hex"),
      mode,
      origin: "daemon",
      status: "starting",
      target: meta.target,
      swarm: meta.swarm,
      bundleCid: prepared.targetCid ?? null,
      appCid: prepared.appCid,
      assetsBundleCids: [],
      primaryAssetsBundleCid: null,
      resolvedAssetBundles: new Map(),
      inlineAssetViews: new Map(),
      assetsBundleResolvedRoots: new Set(),
      invalidAssetRootViewUris: new Set(),
      assetsBundleResolvedForAppCid: null,
      runId: prepared.runId,
      readOnly: false,
      webUrl: null,
      mcpUrl: null,
      viewUri: null,
      pid: null,
      revision: null,
      checkpoints: [],
      openedAt: now,
      updatedAt: now,
      allTools: [],
      views: [],
      declaredResources: new Set<string>(),
      supportsOpenSave: mode === "open",
      toolsLoaded: false,
      attachedViewports: initialViewports,
      attachedBrowserClients: new Set<string>(),
      embeddedViewports: new Map<string, EmbedAttachment>(),
      childEmbedIds: new Set<string>(),
      ephemeralLifecycle: meta.ephemeralLifecycle ?? { kind: "managed" },
      openedAtMs: nowMs,
      hasEverAttachedClient: Boolean(meta.viewportId),
      lastActivityAt: nowMs,
      detachedAt: null,
      backgroundRetention: null,
      lifecycleEpoch: 0,
      userCloseRequested: false,
      lastUserCloseEpoch: -1,
      userCloseInFlightCount: 0,
      reclaimInProgress: false,
      usedConsoleReservedSlot: effectiveSlot?.consoleReserved === true,
      lastMemorySample: null,
      pendingKillReasonCode: null,
      pendingKillError: null,
      confirmedCid: prepared.targetCid ?? null,
      dirty: false,
      pendingDraft: null,
      cliCapabilities: new Set<string>(),
      cliAckWaiters: [],
      cliCloseWaiters: [],
      reuseKey: meta.reuseKey ?? null,
      ...(meta.execArgv !== undefined ? { execArgv: meta.execArgv } : {}),
      targetBaseCid:
        meta.targetBaseCid ?? prepared.openTarget?.initialCid ?? null,
      eventSeq: 0,
      eventListeners: new Set(),
      exitCode: null,
      exitWaiters: new Set(),
    };
    let resolveStartup!: () => void;
    const startupPromise = new Promise<void>((resolve) => {
      resolveStartup = resolve;
    });
    session.startupPromise = startupPromise;

    effectiveSlot?.release();
    this.sessions.set(sessionId, session);
    await this.persist();

    let managedApp: ManagedDaemonApp | undefined;
    try {
      managedApp = this.startManagedAppFor(
        prepared,
        sessionId,
        meta.openBrowser,
      );
      session.managedApp = managedApp;
      session.owned = true;
      session.pid = managedApp.pid;

      void managedApp.exited.then((exit) => {
        session.settledExit = exit;
        if (
          session.closingPromise === undefined &&
          session.status !== "starting" &&
          !isSessionTerminal(session.status)
        ) {
          this.applyManagedAppExit(session, exit);
        }
      });

      const readyResult = await withTimeout(
        () => managedApp!.ready,
        this.startupTimeoutMs,
        `Starting ${mode} app for session ${sessionId}`,
        meta.signal,
      );
      meta.signal?.throwIfAborted();
      if ("kind" in readyResult && readyResult.kind === "exited") {
        // Non-MCP batch exec App finished before opening an MCP channel.
        const exit = await managedApp.exited;
        session.settledExit = exit;
        if (!isSessionTerminal(session.status)) {
          session.exitCode = exit.exitCode;
          session.outputCid = exit.outputCid ?? null;
          session.saved = false;
          if (exit.cancelled) {
            this.setStatus(
              session,
              "finished",
              "user_cancelled",
              "daemon",
              null,
              exit,
            );
          } else if (isGracefulManagedExit(exit)) {
            this.setStatus(
              session,
              "finished",
              "completed",
              "app_exit",
              null,
              exit,
            );
          } else if (isExternalInterruption(exit.code, exit.signal)) {
            this.setStatus(
              session,
              "interrupted",
              "external_interrupt",
              "app_exit",
              exit.error ?? "App execution was interrupted.",
              exit,
            );
          } else {
            this.setStatus(
              session,
              "crashed",
              "app_error",
              "app_exit",
              exit.error ??
                `App process exited with code ${String(exit.exitCode)}${exit.signal ? ` (signal=${exit.signal})` : ""}.`,
              { code: effectiveManagedExitCode(exit), signal: exit.signal },
            );
          }
          session.exitCode = exit.exitCode;
          session.updatedAt = new Date().toISOString();
          await this.persist();
          this.emitSessionState(session);
        }
        return {
          session: this.toSummary(session),
          tools: [],
          views: [],
        };
      }
      if ("kind" in readyResult) {
        session.webUrl = null;
        session.mcpUrl = null;
        session.channelEndpoint = readyResult.endpoint;
        if (
          isRecord(readyResult.metadata) &&
          isRecord(readyResult.metadata.lifecycle) &&
          readyResult.metadata.lifecycle.kind === "open-v1"
        ) {
          session.supportsOpenSave = true;
        }
        session.unsubChannelClose = readyResult.endpoint.onClose(() => {
          if (session.status === "active" || session.status === "detached") {
            void this.disconnectSession(
              sessionId,
              "App channel disconnected.",
            ).catch((cause: unknown) => {
              this.onDiagnostic(
                `[session][${sessionId}] ${formatError(cause)}`,
              );
            });
          }
        });
        await this.ensureDownstreamConnected(session);
      } else {
        session.webUrl = readyResult.interfaces.web?.url ?? null;
        session.mcpUrl = readyResult.interfaces.mcp?.url ?? null;
        if (readyResult.bundleCid) session.bundleCid = readyResult.bundleCid;
        if (readyResult.appCid) session.appCid = readyResult.appCid;

        if (session.mcpUrl) {
          await this.ensureDownstreamConnected(session);
        }
      }

      await this.ensureAppAssetsBundleResolved(session);
      if (session.settledExit && !isSessionTerminal(session.status)) {
        this.applyManagedAppExit(session, session.settledExit);
      } else if (
        session.status === "starting" &&
        session.pendingKillReasonCode === null
      ) {
        const activeNow = this.nowMs();
        session.status = "active";
        session.lastActivityAt = activeNow;
        session.updatedAt = new Date(activeNow).toISOString();
        if (!this.isSessionEffectivelyForeground(session, activeNow)) {
          this.scheduleIdleTimer(session);
        }
        await this.persist();
        this.emitSessionState(session);
      }

      if (meta.openBrowser === true && !session.webUrl) {
        this.maybeOpenBrowserForSession(session);
      }

      return {
        session: this.toSummary(session),
        tools: summarizeToolsForInline(this.modelVisibleTools(session)),
        views: [...session.views],
      };
    } catch (cause) {
      const takenOverByCloseOrKill =
        session.closingPromise !== undefined ||
        session.pendingKillReasonCode !== null ||
        session.status !== "starting";
      if (!takenOverByCloseOrKill) {
        session.unsubChannelClose?.();
        session.unsubChannelClose = undefined;
        session.channelEndpoint = undefined;
        const client = session.downstreamClient;
        session.downstreamClient = undefined;
        await client?.close().catch(() => {});
        if (managedApp) {
          await managedApp
            .close({ cancel: true, reason: formatError(cause) })
            .catch(() => {});
        } else if (this.runHost) {
          await this.runHost
            .cancelRun(prepared.runId, {
              exitCode: 1,
              reason: formatError(cause),
            })
            .catch(() => {});
        }
        this.releaseSessionScope(session);
        this.sessions.delete(sessionId);
        await this.persist();
      }
      throw cause;
    } finally {
      session.startupPromise = undefined;
      resolveStartup();
    }
  }

  async openSession(
    params: SessionOpenParams,
    viewportId?: string,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: boolean;
  }> {
    if (!this.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }

    const resolvedTarget = await this.resolveTarget(params.target);
    const rawApp = params.app;

    let preResolved: ResolvedOpenTarget | undefined;
    if (this.runHost.resolveOpenTarget) {
      preResolved = await this.runHost.resolveOpenTarget({
        target: resolvedTarget,
        ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
        ...(params.swarmExplicit !== undefined
          ? { swarmExplicit: params.swarmExplicit }
          : {}),
        ...(rawApp !== undefined ? { appCid: rawApp } : {}),
        ...(params.appLocalFallbackPath !== undefined
          ? { appLocalFallbackPath: params.appLocalFallbackPath }
          : {}),
        ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
        ...(params.raw !== undefined ? { raw: params.raw } : {}),
      });
    }

    const reuseKey = preResolved?.reuseKey ?? null;

    // 1. Check reusable active/detached session & in-flight coalescing unless newSession is true.
    if (!params.newSession && reuseKey !== null) {
      const existing = this.findReusableSession(reuseKey);
      if (existing) {
        return await this.attachReusableSession(existing, {
          ...(viewportId !== undefined ? { viewportId } : {}),
          ...(params.openBrowser !== undefined
            ? { openBrowser: params.openBrowser }
            : {}),
        });
      }

      const inFlight = this.inFlightOpenByKey.get(reuseKey);
      if (inFlight) {
        inFlight.attachWaiter?.();
        const created = await inFlight.promise;
        const targetSession = this.sessions.get(created.session.sessionId);
        if (
          targetSession &&
          targetSession.mode === "open" &&
          (targetSession.status === "active" ||
            targetSession.status === "detached") &&
          (targetSession.pid === null || this.isProcessAlive(targetSession.pid))
        ) {
          return await this.attachReusableSession(targetSession, {
            ...(viewportId !== undefined ? { viewportId } : {}),
            ...(params.openBrowser !== undefined
              ? { openBrowser: params.openBrowser }
              : {}),
          });
        }
      }
    }

    const launchTask = (async (): Promise<{
      readonly session: SessionSummary;
      readonly tools: AppToolInlineSummary[];
      readonly views: readonly AppViewSpec[];
      readonly reused: boolean;
    }> => {
      let slot:
        | { readonly release: () => void; readonly consoleReserved: boolean }
        | undefined;
      let prepared: PreparedRun | undefined;
      let handedOff = false;
      try {
        slot = await this.acquireCapacitySlot({
          resolvedAppCid: preResolved?.appCid ?? rawApp,
        });
        prepared = await this.runHost!.prepareRun({
          origin: "open",
          target: preResolved?.normalizedTarget ?? resolvedTarget,
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(params.swarmExplicit !== undefined
            ? { swarmExplicit: params.swarmExplicit }
            : {}),
          ...(rawApp !== undefined ? { appCid: rawApp } : {}),
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          ...(params.raw !== undefined ? { raw: params.raw } : {}),
          ...(params.log !== undefined ? { log: params.log } : {}),
          ...(preResolved !== undefined ? { preResolved } : {}),
          history: true,
          retain: true,
        });
        handedOff = true;
        const launched = await this.launchDaemonSession(
          "open",
          prepared,
          {
            target: preResolved?.targetLabel ?? params.target,
            swarm: preResolved?.swarmUrl ?? params.swarm ?? null,
            reuseKey,
            targetBaseCid:
              preResolved?.openTarget?.initialCid ??
              prepared.openTarget?.initialCid ??
              null,
            ...(params.openBrowser !== undefined
              ? { openBrowser: params.openBrowser }
              : {}),
            ...(viewportId !== undefined ? { viewportId } : {}),
          },
          slot,
        );
        return { ...launched, reused: false };
      } catch (cause) {
        if (prepared && !handedOff) {
          await this.runHost!.cancelRun(prepared.runId, {
            exitCode: 1,
            reason: formatError(cause),
          }).catch(() => {});
        }
        throw cause;
      } finally {
        slot?.release();
      }
    })();

    if (!params.newSession && reuseKey !== null) {
      const entry = { promise: launchTask, ownerSessionId: null };
      this.inFlightOpenByKey.set(reuseKey, entry);
      void launchTask
        .finally(() => {
          if (this.inFlightOpenByKey.get(reuseKey) === entry) {
            this.inFlightOpenByKey.delete(reuseKey);
          }
        })
        .catch(() => {});
    }

    return await launchTask;
  }

  async execSession(
    params: SessionExecParams,
    viewportId?: string,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: boolean;
  }> {
    if (!this.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const singletonApp = await this.resolveExecSingletonApp(params);
    const attach = async (result: {
      readonly session: SessionSummary;
      readonly tools: AppToolInlineSummary[];
      readonly views: readonly AppViewSpec[];
    }) => {
      const session = this.sessions.get(result.session.sessionId);
      if (
        session &&
        (session.status === "active" || session.status === "detached")
      ) {
        return this.attachReusableSession(session, {
          ...(viewportId !== undefined ? { viewportId } : {}),
          ...(params.openBrowser !== undefined
            ? { openBrowser: params.openBrowser }
            : {}),
        });
      }
      return { ...result, reused: true };
    };
    if (singletonApp?.singleton) {
      const existing = this.findReusableSingletonSession(singletonApp.cid);
      if (existing) {
        this.assertSingletonExecArgv(params.argv, existing.execArgv);
        return attach({
          session: this.toSummary(existing),
          tools: summarizeToolsForInline(this.modelVisibleTools(existing)),
          views: [...existing.views],
        });
      }
      const inFlight = this.inFlightSingletonByCid.get(singletonApp.cid);
      if (inFlight) {
        this.assertSingletonExecArgv(params.argv, inFlight.argv);
        return attach(await inFlight.promise);
      }
    }
    const launch = async () => {
      let slot:
        | { readonly release: () => void; readonly consoleReserved: boolean }
        | undefined;
      let prepared: PreparedRun | undefined;
      let handedOff = false;
      try {
        const resolvedApp = singletonApp ? singletonApp.cid : params.app.trim();
        slot = await this.acquireCapacitySlot({
          resolvedAppCid: resolvedApp,
        });
        prepared = await this.runHost!.prepareRun({
          origin: "exec",
          appCid: resolvedApp,
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(params.swarmExplicit !== undefined
            ? { swarmExplicit: params.swarmExplicit }
            : {}),
          ...(params.argv !== undefined ? { argv: params.argv } : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          ...(params.log !== undefined ? { log: params.log } : {}),
          history: true,
          retain: true,
        });
        handedOff = true;
        return await this.launchDaemonSession(
          "exec",
          prepared,
          {
            target: null,
            swarm: params.swarm ?? null,
            reuseKey: null,
            targetBaseCid: null,
            ...(singletonApp?.singleton
              ? { execArgv: [...(params.argv ?? [])] }
              : {}),
            ...(params.openBrowser !== undefined
              ? { openBrowser: params.openBrowser }
              : {}),
            ...(viewportId !== undefined ? { viewportId } : {}),
          },
          slot,
        );
      } catch (cause) {
        if (prepared && !handedOff) {
          await this.runHost!.cancelRun(prepared.runId, {
            exitCode: 1,
            reason: formatError(cause),
          }).catch(() => {});
        }
        throw cause;
      } finally {
        slot?.release();
      }
    };
    if (!singletonApp?.singleton) return { ...(await launch()), reused: false };
    const entry = { promise: launch(), argv: [...(params.argv ?? [])] };
    this.inFlightSingletonByCid.set(singletonApp.cid, entry);
    try {
      return { ...(await entry.promise), reused: false };
    } finally {
      if (this.inFlightSingletonByCid.get(singletonApp.cid) === entry) {
        this.inFlightSingletonByCid.delete(singletonApp.cid);
      }
    }
  }

  async reserveCliEmbedParent(
    params: RegisterCliSessionParams & { runId: string },
  ): Promise<void> {
    const existing = this.sessions.get(params.runId);
    if (existing) {
      if (
        existing.runId !== params.runId ||
        existing.origin !== "cli" ||
        existing.appCid !== params.appCid ||
        !existing.owned
      )
        throw new EmbedSessionError(
          "EMBED_FORBIDDEN",
          "Run has no eligible CLI parent.",
        );
      return;
    }
    await this.registerCliSession(params, true);
  }

  async registerCliSession(
    params: RegisterCliSessionParams,
    reservation = false,
  ): Promise<SessionSummary> {
    const runId =
      typeof params.runId === "string" && params.runId.trim().length > 0
        ? params.runId.trim()
        : null;
    const explicitSessionId =
      typeof params.sessionId === "string" && params.sessionId.trim().length > 0
        ? params.sessionId.trim()
        : null;
    let sessionId: string;
    if (runId !== null) {
      if (explicitSessionId !== null && explicitSessionId !== runId) {
        throw new SessionRegistryError(
          "VALIDATION_ERROR",
          `Explicit sessionId "${explicitSessionId}" does not match runId "${runId}".`,
          { sessionId: explicitSessionId, runId },
          2,
        );
      }
      sessionId = runId;
    } else if (explicitSessionId !== null) {
      if (!isUuid(explicitSessionId)) {
        throw new SessionRegistryError(
          "VALIDATION_ERROR",
          `Field "sessionId" must be a valid UUID when "runId" is not provided.`,
          { sessionId: explicitSessionId },
          2,
        );
      }
      sessionId = explicitSessionId;
    } else {
      sessionId = randomUUID();
    }
    const reserved = this.sessions.get(sessionId);
    if (
      reserved?.embedReservation &&
      runId &&
      reserved.runId === runId &&
      reserved.mode === params.mode &&
      reserved.owned &&
      !reservation
    ) {
      delete reserved.embedReservation;
      reserved.mcpUrl = params.mcpUrl ?? null;
      reserved.webUrl = params.webUrl ?? null;
      reserved.pid = params.pid ?? null;
      for (const cap of params.capabilities ?? [])
        reserved.cliCapabilities.add(cap);
      if (reserved.mcpUrl) await this.ensureDownstreamConnected(reserved);
      await this.persist();
      return this.toSummary(reserved);
    }
    if (this.sessions.has(sessionId)) {
      throw new SessionRegistryError(
        "SESSION_ID_CONFLICT",
        `Session "${sessionId}" already exists in registry.`,
        { sessionId },
      );
    }
    const slot = await this.acquireCapacitySlot({
      resolvedAppCid: params.appCid ?? undefined,
    });
    try {
      if (this.sessions.has(sessionId)) {
        throw new SessionRegistryError(
          "SESSION_ID_CONFLICT",
          `Session "${sessionId}" already exists in registry.`,
          { sessionId },
        );
      }
      const nowMs = this.nowMs();
      const now = new Date(nowMs).toISOString();

      const session: InternalSession = {
        sessionId,
        uiToken: randomBytes(32).toString("hex"),
        mode: params.mode,
        origin: "cli",
        status: "active",
        owned: true,
        embedReservation: reservation,
        target: params.target ?? null,
        swarm: null,
        bundleCid: params.bundleCid ?? null,
        appCid: params.appCid ?? null,
        assetsBundleCids: [],
        primaryAssetsBundleCid: null,
        resolvedAssetBundles: new Map(),
        inlineAssetViews: new Map(),
        assetsBundleResolvedRoots: new Set(),
        invalidAssetRootViewUris: new Set(),
        assetsBundleResolvedForAppCid: null,
        runId,
        readOnly: params.readOnly ?? params.mode === "exec",
        webUrl: params.webUrl ?? null,
        mcpUrl: params.mcpUrl ?? null,
        viewUri: null,
        pid: params.pid ?? null,
        revision: params.revision ?? null,
        checkpoints: [],
        openedAt: now,
        updatedAt: now,
        allTools: [],
        views: [],
        declaredResources: new Set<string>(),
        supportsOpenSave: params.mode === "open",
        toolsLoaded: false,
        attachedViewports: new Map<string, number>(),
        attachedBrowserClients: new Set<string>(),
        embeddedViewports: new Map<string, EmbedAttachment>(),
        childEmbedIds: new Set<string>(),
        ephemeralLifecycle: { kind: "managed" },
        openedAtMs: nowMs,
        hasEverAttachedClient: false,
        lastActivityAt: nowMs,
        detachedAt: null,
        backgroundRetention: null,
        lifecycleEpoch: 0,
        userCloseRequested: false,
        lastUserCloseEpoch: -1,
        userCloseInFlightCount: 0,
        reclaimInProgress: false,
        usedConsoleReservedSlot: slot.consoleReserved,
        lastMemorySample: null,
        pendingKillReasonCode: null,
        pendingKillError: null,
        confirmedCid: params.bundleCid ?? null,
        dirty: false,
        pendingDraft: null,
        cliCapabilities: new Set<string>(params.capabilities ?? []),
        cliAckWaiters: [],
        cliCloseWaiters: [],
        reuseKey: null,
        targetBaseCid: null,
        eventSeq: 0,
        eventListeners: new Set(),
        exitCode: null,
        exitWaiters: new Set(),
      };
      this.sessions.set(sessionId, session);
      slot.release();
      if (session.mcpUrl) {
        await this.ensureDownstreamConnected(session).catch(
          (cause: unknown) => {
            this.onDiagnostic(
              `[session][${sessionId}] Deferred downstream MCP discovery: ${formatError(cause)}`,
            );
          },
        );
      }
      await this.ensureAppAssetsBundleResolved(session);
      await this.persist();
      return this.toSummary(session);
    } finally {
      slot.release();
    }
  }

  async registerCliChannelSession(
    params: RegisterCliChannelSessionParams,
  ): Promise<{
    readonly session: SessionSummary;
    readonly browserHostPath: string | null;
  }> {
    if (this.shuttingDown) {
      throw new SessionRegistryError(
        "DAEMON_SHUTTING_DOWN",
        "Daemon is shutting down; retry after it restarts.",
      );
    }
    const runId = params.runId.trim();
    if (!runId) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        'Field "runId" is required for CLI channel session registration.',
        {},
        2,
      );
    }
    const explicitSessionId =
      typeof params.sessionId === "string" && params.sessionId.trim().length > 0
        ? params.sessionId.trim()
        : null;
    if (explicitSessionId !== null && explicitSessionId !== runId) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Explicit sessionId "${explicitSessionId}" does not match runId "${runId}".`,
        { sessionId: explicitSessionId, runId },
        2,
      );
    }
    const sessionId = runId;
    const existing = this.sessions.get(sessionId);
    if (existing) {
      const isEligibleForReconnect = (candidate: InternalSession): boolean =>
        candidate.origin === "cli" &&
        candidate.runId === runId &&
        (candidate.status === "disconnected" ||
          (candidate.status === "active" &&
            Boolean(candidate.embedReservation) &&
            candidate.mode === params.mode)) &&
        (!candidate.channelEndpoint || candidate.channelEndpoint.closed);

      if (isEligibleForReconnect(existing)) {
        let reconnectSlot:
          | { readonly release: () => void; readonly consoleReserved: boolean }
          | undefined;
        if (!existing.owned) {
          reconnectSlot = await this.acquireCapacitySlot({
            resolvedAppCid: existing.appCid ?? params.appCid ?? undefined,
          });
        }
        try {
          if (reconnectSlot) {
            if (this.sessions.get(sessionId) !== existing) {
              throw new SessionRegistryError(
                "SESSION_NOT_FOUND",
                `Session "${sessionId}" no longer exists in registry.`,
                { sessionId },
              );
            }
            if (existing.owned || !isEligibleForReconnect(existing)) {
              throw new SessionRegistryError(
                "SESSION_ID_CONFLICT",
                `Session "${sessionId}" is no longer eligible for unowned reconnect.`,
                { sessionId },
              );
            }
          }
          const now = new Date(this.nowMs()).toISOString();
          existing.unsubChannelClose?.();
          delete existing.embedReservation;
          existing.pid = params.pid ?? existing.pid;
          for (const cap of params.capabilities ?? [])
            existing.cliCapabilities.add(cap);
          if (
            isRecord(params.metadata) &&
            isRecord(params.metadata.lifecycle) &&
            params.metadata.lifecycle.kind === "open-v1"
          )
            existing.supportsOpenSave = true;
          existing.channelEndpoint = params.channelEndpoint;
          existing.downstreamClient = undefined;
          existing.toolsLoaded = false;
          existing.status = "active";
          existing.owned = true;
          if (reconnectSlot) {
            existing.usedConsoleReservedSlot = reconnectSlot.consoleReserved;
          }
          delete existing.reason;
          existing.error = null;
          existing.exitCode = null;
          existing.updatedAt = now;
          reconnectSlot?.release();
          existing.unsubChannelClose = params.channelEndpoint.onClose(() => {
            if (
              existing.status === "active" ||
              existing.status === "detached"
            ) {
              void this.disconnectSession(
                sessionId,
                "CLI channel stream disconnected.",
              ).catch((cause: unknown) => {
                this.onDiagnostic(
                  `[session][${sessionId}] ${formatError(cause)}`,
                );
              });
            }
          });
          await this.ensureAppAssetsBundleResolved(existing);
          await this.persist();
          this.emitSessionState(existing);
          return {
            session: this.toSummary(existing),
            browserHostPath: this.getSessionBrowserHostPath(sessionId),
          };
        } finally {
          reconnectSlot?.release();
        }
      }
      throw new SessionRegistryError(
        "SESSION_ID_CONFLICT",
        `Session "${sessionId}" already exists in registry.`,
        { sessionId },
      );
    }
    const slot = await this.acquireCapacitySlot({
      resolvedAppCid: params.appCid ?? undefined,
    });
    try {
      if (this.sessions.has(sessionId)) {
        throw new SessionRegistryError(
          "SESSION_ID_CONFLICT",
          `Session "${sessionId}" already exists in registry.`,
          { sessionId },
        );
      }
      const nowMs = this.nowMs();
      const now = new Date(nowMs).toISOString();
      const hasOpenV1Lifecycle =
        isRecord(params.metadata) &&
        isRecord(params.metadata.lifecycle) &&
        params.metadata.lifecycle.kind === "open-v1";

      const session: InternalSession = {
        sessionId,
        uiToken: randomBytes(32).toString("hex"),
        mode: params.mode,
        origin: "cli",
        status: "active",
        target: params.target ?? null,
        swarm: null,
        bundleCid: params.bundleCid ?? null,
        appCid: params.appCid ?? null,
        assetsBundleCids: [],
        primaryAssetsBundleCid: null,
        resolvedAssetBundles: new Map(),
        inlineAssetViews: new Map(),
        assetsBundleResolvedRoots: new Set(),
        invalidAssetRootViewUris: new Set(),
        assetsBundleResolvedForAppCid: null,
        runId,
        readOnly: params.readOnly ?? params.mode === "exec",
        webUrl: null,
        mcpUrl: null,
        channelEndpoint: params.channelEndpoint,
        viewUri: null,
        pid: params.pid ?? null,
        revision: null,
        checkpoints: [],
        openedAt: now,
        updatedAt: now,
        allTools: [],
        views: [],
        declaredResources: new Set<string>(),
        supportsOpenSave: params.mode === "open" || hasOpenV1Lifecycle,
        toolsLoaded: false,
        attachedViewports: new Map<string, number>(),
        attachedBrowserClients: new Set<string>(),
        embeddedViewports: new Map<string, EmbedAttachment>(),
        childEmbedIds: new Set<string>(),
        ephemeralLifecycle: { kind: "managed" },
        openedAtMs: nowMs,
        hasEverAttachedClient: false,
        lastActivityAt: nowMs,
        detachedAt: null,
        backgroundRetention: null,
        lifecycleEpoch: 0,
        userCloseRequested: false,
        lastUserCloseEpoch: -1,
        userCloseInFlightCount: 0,
        reclaimInProgress: false,
        usedConsoleReservedSlot: slot.consoleReserved,
        lastMemorySample: null,
        pendingKillReasonCode: null,
        pendingKillError: null,
        confirmedCid: params.bundleCid ?? null,
        dirty: false,
        pendingDraft: null,
        cliCapabilities: new Set<string>(params.capabilities ?? []),
        cliAckWaiters: [],
        cliCloseWaiters: [],
        reuseKey: null,
        targetBaseCid: null,
        eventSeq: 0,
        eventListeners: new Set(),
        exitCode: null,
        exitWaiters: new Set(),
      };
      session.unsubChannelClose = params.channelEndpoint.onClose(() => {
        if (session.status === "active" || session.status === "detached") {
          void this.disconnectSession(
            sessionId,
            "CLI channel stream disconnected.",
          ).catch((cause: unknown) => {
            this.onDiagnostic(`[session][${sessionId}] ${formatError(cause)}`);
          });
        }
      });
      this.sessions.set(sessionId, session);
      session.owned = true;
      slot.release();
      await this.ensureAppAssetsBundleResolved(session);
      await this.persist();
      return {
        session: this.toSummary(session),
        browserHostPath: this.getSessionBrowserHostPath(sessionId),
      };
    } finally {
      slot.release();
    }
  }

  async ensureSessionReady(sessionId: string): Promise<void> {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    if (session.status !== "active" && session.status !== "detached") return;
    await this.ensureAppAssetsBundleResolved(session);
    if (session.toolsLoaded) return;
    if (!session.channelEndpoint && !session.mcpUrl) return;
    await this.ensureDownstreamConnected(session);
  }

  async heartbeatCliSession(
    sessionId: string,
    params: HeartbeatCliSessionParams = {},
  ): Promise<{
    readonly ok: true;
    readonly status: SessionStatus;
    readonly closeRequest: SessionCloseRequestSignal | null;
    readonly cancelRequestId?: string | null;
  }> {
    const session = this.requireSession(sessionId);
    session.updatedAt = new Date().toISOString();
    let durableChanged = false;
    if (params.revision !== undefined && params.revision !== session.revision) {
      session.revision = params.revision;
      durableChanged = true;
    }
    if (params.webUrl !== undefined && params.webUrl !== session.webUrl) {
      session.webUrl = params.webUrl;
      durableChanged = true;
    }
    if (params.mcpUrl !== undefined && params.mcpUrl !== session.mcpUrl) {
      session.mcpUrl = params.mcpUrl;
      durableChanged = true;
    }
    if (params.checkpoint) {
      session.checkpoints.push({
        bundleCid: params.checkpoint.bundleCid,
        revision: params.checkpoint.revision,
        createdAt: session.updatedAt,
      });
      durableChanged = true;
    }
    if (
      params.shutdownAck &&
      session.pendingCloseRequest?.requestId === params.shutdownAck.requestId
    ) {
      session.cliShutdownAck = params.shutdownAck;
      durableChanged = true;
      if (
        params.shutdownAck.decision === "rejected" ||
        (params.shutdownAck.decision === "unhandled" &&
          params.shutdownAck.code === "LEGACY_NON_MCP_NO_CHANNEL")
      ) {
        session.pendingCloseRequest = undefined;
      }
      const ackWaiters = session.cliAckWaiters.splice(0);
      for (const wake of ackWaiters) wake(params.shutdownAck);
    }
    const cancelRequestId = session.pendingCancelRequestId ?? null;
    if (session.pendingCancelRequestId !== undefined) {
      session.pendingCancelRequestId = undefined;
      durableChanged = true;
    }
    if (durableChanged) {
      await this.persist();
    }
    return {
      ok: true,
      status: session.status,
      closeRequest: session.pendingCloseRequest ?? null,
      ...(cancelRequestId !== null ? { cancelRequestId } : {}),
    };
  }

  async unregisterCliSession(
    sessionId: string,
    params: UnregisterCliSessionParams = {},
  ): Promise<SessionSummary> {
    const session = this.requireSession(sessionId);
    if (isSessionTerminal(session.status)) {
      if (session.origin !== "cli") {
        return this.toSummary(session);
      }
      let updated = false;
      const existing = session.cliUnregisterOutcome;
      const nextExitCode =
        params.exitCode !== undefined && params.exitCode !== null
          ? params.exitCode
          : (existing?.exitCode ?? session.exitCode);
      const nextSignal =
        params.signal !== undefined && params.signal !== null
          ? params.signal
          : (existing?.signal ?? session.reason?.signal ?? null);
      const nextCancelled =
        params.cancelled !== undefined
          ? params.cancelled === true
          : (existing?.cancelled ?? false);
      const nextCrashed =
        params.crashed !== undefined
          ? params.crashed === true
          : (existing?.crashed ?? session.status === "crashed");
      const nextOutputCid =
        params.outputCid !== undefined && params.outputCid !== null
          ? params.outputCid
          : (existing?.outputCid ?? session.outputCid ?? null);
      const nextError =
        params.error !== undefined && params.error !== null
          ? params.error
          : (existing?.error ?? session.error ?? null);

      if (
        params.exitCode !== undefined &&
        params.exitCode !== null &&
        session.exitCode !== params.exitCode
      ) {
        session.exitCode = params.exitCode;
        updated = true;
      }
      if (
        params.outputCid !== undefined &&
        params.outputCid !== null &&
        !session.outputCid
      ) {
        session.outputCid = params.outputCid;
        if (params.saved !== undefined) {
          session.saved = params.saved;
        }
        updated = true;
      }
      if (
        !existing ||
        existing.exitCode !== nextExitCode ||
        existing.signal !== nextSignal ||
        existing.cancelled !== nextCancelled ||
        existing.crashed !== nextCrashed ||
        existing.outputCid !== nextOutputCid ||
        existing.error !== nextError
      ) {
        session.cliUnregisterOutcome = {
          exitCode: nextExitCode,
          signal: nextSignal,
          cancelled: nextCancelled,
          crashed: nextCrashed,
          outputCid: nextOutputCid,
          error: nextError,
        };
        updated = true;
      }
      if (
        session.reason &&
        ((params.exitCode !== undefined &&
          params.exitCode !== null &&
          (session.reason.exitCode === undefined ||
            session.reason.exitCode === null)) ||
          (params.signal !== undefined &&
            params.signal !== null &&
            (session.reason.signal === undefined ||
              session.reason.signal === null)))
      ) {
        session.reason = {
          ...session.reason,
          ...(params.exitCode !== undefined && params.exitCode !== null
            ? { exitCode: params.exitCode }
            : {}),
          ...(params.signal !== undefined && params.signal !== null
            ? { signal: params.signal }
            : {}),
        };
        updated = true;
      }
      if (updated) {
        session.updatedAt = new Date().toISOString();
        await this.persist();
        this.emitSessionState(session);
      }
      return this.toSummary(session);
    }
    session.unsubChannelClose?.();
    session.unsubChannelClose = undefined;
    const channelEndpoint = session.channelEndpoint;
    session.channelEndpoint = undefined;
    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    await client?.close().catch(() => {});
    await channelEndpoint?.close("CLI session ended.").catch(() => {});

    const pendingReason = session.pendingCloseRequest?.reason;
    session.pendingCloseRequest = undefined;
    session.updatedAt = new Date().toISOString();

    const exitCode =
      params.exitCode !== undefined ? params.exitCode : undefined;
    const signal = params.signal !== undefined ? params.signal : null;
    const cancelled = params.cancelled === true;
    const crashed = params.crashed === true;
    const isGraceful =
      !crashed &&
      !cancelled &&
      signal === null &&
      (exitCode === undefined || exitCode === null || exitCode === 0);

    session.cliUnregisterOutcome = {
      exitCode: exitCode !== undefined ? exitCode : isGraceful ? 0 : 1,
      signal,
      cancelled,
      crashed,
      outputCid: params.outputCid ?? null,
      error: params.error ?? null,
    };

    if (isGraceful) {
      session.exitCode = 0;
      const reasonCode: SessionStatusReason["code"] =
        pendingReason === "idle_timeout"
          ? "idle_timeout"
          : pendingReason === "daemon_shutdown"
            ? "daemon_shutdown"
            : pendingReason === "embed_parent_cleanup"
              ? "embed_parent_cleanup"
              : "completed";
      this.setStatus(session, "finished", reasonCode, "cli_ack", null, {
        code: 0,
        signal: null,
      });
      session.saved = params.saved ?? false;
      session.outputCid = params.outputCid ?? null;
    } else if (cancelled) {
      session.exitCode = exitCode ?? 130;
      this.setStatus(
        session,
        "interrupted",
        "user_cancelled",
        "cli_ack",
        params.error ?? "CLI session cancelled.",
        { code: exitCode ?? null, signal },
      );
      session.saved = false;
      session.outputCid = null;
    } else if (isExternalInterruption(exitCode ?? null, signal)) {
      session.exitCode = exitCode ?? 130;
      this.setStatus(
        session,
        "interrupted",
        "external_interrupt",
        "cli_ack",
        params.error ??
          `CLI session was interrupted (code=${String(exitCode ?? null)}, signal=${String(signal)}).`,
        { code: exitCode ?? null, signal },
      );
      session.saved = false;
      session.outputCid = null;
    } else {
      session.exitCode = exitCode ?? 1;
      this.setStatus(
        session,
        "crashed",
        exitCode === 0 || exitCode === undefined || exitCode === null
          ? "app_error"
          : "app_exit_nonzero",
        "cli_ack",
        params.error ?? "CLI session exited abnormally.",
        { code: exitCode ?? null, signal },
      );
      session.saved = false;
      session.outputCid = null;
    }

    const waiters = session.cliCloseWaiters.splice(0);
    for (const wake of waiters) wake();

    await this.drainPendingEmbedCleanups();
    await this.persist();
    this.emitSessionState(session);
    return this.toSummary(session);
  }

  listSessions(
    options: {
      readonly includeCrashed?: boolean;
      readonly status?: SessionStatus;
    } = {},
  ): SessionSummary[] {
    const includeCrashed = options.includeCrashed ?? true;
    const result: SessionSummary[] = [];
    for (const s of this.sessions.values()) {
      if (s.status === "finished" && options.status !== "finished") continue;
      if (!includeCrashed && s.status === "crashed") continue;
      if (options.status !== undefined && s.status !== options.status) continue;
      result.push(this.toSummary(s));
    }
    return result;
  }

  async inspectSession(sessionId: string): Promise<{
    readonly session: SessionDetail;
    readonly tools: readonly AppToolSpec[];
    readonly views: readonly AppViewSpec[];
  }> {
    const session = this.requireSession(sessionId);
    if (
      (session.status === "active" || session.status === "detached") &&
      (session.mcpUrl || session.channelEndpoint) &&
      !session.toolsLoaded
    ) {
      await this.ensureDownstreamConnected(session);
    }
    return {
      session: this.toDetail(session),
      tools: this.modelVisibleTools(session),
      views: [...session.views],
    };
  }

  touchSessionViewport(sessionId: string, viewportId: string): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    const now = this.nowMs();
    this.promoteEphemeralSession(session.sessionId);
    session.attachedViewports.set(viewportId, now);
    session.hasEverAttachedClient = true;
    session.lifecycleEpoch += 1;
    if (this.activateSession(session)) {
      session.updatedAt = new Date(now).toISOString();
      this.emitSessionState(session);
      void this.persist();
    }
  }

  attachViewport(sessionId: string, viewportId: string): void {
    this.touchSessionViewport(sessionId, viewportId);
  }

  attachBrowserClient(sessionId: string, clientId: string): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    const now = this.nowMs();
    this.promoteEphemeralSession(session.sessionId);
    session.attachedBrowserClients.add(clientId);
    session.hasEverAttachedClient = true;
    session.lifecycleEpoch += 1;
    if (this.activateSession(session)) {
      session.updatedAt = new Date(now).toISOString();
      this.emitSessionState(session);
      void this.persist();
    }
  }

  async detachBrowserClient(
    sessionId: string,
    clientId: string,
  ): Promise<void> {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    if (!session.attachedBrowserClients.delete(clientId)) return;
    if (this.maybeTransitionToDetached(session)) {
      await this.persist();
    }
  }

  touchSessionActivity(sessionId: string): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    const now = this.nowMs();
    session.lastActivityAt = now;
    if (this.isSessionEffectivelyForeground(session, now)) {
      session.lifecycleEpoch += 1;
    } else {
      this.scheduleIdleTimer(session);
    }
  }

  async onViewportDisconnected(viewportId: string): Promise<void> {
    let changed = false;
    for (const session of this.sessions.values()) {
      if (!session.attachedViewports.has(viewportId)) continue;
      session.attachedViewports.delete(viewportId);
      if (this.maybeTransitionToDetached(session)) {
        changed = true;
      }
    }
    if (changed) {
      await this.persist();
    }
  }

  async viewSession(
    sessionId: string,
    viewUri?: string,
    viewportId?: string,
  ): Promise<SessionViewResult> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot be viewed.`,
        { sessionId, status: session.status },
      );
    }
    this.promoteEphemeralSession(sessionId);
    if ((session.mcpUrl || session.channelEndpoint) && !session.toolsLoaded) {
      await this.ensureDownstreamConnected(session);
    }
    let resolvedViewUri = viewUri ?? session.viewUri;
    if (viewUri !== undefined) {
      const matched = session.views.find((v) => v.uri === viewUri);
      if (!matched) {
        throw new SessionRegistryError(
          "VIEW_NOT_FOUND",
          `View "${viewUri}" not found in session "${sessionId}". Available views: ${session.views.map((v) => v.uri).join(", ") || "(none)"}.`,
          {
            sessionId,
            viewUri,
            availableViews: session.views.map((v) => v.uri),
          },
        );
      }
      resolvedViewUri = matched.uri;
    }

    let changed = false;
    const now = this.nowMs();
    if (viewportId) {
      session.attachedViewports.set(viewportId, now);
      session.hasEverAttachedClient = true;
      session.lifecycleEpoch += 1;
    }
    if (this.activateSession(session)) {
      changed = true;
    }
    session.updatedAt = new Date(now).toISOString();
    if (changed) {
      await this.persist();
      this.emitSessionState(session);
    }

    await this.ensureAppAssetsBundleResolved(session);
    const frameUrl = this.resolveViewFrameUrl(
      session.sessionId,
      resolvedViewUri ?? undefined,
    );
    const summary = `Session ${session.sessionId} (${session.mode}, ${session.status})${session.webUrl ? ` — Web UI: ${session.webUrl}` : ""}`;
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      status: session.status,
      webUrl: session.webUrl,
      viewUri: resolvedViewUri,
      ...(frameUrl ? { frameUrl } : {}),
      summary,
    };
  }

  async fetchViewHtml(
    sessionId: string,
    viewUri?: string,
    viewportId?: string,
  ): Promise<SessionFetchViewResult> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot serve UI views.`,
        { sessionId, status: session.status },
      );
    }
    if (viewportId) {
      this.touchSessionViewport(sessionId, viewportId);
    } else {
      session.lastActivityAt = this.nowMs();
    }
    const client = await this.ensureDownstreamConnected(session);
    const resolvedUri = viewUri ?? session.viewUri ?? session.views[0]?.uri;
    if (!resolvedUri) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `Session "${sessionId}" does not expose any MCP App UI view.`,
        { sessionId },
      );
    }
    if (
      viewUri !== undefined &&
      !session.views.some((v) => v.uri === viewUri)
    ) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `View "${viewUri}" is not declared by session "${sessionId}". Available views: ${session.views.map((v) => v.uri).join(", ") || "(none)"}.`,
        {
          sessionId,
          viewUri,
          availableViews: session.views.map((v) => v.uri),
        },
      );
    }

    const result = await withTimeout(
      (signal) =>
        client.readResource(
          { uri: resolvedUri },
          { signal, timeoutMs: this.downstreamTimeoutMs },
        ),
      this.downstreamTimeoutMs,
      `Fetching view ${resolvedUri} for session ${sessionId}`,
    );

    const htmlEntry =
      result.contents.find(
        (item) =>
          "text" in item &&
          typeof item.text === "string" &&
          typeof item.mimeType === "string" &&
          item.mimeType.toLowerCase().startsWith("text/html"),
      ) ??
      result.contents.find(
        (item) => "text" in item && typeof item.text === "string",
      );

    if (
      !htmlEntry ||
      !("text" in htmlEntry) ||
      typeof htmlEntry.text !== "string"
    ) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `View "${resolvedUri}" in session "${sessionId}" returned no HTML text content.`,
        { sessionId, viewUri: resolvedUri },
      );
    }

    const entryMeta =
      "_meta" in htmlEntry && isRecord(htmlEntry._meta)
        ? htmlEntry._meta
        : undefined;
    const resultMeta =
      "_meta" in result && isRecord(result._meta) ? result._meta : undefined;
    const meta =
      resultMeta || entryMeta
        ? { ...(resultMeta ?? {}), ...(entryMeta ?? {}) }
        : undefined;

    validateOfflineViewMeta(sessionId, resolvedUri, meta);

    const uiMeta = meta && isRecord(meta.ui) ? meta.ui : undefined;
    const rawAssetEntry = uiMeta?.assetEntry;
    const normalizedAssetEntry = normalizeRelativeAssetPath(rawAssetEntry);
    const rawAssetRoot = uiMeta?.assetRoot;
    const normalizedAssetRoot = normalizeAssetRootPath(rawAssetRoot);
    if (rawAssetRoot !== undefined && normalizedAssetRoot === null) {
      session.invalidAssetRootViewUris.add(resolvedUri);
    }
    if (normalizedAssetEntry !== null || normalizedAssetRoot !== null) {
      const idx = session.views.findIndex((v) => v.uri === resolvedUri);
      if (idx >= 0) {
        const existing = session.views[idx]!;
        const nextAssetEntry =
          existing.assetEntry === undefined && normalizedAssetEntry !== null
            ? normalizedAssetEntry
            : existing.assetEntry;
        const nextAssetRoot =
          existing.assetRoot === undefined && normalizedAssetRoot !== null
            ? normalizedAssetRoot
            : existing.assetRoot;
        if (
          nextAssetEntry !== existing.assetEntry ||
          nextAssetRoot !== existing.assetRoot
        ) {
          session.views[idx] = {
            ...existing,
            ...(nextAssetRoot !== undefined
              ? { assetRoot: nextAssetRoot }
              : {}),
            ...(nextAssetEntry !== undefined
              ? { assetEntry: nextAssetEntry }
              : {}),
          };
        }
      }
    }

    await this.ensureAppAssetsBundleResolved(session);
    if (
      this.isSessionEmbedCapable(sessionId) &&
      !session.invalidAssetRootViewUris.has(resolvedUri) &&
      (session.inlineAssetViews.has(resolvedUri) ||
        !this.assetEntryPath(sessionId, resolvedUri))
    ) {
      await this.registerInlineAssetHtml(
        sessionId,
        resolvedUri,
        htmlEntry.text,
      );
    }
    const frameUrl = this.resolveViewFrameUrl(sessionId, resolvedUri);

    return {
      sessionId,
      viewUri: resolvedUri,
      webUrl: session.webUrl,
      ...(frameUrl ? { frameUrl } : {}),
      mimeType: htmlEntry.mimeType ?? MCP_APPS_MIME_TYPE,
      html: htmlEntry.text,
      ...(meta !== undefined ? { meta } : {}),
    };
  }

  async readSessionResource(
    sessionId: string,
    uri: string,
    viewportId?: string,
  ): Promise<ReadResourceResult> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot read resources.`,
        { sessionId, status: session.status },
      );
    }
    if (viewportId) {
      this.touchSessionViewport(sessionId, viewportId);
    } else {
      session.lastActivityAt = this.nowMs();
    }
    const client = await this.ensureDownstreamConnected(session);
    if (!session.declaredResources.has(uri)) {
      throw new SessionRegistryError(
        "RESOURCE_NOT_FOUND",
        `Resource "${uri}" is not declared by session "${sessionId}".`,
        {
          sessionId,
          uri,
          availableResources: [...session.declaredResources],
        },
      );
    }
    return await withTimeout(
      (signal) =>
        client.readResource(
          { uri },
          { signal, timeoutMs: this.downstreamTimeoutMs },
        ),
      this.downstreamTimeoutMs,
      `Reading resource ${uri} for session ${sessionId}`,
    );
  }

  async callTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    options: {
      readonly viewportId?: string;
      readonly caller?: "model" | "app";
    } = {},
  ): Promise<{
    readonly sessionId: string;
    readonly tool: string;
    readonly result: CallToolResult;
  }> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot accept tool calls.`,
        { sessionId, status: session.status },
      );
    }

    // 1. Detached -> active auto-activation
    const caller = options.caller ?? "model";
    if (options.viewportId || caller === "model") {
      this.promoteEphemeralSession(sessionId);
    }
    let statusChanged = false;
    const callNow = this.nowMs();
    if (options.viewportId) {
      session.attachedViewports.set(options.viewportId, callNow);
      session.hasEverAttachedClient = true;
      session.lifecycleEpoch += 1;
    }
    if (this.activateSession(session)) {
      statusChanged = true;
    }
    session.updatedAt = new Date(callNow).toISOString();

    const client = await this.ensureDownstreamConnected(session);

    // 2. Tool existence & visibility check
    const toolSpec = session.allTools.find((t) => t.name === toolName);
    const visibleTools = session.allTools.filter((t) =>
      t.visibility.includes(caller),
    );
    if (!toolSpec || !toolSpec.visibility.includes(caller)) {
      const availableTools = visibleTools.map((t) => t.name);
      throw new SessionRegistryError(
        "TOOL_NOT_FOUND",
        `Tool "${toolName}" is not available in session "${sessionId}". Available tools: ${availableTools.join(", ") || "(none)"}.`,
        { sessionId, tool: toolName, availableTools },
      );
    }

    // 3. JSON Schema pre-validation
    const validation = validateJsonSchema(toolSpec.inputSchema, args);
    if (!validation.valid) {
      throw new SessionRegistryError(
        "INVALID_ARGUMENTS",
        `Invalid arguments for tool "${toolName}" in session "${sessionId}": ${validation.errors.join("; ")}`,
        {
          sessionId,
          tool: toolName,
          errors: validation.errors,
          inputSchema: toolSpec.inputSchema,
        },
        2,
      );
    }

    // 4. Forward to downstream MCP server & sync observation state
    const seqBeforeCall = session.eventSeq;
    const result = await withTimeout(
      (signal) =>
        client.callTool(
          { name: toolName, arguments: args },
          { signal, timeoutMs: this.downstreamTimeoutMs },
        ),
      this.downstreamTimeoutMs,
      `Tool "${toolName}" in session ${sessionId}`,
    );

    this.syncObservationsFromResult(session, toolName, result);
    const doneNow = this.nowMs();
    session.lastActivityAt = doneNow;
    if (options.viewportId) {
      session.attachedViewports.set(options.viewportId, doneNow);
    }
    if (!this.isSessionEffectivelyForeground(session, doneNow)) {
      this.scheduleIdleTimer(session);
    }
    session.updatedAt = new Date(doneNow).toISOString();
    if (
      statusChanged ||
      session.revision !== null ||
      session.checkpoints.length > 0
    ) {
      await this.persist();
    }
    if (
      statusChanged ||
      (!result.isError &&
        toolSpec.annotations?.readOnlyHint !== true &&
        session.eventSeq === seqBeforeCall)
    ) {
      this.emitSessionState(session);
    }

    return {
      sessionId,
      tool: toolName,
      result,
    };
  }

  private syncObservationsFromResult(
    session: InternalSession,
    toolName: string,
    result: CallToolResult,
  ): void {
    if (result.isError) return;
    const sc = isRecord(result.structuredContent)
      ? result.structuredContent
      : undefined;
    if (!sc) return;
    if (typeof sc.revision === "number" && Number.isFinite(sc.revision)) {
      session.revision = sc.revision;
    }
    if (
      toolName === "checkpoint" &&
      typeof sc.bundleCid === "string" &&
      typeof sc.revision === "number"
    ) {
      const exists = session.checkpoints.some(
        (cp) => cp.bundleCid === sc.bundleCid && cp.revision === sc.revision,
      );
      if (!exists) {
        session.checkpoints.push({
          bundleCid: sc.bundleCid,
          revision: sc.revision,
          createdAt: new Date().toISOString(),
        });
      }
    }
  }

  private mapShutdownReasonToStatusCode(
    reason: ShutdownRequestReason,
  ): SessionStatusReason["code"] {
    if (reason === "idle_timeout") return "idle_timeout";
    if (reason === "daemon_shutdown") return "daemon_shutdown";
    if (reason === "embed_parent_cleanup") return "embed_parent_cleanup";
    if (reason === "resource_pressure") return "resource_pressure";
    if (reason === "host_cancel") return "user_cancelled";
    return "completed";
  }

  private applyManagedAppExit(
    session: InternalSession,
    exit: ManagedDaemonAppExit,
    options?: { readonly closeReason?: ShutdownRequestReason },
  ): void {
    if (isSessionTerminal(session.status)) return;
    session.unsubChannelClose?.();
    session.unsubChannelClose = undefined;
    session.channelEndpoint = undefined;
    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    void client?.close().catch(() => {});
    session.managedApp = undefined;
    session.exitCode = exit.exitCode;

    if (session.pendingKillReasonCode !== null) {
      const killCode = session.pendingKillReasonCode;
      const killError =
        session.pendingKillError ??
        (killCode === "resource_pressure_killed"
          ? "Session was force-killed due to resource pressure."
          : "Killed by user.");
      this.setStatus(session, "interrupted", killCode, "daemon", killError, {
        code: exit.code,
        signal: exit.signal ?? "SIGKILL",
      });
      session.saved = false;
      session.outputCid = null;
    } else if (isGracefulManagedExit(exit)) {
      const closeReason = options?.closeReason;
      const reasonCode: SessionStatusReason["code"] = closeReason
        ? this.mapShutdownReasonToStatusCode(closeReason)
        : session.reason?.code === "idle_timeout" ||
            session.reason?.code === "daemon_shutdown" ||
            session.reason?.code === "embed_parent_cleanup" ||
            session.reason?.code === "resource_pressure"
          ? session.reason.code
          : "completed";
      const source: SessionStatusReason["source"] =
        reasonCode === "completed" ? "app_exit" : "daemon";
      this.setStatus(session, "finished", reasonCode, source, null, exit);
      const finalOutputCid = exit.outputCid ?? session.outputCid ?? null;
      session.outputCid = finalOutputCid;
      session.saved = Boolean(
        finalOutputCid &&
        session.bundleCid &&
        finalOutputCid !== session.bundleCid,
      );
      session.dirty = false;
    } else if (exit.cancelled) {
      if (isCleanCancelledManagedExit(exit)) {
        const closeReason = options?.closeReason;
        const reasonCode: SessionStatusReason["code"] = closeReason
          ? this.mapShutdownReasonToStatusCode(closeReason)
          : "user_cancelled";
        const source: SessionStatusReason["source"] = closeReason
          ? "daemon"
          : "app_exit";
        this.setStatus(session, "finished", reasonCode, source, null, {
          code: 0,
          signal: null,
        });
      } else {
        this.setStatus(
          session,
          "interrupted",
          "user_cancelled",
          "app_exit",
          exit.error ?? "Session cancelled.",
          exit,
        );
      }
      session.saved = false;
      session.outputCid = null;
    } else if (isExternalInterruption(exit.code, exit.signal)) {
      this.setStatus(
        session,
        "interrupted",
        "external_interrupt",
        "app_exit",
        exit.error ??
          `App was interrupted (code=${String(exit.code)}, signal=${String(exit.signal)}).`,
        exit,
      );
      session.saved = false;
      session.outputCid = null;
    } else {
      this.setStatus(
        session,
        "crashed",
        exit.code === 0 ? "app_error" : "app_exit_nonzero",
        "app_exit",
        exit.error ??
          `App process exited unexpectedly (code=${String(effectiveManagedExitCode(exit))}, signal=${String(exit.signal)}).`,
        { code: effectiveManagedExitCode(exit), signal: exit.signal },
      );
      session.saved = false;
      session.outputCid = null;
    }

    session.exitCode =
      session.pendingKillReasonCode === null &&
      isCleanCancelledManagedExit(exit)
        ? 0
        : exit.exitCode;
    session.updatedAt = new Date(this.nowMs()).toISOString();
    void this.persist();
    this.emitSessionState(session);
  }

  private async publishSessionOutputIfRequested(
    session: InternalSession,
    publishTarget: string | undefined,
  ): Promise<{ readonly target: string; readonly cid: string } | null> {
    if (!publishTarget || !session.outputCid || !this.runHost?.publishOutput) {
      return null;
    }
    const outputCid = session.outputCid;
    const canonicalSession = canonicalizeSwarmTarget(
      session.target,
      session.swarm,
    );
    const effectiveSwarm =
      canonicalSession?.swarm ?? session.swarm ?? undefined;
    const canonicalPublish = canonicalizeSwarmTarget(
      publishTarget,
      effectiveSwarm,
    );
    const sameTargetExpect =
      session.bundleCid &&
      canonicalSession !== null &&
      canonicalPublish !== null &&
      canonicalSession.path === canonicalPublish.path &&
      canonicalSession.swarm === canonicalPublish.swarm
        ? { expectCid: session.bundleCid }
        : undefined;
    const published = await this.runHost.publishOutput(
      publishTarget,
      outputCid,
      effectiveSwarm,
      sameTargetExpect,
    );
    session.published = published;
    session.updatedAt = new Date().toISOString();
    await this.persist();
    this.emitSessionState(session);
    return published;
  }

  /**
   * Unified 4-outcome OS-style graceful shutdown engine shared by all 7 close entrypoints.
   * Never silently escalates to Force Kill (SIGKILL) and never calls App business tools.
   */
  async requestGracefulShutdown(
    sessionId: string,
    options: GracefulShutdownOptions = {},
  ): Promise<SessionCloseResult> {
    const session = this.requireSession(sessionId);
    const isUserClose = (options.reason ?? "user_close") === "user_close";
    if (isUserClose) {
      session.lifecycleEpoch += 1;
      session.lastUserCloseEpoch = session.lifecycleEpoch;
      session.userCloseInFlightCount += 1;
      session.userCloseRequested = true;
    }
    const releaseUserCloseFlag = () => {
      if (!isUserClose) return;
      session.userCloseInFlightCount = Math.max(
        0,
        session.userCloseInFlightCount - 1,
      );
      if (session.userCloseInFlightCount === 0) {
        session.userCloseRequested = false;
      }
    };

    try {
      return await this.requestGracefulShutdownCore(session, options);
    } finally {
      releaseUserCloseFlag();
    }
  }

  private async requestGracefulShutdownCore(
    session: InternalSession,
    options: GracefulShutdownOptions = {},
  ): Promise<SessionCloseResult> {
    if (session.status === "finished") {
      return {
        sessionId: session.sessionId,
        status: "finished",
        saved: session.saved ?? false,
        outputCid: session.outputCid ?? null,
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: session.exitCode ?? 0,
          signal: null,
        },
        ...(session.published !== undefined
          ? { published: session.published }
          : {}),
      };
    }

    // Single-flight deduplication: concurrent callers share the exact same negotiation.
    if (session.closingPromise) {
      return session.closingPromise;
    }

    if (session.status === "disconnected") {
      throw new SessionRegistryError(
        "SESSION_DISCONNECTED",
        "Session control is disconnected; inspect its process before closing or cleaning up.",
      );
    }

    if (session.status === "crashed" || session.status === "interrupted") {
      if (session.pid !== null && this.isProcessAlive(session.pid)) {
        throw new SessionRegistryError(
          "SESSION_PROCESS_ALIVE",
          "Session PID still appears alive without verified control; refusing cleanup.",
        );
      }
      this.clearIdleTimer(session);
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
      session.status = "finished";
      session.error = null;
      session.endedAt ??= new Date().toISOString();
      session.exitCode = session.exitCode ?? 0;
      session.saved = false;
      session.outputCid = null;
      session.updatedAt = new Date().toISOString();
      this.releaseSessionScope(session);
      await this.persist();
      this.emitSessionState(session);
      return {
        sessionId: session.sessionId,
        status: "finished",
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: session.exitCode,
          signal: null,
        },
      };
    }

    if (!session.supportsOpenSave && options.publishTarget !== undefined) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Session "${session.sessionId}" does not support Open publish semantics (requires open mode or open-v1 lifecycle).`,
        {
          sessionId: session.sessionId,
          mode: session.mode,
          supportsOpenSave: false,
        },
        2,
      );
    }

    const reason: ShutdownRequestReason = options.reason ?? "user_close";
    const negotiationTimeoutMs = Math.max(
      10,
      Math.min(
        IPAB_SHUTDOWN_GRACE_MAX_MS,
        Math.trunc(
          options.negotiationTimeoutMs ?? this.shutdownNegotiationTimeoutMs,
        ),
      ),
    );
    const exitGraceMs = Math.max(
      10,
      Math.min(
        IPAB_SHUTDOWN_GRACE_MAX_MS,
        Math.trunc(options.exitGraceMs ?? this.graceMs),
      ),
    );
    const frameGraceMs = clampShutdownGraceMs(negotiationTimeoutMs);

    // Startup guard: wait for launchDaemonSession startupPromise (including downstream + asset setup)
    // before negotiating so booting apps are never raced or misclassified.
    if (session.status === "starting") {
      const startup = session.startupPromise;
      if (!startup) {
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "rejected",
            decision: "no_response",
            appReason:
              "应用尚在启动初始化阶段，暂未就绪协商退出；请稍后重试关闭或显式执行「强制终止」。",
            appCode: "APP_STARTING",
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        };
      }
      const startWait = await raceWithTimeout(startup, negotiationTimeoutMs);

      const statusAfterStartup: SessionStatus = (
        session as { status: SessionStatus }
      ).status;
      if (
        startWait.timedOut ||
        statusAfterStartup === "starting" ||
        !this.sessions.has(session.sessionId)
      ) {
        return {
          sessionId: session.sessionId,
          status: statusAfterStartup,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "rejected",
            decision: "no_response",
            appReason:
              "应用尚在启动初始化阶段，暂未就绪协商退出；请稍后重试关闭或显式执行「强制终止」。",
            appCode: "APP_STARTING",
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        };
      }
      if (isSessionTerminal(statusAfterStartup)) {
        const settled = session.settledExit;
        const graceful =
          session.pendingKillReasonCode === null &&
          statusAfterStartup === "finished" &&
          (!settled || isCleanManagedExit(settled));
        const published = graceful
          ? await this.publishSessionOutputIfRequested(
              session,
              options.publishTarget,
            )
          : null;
        return {
          sessionId: session.sessionId,
          status: statusAfterStartup,
          saved: session.saved ?? false,
          outputCid: session.outputCid ?? null,
          negotiation: {
            outcome: graceful ? "exited_gracefully" : "exited_abnormally",
            decision: graceful ? "accepted" : "no_response",
            appReason: null,
            appCode: null,
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: settled
              ? effectiveManagedExitCode(settled)
              : session.exitCode,
            signal: settled?.signal ?? session.reason?.signal ?? null,
          },
          ...(published ? { published } : {}),
        };
      }
      const closingAfterStartup = (
        session as { closingPromise?: Promise<SessionCloseResult> }
      ).closingPromise;
      if (closingAfterStartup) {
        return closingAfterStartup;
      }
    }

    // CLI-origin capability guard: NEVER write pendingCloseRequest for legacy CLI without shutdown-negotiation.
    if (
      session.origin === "cli" &&
      !session.cliCapabilities.has(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY)
    ) {
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "rejected",
          decision: "unhandled",
          appReason:
            "该会话由旧版 CLI 启动，不支持安全协商退出；请在对应终端中手动关闭，或显式执行「强制终止」。",
          appCode: "LEGACY_CLI_UNSUPPORTED",
          timeoutPhase: null,
          usedLegacyFallback: true,
          exitCode: null,
          signal: null,
        },
      };
    }

    const alreadyInPhase2Closing = session.status === "closing";
    const capturedClosingNegotiationMeta = session.closingNegotiationMeta;
    const requestId = randomUUID();
    const requestedAt = new Date().toISOString();
    const controller = new AbortController();

    this.clearIdleTimer(session);
    this.clearEphemeralGraceTimer(session);
    session.detachedAt = null;
    session.status = "closing";
    if (!alreadyInPhase2Closing || !session.reason) {
      session.reason = {
        code: this.mapShutdownReasonToStatusCode(reason),
        source: "daemon",
        observedAt: requestedAt,
      };
    }
    session.updatedAt = requestedAt;
    session.activeShutdownController = controller;
    session.activeShutdownRequestId = requestId;

    const restoreRunningStatus = async (): Promise<void> => {
      if (
        isSessionTerminal(session.status) ||
        session.pendingKillReasonCode !== null
      ) {
        return;
      }
      const nowMs = this.nowMs();
      const nextStatus: SessionStatus = this.isSessionEffectivelyForeground(
        session,
        nowMs,
      )
        ? "active"
        : "detached";
      session.status = nextStatus;
      delete session.reason;
      session.updatedAt = new Date(nowMs).toISOString();
      if (nextStatus === "detached") {
        session.detachedAt = nowMs;
        if (reason === "idle_timeout") {
          session.lastActivityAt = nowMs;
          // Back off by at least full idleTimeoutMs (>= 60s) to avoid tight retry loops.
          this.scheduleIdleTimer(
            session,
            Math.max(this.getIdleTimeoutMs(), 60_000),
          );
        } else {
          this.scheduleIdleTimer(session);
        }
      }
      await this.persist();
      this.emitSessionState(session);
    };

    const teardownEmbedsAndDownstream = async (): Promise<void> => {
      if (session.embeddedViewports.size > 0) {
        this.embedManager.revokeAllForChild(session.sessionId, "closing");
      }
      this.revokeViewGrants(session.sessionId);
      await this.embedManager.detachAllForParent(session.sessionId, {
        graceMs: 0,
        dirtyPolicy: "negotiate-close",
      });
      session.unsubChannelClose?.();
      session.unsubChannelClose = undefined;
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
    };

    const makeAbortPromise = (): Promise<{ readonly kind: "aborted" }> =>
      new Promise((resolve) => {
        if (controller.signal.aborted) {
          resolve({ kind: "aborted" });
          return;
        }
        controller.signal.addEventListener(
          "abort",
          () => {
            resolve({ kind: "aborted" });
          },
          { once: true },
        );
      });

    const finalizeDaemonExit = async (
      exit: ManagedDaemonAppExit,
      meta: {
        readonly decision: "accepted" | "unhandled" | "no_response";
        readonly appReason: string | null;
        readonly appCode: string | null;
        readonly usedLegacyFallback: boolean;
      },
    ): Promise<SessionCloseResult> => {
      session.settledExit = exit;
      this.applyManagedAppExit(session, exit, { closeReason: reason });
      const graceful =
        session.pendingKillReasonCode === null && isCleanManagedExit(exit);
      const published = graceful
        ? await this.publishSessionOutputIfRequested(
            session,
            options.publishTarget,
          )
        : null;
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: session.saved ?? false,
        outputCid: session.outputCid ?? null,
        negotiation: {
          outcome: graceful ? "exited_gracefully" : "exited_abnormally",
          decision: meta.decision,
          appReason: meta.appReason,
          appCode: meta.appCode,
          timeoutPhase: null,
          usedLegacyFallback: meta.usedLegacyFallback,
          exitCode: graceful ? 0 : effectiveManagedExitCode(exit),
          signal: exit.signal,
        },
        ...(published ? { published } : {}),
      };
    };

    const closeTask = (async (): Promise<SessionCloseResult> => {
      try {
        // Persist "closing" without tearing down Embeds or downstream channels before acceptance.
        await this.persist();
        this.emitSessionState(session);

        if (session.origin === "daemon") {
          const getSettledExit = (): ManagedDaemonAppExit | undefined =>
            session.settledExit;
          const app = session.managedApp;
          const existingPhase2Meta = capturedClosingNegotiationMeta ??
            session.closingNegotiationMeta ?? {
              decision: "accepted" as const,
              appReason: null,
              appCode: null,
              usedLegacyFallback: false,
            };
          const alreadySettled = getSettledExit();
          if (alreadySettled) {
            return finalizeDaemonExit(
              alreadySettled,
              alreadyInPhase2Closing
                ? existingPhase2Meta
                : {
                    decision: "accepted",
                    appReason: null,
                    appCode: null,
                    usedLegacyFallback: false,
                  },
            );
          }
          if (!app) {
            if (alreadyInPhase2Closing) {
              return {
                sessionId: session.sessionId,
                status: session.status,
                saved: false,
                outputCid: null,
                negotiation: {
                  outcome: "timed_out",
                  decision: existingPhase2Meta.decision,
                  appReason: existingPhase2Meta.appReason,
                  appCode: existingPhase2Meta.appCode,
                  timeoutPhase: "process_exit",
                  usedLegacyFallback: existingPhase2Meta.usedLegacyFallback,
                  exitCode: null,
                  signal: null,
                },
              };
            }
            await restoreRunningStatus();
            return {
              sessionId: session.sessionId,
              status: session.status,
              saved: false,
              outputCid: null,
              negotiation: {
                outcome: "timed_out",
                decision: "no_response",
                appReason:
                  "Managed process handle unavailable; cannot negotiate shutdown.",
                appCode: "NO_MANAGED_APP",
                timeoutPhase: "negotiation_response",
                usedLegacyFallback: false,
                exitCode: null,
                signal: null,
              },
            };
          }

          let decision: "accepted" | "rejected" | "unhandled" | "no_response" =
            alreadyInPhase2Closing ? existingPhase2Meta.decision : "unhandled";
          let appReason: string | null = alreadyInPhase2Closing
            ? existingPhase2Meta.appReason
            : null;
          let appCode: string | null = alreadyInPhase2Closing
            ? existingPhase2Meta.appCode
            : null;
          let usedLegacyFallback = alreadyInPhase2Closing
            ? existingPhase2Meta.usedLegacyFallback
            : false;

          if (!alreadyInPhase2Closing) {
            // Phase 1: Send ShutdownRequestFrame and race response vs proactive exit vs timeout vs kill preemption.
            if (typeof app.requestShutdown === "function") {
              let p1Timer: NodeJS.Timeout | undefined;
              const responsePromise = app
                .requestShutdown({
                  requestId,
                  reason,
                  graceMs: frameGraceMs,
                  requestedAt,
                  signal: controller.signal,
                })
                .then(
                  (frame) => ({ kind: "response" as const, frame }),
                  () => ({ kind: "response" as const, frame: null }),
                );
              const exitPromise = app.exited.then((exit) => ({
                kind: "exit" as const,
                exit,
              }));
              const timeoutPromise = new Promise<{ readonly kind: "timeout" }>(
                (resolve) => {
                  p1Timer = setTimeout(() => {
                    resolve({ kind: "timeout" });
                  }, negotiationTimeoutMs);
                  p1Timer.unref();
                },
              );
              const p1 = await Promise.race([
                responsePromise,
                exitPromise,
                timeoutPromise,
                makeAbortPromise(),
              ]);
              if (p1Timer) clearTimeout(p1Timer);

              if (
                p1.kind === "aborted" ||
                session.pendingKillReasonCode !== null
              ) {
                const latestExit = getSettledExit();
                return {
                  sessionId: session.sessionId,
                  status: session.status,
                  saved: false,
                  outputCid: null,
                  negotiation: {
                    outcome: "exited_abnormally",
                    decision: "no_response",
                    appReason:
                      session.pendingKillError ??
                      "Shutdown preempted by explicit Force Kill.",
                    appCode:
                      session.pendingKillReasonCode ===
                      "resource_pressure_killed"
                        ? "RESOURCE_PRESSURE_KILLED"
                        : "KILLED_BY_USER",
                    timeoutPhase: null,
                    usedLegacyFallback: false,
                    exitCode: latestExit
                      ? effectiveManagedExitCode(latestExit)
                      : null,
                    signal:
                      latestExit?.signal ??
                      (session.status === "interrupted" ? "SIGKILL" : null),
                  },
                };
              }

              if (p1.kind === "exit") {
                return finalizeDaemonExit(p1.exit, {
                  decision: isCleanManagedExit(p1.exit)
                    ? "accepted"
                    : "no_response",
                  appReason: null,
                  appCode: null,
                  usedLegacyFallback: false,
                });
              }

              if (p1.kind === "timeout") {
                app.cancelShutdown?.(requestId);
                const lateExit = getSettledExit();
                if (lateExit) {
                  return finalizeDaemonExit(lateExit, {
                    decision: isCleanManagedExit(lateExit)
                      ? "accepted"
                      : "no_response",
                    appReason: null,
                    appCode: null,
                    usedLegacyFallback: false,
                  });
                }
                await restoreRunningStatus();
                return {
                  sessionId: session.sessionId,
                  status: session.status,
                  saved: false,
                  outputCid: null,
                  negotiation: {
                    outcome: "timed_out",
                    decision: "no_response",
                    appReason:
                      "应用未在协商宽限期内响应退出请求；宿主未自动升级为强制终止，进程可能仍在运行。",
                    appCode: "NEGOTIATION_TIMEOUT",
                    timeoutPhase: "negotiation_response",
                    usedLegacyFallback: false,
                    exitCode: null,
                    signal: null,
                  },
                };
              }

              // p1.kind === "response"
              if (p1.frame === null) {
                // IPC may have disconnected slightly before child "close" resolved app.exited.
                let settleTimer: NodeJS.Timeout | undefined;
                const settledNow = getSettledExit();
                const quickExit = await Promise.race([
                  settledNow ? Promise.resolve(settledNow) : app.exited,
                  new Promise<undefined>((resolve) => {
                    settleTimer = setTimeout(() => {
                      resolve(undefined);
                    }, 50);
                    settleTimer.unref();
                  }),
                ]);
                if (settleTimer) clearTimeout(settleTimer);
                if (quickExit) {
                  return finalizeDaemonExit(quickExit, {
                    decision: isCleanManagedExit(quickExit)
                      ? "accepted"
                      : "no_response",
                    appReason: null,
                    appCode: null,
                    usedLegacyFallback: false,
                  });
                }
                await restoreRunningStatus();
                return {
                  sessionId: session.sessionId,
                  status: session.status,
                  saved: false,
                  outputCid: null,
                  negotiation: {
                    outcome: "timed_out",
                    decision: "no_response",
                    appReason: "未收到应用协商退出响应；宿主未自动强制终止。",
                    appCode: "NO_SHUTDOWN_RESPONSE",
                    timeoutPhase: "negotiation_response",
                    usedLegacyFallback: false,
                    exitCode: null,
                    signal: null,
                  },
                };
              }

              decision = p1.frame.decision;
              appReason = p1.frame.reason ?? null;
              appCode = p1.frame.code ?? null;
            } else {
              // Mock or legacy ManagedDaemonApp without requestShutdown: treat as unhandled.
              decision = "unhandled";
            }

            if (decision === "rejected") {
              await restoreRunningStatus();
              return {
                sessionId: session.sessionId,
                status: session.status,
                saved: false,
                outputCid: null,
                negotiation: {
                  outcome: "rejected",
                  decision: "rejected",
                  appReason: appReason ?? "应用拒绝退出。",
                  appCode,
                  timeoutPhase: null,
                  usedLegacyFallback: false,
                  exitCode: null,
                  signal: null,
                },
              };
            }

            if (decision === "unhandled") {
              usedLegacyFallback = true;
              const channelEndpoint = session.channelEndpoint;
              const legacy = classifyLegacyUnhandledShutdown({
                openSessionActivated: Boolean(app.hasActivatedOpenSession),
                hasMcpChannel: Boolean(channelEndpoint),
              });
              if (legacy.action === "reject") {
                await restoreRunningStatus();
                return {
                  sessionId: session.sessionId,
                  status: session.status,
                  saved: false,
                  outputCid: null,
                  negotiation: {
                    outcome: "rejected",
                    decision: "unhandled",
                    appReason: legacy.reason,
                    appCode: legacy.code,
                    timeoutPhase: null,
                    usedLegacyFallback: true,
                    exitCode: null,
                    signal: null,
                  },
                };
              }
              if (legacy.action === "close_channel") {
                await teardownEmbedsAndDownstream();
                session.channelEndpoint = undefined;
                if (typeof app.fallbackCloseChannel === "function") {
                  await app
                    .fallbackCloseChannel(legacy.closeReason)
                    .catch(() => {});
                } else if (channelEndpoint) {
                  await channelEndpoint
                    .close(legacy.closeReason)
                    .catch(() => {});
                }
              } else {
                // Category B: Non-MCP / exec / legacy Web App without ipab.mcp channel.
                // Never blindly send SIGTERM or SIGKILL on either Windows or POSIX.
                await restoreRunningStatus();
                return {
                  sessionId: session.sessionId,
                  status: session.status,
                  saved: false,
                  outputCid: null,
                  negotiation: {
                    outcome: "timed_out",
                    decision: "unhandled",
                    appReason: legacy.reason,
                    appCode: legacy.daemonCode,
                    timeoutPhase: "negotiation_response",
                    usedLegacyFallback: true,
                    exitCode: null,
                    signal: null,
                  },
                };
              }
            } else {
              // decision === "accepted": teardown embeds & downstream strictly AFTER acceptance.
              await teardownEmbedsAndDownstream();
            }
          }

          const phase2Decision: "accepted" | "unhandled" =
            decision === "unhandled" ? "unhandled" : "accepted";

          // Phase 2: Wait for managedApp.exited within exitGraceMs (NEVER Force Kill on timeout).
          const preP2Exit = getSettledExit();
          if (preP2Exit) {
            return finalizeDaemonExit(preP2Exit, {
              decision: phase2Decision,
              appReason,
              appCode,
              usedLegacyFallback,
            });
          }

          let p2Timer: NodeJS.Timeout | undefined;
          const p2 = await Promise.race([
            app.exited.then((exit) => ({ kind: "exit" as const, exit })),
            new Promise<{ readonly kind: "timeout" }>((resolve) => {
              p2Timer = setTimeout(() => {
                resolve({ kind: "timeout" });
              }, exitGraceMs);
              p2Timer.unref();
            }),
            makeAbortPromise(),
          ]);
          if (p2Timer) clearTimeout(p2Timer);

          if (p2.kind === "aborted" || session.pendingKillReasonCode !== null) {
            const latestExit = getSettledExit();
            return {
              sessionId: session.sessionId,
              status: session.status,
              saved: false,
              outputCid: null,
              negotiation: {
                outcome: "exited_abnormally",
                decision: phase2Decision,
                appReason,
                appCode,
                timeoutPhase: null,
                usedLegacyFallback,
                exitCode: latestExit
                  ? effectiveManagedExitCode(latestExit)
                  : null,
                signal:
                  latestExit?.signal ??
                  (session.status === "interrupted" ? "SIGKILL" : null),
              },
            };
          }

          if (p2.kind === "exit") {
            return finalizeDaemonExit(p2.exit, {
              decision: phase2Decision,
              appReason,
              appCode,
              usedLegacyFallback,
            });
          }

          // Check settledExit one more time before returning process_exit timeout.
          const boundaryExit = getSettledExit();
          if (boundaryExit) {
            return finalizeDaemonExit(boundaryExit, {
              decision: phase2Decision,
              appReason,
              appCode,
              usedLegacyFallback,
            });
          }

          session.closingNegotiationMeta = {
            decision: phase2Decision,
            appReason,
            appCode,
            usedLegacyFallback,
          };
          session.updatedAt = new Date().toISOString();
          await this.persist();
          this.emitSessionState(session);
          return {
            sessionId: session.sessionId,
            status: session.status,
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "timed_out",
              decision: phase2Decision,
              appReason,
              appCode,
              timeoutPhase: "process_exit",
              usedLegacyFallback,
              exitCode: null,
              signal: null,
            },
          };
        }

        // Branch B: CLI-origin with "shutdown-negotiation" capability.
        const buildCliTerminalResult = async (meta: {
          readonly decision: "accepted" | "unhandled" | "no_response";
          readonly appReason: string | null;
          readonly appCode: string | null;
          readonly usedLegacyFallback: boolean;
        }): Promise<SessionCloseResult> => {
          const outcome = session.cliUnregisterOutcome;
          const graceful =
            session.pendingKillReasonCode === null &&
            session.status === "finished";
          const published = graceful
            ? await this.publishSessionOutputIfRequested(
                session,
                options.publishTarget,
              )
            : null;
          return {
            sessionId: session.sessionId,
            status: session.status,
            saved: session.saved ?? false,
            outputCid: session.outputCid ?? null,
            negotiation: {
              outcome: graceful ? "exited_gracefully" : "exited_abnormally",
              decision: meta.decision,
              appReason: meta.appReason,
              appCode: meta.appCode,
              timeoutPhase: null,
              usedLegacyFallback: meta.usedLegacyFallback,
              exitCode: outcome?.exitCode ?? session.exitCode,
              signal: outcome?.signal ?? session.reason?.signal ?? null,
            },
            ...(published ? { published } : {}),
          };
        };

        let cliPhase2Meta: {
          readonly decision: "accepted" | "unhandled";
          readonly appReason: string | null;
          readonly appCode: string | null;
          readonly usedLegacyFallback: boolean;
        };

        if (alreadyInPhase2Closing) {
          cliPhase2Meta = capturedClosingNegotiationMeta ??
            session.closingNegotiationMeta ?? {
              decision: "accepted",
              appReason: null,
              appCode: null,
              usedLegacyFallback: false,
            };
        } else {
          session.cliShutdownAck = undefined;
          session.cliUnregisterOutcome = undefined;
          session.pendingCancelRequestId = undefined;
          session.pendingCloseRequest = {
            requestId,
            reason,
            graceMs: frameGraceMs,
            requestedAt,
          };
          await this.persist();

          // CLI Phase 1: Wait for heartbeat shutdownAck or unregister.
          let cliP1Timer: NodeJS.Timeout | undefined;
          const cliP1 = await new Promise<
            | { readonly kind: "ack"; readonly ack: SessionShutdownAckInput }
            | { readonly kind: "terminal" }
            | { readonly kind: "timeout" }
            | { readonly kind: "aborted" }
          >((resolve) => {
            if (isSessionTerminal(session.status)) {
              resolve({ kind: "terminal" });
              return;
            }
            if (session.cliShutdownAck?.requestId === requestId) {
              resolve({ kind: "ack", ack: session.cliShutdownAck });
              return;
            }
            if (controller.signal.aborted) {
              resolve({ kind: "aborted" });
              return;
            }
            let done = false;
            const finish = (
              val:
                | {
                    readonly kind: "ack";
                    readonly ack: SessionShutdownAckInput;
                  }
                | { readonly kind: "terminal" }
                | { readonly kind: "timeout" }
                | { readonly kind: "aborted" },
            ) => {
              if (done) return;
              done = true;
              if (cliP1Timer) clearTimeout(cliP1Timer);
              controller.signal.removeEventListener("abort", onAbort);
              resolve(val);
            };
            const onAbort = () => {
              finish({ kind: "aborted" });
            };
            controller.signal.addEventListener("abort", onAbort, {
              once: true,
            });
            session.cliAckWaiters.push((ack) => {
              if (ack.requestId === requestId) {
                finish({ kind: "ack", ack });
              }
            });
            session.cliCloseWaiters.push(() => {
              finish({ kind: "terminal" });
            });
            cliP1Timer = setTimeout(() => {
              finish({ kind: "timeout" });
            }, negotiationTimeoutMs);
            cliP1Timer.unref();
          });

          if (
            cliP1.kind === "aborted" ||
            session.pendingKillReasonCode !== null
          ) {
            session.pendingCloseRequest = undefined;
            session.pendingCancelRequestId = requestId;
            return {
              sessionId: session.sessionId,
              status: session.status,
              saved: false,
              outputCid: null,
              negotiation: {
                outcome: "exited_abnormally",
                decision: "no_response",
                appReason:
                  session.pendingKillError ??
                  "Shutdown preempted by explicit Force Kill.",
                appCode:
                  session.pendingKillReasonCode === "resource_pressure_killed"
                    ? "RESOURCE_PRESSURE_KILLED"
                    : "KILLED_BY_USER",
                timeoutPhase: null,
                usedLegacyFallback: false,
                exitCode: session.exitCode,
                signal: session.reason?.signal ?? "SIGKILL",
              },
            };
          }

          if (cliP1.kind === "terminal") {
            session.pendingCloseRequest = undefined;
            return buildCliTerminalResult({
              decision:
                session.status === "finished" ? "accepted" : "no_response",
              appReason: null,
              appCode: null,
              usedLegacyFallback: false,
            });
          }

          if (cliP1.kind === "timeout") {
            session.pendingCloseRequest = undefined;
            session.pendingCancelRequestId = requestId;
            if (session.pid !== null && !this.isProcessAlive(session.pid)) {
              this.setStatus(
                session,
                "disconnected",
                "channel_disconnected",
                "daemon",
                "CLI process is no longer alive after shutdown negotiation timeout.",
              );
              await this.persist();
              this.emitSessionState(session);
            } else {
              await restoreRunningStatus();
            }
            return {
              sessionId: session.sessionId,
              status: session.status,
              saved: false,
              outputCid: null,
              negotiation: {
                outcome: "timed_out",
                decision: "no_response",
                appReason:
                  "CLI 会话未在协商宽限期内响应退出请求；宿主未自动强制终止，请检查对应终端进程后重试或显式执行「强制终止」。",
                appCode: "CLI_NEGOTIATION_TIMEOUT",
                timeoutPhase: "negotiation_response",
                usedLegacyFallback: false,
                exitCode: null,
                signal: null,
              },
            };
          }

          const ack = cliP1.ack;
          session.pendingCloseRequest = undefined;
          if (ack.decision === "rejected") {
            const isLegacyFallbackRejection =
              ack.code === "LEGACY_APP_NO_SHUTDOWN_HANDLER";
            await restoreRunningStatus();
            return {
              sessionId: session.sessionId,
              status: session.status,
              saved: false,
              outputCid: null,
              negotiation: {
                outcome: "rejected",
                decision: "rejected",
                appReason: ack.reason ?? "应用拒绝退出。",
                appCode: ack.code ?? null,
                timeoutPhase: null,
                usedLegacyFallback: isLegacyFallbackRejection,
                exitCode: null,
                signal: null,
              },
            };
          }

          // Category B: CLI did not close the non-MCP child (no ipab.mcp channel) — restore running status immediately.
          if (
            ack.decision === "unhandled" &&
            ack.code === "LEGACY_NON_MCP_NO_CHANNEL"
          ) {
            await restoreRunningStatus();
            return {
              sessionId: session.sessionId,
              status: session.status,
              saved: false,
              outputCid: null,
              negotiation: {
                outcome: "timed_out",
                decision: "unhandled",
                appReason:
                  ack.reason ??
                  "该存量应用未注册协商退出处理器且无安全关闭通道，进程仍在运行；请手动结束或显式执行「强制终止」。",
                appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
                timeoutPhase: "negotiation_response",
                usedLegacyFallback: true,
                exitCode: null,
                signal: null,
              },
            };
          }

          // ack.decision === "accepted" or Category A2 "unhandled"
          if (ack.decision === "accepted") {
            await teardownEmbedsAndDownstream();
          }
          cliPhase2Meta = {
            decision: ack.decision,
            appReason: ack.reason ?? null,
            appCode: ack.code ?? null,
            usedLegacyFallback: ack.decision === "unhandled",
          };
        }

        // CLI Phase 2: Wait for unregister with authoritative exit evidence.
        if (!isSessionTerminal(session.status)) {
          let cliP2Timer: NodeJS.Timeout | undefined;
          await new Promise<void>((resolve) => {
            if (
              isSessionTerminal(session.status) ||
              controller.signal.aborted
            ) {
              resolve();
              return;
            }
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              if (cliP2Timer) clearTimeout(cliP2Timer);
              controller.signal.removeEventListener("abort", onAbort);
              resolve();
            };
            const onAbort = () => {
              finish();
            };
            controller.signal.addEventListener("abort", onAbort, {
              once: true,
            });
            session.cliCloseWaiters.push(finish);
            cliP2Timer = setTimeout(finish, exitGraceMs);
            cliP2Timer.unref();
          });
        }

        if (isSessionTerminal(session.status)) {
          return buildCliTerminalResult(cliPhase2Meta);
        }

        if (
          controller.signal.aborted ||
          session.pendingKillReasonCode !== null
        ) {
          return {
            sessionId: session.sessionId,
            status: session.status,
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "exited_abnormally",
              decision: cliPhase2Meta.decision,
              appReason: cliPhase2Meta.appReason,
              appCode: cliPhase2Meta.appCode,
              timeoutPhase: null,
              usedLegacyFallback: cliPhase2Meta.usedLegacyFallback,
              exitCode:
                session.cliUnregisterOutcome?.exitCode ?? session.exitCode,
              signal:
                session.cliUnregisterOutcome?.signal ??
                session.reason?.signal ??
                (session.status === "interrupted" ? "SIGKILL" : null),
            },
          };
        }

        session.closingNegotiationMeta = cliPhase2Meta;
        session.updatedAt = new Date().toISOString();
        await this.persist();
        this.emitSessionState(session);
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "timed_out",
            decision: cliPhase2Meta.decision,
            appReason: cliPhase2Meta.appReason,
            appCode: cliPhase2Meta.appCode,
            timeoutPhase: "process_exit",
            usedLegacyFallback: cliPhase2Meta.usedLegacyFallback,
            exitCode: null,
            signal: null,
          },
        };
      } finally {
        // Atomically clear closingPromise and immediately hand off any late settledExit to prevent stuck "closing".
        session.closingPromise = undefined;
        session.activeShutdownController = undefined;
        session.activeShutdownRequestId = undefined;
        if (session.settledExit && !isSessionTerminal(session.status)) {
          this.applyManagedAppExit(session, session.settledExit, {
            closeReason: reason,
          });
        }
      }
    })();

    session.closingPromise = closeTask;
    return closeTask;
  }

  async closeSession(params: {
    readonly sessionId: string;
    readonly save?: boolean;
    readonly publishTarget?: string;
    readonly reason?: ShutdownRequestReason;
  }): Promise<SessionCloseResult> {
    if (params.save === true) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        'The "save: true" close option is no longer supported; call the application\'s own save tool before closing, or omit "save" for graceful shutdown negotiation.',
        { sessionId: params.sessionId },
        2,
      );
    }
    return this.requestGracefulShutdown(params.sessionId, {
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
      ...(params.publishTarget !== undefined
        ? { publishTarget: params.publishTarget }
        : {}),
    });
  }

  /**
   * Verified close path for System Console controlled OS-level actions ("close" | "cleanup").
   * Never calls App business tools or silently escalates to Force Kill.
   */
  async closeSessionVerified(params: {
    readonly sessionId: string;
    readonly action: "close" | "cleanup";
    readonly waitTimeoutMs?: number;
  }): Promise<VerifiedSessionCloseResult> {
    const session = this.requireSession(params.sessionId);

    if (session.status === "finished") {
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: params.action,
        processExited: true,
        outputCid: session.outputCid ?? null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation:
          params.action === "close"
            ? {
                outcome: "exited_gracefully",
                decision: "accepted",
                appReason: null,
                appCode: null,
                timeoutPhase: null,
                usedLegacyFallback: false,
                exitCode: session.exitCode ?? 0,
                signal: null,
              }
            : null,
        error: null,
      };
    }

    if (params.action === "cleanup") {
      if (
        session.status !== "crashed" &&
        session.status !== "interrupted" &&
        session.status !== "disconnected" &&
        session.status !== "closing"
      ) {
        return {
          sessionId: session.sessionId,
          status: "failed",
          action: "cleanup",
          processExited: false,
          outputCid: null,
          candidateOutputCid: session.candidateOutputCid ?? null,
          negotiation: null,
          error: `Cleanup only applies to crashed, interrupted, disconnected, or dead closing sessions (current status: ${session.status}).`,
        };
      }
      // Strict unknown-PID & live-process guard: cleanup is ONLY allowed when PID is known and confirmed dead.
      if (session.pid === null || this.isProcessAlive(session.pid)) {
        return {
          sessionId: session.sessionId,
          status: "failed",
          action: "cleanup",
          processExited: false,
          outputCid: null,
          candidateOutputCid: session.candidateOutputCid ?? null,
          negotiation: null,
          error:
            session.pid === null
              ? "Target process PID is unknown; refusing automatic cleanup. Use ipab doctor to inspect."
              : "Target process PID still appears alive without verified control; refusing automatic kill/cleanup. Use ipab doctor to inspect.",
        };
      }
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
      session.status = "finished";
      session.error = null;
      session.endedAt ??= new Date().toISOString();
      session.saved = false;
      session.outputCid = null;
      session.updatedAt = new Date().toISOString();
      this.releaseSessionScope(session);
      await this.persist();
      this.emitSessionState(session);
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: "cleanup",
        processExited: true,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: null,
        error: null,
      };
    }

    if (
      isSessionTerminal(session.status) ||
      session.status === "disconnected"
    ) {
      return {
        sessionId: session.sessionId,
        status: "failed",
        action: params.action,
        processExited: false,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: null,
        error:
          "Session is not controllable; inspect the process before cleanup.",
      };
    }

    const waitMs =
      params.waitTimeoutMs !== undefined
        ? Math.max(
            10,
            Math.min(IPAB_SHUTDOWN_GRACE_MAX_MS, params.waitTimeoutMs),
          )
        : undefined;
    const res = await this.requestGracefulShutdown(params.sessionId, {
      reason: "user_close",
      ...(waitMs !== undefined
        ? { negotiationTimeoutMs: waitMs, exitGraceMs: waitMs }
        : {}),
    });

    const neg = res.negotiation;
    if (neg.outcome === "exited_gracefully") {
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: "close",
        processExited: true,
        outputCid: res.outputCid,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: neg,
        error: null,
      };
    }
    if (neg.outcome === "rejected") {
      return {
        sessionId: session.sessionId,
        status: "rejected",
        action: "close",
        processExited: false,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: neg,
        error: neg.appReason ?? "Application rejected graceful shutdown.",
      };
    }
    if (neg.outcome === "timed_out") {
      return {
        sessionId: session.sessionId,
        status: "timed_out",
        action: "close",
        processExited: false,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: neg,
        error:
          neg.appReason ??
          (neg.timeoutPhase === "process_exit"
            ? "Application accepted shutdown but did not exit within grace period."
            : "Application did not respond to shutdown request within grace period."),
      };
    }
    return {
      sessionId: session.sessionId,
      status: "failed",
      action: "close",
      processExited: true,
      outputCid: null,
      candidateOutputCid: session.candidateOutputCid ?? null,
      negotiation: neg,
      error:
        session.error ??
        `Application exited abnormally (code=${String(neg.exitCode)}, signal=${String(neg.signal)}).`,
    };
  }

  findSessionByRunId(runId: string): SessionDetail | undefined {
    for (const session of this.sessions.values()) {
      if (session.runId === runId) {
        return this.toDetail(session);
      }
    }
    return undefined;
  }

  getSessionDetail(idOrRunId: string): SessionDetail | undefined {
    const found = this.lookupSession(idOrRunId);
    return found ? this.toDetail(found) : undefined;
  }

  async killSession(sessionId: string): Promise<SessionKillResult> {
    const session = this.requireSession(sessionId);
    if (
      isSessionTerminal(session.status) &&
      (session.pid === null || !this.isProcessAlive(session.pid))
    ) {
      return {
        sessionId: session.sessionId,
        status: session.status,
        pid: session.pid,
        killed: false,
        processExited: true,
        reason: session.reason ?? null,
      };
    }

    const res = await this.killSessionInternal(session, {
      reasonCode: "user_cancelled",
      errorDetail: "Killed by user.",
    });

    return {
      sessionId: session.sessionId,
      status: res.processExited ? session.status : "uncertain",
      pid: session.pid,
      killed: res.killed,
      processExited: res.processExited,
      reason: session.reason ?? null,
    };
  }

  async removeSession(
    sessionId: string,
  ): Promise<{ readonly removed: boolean; readonly runId: string | null }> {
    const session = this.lookupSession(sessionId);
    if (!session) return { removed: false, runId: null };
    const canonicalId = session.sessionId;
    if (!isSessionTerminal(session.status)) {
      if (
        session.status === "disconnected" &&
        session.pid !== null &&
        this.isProcessAlive(session.pid)
      ) {
        throw new SessionRegistryError(
          "SESSION_PROCESS_ALIVE",
          `Session "${canonicalId}" is disconnected with a live process (pid ${String(session.pid)}). Kill it with "ipab session kill ${canonicalId}" before removing.`,
        );
      }
      if (session.status !== "disconnected") {
        throw new SessionRegistryError(
          "SESSION_ACTIVE",
          `Session "${canonicalId}" is ${session.status}. Close or kill it before removing.`,
        );
      }
    }
    const runId = session.runId;
    this.clearIdleTimer(session);
    this.clearRetentionTimer(session);
    this.releaseSessionScope(session);
    await this.drainPendingEmbedCleanups();
    this.sessions.delete(canonicalId);
    await this.persist();
    return { removed: true, runId };
  }

  async shutdown(
    options: { readonly force?: boolean } = {},
  ): Promise<DaemonShutdownResult> {
    const force = options.force === true;
    if (this.shutdownCompleted) {
      return {
        accepted: true,
        rejectedSessions: [],
        timedOutSessions: [],
      };
    }
    if (this.inFlightShutdown) {
      const pending = this.inFlightShutdown;
      if (this.shuttingDown || !force) {
        return pending;
      }
      const prior = await pending;
      if (prior.accepted) {
        return prior;
      }
    }

    const runShutdown = async (): Promise<DaemonShutdownResult> => {
      const negotiationBudgetMs = Math.min(
        this.shutdownNegotiationTimeoutMs,
        4_000,
      );
      const exitBudgetMs = Math.min(this.graceMs, 2_000);
      const combinedBudgetMs = negotiationBudgetMs + exitBudgetMs;

      const candidates: InternalSession[] = [];
      for (const session of this.sessions.values()) {
        this.clearIdleTimer(session);
        this.clearEphemeralGraceTimer(session);
        if (isSessionTerminal(session.status)) continue;
        const isNegotiableDaemon =
          session.origin === "daemon" &&
          Boolean(session.managedApp || session.closingPromise);
        const isNegotiableCli =
          session.origin === "cli" &&
          (session.cliCapabilities.has(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY) ||
            Boolean(session.closingPromise));
        if (isNegotiableDaemon || isNegotiableCli) {
          candidates.push(session);
        }
      }

      const rejectedSessions: DaemonShutdownRejectedSession[] = [];
      const timedOutSessions: DaemonShutdownRejectedSession[] = [];

      if (candidates.length > 0) {
        await Promise.allSettled(
          candidates.map(async (session) => {
            try {
              let result: SessionCloseResult | null = null;
              if (session.closingPromise) {
                // Reuse in-flight closingPromise without sending a duplicate ShutdownRequestFrame.
                result = await Promise.race([
                  session.closingPromise,
                  new Promise<null>((resolve) => {
                    const t = setTimeout(() => {
                      resolve(null);
                    }, combinedBudgetMs);
                    t.unref();
                  }),
                ]);
                if (result === null) {
                  timedOutSessions.push({
                    sessionId: session.sessionId,
                    outcome: "timed_out",
                    appReason:
                      "In-flight session close did not complete within daemon shutdown budget.",
                    appCode: "DAEMON_SHUTDOWN_TIMEOUT",
                    timeoutPhase: "process_exit",
                  });
                  return;
                }
              } else {
                result = await this.requestGracefulShutdown(session.sessionId, {
                  reason: "daemon_shutdown",
                  negotiationTimeoutMs: negotiationBudgetMs,
                  exitGraceMs: exitBudgetMs,
                });
              }

              if (result.negotiation.outcome === "rejected") {
                rejectedSessions.push({
                  sessionId: session.sessionId,
                  outcome: "rejected",
                  appReason: result.negotiation.appReason,
                  appCode: result.negotiation.appCode,
                  timeoutPhase: null,
                });
              } else if (result.negotiation.outcome === "timed_out") {
                timedOutSessions.push({
                  sessionId: session.sessionId,
                  outcome: "timed_out",
                  appReason: result.negotiation.appReason,
                  appCode: result.negotiation.appCode,
                  timeoutPhase: result.negotiation.timeoutPhase,
                });
              }
            } catch (cause) {
              this.onDiagnostic(
                `[session][${session.sessionId}] Shutdown negotiation failed: ${formatError(cause)}`,
              );
              timedOutSessions.push({
                sessionId: session.sessionId,
                outcome: "timed_out",
                appReason: formatError(cause),
                appCode: "DAEMON_SHUTDOWN_ERROR",
                timeoutPhase: "negotiation_response",
              });
            }
          }),
        );
      }

      if (
        !force &&
        (rejectedSessions.length > 0 || timedOutSessions.length > 0)
      ) {
        // Refuse Daemon shutdown to avoid breaking IPC pipes and killing live sessions!
        for (const session of this.sessions.values()) {
          if (!isSessionTerminal(session.status)) {
            this.scheduleIdleTimer(session);
          }
        }
        await this.persist();
        return {
          accepted: false,
          rejectedSessions,
          timedOutSessions,
        };
      }

      this.shuttingDown = true;
      this.stopBackgroundTimers();
      const cleanupTasks: Promise<void>[] = [];
      for (const session of this.sessions.values()) {
        this.clearIdleTimer(session);
        this.clearRetentionTimer(session);
        this.clearEphemeralGraceTimer(session);
        this.releaseSessionScope(session);
        if (isSessionTerminal(session.status)) continue;

        session.unsubChannelClose?.();
        session.unsubChannelClose = undefined;
        session.channelEndpoint = undefined;
        session.pendingCloseRequest = undefined;
        const client = session.downstreamClient;
        session.downstreamClient = undefined;
        if (client) {
          cleanupTasks.push(client.close().catch(() => {}));
        }
        if (session.origin === "daemon") {
          const app = session.managedApp;
          session.managedApp = undefined;
          this.setStatus(
            session,
            "disconnected",
            "daemon_shutdown",
            "daemon",
            "Daemon forced shutdown.",
          );
          if (app?.kill) {
            cleanupTasks.push(
              app.kill("Daemon forced shutdown.").catch(() => {}),
            );
          } else if (app) {
            cleanupTasks.push(
              app
                .close({ cancel: true, reason: "Daemon forced shutdown." })
                .catch(() => {}),
            );
          } else if (
            session.pid !== null &&
            session.pid !== process.pid &&
            this.isProcessAlive(session.pid)
          ) {
            const pidToKill = session.pid;
            cleanupTasks.push(
              Promise.resolve()
                .then(() => this.killProcessTreeFn(pidToKill))
                .then(() => undefined)
                .catch(() => {
                  // Best-effort orphan cleanup on forced shutdown.
                }),
            );
          }
        } else {
          this.setStatus(
            session,
            "disconnected",
            "daemon_shutdown",
            "daemon",
            "Daemon forced shutdown.",
          );
        }
      }
      await Promise.allSettled(cleanupTasks);
      this.embedManager.stop();
      await this.drainPendingEmbedCleanups();
      this.sweepExpiredViewGrants();
      this.shutdownCompleted = true;
      await this.persist();
      return {
        accepted: true,
        rejectedSessions,
        timedOutSessions,
      };
    };

    const task = runShutdown();
    this.inFlightShutdown = task;
    try {
      return await task;
    } finally {
      if (this.inFlightShutdown === task) {
        this.inFlightShutdown = undefined;
      }
    }
  }

  // --- Embedded App Session host integration (EmbedRegistryHost) ---

  getDaemonPort(): number | null {
    return this.getDaemonPortFn?.() ?? null;
  }

  getMaxEmbedsPerParent(): number {
    if (this.hasExplicitMaxEmbedsPerParent) {
      return this.embedManager.limits.maxEmbedsPerParent;
    }
    if (this.getMaxEmbedsPerParentFn) {
      return this.getMaxEmbedsPerParentFn();
    }
    return this.embedManager.limits.maxEmbedsPerParent;
  }

  getConfiguredConsoleCid(): string | null {
    return this.getConfiguredConsoleCidFn?.() ?? null;
  }

  getSessionEventSeq(sessionId: string): number {
    return this.lookupSession(sessionId)?.eventSeq ?? 0;
  }

  isConsoleSession(sessionId: string): boolean {
    const session = this.lookupSession(sessionId);
    if (!session || !session.appCid) return false;
    const configuredCid = this.getConfiguredConsoleCid();
    if (!configuredCid) return false;
    const normalizedApp = canonicalizeCid(session.appCid) ?? session.appCid;
    const normalizedConfigured =
      canonicalizeCid(configuredCid) ?? configuredCid;
    return normalizedApp === normalizedConfigured;
  }

  isSessionEmbedCapable(sessionId: string): boolean {
    const session = this.lookupSession(sessionId);
    return Boolean(
      session?.runId &&
      session.appCid &&
      session.runId === session.sessionId &&
      (session.status === "active" || session.status === "detached") &&
      this.isRunEmbedCapableFn?.(session.runId, session.appCid),
    );
  }

  createEmbedChannel(sessionId: string): KernelChannelHandler {
    return createEmbedKernelChannelHandler({
      manager: this.embedManager,
      callerSessionId: sessionId,
      authorized: () => this.isSessionEmbedCapable(sessionId),
      resolveTarget: (spec, signal) => {
        if (!this.resolveScopedTarget)
          throw new EmbedSessionError(
            "EMBED_FORBIDDEN",
            "Missing scoped resolver.",
          );
        return this.resolveScopedTarget(sessionId, spec, signal);
      },
    });
  }

  endEmbedScope(sessionId: string): Promise<void> {
    this.revokeViewGrants(sessionId);
    this.embedManager.revokeAllForChild(sessionId, "run ended");
    return this.trackEmbedCleanup(
      this.embedManager.detachAllForParent(sessionId),
    );
  }

  hasActiveSessionClients(sessionId: string): boolean {
    const session = this.lookupSession(sessionId);
    if (!session) return false;
    if (this.hasAttachedClients(session)) return true;
    for (const embedEntry of session.embeddedViewports.values()) {
      const parent = this.sessions.get(embedEntry.parentSessionId);
      if (parent && !isSessionTerminal(parent.status)) {
        return true;
      }
    }
    return false;
  }

  getEmbedSessionRecord(sessionId: string): EmbedHostSessionRecord | null {
    const s = this.lookupSession(sessionId);
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      mode: s.mode,
      origin: s.origin,
      status: s.status,
      appCid: s.appCid,
      webUrl: s.webUrl,
      readOnly: s.readOnly,
      supportsOpenSave: s.supportsOpenSave,
      dirty: s.dirty,
      sdkDirty: Boolean(s.sdkMetadata?.dirty),
      views: s.views,
      allTools: s.allTools,
      embeddedViewports: s.embeddedViewports,
      childEmbedIds: s.childEmbedIds,
      ephemeralLifecycle: s.ephemeralLifecycle,
      eventSeq: s.eventSeq,
    };
  }

  async activateSessionForEmbed(sessionId: string): Promise<void> {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    session.hasEverAttachedClient = true;
    session.lifecycleEpoch += 1;
    const changed = this.activateSession(session);
    session.updatedAt = new Date(this.nowMs()).toISOString();
    await this.ensureAppAssetsBundleResolved(session);
    if (changed) {
      await this.persist();
      this.emitSessionState(session);
    }
  }

  async onEmbeddedViewportDetached(sessionId: string): Promise<void> {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    if (this.maybeTransitionToDetached(session)) {
      await this.persist();
    }
  }

  setSessionEphemeralLifecycle(
    sessionId: string,
    lifecycle: EphemeralSessionLifecycle,
  ): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    session.ephemeralLifecycle = lifecycle;
  }

  getStartupTimeoutMs(): number {
    return this.startupTimeoutMs;
  }

  async resolveOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    signal?: AbortSignal,
  ): Promise<ResolvedOpenTarget | null> {
    signal?.throwIfAborted();
    if (!this.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const resolvedTarget = await this.resolveTarget(spec.target);
    signal?.throwIfAborted();
    const resolvedApp = spec.appCid !== null ? spec.appCid : undefined;
    signal?.throwIfAborted();

    if (!this.runHost.resolveOpenTarget) {
      return null;
    }

    try {
      const preResolved = await this.runHost.resolveOpenTarget({
        target: resolvedTarget,
        ...(spec.swarm !== null ? { swarm: spec.swarm } : {}),
        ...(resolvedApp !== undefined ? { appCid: resolvedApp } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      signal?.throwIfAborted();
      if (!preResolved.appCid && spec.appCid === null) {
        throw new EmbedSessionError(
          "EMBED_NO_APP_BOUND",
          `Target "${spec.target}" has no bound default Open App.`,
          {
            target: spec.target,
            ...(preResolved.inputSchema !== undefined
              ? { schemaCid: preResolved.inputSchema }
              : {}),
          },
        );
      }
      return preResolved;
    } catch (cause) {
      if (cause instanceof EmbedSessionError) {
        throw cause;
      }
      if (
        cause instanceof HostError &&
        (cause.code === "NO_ASSOCIATION" || cause.code === "EMBED_NO_APP_BOUND")
      ) {
        const schemaMatch = /Schema\s+(\S+)/.exec(cause.message);
        const schemaCid =
          typeof cause.details?.schemaCid === "string"
            ? cause.details.schemaCid
            : schemaMatch?.[1];
        throw new EmbedSessionError("EMBED_NO_APP_BOUND", cause.message, {
          target: spec.target,
          ...(schemaCid !== undefined ? { schemaCid } : {}),
        });
      }
      throw cause;
    }
  }

  matchesEmbedScope(
    child: string,
    parent: string,
    target: ResolvedOpenTarget,
    newSession: boolean,
  ): boolean {
    const s = this.sessions.get(child);
    return Boolean(
      s &&
      s.origin === "daemon" &&
      s.owned &&
      (s.status === "active" || s.status === "detached") &&
      s.mode === "open" &&
      s.ephemeralLifecycle.kind !== "managed" &&
      s.ephemeralLifecycle.ownerSessionId === parent &&
      s.appCid === target.appCid &&
      s.bundleCid === target.bundleCid &&
      s.confirmedCid === target.bundleCid &&
      (!s.targetBaseCid ||
        s.targetBaseCid ===
          (target.openTarget?.initialCid ?? target.bundleCid)) &&
      s.reuseKey === (newSession ? null : target.reuseKey) &&
      !s.attachedBrowserClients.size &&
      !s.attachedViewports.size,
    );
  }

  findReusableSessionForEmbed(
    reuseKey: string,
    eligible?: (id: string) => boolean,
  ): string | null {
    const existing = this.findReusableSession(reuseKey, eligible);
    return existing ? existing.sessionId : null;
  }

  getInFlightOpenForEmbed(
    reuseKey: string,
    signal?: AbortSignal,
  ): {
    readonly promise: Promise<string>;
    readonly ownerSessionId: string | null;
  } | null {
    const inFlight = this.inFlightOpenByKey.get(reuseKey);
    if (!inFlight) return null;
    inFlight.attachWaiter?.(signal);
    return {
      promise: inFlight.promise.then((res) => res.session.sessionId),
      ownerSessionId: inFlight.ownerSessionId,
    };
  }

  async spawnOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    preResolved: ResolvedOpenTarget | null,
    parentSessionId: string,
    signalOrLegacyDepth?: AbortSignal | number,
  ): Promise<string> {
    const signal =
      typeof signalOrLegacyDepth === "number" ? undefined : signalOrLegacyDepth;
    signal?.throwIfAborted();
    if (!this.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const reuseKey = spec.newSession ? null : (preResolved?.reuseKey ?? null);
    const sharedController = new AbortController();
    const waiterCleanups: Array<() => void> = [];
    let activeWaiters = 0;
    let settled = false;
    const attachWaiter = (waiterSignal?: AbortSignal): void => {
      if (settled) return;
      if (waiterSignal?.aborted) return;
      activeWaiters++;
      if (waiterSignal) {
        const onAbort = () => {
          activeWaiters--;
          if (activeWaiters <= 0 && !settled) {
            sharedController.abort(waiterSignal.reason);
          }
        };
        waiterSignal.addEventListener("abort", onAbort, { once: true });
        waiterCleanups.push(() => {
          waiterSignal.removeEventListener("abort", onAbort);
        });
      }
    };
    attachWaiter(signal);

    const launchTask = (async (): Promise<{
      readonly session: SessionSummary;
      readonly tools: AppToolInlineSummary[];
      readonly views: readonly AppViewSpec[];
      readonly reused: boolean;
    }> => {
      sharedController.signal.throwIfAborted();
      let slot:
        | { readonly release: () => void; readonly consoleReserved: boolean }
        | undefined;
      let prepared: PreparedRun | undefined;
      let handedOff = false;
      try {
        const resolvedTarget =
          preResolved?.normalizedTarget ??
          (await this.resolveTarget(spec.target));
        sharedController.signal.throwIfAborted();
        const resolvedApp =
          preResolved?.appCid ??
          (spec.appCid !== null ? spec.appCid : undefined);
        sharedController.signal.throwIfAborted();
        slot = await this.acquireCapacitySlot({
          resolvedAppCid: resolvedApp,
          signal: sharedController.signal,
        });
        sharedController.signal.throwIfAborted();
        prepared = await this.runHost!.prepareRun({
          origin: "open",
          target: resolvedTarget,
          ...(spec.swarm !== null ? { swarm: spec.swarm } : {}),
          ...(resolvedApp !== undefined ? { appCid: resolvedApp } : {}),
          ...(preResolved !== null ? { preResolved } : {}),
          history: true,
          retain: true,
          signal: sharedController.signal,
        });
        sharedController.signal.throwIfAborted();
        handedOff = true;
        const launched = await this.launchDaemonSession(
          "open",
          prepared,
          {
            target: preResolved?.targetLabel ?? spec.target,
            swarm: preResolved?.swarmUrl ?? spec.swarm,
            reuseKey,
            targetBaseCid:
              preResolved?.openTarget?.initialCid ??
              prepared.openTarget?.initialCid ??
              null,
            ephemeralLifecycle: {
              kind: "ephemeral-active",
              ownerSessionId: parentSessionId,
            },
            signal: sharedController.signal,
          },
          slot,
        );
        return { ...launched, reused: false };
      } catch (cause) {
        if (prepared && !handedOff) {
          await this.runHost!.cancelRun(prepared.runId, {
            exitCode: 1,
            reason: formatError(cause),
          }).catch(() => {});
        }
        throw cause;
      } finally {
        settled = true;
        for (const cleanup of waiterCleanups) {
          cleanup();
        }
        waiterCleanups.length = 0;
        slot?.release();
      }
    })();

    if (!spec.newSession && reuseKey !== null) {
      const entry = {
        promise: launchTask,
        ownerSessionId: parentSessionId,
        attachWaiter,
      };
      this.inFlightOpenByKey.set(reuseKey, entry);
      void launchTask
        .finally(() => {
          if (this.inFlightOpenByKey.get(reuseKey) === entry) {
            this.inFlightOpenByKey.delete(reuseKey);
          }
        })
        .catch(() => {});
    }

    const result = await launchTask;
    return result.session.sessionId;
  }

  async closeSessionForEmbed(
    sessionId: string,
    reason: "embed_parent_cleanup",
  ): Promise<SessionCloseResult> {
    return this.requestGracefulShutdown(sessionId, { reason });
  }

  async persistSessionState(): Promise<void> {
    await this.persist();
  }
}
