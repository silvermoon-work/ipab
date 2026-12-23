import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { ActivityTerminalReason } from "@ipab/host-client";
import {
  ActivityEventLogError,
  type L1ActivityEventLog,
} from "./l1-activity-event-log.js";
import type { L1ActivityManager } from "./l1-activity-manager.js";
import type { L1Store } from "./l1-store.js";
import {
  WEB_HOST_SHELL_CSS,
  WEB_HOST_SHELL_HTML,
  WEB_HOST_SHELL_JS,
} from "./l1-web-host-assets.js";

const CAP_VERSION = "v1";
const KERNEL_MAX_FRAME_UTF8_BYTES = 65_536;
const DEFAULT_RECONNECT_GRACE_MS = 3_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONCURRENT_RPC_PER_TAB = 16;
const DEFAULT_MAX_REQUEST_BODY_BYTES = 131_072; // 128 KiB
const DEFAULT_SANDBOX_TICKET_TTL_MS = 30_000;
const MAX_SANDBOX_TICKETS = 128;
const MAX_LIST_PAGES = 64;
const MCP_PROTOCOL_VERSION = "2025-03-26";

const SHELL_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export class WebHostError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WebHostError";
    this.code = code;
  }
}

export interface L1WebHostOptions {
  readonly store: L1Store;
  readonly activityManager: Pick<
    L1ActivityManager,
    | "inspect"
    | "request"
    | "notify"
    | "markBrowserAttached"
    | "markBrowserDetached"
  >;
  readonly eventLog: L1ActivityEventLog;
  readonly reconnectGraceMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly maxConcurrentRpcPerTab?: number;
  readonly maxRequestBodyBytes?: number;
  readonly bindHost?: string;
}

export interface WebHostEndpoint {
  readonly port: number;
  readonly origin: string;
}

interface UiResourceEntry {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
}

interface NegotiatedMcpRun {
  readonly status: "ready" | "no_ui" | "non_mcp" | "protocol_error";
  readonly message?: string;
  readonly appVisibleTools: ReadonlySet<string>;
  readonly declaredResources: ReadonlySet<string>;
  readonly uiResources: readonly UiResourceEntry[];
}

interface LiveTabStream {
  readonly tabId: string;
  readonly runId: string;
  readonly res: ServerResponse;
  readonly heartbeatTimer: ReturnType<typeof setInterval>;
}

interface ActivityAttachState {
  readonly runId: string;
  readonly tabs: Map<string, LiveTabStream>;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

interface SandboxTicketEntry {
  readonly activityId: string;
  readonly runId: string;
  readonly html: string;
  readonly csp: string;
  readonly expiresAtMs: number;
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isHtmlMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const base = mimeType.split(";")[0]?.trim().toLowerCase();
  return base === "text/html";
}

function isValidUiResourceUri(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("ui://") &&
    value.length > "ui://".length
  );
}

function isAppVisibleTool(rawTool: Record<string, unknown>): boolean {
  const meta = rawTool._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return true;
  }
  const ui = (meta as Record<string, unknown>).ui;
  if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
    return true;
  }
  const visibility = (ui as Record<string, unknown>).visibility;
  if (!Array.isArray(visibility)) {
    return true;
  }
  return visibility.includes("app");
}

function extractToolUiUris(rawTool: Record<string, unknown>): string[] {
  const meta = rawTool._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return [];
  }
  const uris: string[] = [];
  const ui = (meta as Record<string, unknown>).ui;
  if (ui && typeof ui === "object" && !Array.isArray(ui)) {
    const modern = (ui as Record<string, unknown>).resourceUri;
    if (isValidUiResourceUri(modern)) {
      uris.push(modern);
    }
  }
  const legacy = (meta as Record<string, unknown>)["ui/resourceUri"];
  if (isValidUiResourceUri(legacy) && !uris.includes(legacy)) {
    uris.push(legacy);
  }
  return uris;
}

function isAlreadyInitializedError(err: {
  code?: unknown;
  message?: unknown;
}): boolean {
  const msg = typeof err.message === "string" ? err.message.toLowerCase() : "";
  return (
    msg.includes("already initialized") ||
    msg.includes("already been initialized")
  );
}

function buildIframeCsp(): string {
  // Default deny all external network access inside sandboxed MCP App iframe;
  // allow inline scripts/styles and data/blob media required by self-contained HTML apps.
  // Delivered as an HTTP header on the isolated GET /sandbox/<ticket> document so the
  // iframe does not inherit SHELL_CSP (unlike srcdoc).
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' blob: data:",
    "style-src 'unsafe-inline' blob: data:",
    "img-src data: blob:",
    "font-src data: blob:",
    "media-src data: blob:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

function setSecurityHeaders(
  res: ServerResponse,
  extraCsp?: string,
  frameOptions: "DENY" | "SAMEORIGIN" = "DENY",
): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", frameOptions);
  if (extraCsp !== undefined) {
    res.setHeader("Content-Security-Policy", extraCsp);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  setSecurityHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(payload, "utf8"));
  res.end(payload);
}

