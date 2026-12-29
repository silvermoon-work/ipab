import type {
  ActivityView,
  ActivityWaitInput,
  ActivityWaitResult,
  AttachmentRecord,
  Authority,
  Availability,
  Change,
  Cid,
  ContentCommitResponse,
  ContentInspectRequest,
  ContentListRequest,
  ContentProbeRequest,
  Cursor,
  Evidence,
  GatewayStatus,
  HandoffNoteCurrent,
  HandoffNoteHistoryEntry,
  HandoffNoteSetResult,
  Head,
  HostTrustApplyInput,
  Inspection,
  KernelInfo,
  L1WatchdogStatus,
  LogWindow,
  OpenActivityInput,
  OpenActivityResult,
  Page,
  Payload,
  Receipt,
  RegisterServiceInput,
  ServiceView,
  Target,
  TrustApplyResponse,
  TrustInstallRequest,
  TrustListRequest,
  UpdateServiceInput,
  Verdict,
} from "./host-types.js";

export type HostCallSource = "local" | "remote";

export interface RemotePrincipal {
  readonly deviceId: string;
  readonly root: string;
  readonly generation: bigint;
  readonly epoch: bigint;
}

export type HostCallContext =
  | { readonly source: "local"; readonly signal: AbortSignal }
  | {
      readonly source: "remote";
      readonly principal: RemotePrincipal;
      readonly signal: AbortSignal;
    };

export interface OpenBytes {
  readonly bytes: AsyncIterable<Uint8Array>;
  cancel(): void;
}

export interface FileRead extends OpenBytes {
  readonly status: 200 | 206;
  readonly rootCid: Cid;
  readonly nodeCid: Cid;
  readonly etag: string;
  readonly acceptRanges: string;
  readonly contentLength: number;
  readonly contentRange: string | null;
}

export interface CarRead extends OpenBytes {
  readonly rootCid: Cid;
  readonly nodeCid: Cid;
}

export interface EventFilter {
  readonly topics: string;
  readonly sessions: string;
  readonly lastEventId?: Cursor;
  readonly rawQuery?: string;
}

export interface L1HostCapabilities {
  readonly activityExpectedSessionId?: boolean;
  readonly shutdownExpectedWorkbenchRunId?: boolean;
}

export const L1_API_VERSION = "1.0.0";

export interface L1HostStatusResponse {
  readonly stateDir: string;
  readonly stateHash: string;
  readonly endpoint: string;
  readonly workbenchRunId: string;
  readonly deviceId: string;
  readonly l1ApiVersion?: string;
  readonly kernel: KernelInfo | null;
  readonly watchdog: L1WatchdogStatus;
  readonly trustUnavailable: boolean;
  readonly shutdownFence: boolean;
  readonly gateway: GatewayStatus;
  readonly capabilities?: L1HostCapabilities;
}

export class HostApiError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: string,
    message: string,
    statusCode = 500,
    details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "HostApiError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface HostControl {
  status(ctx: HostCallContext): Promise<L1HostStatusResponse>;
  shutdown(
    ctx: HostCallContext,
    expectedWorkbenchRunId?: string,
  ): Promise<{ stopping: true }>;
}

export interface ServiceOps {
  register(
    input: RegisterServiceInput,
    ctx: HostCallContext,
  ): Promise<ServiceView>;
  list(ctx: HostCallContext): Promise<{ services: ServiceView[] }>;
  inspect(serviceId: string, ctx: HostCallContext): Promise<ServiceView>;
  enable(serviceId: string, ctx: HostCallContext): Promise<ServiceView>;
  authorize(serviceId: string, ctx: HostCallContext): Promise<ServiceView>;
  disable(serviceId: string, ctx: HostCallContext): Promise<ServiceView>;
  start(serviceId: string, ctx: HostCallContext): Promise<ServiceView>;
  stop(serviceId: string, ctx: HostCallContext): Promise<ServiceView>;
  restart(serviceId: string, ctx: HostCallContext): Promise<ServiceView>;
  update(
    serviceId: string,
    patch: UpdateServiceInput,
    ctx: HostCallContext,
  ): Promise<ServiceView>;
  remove(
    serviceId: string,
    ctx: HostCallContext,
  ): Promise<{ serviceId: string; removed: boolean }>;
  resetFailed(serviceId: string, ctx: HostCallContext): Promise<ServiceView>;
}

