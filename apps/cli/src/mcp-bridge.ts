import { request as httpRequest } from "node:http";
import type { Readable, Writable } from "node:stream";
import {
  daemonClientEndpoint,
  ensureDaemon,
  type DaemonClientEndpointInfo,
} from "./daemon.js";
import { HostError } from "./host-error.js";

export const DAEMON_RESTARTED_RETRYABLE_CODE =
  "DAEMON_RESTARTED_RETRYABLE" as const;

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000;
export const DEFAULT_RECONNECT_TIMEOUT_MS = 15_000;

const IDEMPOTENT_RPC_METHODS = new Set<string>([
  "initialize",
  "ping",
  "tools/list",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
]);

const IDEMPOTENT_READONLY_TOOLS = new Set<string>([
  "swarm_list",
  "swarm_status",
  "swarm_members",
  "swarm_meta",
  "fs_ls",
  "fs_stat",
  "fs_get",
  "fs_search",
  "fs_history",
  "session_list",
  "session_inspect",
  "session_view",
  "session_ui_fetch",
  "session_ui_wait",
  "profile_get",
  "config_get",
  "daemon_status",
  "app_list",
  "app_inspect",
  "app_resolve",
  "binding_list",
  "binding_inspect",
  "binding_resolve",
  "template_list",
  "template_inspect",
  "skill_list",
  "skill_get",
]);

const NON_IDEMPOTENT_WRITE_TOOLS = new Set<string>([
  "fs_set",
  "fs_rm",
  "swarm_sync",
  "profile_update",
  "app_set",
  "app_rm",
  "binding_set",
  "binding_rm",
  "template_set",
  "skill_set",
  "skill_sync",
  "session_open",
  "session_exec",
  "session_call",
  "session_ui_call",
  "session_close",
]);

export interface RunMcpStdioProxyOptions {
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly endpoint?: DaemonClientEndpointInfo;
  readonly resolveEndpoint?: (
    forceRefresh: boolean,
  ) => Promise<DaemonClientEndpointInfo>;
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly onDiagnostic?: (text: string, progress?: boolean) => void;
  readonly registerSignals?: boolean;
  readonly fetch?: typeof fetch;
  readonly shutdownTimeoutMs?: number;
  readonly onShutdown?: () => Promise<void> | void;
}

export type RunMcpStdioBridgeOptions = RunMcpStdioProxyOptions;

interface JsonRpcObject {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

interface UpstreamHttpResponse {
  readonly status: number;
  readonly contentType: string;
  readonly sessionId: string | undefined;
  readonly body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function hasRpcId(message: JsonRpcObject): boolean {
  return Object.prototype.hasOwnProperty.call(message, "id");
}

export function isIdempotentMcpMessage(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const method = message.method;
  if (typeof method !== "string") return false;

  if (IDEMPOTENT_RPC_METHODS.has(method)) {
    return true;
  }

  if (method === "tools/call") {
    const params = message.params;
    if (!isRecord(params) || typeof params.name !== "string") {
      return false;
    }
    const toolName = params.name;
    if (NON_IDEMPOTENT_WRITE_TOOLS.has(toolName)) {
      return false;
    }
    return IDEMPOTENT_READONLY_TOOLS.has(toolName);
  }

  return false;
}

function extractToolName(message: JsonRpcObject): string | undefined {
  if (message.method !== "tools/call" || !isRecord(message.params)) {
    return undefined;
  }
  return typeof message.params.name === "string"
    ? message.params.name
    : undefined;
}

function isReconnectableStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

function isConnectRefusedError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const record = cause as {
    code?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (record.code === "ECONNREFUSED") {
    return true;
  }
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return record.errors.every((item) => isConnectRefusedError(item));
  }
  return record.cause ? isConnectRefusedError(record.cause) : false;
}

function isReconnectableNetworkError(cause: unknown): boolean {
  if (cause instanceof HostError && cause.code === "CANCELLED") {
    return false;
  }
  if (typeof cause === "object" && cause !== null) {
    const record = cause as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (record.name === "AbortError") return false;
    const code = typeof record.code === "string" ? record.code : undefined;
    if (
      code === "ECONNREFUSED" ||
      code === "ECONNRESET" ||
      code === "EPIPE" ||
      code === "ECONNABORTED" ||
      code === "ETIMEDOUT" ||
      code === "EHOSTUNREACH" ||
      code === "UND_ERR_SOCKET" ||
      code === "UND_ERR_CONNECT_TIMEOUT"
    ) {
      return true;
    }
    if (record.cause && isReconnectableNetworkError(record.cause)) {
      return true;
    }
    const msg =
      typeof record.message === "string" ? record.message.toLowerCase() : "";
    if (
      msg.includes("econnrefused") ||
      msg.includes("econnreset") ||
      msg.includes("socket hang up") ||
      msg.includes("fetch failed") ||
      msg.includes("connection reset") ||
      msg.includes("connection refused") ||
      msg.includes("premature close")
    ) {
      return true;
    }
  }
  return false;
}

export function parseSsePayloads(body: string): unknown[] {
  const results: unknown[] = [];
  const normalized = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = normalized.split("\n\n");
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        const rest = line.slice(5);
        dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload) continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (Array.isArray(parsed)) {
        for (const item of parsed) results.push(item);
      } else {
        results.push(parsed);
      }
    } catch {
      // Ignore non-JSON SSE control payloads
    }
  }
  return results;
}

