export const SESSION_HOST_URI = "ui://ipab/session-host" as const;
export const MCP_APPS_MIME_TYPE = "text/html;profile=mcp-app" as const;
export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;

export interface SessionHostCsp {
  readonly connectDomains: readonly string[];
  readonly resourceDomains: readonly string[];
  readonly frameDomains: readonly string[];
  readonly baseUriDomains: readonly string[];
}

export const SESSION_HOST_CSP: SessionHostCsp = Object.freeze({
  connectDomains: Object.freeze([]),
  resourceDomains: Object.freeze([]),
  frameDomains: Object.freeze([]),
  baseUriDomains: Object.freeze([]),
});

export interface PostMessageTargetLike {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface SessionHostInnerFrameLike {
  readonly contentWindow: PostMessageTargetLike | null;
  setSrcdoc(html: string): void;
}

export interface SessionHostState {
  readonly initialized: boolean;
  readonly sessionId: string | null;
  readonly viewUri: string | null;
  readonly mounted: boolean;
  readonly hostContext: Readonly<Record<string, unknown>>;
}

export interface SessionHostFallbackState {
  readonly visible: boolean;
  readonly webUrl: string | null;
  readonly degraded: boolean;
}

export interface SessionHostControllerOptions {
  readonly outerParent: PostMessageTargetLike;
  readonly innerFrame: SessionHostInnerFrameLike;
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly teardownTimeoutMs?: number;
  readonly mountTimeoutMs?: number;
  readonly onStatus?: (status: string) => void;
  readonly onError?: (message: string) => void;
  readonly onFallback?: (state: SessionHostFallbackState) => void;
}

export interface SessionHostController {
  start(): Promise<void>;
  handleMessage(data: unknown, source: unknown): void;
  getState(): SessionHostState;
  reportFrameError(): void;
  dispose(): void;
}

interface PendingOuterRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: ShellRpcError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

class ShellRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "ShellRpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }

  toRpcError(): { code: number; message: string; data?: unknown } {
    return {
      code: this.code,
      message: this.message,
      ...(this.data !== undefined ? { data: this.data } : {}),
    };
  }
}

