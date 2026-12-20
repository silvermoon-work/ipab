import { mkdir, unlink } from "node:fs/promises";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import type {
  Authority,
  Evidence,
  KernelInfo,
  LogWindow,
  Payload,
  TrustApplyRequest,
  TrustApplyResponse,
  TrustInstallRequest,
  TrustListRequest,
  Verdict,
} from "@ipab/kernel-client";
import type {
  ActivityView,
  OpenActivityInput,
  OpenActivityResult,
} from "./l1-activity-manager.js";
import {
  deriveL1Endpoint,
  ensureL1SocketDirectory,
  type DeriveL1EndpointDeps,
} from "./l1-endpoint.js";
import type {
  HandoffNoteCurrent,
  HandoffNoteHistoryEntry,
  HandoffNoteSetResult,
} from "./l1-handoff-note.js";
import type {
  RegisterServiceInput,
  ServiceView,
  UpdateServiceInput,
} from "./l1-service-manager.js";
import type { AttachmentRecord } from "./l1-store.js";
import type { L1WatchdogStatus } from "./l1-watchdog.js";

const MAX_IPC_BODY_BYTES = 2 * 1024 * 1024;
const MEDIA_TYPE_JSON = "application/json";

export class L1IpcError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: string,
    message: string,
    statusCode = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "L1IpcError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface L1HostStatusResponse {
  readonly stateDir: string;
  readonly stateHash: string;
  readonly endpoint: string;
  readonly workbenchRunId: string;
  readonly deviceId: string;
  readonly kernel: KernelInfo | null;
  readonly watchdog: L1WatchdogStatus;
  readonly trustUnavailable: boolean;
  readonly shutdownFence: boolean;
}

export type L1IpcRouteHandler = (
  method: string,
  routePath: string,
  body: Record<string, unknown>,
) => Promise<unknown>;

async function readBoundedJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_IPC_BODY_BYTES) {
      throw new L1IpcError(
        "PAYLOAD_TOO_LARGE",
        `Request body exceeded ${String(MAX_IPC_BODY_BYTES)} bytes.`,
        413,
      );
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks, total).toString("utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new L1IpcError(
      "INVALID_JSON",
      "Request body is not valid JSON.",
      400,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new L1IpcError(
      "INVALID_JSON",
      "Request body must be a JSON object.",
      400,
    );
  }
  return parsed as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const data = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": MEDIA_TYPE_JSON,
    "Content-Length": String(data.length),
    Connection: "close",
  });
  res.end(data);
}

/**
 * Local-only HTTP/1.1 JSON IPC server bound strictly to UDS or Windows Named Pipe.
 * Zero TCP, zero Bearer Token, zero Web host.
 */
export class L1IpcServer {
  readonly endpoint: string;
  private readonly handler: L1IpcRouteHandler;
  private readonly verifyDirectory: boolean;
  private server: Server | null = null;

  constructor(options: {
    endpoint: string;
    handler: L1IpcRouteHandler;
    verifyDirectory?: boolean;
  }) {
    this.endpoint = options.endpoint;
    this.handler = options.handler;
    this.verifyDirectory = options.verifyDirectory ?? true;
  }

