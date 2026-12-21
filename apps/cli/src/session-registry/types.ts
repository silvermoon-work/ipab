import type { ChildProcess } from "node:child_process";
import type {
  OpenSessionReport,
  SessionBackgroundRetention,
  SessionRetentionOwner,
  ShutdownRequestReason,
} from "@ipab/app-protocol";
import {
  IPAB_MCP_CHANNEL_NAME,
  type ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import type {
  CallToolResult,
  ClientCapabilities,
  ReadResourceResult,
  Resource,
  Tool,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { CID } from "multiformats/cid";
import type { UnixfsNode } from "@ipab/ipfs-store";
import type { SessionPolicyConfig } from "../config.js";
import type { OpenPendingDraftDescriptor } from "../context.js";
import type { PreparedOpenTargetInfo, PreparedRun } from "../daemon-client.js";
import type {
  EmbedAttachment,
  EmbedLimitsConfig,
  EmbedRegistryHost,
  EmbedSessionTargetSpec,
  EphemeralSessionLifecycle,
} from "../daemon-embed-session.js";
import { HostError } from "../host-error.js";
import type {
  ContextRetentionHandler,
  ContextServer,
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "../ipc.js";
import type { KillProcessTreeResult } from "../process-kill.js";
import type {
  MemorySampleSource,
  ProcessMemorySampler,
  SessionMemorySample,
} from "../process-memory.js";
import {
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
} from "../session-pressure.js";
import type { RunRecord } from "../state.js";
import { parseFsReadTarget } from "../swarm-fs-path.js";

export function canonicalizeSwarmTarget(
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

export interface CapacitySlotLease {
  readonly release: () => void;
  readonly consoleReserved: boolean;
}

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

export function isStatusReason(value: unknown): value is SessionStatusReason {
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

import type { ShutdownTimeoutPhase } from "../shutdown-negotiation.js";

export type { ShutdownTimeoutPhase };

export type ShutdownNegotiationOutcome =
  "exited_gracefully" | "rejected" | "timed_out" | "exited_abnormally";

export interface ShutdownNegotiationDetail {
  readonly outcome: ShutdownNegotiationOutcome;
  readonly decision: "accepted" | "rejected" | "unhandled" | "no_response";
  readonly appReason: string | null;
  readonly appCode: string | null;
  readonly timeoutPhase: ShutdownTimeoutPhase | null;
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
  readonly timeoutPhase: ShutdownTimeoutPhase | null;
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

export interface ManagedDaemonAppProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError?: string | null;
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
  readonly processExited: Promise<ManagedDaemonAppProcessExit>;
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
  readonly allowPreviewImages?: boolean;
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
    options?: {
      readonly signal?: AbortSignal;
      readonly runId?: string | null;
    },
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
  readonly openBrowserUrl?: (
    url: string,
    kind?: "daemon-session" | "web-app",
  ) => void;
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
  readonly isRunPreviewCapable?: (runId: string, appCid: string) => boolean;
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
    exitCode = code === "SESSION_ID_CONFLICT" ? 3 : 1,
  ) {
    super(messageText, exitCode, code, "session", details);
    this.name = "SessionRegistryError";
  }
}

export interface PersistedSessionRecord {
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

export interface PersistedSessionsFile {
  readonly v: 1;
  readonly sessions: readonly PersistedSessionRecord[];
}

export interface InternalSession {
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
  settledProcessExit?: ManagedDaemonAppProcessExit | undefined;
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isGracefulManagedExit(exit: ManagedDaemonAppExit): boolean {
  return (
    exit.code === 0 && exit.exitCode === 0 && !exit.signal && !exit.cancelled
  );
}

export function isCleanCancelledManagedExit(
  exit: ManagedDaemonAppExit,
): boolean {
  return (
    exit.cancelled &&
    exit.code === 0 &&
    !exit.signal &&
    (exit.exitCode === 0 || exit.exitCode === 130)
  );
}

export function isCleanManagedExit(exit: ManagedDaemonAppExit): boolean {
  return isGracefulManagedExit(exit) || isCleanCancelledManagedExit(exit);
}

export function effectiveManagedExitCode(
  exit: ManagedDaemonAppExit,
): number | null {
  return exit.code === 0 && exit.exitCode !== 0 ? exit.exitCode : exit.code;
}

export function canonicalizeCid(value: string): string | null {
  try {
    return CID.parse(value).toV1().toString();
  } catch {
    return null;
  }
}

export function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function parseMaxSessions(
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

export function parseIdleTimeoutMs(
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

export async function withTimeout<T>(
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
