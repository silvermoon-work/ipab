import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OpenPendingDraftDescriptor } from "./context.js";
import type { DaemonApiHandler } from "./daemon.js";
import { MCP_APPS_PROTOCOL_VERSION } from "./daemon-mcp-shell.js";
import {
  EMBED_SHELL_PROTOCOL,
  EMBED_TOKEN_HEADER_NAME,
} from "./daemon-embed-session.js";
import {
  SessionRegistryError,
  isSessionTerminal,
  type AppViewSpec,
  type SessionRegistry,
  type SessionStateEvent,
  type SessionStatus,
} from "./daemon-session-registry.js";
import type { ReadBundleThumbnailOptions } from "@ipab/bundle";
import {
  handlePreviewSnapshotRequest,
  handlePreviewThumbnailRequest,
  PREVIEW_SNAPSHOT_ROUTE_PREFIX,
  PREVIEW_THUMBNAIL_ROUTE_PREFIX,
  type PreviewThumbnailRegistry,
} from "./daemon-preview-assets.js";
import type { UnixfsNode } from "@ipab/ipfs-store";
import {
  handleStaticAssetRequest,
  STATIC_ASSET_ROUTE_PREFIX,
} from "./daemon-static-assets.js";
import {
  handleStaticContentRequest,
  STATIC_CONTENT_ROUTE_PREFIX,
  type SessionStaticContentRegistry,
} from "./daemon-static-content.js";
import { EMPTY_UNIXFS_DIRECTORY_CID, visibleOutputCid } from "./space-path.js";
import { describeShutdownTimeoutPhase } from "./shutdown-negotiation.js";

export const UI_SESSION_COOKIE_NAME = "ipab_ui_session" as const;
export const UI_RPC_HEADER_NAME = "x-ipab-ui-rpc" as const;
export const DEFAULT_BROWSER_HOST_MAX_RPC_BODY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_BROWSER_HOST_MAX_SSE_CONNECTIONS = 32;

export interface DaemonBrowserHostOptions {
  readonly getPort?: () => number | null;
  readonly maxRpcBodyBytes?: number;
  readonly maxStaticAssetBytes?: number;
  readonly maxSseConnections?: number;
  readonly previewRegistry?: PreviewThumbnailRegistry;
  readonly resolvePreviewCid?: ReadBundleThumbnailOptions["resolveCid"];
  readonly staticContentRegistry?: SessionStaticContentRegistry;
  readonly readStaticContentNode?: (
    path: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<UnixfsNode | null>;
}

export interface BrowserHostPageParams {
  readonly sessionId: string;
  readonly nonce: string;
  readonly viewToken: string;
  readonly mode: string;
  readonly status: SessionStatus;
  readonly target: string | null;
  readonly views: readonly AppViewSpec[];
  readonly activeViewUri: string | null;
  readonly viewFramePaths?: Readonly<Record<string, string | null>>;
  readonly readOnly?: boolean;
  readonly confirmedCid?: string | null;
  readonly dirty?: boolean;
  readonly pendingDraft?: OpenPendingDraftDescriptor | null;
  readonly prefersBorder?: boolean;
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly error?: string | null;
}

function verifyOpaqueToken(
  expected: string | undefined,
  actual: string | null | undefined,
): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isDisallowedCspHostname(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(host) || /^0(?:\.\d{1,3}){3}$/.test(host)) {
    return true;
  }
  if (host.startsWith("[") && host.endsWith("]")) {
    const ipv6 = host.slice(1, -1);
    if (
      ipv6 === "::1" ||
      ipv6 === "::" ||
      ipv6 === "0:0:0:0:0:0:0:1" ||
      ipv6 === "0:0:0:0:0:0:0:0" ||
      /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0|127\.|0\.)/.test(ipv6)
    ) {
      return true;
    }
  }
  return false;
}

function sanitizeCspDomains(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    // eslint-disable-next-line no-control-regex -- Reject control chars, CSP delimiters, and wildcards.
    if (/[\x00-\x1f\x7f\s;,'"`*]/.test(trimmed)) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:") continue;
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      continue;
    }
    if (isDisallowedCspHostname(parsed.hostname)) continue;
    const normalized =
      parsed.pathname === "/"
        ? parsed.origin
        : `${parsed.origin}${parsed.pathname}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

export function buildAppViewCsp(meta: unknown): string {
  const ui = isRecord(meta) && isRecord(meta.ui) ? meta.ui : undefined;
  const csp = ui && isRecord(ui.csp) ? ui.csp : undefined;
  const resourceDomains = sanitizeCspDomains(csp?.resourceDomains);
  const connectDomains = sanitizeCspDomains(csp?.connectDomains);
  const frameDomains = sanitizeCspDomains(csp?.frameDomains);
  const baseUriDomains = sanitizeCspDomains(csp?.baseUriDomains);

  const extraResources =
    resourceDomains.length > 0 ? ` ${resourceDomains.join(" ")}` : "";
  const connectSrc =
    connectDomains.length > 0 ? connectDomains.join(" ") : "'none'";
  const frameSrc = frameDomains.length > 0 ? frameDomains.join(" ") : "'none'";
  const baseUri =
    baseUriDomains.length > 0 ? baseUriDomains.join(" ") : "'none'";

  return (
    `sandbox allow-scripts allow-forms; ` +
    `default-src 'none'; ` +
    `script-src 'unsafe-inline'${extraResources}; ` +
    `style-src 'unsafe-inline'${extraResources}; ` +
    `img-src data: blob:${extraResources}; ` +
    `font-src data:${extraResources}; ` +
    `media-src data: blob:${extraResources}; ` +
    `connect-src ${connectSrc}; ` +
    `frame-src ${frameSrc}; ` +
    `object-src 'none'; ` +
    `base-uri ${baseUri}; ` +
    `form-action 'none'; ` +
    `frame-ancestors 'self'`
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function allowedLoopbackHost(
  host: string | undefined,
  port: number | undefined,
): boolean {
  if (!host || !port || port <= 0) return false;
  const normalized = host.toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`
  );
}