  async start(): Promise<void> {
    if (this.server) return;

    if (process.platform !== "win32") {
      if (this.verifyDirectory) {
        await ensureL1SocketDirectory(this.endpoint);
      } else {
        await mkdir(path.dirname(this.endpoint), {
          recursive: true,
          mode: 0o700,
        });
      }
      await unlink(this.endpoint).catch(() => {});
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.endpoint);
    });

    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeIdleConnections();
    });
    if (process.platform !== "win32") {
      await unlink(this.endpoint).catch(() => {});
    }
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const method = String(req.method).toUpperCase();
      const url = new URL(String(req.url), "http://localhost");
      const body = method === "POST" ? await readBoundedJsonBody(req) : {};
      const result = await this.handler(method, url.pathname, body);
      sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof L1IpcError) {
        sendJson(res, err.statusCode, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        return;
      }
      sendJson(res, 500, {
        error: {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }
}

export interface L1IpcCallOptions {
  readonly signal?: AbortSignal;
}

/**
 * Thin local HTTP/1.1 JSON client communicating with L1 host over UDS / Windows Named Pipe.
 */
export class L1IpcClient {
  readonly endpoint: string;

  constructor(
    options:
      | { stateDir: string; endpointDeps?: DeriveL1EndpointDeps }
      | { endpoint: string },
  ) {
    this.endpoint =
      "endpoint" in options
        ? options.endpoint
        : deriveL1Endpoint(options.stateDir, options.endpointDeps).endpoint;
  }

  async request<T>(
    method: "GET" | "POST",
    routePath: string,
    body?: unknown,
    options?: L1IpcCallOptions,
  ): Promise<T> {
    const payload =
      method === "POST"
        ? Buffer.from(JSON.stringify(body ?? {}), "utf8")
        : undefined;

    const response = await new Promise<{ statusCode: number; body: Buffer }>(
      (resolve, reject) => {
        const req = http.request(
          {
            socketPath: this.endpoint,
            method,
            path: routePath,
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
            const chunks: Buffer[] = [];
            let total = 0;
            res.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total > MAX_IPC_BODY_BYTES) {
                res.destroy();
                reject(
                  new L1IpcError(
                    "RESPONSE_TOO_LARGE",
                    "L1 IPC response exceeded maximum size.",
                    502,
                  ),
                );
                return;
              }
              chunks.push(chunk);
            });
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                body: Buffer.concat(chunks, total),
              });
            });
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
      },
    );

    const parsed = JSON.parse(response.body.toString("utf8")) as Record<
      string,
      unknown
    >;
    if (response.statusCode >= 400) {
      const errObj = parsed.error as Record<string, unknown> | undefined;
      const code = typeof errObj?.code === "string" ? errObj.code : "IPC_ERROR";
      const message =
        typeof errObj?.message === "string"
          ? errObj.message
          : `L1 IPC request failed (${String(response.statusCode)})`;
      const details =
        typeof errObj?.details === "object" && errObj.details !== null
          ? (errObj.details as Record<string, unknown>)
          : undefined;
      throw new L1IpcError(code, message, response.statusCode, details);
    }

    return parsed as T;
  }

  // ── Host ──
  hostStatus(opts?: L1IpcCallOptions): Promise<L1HostStatusResponse> {
    return this.request("GET", "/v1/host/status", undefined, opts);
  }

  hostShutdown(opts?: L1IpcCallOptions): Promise<{ stopping: true }> {
    return this.request("POST", "/v1/host/shutdown", {}, opts);
  }

  // ── Services ──
  serviceRegister(
    input: RegisterServiceInput,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request("POST", "/v1/services/register", input, opts);
  }

  serviceList(opts?: L1IpcCallOptions): Promise<{ services: ServiceView[] }> {
    return this.request("POST", "/v1/services/list", {}, opts);
  }

  serviceInspect(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request("POST", "/v1/services/inspect", { serviceId }, opts);
  }

  serviceEnable(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request("POST", "/v1/services/enable", { serviceId }, opts);
  }

  serviceAuthorize(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request("POST", "/v1/services/authorize", { serviceId }, opts);
  }

  serviceDisable(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request("POST", "/v1/services/disable", { serviceId }, opts);
  }

  serviceStart(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request("POST", "/v1/services/start", { serviceId }, opts);
  }

  serviceStop(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request("POST", "/v1/services/stop", { serviceId }, opts);
  }

  serviceRestart(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request("POST", "/v1/services/restart", { serviceId }, opts);
  }

  serviceUpdate(
    serviceId: string,
    patch: UpdateServiceInput,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request(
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
    return this.request("POST", "/v1/services/remove", { serviceId }, opts);
  }

  serviceResetFailed(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView> {
    return this.request(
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
    return this.request("POST", "/v1/activities/open", input, opts);
  }

  activityList(
    opts?: L1IpcCallOptions,
  ): Promise<{ activities: ActivityView[] }> {
    return this.request("POST", "/v1/activities/list", {}, opts);
  }

  activityInspect(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView> {
    return this.request("POST", "/v1/activities/inspect", { activityId }, opts);
  }

  activityAttach(
    input: { activityId: string; participantId: string; leaseTtlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<AttachmentRecord> {
    return this.request("POST", "/v1/activities/attach", input, opts);
  }

  activityHeartbeat(
    input: { attachmentId: string; leaseTtlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<AttachmentRecord> {
    return this.request("POST", "/v1/activities/heartbeat", input, opts);
  }

  activityDetach(
    attachmentId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{
    attachmentId: string;
    activityId: string;
    remainingAttachments: number;
  }> {
    return this.request(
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
    return this.request("POST", "/v1/activities/suspend", { activityId }, opts);
  }

  activityKill(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView> {
    return this.request("POST", "/v1/activities/kill", { activityId }, opts);
  }

  activityRequest(
    input: {
      activityId: string;
      payload: Payload;
      timeoutMilliseconds?: number;
    },
    opts?: L1IpcCallOptions,
  ): Promise<Payload> {
    return this.request("POST", "/v1/activities/request", input, opts);
  }

  activityNotify(
    input: { activityId: string; payload: Payload },
    opts?: L1IpcCallOptions,
  ): Promise<Record<string, never>> {
    return this.request("POST", "/v1/activities/notify", input, opts);
  }

  activityLogs(
    input: { activityId: string; offset?: string | null; limit?: number },
    opts?: L1IpcCallOptions,
  ): Promise<LogWindow> {
    return this.request("POST", "/v1/activities/logs", input, opts);
  }

  // ── Handoff Notes ──
  noteGet(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<HandoffNoteCurrent> {
    return this.request("POST", "/v1/notes/get", { activityId }, opts);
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
    return this.request("POST", "/v1/notes/set", input, opts);
  }

  noteHistory(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{ entries: HandoffNoteHistoryEntry[] }> {
    return this.request("POST", "/v1/notes/history", { activityId }, opts);
  }

  // ── Trust ──
  trustInspect(opts?: L1IpcCallOptions): Promise<Authority> {
    return this.request("POST", "/v1/trust/inspect", {}, opts);
  }

  trustEvaluate(
    input: { appCid: string; deviceId?: string },
    opts?: L1IpcCallOptions,
  ): Promise<Verdict> {
    return this.request("POST", "/v1/trust/evaluate", input, opts);
  }

  trustList(
    input: TrustListRequest,
    opts?: L1IpcCallOptions,
  ): Promise<Evidence> {
    return this.request("POST", "/v1/trust/list", input, opts);
  }

  trustInstall(
    input: TrustInstallRequest,
    opts?: L1IpcCallOptions,
  ): Promise<Authority> {
    return this.request("POST", "/v1/trust/install", input, opts);
  }

  trustApply(
    input: TrustApplyRequest,
    opts?: L1IpcCallOptions,
  ): Promise<TrustApplyResponse> {
    return this.request("POST", "/v1/trust/apply", input, opts);
  }
}
