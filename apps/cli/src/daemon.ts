import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { HostError, object } from "./host-error.js";
import { protectedPath, secureNew } from "./identity.js";
import { isProcessAlive, killProcessTreeAsync } from "./process-kill.js";
import { resolveWindowsSystemRoot } from "./state-storage-windows.js";
import { extractRequestId, REQUEST_ID_HEADER } from "./daemon-telemetry.js";
import { type DaemonStatusSnapshot } from "./daemon-ui.js";
import { redactText } from "./redaction.js";

const PREVIEW_THUMBNAIL_ROUTE_PREFIX = "/ui/preview/thumbnail/" as const;
const PREVIEW_SNAPSHOT_ROUTE_PREFIX = "/ui/preview/snapshot/" as const;
const STATIC_CONTENT_ROUTE_PREFIX = "/ui/s/" as const;
const MAX_SHUTDOWN_BODY_BYTES = 64 * 1024;

const daemonShutdownAcceptance = new WeakMap<ServerResponse, boolean>();

export function setDaemonShutdownAccepted(
  response: ServerResponse,
  accepted: boolean,
): void {
  daemonShutdownAcceptance.set(response, accepted);
}

class ShutdownBodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Daemon shutdown request body exceeds ${String(maxBytes)} bytes.`);
    this.name = "ShutdownBodyTooLargeError";
  }
}

function readBoundedBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<string> {
  const rawLength = request.headers["content-length"];
  const declaredLength =
    typeof rawLength === "string" ? Number.parseInt(rawLength, 10) : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    request.resume();
    return Promise.reject(new ShutdownBodyTooLargeError(maxBytes));
  }
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    request.on("data", (rawChunk: Buffer | string) => {
      if (settled) return;
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        request.resume();
        rejectBody(new ShutdownBodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", (error) => {
      if (settled) return;
      settled = true;
      rejectBody(error);
    });
  });
}
import {
  privateDirectory,
  readPrivate,
  withPrivateLock,
  writePrivate,
} from "./swarm-files.js";

function nodeError(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { code?: unknown }).code === code
  );
}

async function ensureStateDirectory(stateDir: string): Promise<string> {
  const resolvedDir = resolve(stateDir);
  try {
    await lstat(resolvedDir);
  } catch (cause) {
    if (!nodeError(cause, "ENOENT")) throw cause;
    await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    await secureNew(resolvedDir, true);
  }
  return resolvedDir;
}

interface Endpoint {
  pid: number;
  port: number;
  token: string;
}

export interface DaemonEndpointInfo {
  pid: number;
  port: number;
  url: string;
  stateDir: string;
}

export interface DaemonClientEndpointInfo extends DaemonEndpointInfo {
  token: string;
}

export type DaemonApiHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean> | boolean;

export interface DaemonShutdownGateResult {
  readonly accepted: boolean;
  readonly statusCode?: number;
  readonly payload?: unknown;
}

export interface ServeDaemonOptions {
  port?: number;
  status?: () => DaemonStatusSnapshot;
  onListen?: (info: { port: number; url: string }) => void;
  onEndpoint?: (info: DaemonClientEndpointInfo) => void;
  publishEndpoint?: boolean;
  apiHandler?: DaemonApiHandler & {
    readonly handlesDaemonShutdown?: boolean;
    readonly beforeIdleShutdown?: () => Promise<boolean> | boolean;
  };
  mcpHandler?: DaemonApiHandler;
  browserHostHandler?: DaemonApiHandler;
  previewAssetsHandler?: DaemonApiHandler;
  beforeShutdown?: (options: {
    readonly force: boolean;
  }) => Promise<DaemonShutdownGateResult> | DaemonShutdownGateResult;
  onShutdown?: () => void;
  hasActiveWork?: () => boolean;
  env?: NodeJS.ProcessEnv;
}

export interface DaemonSignalBlockingSession {
  readonly sessionId: string;
  readonly outcome?: string;
  readonly appCode?: string | null;
  readonly appReason?: string | null;
}

export interface DaemonSignalShutdownGateResult {
  readonly accepted: boolean;
  readonly rejectedSessions?: readonly DaemonSignalBlockingSession[];
  readonly timedOutSessions?: readonly DaemonSignalBlockingSession[];
}

export interface DaemonSignalShutdownControllerOptions {
  readonly requestShutdown: (options: {
    readonly force: boolean;
  }) =>
    Promise<DaemonSignalShutdownGateResult> | DaemonSignalShutdownGateResult;
  readonly onAccepted: () => void;
  readonly onForce: () => void;
  readonly onDiagnostic?: (text: string) => void;
}

/**
 * Coordinates SIGINT/SIGTERM for the foreground daemon so the first signal runs
 * the graceful shutdown rejection gate and a second signal forces termination.
 */
export function createDaemonSignalShutdownHandler(
  options: DaemonSignalShutdownControllerOptions,
): (signalName: "SIGINT" | "SIGTERM") => void {
  let state: "idle" | "negotiating" | "rejected" | "stopping" = "idle";
  return (signalName: "SIGINT" | "SIGTERM") => {
    if (state === "stopping") return;
    if (state === "negotiating" || state === "rejected") {
      state = "stopping";
      options.onDiagnostic?.(
        `Received second ${signalName}; forcing daemon shutdown.`,
      );
      options.onForce();
      return;
    }
    state = "negotiating";
    void Promise.resolve(options.requestShutdown({ force: false }))
      .then((result) => {
        if (state !== "negotiating") return;
        if (result.accepted) {
          state = "stopping";
          options.onAccepted();
          return;
        }
        state = "rejected";
        const blocking = [
          ...(result.rejectedSessions ?? []),
          ...(result.timedOutSessions ?? []),
        ];
        const summary =
          blocking.length > 0
            ? blocking
                .map(
                  (item) =>
                    `${item.sessionId} (${item.appCode ?? item.outcome ?? "rejected"}: ${item.appReason ?? "no reason"})`,
                )
                .join("; ")
            : "active session(s) rejected graceful shutdown";
        options.onDiagnostic?.(
          `Daemon shutdown deferred on ${signalName}: ${summary}. Resolve active sessions or press Ctrl-C / send ${signalName} again to force shutdown.`,
        );
      })
      .catch((cause: unknown) => {
        if (state !== "negotiating") return;
        state = "rejected";
        options.onDiagnostic?.(
          `Daemon graceful shutdown check failed on ${signalName}: ${cause instanceof Error ? cause.message : String(cause)}. Send ${signalName} again to force shutdown.`,
        );
      });
  };
}

function bearerMatches(
  header: string | undefined,
  expectedToken: string,
): boolean {
  if (!header) return false;
  const expected = `Bearer ${expectedToken}`;
  const a = Buffer.from(header, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseIdleTimeoutMs(env: NodeJS.ProcessEnv): number | null {
  const raw = env.IPAB_DAEMON_IDLE_TIMEOUT_MS?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function allowedLoopbackHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const normalized = host.toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`
  );
}