function allowedLoopbackOrigin(
  origin: string | undefined,
  port: number | undefined,
): boolean {
  if (origin === undefined) return true;
  if (!port || port <= 0) return false;
  const normalized = origin.toLowerCase();
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}`
  );
}

function parseCookieHeader(
  header: string | undefined,
): ReadonlyMap<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key) cookies.set(key, value);
  }
  return cookies;
}

function decodeSegment(segment: string): string | null {
  if (!segment) return null;
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function writeText(
  response: ServerResponse,
  statusCode: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): void {
  response
    .writeHead(statusCode, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    })
    .end(body);
}

function writeJson(
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  response
    .writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    })
    .end(JSON.stringify(payload));
}

function readRequestBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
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
        reject(new BodyTooLargeError(maxBytes));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`RPC request body exceeded ${String(maxBytes)} byte limit.`);
    this.name = "BodyTooLargeError";
  }
}

function mapRegistryErrorToJsonRpc(error: unknown): {
  readonly code: number;
  readonly message: string;
  readonly data?: Record<string, unknown>;
} {
  if (error instanceof SessionRegistryError) {
    let code = -32603;
    if (error.code === "TOOL_NOT_FOUND") {
      code = -32601;
    } else if (error.code === "INVALID_ARGUMENTS") {
      code = -32602;
    } else if (
      error.code === "RESOURCE_NOT_FOUND" ||
      error.code === "VIEW_NOT_FOUND"
    ) {
      code = -32002;
    } else if (
      error.code === "SESSION_NOT_CALLABLE" ||
      error.code === "SESSION_CLOSED" ||
      error.code === "SESSION_NOT_FOUND"
    ) {
      code = -32000;
    }
    return {
      code,
      message: error.message,
      data: {
        errorCode: error.code,
        ...(error.details ?? {}),
      },
    };
  }
  return {
    code: -32603,
    message: error instanceof Error ? error.message : String(error),
  };
}

export function renderBrowserHostHtml(params: BrowserHostPageParams): string {
  const encodedId = encodeURIComponent(params.sessionId);
  const rpcUrl = `/ui/sessions/${encodedId}/rpc`;
  const statusUrl = `/ui/sessions/${encodedId}/status`;
  const eventsUrl = `/ui/sessions/${encodedId}/events`;
  const closeUrl = `/ui/sessions/${encodedId}/close`;
  const viewUrl = `/ui/sessions/${encodedId}/view`;
  const frameClass = params.prefersBorder ? "app-frame bordered" : "app-frame";
  const isTerminal =
    isSessionTerminal(params.status) || params.status === "disconnected";
  const displayOutputCid = visibleOutputCid(params.outputCid);
  const initialBannerText = isTerminal
    ? params.status === "disconnected"
      ? "Session connection lost; the App may still be running. Inspect the session before cleanup."
      : params.status === "interrupted"
        ? "Session interrupted; App failure was not confirmed."
        : params.status === "crashed"
          ? `Session ended with error: ${params.error ?? "App process exited unexpectedly."}`
          : displayOutputCid
            ? `Session finished (outputCid: ${displayOutputCid}).`
            : "Session finished."
    : "";
  const activeFramePath = params.activeViewUri
    ? (params.viewFramePaths?.[params.activeViewUri] ?? null)
    : null;
  const initialFrameSrc =
    !isTerminal && params.activeViewUri
      ? (activeFramePath ??
        `${viewUrl}?uri=${encodeURIComponent(params.activeViewUri)}&viewToken=${encodeURIComponent(params.viewToken)}`)
      : "about:blank";

  const initialConfirmedCid = params.confirmedCid ?? null;
  const initialDirty = Boolean(params.dirty);
  const initialPendingDraft = params.pendingDraft ?? null;

  const bootstrap = {
    sessionId: params.sessionId,
    mode: params.mode,
    status: params.status,
    readOnly: Boolean(params.readOnly),
    confirmedCid: initialConfirmedCid,
    dirty: initialDirty,
    pendingDraft: initialPendingDraft,
    rpcUrl,
    statusUrl,
    eventsUrl,
    closeUrl,
    viewUrl,
    viewToken: params.viewToken,
    emptyOutputCid: EMPTY_UNIXFS_DIRECTORY_CID,
    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
    views: params.views.map((v) => {
      const framePath = params.viewFramePaths?.[v.uri] ?? null;
      return {
        uri: v.uri,
        name: v.name,
        ...(v.description ? { description: v.description } : {}),
        ...(framePath ? { framePath } : {}),
      };
    }),
    activeViewUri: params.activeViewUri,
  };

  const viewTabsHtml =
    params.views.length > 1
      ? `<nav class="view-tabs" id="view-tabs" aria-label="Views">${params.views
          .map((view) => {
            const active = view.uri === params.activeViewUri;
            return `<button type="button" class="view-tab${active ? " active" : ""}" data-view-uri="${escapeHtmlAttr(view.uri)}">${escapeHtmlText(view.name || view.uri)}</button>`;
          })
          .join("")}</nav>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>IPAB Session — ${escapeHtmlText(params.sessionId)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --fg: #181a1f;
      --muted: #5b6472;
      --border: #d8dde6;
      --surface: #ffffff;
      --accent: #2563eb;
      --banner-bg: #eef2ff;
      --banner-fg: #1e3a8a;
      --error-bg: #fef2f2;
      --error-fg: #991b1b;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111318;
        --fg: #eef1f6;
        --muted: #98a2b3;
        --border: #2b313d;
        --surface: #181c23;
        --accent: #60a5fa;
        --banner-bg: #1e293b;
        --banner-fg: #bfdbfe;
        --error-bg: #3b1719;
        --error-fg: #fecaca;
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .host-shell {
      display: flex;
      flex-direction: column;
      height: 100%;
      width: 100%;
    }
    .host-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 14px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      font-size: 13px;
    }
    .host-meta {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .host-badge {
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .host-session-id {
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .view-tabs {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .view-tab {
      border: 1px solid var(--border);
      background: transparent;
      color: var(--fg);
      border-radius: 6px;
      padding: 4px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    .view-tab.active {
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 600;
    }
    .status-banner {
      display: none;
      padding: 10px 14px;
      font-size: 13px;
      background: var(--banner-bg);
      color: var(--banner-fg);
      border-bottom: 1px solid var(--border);
    }
    .status-banner.visible { display: block; }
    .status-banner.error {
      background: var(--error-bg);
      color: var(--error-fg);
    }
    .host-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .host-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--muted);
    }
    .host-pill.dirty {
      border-color: #d97706;
      color: #b45309;
      font-weight: 600;
    }
    .host-btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg);
      border-radius: 6px;
      padding: 4px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    .host-btn.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    .host-btn.danger {
      border-color: #dc2626;
      color: #dc2626;
    }
    .host-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .draft-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 14px;
      font-size: 13px;
      background: var(--banner-bg);
      color: var(--banner-fg);
      border-bottom: 1px solid var(--border);
    }
    .draft-banner.visible { display: flex; }
    .draft-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .modal-backdrop {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.45);
      align-items: center;
      justify-content: center;
      z-index: 1000;
    }
    .modal-backdrop.visible { display: flex; }
    .modal-card {
      width: min(440px, calc(100% - 32px));
      background: var(--surface);
      color: var(--fg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.25);
    }
    .modal-card h2 {
      margin: 0 0 8px 0;
      font-size: 16px;
    }
    .modal-card p {
      margin: 0 0 16px 0;
      font-size: 13px;
      color: var(--muted);
      line-height: 1.5;
    }
    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      flex-wrap: wrap;
    }
    .frame-wrap {
      flex: 1 1 auto;
      display: flex;
      min-height: 0;
      padding: 0;
    }
    .app-frame {
      width: 100%;
      height: 100%;
      border: 0;
      background: var(--surface);
    }
    .app-frame.bordered {
      margin: 12px;
      height: calc(100% - 24px);
      width: calc(100% - 24px);
      border: 1px solid var(--border);
      border-radius: 8px;
    }
  </style>