interface PendingInnerTeardown {
  readonly outerId: string | number;
  readonly timer: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractWebUrl(source: unknown): string | null {
  if (!isRecord(source) || typeof source.webUrl !== "string") return null;
  try {
    const url = new URL(source.webUrl);
    return url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function extractSessionTarget(params: Record<string, unknown>): {
  readonly sessionId: string | null;
  readonly viewUri: string | null;
} {
  const source = isRecord(params.structuredContent)
    ? params.structuredContent
    : params;
  const sessionId =
    typeof source.sessionId === "string" && source.sessionId.trim().length > 0
      ? source.sessionId.trim()
      : null;
  const viewUri =
    typeof source.viewUri === "string" && source.viewUri.trim().length > 0
      ? source.viewUri.trim()
      : null;
  return { sessionId, viewUri };
}

function extractHtmlFromFetchResult(result: unknown): string | null {
  if (!isRecord(result)) return null;
  if (
    isRecord(result.structuredContent) &&
    typeof result.structuredContent.html === "string"
  ) {
    return result.structuredContent.html;
  }
  if (typeof result.html === "string") {
    return result.html;
  }
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (
        isRecord(item) &&
        item.type === "text" &&
        typeof item.text === "string"
      ) {
        return item.text;
      }
    }
  }
  return null;
}

/**
 * Pure, testable controller for the Unified Session Host Shell (`ui://ipab/session-host`).
 *
 * State (`currentSessionId`, `currentViewUri`, `cachedHostContext`) is kept strictly in
 * memory closure — never in `localStorage`, `sessionStorage`, or `BroadcastChannel` —
 * so multiple inline iframe instances for different sessions never interfere.
 */
export function createSessionHostController(
  options: SessionHostControllerOptions,
): SessionHostController {
  const targetOrigin = options.targetOrigin ?? "*";
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const teardownTimeoutMs = options.teardownTimeoutMs ?? 1_500;
  const mountTimeoutMs = options.mountTimeoutMs ?? 10_000;

  let initialized = false;
  let disposed = false;
  let nextOuterId = 1;
  let currentSessionId: string | null = null;
  let currentViewUri: string | null = null;
  let currentWebUrl: string | null = null;
  let mounted = false;
  let mountGeneration = 0;
  let cachedHostContext: Record<string, unknown> = {};
  let mountTimer: ReturnType<typeof setTimeout> | undefined;

  const clearMountTimer = (): void => {
    clearTimeout(mountTimer);
    mountTimer = undefined;
  };
  const updateFallback = (webUrl: string | null, degraded: boolean): void => {
    currentWebUrl = webUrl;
    options.onFallback?.({
      visible: degraded || webUrl !== null,
      webUrl,
      degraded,
    });
  };
  const hideFallback = (): void => {
    options.onFallback?.({
      visible: false,
      webUrl: currentWebUrl,
      degraded: false,
    });
  };
  const reportFrameError = (): void => {
    if (disposed) return;
    clearMountTimer();
    mounted = false;
    options.onError?.(
      "Embedded App UI is unavailable. Open the Web UI or use session_call to continue.",
    );
    updateFallback(currentWebUrl, true);
  };

  const pendingOuter = new Map<string | number, PendingOuterRequest>();
  const pendingInnerTeardowns = new Map<
    string | number,
    PendingInnerTeardown
  >();

  const postToOuter = (message: Record<string, unknown>): void => {
    options.outerParent.postMessage(message, targetOrigin);
  };

  const postToInner = (message: Record<string, unknown>): boolean => {
    const win = options.innerFrame.contentWindow;
    if (!win) return false;
    win.postMessage(message, "*");
    return true;
  };

  const sendOuterRequest = (
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    if (disposed) {
      return Promise.reject(
        new ShellRpcError(-32000, "Session host shell is disposed."),
      );
    }
    const id = nextOuterId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingOuter.delete(id);
        reject(
          new ShellRpcError(
            -32001,
            `Outer host request "${method}" timed out.`,
          ),
        );
      }, requestTimeoutMs);
      pendingOuter.set(id, { resolve, reject, timer });
      postToOuter({ jsonrpc: "2.0", id, method, params });
    });
  };

  const replyToInner = (
    id: string | number,
    payload:
      | { readonly result: unknown }
      | { readonly error: { code: number; message: string; data?: unknown } },
  ): void => {
    postToInner({ jsonrpc: "2.0", id, ...payload });
  };

  const mountSessionView = async (
    sessionId: string,
    viewUri: string | null,
    webUrl: string | null,
  ): Promise<void> => {
    clearMountTimer();
    const generation = ++mountGeneration;
    currentSessionId = sessionId;
    currentViewUri = viewUri;
    mounted = false;
    options.onStatus?.(`Loading session ${sessionId}...`);
    updateFallback(webUrl, false);

    try {
      const fetchArgs: Record<string, unknown> = {
        sessionId,
        ...(viewUri !== null ? { viewUri } : {}),
      };
      const result = await sendOuterRequest("tools/call", {
        name: "session_ui_fetch",
        arguments: fetchArgs,
      });
      if (disposed || generation !== mountGeneration) return;
      const resolvedWebUrl =
        (isRecord(result) && isRecord(result.structuredContent)
          ? extractWebUrl(result.structuredContent)
          : null) ?? webUrl;
      if (isRecord(result) && result.isError === true) {
        const errMsg =
          extractHtmlFromFetchResult(result) ??
          `Failed to load UI for session ${sessionId}.`;
        options.onError?.(errMsg);
        updateFallback(resolvedWebUrl, true);
        return;
      }
      const html = extractHtmlFromFetchResult(result);
      if (html === null) {
        options.onError?.(`Session ${sessionId} did not return HTML content.`);
        updateFallback(resolvedWebUrl, true);
        return;
      }
      updateFallback(resolvedWebUrl, false);
      if (
        isRecord(result) &&
        isRecord(result.structuredContent) &&
        typeof result.structuredContent.viewUri === "string"
      ) {
        currentViewUri = result.structuredContent.viewUri;
      }
      try {
        mountTimer = setTimeout(reportFrameError, mountTimeoutMs);
        options.innerFrame.setSrcdoc(html);
        mounted = true;
      } catch {
        reportFrameError();
      }
    } catch (cause) {
      if (disposed || generation !== mountGeneration) return;
      clearMountTimer();
      const msg =
        isRecord(cause) && typeof cause.message === "string"
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : String(cause);
      options.onError?.(msg);
      updateFallback(currentWebUrl, true);
    }
  };

  const handleOuterMessage = (data: Record<string, unknown>): void => {
    const method = data.method;
    const hasId = "id" in data && data.id !== undefined;

    // Response to an outer request we sent
    if (hasId && typeof method !== "string") {
      const id = data.id;
      if (typeof id !== "number" && typeof id !== "string") return;
      const entry = pendingOuter.get(id);
      if (!entry) return;
      pendingOuter.delete(id);
      clearTimeout(entry.timer);
      if (isRecord(data.error)) {
        entry.reject(
          new ShellRpcError(
            typeof data.error.code === "number" ? data.error.code : -32603,
            typeof data.error.message === "string"
              ? data.error.message
              : "JSON-RPC error",
            data.error.data,
          ),
        );
      } else {
        entry.resolve(data.result);
      }
      return;
    }

    if (typeof method !== "string") return;
    const params = isRecord(data.params) ? data.params : {};

    // Request from outer host: ui/resource-teardown
    if (hasId && method === "ui/resource-teardown") {
      const outerId = data.id;
      if (typeof outerId !== "number" && typeof outerId !== "string") return;
      if (mounted && options.innerFrame.contentWindow) {
        const innerTeardownId = `teardown-${String(outerId)}`;
        const timer = setTimeout(() => {
          pendingInnerTeardowns.delete(innerTeardownId);
          dispose();
          postToOuter({ jsonrpc: "2.0", id: outerId, result: {} });
        }, teardownTimeoutMs);
        pendingInnerTeardowns.set(innerTeardownId, { outerId, timer });
        postToInner({
          jsonrpc: "2.0",
          id: innerTeardownId,
          method: "ui/resource-teardown",
          params,
        });
      } else {
        dispose();
        postToOuter({ jsonrpc: "2.0", id: outerId, result: {} });
      }
      return;
    }

    // Notifications from outer host
    if (method === "ui/notifications/host-context-changed") {
      cachedHostContext = { ...cachedHostContext, ...params };
      if (mounted) {
        postToInner({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params,
        });
      }
      return;
    }

    if (method === "ui/notifications/tool-input") {
      if (mounted) {
        postToInner({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params,
        });
      }
      return;
    }

    if (method === "ui/notifications/tool-result") {
      const target = extractSessionTarget(params);
      if (!target.sessionId) {
        if (mounted) {
          postToInner({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params,
          });
        }
        return;
      }
      const sameSession =
        mounted &&
        currentSessionId === target.sessionId &&
        (target.viewUri === null || currentViewUri === target.viewUri);
      if (sameSession) {
        // Do NOT rebuild inner iframe srcdoc; forward notification only to preserve focus/state.
        postToInner({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params,
        });
        return;
      }
      void mountSessionView(
        target.sessionId,
        target.viewUri,
        extractWebUrl(
          isRecord(params.structuredContent)
            ? params.structuredContent
            : params,
        ),
      );
    }
  };

  const handleInnerMessage = (data: Record<string, unknown>): void => {
    const method = data.method;
    const hasId = "id" in data && data.id !== undefined;

    // Response from inner iframe to teardown request
    if (hasId && typeof method !== "string") {
      const id = data.id;
      if (typeof id !== "number" && typeof id !== "string") return;
      const teardown = pendingInnerTeardowns.get(id);
      if (teardown) {
        pendingInnerTeardowns.delete(id);
        clearTimeout(teardown.timer);
        dispose();
        postToOuter({ jsonrpc: "2.0", id: teardown.outerId, result: {} });
      }
      return;
    }

    if (typeof method !== "string") return;
    const params = isRecord(data.params) ? data.params : {};

    if (!hasId) {
      if (method === "ui/notifications/initialized" && mounted) {
        clearMountTimer();
        options.onStatus?.(`Connected to session ${currentSessionId ?? ""}`);
        hideFallback();
      }
      return;
    }

    const innerId = data.id;
    if (typeof innerId !== "number" && typeof innerId !== "string") return;

    if (method === "ui/initialize") {
      replyToInner(innerId, {
        result: {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: {
            name: "ipab-session-host",
            version: "0.1.0",
          },
          hostCapabilities: {},
          hostContext: { ...cachedHostContext },
        },
      });
      return;
    }

    if (method === "tools/call") {
      if (!currentSessionId) {
        replyToInner(innerId, {
          error: {
            code: -32000,
            message: "No active IPAB session bound to this viewport.",
          },
        });
        return;
      }
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs = isRecord(params.arguments) ? params.arguments : {};
      void sendOuterRequest("tools/call", {
        name: "session_ui_call",
        arguments: {
          sessionId: currentSessionId,
          tool: toolName,
          arguments: toolArgs,
        },
      }).then(
        (result) => {
          replyToInner(innerId, { result });
        },
        (error: unknown) => {
          replyToInner(innerId, {
            error:
              error instanceof ShellRpcError
                ? error.toRpcError()
                : {
                    code: -32603,
                    message:
                      error instanceof Error ? error.message : String(error),
                  },
          });
        },
      );
      return;
    }

    if (method === "ui/update-model-context" || method === "ui/message") {
      void sendOuterRequest(method, params).then(
        (result) => {
          replyToInner(innerId, { result });
        },
        (error: unknown) => {
          replyToInner(innerId, {
            error:
              error instanceof ShellRpcError
                ? error.toRpcError()
                : {
                    code: -32603,
                    message:
                      error instanceof Error ? error.message : String(error),
                  },
          });
        },
      );
      return;
    }

    replyToInner(innerId, {
      error: {
        code: -32601,
        message: `Unsupported MCP App method: ${method}`,
      },
    });
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearMountTimer();
    for (const [, entry] of pendingOuter) {
      clearTimeout(entry.timer);
      entry.reject(new ShellRpcError(-32000, "Session host shell disposed."));
    }
    pendingOuter.clear();
    for (const [, entry] of pendingInnerTeardowns) {
      clearTimeout(entry.timer);
    }
    pendingInnerTeardowns.clear();
  };

  return {
    async start(): Promise<void> {
      const initResult = await sendOuterRequest("ui/initialize", {
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
        appInfo: {
          name: "ipab-session-host",
          version: "0.1.0",
        },
        appCapabilities: {},
      });
      if (isRecord(initResult) && isRecord(initResult.hostContext)) {
        cachedHostContext = { ...initResult.hostContext };
      }
      initialized = true;
      postToOuter({
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
      });
    },

    handleMessage(data: unknown, source: unknown): void {
      if (disposed || !isRecord(data) || data.jsonrpc !== "2.0") return;
      if (source === options.outerParent) {
        handleOuterMessage(data);
      } else if (
        options.innerFrame.contentWindow !== null &&
        source === options.innerFrame.contentWindow
      ) {
        handleInnerMessage(data);
      }
    },

    getState(): SessionHostState {
      return {
        initialized,
        sessionId: currentSessionId,
        viewUri: currentViewUri,
        mounted,
        hostContext: { ...cachedHostContext },
      };
    },

    reportFrameError,
    dispose,
  };
}