function allowedLoopbackOrigin(
  origin: string | undefined,
  port: number,
): boolean {
  if (origin === undefined) return true;
  const normalized = origin.toLowerCase();
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}`
  );
}

export function sameStateDir(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  if (a === b) return true;
  if (process.platform !== "win32") return false;
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const canonical = (target: string): string => {
    try {
      return realpathSync.native(target);
    } catch {
      return target;
    }
  };
  return canonical(a).toLowerCase() === canonical(b).toLowerCase();
}

export const MAX_DAEMON_LOG_BYTES = 5 * 1024 * 1024;

export async function rotateDaemonLogIfOversized(
  logfile: string,
  maxBytes = MAX_DAEMON_LOG_BYTES,
): Promise<boolean> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return false;
  let stat;
  try {
    stat = await lstat(logfile);
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return false;
    throw cause;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < maxBytes) {
    return false;
  }
  const rotated = `${logfile}.1`;
  try {
    await rename(logfile, rotated);
    return true;
  } catch (cause) {
    if (
      process.platform === "win32" &&
      (nodeError(cause, "EPERM") || nodeError(cause, "EBUSY"))
    ) {
      return false;
    }
    throw cause;
  }
}

export const DAEMON_READINESS_TIMEOUT_MS = 30_000;
export const DAEMON_READINESS_POLL_INTERVAL_MS = 100;
export const DAEMON_LAUNCH_LOCK_ATTEMPTS = 600;

export type DaemonProbeFailureCategory =
  | "endpoint_missing"
  | "health_unreachable"
  | "health_unauthorized"
  | "health_http_error"
  | "health_invalid_json"
  | "health_identity_mismatch";

export interface DaemonProbeOutcome {
  readonly endpoint: DaemonClientEndpointInfo | null;
  readonly category?: DaemonProbeFailureCategory;
  readonly statusCode?: number;
}

export class DaemonReadinessTimeoutError extends HostError {
  readonly elapsedMs: number;
  readonly lastProbeCategory: DaemonProbeFailureCategory;
  readonly lastStatusCode: number | undefined;

  constructor(
    elapsedMs: number,
    lastProbeCategory: DaemonProbeFailureCategory,
    lastStatusCode?: number,
  ) {
    super("Timed out waiting for daemon readiness.");
    this.name = "DaemonReadinessTimeoutError";
    this.elapsedMs = elapsedMs;
    this.lastProbeCategory = lastProbeCategory;
    this.lastStatusCode = lastStatusCode;
  }
}

export interface WaitForDaemonReadinessOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  probe: () => Promise<DaemonProbeOutcome>;
  checkLaunch?: () => void;
  onProbeFailure?: (
    category: DaemonProbeFailureCategory,
    statusCode?: number,
  ) => void;
}

export interface WaitForDaemonReadinessResult {
  readonly endpoint: DaemonClientEndpointInfo;
  readonly elapsedMs: number;
}

export async function waitForDaemonReadiness(
  options: WaitForDaemonReadinessOptions,
): Promise<WaitForDaemonReadinessResult> {
  const timeoutMs = options.timeoutMs ?? DAEMON_READINESS_TIMEOUT_MS;
  const pollIntervalMs =
    options.pollIntervalMs ?? DAEMON_READINESS_POLL_INTERVAL_MS;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  let lastCategory: DaemonProbeFailureCategory = "endpoint_missing";
  let lastStatusCode: number | undefined;

  const runProbe = async (): Promise<DaemonClientEndpointInfo | null> => {
    const outcome = await options.probe();
    if (outcome.endpoint) return outcome.endpoint;
    if (outcome.category) {
      lastCategory = outcome.category;
      lastStatusCode = outcome.statusCode;
      options.onProbeFailure?.(outcome.category, outcome.statusCode);
    }
    return null;
  };

  for (;;) {
    const live = await runProbe();
    if (live) {
      return {
        endpoint: live,
        elapsedMs: Math.max(0, Math.round(now() - startedAt)),
      };
    }
    options.checkLaunch?.();
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollIntervalMs, remaining));
  }

  const elapsedMs = Math.max(0, Math.round(now() - startedAt));
  throw new DaemonReadinessTimeoutError(
    elapsedMs,
    lastCategory,
    lastStatusCode,
  );
}

export async function probeDaemonClientEndpoint(
  stateDir: string,
): Promise<DaemonProbeOutcome> {
  let raw: unknown;
  try {
    raw = await readPrivate<unknown>(
      join(stateDir, "swarm-daemon"),
      "endpoint.json",
    );
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) {
      return { endpoint: null, category: "endpoint_missing" };
    }
    throw cause;
  }
  if (raw === undefined) {
    return { endpoint: null, category: "endpoint_missing" };
  }
  const endpoint = object(raw, "daemon endpoint");
  if (
    !Number.isSafeInteger(endpoint.pid) ||
    Number(endpoint.pid) < 1 ||
    !Number.isSafeInteger(endpoint.port) ||
    Number(endpoint.port) < 1 ||
    Number(endpoint.port) > 65535 ||
    typeof endpoint.token !== "string" ||
    !/^[a-f0-9]{64}$/.test(endpoint.token)
  )
    throw new HostError(
      "Invalid daemon endpoint; inspect the protected swarm-daemon/endpoint.json before retrying.",
    );
  const resolvedDir = resolve(stateDir);
  const pid = Number(endpoint.pid);
  const port = Number(endpoint.port);
  const token = endpoint.token;
  let response: { status: number; body: string };
  try {
    response = await new Promise<{ status: number; body: string }>(
      (accept, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/health",
            method: "GET",
            headers: {
              host: `127.0.0.1:${port}`,
              authorization: `Bearer ${token}`,
            },
            timeout: 750,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              accept({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
            res.on("error", reject);
          },
        );
        req.on("timeout", () => {
          req.destroy(new Error("Health check timed out."));
        });
        req.on("error", reject);
        req.end();
      },
    );
  } catch {
    return { endpoint: null, category: "health_unreachable" };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      endpoint: null,
      category: "health_unauthorized",
      statusCode: response.status,
    };
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      endpoint: null,
      category: "health_http_error",
      statusCode: response.status,
    };
  }
  let health: unknown;
  try {
    health = JSON.parse(response.body);
  } catch {
    return { endpoint: null, category: "health_invalid_json" };
  }
  if (typeof health !== "object" || health === null || Array.isArray(health)) {
    return { endpoint: null, category: "health_invalid_json" };
  }
  const record = health as Record<string, unknown>;
  if (
    record.pid !== pid ||
    typeof record.stateDir !== "string" ||
    !sameStateDir(record.stateDir, resolvedDir)
  ) {
    return { endpoint: null, category: "health_identity_mismatch" };
  }
  if (record.api !== "v1")
    throw new HostError(
      `An older IPAB daemon (pid ${pid}) is running for this state directory without the v1 loopback API. Stop or restart the daemon and retry.`,
      1,
      "DAEMON_VERSION_MISMATCH",
      "daemon",
    );
  return {
    endpoint: {
      pid,
      port,
      url: `http://127.0.0.1:${port}/`,
      stateDir: resolvedDir,
      token,
    },
  };
}