</head>
<body>
  <div class="host-shell">
    <header class="host-bar">
      <div class="host-meta">
        <span class="host-badge">IPAB</span>
        <span class="host-session-id" title="${escapeHtmlAttr(params.sessionId)}">${escapeHtmlText(params.target || params.sessionId)}</span>
      </div>
      ${viewTabsHtml}
      <div class="host-actions">
        <span id="host-dirty" class="host-pill dirty"${initialDirty && !isTerminal ? "" : ' style="display:none"'}>Unsaved</span>
        <span id="host-confirmed-cid" class="host-pill" title="${escapeHtmlAttr(initialConfirmedCid ?? "")}"${initialConfirmedCid ? "" : ' style="display:none"'}>${escapeHtmlText(initialConfirmedCid ? initialConfirmedCid.slice(0, 12) + "..." : "")}</span>
        <span id="host-status" class="host-session-id">${escapeHtmlText(params.status)}</span>
        <button type="button" id="close-session-btn" class="host-btn"${isTerminal ? ' style="display:none"' : ""}>Close Session</button>
      </div>
    </header>
    <div id="draft-banner" class="draft-banner${initialPendingDraft && !isTerminal ? " visible" : ""}" role="region" aria-label="Pending local draft">
      <span id="draft-banner-text">${escapeHtmlText(
        initialPendingDraft
          ? initialPendingDraft.remoteCid !== initialPendingDraft.baseCid
            ? `A local draft from ${initialPendingDraft.updatedAt} is available, and the remote target has changed.`
            : `A local draft from ${initialPendingDraft.updatedAt} is available for this target.`
          : "",
      )}</span>
      <div class="draft-actions">
        ${params.readOnly ? "" : '<button type="button" id="restore-draft-btn" class="host-btn primary">Restore Draft</button>'}
        <button type="button" id="discard-draft-btn" class="host-btn">Discard Draft</button>
      </div>
    </div>
    <div id="status-banner" class="status-banner${isTerminal ? " visible" : ""}${params.status === "crashed" ? " error" : ""}" role="status">${escapeHtmlText(initialBannerText)}</div>
    <main class="frame-wrap">
      <iframe id="app-frame" class="${frameClass}" sandbox="allow-scripts allow-forms" src="${escapeHtmlAttr(initialFrameSrc)}"></iframe>
    </main>
  </div>
  <script nonce="${escapeHtmlAttr(params.nonce)}">
    (function () {
      const config = ${serializeForInlineScript(bootstrap)};

      // Strip ?token= from the browser address bar immediately on load.
      try {
        const current = new URL(window.location.href);
        if (current.searchParams.has("token")) {
          current.searchParams.delete("token");
          const clean = current.pathname + (current.searchParams.toString() ? "?" + current.searchParams.toString() : "") + current.hash;
          window.history.replaceState(null, "", clean);
        }
      } catch (_err) {
        // Ignore history restrictions.
      }

      const frame = document.getElementById("app-frame");
      const statusEl = document.getElementById("host-status");
      const dirtyEl = document.getElementById("host-dirty");
      const confirmedCidEl = document.getElementById("host-confirmed-cid");
      const closeBtn = document.getElementById("close-session-btn");
      const draftBannerEl = document.getElementById("draft-banner");
      const draftBannerTextEl = document.getElementById("draft-banner-text");
      const restoreDraftBtn = document.getElementById("restore-draft-btn");
      const discardDraftBtn = document.getElementById("discard-draft-btn");
      const bannerEl = document.getElementById("status-banner");
      const tabsEl = document.getElementById("view-tabs");
      let currentStatus = config.status;
      let currentDirty = Boolean(config.dirty);
      let currentConfirmedCid = config.confirmedCid || null;
      let currentPendingDraft = config.pendingDraft || null;
      let closingInFlight = false;
      let rpcSeq = 1;
      let pollTimer = null;
      let eventSource = null;
      let lastEventSeq = -1;
      const pendingToolCalls = new Set();

      function isTerminalState(st) {
        return st === "finished" || st === "crashed" || st === "interrupted" || st === "disconnected";
      }

      function syncHeaderState() {
        const terminal = isTerminalState(currentStatus);
        if (dirtyEl) {
          dirtyEl.style.display = currentDirty && !terminal ? "" : "none";
        }
        if (confirmedCidEl) {
          if (currentConfirmedCid) {
            confirmedCidEl.textContent = currentConfirmedCid.slice(0, 12) + "...";
            confirmedCidEl.title = currentConfirmedCid;
            confirmedCidEl.style.display = "";
          } else {
            confirmedCidEl.style.display = "none";
          }
        }
        if (closeBtn) {
          closeBtn.style.display = terminal ? "none" : "";
          closeBtn.disabled = closingInFlight;
        }
        if (draftBannerEl) {
          if (currentPendingDraft && !terminal) {
            if (draftBannerTextEl) {
              draftBannerTextEl.textContent =
                currentPendingDraft.remoteCid !== currentPendingDraft.baseCid
                  ? "A local draft from " + currentPendingDraft.updatedAt + " is available, and the remote target has changed."
                  : "A local draft from " + currentPendingDraft.updatedAt + " is available for this target.";
            }
            draftBannerEl.classList.add("visible");
          } else {
            draftBannerEl.classList.remove("visible");
          }
        }
      }

      function closeEventSource() {
        if (eventSource) {
          try { eventSource.close(); } catch (_err) {}
          eventSource = null;
        }
      }

      function detectTheme() {
        return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
      }

      function showBanner(text, isError) {
        if (!bannerEl) return;
        bannerEl.textContent = text;
        bannerEl.classList.add("visible");
        bannerEl.classList.toggle("error", Boolean(isError));
      }

      function handleTerminalStatus(payload) {
        currentStatus = payload.status;
        currentDirty = false;
        currentPendingDraft = null;
        if (statusEl) statusEl.textContent = payload.status;
        syncHeaderState();
        if (payload.status !== "disconnected") closeEventSource();
        if (pollTimer !== null && payload.status !== "disconnected") {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        const appReasonText = payload.negotiation && payload.negotiation.appReason ? payload.negotiation.appReason : "";
        if (payload.status === "disconnected") {
          showBanner("Session connection lost; the App may still be running. Inspect the session before cleanup.", false);
        } else if (payload.status === "interrupted") {
          showBanner("Session interrupted; App failure was not confirmed.", false);
        } else if (payload.status === "crashed") {
          showBanner("Session ended with error: " + (payload.error || "App process exited unexpectedly."), true);
        } else if (payload.outputCid && payload.outputCid !== config.emptyOutputCid) {
          showBanner(
            appReasonText
              ? "Session finished (outputCid: " + payload.outputCid + ") — " + appReasonText + "."
              : "Session finished (outputCid: " + payload.outputCid + ").",
            false,
          );
        } else {
          showBanner(
            appReasonText ? "Session finished — " + appReasonText + "." : "Session finished.",
            false,
          );
        }
      }

      async function performHostClose() {
        if (closingInFlight || isTerminalState(currentStatus)) return;
        closingInFlight = true;
        syncHeaderState();
        try {
          const res = await fetch(config.closeUrl, {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "content-type": "application/json",
              "${UI_RPC_HEADER_NAME}": "1"
            },
            body: "{}"
          });
          const payload = await res.json().catch(function () { return null; });
          if (!res.ok) {
            const neg = payload && payload.negotiation;
            if (payload && payload.outcome === "rejected") {
              showBanner("Application rejected close: " + ((neg && neg.appReason) || payload.error || "Session remains running."), true);
            } else if (payload && payload.outcome === "timed_out") {
              if (neg && neg.timeoutPhase === "run_finalization") {
                showBanner("Process exited; host is still finalizing the run: " + ((neg && neg.appReason) || payload.error || "Refresh status or retry close."), true);
              } else {
                showBanner("Close timed out without force killing: " + ((neg && neg.appReason) || payload.error || "Retry or force kill from System Console."), true);
              }
            } else if (payload && payload.outcome === "exited_abnormally") {
              handleTerminalStatus({
                status: (payload && payload.status) || "crashed",
                error: (payload && payload.error) || "App exited abnormally during shutdown."
              });
            } else {
              showBanner((payload && payload.error) || ("Failed to close session (" + res.status + ")."), true);
            }
            return;
          }
          handleTerminalStatus({
            status: (payload && payload.status) || "finished",
            saved: Boolean(payload && payload.saved),
            outputCid: (payload && payload.outputCid) || null,
            negotiation: (payload && payload.negotiation) || null
          });
        } catch (err) {
          showBanner("Failed to close session: " + (err && err.message ? err.message : String(err)), true);
        } finally {
          closingInFlight = false;
          syncHeaderState();
        }
      }

      if (closeBtn && typeof closeBtn.addEventListener === "function") {
        closeBtn.addEventListener("click", async function () {
          if (closingInFlight || isTerminalState(currentStatus)) return;
          closingInFlight = true;
          syncHeaderState();
          try {
            const results = await Promise.all(pendingToolCalls);
            if (results.some(function (rpc) {
              return rpc && (rpc.error || (rpc.result && rpc.result.isError));
            })) {
              showBanner("A pending App operation failed. Resolve the error before closing.", true);
              return;
            }
          } catch (err) {
            showBanner("Failed to finish pending App operations: " + (err && err.message ? err.message : String(err)), true);
            return;
          } finally {
            closingInFlight = false;
            syncHeaderState();
          }
          await performHostClose();
        });
      }

      if (restoreDraftBtn && typeof restoreDraftBtn.addEventListener === "function") {
        restoreDraftBtn.addEventListener("click", async function () {
          restoreDraftBtn.disabled = true;
          try {
            const rpcRes = await callDaemonRpc("host-restore-draft-" + String(rpcSeq++), "tools/call", {
              name: "restore_draft",
              arguments: {}
            });
            if (rpcRes && !rpcRes.error && !(rpcRes.result && rpcRes.result.isError)) {
              currentPendingDraft = null;
              currentDirty = true;
              syncHeaderState();
            } else {
              showBanner("Failed to restore local draft.", true);
            }
          } finally {
            restoreDraftBtn.disabled = false;
          }
        });
      }

      if (discardDraftBtn && typeof discardDraftBtn.addEventListener === "function") {
        discardDraftBtn.addEventListener("click", async function () {
          discardDraftBtn.disabled = true;
          try {
            const rpcRes = await callDaemonRpc("host-discard-draft-" + String(rpcSeq++), "tools/call", {
              name: "discard_draft",
              arguments: {}
            });
            if (rpcRes && !rpcRes.error && !(rpcRes.result && rpcRes.result.isError)) {
              currentPendingDraft = null;
              syncHeaderState();
            } else {
              showBanner("Failed to discard local draft.", true);
            }
          } finally {
            discardDraftBtn.disabled = false;
          }
        });
      }

      function postToFrame(message) {
        if (frame && frame.contentWindow) {
          frame.contentWindow.postMessage(message, "*");
        }
      }

      async function callDaemonRpc(id, method, params) {
        const res = await fetch(config.rpcUrl, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "content-type": "application/json",
            "${UI_RPC_HEADER_NAME}": "1"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: id,
            method: method,
            params: params || {}
          })
        });
        let payload;
        try {
          payload = await res.json();
        } catch (_err) {
          payload = {
            jsonrpc: "2.0",
            id: id,
            error: {
              code: -32603,
              message: "Invalid response from Daemon Browser Host (" + res.status + ")."
            }
          };
        }
        if (payload && payload.error && payload.error.data && (payload.error.data.errorCode === "SESSION_NOT_CALLABLE" || payload.error.data.errorCode === "SESSION_CLOSED")) {
          void pollStatus();
        }
        return payload;
      }

      window.addEventListener("message", function (event) {
        if (!frame || event.source !== frame.contentWindow) return;
        const data = event.data;
        if (!data || typeof data !== "object" || data.jsonrpc !== "2.0") return;
        const method = data.method;
        if (typeof method !== "string") return;
        const hasId = Object.prototype.hasOwnProperty.call(data, "id") && data.id !== undefined;
        const params = data.params && typeof data.params === "object" ? data.params : {};

        if (!hasId) {
          if (method === "ui/notifications/initialized") {
            if (statusEl && currentStatus === "active") statusEl.textContent = "connected";
            return;
          }
          if (method === "ui/notifications/size-changed" || method === "ui/size-changed") {
            if (typeof params.height === "number" && Number.isFinite(params.height) && params.height > 0) {
              frame.style.minHeight = Math.ceil(params.height) + "px";
            }
            return;
          }
          return;
        }

        const id = data.id;
        if (method === "ui/initialize") {
          if (params.protocolVersion !== config.protocolVersion) {
            postToFrame({
              jsonrpc: "2.0",
              id: id,
              error: {
                code: -32602,
                message: "Unsupported MCP Apps protocolVersion."
              }
            });
            return;
          }
          postToFrame({
            jsonrpc: "2.0",
            id: id,
            result: {
              protocolVersion: config.protocolVersion,
              hostInfo: {
                name: "ipab-browser-host",
                version: "0.1.0"
              },
              hostCapabilities: {
                serverTools: {},
                serverResources: {},
                updateModelContext: {},
                message: {},
                openLinks: {},
                sizeChanged: {},
                embeddedViews: { srcdoc: true }
              },
              hostContext: {
                theme: detectTheme(),
                displayMode: "fullscreen"
              }
            }
          });
          return;
        }

        if (method === "ui/size-changed") {
          if (typeof params.height === "number" && Number.isFinite(params.height) && params.height > 0) {
            frame.style.minHeight = Math.ceil(params.height) + "px";
          }
          postToFrame({ jsonrpc: "2.0", id: id, result: {} });
          return;
        }

        if (method === "ui/update-model-context") {
          void callDaemonRpc(id, "ui/update-model-context", params).then(
            function (rpcRes) { postToFrame(rpcRes); },
            function () { postToFrame({ jsonrpc: "2.0", id: id, result: {} }); }
          );
          return;
        }

        if (method === "ui/open-link") {
          const rawLink = typeof params.url === "string" ? params.url.trim() : "";
          let parsedLink = null;
          try {
            const candidate = new URL(rawLink);
            if (candidate.protocol === "http:" || candidate.protocol === "https:") {
              parsedLink = candidate;
            }
          } catch (_err) {
            parsedLink = null;
          }
          if (!parsedLink) {
            postToFrame({
              jsonrpc: "2.0",
              id: id,
              error: {
                code: -32602,
                message: 'Invalid params: "url" must be a valid http(s) URL.'
              }
            });
            return;
          }
          if (typeof window.open === "function") {
            try { window.open(parsedLink.href, "_blank", "noopener,noreferrer"); } catch (_err) {}
          }
          postToFrame({ jsonrpc: "2.0", id: id, result: {} });
          return;
        }

        if (method === "ui/message") {
          void callDaemonRpc(id, "ui/message", params).then(
            function (rpcRes) { postToFrame(rpcRes); },
            function (err) {
              postToFrame({
                jsonrpc: "2.0",
                id: id,
                error: {
                  code: -32603,
                  message: err && err.message ? err.message : String(err)
                }
              });
            }
          );
          return;
        }

        if (method === "tools/call" || method === "resources/read") {
          const call = callDaemonRpc(id, method, params);
          const isLongPollTool =
            method === "tools/call" &&
            params &&
            params.name === "console_embed_events";
          if (method === "tools/call" && !isLongPollTool) {
            pendingToolCalls.add(call);
          }
          void call.then(
            function (rpcRes) {
              pendingToolCalls.delete(call);
              const meta = rpcRes && rpcRes.result && rpcRes.result.structuredContent && rpcRes.result.structuredContent.meta;
              if (meta && typeof meta.dirty === "boolean") {
                currentDirty = meta.dirty;
                syncHeaderState();
              }
              postToFrame(rpcRes);
            },
            function (err) {
              pendingToolCalls.delete(call);
              postToFrame({
                jsonrpc: "2.0",
                id: id,
                error: {
                  code: -32603,
                  message: err && err.message ? err.message : String(err)
                }
              });
            }
          );
          return;
        }

        postToFrame({
          jsonrpc: "2.0",
          id: id,
          error: {
            code: -32601,
            message: "Unsupported host method: " + method
          }
        });
      });

      if (tabsEl) {
        tabsEl.addEventListener("click", function (event) {
          const target = event.target;
          if (!(target instanceof HTMLButtonElement)) return;
          const uri = target.getAttribute("data-view-uri");
          if (!uri) return;
          if (frame) {
            const matchedView = Array.isArray(config.views)
              ? config.views.find(function (v) { return v && v.uri === uri; })
              : null;
            frame.src =
              matchedView && typeof matchedView.framePath === "string"
                ? matchedView.framePath
                : config.viewUrl +
                  "?uri=" +
                  encodeURIComponent(uri) +
                  "&viewToken=" +
                  encodeURIComponent(config.viewToken);
          }
          for (const btn of tabsEl.querySelectorAll(".view-tab")) {
            btn.classList.toggle("active", btn.getAttribute("data-view-uri") === uri);
          }
        });
      }

      async function pollStatus() {
        if (currentStatus === "finished" || currentStatus === "crashed" || currentStatus === "interrupted") return;
        try {
          const res = await fetch(config.statusUrl, {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store"
          });
          if (!res.ok) return;
          const payload = await res.json();
          if (payload && (payload.status === "finished" || payload.status === "crashed" || payload.status === "interrupted" || payload.status === "disconnected")) {
            handleTerminalStatus(payload);
          } else if (payload) {
            if (typeof payload.dirty === "boolean") currentDirty = payload.dirty;
            if (typeof payload.confirmedCid === "string" || payload.confirmedCid === null) {
              currentConfirmedCid = payload.confirmedCid;
            }
            if (payload.pendingDraft !== undefined) {
              currentPendingDraft = payload.pendingDraft;
            }
            syncHeaderState();
          }
        } catch (_err) {
          // Transient poll failure; retry on next interval.
        }
      }

      function handleSessionStateEvent(ev) {
        if (!ev || typeof ev !== "object") return;
        if (typeof ev.eventSeq === "number") {
          if (ev.eventSeq <= lastEventSeq) return;
          lastEventSeq = ev.eventSeq;
        }
        if (typeof ev.dirty === "boolean") currentDirty = ev.dirty;
        if (typeof ev.confirmedCid === "string" || ev.confirmedCid === null) {
          currentConfirmedCid = ev.confirmedCid;
        }
        if (ev.pendingDraft !== undefined) {
          currentPendingDraft = ev.pendingDraft;
        }
        if (ev.status === "finished" || ev.status === "crashed" || ev.status === "interrupted" || ev.status === "disconnected") {
          handleTerminalStatus(ev);
        } else if (typeof ev.status === "string") {
          currentStatus = ev.status;
          if (statusEl) statusEl.textContent = ev.status;
          syncHeaderState();
        }
        postToFrame({
          jsonrpc: "2.0",
          method: "ui/notifications/session-updated",
          params: {
            sessionId: ev.sessionId || config.sessionId,
            eventSeq: typeof ev.eventSeq === "number" ? ev.eventSeq : 0,
            status: ev.status || currentStatus,
            revision: typeof ev.revision === "number" ? ev.revision : null,
            confirmedCid: typeof ev.confirmedCid === "string" ? ev.confirmedCid : null,
            dirty: Boolean(ev.dirty),
            pendingDraft: ev.pendingDraft || null,
            targetBaseCid: typeof ev.targetBaseCid === "string" ? ev.targetBaseCid : null,
            saved: Boolean(ev.saved),
            outputCid: typeof ev.outputCid === "string" ? ev.outputCid : null,
            error: typeof ev.error === "string" ? ev.error : null
          }
        });
      }

      if (currentStatus !== "finished" && currentStatus !== "crashed" && currentStatus !== "interrupted") {
        if (typeof EventSource === "function" && config.eventsUrl) {
          try {
            eventSource = new EventSource(config.eventsUrl);
            eventSource.addEventListener("session_state", function (event) {
              try {
                const payload = JSON.parse(event.data);
                handleSessionStateEvent(payload);
              } catch (_err) {
                // Ignore malformed SSE payload.
              }
            });
          } catch (_err) {
            eventSource = null;
          }
        }
        pollTimer = setInterval(function () {
          if (document.visibilityState === "visible") {
            void pollStatus();
          }
        }, 5000);
        window.addEventListener("beforeunload", closeEventSource);
      }
    })();
  </script>
