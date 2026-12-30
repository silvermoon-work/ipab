import type { Readable } from "node:stream";

// ── Wire / ABI 1.0.0 structural types (zero @ipab/kernel-client dependency) ──

export type Cid = string;
export type Id = string;
export type U64 = string;
export type Time = string;
export type BytesBase64Url = string;
export type Path = string;
export type Cursor = string;
export type KeyId = string;
export type SignedJws = string;
export type SemVer = string;
export type Empty = Record<string, never>;

export interface ImplementationInfo {
  name: string;
  version: SemVer;
}

export interface KernelInfo {
  headCid: Cid;
  cursor: Cursor;
  abiVersion: SemVer;
  implementation: ImplementationInfo;
  deviceId: Id;
}

export interface Head {
  headCid: Cid;
  cursor: Cursor;
}

export interface Target {
  root: Cid | null;
  path: Path;
}

/**
 * `shared` addresses main; `private` addresses the local default root, not a
 * Runtime Home. This prevents accidental writes or publishing, not CID reads:
 * both roots use one block store and known CIDs may be read or probed.
 */
export type ContentSpace = "shared" | "private";
export const PRIVATE_STATE_DIRECTORY = "private-v1";
export const PRIVATE_STATE_PAIR_MARKER = "private-v1.owner";
export const PRIVATE_STATE_STORE_MARKER = "ipab-private-store";
export const PRIVATE_ROOT_RECEIPT = "local-private-v2.json";
export interface ContentAddress {
  readonly space: ContentSpace;
  readonly path: string;
}
export interface ContentScope extends ContentAddress {
  readonly boundary: "/";
  readonly origin: "direct" | "inherited";
}
export interface ContentTransfer {
  /** A historical `root` is an immutable CID, never a root selector. */
  readonly from: ContentAddress & Target;
  readonly to: ContentAddress;
  readonly expect: Condition;
  /** Destination HEAD CAS; null leaves the destination path condition in force. */
  readonly expectedHead: string | null;
  /** Required for private-to-shared copy; does not allow publishing the whole private root. */
  readonly expose?: true;
}

export interface Manifest {
  title: string;
  description: string;
  entry: string;
  type: string;
  preview: string | null;
}

export type NodeKind = "file" | "block" | "directory" | "bundle";

export type Node =
  | {
      kind: "file";
      size: U64;
    }
  | {
      kind: "block";
      codec: "raw";
      size: U64;
    }
  | {
      kind: "directory";
      entries: U64;
      invalidManifest: boolean;
    }
  | {
      kind: "bundle";
      entries: U64;
      tid: Cid;
      manifestCid: Cid;
      manifest: Manifest;
    };

export interface Inspection {
  rootCid: Cid;
  cid: Cid;
  node: Node;
}

export interface Entry {
  name: string;
  cid: Cid;
  kind: NodeKind;
}

export interface Page {
  rootCid: Cid;
  cid: Cid;
  entries: Entry[];
  next: string | null;
}

export interface Receipt {
  cid: Cid;
  protectedUntil: Time;
}

export type Presence = "missing" | "partial" | "complete";

export interface Availability {
  states: Presence[];
  protectedUntil: Time;
}

export type Condition =
  { kind: "any" } | { kind: "absent" } | { kind: "equal"; cid: Cid };

export type Change =
  | { kind: "bind"; path: Path; cid: Cid; expect: Condition }
  | { kind: "remove"; path: Path; expect: Condition };

export interface ContentInspectRequest {
  target: Target;
}

export interface ContentListRequest {
  target: Target;
  after: string | null;
  limit: number;
}

export interface ContentProbeRequest {
  cids: Cid[];
}

export interface ContentCommitRequest {
  expectedHead: Cid | null;
  changes: Change[];
}

export interface ContentCommitResponse {
  headCid: Cid;
  cursor: Cursor;
  previousHead: Cid;
}

export type ByteRange =
  | { start: number | bigint; end?: number | bigint }
  | { suffix: number | bigint };

export interface DownloadFileOptions {
  target: Target;
  range?: ByteRange | string;
  signal?: AbortSignal;
}

export interface DownloadFileResult {
  status: 200 | 206;
  rootCid: Cid;
  nodeCid: Cid;
  etag: string;
  acceptRanges: string;
  contentLength: number;
  contentRange: string | null;
  stream: Readable;
}

export interface DownloadCarOptions {
  target: Target;
  signal?: AbortSignal;
}

export interface DownloadCarResult {
  rootCid: Cid;
  nodeCid: Cid;
  stream: Readable;
}

export interface Payload {
  data: BytesBase64Url;
}

export interface LogWindow {
  first: U64;
  next: U64;
  end: U64;
  data: BytesBase64Url;
  cursor: Cursor;
}

export interface Authority {
  root: KeyId;
  generation: U64;
  epoch: U64;
  roster: SignedJws | null;
}