function parseJsonPayloads(body: string): unknown[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function buildDaemonRestartedError(message: JsonRpcObject): unknown {
  const id = message.id ?? null;
  const toolName = extractToolName(message);
  if (message.method === "tools/call" && toolName) {
    const text = `[${DAEMON_RESTARTED_RETRYABLE_CODE}] IPAB daemon restarted while executing "${toolName}". The MCP session was re-established, but this non-idempotent write was NOT retried automatically. Inspect current state and retry explicitly if needed.`;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text }],
        structuredContent: {
          code: DAEMON_RESTARTED_RETRYABLE_CODE,
          message: text,
          tool: toolName,
          reconnected: true,
          retried: false,
        },
      },
    };
  }
  const text = `[${DAEMON_RESTARTED_RETRYABLE_CODE}] IPAB daemon restarted during a non-idempotent request. The MCP session was re-established, but the request was NOT retried automatically.`;
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32002,
      message: text,
      data: {
        code: DAEMON_RESTARTED_RETRYABLE_CODE,
        reconnected: true,
        retried: false,
      },
    },
  };
}

function buildRpcFailureError(
  id: string | number | null,
  code: number,
  errorCode: string,
  detail: string,
): unknown {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message: `[${errorCode}] ${detail}`,
      data: { code: errorCode },
    },
  };
}

export class McpStdioProxy {
  private readonly stdin: Readable;
  private readonly stdout: Writable;
  private readonly stderr: Writable;
  private readonly onDiagnostic: (text: string, progress?: boolean) => void;
  private readonly customFetch: typeof fetch | undefined;
  private readonly shutdownTimeoutMs: number;
  private readonly registerSignals: boolean;
  private readonly onShutdownCallback: (() => Promise<void> | void) | undefined;
  private readonly resolveEndpointImpl: (
    forceRefresh: boolean,
  ) => Promise<DaemonClientEndpointInfo>;

  private currentEndpoint: DaemonClientEndpointInfo | undefined;
  private mcpSessionId: string | undefined;
  private cachedInitializeParams: unknown;
  private hasCachedInitialize = false;
  private reinitCounter = 0;

  private reconnectingPromise: Promise<void> | undefined;
  private initGatePromise: Promise<void> = Promise.resolve();
  private readonly inFlight = new Set<Promise<void>>();
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | undefined;
  private resolveDone: (() => void) | undefined;
  private stdinBuffer = "";