</body>
</html>`;
}

export interface EmbedHostPageParams {
  readonly sessionId: string;
  readonly embedId: string;
  readonly nonce: string;
  readonly embedToken: string;
  readonly framePath: string;
  readonly viewUri: string;
  readonly status: SessionStatus;
  readonly readOnly: boolean;
}

export function renderEmbedHostHtml(params: EmbedHostPageParams): string {
  const encodedId = encodeURIComponent(params.sessionId);
  const rpcUrl = `/ui/sessions/${encodedId}/embed/rpc`;
  const eventsUrl = `/ui/sessions/${encodedId}/embed/events`;
  const bootstrap = {
    protocol: EMBED_SHELL_PROTOCOL,
    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
    sessionId: params.sessionId,
    embedId: params.embedId,
    embedToken: params.embedToken,
    viewUri: params.viewUri,
    status: params.status,
    readOnly: params.readOnly,
    rpcUrl,
    eventsUrl,
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>IPAB Embedded Session — ${escapeHtmlText(params.sessionId)}</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
    }
    .app-frame {
      display: block;
      width: 100%;
      height: 100%;
      border: 0;
    }
  </style>
</head>
<body>
  <iframe id="app-frame" class="app-frame" sandbox="allow-scripts allow-forms" src="${escapeHtmlAttr(params.framePath)}"></iframe>
  <script nonce="${escapeHtmlAttr(params.nonce)}">
    (function () {
      const config = ${serializeForInlineScript(bootstrap)};
      const embedToken = config.embedToken;

      // Strip ?embedToken= from browser address bar / history immediately on load.
      try {
        const current = new URL(window.location.href);
        if (current.searchParams.has("embedToken")) {
          current.searchParams.delete("embedToken");
          const clean =
            current.pathname +
            (current.searchParams.toString() ? "?" + current.searchParams.toString() : "") +
            current.hash;
          window.history.replaceState(null, "", clean);
        }
      } catch (_err) {
        // Ignore history restrictions.
      }

      const frame = document.getElementById("app-frame");
      let currentTheme =
        window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
      let currentDisplayMode = "inline";
      let currentReadOnly = Boolean(config.readOnly);
      let eventSource = null;

      function postToFrame(msg) {
        if (frame && frame.contentWindow) {
          frame.contentWindow.postMessage(msg, "*");
        }
      }

      function postToParent(msg) {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage(msg, window.location.origin);
        }
      }

      function buildHostContext() {
        return {
          theme: currentTheme,
          displayMode: currentDisplayMode,
          ipab: {
            embedded: true,
            readOnly: currentReadOnly
          }
        };
      }

      async function callEmbedRpc(id, method, params) {
        const res = await fetch(config.rpcUrl, {
          method: "POST",
          credentials: "omit",
          headers: {
            "content-type": "application/json",
            "${UI_RPC_HEADER_NAME}": "1",
            "${EMBED_TOKEN_HEADER_NAME}": embedToken
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: id,
            method: method,
            params: params || {}
          })
        });
        try {
          return await res.json();
        } catch (_err) {
          return {
            jsonrpc: "2.0",
            id: id,
            error: {
              code: -32603,
              message: "Invalid response from Daemon Embed Host (" + res.status + ")."
            }
          };
        }
      }

      window.addEventListener("message", function (event) {
        if (window.parent && event.source === window.parent) {
          if (event.origin !== window.location.origin) return;
          const msg = event.data;
          if (!msg || typeof msg !== "object" || msg.protocol !== config.protocol) return;
          if (msg.type === "control" && msg.embedId === config.embedId && msg.params && typeof msg.params === "object") {
            if (msg.params.theme === "light" || msg.params.theme === "dark") {
              currentTheme = msg.params.theme;
            }
            if (msg.params.displayMode === "inline" || msg.params.displayMode === "pip" || msg.params.displayMode === "fullscreen") {
              currentDisplayMode = msg.params.displayMode;
            }
            if (typeof msg.params.readOnly === "boolean") {
              currentReadOnly = msg.params.readOnly || Boolean(config.readOnly);
            }
            postToFrame({
              jsonrpc: "2.0",
              method: "ui/notifications/host-context-changed",
              params: buildHostContext()
            });
          }
          return;
        }

        if (!frame || event.source !== frame.contentWindow) return;
        const data = event.data;
        if (!data || typeof data !== "object" || data.jsonrpc !== "2.0") return;
        const method = data.method;
        if (typeof method !== "string") return;
        const hasId = Object.prototype.hasOwnProperty.call(data, "id") && data.id !== undefined;
        const params = data.params && typeof data.params === "object" ? data.params : {};

        if (!hasId) {
          if (method === "ui/notifications/initialized") {
            postToParent({
              protocol: config.protocol,
              type: "ready",
              embedId: config.embedId,
              childSessionId: config.sessionId,
              viewUri: config.viewUri
            });
            return;
          }
          if (method === "ui/notifications/size-changed" || method === "ui/size-changed") {
            if (typeof params.height === "number" && Number.isFinite(params.height) && params.height > 0) {
              postToParent({
                protocol: config.protocol,
                type: "size-changed",
                embedId: config.embedId,
                width: typeof params.width === "number" && Number.isFinite(params.width) ? params.width : window.innerWidth,
                height: params.height
              });
            }
            return;
          }
          return;
        }

        const id = data.id;
        if (method === "ui/initialize") {
          if (params.protocolVersion !== config.protocolVersion) {
            postToFrame({
              jsonrpc: "2.0",
              id: id,
              error: {
                code: -32602,
                message: "Unsupported MCP Apps protocolVersion."
              }
            });
            return;
          }
          postToFrame({
            jsonrpc: "2.0",
            id: id,
            result: {
              protocolVersion: config.protocolVersion,
              hostInfo: { name: "ipab-embed-host", version: "0.1.0" },
              hostCapabilities: {
                serverTools: {},
                serverResources: {},
                updateModelContext: {},
                sizeChanged: {}
              },
              hostContext: buildHostContext()
            }
          });
          postToParent({
            protocol: config.protocol,
            type: "ready",
            embedId: config.embedId,
            childSessionId: config.sessionId,
            viewUri: config.viewUri
          });
          return;
        }

        if (method === "ui/size-changed") {
          if (typeof params.height === "number" && Number.isFinite(params.height) && params.height > 0) {
            postToParent({
              protocol: config.protocol,
              type: "size-changed",
              embedId: config.embedId,
              width: typeof params.width === "number" && Number.isFinite(params.width) ? params.width : window.innerWidth,
              height: params.height
            });
          }
          postToFrame({ jsonrpc: "2.0", id: id, result: {} });
          return;
        }

        if (method === "tools/call" || method === "resources/read" || method === "ui/update-model-context") {
          void callEmbedRpc(id, method, params).then(
            function (rpcRes) { postToFrame(rpcRes); },
            function (err) {
              postToFrame({
                jsonrpc: "2.0",
                id: id,
                error: {
                  code: -32603,
                  message: err && err.message ? err.message : String(err)
                }
              });
            }
          );
          return;
        }

        postToFrame({
          jsonrpc: "2.0",
          id: id,
          error: {
            code: -32601,
            message: "Unsupported host method: " + method
          }
        });
      });

      function closeEventSource() {
        if (eventSource) {
          try { eventSource.close(); } catch (_err) {}
          eventSource = null;
        }
      }

      if (typeof EventSource === "function") {
        try {
          eventSource = new EventSource(config.eventsUrl + "?embedToken=" + encodeURIComponent(embedToken));
          eventSource.addEventListener("session_state", function (event) {
            try {
              const payload = JSON.parse(event.data);
              if (payload && payload.snapshot) {
                postToParent({
                  protocol: config.protocol,
                  type: "status-changed",
                  embedId: config.embedId,
                  snapshot: payload.snapshot
                });
                const st = payload.snapshot.status;
                if (st === "finished" || st === "crashed" || st === "interrupted") {
                  closeEventSource();
                  postToParent({
                    protocol: config.protocol,
                    type: "closed",
                    embedId: config.embedId,
                    childSessionId: config.sessionId,
                    status: st,
                    reason: payload.snapshot.reason || null
                  });
                }
              }
            } catch (_err) {
              // Ignore malformed SSE payload.
            }
          });
          eventSource.addEventListener("embed_revoked", function (event) {
            closeEventSource();
            postToParent({
              protocol: config.protocol,
              type: "error",
              embedId: config.embedId,
              code: "EMBED_REVOKED",
              message: "Embedded session attachment was revoked."
            });
          });
        } catch (_err) {
          eventSource = null;
        }
        window.addEventListener("beforeunload", closeEventSource);
      }
    })();
  </script>
</body>
</html>`;
}