function sendText(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  csp?: string,
  frameOptions: "DENY" | "SAMEORIGIN" = "DENY",
): void {
  if (res.writableEnded) return;
  setSecurityHeaders(res, csp, frameOptions);
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Length", Buffer.byteLength(body, "utf8"));
  res.end(body);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: number; code: string; error: string }
> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf: Buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array | string);
    total += buf.length;
    if (total > maxBytes) {
      return {
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        error: `Request body exceeds ${String(maxBytes)} bytes.`,
      };
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return { ok: true, value: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_INPUT",
        error: "JSON body must be an object.",
      };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      error: "Invalid JSON body.",
    };
  }
}

export class L1WebHost {
  private readonly store: L1Store;
  private readonly activityManager: L1WebHostOptions["activityManager"];
  private readonly eventLog: L1ActivityEventLog;
  private readonly reconnectGraceMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly maxConcurrentRpcPerTab: number;
  private readonly maxRequestBodyBytes: number;
  private readonly bindHost: string;

  private readonly secret: Buffer = randomBytes(32);
  private server: Server | null = null;
  private endpoint: WebHostEndpoint | null = null;
  private starting: Promise<WebHostEndpoint> | null = null;
  private stopped = false;

  private readonly attachStates = new Map<string, ActivityAttachState>();
  private readonly negotiatedRuns = new Map<
    string,
    Promise<NegotiatedMcpRun>
  >();
  private readonly sandboxTickets = new Map<string, SandboxTicketEntry>();
  private readonly inFlightRpcByTab = new Map<string, number>();
  private nextJsonRpcId = 1;

  constructor(options: L1WebHostOptions) {
    this.store = options.store;
    this.activityManager = options.activityManager;
    this.eventLog = options.eventLog;
    this.reconnectGraceMs =
      options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.maxConcurrentRpcPerTab =
      options.maxConcurrentRpcPerTab ?? DEFAULT_MAX_CONCURRENT_RPC_PER_TAB;
    this.maxRequestBodyBytes =
      options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
    this.bindHost = options.bindHost ?? "127.0.0.1";
  }

  get listening(): boolean {
    return this.endpoint !== null;
  }

  getEndpoint(): WebHostEndpoint | null {
    return this.endpoint;
  }

