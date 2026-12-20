import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import type { Readable } from "node:stream";
import type { L1HostStatusResponse, OpenBytes } from "./host-api.js";
import {
  HostProtocolError,
  MAX_ERROR_RESPONSE_BYTES,
  parseHostFailureEnvelope,
  parseStrictJson,
} from "./host-failure.js";
import type {
  ActivityView,
  AttachmentRecord,
  Authority,
  Availability,
  ContentCommitRequest,
  ContentCommitResponse,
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
  Inspection,
  LogWindow,
  OpenActivityInput,
  OpenActivityResult,
  Page,
  Payload,
  Receipt,
  RegisterServiceInput,
  ServiceView,
  TrustApplyRequest,
  TrustApplyResponse,
  TrustInstallRequest,
  TrustListRequest,
  UpdateServiceInput,
  Verdict,
} from "./host-types.js";
import { deriveL1Endpoint, type DeriveL1EndpointDeps } from "./l1-endpoint.js";
import {
  buildEventsQuery,
  buildTargetQuery,
  formatRangeHeader,
  L1IpcError,
  MAX_IPC_BODY_BYTES,
  MEDIA_TYPE_CAR_V1,
  MEDIA_TYPE_JSON,
  MEDIA_TYPE_OCTET_STREAM,
  MEDIA_TYPE_SSE,
} from "./l1-ipc-wire.js";

export interface L1IpcCallOptions {
  readonly signal?: AbortSignal;
}

export interface OpenEventsClientOptions {
  readonly topics: readonly string[] | string;
  readonly sessions: readonly string[] | string;
  readonly lastEventId?: Cursor;
  readonly signal?: AbortSignal;
}

function headerStr(
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined {
  const val = headers[name];
  return typeof val === "string" ? val : undefined;
}

function mediaTypeBase(contentType: string | undefined): string {
  return contentType ? contentType.split(";", 1)[0]!.trim().toLowerCase() : "";
}

function readBoundedResponse(
  res: IncomingMessage,
  maxBytes: number,
  tooLargeCode = "RESPONSE_TOO_LARGE",
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finishResolve = (buf: Buffer) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    res.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy();
        finishReject(
          new L1IpcError(
            tooLargeCode,
            "L1 IPC response exceeded maximum size.",
            502,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => {
      finishResolve(Buffer.concat(chunks, total));
    });
    res.on("error", finishReject);
    res.on("close", () => {
      if (!settled && !res.complete) {
        finishReject(
          new Error("L1 IPC response stream closed before completion."),
        );
      }
    });
  });
}