export function createDaemonBrowserHostHandler(
  registry: SessionRegistry,
  options: DaemonBrowserHostOptions = {},
): DaemonApiHandler {
  const maxRpcBodyBytes =
    options.maxRpcBodyBytes ?? DEFAULT_BROWSER_HOST_MAX_RPC_BODY_BYTES;
  const rawMaxSse =
    options.maxSseConnections ?? DEFAULT_BROWSER_HOST_MAX_SSE_CONNECTIONS;
  const maxSseConnections =
    Number.isFinite(rawMaxSse) && rawMaxSse >= 1
      ? Math.floor(rawMaxSse)
      : DEFAULT_BROWSER_HOST_MAX_SSE_CONNECTIONS;
  const viewTokens = new Map<string, string>();
  let activeSseConnections = 0;

  if (typeof registry.onSessionDisposed === "function") {
    registry.onSessionDisposed((disposedSessionId) => {
      viewTokens.delete(disposedSessionId);
    });
  }

  function getOrCreateViewToken(sessionId: string): string {
    let token = viewTokens.get(sessionId);
    if (!token) {
      token = randomBytes(32).toString("hex");
      const snap = registry.snapshotSession(sessionId);
      if (!snap || !isSessionTerminal(snap.status)) {
        viewTokens.set(sessionId, token);
      }
    }
    return token;
  }

  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> => {
    const rawUrl = request.url ?? "/";
    const rawPathname = rawUrl.split(/[?#]/, 1)[0] ?? "/";
    if (rawPathname.startsWith(STATIC_ASSET_ROUTE_PREFIX)) {
      return await handleStaticAssetRequest(request, response, registry, {
        getPort: options.getPort,
        maxBytes: options.maxStaticAssetBytes,
      });
    }
    if (rawPathname.startsWith(STATIC_CONTENT_ROUTE_PREFIX)) {
      return await handleStaticContentRequest(request, response, {
        registry:
          options.staticContentRegistry ?? registry.staticContentRegistry,
        readNode:
          options.readStaticContentNode ??
          ((path, readOptions) =>
            registry.readStaticContentNode(path, readOptions)),
        getPort: options.getPort,
      });
    }
    if (
      rawPathname.startsWith(PREVIEW_THUMBNAIL_ROUTE_PREFIX) &&
      options.previewRegistry &&
      options.resolvePreviewCid
    ) {
      return await handlePreviewThumbnailRequest(request, response, {
        registry: options.previewRegistry,
        resolveCid: options.resolvePreviewCid,
        getPort: options.getPort,
      });
    }
    if (
      rawPathname.startsWith(PREVIEW_SNAPSHOT_ROUTE_PREFIX) &&
      options.previewRegistry &&
      options.resolvePreviewCid
    ) {
      return await handlePreviewSnapshotRequest(request, response, {
        registry: options.previewRegistry,
        resolveCid: options.resolvePreviewCid,
        getPort: options.getPort,
      });
    }
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith("/ui/sessions/")) {
      return false;
    }

    const port = options.getPort?.() ?? request.socket.localPort;
    if (
      !allowedLoopbackHost(request.headers.host, port) ||
      !allowedLoopbackOrigin(request.headers.origin, port)
    ) {
      writeText(response, 403, "Forbidden: invalid Host or Origin header.");
      return true;
    }

    const rest = pathname.slice("/ui/sessions/".length);
    const parts = rest.split("/");
    if (parts.length === 0 || parts.length > 3) {
      writeText(response, 404, "Not Found");
      return true;
    }

    const rawSessionId = decodeSegment(parts[0]!);
    if (!rawSessionId) {
      writeText(response, 400, "Invalid session ID.");
      return true;
    }
    const canonicalSessionId = registry.resolveSessionId(rawSessionId);
    const sessionId = canonicalSessionId ?? rawSessionId;

    const isEmbedRoute = parts.length >= 2 && parts[1] === "embed";
    const embedSubRoute = isEmbedRoute && parts.length === 3 ? parts[2] : null;
    if (
      isEmbedRoute &&
      embedSubRoute !== null &&
      embedSubRoute !== "events" &&
      embedSubRoute !== "rpc"
    ) {
      writeText(response, 404, "Not Found");
      return true;
    }

    const subRoute = !isEmbedRoute && parts.length === 2 ? parts[1] : null;
    if (
      !isEmbedRoute &&
      (parts.length > 2 ||
        (subRoute !== null &&
          subRoute !== "rpc" &&
          subRoute !== "status" &&
          subRoute !== "view" &&
          subRoute !== "events" &&
          subRoute !== "close"))
    ) {
      writeText(response, 404, "Not Found");
      return true;
    }

    // Surface B: /ui/sessions/:sessionId/embed, .../embed/events, .../embed/rpc
    if (isEmbedRoute) {
      const headerTokenRaw = request.headers[EMBED_TOKEN_HEADER_NAME];
      const headerToken =
        typeof headerTokenRaw === "string" ? headerTokenRaw : null;
      const queryEmbedToken = parsedUrl.searchParams.get("embedToken");

      // B1. GET /ui/sessions/:sessionId/embed
      if (embedSubRoute === null) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          writeText(response, 405, "Method Not Allowed", {
            allow: "GET, HEAD",
          });
          return true;
        }
        const verified = registry.embedManager.verifyEmbedToken(
          sessionId,
          queryEmbedToken ?? headerToken,
        );
        if (!verified.ok) {
          writeJson(response, 403, {
            error: verified.message,
            code: verified.code,
          });
          return true;
        }

        const att = verified.attachment;
        const embedSnapshot = registry.getSessionBrowserSnapshot(sessionId);
        if (!embedSnapshot) {
          writeJson(response, 403, {
            error: `Session "${sessionId}" is unavailable.`,
            code: "EMBED_REVOKED",
          });
          return true;
        }

        const viewUri =
          att.viewUri ??
          embedSnapshot.preferredViewUri ??
          embedSnapshot.views[0]?.uri ??
          "";
        let framePath = viewUri
          ? registry.resolveViewFramePath(sessionId, viewUri, att.embedId)
          : null;
        if (framePath === null && viewUri) {
          try {
            const fetched = await registry.fetchViewHtml(sessionId, viewUri);
            framePath = registry.resolveViewFramePath(
              sessionId,
              viewUri,
              att.embedId,
            );
            if (framePath === null) {
              await registry.registerInlineAssetHtml(
                sessionId,
                viewUri,
                fetched.html,
              );
              framePath = registry.resolveViewFramePath(
                sessionId,
                viewUri,
                att.embedId,
              );
            }
          } catch {
            // Fall through to 422 if view HTML cannot be resolved.
          }
        }
        if (framePath === null) {
          writeJson(response, 422, {
            error: `Session "${sessionId}" has no embeddable static MCP App view.`,
            code: "EMBED_NO_UI",
          });
          return true;
        }

        const nonce = randomBytes(16).toString("base64url");
        const csp =
          `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
          `connect-src 'self'; frame-src 'self' data: blob:; frame-ancestors 'self'; ` +
          `base-uri 'none'; form-action 'none'`;
        const html = renderEmbedHostHtml({
          sessionId,
          embedId: att.embedId,
          nonce,
          embedToken: (queryEmbedToken ?? headerToken ?? "").trim(),
          framePath,
          viewUri,
          status: embedSnapshot.status,
          readOnly: att.readOnly,
        });
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "x-frame-options": "SAMEORIGIN",
          "content-security-policy": csp,
        });
        response.end(request.method === "HEAD" ? undefined : html);
        return true;
      }

      // B2. GET /ui/sessions/:sessionId/embed/events
      if (embedSubRoute === "events") {
        if (request.method !== "GET") {
          writeText(response, 405, "Method Not Allowed", { allow: "GET" });
          return true;
        }
        const verified = registry.embedManager.verifyEmbedToken(
          sessionId,
          headerToken ?? queryEmbedToken,
        );
        if (!verified.ok) {
          writeJson(response, 403, {
            error: verified.message,
            code: verified.code,
          });
          return true;
        }

        const att = verified.attachment;
        const lastEventIdHeader = request.headers["last-event-id"];
        const rawAfterSeq =
          typeof lastEventIdHeader === "string" &&
          lastEventIdHeader.trim().length > 0
            ? lastEventIdHeader.trim()
            : parsedUrl.searchParams.get("afterSeq");
        let requestedAfterSeq: number | null = null;
        if (rawAfterSeq !== null && rawAfterSeq.length > 0) {
          const parsed = Number(rawAfterSeq);
          if (Number.isSafeInteger(parsed) && parsed >= 0) {
            requestedAfterSeq = parsed;
          }
        }

        const initial = registry.embedManager.getAttachmentSnapshot(
          att.embedId,
        );
        const currentSeq = initial?.seq ?? 0;
        const initialSnap = initial?.snapshot;
        const isAlreadyTerminal = Boolean(
          initialSnap && isSessionTerminal(initialSnap.status),
        );
        if (!isAlreadyTerminal && activeSseConnections >= maxSseConnections) {
          writeJson(
            response,
            503,
            {
              error: "Too many active Browser Host SSE connections.",
              code: "SSE_CONNECTION_LIMIT",
            },
            { "retry-after": "5" },
          );
          return true;
        }

        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        });
        response.flushHeaders();

        const writeEmbedState = (): void => {
          if (response.writableEnded || response.destroyed) return;
          const state = registry.embedManager.getAttachmentSnapshot(
            att.embedId,
          );
          if (!state) return;
          response.write(
            `id: ${String(state.seq)}\nevent: session_state\ndata: ${JSON.stringify(state)}\n\n`,
          );
        };

        if (
          initialSnap &&
          (requestedAfterSeq === null || currentSeq > requestedAfterSeq)
        ) {
          writeEmbedState();
          if (isAlreadyTerminal) {
            response.end();
            return true;
          }
        } else if (isAlreadyTerminal) {
          response.end();
          return true;
        }

        activeSseConnections += 1;
        let closed = false;
        let keepalive: NodeJS.Timeout | undefined;
        let unsubscribe: (() => void) | undefined;
        let unregisterCloser: (() => void) | undefined;
        const removeRetained = registry.embedManager.subscribeRetained(
          att.embedId,
          writeEmbedState,
        );

        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          activeSseConnections = Math.max(0, activeSseConnections - 1);
          if (keepalive !== undefined) {
            clearInterval(keepalive);
            keepalive = undefined;
          }
          unsubscribe?.();
          removeRetained();
          unsubscribe = undefined;
          unregisterCloser?.();
          unregisterCloser = undefined;
        };

        unregisterCloser = registry.embedManager.registerEmbedSseCloser(
          att.embedId,
          (reason) => {
            if (!response.writableEnded && !response.destroyed) {
              response.write(
                `event: embed_revoked\ndata: ${JSON.stringify({ embedId: att.embedId, reason })}\n\n`,
              );
              response.end();
            }
            cleanup();
          },
        );

        unsubscribe = registry.subscribeSessionEvents(sessionId, (ev) => {
          writeEmbedState();
          if (isSessionTerminal(ev.status)) {
            cleanup();
            if (!response.writableEnded) response.end();
          }
        });

        keepalive = setInterval(() => {
          if (
            response.writableEnded ||
            response.destroyed ||
            response.socket?.destroyed
          ) {
            cleanup();
            return;
          }
          try {
            response.write(": keepalive\n\n", (error) => {
              if (error) cleanup();
            });
          } catch {
            cleanup();
          }
        }, 15_000);
        keepalive.unref();

        request.on("close", cleanup);
        request.on("error", cleanup);
        response.on("close", cleanup);
        response.on("error", cleanup);
        return true;
      }

      // B3. POST /ui/sessions/:sessionId/embed/rpc
      if (request.method !== "POST") {
        writeJson(
          response,
          405,
          {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: "Method Not Allowed: expected POST.",
            },
          },
          { allow: "POST" },
        );
        return true;
      }
      if (request.headers[UI_RPC_HEADER_NAME] !== "1") {
        writeJson(response, 403, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32000,
            message: `Forbidden: missing ${UI_RPC_HEADER_NAME} header.`,
          },
        });
        return true;
      }

      const verified = registry.embedManager.verifyEmbedToken(
        sessionId,
        headerToken,
      );
      if (!verified.ok) {
        writeJson(response, 403, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32000,
            message: verified.message,
            data: { errorCode: verified.code },
          },
        });
        return true;
      }

      let rawBody: string;
      try {
        rawBody = await readRequestBody(request, maxRpcBodyBytes);
      } catch (cause) {
        if (cause instanceof BodyTooLargeError) {
          writeJson(response, 413, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: cause.message },
          });
          return true;
        }
        throw cause;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        writeJson(response, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON body." },
        });
        return true;
      }

      if (
        !isRecord(parsed) ||
        parsed.jsonrpc !== "2.0" ||
        typeof parsed.method !== "string"
      ) {
        writeJson(response, 400, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: "Invalid Request: expected JSON-RPC 2.0 request.",
          },
        });
        return true;
      }

      const id =
        typeof parsed.id === "string" || typeof parsed.id === "number"
          ? parsed.id
          : null;
      const rpcParams = isRecord(parsed.params) ? parsed.params : {};
      try {
        const rpcRes = await registry.embedManager.handleEmbedRpc(
          verified.attachment.parentSessionId,
          {
            embedId: verified.attachment.embedId,
            payload: {
              jsonrpc: "2.0",
              id,
              method: parsed.method,
              params: rpcParams,
            },
          },
        );
        writeJson(response, 200, rpcRes.payload);
      } catch (cause) {
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id,
          error: mapRegistryErrorToJsonRpc(cause),
        });
      }
      return true;
    }

    const snapshot = registry.getSessionBrowserSnapshot(sessionId);
    if (!snapshot) {
      if (subRoute === "rpc") {
        writeJson(response, 404, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32000,
            message: `Session "${sessionId}" not found.`,
            data: { errorCode: "SESSION_NOT_FOUND", sessionId },
          },
        });
      } else {
        writeText(response, 404, `Session "${sessionId}" not found.`);
      }
      return true;
    }

    const cookies = parseCookieHeader(request.headers.cookie);
    const cookieToken = cookies.get(UI_SESSION_COOKIE_NAME);
    const queryToken = parsedUrl.searchParams.get("token");

    // 1. GET /ui/sessions/:sessionId
    if (subRoute === null) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        writeText(response, 405, "Method Not Allowed", { allow: "GET, HEAD" });
        return true;
      }
      const verifiedQuery =
        queryToken !== null &&
        registry.verifySessionUiToken(sessionId, queryToken);
      const verifiedCookie =
        !verifiedQuery &&
        cookieToken !== undefined &&
        registry.verifySessionUiToken(sessionId, cookieToken);
      if (!verifiedQuery && !verifiedCookie) {
        writeText(response, 401, "Unauthorized: invalid or missing UI token.");
        return true;
      }
      if (rawSessionId !== sessionId) {
        const redirectParams = new URLSearchParams();
        if (verifiedQuery) {
          redirectParams.set("token", queryToken);
        }
        const requestedView = parsedUrl.searchParams.get("view");
        if (requestedView) {
          redirectParams.set("view", requestedView);
        }
        const querySuffix =
          redirectParams.size > 0 ? `?${redirectParams.toString()}` : "";
        const location = `/ui/sessions/${encodeURIComponent(sessionId)}${querySuffix}`;
        response.writeHead(302, {
          location,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        });
        response.end();
        return true;
      }

      const nonce = randomBytes(16).toString("base64url");
      const csp =
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
        `connect-src 'self'; frame-src 'self' data: blob:; frame-ancestors 'none'; ` +
        `base-uri 'none'; form-action 'none'`;

      let currentSnapshot = snapshot;
      if (
        (currentSnapshot.status === "active" ||
          currentSnapshot.status === "detached") &&
        !currentSnapshot.preferredViewUri &&
        currentSnapshot.views.length === 0
      ) {
        await registry.ensureSessionReady(sessionId).catch(() => {});
        currentSnapshot =
          registry.getSessionBrowserSnapshot(sessionId) ?? currentSnapshot;
      }

      const requestedView = parsedUrl.searchParams.get("view") ?? undefined;
      let activeViewUri = requestedView ?? currentSnapshot.preferredViewUri;
      let prefersBorder = false;

      if (
        (currentSnapshot.status === "active" ||
          currentSnapshot.status === "detached") &&
        activeViewUri
      ) {
        try {
          const fetched = await registry.fetchViewHtml(
            sessionId,
            activeViewUri,
          );
          activeViewUri = fetched.viewUri;
          if (
            isRecord(fetched.meta) &&
            isRecord(fetched.meta.ui) &&
            typeof fetched.meta.ui.prefersBorder === "boolean"
          ) {
            prefersBorder = fetched.meta.ui.prefersBorder;
          }
        } catch {
          // View endpoint will surface the error inside the sandboxed iframe.
        }
      }

      const freshSnapshot =
        registry.getSessionBrowserSnapshot(sessionId) ?? snapshot;
      const viewFramePaths: Record<string, string | null> = {};
      for (const view of freshSnapshot.views) {
        viewFramePaths[view.uri] = registry.resolveViewFramePath(
          sessionId,
          view.uri,
        );
      }
      if (activeViewUri && !(activeViewUri in viewFramePaths)) {
        viewFramePaths[activeViewUri] = registry.resolveViewFramePath(
          sessionId,
          activeViewUri,
        );
      }
      const viewToken = getOrCreateViewToken(sessionId);
      const html = renderBrowserHostHtml({
        sessionId,
        nonce,
        viewToken,
        mode: freshSnapshot.mode,
        status: freshSnapshot.status,
        target: freshSnapshot.target,
        views: freshSnapshot.views,
        activeViewUri,
        viewFramePaths,
        readOnly: freshSnapshot.readOnly,
        confirmedCid: freshSnapshot.confirmedCid,
        dirty: freshSnapshot.dirty,
        pendingDraft: freshSnapshot.pendingDraft,
        prefersBorder,
        ...(freshSnapshot.saved !== undefined
          ? { saved: freshSnapshot.saved }
          : {}),
        ...(freshSnapshot.outputCid !== undefined
          ? { outputCid: freshSnapshot.outputCid }
          : {}),
        ...(freshSnapshot.error !== undefined
          ? { error: freshSnapshot.error }
          : {}),
      });

      const headers: Record<string, string> = {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-security-policy": csp,
      };
      if (verifiedQuery) {
        headers["set-cookie"] =
          `${UI_SESSION_COOKIE_NAME}=${queryToken}; HttpOnly; SameSite=Strict; Path=/ui/sessions/${encodeURIComponent(sessionId)}`;
      }
      response.writeHead(200, headers);
      response.end(request.method === "HEAD" ? undefined : html);
      return true;
    }

    // 1b. GET /ui/sessions/:sessionId/view
    if (subRoute === "view") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        writeText(response, 405, "Method Not Allowed", { allow: "GET, HEAD" });
        return true;
      }
      const queryViewToken = parsedUrl.searchParams.get("viewToken");
      const verifiedViewToken = verifyOpaqueToken(
        viewTokens.get(sessionId),
        queryViewToken,
      );
      const verifiedCookie =
        !verifiedViewToken &&
        cookieToken !== undefined &&
        registry.verifySessionUiToken(sessionId, cookieToken);
      if (!verifiedViewToken && !verifiedCookie) {
        writeText(
          response,
          401,
          "Unauthorized: invalid or missing view token.",
        );
        return true;
      }

      let currentSnapshot = snapshot;
      if (
        (currentSnapshot.status === "active" ||
          currentSnapshot.status === "detached") &&
        !currentSnapshot.preferredViewUri &&
        currentSnapshot.views.length === 0
      ) {
        await registry.ensureSessionReady(sessionId).catch(() => {});
        currentSnapshot =
          registry.getSessionBrowserSnapshot(sessionId) ?? currentSnapshot;
      }

      const requestedUri =
        parsedUrl.searchParams.get("uri") ??
        currentSnapshot.preferredViewUri ??
        undefined;
      let viewHtml = "<!DOCTYPE html><html><body></body></html>";
      let viewCsp = buildAppViewCsp(undefined);
      let statusCode = 200;

      if (
        (currentSnapshot.status === "active" ||
          currentSnapshot.status === "detached") &&
        requestedUri
      ) {
        try {
          const fetched = await registry.fetchViewHtml(sessionId, requestedUri);
          viewHtml = fetched.html;
          viewCsp = buildAppViewCsp(fetched.meta);
        } catch (cause) {
          const errMsg = cause instanceof Error ? cause.message : String(cause);
          if (
            cause instanceof SessionRegistryError &&
            (cause.code === "VIEW_NOT_FOUND" ||
              cause.code === "RESOURCE_NOT_FOUND")
          ) {
            statusCode = 404;
          }
          viewHtml = `<!DOCTYPE html><html><body><p>${escapeHtmlText(errMsg)}</p></body></html>`;
        }
      }

      response.writeHead(statusCode, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "SAMEORIGIN",
        "content-security-policy": viewCsp,
      });
      response.end(request.method === "HEAD" ? undefined : viewHtml);
      return true;
    }

    // 2. GET /ui/sessions/:sessionId/status
    if (subRoute === "status") {
      if (request.method !== "GET") {
        writeText(response, 405, "Method Not Allowed", { allow: "GET" });
        return true;
      }
      const verified =
        (cookieToken !== undefined &&
          registry.verifySessionUiToken(sessionId, cookieToken)) ||
        (queryToken !== null &&
          registry.verifySessionUiToken(sessionId, queryToken));
      if (!verified) {
        writeJson(response, 401, {
          error: "Unauthorized: invalid or missing UI session cookie.",
        });
        return true;
      }
      writeJson(response, 200, {
        sessionId: snapshot.sessionId,
        mode: snapshot.mode,
        status: snapshot.status,
        readOnly: snapshot.readOnly,
        confirmedCid: snapshot.confirmedCid,
        dirty: snapshot.dirty,
        pendingDraft: snapshot.pendingDraft,
        viewUri: snapshot.viewUri,
        preferredViewUri: snapshot.preferredViewUri,
        views: snapshot.views,
        saved: snapshot.saved ?? false,
        outputCid: snapshot.outputCid ?? null,
        error: snapshot.error ?? null,
        updatedAt: snapshot.updatedAt,
      });
      return true;
    }

    // 2a. POST /ui/sessions/:sessionId/close (same-origin graceful close)
    if (subRoute === "close") {
      if (request.method !== "POST") {
        writeText(response, 405, "Method Not Allowed", { allow: "POST" });
        return true;
      }
      const hasOrigin = request.headers.origin !== undefined;
      const hasRpcHeader = request.headers[UI_RPC_HEADER_NAME] === "1";
      if (!hasOrigin && !hasRpcHeader) {
        writeJson(response, 403, {
          error: `Forbidden: missing Origin or ${UI_RPC_HEADER_NAME} header.`,
        });
        return true;
      }
      if (
        cookieToken === undefined ||
        !registry.verifySessionUiToken(sessionId, cookieToken)
      ) {
        writeJson(response, 401, {
          error: "Unauthorized: invalid or missing UI session cookie.",
        });
        return true;
      }
      try {
        const closed = await registry.requestGracefulShutdown(sessionId, {
          reason: "user_close",
        });
        const neg = closed.negotiation;
        if (neg.outcome === "rejected") {
          writeJson(response, 409, {
            code: "SESSION_CLOSE_REJECTED",
            error:
              neg.appReason ??
              `Session "${sessionId}" rejected graceful shutdown.`,
            sessionId: closed.sessionId,
            status: closed.status,
            outcome: "rejected",
            negotiation: neg,
            canForceKill: true,
          });
          return true;
        }
        if (neg.outcome === "timed_out") {
          const projection = describeShutdownTimeoutPhase(neg.timeoutPhase);
          writeJson(response, 409, {
            code: "SESSION_CLOSE_TIMEOUT",
            error: neg.appReason ?? projection.browserError(sessionId),
            sessionId: closed.sessionId,
            status: closed.status,
            outcome: "timed_out",
            negotiation: neg,
            canForceKill: projection.canForceKill,
          });
          return true;
        }
        if (neg.outcome === "exited_abnormally") {
          writeJson(response, 409, {
            code: "SESSION_EXITED_ABNORMALLY",
            error: `Session "${sessionId}" exited abnormally during shutdown (code=${String(neg.exitCode)}, signal=${String(neg.signal)}).`,
            sessionId: closed.sessionId,
            status: closed.status,
            outcome: "exited_abnormally",
            negotiation: neg,
          });
          return true;
        }
        writeJson(response, 200, {
          sessionId: closed.sessionId,
          status: closed.status,
          saved: closed.saved,
          outputCid: closed.outputCid,
          outcome: "exited_gracefully",
          negotiation: neg,
        });
      } catch (cause) {
        if (cause instanceof SessionRegistryError) {
          const statusCode =
            cause.code === "SESSION_NOT_FOUND"
              ? 404
              : cause.code === "VALIDATION_ERROR"
                ? 400
                : 409;
          writeJson(response, statusCode, {
            error: cause.message,
            code: cause.code,
          });
        } else {
          writeJson(response, 500, {
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      return true;
    }

    // 2b. GET /ui/sessions/:sessionId/events (same-origin SSE)
    if (subRoute === "events") {
      if (request.method !== "GET") {
        writeText(response, 405, "Method Not Allowed", { allow: "GET" });
        return true;
      }
      if (
        cookieToken === undefined ||
        !registry.verifySessionUiToken(sessionId, cookieToken)
      ) {
        writeJson(response, 401, {
          error: "Unauthorized: invalid or missing UI session cookie.",
        });
        return true;
      }

      const initial = registry.getSessionStateEvent(sessionId);
      const isAlreadyTerminal = Boolean(
        initial && isSessionTerminal(initial.status),
      );
      if (!isAlreadyTerminal && activeSseConnections >= maxSseConnections) {
        writeJson(
          response,
          503,
          {
            error: "Too many active Browser Host SSE connections.",
            code: "SSE_CONNECTION_LIMIT",
          },
          { "retry-after": "5" },
        );
        return true;
      }

      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });

      let closed = false;
      let countedConnection = false;
      let keepalive: NodeJS.Timeout | undefined;
      let unsubscribe: (() => void) | undefined;
      let browserClientId: string | null = null;
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        if (countedConnection) {
          countedConnection = false;
          activeSseConnections = Math.max(0, activeSseConnections - 1);
        }
        if (keepalive !== undefined) {
          clearInterval(keepalive);
          keepalive = undefined;
        }
        unsubscribe?.();
        unsubscribe = undefined;
        if (browserClientId !== null) {
          const detachedId = browserClientId;
          browserClientId = null;
          void registry.detachBrowserClient(sessionId, detachedId);
        }
      };

      const writeSseEvent = (ev: SessionStateEvent): boolean => {
        if (
          response.writableEnded ||
          response.destroyed ||
          response.socket?.destroyed
        ) {
          cleanup();
          return false;
        }
        try {
          response.write(
            `id: ${String(ev.eventSeq)}\nevent: session_state\ndata: ${JSON.stringify(ev)}\n\n`,
            (error) => {
              if (error) cleanup();
            },
          );
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      if (initial) {
        if (!writeSseEvent(initial)) {
          return true;
        }
        if (isAlreadyTerminal) {
          response.end();
          return true;
        }
      }

      activeSseConnections += 1;
      countedConnection = true;
      browserClientId = `browser:${randomBytes(8).toString("hex")}`;
      registry.attachBrowserClient(sessionId, browserClientId);

      unsubscribe = registry.subscribeSessionEvents(sessionId, (ev) => {
        writeSseEvent(ev);
        if (isSessionTerminal(ev.status)) {
          cleanup();
          if (!response.writableEnded) response.end();
        }
      });

      keepalive = setInterval(() => {
        if (
          response.writableEnded ||
          response.destroyed ||
          response.socket?.destroyed
        ) {
          cleanup();
          return;
        }
        try {
          response.write(": keepalive\n\n", (error) => {
            if (error) cleanup();
          });
        } catch {
          cleanup();
        }
      }, 15_000);
      keepalive.unref();

      request.on("close", cleanup);
      request.on("error", cleanup);
      response.on("close", cleanup);
      response.on("error", cleanup);
      return true;
    }

    // 3. POST /ui/sessions/:sessionId/rpc
    if (request.method !== "POST") {
      writeJson(
        response,
        405,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: "Method Not Allowed: expected POST.",
          },
        },
        { allow: "POST" },
      );
      return true;
    }

    // Require either a valid loopback Origin header or the explicit X-IPAB-UI-RPC header.
    const hasOrigin = request.headers.origin !== undefined;
    const hasRpcHeader = request.headers[UI_RPC_HEADER_NAME] === "1";
    if (!hasOrigin && !hasRpcHeader) {
      writeJson(response, 403, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32000,
          message: `Forbidden: missing Origin or ${UI_RPC_HEADER_NAME} header.`,
        },
      });
      return true;
    }

    if (
      cookieToken === undefined ||
      !registry.verifySessionUiToken(sessionId, cookieToken)
    ) {
      writeJson(response, 401, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32000,
          message: "Unauthorized: invalid or missing UI session cookie.",
        },
      });
      return true;
    }

    registry.touchSessionActivity(sessionId);

    let rawBody: string;
    try {
      rawBody = await readRequestBody(request, maxRpcBodyBytes);
    } catch (cause) {
      if (cause instanceof BodyTooLargeError) {
        writeJson(response, 413, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: cause.message },
        });
        return true;
      }
      throw cause;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      writeJson(response, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON body." },
      });
      return true;
    }

    if (
      !isRecord(parsed) ||
      parsed.jsonrpc !== "2.0" ||
      typeof parsed.method !== "string"
    ) {
      writeJson(response, 400, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Invalid Request: expected JSON-RPC 2.0 request.",
        },
      });
      return true;
    }

    const id =
      typeof parsed.id === "string" || typeof parsed.id === "number"
        ? parsed.id
        : null;
    const method = parsed.method;
    const rpcParams = isRecord(parsed.params) ? parsed.params : {};

    try {
      if (method === "tools/call") {
        const toolName =
          typeof rpcParams.name === "string" ? rpcParams.name : "";
        if (!toolName) {
          writeJson(response, 200, {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: 'Invalid params: "name" must be a non-empty string.',
            },
          });
          return true;
        }
        const toolArgs = isRecord(rpcParams.arguments)
          ? rpcParams.arguments
          : {};
        const called = await registry.callTool(sessionId, toolName, toolArgs, {
          caller: "app",
        });
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id,
          result: called.result,
        });
        return true;
      }

      if (method === "resources/read") {
        const uri = typeof rpcParams.uri === "string" ? rpcParams.uri : "";
        if (!uri) {
          writeJson(response, 200, {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: 'Invalid params: "uri" must be a non-empty string.',
            },
          });
          return true;
        }
        const result = await registry.readSessionResource(sessionId, uri);
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id,
          result,
        });
        return true;
      }

      if (method === "ui/update-model-context") {
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id,
          result: {},
        });
        return true;
      }

      if (method === "ui/open-link") {
        const rawLink =
          typeof rpcParams.url === "string" ? rpcParams.url.trim() : "";
        let parsedLink: URL | null = null;
        try {
          const candidate = new URL(rawLink);
          if (
            candidate.protocol === "http:" ||
            candidate.protocol === "https:"
          ) {
            parsedLink = candidate;
          }
        } catch {
          parsedLink = null;
        }
        if (!parsedLink) {
          writeJson(response, 200, {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: 'Invalid params: "url" must be a valid http(s) URL.',
            },
          });
          return true;
        }
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id,
          result: { accepted: true, url: parsedLink.href },
        });
        return true;
      }

      if (method === "ui/message") {
        const hasContent =
          Array.isArray(rpcParams.content) ||
          typeof rpcParams.content === "string" ||
          typeof rpcParams.text === "string";
        if (!hasContent) {
          writeJson(response, 200, {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message:
                'Invalid params: "content" (or "text") is required for ui/message.',
            },
          });
          return true;
        }
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id,
          result: { accepted: true, isError: false },
        });
        return true;
      }

      if (method === "tools/list") {
        const inspected = await registry.inspectSession(sessionId);
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id,
          result: { tools: inspected.tools },
        });
        return true;
      }

      if (method === "resources/list") {
        const inspected = await registry.inspectSession(sessionId);
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id,
          result: { resources: inspected.views },
        });
        return true;
      }

      writeJson(response, 200, {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method not found: ${method}`,
        },
      });
      return true;
    } catch (cause) {
      writeJson(response, 200, {
        jsonrpc: "2.0",
        id,
        error: mapRegistryErrorToJsonRpc(cause),
      });
      return true;
    }
  };
}