  constructor(options: RunMcpStdioProxyOptions) {
    this.stdin = options.stdin ?? process.stdin;
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    this.onDiagnostic =
      options.onDiagnostic ??
      ((text: string) => {
        this.stderr.write(`[ipab-mcp] ${text}\n`);
      });
    this.customFetch = options.fetch;
    this.shutdownTimeoutMs =
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.registerSignals = options.registerSignals ?? true;
    this.onShutdownCallback = options.onShutdown;
    this.currentEndpoint = options.endpoint;

    if (options.resolveEndpoint) {
      this.resolveEndpointImpl = options.resolveEndpoint;
    } else if (options.stateDir) {
      const stateDir = options.stateDir;
      const env = options.env ?? process.env;
      this.resolveEndpointImpl = async (
        forceRefresh: boolean,
      ): Promise<DaemonClientEndpointInfo> => {
        if (!forceRefresh && this.currentEndpoint) {
          return this.currentEndpoint;
        }
        let endpoint = forceRefresh
          ? null
          : await daemonClientEndpoint(stateDir);
        if (!endpoint) {
          await ensureDaemon(stateDir, env, (text) => {
            this.onDiagnostic(text);
          });
          endpoint = await daemonClientEndpoint(stateDir);
        }
        if (!endpoint) {
          throw new HostError(
            "IPAB daemon is not running and could not be reached.",
            1,
            "DAEMON_UNAVAILABLE",
            "daemon",
          );
        }
        return endpoint;
      };
    } else if (options.endpoint) {
      const fixed = options.endpoint;
      this.resolveEndpointImpl = () => Promise.resolve(fixed);
    } else {
      throw new HostError(
        "McpStdioProxy requires stateDir, endpoint, or resolveEndpoint.",
        2,
        "VALIDATION_ERROR",
        "mcp",
      );
    }
  }

  getSessionId(): string | undefined {
    return this.mcpSessionId;
  }