  /**
   * Single-flight on-demand listener startup on 127.0.0.1:0.
   * Never leaves a half-started instance if binding fails.
   */
  async ensureStarted(): Promise<WebHostEndpoint> {
    if (this.stopped) {
      throw new WebHostError(
        "WEB_HOST_STOPPED",
        "Web Host has been stopped and cannot accept new requests.",
      );
    }
    if (this.endpoint) {
      return this.endpoint;
    }
    if (this.starting) {
      return this.starting;
    }

    const startPromise = new Promise<WebHostEndpoint>((resolve, reject) => {
      const srv = createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      const onError = (err: Error) => {
        srv.removeListener("listening", onListening);
        try {
          srv.close();
        } catch {
          // ignore close errors on failed bind
        }
        reject(
          new WebHostError(
            "WEB_HOST_BIND_FAILED",
            `Failed to bind local Web Host on ${this.bindHost}:0: ${err.message}`,
          ),
        );
      };
      const onListening = () => {
        srv.removeListener("error", onError);
        const addr = srv.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== "number" || addr.port <= 0) {
          try {
            srv.close();
          } catch {
            // ignore
          }
          reject(
            new WebHostError(
              "WEB_HOST_BIND_FAILED",
              "Local Web Host failed to acquire a loopback TCP port.",
            ),
          );
          return;
        }
        this.server = srv;
        this.endpoint = {
          port: addr.port,
          origin: `http://127.0.0.1:${String(addr.port)}`,
        };
        resolve(this.endpoint);
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(0, this.bindHost);
    });

    this.starting = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.starting === startPromise) {
        this.starting = null;
      }
    }
  }

  signCapability(activityId: string, runId: string): string {
    const mac = createHmac("sha256", this.secret)
      .update(`${CAP_VERSION}:${activityId}:${runId}`, "utf8")
      .digest("base64url");
    return `${CAP_VERSION}.${mac}`;
  }

  verifyCapability(
    activityId: string,
    runId: string,
    presented: string,
  ): boolean {
    if (!presented) return false;
    const expected = this.signCapability(activityId, runId);
    const a = Buffer.from(presented, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  issueUrl(activityId: string, runId: string): string {
    if (!this.endpoint) {
      throw new WebHostError(
        "WEB_HOST_NOT_STARTED",
        "Local Web Host is not listening.",
      );
    }
    const cap = this.signCapability(activityId, runId);
    return `${this.endpoint.origin}/a/${encodeURIComponent(activityId)}#${cap}`;
  }

  /**
   * Returns true while at least one browser tab is attached or within the reconnect grace window.
   */
  hasBrowserAttachment(activityId: string): boolean {
    const state = this.attachStates.get(activityId);
    if (!state) return false;
    return state.tabs.size > 0 || state.graceTimer !== null;
  }

  /**
   * Notify open browser tabs that an activity has terminated and clean up leases/caches.
   */
  onActivityTerminated(
    activityId: string,
    reason: ActivityTerminalReason,
  ): void {
    for (const key of this.negotiatedRuns.keys()) {
      if (key.startsWith(`${activityId}:`)) {
        this.negotiatedRuns.delete(key);
      }
    }
    for (const [ticket, entry] of this.sandboxTickets.entries()) {
      if (entry.activityId === activityId) {
        this.sandboxTickets.delete(ticket);
      }
    }
    const state = this.attachStates.get(activityId);
    if (!state) return;
    if (state.graceTimer) {
      clearTimeout(state.graceTimer);
      state.graceTimer = null;
    }
    const frame = `${JSON.stringify({ type: "terminal", reason })}\n`;
    for (const tab of state.tabs.values()) {
      clearInterval(tab.heartbeatTimer);
      try {
        if (!tab.res.writableEnded) {
          tab.res.write(frame);
          tab.res.end();
        }
      } catch {
        // ignore write errors on closing streams
      }
    }
    state.tabs.clear();
    this.attachStates.delete(activityId);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const activityId of [...this.attachStates.keys()]) {
      this.onActivityTerminated(activityId, "host_shutdown");
    }
    this.negotiatedRuns.clear();
    this.sandboxTickets.clear();
    this.inFlightRpcByTab.clear();

    const srv = this.server;
    this.server = null;
    this.endpoint = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => {
        resolve();
      });
      srv.closeAllConnections();
    });
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      if (!this.endpoint) {
        sendJson(res, 503, { error: "Web Host unavailable" });
        return;
      }

      // 1. Loopback peer check
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }

      // 2. Exact Host header (with port) check
      const expectedHost = `127.0.0.1:${String(this.endpoint.port)}`;
      if (req.headers.host !== expectedHost) {
        sendJson(res, 403, { error: "Invalid Host header" });
        return;
      }

      const method = (req.method ?? "").toUpperCase();
      // Reject CORS preflight explicitly without Access-Control-Allow-* headers
      if (method === "OPTIONS") {
        sendJson(res, 403, { error: "CORS preflight not allowed" });
        return;
      }

      const urlObj = new URL(req.url ?? "/", this.endpoint.origin);
      const pathname = urlObj.pathname;

      // 3. Static GET shell & assets (zero activity data)
      if (method === "GET") {
        if (pathname === "/assets/shell.js") {
          sendText(
            res,
            200,
            "text/javascript; charset=utf-8",
            WEB_HOST_SHELL_JS,
          );
          return;
        }
        if (pathname === "/assets/shell.css") {
          sendText(res, 200, "text/css; charset=utf-8", WEB_HOST_SHELL_CSS);
          return;
        }
        if (/^\/a\/[^/]+$/.test(pathname)) {
          sendText(
            res,
            200,
            "text/html; charset=utf-8",
            WEB_HOST_SHELL_HTML,
            SHELL_CSP,
          );
          return;
        }
        const sandboxMatch = /^\/sandbox\/([A-Za-z0-9_-]{16,128})$/.exec(
          pathname,
        );
        if (sandboxMatch?.[1]) {
          this.handleSandboxDocument(res, sandboxMatch[1]);
          return;
        }
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      // 4. Data plane: same-origin POST only
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }

      const origin = req.headers.origin;
      if (origin !== this.endpoint.origin) {
        sendJson(res, 403, { error: "Activity unavailable" });
        return;
      }

      const contentType = req.headers["content-type"] ?? "";
      const baseContentType = contentType.split(";")[0]?.trim().toLowerCase();
      if (baseContentType !== "application/json") {
        sendJson(res, 415, { error: "Content-Type must be application/json" });
        return;
      }

      const apiMatch = /^\/api\/a\/([^/]+)\/(bootstrap|attach|rpc|event)$/.exec(
        pathname,
      );
      if (!apiMatch) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      const activityId = decodeURIComponent(apiMatch[1]!);
      const action = apiMatch[2]!;

      const authHeader = req.headers.authorization ?? "";
      const capPrefix = "IpabCap ";
      if (!authHeader.startsWith(capPrefix)) {
        sendJson(res, 403, { error: "Activity unavailable" });
        return;
      }
      const presentedCap = authHeader.slice(capPrefix.length).trim();

      const auth = this.authenticateActivity(activityId, presentedCap);
      if (!auth) {
        // Generic refusal: never leak whether activityId exists
        sendJson(res, 403, { error: "Activity unavailable" });
        return;
      }

      if (action === "attach") {
        await this.handleAttach(req, res, auth);
        return;
      }

      const bodyResult = await readJsonBody(req, this.maxRequestBodyBytes);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, {
          ok: false,
          code: bodyResult.code,
          error: bodyResult.error,
        });
        return;
      }

      if (action === "bootstrap") {
        await this.handleBootstrap(res, auth, bodyResult.value);
        return;
      }
      if (action === "rpc") {
        await this.handleRpc(res, auth, bodyResult.value);
        return;
      }
      if (action === "event") {
        this.handleEvent(res, auth, bodyResult.value);
        return;
      }
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : "Internal server error",
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  private authenticateActivity(
    activityId: string,
    presentedCap: string,
  ): {
    activityId: string;
    runId: string;
    sessionId: string | null;
    isTerminal: boolean;
    terminalReason: ActivityTerminalReason | null;
  } | null {
    const act = this.store.getActivity(activityId);
    if (!act) return null;
    const runs = this.store.listRunsByOwner("activity", activityId);
    const run = runs[0];
    if (!run) return null;
    if (!this.verifyCapability(activityId, run.runId, presentedCap)) {
      return null;
    }
    const terminalEvent = this.store.getActivityTerminalEvent(activityId);
    const isTerminal =
      terminalEvent !== null ||
      act.lifecycle === "stopped" ||
      act.lifecycle === "blocked_trust";
    return {
      activityId,
      runId: run.runId,
      sessionId: run.sessionId,
      isTerminal,
      terminalReason:
        terminalEvent?.reason ??
        (act.lifecycle === "blocked_trust"
          ? "trust_revoked"
          : act.lifecycle === "stopped"
            ? "exited"
            : null),
    };
  }

  private async handleBootstrap(
    res: ServerResponse,
    auth: {
      activityId: string;
      runId: string;
      sessionId: string | null;
      isTerminal: boolean;
      terminalReason: ActivityTerminalReason | null;
    },
    body: Record<string, unknown>,
  ): Promise<void> {
    if (auth.isTerminal) {
      sendJson(res, 200, {
        status: "terminated",
        activityId: auth.activityId,
        reason: auth.terminalReason ?? "exited",
        uiResources: [],
        selectedResource: null,
      });
      return;
    }

    if (!auth.sessionId) {
      sendJson(res, 200, {
        status: "protocol_error",
        activityId: auth.activityId,
        message: "Activity has no active L0 session.",
        uiResources: [],
        selectedResource: null,
      });
      return;
    }

    const negotiated = await this.getOrNegotiateMcp(
      auth.activityId,
      auth.runId,
      auth.sessionId,
    );
    if (negotiated.status !== "ready") {
      sendJson(res, 200, {
        status: negotiated.status,
        activityId: auth.activityId,
        message: negotiated.message,
        uiResources: negotiated.uiResources,
        selectedResource: null,
      });
      return;
    }

    const requestedUri =
      typeof body.resourceUri === "string" ? body.resourceUri : undefined;
    const chosen = requestedUri
      ? negotiated.uiResources.find((r) => r.uri === requestedUri)
      : negotiated.uiResources[0];
    if (!chosen) {
      sendJson(res, 400, {
        error: `Requested UI resource "${requestedUri ?? ""}" is not declared by this activity.`,
      });
      return;
    }

    try {
      const readRes = await this.sendMcpRequest(
        auth.activityId,
        auth.sessionId,
        "resources/read",
        { uri: chosen.uri },
      );
      if (!readRes.ok) {
        sendJson(res, 200, {
          status: "protocol_error",
          activityId: auth.activityId,
          message: `Failed to read UI resource "${chosen.uri}": ${readRes.error}`,
          uiResources: negotiated.uiResources,
          selectedResource: null,
        });
        return;
      }
      const html = this.extractHtmlFromReadResult(readRes.result);
      if (!html) {
        sendJson(res, 200, {
          status: "protocol_error",
          activityId: auth.activityId,
          message: `UI resource "${chosen.uri}" did not return valid HTML content.`,
          uiResources: negotiated.uiResources,
          selectedResource: null,
        });
        return;
      }
      const sandboxUrl = this.mintSandboxTicket(
        auth.activityId,
        auth.runId,
        html.text,
        buildIframeCsp(),
      );
      sendJson(res, 200, {
        status: "ready",
        activityId: auth.activityId,
        uiResources: negotiated.uiResources,
        selectedResource: {
          uri: chosen.uri,
          name: chosen.name,
          mimeType: html.mimeType,
          sandboxUrl,
        },
      });
    } catch (err) {
      sendJson(res, 200, {
        status: "protocol_error",
        activityId: auth.activityId,
        message: err instanceof Error ? err.message : String(err),
        uiResources: negotiated.uiResources,
        selectedResource: null,
      });
    }
  }

  private async handleAttach(
    req: IncomingMessage,
    res: ServerResponse,
    auth: {
      activityId: string;
      runId: string;
      sessionId: string | null;
      isTerminal: boolean;
      terminalReason: ActivityTerminalReason | null;
    },
  ): Promise<void> {
    // Drain request body (must be small JSON)
    const bodyResult = await readJsonBody(req, 4096);
    if (!bodyResult.ok) {
      sendJson(res, bodyResult.status, {
        ok: false,
        code: bodyResult.code,
        error: bodyResult.error,
      });
      return;
    }
    if (res.destroyed || res.writableEnded || req.socket.destroyed) {
      return;
    }

    setSecurityHeaders(res);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    if (auth.isTerminal) {
      res.write(
        `${JSON.stringify({ type: "terminal", reason: auth.terminalReason ?? "exited" })}\n`,
      );
      res.end();
      return;
    }

    const tabId = randomUUID();
    let state = this.attachStates.get(auth.activityId);
    if (!state || state.runId !== auth.runId) {
      if (state?.graceTimer) {
        clearTimeout(state.graceTimer);
      }
      state = {
        runId: auth.runId,
        tabs: new Map(),
        graceTimer: null,
      };
      this.attachStates.set(auth.activityId, state);
    }

    if (state.graceTimer) {
      clearTimeout(state.graceTimer);
      state.graceTimer = null;
    }

    const wasEmpty = state.tabs.size === 0;
    const heartbeatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(
          `${JSON.stringify({ type: "heartbeat", ts: new Date().toISOString() })}\n`,
        );
      } catch {
        cleanup();
      }
    }, this.heartbeatIntervalMs);
    heartbeatTimer.unref();

    const tabEntry: LiveTabStream = {
      tabId,
      runId: auth.runId,
      res,
      heartbeatTimer,
    };
    state.tabs.set(tabId, tabEntry);

    if (wasEmpty) {
      this.activityManager.markBrowserAttached(auth.activityId);
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeatTimer);
      const current = this.attachStates.get(auth.activityId);
      if (!current || current.runId !== auth.runId) return;
      current.tabs.delete(tabId);
      if (current.tabs.size === 0 && !current.graceTimer) {
        const capturedRunId = auth.runId;
        const timer = setTimeout(() => {
          const latest = this.attachStates.get(auth.activityId);
          if (!latest || latest.runId !== capturedRunId) return;
          latest.graceTimer = null;
          if (latest.tabs.size > 0) return;
          this.attachStates.delete(auth.activityId);
          // Recheck run generation before marking detached
          const runs = this.store.listRunsByOwner("activity", auth.activityId);
          if (runs[0]?.runId === capturedRunId) {
            this.activityManager.markBrowserDetached(auth.activityId);
          }
        }, this.reconnectGraceMs);
        timer.unref();
        current.graceTimer = timer;
      }
    };

    res.once("close", cleanup);
    res.once("error", cleanup);

    res.write(`${JSON.stringify({ type: "ready", tabId })}\n`);
  }

  private async handleRpc(
    res: ServerResponse,
    auth: {
      activityId: string;
      runId: string;
      sessionId: string | null;
      isTerminal: boolean;
      terminalReason: ActivityTerminalReason | null;
    },
    body: Record<string, unknown>,
  ): Promise<void> {
    if (auth.isTerminal || !auth.sessionId) {
      sendJson(res, 409, {
        ok: false,
        code: -32000,
        error: `Activity "${auth.activityId}" is terminated (${auth.terminalReason ?? "stopped"}).`,
      });
      return;
    }

    const method = typeof body.method === "string" ? body.method : "";
    if (method !== "tools/call" && method !== "resources/read") {
      sendJson(res, 403, {
        ok: false,
        code: -32601,
        error: `Method "${method}" is not allowed from browser UI.`,
      });
      return;
    }

    const params =
      body.params &&
      typeof body.params === "object" &&
      !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {};
    const tabKey = `${auth.activityId}:${typeof body.tabId === "string" ? body.tabId : "default"}`;

    const negotiated = await this.getOrNegotiateMcp(
      auth.activityId,
      auth.runId,
      auth.sessionId,
    );
    if (negotiated.status !== "ready") {
      sendJson(res, 409, {
        ok: false,
        code: -32000,
        error: "MCP UI session is not ready.",
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      if (!toolName || !negotiated.appVisibleTools.has(toolName)) {
        sendJson(res, 403, {
          ok: false,
          code: -32602,
          error: `Tool "${toolName}" is not exposed to the browser UI.`,
        });
        return;
      }
    } else {
      const uri = typeof params.uri === "string" ? params.uri : "";
      if (!uri || !negotiated.declaredResources.has(uri)) {
        sendJson(res, 403, {
          ok: false,
          code: -32602,
          error: `Resource "${uri}" is not declared by this activity.`,
        });
        return;
      }
    }

    const activeCount = this.inFlightRpcByTab.get(tabKey) ?? 0;
    if (activeCount >= this.maxConcurrentRpcPerTab) {
      sendJson(res, 429, {
        ok: false,
        code: -32000,
        error: "Too many concurrent RPC requests for this tab.",
      });
      return;
    }

    this.inFlightRpcByTab.set(tabKey, activeCount + 1);
    try {
      const rpcRes = await this.sendMcpRequest(
        auth.activityId,
        auth.sessionId,
        method,
        params,
      );
      // Drop late response if activity became terminal / trust revoked while in flight
      const freshAct = this.store.getActivity(auth.activityId);
      if (
        !freshAct ||
        freshAct.lifecycle === "stopped" ||
        freshAct.lifecycle === "blocked_trust"
      ) {
        sendJson(res, 409, {
          ok: false,
          code: -32000,
          error: "Activity terminated before RPC completed.",
        });
        return;
      }
      if (!rpcRes.ok) {
        sendJson(res, 200, {
          ok: false,
          code: rpcRes.code ?? -32000,
          error: rpcRes.error,
        });
        return;
      }
      sendJson(res, 200, { ok: true, result: rpcRes.result });
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        code: -32000,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      const nextCount = (this.inFlightRpcByTab.get(tabKey) ?? 1) - 1;
      if (nextCount <= 0) {
        this.inFlightRpcByTab.delete(tabKey);
      } else {
        this.inFlightRpcByTab.set(tabKey, nextCount);
      }
    }
  }

  private handleEvent(
    res: ServerResponse,
    auth: {
      activityId: string;
      runId: string;
      sessionId: string | null;
      isTerminal: boolean;
      terminalReason: ActivityTerminalReason | null;
    },
    body: Record<string, unknown>,
  ): void {
    if (auth.isTerminal) {
      sendJson(res, 409, {
        ok: false,
        code: "ACTIVITY_TERMINATED",
        error: `Activity "${auth.activityId}" is terminated (${auth.terminalReason ?? "stopped"}).`,
      });
      return;
    }

    const kind = body.kind;
    if (kind !== "message" && kind !== "context") {
      sendJson(res, 400, {
        ok: false,
        code: "INVALID_INPUT",
        error: 'Event kind must be "message" or "context".',
      });
      return;
    }
    const submissionId =
      typeof body.submissionId === "string" &&
      body.submissionId.trim().length > 0
        ? body.submissionId.trim()
        : null;
    if (!submissionId) {
      sendJson(res, 400, {
        ok: false,
        code: "INVALID_INPUT",
        error: "submissionId must be a non-empty string.",
      });
      return;
    }

    try {
      const appended = this.eventLog.appendEvent({
        activityId: auth.activityId,
        kind,
        payload: body.payload ?? {},
        submissionId,
      });
      sendJson(res, 200, {
        ok: true,
        seq: appended.event.seq,
        idempotentReplay: appended.idempotentReplay,
      });
    } catch (err) {
      const rawCode =
        typeof (err as { code?: unknown }).code === "string" &&
        (err as { code: string }).code.length > 0
          ? (err as { code: string }).code
          : undefined;
      const normalizedCode =
        rawCode === "EVENT_PAYLOAD_TOO_LARGE" ? "PAYLOAD_TOO_LARGE" : rawCode;
      const status =
        normalizedCode === "ACTIVITY_TERMINATED" ||
        normalizedCode === "ACTIVITY_NOT_RUNNING" ||
        normalizedCode === "SUBMISSION_ID_CONFLICT"
          ? 409
          : normalizedCode === "PAYLOAD_TOO_LARGE"
            ? 413
            : 400;
      sendJson(res, status, {
        ok: false,
        ...(normalizedCode ? { code: normalizedCode } : {}),
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof ActivityEventLogError && err.details !== undefined
          ? { details: err.details }
          : {}),
      });
    }
  }

  private mintSandboxTicket(
    activityId: string,
    runId: string,
    html: string,
    csp: string,
  ): string {
    const now = Date.now();
    for (const [key, entry] of this.sandboxTickets.entries()) {
      if (entry.expiresAtMs <= now) {
        this.sandboxTickets.delete(key);
      }
    }
    while (this.sandboxTickets.size >= MAX_SANDBOX_TICKETS) {
      const oldestKey = this.sandboxTickets.keys().next().value;
      if (oldestKey === undefined) break;
      this.sandboxTickets.delete(oldestKey);
    }
    const ticket = randomBytes(24).toString("base64url");
    this.sandboxTickets.set(ticket, {
      activityId,
      runId,
      html,
      csp,
      expiresAtMs: now + DEFAULT_SANDBOX_TICKET_TTL_MS,
    });
    return `/sandbox/${ticket}`;
  }

  private handleSandboxDocument(res: ServerResponse, ticket: string): void {
    const entry = this.sandboxTickets.get(ticket);
    if (!entry) {
      sendText(
        res,
        404,
        "text/plain; charset=utf-8",
        "Sandbox document expired or already consumed.",
      );
      return;
    }
    // Strictly one-time ticket consumption before serving content.
    this.sandboxTickets.delete(ticket);

    if (Date.now() > entry.expiresAtMs) {
      sendText(
        res,
        404,
        "text/plain; charset=utf-8",
        "Sandbox document expired.",
      );
      return;
    }
    const activity = this.store.getActivity(entry.activityId);
    const latestRun = this.store.listRunsByOwner(
      "activity",
      entry.activityId,
    )[0];
    if (
      !activity ||
      !latestRun ||
      latestRun.runId !== entry.runId ||
      activity.lifecycle === "stopped" ||
      activity.lifecycle === "blocked_trust" ||
      this.store.getActivityTerminalEvent(entry.activityId) !== null
    ) {
      sendText(
        res,
        404,
        "text/plain; charset=utf-8",
        "Activity is no longer active.",
      );
      return;
    }

    sendText(
      res,
      200,
      "text/html; charset=utf-8",
      entry.html,
      entry.csp,
      "SAMEORIGIN",
    );
  }

  private getOrNegotiateMcp(
    activityId: string,
    runId: string,
    sessionId: string,
  ): Promise<NegotiatedMcpRun> {
    const cacheKey = `${activityId}:${runId}`;
    const existing = this.negotiatedRuns.get(cacheKey);
    if (existing) return existing;

    const promise = this.negotiateMcp(activityId, sessionId).then(
      (result) => {
        // Don't permanently cache transient protocol errors so Retry works
        if (result.status === "protocol_error") {
          if (this.negotiatedRuns.get(cacheKey) === promise) {
            this.negotiatedRuns.delete(cacheKey);
          }
        }
        return result;
      },
      (err) => {
        if (this.negotiatedRuns.get(cacheKey) === promise) {
          this.negotiatedRuns.delete(cacheKey);
        }
        return {
          status: "protocol_error" as const,
          message: err instanceof Error ? err.message : String(err),
          appVisibleTools: new Set<string>(),
          declaredResources: new Set<string>(),
          uiResources: [],
        };
      },
    );
    this.negotiatedRuns.set(cacheKey, promise);
    return promise;
  }

  private async negotiateMcp(
    activityId: string,
    sessionId: string,
  ): Promise<NegotiatedMcpRun> {
    const initRes = await this.sendMcpRequest(
      activityId,
      sessionId,
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": {
              mimeTypes: ["text/html;profile=mcp-app", "text/html"],
            },
          },
        },
        clientInfo: {
          name: "ipab-web-host",
          version: "0.1.0",
        },
      },
    );

    let alreadyInitialized = false;
    if (!initRes.ok) {
      if (
        isAlreadyInitializedError({
          code: initRes.code,
          message: initRes.error,
        })
      ) {
        alreadyInitialized = true;
      } else {
        return {
          status: initRes.nonMcp ? "non_mcp" : "protocol_error",
          message: initRes.error,
          appVisibleTools: new Set(),
          declaredResources: new Set(),
          uiResources: [],
        };
      }
    }

    if (!alreadyInitialized) {
      await this.sendMcpNotify(
        activityId,
        sessionId,
        "notifications/initialized",
        {},
      );
    }

    const appVisibleTools = new Set<string>();
    const declaredResources = new Set<string>();
    const uiResourceMap = new Map<string, UiResourceEntry>();

    // Paginate tools/list
    let toolCursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const toolsRes = await this.sendMcpRequest(
        activityId,
        sessionId,
        "tools/list",
        toolCursor ? { cursor: toolCursor } : {},
      );
      if (!toolsRes.ok) break;
      const resultObj =
        toolsRes.result && typeof toolsRes.result === "object"
          ? (toolsRes.result as Record<string, unknown>)
          : {};
      const tools = Array.isArray(resultObj.tools) ? resultObj.tools : [];
      for (const item of tools) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rawTool = item as Record<string, unknown>;
        const name = typeof rawTool.name === "string" ? rawTool.name : "";
        if (name && isAppVisibleTool(rawTool)) {
          appVisibleTools.add(name);
        }
        for (const uri of extractToolUiUris(rawTool)) {
          declaredResources.add(uri);
          if (!uiResourceMap.has(uri)) {
            uiResourceMap.set(uri, {
              uri,
              name: name || uri,
              mimeType: "text/html;profile=mcp-app",
            });
          }
        }
      }
      toolCursor =
        typeof resultObj.nextCursor === "string" &&
        resultObj.nextCursor.length > 0
          ? resultObj.nextCursor
          : undefined;
      if (!toolCursor) break;
    }

    // Paginate resources/list
    let resCursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const resList = await this.sendMcpRequest(
        activityId,
        sessionId,
        "resources/list",
        resCursor ? { cursor: resCursor } : {},
      );
      if (!resList.ok) break;
      const resultObj =
        resList.result && typeof resList.result === "object"
          ? (resList.result as Record<string, unknown>)
          : {};
      const resources = Array.isArray(resultObj.resources)
        ? resultObj.resources
        : [];
      for (const item of resources) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rawRes = item as Record<string, unknown>;
        const uri = typeof rawRes.uri === "string" ? rawRes.uri : "";
        if (!uri) continue;
        declaredResources.add(uri);
        const mimeType =
          typeof rawRes.mimeType === "string" ? rawRes.mimeType : "";
        const name =
          typeof rawRes.name === "string" && rawRes.name.length > 0
            ? rawRes.name
            : uri;
        if (
          isValidUiResourceUri(uri) &&
          (isHtmlMimeType(mimeType) || !mimeType)
        ) {
          const existing = uiResourceMap.get(uri);
          uiResourceMap.set(uri, {
            uri,
            name: existing ? existing.name : name,
            mimeType: mimeType || existing?.mimeType || "text/html",
          });
        }
      }
      resCursor =
        typeof resultObj.nextCursor === "string" &&
        resultObj.nextCursor.length > 0
          ? resultObj.nextCursor
          : undefined;
      if (!resCursor) break;
    }

    const uiResources = [...uiResourceMap.values()];
    if (uiResources.length === 0) {
      return {
        status: "no_ui",
        message:
          "This MCP session does not declare any ui:// HTML resources. The headless session remains running.",
        appVisibleTools,
        declaredResources,
        uiResources: [],
      };
    }

    return {
      status: "ready",
      appVisibleTools,
      declaredResources,
      uiResources,
    };
  }

  private async sendMcpRequest(
    activityId: string,
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<
    | { ok: true; result: unknown }
    | { ok: false; code?: number; error: string; nonMcp?: boolean }
  > {
    const id = this.nextJsonRpcId++;
    const json = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    const utf8Bytes = Buffer.byteLength(json, "utf8");
    if (utf8Bytes > KERNEL_MAX_FRAME_UTF8_BYTES) {
      return {
        ok: false,
        code: -32600,
        error: `MCP request exceeds Kernel single-frame limit (${String(KERNEL_MAX_FRAME_UTF8_BYTES)} bytes).`,
      };
    }
    const payload = { data: Buffer.from(json, "utf8").toString("base64url") };
    const reply = await this.activityManager.request(
      activityId,
      payload,
      this.rpcTimeoutMs,
      { expectedSessionId: sessionId },
    );
    const decodedBuf = Buffer.from(reply.data, "base64url");
    if (decodedBuf.byteLength > KERNEL_MAX_FRAME_UTF8_BYTES) {
      return {
        ok: false,
        code: -32000,
        error: `MCP response exceeds Kernel single-frame limit (${String(KERNEL_MAX_FRAME_UTF8_BYTES)} bytes).`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodedBuf.toString("utf8"));
    } catch {
      return {
        ok: false,
        nonMcp: true,
        error: "Session reply is not valid JSON-RPC (non-MCP session).",
      };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        nonMcp: true,
        error: "Session reply is not a JSON-RPC object.",
      };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.jsonrpc !== "2.0") {
      return {
        ok: false,
        nonMcp: true,
        error: "Session reply is not JSON-RPC 2.0.",
      };
    }
    if (obj.error && typeof obj.error === "object") {
      const errObj = obj.error as Record<string, unknown>;
      return {
        ok: false,
        code: typeof errObj.code === "number" ? errObj.code : -32000,
        error:
          typeof errObj.message === "string"
            ? errObj.message
            : "MCP error response",
      };
    }
    return { ok: true, result: obj.result };
  }

  private async sendMcpNotify(
    activityId: string,
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const json = JSON.stringify({
      jsonrpc: "2.0",
      method,
      params,
    });
    const payload = { data: Buffer.from(json, "utf8").toString("base64url") };
    await this.activityManager.notify(activityId, payload, {
      expectedSessionId: sessionId,
    });
  }

  private extractHtmlFromReadResult(
    result: unknown,
  ): { text: string; mimeType: string } | null {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return null;
    }
    const contents = (result as Record<string, unknown>).contents;
    if (!Array.isArray(contents) || contents.length === 0) {
      return null;
    }
    for (const item of contents) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const mimeType =
        typeof entry.mimeType === "string" ? entry.mimeType : "text/html";
      if (!isHtmlMimeType(mimeType)) continue;
      if (typeof entry.text === "string") {
        return { text: entry.text, mimeType };
      }
      if (typeof entry.blob === "string") {
        const decoded = Buffer.from(entry.blob, "base64").toString("utf8");
        return { text: decoded, mimeType };
      }
    }
    return null;
  }
}