export interface ActivityOps {
  open(
    input: Omit<OpenActivityInput, "signal">,
    ctx: HostCallContext,
  ): Promise<OpenActivityResult>;
  list(ctx: HostCallContext): Promise<{ activities: ActivityView[] }>;
  inspect(activityId: string, ctx: HostCallContext): Promise<ActivityView>;
  attach(
    input: { activityId: string; participantId: string; leaseTtlMs?: number },
    ctx: HostCallContext,
  ): Promise<AttachmentRecord>;
  heartbeat(
    input: { attachmentId: string; leaseTtlMs?: number },
    ctx: HostCallContext,
  ): Promise<AttachmentRecord>;
  detach(
    attachmentId: string,
    ctx: HostCallContext,
  ): Promise<{
    attachmentId: string;
    activityId: string;
    remainingAttachments: number;
  }>;
  suspend(activityId: string, ctx: HostCallContext): Promise<ActivityView>;
  kill(activityId: string, ctx: HostCallContext): Promise<ActivityView>;
  request(
    input: {
      activityId: string;
      payload: Payload;
      timeoutMilliseconds?: number;
      expectedSessionId?: string;
    },
    ctx: HostCallContext,
  ): Promise<Payload>;
  notify(
    input: {
      activityId: string;
      payload: Payload;
      expectedSessionId?: string;
    },
    ctx: HostCallContext,
  ): Promise<Record<string, never>>;
  logs(
    input: { activityId: string; offset?: string | null; limit?: number },
    ctx: HostCallContext,
  ): Promise<LogWindow>;
  wait(
    input: ActivityWaitInput,
    ctx: HostCallContext,
  ): Promise<ActivityWaitResult>;
}

export interface NoteOps {
  get(activityId: string, ctx: HostCallContext): Promise<HandoffNoteCurrent>;
  set(
    input: {
      activityId: string;
      expectedVersion: number;
      text: string | null;
      operationId: string;
      author?: string;
    },
    ctx: HostCallContext,
  ): Promise<HandoffNoteSetResult>;
  history(
    activityId: string,
    ctx: HostCallContext,
  ): Promise<{ entries: HandoffNoteHistoryEntry[] }>;
}

export interface TrustOps {
  inspect(ctx: HostCallContext): Promise<Authority>;
  evaluate(
    input: { appCid: string; deviceId?: string },
    ctx: HostCallContext,
  ): Promise<Verdict>;
  list(input: TrustListRequest, ctx: HostCallContext): Promise<Evidence>;
  install(input: TrustInstallRequest, ctx: HostCallContext): Promise<Authority>;
  apply(
    input: HostTrustApplyInput,
    ctx: HostCallContext,
  ): Promise<TrustApplyResponse>;
}

export interface ContentApi {
  snapshot(ctx: HostCallContext): Promise<Head>;
  inspect(
    req: ContentInspectRequest,
    ctx: HostCallContext,
  ): Promise<Inspection>;
  list(req: ContentListRequest, ctx: HostCallContext): Promise<Page>;
  probe(req: ContentProbeRequest, ctx: HostCallContext): Promise<Availability>;
  commit(
    req: { expectedHead: Cid | null; changes: Change[] },
    ctx: HostCallContext,
  ): Promise<ContentCommitResponse>;
  putFile(
    source: AsyncIterable<Uint8Array>,
    ctx: HostCallContext,
  ): Promise<Receipt>;
  putCar(
    source: AsyncIterable<Uint8Array>,
    ctx: HostCallContext,
  ): Promise<Receipt>;
  getFile(
    target: Target,
    range: string | undefined,
    ctx: HostCallContext,
  ): Promise<FileRead>;
  getCar(
    target: Target,
    ctx: HostCallContext,
    range?: string,
  ): Promise<CarRead>;
}

export interface HostApi {
  readonly host: HostControl;
  readonly services: ServiceOps;
  readonly activities: ActivityOps;
  readonly notes: NoteOps;
  readonly trust: TrustOps;
  readonly content: ContentApi;
  openEvents(filter: EventFilter, ctx: HostCallContext): Promise<OpenBytes>;
}