  private writeStdoutMessage(payload: unknown): void {
    if (this.stdout.destroyed || this.stdout.writableEnded) return;
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  private async ensureEndpoint(
    forceRefresh: boolean,
  ): Promise<DaemonClientEndpointInfo> {
    if (!forceRefresh && this.currentEndpoint) {
      return this.currentEndpoint;
    }
    const endpoint = await this.resolveEndpointImpl(forceRefresh);
    this.currentEndpoint = endpoint;
    return endpoint;
  }

  private async sendHttpRequest(
    endpoint: DaemonClientEndpointInfo,
    method: "POST" | "DELETE",
    body: string | undefined,
    sessionId: string | undefined,
    timeoutMs?: number,
  ): Promise<UpstreamHttpResponse> {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${endpoint.port}`,
      authorization: `Bearer ${endpoint.token}`,
    };
    if (method === "POST") {
      headers["content-type"] = "application/json";
      headers.accept = "application/json, text/event-stream";
    }
    if (sessionId) {
      headers["mcp-session-id"] = sessionId;
    }

    if (this.customFetch) {
      const controller = timeoutMs ? new AbortController() : undefined;
      const timer =
        controller && timeoutMs
          ? setTimeout(() => {
              controller.abort();
            }, timeoutMs)
          : undefined;
      timer?.unref();
      try {
        const response = await this.customFetch(
          `http://127.0.0.1:${endpoint.port}/mcp`,
          {
            method,
            headers,
            redirect: "error",
            cache: "no-store",
            ...(body !== undefined ? { body } : {}),
            ...(controller ? { signal: controller.signal } : {}),
          },
        );
        const text = await response.text();
        return {
          status: response.status,
          contentType: (
            response.headers.get("content-type") ?? ""
          ).toLowerCase(),
          sessionId: response.headers.get("mcp-session-id") ?? undefined,
          body: text,
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (body !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(body));
    }

    return new Promise<UpstreamHttpResponse>(
      (resolvePromise, rejectPromise) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          fn();
        };

        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: endpoint.port,
            path: "/mcp",
            method,
            headers,
            // Avoid pooling stale keep-alive sockets across Daemon restarts so
            // a dead loopback port deterministically fails with ECONNREFUSED.
            agent: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              const rawSession = res.headers["mcp-session-id"];
              const resolvedSession =
                typeof rawSession === "string" && rawSession.trim().length > 0
                  ? rawSession.trim()
                  : undefined;
              finish(() => {
                resolvePromise({
                  status: res.statusCode ?? 0,
                  contentType: String(
                    res.headers["content-type"] ?? "",
                  ).toLowerCase(),
                  sessionId: resolvedSession,
                  body: Buffer.concat(chunks).toString("utf8"),
                });
              });
            });
            res.on("error", (cause) => {
              finish(() => {
                rejectPromise(cause);
              });
            });
          },
        );

        req.on("error", (cause) => {
          finish(() => {
            rejectPromise(cause);
          });
        });

        if (timeoutMs) {
          timer = setTimeout(() => {
            const err = new Error(
              `MCP request timed out after ${timeoutMs}ms.`,
            );
            req.destroy(err);
            finish(() => {
              rejectPromise(err);
            });
          }, timeoutMs);
          timer.unref();
        }

        if (body !== undefined) {
          req.write(body);
        }
        req.end();
      },
    );
  }

  private emitUpstreamResponse(
    response: UpstreamHttpResponse,
    originalMessage: JsonRpcObject,
  ): void {
    if (response.sessionId) {
      this.mcpSessionId = response.sessionId;
    }
    if (response.status === 202 || response.status === 204) {
      return;
    }

    const forwarded: unknown[] = [];
    const expectedId = originalMessage.id;
    const answersRequest = (): boolean =>
      expectedId !== null &&
      expectedId !== undefined &&
      forwarded.some(
        (payload) => isRecord(payload) && payload.id === expectedId,
      );

    if (response.contentType.includes("text/event-stream")) {
      const payloads = parseSsePayloads(response.body);
      for (const payload of payloads) {
        this.writeStdoutMessage(payload);
        forwarded.push(payload);
      }
      // An SSE stream may only carry server-initiated notifications; the caller
      // still needs a response for its own request id.
      if (hasRpcId(originalMessage) && !answersRequest()) {
        this.writeStdoutMessage(
          buildRpcFailureError(
            expectedId ?? null,
            -32000,
            "UPSTREAM_HTTP_ERROR",
            `Daemon /mcp returned HTTP ${response.status} without a response for this request.`,
          ),
        );
      }
      return;
    }

    if (response.body.trim().length > 0) {
      try {
        const payloads = parseJsonPayloads(response.body);
        for (const payload of payloads) {
          this.writeStdoutMessage(payload);
          forwarded.push(payload);
        }
        // Error bodies from the Daemon carry `id: null`; bind them to the
        // requesting id so the MCP client is never left waiting.
        if (hasRpcId(originalMessage) && !answersRequest()) {
          this.writeStdoutMessage(
            buildRpcFailureError(
              expectedId ?? null,
              -32000,
              "UPSTREAM_HTTP_ERROR",
              `Daemon /mcp returned HTTP ${response.status} without a response for this request.`,
            ),
          );
        }
        return;
      } catch {
        // Fall through to structured error if response was non-JSON
      }
    }

    if (response.status >= 400 && hasRpcId(originalMessage)) {
      this.writeStdoutMessage(
        buildRpcFailureError(
          originalMessage.id ?? null,
          -32000,
          "UPSTREAM_HTTP_ERROR",
          `Daemon /mcp returned HTTP ${response.status}.`,
        ),
      );
    }
  }

  private async reconnectAndReinitialize(
    skipReplayInitialize: boolean,
  ): Promise<void> {
    if (this.reconnectingPromise) {
      return this.reconnectingPromise;
    }

    const task = (async () => {
      this.currentEndpoint = undefined;
      this.mcpSessionId = undefined;
      const endpoint = await this.ensureEndpoint(true);

      if (!skipReplayInitialize && this.hasCachedInitialize) {
        const initId = `ipab-proxy-reinit-${++this.reinitCounter}`;
        const initBody = JSON.stringify({
          jsonrpc: "2.0",
          id: initId,
          method: "initialize",
          params: this.cachedInitializeParams,
        });
        const initResp = await this.sendHttpRequest(
          endpoint,
          "POST",
          initBody,
          undefined,
          DEFAULT_RECONNECT_TIMEOUT_MS,
        );
        if (initResp.status < 200 || initResp.status >= 300) {
          throw new HostError(
            `Silent MCP re-initialize failed with HTTP ${initResp.status}.`,
            1,
            "DAEMON_RECONNECT_FAILED",
            "mcp",
          );
        }
        if (initResp.sessionId) {
          this.mcpSessionId = initResp.sessionId;
        }
        const initializedBody = JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });
        await this.sendHttpRequest(
          endpoint,
          "POST",
          initializedBody,
          this.mcpSessionId,
          DEFAULT_RECONNECT_TIMEOUT_MS,
        );
      }
    })().finally(() => {
      this.reconnectingPromise = undefined;
    });

    this.reconnectingPromise = task;
    return task;
  }

  private async forwardMessage(message: JsonRpcObject): Promise<void> {
    const isInitialize = message.method === "initialize";
    if (isInitialize) {
      this.cachedInitializeParams = message.params;
      this.hasCachedInitialize = true;
    }

    const serialized = JSON.stringify(message);

    let endpoint: DaemonClientEndpointInfo;
    try {
      endpoint = await this.ensureEndpoint(false);
    } catch (cause) {
      if (hasRpcId(message)) {
        this.writeStdoutMessage(
          buildRpcFailureError(
            message.id ?? null,
            -32000,
            "DAEMON_UNAVAILABLE",
            formatError(cause),
          ),
        );
      }
      return;
    }

    const sentEndpoint = endpoint;
    const sentSessionId = this.mcpSessionId;

    let needsReconnect = false;
    let firstResponse: UpstreamHttpResponse | undefined;
    let firstError: unknown;

    try {
      firstResponse = await this.sendHttpRequest(
        sentEndpoint,
        "POST",
        serialized,
        isInitialize ? undefined : sentSessionId,
      );
      if (isReconnectableStatus(firstResponse.status)) {
        needsReconnect = true;
      }
    } catch (cause) {
      if (isReconnectableNetworkError(cause)) {
        needsReconnect = true;
        firstError = cause;
      } else {
        if (hasRpcId(message)) {
          this.writeStdoutMessage(
            buildRpcFailureError(
              message.id ?? null,
              -32000,
              "UPSTREAM_ERROR",
              formatError(cause),
            ),
          );
        }
        return;
      }
    }

    if (!needsReconnect && firstResponse) {
      this.emitUpstreamResponse(firstResponse, message);
      return;
    }

    // Reconnect and silently re-establish MCP session unless another concurrent
    // request has already completed a reconnect to a new endpoint/session.
    const shouldReconnect =
      this.reconnectingPromise !== undefined ||
      this.currentEndpoint === undefined ||
      (this.currentEndpoint === sentEndpoint &&
        this.mcpSessionId === sentSessionId);
    if (shouldReconnect) {
      try {
        await this.reconnectAndReinitialize(isInitialize);
      } catch (cause) {
        if (hasRpcId(message)) {
          this.writeStdoutMessage(
            buildRpcFailureError(
              message.id ?? null,
              -32000,
              "DAEMON_UNAVAILABLE",
              `Daemon connection lost (${firstError ? formatError(firstError) : `HTTP ${firstResponse?.status ?? 0}`}) and reconnect failed: ${formatError(cause)}`,
            ),
          );
        }
        return;
      }
    }

    // Notifications have no response expected; if it was notifications/initialized
    // we already replayed it during reconnect.
    if (!hasRpcId(message)) {
      return;
    }

    // Only allow automatic retry of a non-idempotent write when TCP connect
    // itself was refused (ECONNREFUSED), proving no bytes reached any Daemon.
    const neverReachedDaemon =
      firstResponse === undefined && isConnectRefusedError(firstError);
    if (!isIdempotentMcpMessage(message) && !neverReachedDaemon) {
      this.writeStdoutMessage(buildDaemonRestartedError(message));
      return;
    }

    // Retry once against the newly established session.
    try {
      const freshEndpoint = await this.ensureEndpoint(false);
      const retryResponse = await this.sendHttpRequest(
        freshEndpoint,
        "POST",
        serialized,
        isInitialize ? undefined : this.mcpSessionId,
      );
      this.emitUpstreamResponse(retryResponse, message);
    } catch (cause) {
      this.writeStdoutMessage(
        buildRpcFailureError(
          message.id ?? null,
          -32000,
          "UPSTREAM_ERROR",
          `Retry after daemon reconnect failed: ${formatError(cause)}`,
        ),
      );
    }
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed || this.shuttingDown) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.writeStdoutMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON." },
      });
      return;
    }

    const messages: JsonRpcObject[] = Array.isArray(parsed)
      ? parsed.filter(isRecord)
      : isRecord(parsed)
        ? [parsed]
        : [];

    for (const msg of messages) {
      const isHandshake =
        msg.method === "initialize" ||
        msg.method === "notifications/initialized";

      const runTask = async (): Promise<void> => {
        await this.initGatePromise;
        await this.forwardMessage(msg);
      };

      let task: Promise<void>;
      if (isHandshake) {
        task = this.initGatePromise.then(() => this.forwardMessage(msg));
        this.initGatePromise = task.catch(() => {});
      } else {
        task = runTask();
      }

      const tracked = task
        .catch((cause: unknown) => {
          this.onDiagnostic(`Proxy forwarding error: ${formatError(cause)}`);
        })
        .finally(() => {
          this.inFlight.delete(tracked);
        });
      this.inFlight.add(tracked);
    }
  }

  async shutdown(immediate = false): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;

    this.shutdownPromise = (async () => {
      if (!immediate && this.inFlight.size > 0) {
        let graceTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled([...this.inFlight]),
          new Promise<void>((resolveWait) => {
            graceTimer = setTimeout(resolveWait, this.shutdownTimeoutMs);
            graceTimer.unref();
          }),
        ]);
        if (graceTimer) clearTimeout(graceTimer);
      }

      if (this.currentEndpoint && this.mcpSessionId) {
        try {
          await this.sendHttpRequest(
            this.currentEndpoint,
            "DELETE",
            undefined,
            this.mcpSessionId,
            this.shutdownTimeoutMs,
          );
        } catch {
          // Best-effort disconnect notification; daemon may already be gone.
        }
        this.mcpSessionId = undefined;
      }

      try {
        await this.onShutdownCallback?.();
      } catch (cause) {
        // A failing cleanup hook must never leave the host waiting forever:
        // the stdio session is closing either way.
        this.onDiagnostic(
          `Proxy shutdown cleanup failed: ${formatError(cause)}`,
        );
      } finally {
        this.resolveDone?.();
      }
    })();

    return this.shutdownPromise;
  }

  async run(): Promise<void> {
    return new Promise<void>((resolvePromise) => {
      this.resolveDone = resolvePromise;

      const onData = (chunk: Buffer | string) => {
        this.stdinBuffer +=
          typeof chunk === "string" ? chunk : chunk.toString("utf8");
        for (;;) {
          const idx = this.stdinBuffer.indexOf("\n");
          if (idx === -1) break;
          const line = this.stdinBuffer.slice(0, idx).replace(/\r$/, "");
          this.stdinBuffer = this.stdinBuffer.slice(idx + 1);
          this.handleLine(line);
        }
      };

      const onEnd = () => {
        if (this.stdinBuffer.trim().length > 0) {
          const finalLine = this.stdinBuffer.replace(/\r$/, "");
          this.stdinBuffer = "";
          this.handleLine(finalLine);
        }
        cleanup();
        void this.shutdown(false);
      };

      const onSignal = () => {
        cleanup();
        void this.shutdown(true);
      };

      const cleanup = () => {
        this.stdin.off("data", onData);
        this.stdin.off("end", onEnd);
        this.stdin.off("close", onEnd);
        if (this.registerSignals) {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
        }
      };

      // Attach stdin listeners BEFORE warming up the daemon so early client
      // lines (e.g. initialize sent immediately after spawn) are never lost.
      this.stdin.on("data", onData);
      this.stdin.once("end", onEnd);
      this.stdin.once("close", onEnd);
      if (this.registerSignals) {
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
      }

      // Cold-start / discover the daemon endpoint immediately.
      const warmup = this.ensureEndpoint(false).then(
        () => {},
        () => {
          // Defer reporting to the first incoming RPC message so JSON-RPC
          // error framing is preserved.
        },
      );
      this.initGatePromise = warmup;
      this.stdin.resume();
    });
  }
}

export async function runMcpStdioProxy(
  options: RunMcpStdioProxyOptions,
): Promise<void> {
  const proxy = new McpStdioProxy(options);
  await proxy.run();
}

export async function runMcpStdioBridge(
  options: RunMcpStdioBridgeOptions,
): Promise<void> {
  return runMcpStdioProxy(options);
}
