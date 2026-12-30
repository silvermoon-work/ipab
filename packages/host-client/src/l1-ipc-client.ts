import http from "node:http";
import type { Readable } from "node:stream";
import type { TemporaryRoot, TemporaryRootLease } from "./workbench-client.js";
import type { L1HostStatusResponse, OpenBytes } from "./host-api.js";
import { HostProtocolError } from "./host-failure.js";
import type {
  ActivityView,
  ActivityWaitInput,
  ActivityWaitResult,
  AttachmentRecord,
  Authority,
  Availability,
  ContentCommitRequest,
  ContentCommitResponse,
  ContentAddress,
  ContentScope,
  ContentSpace,
  ContentTransfer,
  ContentInspectRequest,
  ContentListRequest,
  ContentProbeRequest,
  Cursor,
  DownloadCarOptions,
  DownloadCarResult,
  DownloadFileOptions,
  DownloadFileResult,
  Evidence,
  HandoffNoteCurrent,
  HandoffNoteHistoryEntry,
  HandoffNoteSetResult,
  Head,
  HostTrustApplyInput,
  Inspection,
  LogWindow,
  OpenActivityInput,
  OpenActivityResult,
  Page,
  Payload,
  Receipt,
  RegisterServiceInput,
  ServiceView,
  TrustApplyResponse,
  TrustInstallRequest,
  TrustListRequest,
  UpdateServiceInput,
  Verdict,
} from "./host-types.js";
import { deriveL1Endpoint, type DeriveL1EndpointDeps } from "./l1-endpoint.js";
import { L1HttpClient, type L1HttpClientConfig } from "./l1-http-client.js";

export interface L1IpcCallOptions {
  readonly signal?: AbortSignal;
}

export interface OpenEventsClientOptions {
  readonly topics: readonly string[] | string;
  readonly sessions: readonly string[] | string;
  readonly lastEventId?: Cursor;
  readonly signal?: AbortSignal;
}

/**
 * Local IPC only. The default private root is separate from main and Runtime
 * Home, but uses the same block store. Known CIDs (including historical
 * directories) may still be read, probed or reused through ordinary content
 * requests; use independent authorization or storage if CID reads must be
 * confidential.
 */
export interface LocalContentClient {
  readonly private: Pick<
    L1IpcClient,
    | "content"
    | "uploadFile"
    | "uploadCar"
    | "downloadFile"
    | "downloadCar"
    | "createTemporaryRoot"
  >;
  scope(
    address: ContentAddress,
    options?: L1IpcCallOptions,
  ): Promise<ContentScope>;
  /** Bind the fixed source CID using destination CAS, without CAR transfer. */
  copy(
    input: ContentTransfer,
    options?: L1IpcCallOptions,
  ): Promise<ContentCommitResponse>;
  /** Move atomically within one space; cross-root moves are not supported. */
  move(
    input: ContentTransfer,
    options?: L1IpcCallOptions,
  ): Promise<ContentCommitResponse>;
}

function temporaryRootPrefix(space: ContentSpace): string {
  return space === "private"
    ? "/v1/local/private/temporary-roots"
    : "/v1/temporary-roots";
}

function validateTemporaryLease(lease: unknown) {
  const end =
    lease &&
    typeof lease === "object" &&
    "expiresAt" in lease &&
    typeof lease.expiresAt === "string"
      ? Date.parse(lease.expiresAt)
      : NaN;
  const protection =
    lease &&
    typeof lease === "object" &&
    "protectedUntil" in lease &&
    typeof lease.protectedUntil === "string"
      ? Date.parse(lease.protectedUntil)
      : NaN;
  if (
    !Number.isFinite(end) ||
    !Number.isFinite(protection) ||
    protection < end
  ) {
    throw new HostProtocolError(
      "Host returned an invalid temporary root lease.",
    );
  }
}

function validateAvailability(value: unknown, count: number): Availability {
  if (
    !value ||
    typeof value !== "object" ||
    !("states" in value) ||
    !Array.isArray(value.states) ||
    value.states.length !== count ||
    !value.states.every(
      (state: unknown) =>
        state === "complete" || state === "partial" || state === "missing",
    ) ||
    !("protectedUntil" in value) ||
    typeof value.protectedUntil !== "string" ||
    !Number.isFinite(Date.parse(value.protectedUntil))
  ) {
    throw new HostProtocolError("Host returned invalid content availability.");
  }
  return { states: value.states, protectedUntil: value.protectedUntil };
}