export async function daemonClientEndpoint(
  stateDir: string,
): Promise<DaemonClientEndpointInfo | null> {
  return (await probeDaemonClientEndpoint(stateDir)).endpoint;
}

export async function daemonEndpoint(
  stateDir: string,
): Promise<DaemonEndpointInfo | null> {
  const client = await daemonClientEndpoint(stateDir);
  if (!client) return null;
  return {
    pid: client.pid,
    port: client.port,
    url: client.url,
    stateDir: client.stateDir,
  };
}

export async function daemonResponsive(stateDir: string): Promise<boolean> {
  return (await daemonEndpoint(stateDir)) !== null;
}

function spawnBrowserOpener(url: string): void {
  const [command, args]: [string, string[]] =
    process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, {
      detached: true,
      windowsHide: true,
      shell: false,
      stdio: "ignore",
    });
    if (typeof child.on === "function") {
      child.on("error", () => {
        // Degrade gracefully when the OS opener (e.g. xdg-open on headless Linux/WSL) is unavailable.
      });
    }
    child.unref();
  } catch {
    // Ignore synchronous spawn failures when launching a best-effort browser window.
  }
}

export function openLoopbackUrl(url: string): void {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url))
    throw new HostError("Refusing to open a non-loopback daemon status URL.");
  spawnBrowserOpener(url);
}

export function isCanonicalWebAppRootUrl(url: string): boolean {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/.exec(url);
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

export function openWebAppUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly excludePort?: number | null },
): void {
  if (!isCanonicalWebAppRootUrl(url)) {
    throw new HostError("Refusing to open a non-loopback Web App root URL.");
  }
  if (
    typeof options?.excludePort === "number" &&
    options.excludePort > 0 &&
    url === `http://127.0.0.1:${String(options.excludePort)}/`
  ) {
    throw new HostError(
      "Refusing to open a Web App URL targeting the daemon port.",
    );
  }
  if (env.IPAB_NO_OPEN_BROWSER === "1" || env.VITEST === "true") {
    return;
  }
  spawnBrowserOpener(url);
}

export function openBrowserSessionUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (
    !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/ui\/sessions\/[^/?#]+(?:\?token=[a-f0-9]+)?$/.test(
      url,
    )
  ) {
    throw new HostError(
      "Refusing to open a non-loopback daemon browser session URL.",
    );
  }
  if (env.IPAB_NO_OPEN_BROWSER === "1" || env.VITEST === "true") {
    return;
  }
  spawnBrowserOpener(url);
}