function throwErrorFromResponse(
  body: Buffer,
  statusCode: number,
  headers: IncomingHttpHeaders,
): never {
  // 1. Strictly parse JSON within the 16 KiB ABI error envelope limit (rejects duplicate keys, BOM, etc.).
  let rawParsed: unknown;
  try {
    rawParsed = parseStrictJson(body, MAX_ERROR_RESPONSE_BYTES);
  } catch (err) {
    const reason = err instanceof HostProtocolError ? `: ${err.message}` : "";
    throw new L1IpcError(
      "BAD_GATEWAY",
      `L1 IPC returned malformed error response (${String(statusCode)})${reason}.`,
      502,
    );
  }

  // 2. Preserve valid L0 ABI §8 Failure envelopes verbatim as HostFailureError.
  const apiErr = parseHostFailureEnvelope(body, statusCode, headers);
  if (apiErr) {
    throw apiErr;
  }

  const parsed =
    rawParsed !== null &&
    typeof rawParsed === "object" &&
    !Array.isArray(rawParsed)
      ? (rawParsed as Record<string, unknown>)
      : {};
  const errObj = parsed.error as Record<string, unknown> | undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "IPC_ERROR";
  const message =
    typeof errObj?.message === "string"
      ? errObj.message
      : `L1 IPC request failed (${String(statusCode)})`;
  const details =
    typeof errObj?.details === "object" && errObj.details !== null
      ? (errObj.details as Record<string, unknown>)
      : undefined;
  throw new L1IpcError(code, message, statusCode, details);
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function createClientSettler<T>(
  resolve: (value: T) => void,
  reject: (err: unknown) => void,
) {
  let settled = false;
  return {
    resolve(value: T) {
      if (settled) return;
      settled = true;
      resolve(value);
    },
    reject(err: unknown) {
      if (settled) return;
      settled = true;
      reject(err);
    },
  };
}

async function readClientErrorResponse(
  res: IncomingMessage,
  status: number,
): Promise<Error> {
  try {
    const buf = await readBoundedResponse(res, MAX_ERROR_RESPONSE_BYTES);
    throwErrorFromResponse(buf, status, res.headers);
  } catch (err) {
    return toError(err);
  }
}

/**
 * Local HTTP/1.1 IPC client communicating with L1 host over UDS / Windows Named Pipe.
 * Supports bounded JSON control calls, streaming File/CAR uploads & downloads, and independent SSE.
 */
export class L1IpcClient {
  readonly endpoint: string;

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
  ) {
    this.endpoint =
      "endpoint" in options
        ? options.endpoint
        : deriveL1Endpoint(options.stateDir, options.endpointDeps).endpoint;

    this.content = {
      snapshot: (opts) =>
        this.requestJson("POST", "/v1/content/snapshot", {}, opts),
      inspect: (req, opts) =>
        this.requestJson("POST", "/v1/content/inspect", req, opts),
      list: (req, opts) =>
        this.requestJson("POST", "/v1/content/list", req, opts),
      probe: (req, opts) =>
        this.requestJson("POST", "/v1/content/probe", req, opts),
      commit: (req, opts) =>
        this.requestJson("POST", "/v1/content/commit", req, opts),
    };
  }

  async requestJson<T>(
    method: "GET" | "POST",
    routePath: string,
    body?: unknown,
    options?: L1IpcCallOptions,
  ): Promise<T> {
    const payload =
      method === "POST"
        ? Buffer.from(JSON.stringify(body ?? {}), "utf8")
        : undefined;

    if (payload && payload.length > MAX_IPC_BODY_BYTES) {
      throw new L1IpcError(
        "PAYLOAD_TOO_LARGE",
        `Request body exceeded ${String(MAX_IPC_BODY_BYTES)} bytes.`,
        413,
      );
    }

    const response = await new Promise<{
      statusCode: number;
      headers: IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.endpoint,
          method,
          path: routePath,
          agent: false,
          headers: {
            Host: "localhost",
            Connection: "close",
            ...(payload
              ? {
                  "Content-Type": MEDIA_TYPE_JSON,
                  "Content-Length": String(payload.length),
                }
              : {}),
          },
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        (res) => {
          const status = res.statusCode ?? 500;
          const maxBytes =
            status >= 400 ? MAX_ERROR_RESPONSE_BYTES : MAX_IPC_BODY_BYTES;
          void readBoundedResponse(res, maxBytes).then(
            (buf) => {
              resolve({
                statusCode: status,
                headers: res.headers,
                body: buf,
              });
            },
            (err: unknown) => {
              reject(toError(err));
            },
          );
        },
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });

    if (response.statusCode >= 400) {
      throwErrorFromResponse(
        response.body,
        response.statusCode,
        response.headers,
      );
    }

    try {
      return JSON.parse(response.body.toString("utf8")) as T;
    } catch {
      throw new L1IpcError(
        "BAD_GATEWAY",
        "L1 IPC returned malformed JSON response.",
        502,
      );
    }
  }

  request<T>(
    method: "GET" | "POST",
    routePath: string,
    body?: unknown,
    options?: L1IpcCallOptions,
  ): Promise<T> {
    return this.requestJson<T>(method, routePath, body, options);
  }

  private async uploadStream(
    routePath: string,
    contentType: string,
    source: Readable | Buffer | Uint8Array,
    options?: L1IpcCallOptions,
  ): Promise<Receipt> {
    const isBytes = Buffer.isBuffer(source) || source instanceof Uint8Array;
    const headers: Record<string, string> = {
      Host: "localhost",
      Connection: "close",
      "Content-Type": contentType,
      ...(isBytes
        ? { "Content-Length": String(source.byteLength) }
        : { "Transfer-Encoding": "chunked" }),
    };

    return await new Promise<Receipt>((resolve, reject) => {
      let responseReceived = false;
      let writeError: Error | null = null;

      const req = http.request({
        socketPath: this.endpoint,
        method: "POST",
        path: routePath,
        agent: false,
        headers,
        ...(options?.signal ? { signal: options.signal } : {}),
      });

      const settler = createClientSettler(resolve, reject);

      const stopSource = () => {
        if (!isBytes && !source.destroyed) {
          source.destroy();
        }
      };

      const fail = (err: unknown) => {
        stopSource();
        settler.reject(toError(err));
      };

      req.on("error", (err) => {
        // Ignore EPIPE/ECONNRESET if the server already sent an early rejection response.
        if (responseReceived) return;
        stopSource();
        writeError ??= toError(err);
        if (req.closed) {
          fail(writeError);
        }
      });

      req.once("close", () => {
        if (!responseReceived) {
          fail(
            writeError ??
              new Error("L1 IPC upload closed before receiving a response."),
          );
        }
      });

      req.on("response", (res) => {
        responseReceived = true;
        stopSource();
        const status = res.statusCode!;
        if (status !== 200) {
          void readClientErrorResponse(res, status).then((err) => {
            if (!req.writableEnded && !req.destroyed) {
              req.destroy();
            }
            settler.reject(err);
          });
          return;
        }
        void readBoundedResponse(res, MAX_IPC_BODY_BYTES).then(
          (buf) => {
            try {
              const parsed = JSON.parse(buf.toString("utf8")) as Receipt;
              settler.resolve(parsed);
            } catch (err) {
              settler.reject(toError(err));
            }
          },
          (err: unknown) => {
            fail(err);
          },
        );
      });

      if (isBytes) {
        req.end(source);
        return;
      }

      const readable = source;
      const onSourceError = (err: Error) => {
        if (responseReceived) return;
        req.destroy(err);
        fail(err);
      };
      readable.on("error", onSourceError);

      const isStopped = () =>
        responseReceived || writeError !== null || req.destroyed;
      void (async () => {
        try {
          for await (const chunk of readable) {
            if (isStopped()) {
              stopSource();
              return;
            }
            const buf =
              chunk instanceof Uint8Array
                ? chunk
                : Buffer.from(chunk as string);
            if (buf.byteLength === 0) continue;
            if (!req.write(buf)) {
              await new Promise<void>((resolveDrain) => {
                const done = () => {
                  req.off("drain", done);
                  req.off("close", done);
                  req.off("error", done);
                  req.off("response", done);
                  resolveDrain();
                };
                req.once("drain", done);
                req.once("close", done);
                req.once("error", done);
                req.once("response", done);
              });
            }
          }
          if (!isStopped()) {
            req.end();
          }
        } catch (err) {
          if (!isStopped()) {
            req.destroy();
            fail(err);
          }
        } finally {
          readable.off("error", onSourceError);
        }
      })();
    });
  }

  uploadFile(
    source: Readable | Buffer | Uint8Array,
    options?: L1IpcCallOptions,
  ): Promise<Receipt> {
    return this.uploadStream(
      "/v1/content/file",
      MEDIA_TYPE_OCTET_STREAM,
      source,
      options,
    );
  }

  uploadCar(
    source: Readable | Buffer | Uint8Array,
    options?: L1IpcCallOptions,
  ): Promise<Receipt> {
    return this.uploadStream(
      "/v1/content/car",
      MEDIA_TYPE_CAR_V1,
      source,
      options,
    );
  }

  downloadFile(options: DownloadFileOptions): Promise<DownloadFileResult> {
    const query = buildTargetQuery(options.target);
    const headers: Record<string, string> = {
      Host: "localhost",
      Connection: "close",
    };
    if (options.range !== undefined) {
      headers.Range = formatRangeHeader(options.range);
    }

    return new Promise<DownloadFileResult>((resolve, reject) => {
      const settler = createClientSettler(resolve, reject);
      const req = http.request({
        socketPath: this.endpoint,
        method: "GET",
        path: `/v1/content/file?${query}`,
        agent: false,
        headers,
        ...(options.signal ? { signal: options.signal } : {}),
      });

      req.on("error", (err) => {
        settler.reject(err);
      });

      req.on("response", (res) => {
        const status = res.statusCode!;
        if (status !== 200 && status !== 206) {
          void readClientErrorResponse(res, status).then((err) => {
            settler.reject(err);
          });
          return;
        }

        const rootCid = headerStr(res.headers, "ipab-root-cid");
        const nodeCid = headerStr(res.headers, "ipab-node-cid");
        const etag = headerStr(res.headers, "etag");
        const acceptRanges = headerStr(res.headers, "accept-ranges");
        const clRaw = headerStr(res.headers, "content-length");
        const contentLength = clRaw !== undefined ? Number(clRaw) : NaN;
        const contentRange = headerStr(res.headers, "content-range") ?? null;

        if (
          !rootCid ||
          !nodeCid ||
          !etag ||
          !acceptRanges ||
          !Number.isSafeInteger(contentLength) ||
          mediaTypeBase(headerStr(res.headers, "content-type")) !==
            MEDIA_TYPE_OCTET_STREAM
        ) {
          res.destroy();
          settler.reject(
            new L1IpcError(
              "BAD_GATEWAY",
              "Missing or inconsistent file download headers.",
              502,
            ),
          );
          return;
        }

        settler.resolve({
          status,
          rootCid,
          nodeCid,
          etag,
          acceptRanges,
          contentLength,
          contentRange,
          stream: res,
        });
      });

      req.end();
    });
  }

  downloadCar(options: DownloadCarOptions): Promise<DownloadCarResult> {
    const query = buildTargetQuery(options.target);
    return new Promise<DownloadCarResult>((resolve, reject) => {
      const settler = createClientSettler(resolve, reject);
      const req = http.request({
        socketPath: this.endpoint,
        method: "GET",
        path: `/v1/content/car?${query}`,
        agent: false,
        headers: {
          Host: "localhost",
          Connection: "close",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      });

      req.on("error", (err) => {
        settler.reject(err);
      });

      req.on("response", (res) => {
        const status = res.statusCode!;
        if (status !== 200) {
          void readClientErrorResponse(res, status).then((err) => {
            settler.reject(err);
          });
          return;
        }

        const rootCid = headerStr(res.headers, "ipab-root-cid");
        const nodeCid = headerStr(res.headers, "ipab-node-cid");
        const ct = headerStr(res.headers, "content-type") ?? "";
        if (
          !rootCid ||
          !nodeCid ||
          !/^application\/vnd\.ipld\.car\s*;\s*version=1$/i.test(ct.trim())
        ) {
          res.destroy();
          settler.reject(
            new L1IpcError(
              "BAD_GATEWAY",
              "Missing required CAR download headers.",
              502,
            ),
          );
          return;
        }

        settler.resolve({
          rootCid,
          nodeCid,
          stream: res,
        });
      });

      req.end();
    });
  }

  openEvents(options: OpenEventsClientOptions): Promise<OpenBytes> {
    const query =
      typeof options.topics === "string" || typeof options.sessions === "string"
        ? `topics=${typeof options.topics === "string" ? options.topics : options.topics.join(",")}&sessions=${typeof options.sessions === "string" ? options.sessions : options.sessions.join(",")}`
        : buildEventsQuery(options.topics, options.sessions);

    const headers: Record<string, string> = {
      Host: "localhost",
      Connection: "close",
      Accept: MEDIA_TYPE_SSE,
    };
    if (options.lastEventId !== undefined) {
      headers["Last-Event-ID"] = options.lastEventId;
    }

    if (options.signal?.aborted) {
      return Promise.reject(
        new L1IpcError("ABORTED", "Event subscription aborted.", 499),
      );
    }

    return new Promise<OpenBytes>((resolve, reject) => {
      const settler = createClientSettler(resolve, reject);
      const req = http.request({
        socketPath: this.endpoint,
        method: "GET",
        path: `/v1/events?${query}`,
        agent: false,
        headers,
      });

      const onAbortBeforeResponse = () => {
        req.destroy();
        settler.reject(
          new L1IpcError("ABORTED", "Event subscription aborted.", 499),
        );
      };
      options.signal?.addEventListener("abort", onAbortBeforeResponse, {
        once: true,
      });

      req.on("error", (err) => {
        options.signal?.removeEventListener("abort", onAbortBeforeResponse);
        settler.reject(err);
      });

      req.on("response", (res) => {
        const status = res.statusCode!;
        if (status !== 200) {
          void readClientErrorResponse(res, status).then((err) => {
            options.signal?.removeEventListener("abort", onAbortBeforeResponse);
            settler.reject(err);
          });
          return;
        }

        if (
          mediaTypeBase(headerStr(res.headers, "content-type")) !==
          MEDIA_TYPE_SSE
        ) {
          res.destroy();
          req.destroy();
          options.signal?.removeEventListener("abort", onAbortBeforeResponse);
          settler.reject(
            new L1IpcError(
              "BAD_GATEWAY",
              "L1 IPC event stream returned unexpected media type.",
              502,
            ),
          );
          return;
        }

        options.signal?.removeEventListener("abort", onAbortBeforeResponse);

        let cancelled = false;
        const cancel = () => {
          if (cancelled) return;
          cancelled = true;
          options.signal?.removeEventListener("abort", cancel);
          res.destroy();
          req.destroy();
        };
        const cleanupSignal = () => {
          options.signal?.removeEventListener("abort", cancel);
        };
        res.once("end", cleanupSignal);
        res.once("close", cleanupSignal);
        res.once("error", cleanupSignal);
        options.signal?.addEventListener("abort", cancel, { once: true });

        settler.resolve({
          bytes: res,
          cancel,
        });
      });

      req.end();
    });
  }

  // ── Host ──
  hostStatus(opts?: L1IpcCallOptions): Promise<L1HostStatusResponse> {
    return this.requestJson("GET", "/v1/host/status", undefined, opts);
  }

  hostShutdown(opts?: L1IpcCallOptions): Promise<{ stopping: true }> {
    return this.requestJson("POST", "/v1/host/shutdown", {}, opts);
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
    },
    opts?: L1IpcCallOptions,
  ): Promise<Payload> {
    return this.requestJson("POST", "/v1/activities/request", input, opts);
  }

  activityNotify(
    input: { activityId: string; payload: Payload },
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
    input: TrustApplyRequest,
    opts?: L1IpcCallOptions,
  ): Promise<TrustApplyResponse> {
    return this.requestJson("POST", "/v1/trust/apply", input, opts);
  }
}