/**
 * Local HTTP/1.1 IPC client communicating with L1 host over UDS / Windows Named Pipe.
 * Supports bounded JSON control calls, streaming File/CAR uploads & downloads, and independent SSE.
 */
export class L1IpcClient {
  readonly endpoint: string;
  private readonly httpClient: L1HttpClient;
  readonly localContent: LocalContentClient;

  readonly content: {
    readonly snapshot: (opts?: L1IpcCallOptions) => Promise<Head>;
    readonly inspect: (
      req: ContentInspectRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Inspection>;
    readonly list: (
      req: ContentListRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Page>;
    readonly probe: (
      req: ContentProbeRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Availability>;
    readonly commit: (
      req: ContentCommitRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<ContentCommitResponse>;
  };

  constructor(
    options:
      | { stateDir: string; endpointDeps?: DeriveL1EndpointDeps }
      | { endpoint: string },
    temporaryHandle?: string,
    temporarySpace: ContentSpace = "shared",
  ) {
    this.endpoint =
      "endpoint" in options
        ? options.endpoint
        : deriveL1Endpoint(options.stateDir, options.endpointDeps).endpoint;

    const config: L1HttpClientConfig = {
      defaultHostHeader: "localhost",
      connectionHeader: "close",
      transportLabel: "L1 IPC",
      createRequest: (params, onResponse) =>
        http.request(
          {
            socketPath: this.endpoint,
            method: params.method,
            path: temporaryHandle
              ? params.path.replace(
                  /^\/v1\/content\//,
                  `${temporaryRootPrefix(temporarySpace)}/content/`,
                )
              : params.path,
            agent: false,
            headers: temporaryHandle
              ? { ...params.headers, "IPAB-Temporary-Root": temporaryHandle }
              : params.headers,
            ...(params.signal ? { signal: params.signal } : {}),
          },
          onResponse,
        ),
    };
    this.httpClient = new L1HttpClient(config);
    this.content = this.contentControl("/v1/content");
    const contentPrefix = "/v1/local/private/content";
    const transport = new L1HttpClient({ ...config, contentPrefix });
    this.localContent = {
      private: {
        content: this.contentControl(contentPrefix),
        uploadFile: (source, opts) => transport.uploadFile(source, opts),
        uploadCar: (source, opts) => transport.uploadCar(source, opts),
        downloadFile: (opts) => transport.downloadFile(opts),
        downloadCar: (opts) => transport.downloadCar(opts),
        createTemporaryRoot: (input, opts) =>
          this.createScopedTemporaryRoot("private", input, opts),
      },
      scope: (address, opts) =>
        this.requestJson("POST", "/v1/local/content/scope", address, opts),
      copy: (input, opts) =>
        this.requestJson("POST", "/v1/local/content/copy", input, opts),
      move: (input, opts) =>
        this.requestJson("POST", "/v1/local/content/move", input, opts),
    };
  }

  private contentControl(prefix: string): L1IpcClient["content"] {
    return {
      snapshot: (opts) =>
        this.requestJson("POST", `${prefix}/snapshot`, {}, opts),
      inspect: (req, opts) =>
        this.requestJson("POST", `${prefix}/inspect`, req, opts),
      list: (req, opts) =>
        this.requestJson("POST", `${prefix}/list`, req, opts),
      probe: (req, opts) =>
        this.requestJson<unknown>("POST", `${prefix}/probe`, req, opts).then(
          (value) => validateAvailability(value, req.cids.length),
        ),
      commit: (req, opts) =>
        this.requestJson("POST", `${prefix}/commit`, req, opts),
    };
  }

  createTemporaryRoot(
    input: { cid: string | null; ttlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<TemporaryRoot> {
    return this.createScopedTemporaryRoot("shared", input, opts);
  }

  private async createScopedTemporaryRoot(
    space: ContentSpace,
    input: { cid: string | null; ttlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<TemporaryRoot> {
    const receipt = await this.requestJson<
      TemporaryRootLease & { handle: string }
    >("POST", `${temporaryRootPrefix(space)}/create`, input, opts);
    return this.temporaryRoot(space, receipt);
  }

  private temporaryRoot(
    space: ContentSpace,
    { handle, ...initial }: TemporaryRootLease & { handle: string },
  ): TemporaryRoot {
    const handlePattern =
      space === "private"
        ? /^private\.[A-Za-z0-9_-]{43}$/
        : /^[A-Za-z0-9_-]{43}$/;
    if (typeof handle !== "string" || !handlePattern.test(handle)) {
      throw new HostProtocolError(
        "Host returned an invalid temporary root handle.",
      );
    }
    validateTemporaryLease(initial);
    const ipc = new L1IpcClient({ endpoint: this.endpoint }, handle, space);
    const prefix = temporaryRootPrefix(space);
    let lease = Object.freeze(initial);
    return {
      get lease() {
        return lease;
      },
      client: {
        content: ipc.content,
        uploadFile: (source, opts) => ipc.uploadFile(source, opts),
        uploadCar: (source, opts) => ipc.uploadCar(source, opts),
        downloadFile: (opts) => ipc.downloadFile(opts),
        downloadCar: (opts) => ipc.downloadCar(opts),
      },
      renew: async (ttlMs, opts) => {
        const next = await ipc.requestJson<TemporaryRootLease>(
          "POST",
          `${prefix}/renew`,
          { ttlMs },
          opts,
        );
        validateTemporaryLease(next);
        if (Date.parse(next.expiresAt) >= Date.parse(lease.expiresAt)) {
          lease = Object.freeze(next);
        }
        return lease;
      },
      release: async (opts) => {
        await ipc.requestJson("POST", `${prefix}/release`, {}, opts);
      },
      derive: async (cid, ttlMs, opts) =>
        this.temporaryRoot(
          space,
          await ipc.requestJson<TemporaryRootLease & { handle: string }>(
            "POST",
            `${prefix}/derive`,
            { cid, ttlMs },
            opts,
          ),
        ),
    };
  }

  requestJson<T>(
    method: "GET" | "POST",
    routePath: string,
    body?: unknown,
    options?: L1IpcCallOptions,
  ): Promise<T> {
    return this.httpClient.requestJson<T>(method, routePath, body, options);
  }

  request<T>(
    method: "GET" | "POST",
    routePath: string,
    body?: unknown,
    options?: L1IpcCallOptions,
  ): Promise<T> {
    return this.requestJson<T>(method, routePath, body, options);
  }

  uploadFile(
    source: Readable | Buffer | Uint8Array,
    options?: L1IpcCallOptions,
  ): Promise<Receipt> {
    return this.httpClient.uploadFile(source, options);
  }

  uploadCar(
    source: Readable | Buffer | Uint8Array,
    options?: L1IpcCallOptions,
  ): Promise<Receipt> {
    return this.httpClient.uploadCar(source, options);
  }

  downloadFile(options: DownloadFileOptions): Promise<DownloadFileResult> {
    return this.httpClient.downloadFile(options);
  }

  downloadCar(options: DownloadCarOptions): Promise<DownloadCarResult> {
    return this.httpClient.downloadCar(options);
  }

  openEvents(options: OpenEventsClientOptions): Promise<OpenBytes> {
    return this.httpClient.openEvents(options);
  }

  // ── Host ──
  hostStatus(opts?: L1IpcCallOptions): Promise<L1HostStatusResponse> {
    return this.requestJson("GET", "/v1/host/status", undefined, opts);
  }

  hostShutdown(
    opts?: L1IpcCallOptions & { readonly expectedWorkbenchRunId?: string },
  ): Promise<{ stopping: true }> {
    return this.requestJson(
      "POST",
      "/v1/host/shutdown",
      { expectedWorkbenchRunId: opts?.expectedWorkbenchRunId },
      opts,
    );
  }

  // ── Services ──
  serviceRegister(
    input: RegisterServiceInput,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson("POST", "/v1/services/register", input, opts);
  }

  serviceList(opts?: L1IpcCallOptions): Promise<{ services: ServiceView[] }> {
    return this.requestJson("POST", "/v1/services/list", {}, opts);
  }

  serviceInspect(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson(
      "POST",
      "/v1/services/inspect",
      { serviceId },
      opts,
    );
  }

  serviceEnable(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson("POST", "/v1/services/enable", { serviceId }, opts);
  }

  serviceAuthorize(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson(
      "POST",
      "/v1/services/authorize",
      { serviceId },
      opts,
    );
  }

  serviceDisable(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson(
      "POST",
      "/v1/services/disable",
      { serviceId },
      opts,
    );
  }

  serviceStart(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson("POST", "/v1/services/start", { serviceId }, opts);
  }

  serviceStop(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson("POST", "/v1/services/stop", { serviceId }, opts);
  }

  serviceRestart(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson(
      "POST",
      "/v1/services/restart",
      { serviceId },
      opts,
    );
  }

  serviceUpdate(
    serviceId: string,
    patch: UpdateServiceInput,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson(
      "POST",
      "/v1/services/update",
      { serviceId, ...patch },
      opts,
    );
  }

  serviceRemove(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{ serviceId: string; removed: boolean }> {
    return this.requestJson("POST", "/v1/services/remove", { serviceId }, opts);
  }

  serviceResetFailed(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.requestJson(
      "POST",
      "/v1/services/reset-failed",
      { serviceId },
      opts,
    );
  }

  // ── Activities / Sessions ──
  activityOpen(
    input: Omit<OpenActivityInput, "signal">,
    opts?: L1IpcCallOptions,
  ): Promise<OpenActivityResult> {
    return this.requestJson("POST", "/v1/activities/open", input, opts);
  }

  activityList(
    opts?: L1IpcCallOptions,
  ): Promise<{ activities: ActivityView[] }> {
    return this.requestJson("POST", "/v1/activities/list", {}, opts);
  }

  activityInspect(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView> {
    return this.requestJson(
      "POST",
      "/v1/activities/inspect",
      { activityId },
      opts,
    );
  }

  activityAttach(
    input: { activityId: string; participantId: string; leaseTtlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<AttachmentRecord> {
    return this.requestJson("POST", "/v1/activities/attach", input, opts);
  }

  activityHeartbeat(
    input: { attachmentId: string; leaseTtlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<AttachmentRecord> {
    return this.requestJson("POST", "/v1/activities/heartbeat", input, opts);
  }

  activityDetach(
    attachmentId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{
    attachmentId: string;
    activityId: string;
    remainingAttachments: number;
  }> {
    return this.requestJson(
      "POST",
      "/v1/activities/detach",
      { attachmentId },
      opts,
    );
  }

  activitySuspend(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView> {
    return this.requestJson(
      "POST",
      "/v1/activities/suspend",
      { activityId },
      opts,
    );
  }

  activityKill(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView> {
    return this.requestJson(
      "POST",
      "/v1/activities/kill",
      { activityId },
      opts,
    );
  }

  activityRequest(
    input: {
      activityId: string;
      payload: Payload;
      timeoutMilliseconds?: number;
      expectedSessionId?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<Payload> {
    return this.requestJson("POST", "/v1/activities/request", input, opts);
  }

  activityNotify(
    input: {
      activityId: string;
      payload: Payload;
      expectedSessionId?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<Record<string, never>> {
    return this.requestJson("POST", "/v1/activities/notify", input, opts);
  }

  activityLogs(
    input: { activityId: string; offset?: string | null; limit?: number },
    opts?: L1IpcCallOptions,
  ): Promise<LogWindow> {
    return this.requestJson("POST", "/v1/activities/logs", input, opts);
  }

  activityWait(
    input: ActivityWaitInput,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityWaitResult> {
    return this.requestJson("POST", "/v1/activities/wait", input, opts);
  }

  // ── Handoff Notes ──
  noteGet(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<HandoffNoteCurrent> {
    return this.requestJson("POST", "/v1/notes/get", { activityId }, opts);
  }

  noteSet(
    input: {
      activityId: string;
      expectedVersion: number;
      text: string | null;
      operationId: string;
      author?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<HandoffNoteSetResult> {
    return this.requestJson("POST", "/v1/notes/set", input, opts);
  }

  noteHistory(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{ entries: HandoffNoteHistoryEntry[] }> {
    return this.requestJson("POST", "/v1/notes/history", { activityId }, opts);
  }

  // ── Trust ──
  trustInspect(opts?: L1IpcCallOptions): Promise<Authority> {
    return this.requestJson("POST", "/v1/trust/inspect", {}, opts);
  }

  trustEvaluate(
    input: { appCid: string; deviceId?: string },
    opts?: L1IpcCallOptions,
  ): Promise<Verdict> {
    return this.requestJson("POST", "/v1/trust/evaluate", input, opts);
  }

  trustList(
    input: TrustListRequest,
    opts?: L1IpcCallOptions,
  ): Promise<Evidence> {
    return this.requestJson("POST", "/v1/trust/list", input, opts);
  }

  trustInstall(
    input: TrustInstallRequest,
    opts?: L1IpcCallOptions,
  ): Promise<Authority> {
    return this.requestJson("POST", "/v1/trust/install", input, opts);
  }

  trustApply(
    input: HostTrustApplyInput,
    opts?: L1IpcCallOptions,
  ): Promise<TrustApplyResponse> {
    return this.requestJson("POST", "/v1/trust/apply", input, opts);
  }
}