export interface Verdict {
  trusted: boolean;
  epoch: U64;
  barrier: BytesBase64Url;
}

export interface Evidence {
  epoch: U64;
  records: SignedJws[];
  next: KeyId | null;
  revision: U64;
}

export interface TrustInstallRequest {
  roster: SignedJws;
}

export interface TrustApplyRequest {
  decision: SignedJws;
}

export type HostTrustApplyInput =
  | { readonly decision: SignedJws; readonly roster?: never }
  | { readonly roster: SignedJws; readonly decision?: never };

export interface TrustApplyResponse {
  changed: boolean;
}

export interface TrustListRequest {
  appCid: Cid;
  deviceId: Id | null;
  after: KeyId | null;
  limit: number;
}

export interface UnixEndpointOptions {
  platform: NodeJS.Platform;
  euid: number;
  runUserExists: boolean;
}

// ── L1 Host domain DTOs & state records ──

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

export interface ActivityWaitInput {
  readonly activityId: string;
  readonly afterSeq?: number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly snapshotTail?: number;
}

export interface ActivityWaitResult {
  readonly activityId: string;
  readonly events: readonly ActivityEventRecord[];
  readonly nextSeq: number;
  readonly snapshotTail: number;
  readonly hasMore: boolean;
  readonly timedOut: boolean;
  readonly terminated: boolean;
  readonly reason: ActivityTerminalReason | null;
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

export interface RegisterServiceInput {
  readonly serviceId: string;
  readonly appCid: string;
  readonly argvTemplate?: readonly string[];
  readonly restartPolicy?: RestartPolicy;
  readonly contractVersion?: string;
}

export interface UpdateServiceInput {
  readonly appCid?: string;
  readonly argvTemplate?: readonly string[];
  readonly restartPolicy?: RestartPolicy;
  readonly contractVersion?: string;
}

export interface ServiceView {
  readonly service: ServiceRecord;
  readonly runtime: ServiceRuntimeRecord;
  readonly activeRun: RunRecord | null;
  readonly activeGrant: LaunchGrantRecord | null;
}

export type InstanceKeyMode = "singleton" | "target" | "independent";
export type OpenDisposition = "created" | "reused";

export interface OpenActivityInput {
  readonly appCid: string;
  readonly stableAppIdentity?: string;
  readonly targetId?: string | null;
  readonly canonicalTargetIdentity?: string | null;
  readonly argv?: readonly string[];
  readonly contractVersion?: string;
  readonly singleton?: boolean;
  readonly forceNew?: boolean;
  readonly participantId?: string;
  readonly leaseTtlMs?: number;
  readonly signal?: AbortSignal;
}

export interface OpenActivityResult {
  readonly activityId: string;
  readonly sessionId: string | null;
  readonly attachmentId: string | null;
  readonly webUrl?: string;
  readonly disposition: OpenDisposition;
  readonly activity: ActivityRecord;
}

export interface ActivityView {
  readonly activity: ActivityRecord;
  readonly activeRun: RunRecord | null;
  readonly attachments: readonly AttachmentRecord[];
}

export interface HandoffNoteCurrent {
  readonly activityId: string;
  readonly version: number;
  readonly text: string | null;
  readonly author: string | null;
  readonly operationId: string | null;
  readonly updatedAt: string | null;
}

export interface HandoffNoteHistoryEntry {
  readonly activityId: string;
  readonly version: number;
  readonly text: string | null;
  readonly author: string;
  readonly operationId: string;
  readonly createdAt: string;
}

export interface HandoffNoteSetResult {
  readonly note: HandoffNoteCurrent;
  readonly idempotentReplay: boolean;
}

export type WatchdogLifecycleState =
  | "idle"
  | "starting"
  | "healthy"
  | "busy"
  | "restarting"
  | "stopping"
  | "stopped";

export interface L1WatchdogStatus {
  readonly state: WatchdogLifecycleState;
  readonly stateDir: string;
  readonly endpoint: string | null;
  readonly pid: number | null;
  readonly info: KernelInfo | null;
  readonly restartCount: number;
  readonly shutdownFence: boolean;
}

export type GatewayState =
  "disabled" | "starting" | "listening" | "unavailable" | "stopping";

export interface GatewayMemberStatus {
  readonly deviceId: string;
  readonly authorized: boolean;
  readonly connected: boolean;
  readonly activeConnections: number;
  readonly activeStreams: number;
  readonly lastSuccessAt: string | null;
}

export interface GatewayStatus {
  readonly enabled: boolean | null;
  readonly state: GatewayState;
  readonly reason: string | null;
  readonly listening: boolean;
  readonly endpoint?: string | null;
  readonly lastSuccessAt?: string | null;
  readonly members?: readonly GatewayMemberStatus[];
}