/**
 * Render the static HTML shell for `ui://ipab/session-host`.
 * Zero external network dependencies (strict CSP with empty connect/resource/frame/baseUri domains).
 */
export function renderSessionHostShellHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>IPAB Session Host</title>
<style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;font-family:system-ui,-apple-system,sans-serif}
#ipab-shell-status{position:absolute;inset:0;z-index:1;display:flex;align-items:center;justify-content:center;padding:16px 16px 72px;box-sizing:border-box;background:Canvas;color:#666;font-size:13px;text-align:center}
#ipab-shell-status.hidden{display:none}
#ipab-shell-status.error{color:#b91c1c}
#ipab-shell-fallback{position:absolute;bottom:0;left:0;right:0;z-index:2;display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px;padding:12px;background:Canvas;color:CanvasText;font-size:13px;text-align:center}
#ipab-shell-fallback[hidden]{display:none}
#ipab-shell-web-url{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;user-select:all;word-break:break-all}
#ipab-app-frame{width:100%;height:100%;border:0;display:block;background:transparent}
</style>
</head>
<body>
<div id="ipab-shell-status">Connecting to IPAB session...</div>
<iframe id="ipab-app-frame" sandbox="allow-scripts allow-forms"></iframe>
<div id="ipab-shell-fallback" hidden><span id="ipab-shell-fallback-hint" hidden>Use session_call to continue.</span><a id="ipab-shell-web" target="_blank" rel="noopener noreferrer" hidden>Open Web UI</a><code id="ipab-shell-web-url" hidden></code></div>
<script>
(function(){
  "use strict";
  var PROTOCOL_VERSION = ${JSON.stringify(MCP_APPS_PROTOCOL_VERSION)};
  var frame = document.getElementById("ipab-app-frame");
  var statusEl = document.getElementById("ipab-shell-status");
  var fallbackEl = document.getElementById("ipab-shell-fallback");
  var fallbackHint = document.getElementById("ipab-shell-fallback-hint");
  var webLink = document.getElementById("ipab-shell-web");
  var webUrlEl = document.getElementById("ipab-shell-web-url");
  var mountTimer;
  var currentWebUrl = null;
  var currentSessionId = null;
  var currentViewUri = null;
  var mounted = false;
  var mountGeneration = 0;
  var disposed = false;
  var nextOuterId = 1;
  var cachedHostContext = {};
  var pendingOuter = new Map();
  var pendingTeardowns = new Map();

  function isRecord(v){ return v !== null && typeof v === "object" && !Array.isArray(v); }
  function webUrlFrom(src){
    if (!isRecord(src) || typeof src.webUrl !== "string") return null;
    try {
      var url = new URL(src.webUrl);
      return url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password ? url.href : null;
    } catch (_) { return null; }
  }
  function showFallback(url, degraded){
    currentWebUrl = url;
    var isDegraded = Boolean(degraded);
    if (fallbackHint) fallbackHint.hidden = !isDegraded;
    webLink.hidden = !url;
    if (url) webLink.href = url;
    else webLink.removeAttribute("href");
    if (webUrlEl) {
      webUrlEl.hidden = !url;
      webUrlEl.textContent = url || "";
    }
    fallbackEl.hidden = !(isDegraded || url);
  }
  function frameFailed(){
    if (disposed) return;
    clearTimeout(mountTimer);
    mounted = false;
    setStatus("Embedded App UI is unavailable. Open the Web UI or use session_call to continue.", true);
    showFallback(currentWebUrl, true);
  }
  frame.addEventListener("error", frameFailed);
  function setStatus(text, isErr){
    if (!statusEl) return;
    if (!text) { statusEl.className = "hidden"; statusEl.textContent = ""; return; }
    statusEl.className = isErr ? "error" : "";
    statusEl.textContent = text;
  }
  function postOuter(msg){ window.parent.postMessage(msg, "*"); }
  function postInner(msg){
    if (frame && frame.contentWindow) {
      frame.contentWindow.postMessage(msg, "*");
      return true;
    }
    return false;
  }
  function sendOuterRequest(method, params){
    if (disposed) return Promise.reject({ code: -32000, message: "Shell disposed" });
    var id = nextOuterId++;
    return new Promise(function(resolve, reject){
      var timer = setTimeout(function(){
        pendingOuter.delete(id);
        reject({ code: -32001, message: "Outer request timed out: " + method });
      }, 30000);
      pendingOuter.set(id, { resolve: resolve, reject: reject, timer: timer });
      postOuter({ jsonrpc: "2.0", id: id, method: method, params: params });
    });
  }
  function extractTarget(params){
    var src = isRecord(params.structuredContent) ? params.structuredContent : params;
    var sid = typeof src.sessionId === "string" && src.sessionId.trim() ? src.sessionId.trim() : null;
    var uri = typeof src.viewUri === "string" && src.viewUri.trim() ? src.viewUri.trim() : null;
    return { sessionId: sid, viewUri: uri, webUrl: webUrlFrom(src) };
  }
  function extractHtml(result){
    if (!isRecord(result)) return null;
    if (isRecord(result.structuredContent) && typeof result.structuredContent.html === "string") return result.structuredContent.html;
    if (typeof result.html === "string") return result.html;
    if (Array.isArray(result.content)) {
      for (var i = 0; i < result.content.length; i++) {
        var item = result.content[i];
        if (isRecord(item) && item.type === "text" && typeof item.text === "string") return item.text;
      }
    }
    return null;
  }
  function mountSession(sessionId, viewUri, webUrl){
    clearTimeout(mountTimer);
    var gen = ++mountGeneration;
    currentSessionId = sessionId;
    currentViewUri = viewUri;
    mounted = false;
    setStatus("Loading session " + sessionId + "...", false);
    showFallback(webUrl, false);
    var args = { sessionId: sessionId };
    if (viewUri !== null) args.viewUri = viewUri;
    sendOuterRequest("tools/call", { name: "session_ui_fetch", arguments: args }).then(function(res){
      if (disposed || gen !== mountGeneration) return;
      var resolvedWebUrl = (isRecord(res) && isRecord(res.structuredContent) ? webUrlFrom(res.structuredContent) : null) || webUrl;
      if (isRecord(res) && res.isError === true) {
        setStatus(extractHtml(res) || "Failed to load session UI.", true);
        showFallback(resolvedWebUrl, true);
        return;
      }
      var html = extractHtml(res);
      if (html === null) {
        setStatus("Session did not return HTML content.", true);
        showFallback(resolvedWebUrl, true);
        return;
      }
      showFallback(resolvedWebUrl, false);
      if (isRecord(res) && isRecord(res.structuredContent) && typeof res.structuredContent.viewUri === "string") {
        currentViewUri = res.structuredContent.viewUri;
      }
      try {
        mountTimer = setTimeout(frameFailed, 10000);
        frame.srcdoc = html;
        mounted = true;
      } catch (err) {
        frameFailed();
      }
    }, function(err){
      if (disposed || gen !== mountGeneration) return;
      setStatus((err && err.message) ? err.message : String(err), true);
      showFallback(currentWebUrl, true);
    });
  }
  function cleanup(){
    if (disposed) return;
    disposed = true;
    clearTimeout(mountTimer);
    pendingOuter.forEach(function(entry){ clearTimeout(entry.timer); entry.reject({ code: -32000, message: "Disposed" }); });
    pendingOuter.clear();
    pendingTeardowns.forEach(function(entry){ clearTimeout(entry.timer); });
    pendingTeardowns.clear();
  }
  window.addEventListener("message", function(event){
    if (disposed) return;
    var data = event.data;
    if (!isRecord(data) || data.jsonrpc !== "2.0") return;
    var method = data.method;
    var hasId = ("id" in data) && data.id !== undefined;
    if (event.source === window.parent) {
      if (hasId && typeof method !== "string") {
        var pending = pendingOuter.get(data.id);
        if (!pending) return;
        pendingOuter.delete(data.id);
        clearTimeout(pending.timer);
        if (isRecord(data.error)) pending.reject(data.error);
        else pending.resolve(data.result);
        return;
      }
      if (typeof method !== "string") return;
      var params = isRecord(data.params) ? data.params : {};
      if (hasId && method === "ui/resource-teardown") {
        var outerId = data.id;
        if (mounted && frame && frame.contentWindow) {
          var tid = "teardown-" + String(outerId);
          var t = setTimeout(function(){
            pendingTeardowns.delete(tid);
            cleanup();
            postOuter({ jsonrpc: "2.0", id: outerId, result: {} });
          }, 1500);
          pendingTeardowns.set(tid, { outerId: outerId, timer: t });
          postInner({ jsonrpc: "2.0", id: tid, method: "ui/resource-teardown", params: params });
        } else {
          cleanup();
          postOuter({ jsonrpc: "2.0", id: outerId, result: {} });
        }
        return;
      }
      if (method === "ui/notifications/host-context-changed") {
        cachedHostContext = Object.assign({}, cachedHostContext, params);
        if (mounted) postInner({ jsonrpc: "2.0", method: method, params: params });
        return;
      }
      if (method === "ui/notifications/tool-input") {
        if (mounted) postInner({ jsonrpc: "2.0", method: method, params: params });
        return;
      }
      if (method === "ui/notifications/tool-result") {
        var target = extractTarget(params);
        if (!target.sessionId) {
          if (mounted) postInner({ jsonrpc: "2.0", method: method, params: params });
          return;
        }
        var unchanged = mounted && currentSessionId === target.sessionId && (target.viewUri === null || currentViewUri === target.viewUri);
        if (unchanged) {
          postInner({ jsonrpc: "2.0", method: method, params: params });
          return;
        }
        mountSession(target.sessionId, target.viewUri, target.webUrl);
      }
      return;
    }
    if (frame && frame.contentWindow && event.source === frame.contentWindow) {
      if (hasId && typeof method !== "string") {
        var td = pendingTeardowns.get(data.id);
        if (td) {
          pendingTeardowns.delete(data.id);
          clearTimeout(td.timer);
          cleanup();
          postOuter({ jsonrpc: "2.0", id: td.outerId, result: {} });
        }
        return;
      }
      if (typeof method !== "string") return;
      if (!hasId) {
        if (method === "ui/notifications/initialized" && mounted) {
          clearTimeout(mountTimer);
          setStatus("", false);
          fallbackEl.hidden = true;
          if (fallbackHint) fallbackHint.hidden = true;
        }
        return;
      }
      var innerId = data.id;
      var innerParams = isRecord(data.params) ? data.params : {};
      if (method === "ui/initialize") {
        postInner({
          jsonrpc: "2.0",
          id: innerId,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            hostInfo: { name: "ipab-session-host", version: "0.1.0" },
            hostCapabilities: {},
            hostContext: Object.assign({}, cachedHostContext)
          }
        });
        return;
      }
      if (method === "tools/call") {
        if (!currentSessionId) {
          postInner({ jsonrpc: "2.0", id: innerId, error: { code: -32000, message: "No active IPAB session" } });
          return;
        }
        var toolName = typeof innerParams.name === "string" ? innerParams.name : "";
        var toolArgs = isRecord(innerParams.arguments) ? innerParams.arguments : {};
        sendOuterRequest("tools/call", {
          name: "session_ui_call",
          arguments: { sessionId: currentSessionId, tool: toolName, arguments: toolArgs }
        }).then(function(result){
          postInner({ jsonrpc: "2.0", id: innerId, result: result });
        }, function(err){
          postInner({ jsonrpc: "2.0", id: innerId, error: err });
        });
        return;
      }
      if (method === "ui/update-model-context" || method === "ui/message") {
        sendOuterRequest(method, innerParams).then(function(result){
          postInner({ jsonrpc: "2.0", id: innerId, result: result });
        }, function(err){
          postInner({ jsonrpc: "2.0", id: innerId, error: err });
        });
        return;
      }
      postInner({ jsonrpc: "2.0", id: innerId, error: { code: -32601, message: "Unsupported method: " + method } });
    }
  });
  sendOuterRequest("ui/initialize", {
    protocolVersion: PROTOCOL_VERSION,
    appInfo: { name: "ipab-session-host", version: "0.1.0" },
    appCapabilities: {}
  }).then(function(initResult){
    if (isRecord(initResult) && isRecord(initResult.hostContext)) {
      cachedHostContext = Object.assign({}, initResult.hostContext);
    }
    postOuter({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
  }, function(err){
    setStatus("Failed to initialize MCP App host: " + ((err && err.message) ? err.message : String(err)), true);
    showFallback(currentWebUrl, true);
  });
})();
</script>
</body>
</html>`;
}