// Called only after acquiring the daemon's lifetime lock, before network work.
export async function serveDaemon(
  stateDir: string,
  options: ServeDaemonOptions = {},
): Promise<() => Promise<void>> {
  const requestedPort = options.port ?? 0;
  if (
    !Number.isSafeInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  )
    throw new HostError("Daemon UI port must be an integer from 0 to 65535.");
  const publishEndpoint = options.publishEndpoint !== false;
  const resolvedDir = publishEndpoint
    ? await ensureStateDirectory(stateDir)
    : resolve(stateDir);
  const directory = publishEndpoint
    ? await privateDirectory(resolvedDir, "swarm-daemon")
    : undefined;
  const token = randomBytes(32).toString("hex");
  const startedAt = new Date().toISOString();
  let boundPort = 0;

  const defaultSnapshot = (): DaemonStatusSnapshot => ({
    v: 1,
    pid: process.pid,
    stateDir: resolvedDir,
    startedAt,
    updatedAt: new Date().toISOString(),
    uiUrl: `http://127.0.0.1:${boundPort}/`,
    listen: "lan",
    syncInterval: 60,
    swarms: [],
    logs: [],
  });

  const idleTimeoutMs = parseIdleTimeoutMs(options.env ?? process.env);
  let activeRequests = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  let shuttingDown = false;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const scheduleIdleShutdown = () => {
    clearIdleTimer();
    if (idleTimeoutMs === null || shuttingDown) return;
    if (activeRequests > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (shuttingDown) return;
      if (activeRequests > 0 || options.hasActiveWork?.()) {
        scheduleIdleShutdown();
        return;
      }
      const gateFn = options.beforeShutdown
        ? async () => (await options.beforeShutdown!({ force: false })).accepted
        : options.apiHandler?.beforeIdleShutdown
          ? async () => Boolean(await options.apiHandler!.beforeIdleShutdown!())
          : undefined;
      if (gateFn) {
        void Promise.resolve(gateFn())
          .then((accepted) => {
            if (shuttingDown) return;
            if (!accepted || activeRequests > 0 || options.hasActiveWork?.()) {
              scheduleIdleShutdown();
              return;
            }
            shuttingDown = true;
            options.onShutdown?.();
          })
          .catch(() => {
            if (!shuttingDown) scheduleIdleShutdown();
          });
        return;
      }
      shuttingDown = true;
      options.onShutdown?.();
    }, idleTimeoutMs);
    idleTimer.unref();
  };

  const applyShortTimeout = (
    request: IncomingMessage,
    response: ServerResponse,
  ) => {
    const onTimeout = () => {
      if (!response.headersSent) {
        response
          .writeHead(408, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          })
          .end("Request Timeout");
      } else if (!response.writableEnded) {
        response.destroy();
      }
    };
    request.setTimeout(5000, onTimeout);
    response.setTimeout(5000, onTimeout);
  };

  const server = createServer((request, response) => {
    activeRequests++;
    clearIdleTimer();
    let requestSettled = false;
    const onRequestDone = () => {
      if (requestSettled) return;
      requestSettled = true;
      activeRequests = Math.max(0, activeRequests - 1);
      scheduleIdleShutdown();
    };
    response.once("finish", onRequestDone);
    response.once("close", onRequestDone);

    const requestId = extractRequestId(request.headers) ?? randomUUID();
    request.headers[REQUEST_ID_HEADER] = requestId;
    response.setHeader(REQUEST_ID_HEADER, requestId);

    const pathname = (request.url ?? "").split("?", 1)[0] ?? "";
    if (shuttingDown) {
      response
        .writeHead(503, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        })
        .end(
          JSON.stringify({
            code: "DAEMON_SHUTTING_DOWN",
            message: "IPAB daemon is shutting down; retry shortly.",
            exitCode: 1,
            phase: "daemon",
          }),
        );
      return;
    }
    if (pathname === "/health") {
      applyShortTimeout(request, response);
      if (
        request.method !== "GET" ||
        request.url !== "/health" ||
        !bearerMatches(request.headers.authorization, token)
      ) {
        response.writeHead(403).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.setHeader("cache-control", "no-store");
      response.end(
        JSON.stringify({
          pid: process.pid,
          stateDir: resolvedDir,
          api: "v1",
        }),
      );
      return;
    }

    if (pathname === "/api/status") {
      applyShortTimeout(request, response);
      if (
        !allowedLoopbackHost(request.headers.host, boundPort) ||
        !allowedLoopbackOrigin(request.headers.origin, boundPort)
      ) {
        response
          .writeHead(403, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end("Forbidden: invalid Host or Origin header.");
        return;
      }
      if (!bearerMatches(request.headers.authorization, token)) {
        response
          .writeHead(401, {
            "www-authenticate": 'Bearer realm="ipab-daemon"',
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end(
            JSON.stringify({
              code: "UNAUTHORIZED",
              message: "Unauthorized: valid Bearer token required.",
              exitCode: 1,
              phase: "daemon",
            }),
          );
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        response
          .writeHead(405, {
            allow: "GET, HEAD",
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end("Method Not Allowed: daemon status endpoint is read-only.");
        return;
      }
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("referrer-policy", "no-referrer");
      response.setHeader("x-frame-options", "DENY");
      response.setHeader("content-type", "application/json; charset=utf-8");
      const snapshot = options.status ? options.status() : defaultSnapshot();
      const payload = redactText(JSON.stringify(snapshot), [token], {
        placeholder: "[redacted]",
        redactLongLines: false,
      });
      response.writeHead(200);
      response.end(request.method === "HEAD" ? undefined : payload);
      return;
    }

    const isPreviewAssetPath =
      pathname.startsWith(PREVIEW_THUMBNAIL_ROUTE_PREFIX) ||
      pathname.startsWith(PREVIEW_SNAPSHOT_ROUTE_PREFIX);
    if (
      pathname.startsWith("/ui/sessions/") ||
      pathname.startsWith("/ui/r/") ||
      pathname.startsWith(STATIC_CONTENT_ROUTE_PREFIX) ||
      isPreviewAssetPath
    ) {
      const handler = isPreviewAssetPath
        ? (options.previewAssetsHandler ?? options.browserHostHandler)
        : options.browserHostHandler;
      if (!handler) {
        response
          .writeHead(404, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end("Daemon browser host is not mounted.");
        return;
      }

      void Promise.resolve()
        .then(() => handler(request, response))
        .then((handled) => {
          if (!handled && !response.headersSent) {
            response
              .writeHead(404, {
                "content-type": "text/plain; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              })
              .end("Not Found");
          }
        })
        .catch((cause: unknown) => {
          const text = (cause instanceof Error ? cause.message : String(cause))
            .split(token)
            .join("[redacted]");
          if (!response.headersSent) {
            response
              .writeHead(500, {
                "content-type": "text/plain; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              })
              .end(text);
          } else if (!response.writableEnded) {
            response.end();
          }
        });
      return;
    }

    if (pathname.startsWith("/v1/")) {
      if (
        !allowedLoopbackHost(request.headers.host, boundPort) ||
        !allowedLoopbackOrigin(request.headers.origin, boundPort) ||
        !bearerMatches(request.headers.authorization, token)
      ) {
        response
          .writeHead(403, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end(
            JSON.stringify({
              code: "FORBIDDEN",
              message: "Forbidden: invalid authorization, Host, or Origin.",
              exitCode: 1,
              phase: "daemon",
            }),
          );
        return;
      }

      if (pathname === "/v1/daemon/shutdown") {
        if (request.method !== "POST") {
          response
            .writeHead(405, {
              allow: "POST",
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            })
            .end(
              JSON.stringify({
                code: "METHOD_NOT_ALLOWED",
                message: "Method Not Allowed: expected POST.",
                exitCode: 1,
                phase: "daemon",
              }),
            );
          return;
        }
        if (options.beforeShutdown) {
          void (async () => {
            let rawBodyText: string;
            try {
              rawBodyText = await readBoundedBody(
                request,
                MAX_SHUTDOWN_BODY_BYTES,
              );
            } catch (cause) {
              if (cause instanceof ShutdownBodyTooLargeError) {
                response
                  .writeHead(413, {
                    "content-type": "application/json; charset=utf-8",
                    "cache-control": "no-store",
                    "x-content-type-options": "nosniff",
                  })
                  .end(
                    JSON.stringify({
                      code: "PAYLOAD_TOO_LARGE",
                      message: cause.message,
                      exitCode: 1,
                      phase: "daemon",
                    }),
                  );
                return;
              }
              throw cause;
            }
            let force = false;
            const rawBody = rawBodyText.trim();
            if (rawBody.length > 0) {
              try {
                const parsed = JSON.parse(rawBody) as {
                  force?: unknown;
                } | null;
                force = parsed?.force === true;
              } catch {
                // Ignore malformed optional body.
              }
            }
            const gate = await options.beforeShutdown!({ force });
            if (!gate.accepted) {
              response
                .writeHead(gate.statusCode ?? 409, {
                  "content-type": "application/json; charset=utf-8",
                  "cache-control": "no-store",
                  "x-content-type-options": "nosniff",
                })
                .end(
                  JSON.stringify(
                    gate.payload ?? {
                      code: "DAEMON_SHUTDOWN_REJECTED",
                      message: "Daemon shutdown rejected by active sessions.",
                      exitCode: 1,
                      phase: "daemon",
                    },
                  ),
                );
              return;
            }
            shuttingDown = true;
            clearIdleTimer();
            response.writeHead(200, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            });
            response.end(JSON.stringify({ ok: true }), () => {
              options.onShutdown?.();
            });
          })().catch((cause: unknown) => {
            const text = (
              cause instanceof Error ? cause.message : String(cause)
            )
              .split(token)
              .join("[redacted]");
            if (!response.headersSent) {
              response
                .writeHead(500, {
                  "content-type": "application/json; charset=utf-8",
                  "cache-control": "no-store",
                  "x-content-type-options": "nosniff",
                })
                .end(
                  JSON.stringify({
                    code: "DAEMON_ERROR",
                    message: text,
                    exitCode: 1,
                    phase: "daemon",
                  }),
                );
            } else if (!response.writableEnded) {
              response.end();
            }
          });
          return;
        }
        if (options.apiHandler?.handlesDaemonShutdown === true) {
          void Promise.resolve()
            .then(() => options.apiHandler!(request, response))
            .then((handled) => {
              if (handled) {
                const triggerIfAccepted = () => {
                  const explicitOutcome =
                    daemonShutdownAcceptance.get(response);
                  daemonShutdownAcceptance.delete(response);
                  const contentType = String(
                    response.getHeader("content-type") ?? "",
                  ).toLowerCase();
                  const accepted =
                    explicitOutcome !== undefined
                      ? explicitOutcome
                      : response.statusCode >= 200 &&
                        response.statusCode < 300 &&
                        !contentType.includes("application/x-ndjson");
                  if (accepted) {
                    shuttingDown = true;
                    clearIdleTimer();
                    options.onShutdown?.();
                  }
                };
                if (response.writableEnded || response.writableFinished) {
                  triggerIfAccepted();
                } else {
                  response.once("finish", triggerIfAccepted);
                }
                return;
              }
              shuttingDown = true;
              clearIdleTimer();
              response.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              });
              response.end(JSON.stringify({ ok: true }), () => {
                options.onShutdown?.();
              });
            })
            .catch((cause: unknown) => {
              const text = (
                cause instanceof Error ? cause.message : String(cause)
              )
                .split(token)
                .join("[redacted]");
              if (!response.headersSent) {
                response
                  .writeHead(500, {
                    "content-type": "application/json; charset=utf-8",
                    "cache-control": "no-store",
                    "x-content-type-options": "nosniff",
                  })
                  .end(
                    JSON.stringify({
                      code: "DAEMON_ERROR",
                      message: text,
                      exitCode: 1,
                      phase: "daemon",
                    }),
                  );
              } else if (!response.writableEnded) {
                response.end();
              }
            });
          return;
        }
        shuttingDown = true;
        clearIdleTimer();
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify({ ok: true }), () => {
          options.onShutdown?.();
        });
        return;
      }

      if (!options.apiHandler) {
        response
          .writeHead(404, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end(
            JSON.stringify({
              code: "NOT_FOUND",
              message: "Daemon API handler is not mounted.",
              exitCode: 1,
              phase: "daemon",
            }),
          );
        return;
      }

      void Promise.resolve()
        .then(() => options.apiHandler!(request, response))
        .then((handled) => {
          if (!handled && !response.headersSent) {
            response
              .writeHead(404, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              })
              .end(
                JSON.stringify({
                  code: "NOT_FOUND",
                  message: `Unknown daemon API endpoint: ${request.method ?? "GET"} ${pathname}`,
                  exitCode: 1,
                  phase: "daemon",
                }),
              );
          }
        })
        .catch((cause: unknown) => {
          const text = (cause instanceof Error ? cause.message : String(cause))
            .split(token)
            .join("[redacted]");
          if (!response.headersSent) {
            response
              .writeHead(500, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              })
              .end(
                JSON.stringify({
                  code: "DAEMON_ERROR",
                  message: text,
                  exitCode: 1,
                  phase: "daemon",
                }),
              );
          } else if (!response.writableEnded) {
            response.end();
          }
        });
      return;
    }

    if (pathname === "/mcp") {
      if (
        !allowedLoopbackHost(request.headers.host, boundPort) ||
        !allowedLoopbackOrigin(request.headers.origin, boundPort) ||
        !bearerMatches(request.headers.authorization, token)
      ) {
        response
          .writeHead(403, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "Forbidden: invalid authorization, Host, or Origin.",
              },
              id: null,
            }),
          );
        return;
      }

      if (!options.mcpHandler) {
        response
          .writeHead(404, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "Daemon MCP handler is not mounted.",
              },
              id: null,
            }),
          );
        return;
      }

      void Promise.resolve()
        .then(() => options.mcpHandler!(request, response))
        .catch((cause: unknown) => {
          const text = (cause instanceof Error ? cause.message : String(cause))
            .split(token)
            .join("[redacted]");
          if (!response.headersSent) {
            response
              .writeHead(500, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              })
              .end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  error: {
                    code: -32603,
                    message: text,
                  },
                  id: null,
                }),
              );
          } else if (!response.writableEnded) {
            response.end();
          }
        });
      return;
    }

    response.writeHead(403).end();
  });
  server.requestTimeout = 0;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 128;
  const close = () =>
    new Promise<void>((accept, reject) => {
      clearIdleTimer();
      server.close((error) => {
        if (error) reject(error);
        else accept();
      });
      server.closeAllConnections();
    });
  try {
    await new Promise<void>((accept, reject) => {
      server.once("error", (cause) => {
        if (requestedPort !== 0 && nodeError(cause, "EADDRINUSE")) {
          reject(
            new HostError(
              `Daemon UI port ${requestedPort} on 127.0.0.1 is already in use; change daemon.uiPort / IPAB_DAEMON_UI_PORT or set it to 0 for automatic selection.`,
            ),
          );
          return;
        }
        reject(cause);
      });
      server.listen(requestedPort, "127.0.0.1", () => {
        server.removeAllListeners("error");
        accept();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new HostError(
        "Daemon did not bind its loopback readiness endpoint.",
      );
    boundPort = address.port;
    const url = `http://127.0.0.1:${boundPort}/`;
    const endpoint: Endpoint = {
      pid: process.pid,
      port: boundPort,
      token,
    };
    if (directory) {
      await writePrivate(directory, "endpoint.json", endpoint);
    }
    scheduleIdleShutdown();
    options.onEndpoint?.({
      pid: endpoint.pid,
      port: boundPort,
      url,
      stateDir: resolvedDir,
      token,
    });
    options.onListen?.({
      port: boundPort,
      url,
    });
  } catch (cause) {
    if (server.listening) await close();
    throw cause;
  }
  const closeReadiness: (() => Promise<void>) & {
    beginShutdown?: () => void;
  } = async () => {
    shuttingDown = true;
    clearIdleTimer();
    try {
      if (directory) {
        await unlink(join(directory, "endpoint.json")).catch(
          (cause: unknown) => {
            if (!nodeError(cause, "ENOENT")) throw cause;
          },
        );
      }
    } finally {
      await close();
    }
  };
  closeReadiness.beginShutdown = () => {
    shuttingDown = true;
    clearIdleTimer();
  };
  return closeReadiness;
}

async function readDaemonLogTail(
  logfile: string,
  maxLines = 10,
  maxBytes = 16 * 1024,
): Promise<string> {
  try {
    const content = await readFile(logfile, "utf8");
    const slice =
      content.length > maxBytes ? content.slice(-maxBytes) : content;
    const lines = slice
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

function quoteWin32Arg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/u.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

const WINDOWS_NULL_PROFILE = "\\\\.\\NUL";

const STRIPPED_WINDOWS_PS_ENV_KEYS = new Set([
  "psmodulepath",
  "home",
  "userprofile",
  "appdata",
  "localappdata",
]);

function tryLaunchDetachedWindowsDaemon(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logfile: string,
): number | undefined {
  const systemRootEntry = Object.entries(env).find(([key]) => {
    const lower = key.toLowerCase();
    return lower === "systemroot" || lower === "windir";
  })?.[1];
  const systemRoot = systemRootEntry
    ? resolveWindowsSystemRoot({ SystemRoot: systemRootEntry })
    : resolveWindowsSystemRoot(process.env);
  const powershellPath = join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (!existsSync(powershellPath)) return undefined;
  const commandLine = [executable, ...args].map(quoteWin32Arg).join(" ");
  const childEnvEntries = new Map<string, [string, string]>();
  const mergedEnv: NodeJS.ProcessEnv = {
    ...env,
    IPAB_DAEMON_LOG_FILE: logfile,
  };
  for (const [key, value] of Object.entries(mergedEnv)) {
    if (!key || key.startsWith("=") || value === undefined) continue;
    childEnvEntries.set(key.toLowerCase(), [key, value]);
  }
  const encodeLine = (text: string) =>
    Buffer.from(text, "utf8").toString("base64");
  const stdinPayload =
    [
      encodeLine(commandLine),
      encodeLine(cwd),
      ...[...childEnvEntries.values()].map(([key, value]) =>
        encodeLine(`${key}=${value}`),
      ),
    ].join("\n") + "\n";
  const psEnv: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(env).filter(
        ([key]) => !STRIPPED_WINDOWS_PS_ENV_KEYS.has(key.toLowerCase()),
      ),
    ),
    // Redirect profile roots to the Windows null device so libuv does not
    // re-inject USERPROFILE and PowerShell never creates AppData under HOME.
    HOME: WINDOWS_NULL_PROFILE,
    USERPROFILE: WINDOWS_NULL_PROFILE,
    APPDATA: WINDOWS_NULL_PROFILE,
    LOCALAPPDATA: WINDOWS_NULL_PROFILE,
  };
  const launchScript = [
    "$ErrorActionPreference = 'Stop'",
    "$dec = { param($b) [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b.Trim())) }",
    "$cmd = & $dec ([Console]::In.ReadLine())",
    "$cwd = & $dec ([Console]::In.ReadLine())",
    "$envList = [Collections.Generic.List[string]]::new()",
    "while ($null -ne ($line = [Console]::In.ReadLine())) { if ($line.Trim().Length -gt 0) { $envList.Add((& $dec $line)) } }",
    "$startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
    "$startup.ShowWindow = [uint16]0",
    "$startup.CreateFlags = [uint32]8",
    "$startup.EnvironmentVariables = $envList.ToArray()",
    "$res = ([wmiclass]'Win32_Process').Create($cmd, $cwd, $startup)",
    "if ($res.ReturnValue -ne 0 -or -not $res.ProcessId) { exit 1 }",
    "[Console]::Out.WriteLine($res.ProcessId)",
  ].join("\n");
  const result = spawnSync(
    powershellPath,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(launchScript, "utf16le").toString("base64"),
    ],
    {
      cwd: systemRoot,
      env: psEnv,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      input: stdinPayload,
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  if (result.error || result.status !== 0) return undefined;
  const parsedPid = Number.parseInt(result.stdout.trim(), 10);
  return Number.isSafeInteger(parsedPid) && parsedPid > 0
    ? parsedPid
    : undefined;
}

export interface EnsureDaemonOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  launchLockAttempts?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  probe?: (stateDir: string) => Promise<DaemonProbeOutcome>;
  launchWindowsDetached?: (
    executable: string,
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    logfile: string,
  ) => number | undefined;
  spawnChild?: typeof spawn;
  isAlive?: (pid: number) => boolean;
  killProcessTree?: typeof killProcessTreeAsync;
  platform?: NodeJS.Platform;
}

function formatProbeCategory(
  category: DaemonProbeFailureCategory,
  statusCode?: number,
): string {
  return statusCode !== undefined
    ? `${category}(${String(statusCode)})`
    : category;
}

async function appendRedactedLaunchDiagnostic(
  logfile: string,
  line: string,
): Promise<void> {
  const safeLine = redactText(line, [], { maxLength: 512 }).replace(
    /[\r\n]+/g,
    " ",
  );
  await appendFile(logfile, `${safeLine}\n`, "utf8").catch(() => {});
}

export async function ensureDaemon(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  diagnostic?: (text: string) => void,
  options: EnsureDaemonOptions = {},
): Promise<void> {
  const probe = options.probe ?? probeDaemonClientEndpoint;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const timeoutMs = options.timeoutMs ?? DAEMON_READINESS_TIMEOUT_MS;
  const pollIntervalMs =
    options.pollIntervalMs ?? DAEMON_READINESS_POLL_INTERVAL_MS;
  const launchLockAttempts =
    options.launchLockAttempts ?? DAEMON_LAUNCH_LOCK_ATTEMPTS;
  const checkAlive = options.isAlive ?? isProcessAlive;
  const killTree = options.killProcessTree ?? killProcessTreeAsync;
  const platform = options.platform ?? process.platform;
  const launchWindows =
    options.launchWindowsDetached ?? tryLaunchDetachedWindowsDaemon;
  const spawnFn = options.spawnChild ?? spawn;

  if ((await probe(stateDir)).endpoint) return;
  const resolvedStateDir = await ensureStateDirectory(stateDir);
  const directory = await privateDirectory(resolvedStateDir, "swarm-daemon");
  const launch = await privateDirectory(directory, "launch");
  await withPrivateLock(
    launch,
    async () => {
      if ((await probe(stateDir)).endpoint) return;
      const logfile = join(directory, "daemon.log");
      await rotateDaemonLogIfOversized(logfile);
      let log;
      let created = false;
      try {
        log = await open(logfile, "ax", 0o600);
        created = true;
      } catch (cause) {
        if (!nodeError(cause, "EEXIST")) throw cause;
        await protectedPath(logfile);
        log = await open(logfile, "a");
      }
      try {
        if (created) await secureNew(logfile, false);
      } catch (cause) {
        await log.close();
        throw cause;
      }
      const daemonArgs = [
        fileURLToPath(new URL("../dist/main.js", import.meta.url)),
        "--state-dir",
        resolve(stateDir),
        "daemon",
        "run",
      ];
      const daemonCwd = fileURLToPath(new URL("..", import.meta.url));
      const windowsDetachedPid =
        platform === "win32"
          ? launchWindows(process.execPath, daemonArgs, daemonCwd, env, logfile)
          : undefined;
      if (windowsDetachedPid !== undefined) {
        await log.close();
        const attemptStartMs = now();
        let lastProbeCategory: DaemonProbeFailureCategory = "endpoint_missing";
        let lastProbeStatus: number | undefined;
        try {
          await waitForDaemonReadiness({
            timeoutMs,
            pollIntervalMs,
            now,
            sleep,
            probe: () => probe(stateDir),
            checkLaunch: () => {
              if (!checkAlive(windowsDetachedPid)) {
                throw new HostError("Daemon exited before readiness.");
              }
            },
            onProbeFailure: (category, statusCode) => {
              lastProbeCategory = category;
              lastProbeStatus = statusCode;
            },
          });
          diagnostic?.(
            `IPAB daemon is running in the background. Log: ${logfile}`,
          );
          return;
        } catch (cause) {
          if (checkAlive(windowsDetachedPid)) {
            await killTree(windowsDetachedPid).catch(() => {});
          }
          const elapsedMs = Math.max(0, Math.round(now() - attemptStartMs));
          const safeCause = redactText(
            cause instanceof Error ? cause.message : String(cause),
            [],
            { maxLength: 512 },
          );
          const launchSummary = `branch=windows-wmi pid=${String(windowsDetachedPid)} elapsedMs=${String(elapsedMs)} lastProbe=${formatProbeCategory(lastProbeCategory, lastProbeStatus)}`;
          await appendRedactedLaunchDiagnostic(
            logfile,
            `[daemon-launch] failed ${launchSummary} reason=${safeCause}`,
          );
          const logTail = redactText(await readDaemonLogTail(logfile, 10), [], {
            maxLength: 4096,
          });
          throw new HostError(
            `Could not start background IPAB daemon. Inspect ${logfile}. ${safeCause} (${launchSummary})${logTail ? `\nRecent daemon.log output:\n${logTail}` : ""}`,
          );
        }
      }
      const child: ChildProcess = spawnFn(process.execPath, daemonArgs, {
        env:
          platform === "win32"
            ? { ...env, IPAB_DAEMON_LOG_FILE: logfile }
            : env,
        cwd: daemonCwd,
        detached: true,
        windowsHide: true,
        shell: false,
        stdio: platform === "win32" ? "ignore" : ["ignore", log.fd, log.fd],
      });
      child.unref();
      let failure: Error | undefined;
      const onError = (error: Error) => {
        failure = error;
      };
      const onExit = (code: number | null) => {
        failure = new HostError(
          `Daemon exited before readiness (exit ${code ?? "signal"}).`,
        );
      };
      child.once("error", onError);
      child.once("exit", onExit);
      const attemptStartMs = now();
      let lastProbeCategory: DaemonProbeFailureCategory = "endpoint_missing";
      let lastProbeStatus: number | undefined;
      let logClosed = false;
      const closeLog = async () => {
        if (!logClosed) {
          logClosed = true;
          await log.close();
        }
      };
      try {
        await waitForDaemonReadiness({
          timeoutMs,
          pollIntervalMs,
          now,
          sleep,
          probe: () => probe(stateDir),
          checkLaunch: () => {
            if (failure) throw failure;
          },
          onProbeFailure: (category, statusCode) => {
            lastProbeCategory = category;
            lastProbeStatus = statusCode;
          },
        });
        diagnostic?.(
          `IPAB daemon is running in the background. Log: ${logfile}`,
        );
        return;
      } catch (cause) {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          if (checkAlive(child.pid)) {
            await killTree(child.pid, child).catch(() => {});
          } else {
            child.kill();
          }
        }
        await closeLog();
        const elapsedMs = Math.max(0, Math.round(now() - attemptStartMs));
        const safeCause = redactText(
          cause instanceof Error ? cause.message : String(cause),
          [],
          { maxLength: 512 },
        );
        const launchSummary = `branch=spawn pid=${child.pid !== undefined ? String(child.pid) : "none"} elapsedMs=${String(elapsedMs)} lastProbe=${formatProbeCategory(lastProbeCategory, lastProbeStatus)}`;
        await appendRedactedLaunchDiagnostic(
          logfile,
          `[daemon-launch] failed ${launchSummary} reason=${safeCause}`,
        );
        const logTail = redactText(await readDaemonLogTail(logfile, 10), [], {
          maxLength: 4096,
        });
        throw new HostError(
          `Could not start background IPAB daemon. Inspect ${logfile}. ${safeCause} (${launchSummary})${logTail ? `\nRecent daemon.log output:\n${logTail}` : ""}`,
        );
      } finally {
        child.removeListener("error", onError);
        child.removeListener("exit", onExit);
        await closeLog();
      }
    },
    undefined,
    launchLockAttempts,
  );
}

export interface DaemonStartResult {
  readonly status: "started" | "already_running";
  readonly pid: number;
  readonly port: number;
  readonly stateDir: string;
}

export async function startDaemon(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  diagnostic?: (text: string) => void,
): Promise<DaemonStartResult> {
  const resolved = resolve(stateDir);
  const existing = await daemonClientEndpoint(resolved);
  if (existing) {
    return {
      status: "already_running",
      pid: existing.pid,
      port: existing.port,
      stateDir: resolved,
    };
  }
  await ensureDaemon(resolved, env, diagnostic);
  const live = await daemonClientEndpoint(resolved);
  if (!live) {
    throw new HostError(
      `Daemon started for ${resolved} but endpoint is not reachable.`,
      1,
      "DAEMON_START_FAILED",
      "daemon",
    );
  }
  return {
    status: "started",
    pid: live.pid,
    port: live.port,
    stateDir: resolved,
  };
}

export interface DaemonStopResult {
  readonly running: false;
  readonly stopped: boolean;
  readonly pid: number | null;
  readonly stateDir: string;
}

export async function stopDaemon(
  stateDir: string,
  options: {
    readonly ignoreNotRunning?: boolean;
    readonly timeoutMs?: number;
    readonly force?: boolean;
  } = {},
): Promise<DaemonStopResult> {
  const resolved = resolve(stateDir);
  const info = await daemonClientEndpoint(resolved);
  if (!info) {
    return {
      running: false,
      stopped: false,
      pid: null,
      stateDir: resolved,
    };
  }
  const baseUrl = info.url.replace(/\/+$/, "");
  const fetchTimeoutMs = Math.max(10_000, options.timeoutMs ?? 10_000);
  const response = await fetch(`${baseUrl}/v1/daemon/shutdown`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${info.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(options.force === true ? { force: true } : {}),
    signal: AbortSignal.timeout(fetchTimeoutMs),
  }).catch((cause: unknown) => {
    if (options.ignoreNotRunning && !isProcessAlive(info.pid)) return null;
    throw new HostError(
      `Failed to request daemon shutdown: ${cause instanceof Error ? cause.message : String(cause)}`,
      1,
      "DAEMON_STOP_FAILED",
      "daemon",
    );
  });
  if (response && !response.ok) {
    const errBody = (await response.json().catch(() => null)) as {
      code?: string;
      message?: string;
      details?: Record<string, unknown>;
      rejectedSessions?: unknown;
      timedOutSessions?: unknown;
    } | null;
    if (
      response.status === 409 &&
      errBody?.code === "DAEMON_SHUTDOWN_REJECTED"
    ) {
      throw new HostError(
        errBody.message ??
          'Daemon shutdown was rejected by active sessions. Resolve them or run "ipab daemon stop --force".',
        1,
        "DAEMON_SHUTDOWN_REJECTED",
        "daemon",
        errBody.details ?? {
          ...(errBody.rejectedSessions !== undefined
            ? { rejectedSessions: errBody.rejectedSessions }
            : {}),
          ...(errBody.timedOutSessions !== undefined
            ? { timedOutSessions: errBody.timedOutSessions }
            : {}),
        },
      );
    }
    throw new HostError(
      errBody?.message ??
        `Daemon rejected shutdown request (HTTP ${String(response.status)}).`,
      1,
      "DAEMON_STOP_FAILED",
      "daemon",
    );
  }
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    const stillAlive = isProcessAlive(info.pid);
    const endpoint = await daemonClientEndpoint(resolved);
    if (!stillAlive && endpoint === null) {
      return {
        running: false,
        stopped: true,
        pid: info.pid,
        stateDir: resolved,
      };
    }
    await delay(100);
  }
  throw new HostError(
    "Timed out waiting for daemon to stop.",
    1,
    "DAEMON_STOP_TIMEOUT",
    "daemon",
  );
}

export type DaemonStatusResult =
  | {
      readonly running: false;
      readonly stateDir: string;
    }
  | {
      readonly running: true;
      readonly pid: number;
      readonly port: number;
      readonly stateDir: string;
      readonly startedAt: string;
      readonly uptimeMs: number;
      readonly activeSessions: number;
      readonly totalSessions: number;
      readonly swarmsCount: number;
    };

export async function daemonStatus(
  stateDir: string,
): Promise<DaemonStatusResult> {
  const resolved = resolve(stateDir);
  const info = await daemonClientEndpoint(resolved);
  if (!info) {
    return { running: false, stateDir: resolved };
  }
  const baseUrl = info.url.replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/v1/daemon/status`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${info.token}`,
    },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new HostError(
      `Failed to fetch daemon status (HTTP ${String(response.status)}).`,
      1,
      "DAEMON_STATUS_FAILED",
      "daemon",
    );
  }
  const body = (await response.json()) as {
    startedAt?: string;
    uptimeMs?: number;
    activeSessions?: number;
    totalSessions?: number;
    swarmsCount?: number;
  };
  return {
    running: true,
    pid: info.pid,
    port: info.port,
    stateDir: resolved,
    startedAt: body.startedAt ?? new Date().toISOString(),
    uptimeMs: body.uptimeMs ?? 0,
    activeSessions: body.activeSessions ?? 0,
    totalSessions: body.totalSessions ?? 0,
    swarmsCount: body.swarmsCount ?? 0,
  };
}
