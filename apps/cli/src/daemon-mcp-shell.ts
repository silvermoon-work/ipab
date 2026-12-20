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
  frameDomains: Object.freeze(["http://127.0.0.1:*"]),
  baseUriDomains: Object.freeze([]),
});

export interface PostMessageTargetLike {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface SessionHostInnerFrameLike {
  readonly contentWindow: PostMessageTargetLike | null;
  setSrc?(url: string): void;
  setSrcdoc(html: string): void;
}

export type SessionHostMountMode = "idle" | "http" | "srcdoc";

export interface SessionHostState {
  readonly initialized: boolean;
  readonly sessionId: string | null;
  readonly viewUri: string | null;
  readonly mounted: boolean;
  readonly mountMode: SessionHostMountMode;
  readonly httpFrameBlocked: boolean;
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
  readonly httpFallbackTimeoutMs?: number;
  readonly onStatus?: (status: string) => void;
  readonly onError?: (message: string) => void;
  readonly onFallback?: (state: SessionHostFallbackState) => void;
}

export interface SessionHostController {
  start(): Promise<void>;
  handleMessage(data: unknown, source: unknown): void;
  getState(): SessionHostState;
  reportFrameError(): void;
  reportCspViolation(blockedUri?: string, directive?: string): void;
  retry(): void;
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

function extractFrameUrl(source: unknown): string | null {
  if (!isRecord(source) || typeof source.frameUrl !== "string") return null;
  try {
    const url = new URL(source.frameUrl);
    return url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      !url.username &&
      !url.password &&
      url.pathname.startsWith("/ui/r/")
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function isLoopbackHttpUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function extractSessionTarget(params: Record<string, unknown>): {
  readonly sessionId: string | null;
  readonly viewUri: string | null;
  readonly frameUrl: string | null;
  readonly webUrl: string | null;
} {
  const meta = isRecord(params._meta) ? params._meta : {};
  const call = meta["io.ipab/session-call"];
  const system = meta["io.ipab/session-view"];
  const source =
    isRecord(call) &&
    call.version === 1 &&
    typeof call.sessionId === "string" &&
    typeof call.tool === "string"
      ? call
      : isRecord(system) && system.version === 1
        ? isRecord(params.structuredContent)
          ? params.structuredContent
          : params
        : {};
  const sessionId =
    typeof source.sessionId === "string" && source.sessionId.trim().length > 0
      ? source.sessionId.trim()
      : null;
  const viewUri =
    typeof source.viewUri === "string" && source.viewUri.trim().length > 0
      ? source.viewUri.trim()
      : null;
  const frameUrl = extractFrameUrl(source);
  return { sessionId, viewUri, frameUrl, webUrl: extractWebUrl(source) };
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

function extractRpcErrorMessage(result: unknown, fallback: string): string {
  if (!isRecord(result)) return fallback;
  if (
    isRecord(result.structuredContent) &&
    isRecord(result.structuredContent.error) &&
    typeof result.structuredContent.error.message === "string"
  ) {
    return result.structuredContent.error.message;
  }
  return extractHtmlFromFetchResult(result) ?? fallback;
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
  const httpFallbackTimeoutMs = options.httpFallbackTimeoutMs ?? 8_000;

  let initialized = false;
  let disposed = false;
  let nextOuterId = 1;
  let currentSessionId: string | null = null;
  let currentViewUri: string | null = null;
  let currentWebUrl: string | null = null;
  let currentFrameUrl: string | null = null;
  let lastTarget: {
    readonly sessionId: string;
    readonly viewUri: string | null;
    readonly webUrl: string | null;
  } | null = null;
  let allowHttpRefresh = false;
  let mounted = false;
  let mountMode: SessionHostMountMode = "idle";
  let httpFrameBlocked = false;
  let mountingHttp = false;
  let innerInitialized = false;
  let mountGeneration = 0;
  let lastWaitEventSeq = 0;
  let cachedHostContext: Record<string, unknown> = {};
  let outerHostCapabilities: Record<string, unknown> | null = null;
  let pendingToolInput: Record<string, unknown> | null = null;
  let pendingToolResult: Record<string, unknown> | null = null;
  let mountTimer: ReturnType<typeof setTimeout> | undefined;
  let httpFallbackTimer: ReturnType<typeof setTimeout> | undefined;

  const isOuterCapabilityAllowed = (capName: string): boolean => {
    if (outerHostCapabilities === null) return true;
    return (
      Object.prototype.hasOwnProperty.call(outerHostCapabilities, capName) &&
      outerHostCapabilities[capName] !== false &&
      outerHostCapabilities[capName] !== undefined
    );
  };

  const computeInnerHostCapabilities = (): Record<string, unknown> => {
    const caps: Record<string, unknown> = {
      serverTools: {},
      serverResources: {},
    };
    let embeddedViewsForbidden = false;
    if (outerHostCapabilities !== null) {
      for (const key of [
        "message",
        "updateModelContext",
        "openLinks",
        "sizeChanged",
      ] as const) {
        if (isOuterCapabilityAllowed(key)) {
          caps[key] = outerHostCapabilities[key];
        }
      }
      const outerEmbeddedViews = outerHostCapabilities.embeddedViews;
      if (
        outerEmbeddedViews === false ||
        (isRecord(outerEmbeddedViews) && outerEmbeddedViews.srcdoc === false)
      ) {
        embeddedViewsForbidden = true;
      }
    }
    caps.embeddedViews = embeddedViewsForbidden
      ? { srcdoc: false }
      : { srcdoc: true, nestedLevel: 2 };
    return caps;
  };

  const clearMountTimer = (): void => {
    clearTimeout(mountTimer);
    mountTimer = undefined;
  };
  const clearHttpFallbackTimer = (): void => {
    clearTimeout(httpFallbackTimer);
    httpFallbackTimer = undefined;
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
  const markFrameUnavailable = (): void => {
    if (disposed) return;
    clearMountTimer();
    clearHttpFallbackTimer();
    mountingHttp = false;
    mounted = false;
    mountMode = "idle";
    options.onError?.(
      "Embedded App UI is unavailable. Open the Web UI or use session_call to continue.",
    );
    updateFallback(currentWebUrl, true);
  };
  const reportFrameError = (): void => {
    if (disposed) return;
    if (mountingHttp) {
      fallbackFromHttp(mountGeneration, "error");
      return;
    }
    // Ignore stale iframe error events arriving during about:blank neutralization
    // or while a fresh session_ui_fetch recovery is in flight.
    if (!mounted && mountMode === "idle") {
      return;
    }
    markFrameUnavailable();
  };
  const reportCspViolation = (
    blockedUri?: string,
    directive?: string,
  ): void => {
    if (disposed || !mountingHttp) return;
    const dir = (directive ?? "").toLowerCase();
    const uri = blockedUri ?? "";
    const matchesDirective =
      dir.includes("frame-src") ||
      dir.includes("child-src") ||
      dir.includes("default-src");
    const matchesUri =
      uri.length > 0 &&
      ((currentFrameUrl !== null &&
        (currentFrameUrl.startsWith(uri) || uri.startsWith(currentFrameUrl))) ||
        isLoopbackHttpUri(uri));
    if (matchesDirective || matchesUri || (dir === "" && uri === "")) {
      httpFrameBlocked = true;
      fallbackFromHttp(mountGeneration, "csp");
    }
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

  const startSessionWaitLoop = (
    boundSessionId: string,
    boundGeneration: number,
  ): void => {
    lastWaitEventSeq = 0;
    const step = async (): Promise<void> => {
      while (
        !disposed &&
        mounted &&
        innerInitialized &&
        currentSessionId === boundSessionId &&
        mountGeneration === boundGeneration
      ) {
        let result: unknown;
        try {
          result = await sendOuterRequest("tools/call", {
            name: "session_ui_wait",
            arguments: {
              sessionId: boundSessionId,
              afterSeq: lastWaitEventSeq,
              timeoutMs: 15_000,
            },
          });
        } catch {
          return;
        }
        if (
          currentSessionId !== boundSessionId ||
          mountGeneration !== boundGeneration
        ) {
          return;
        }
        if (!isRecord(result) || result.isError === true) {
          return;
        }
        const ev = isRecord(result.structuredContent)
          ? result.structuredContent
          : result;
        if (!isRecord(ev) || typeof ev.status !== "string") {
          return;
        }
        const seq =
          typeof ev.eventSeq === "number" && Number.isFinite(ev.eventSeq)
            ? ev.eventSeq
            : lastWaitEventSeq;
        const isNew = ev.changed === true || seq > lastWaitEventSeq;
        if (seq > lastWaitEventSeq) {
          lastWaitEventSeq = seq;
        }
        if (
          isNew ||
          ev.status === "finished" ||
          ev.status === "crashed" ||
          ev.status === "interrupted" ||
          ev.status === "disconnected"
        ) {
          postToInner({
            jsonrpc: "2.0",
            method: "ui/notifications/session-updated",
            params: {
              sessionId:
                typeof ev.sessionId === "string"
                  ? ev.sessionId
                  : boundSessionId,
              eventSeq: seq,
              status: ev.status,
              revision: typeof ev.revision === "number" ? ev.revision : null,
              targetBaseCid:
                typeof ev.targetBaseCid === "string" ? ev.targetBaseCid : null,
              saved: Boolean(ev.saved),
              outputCid: typeof ev.outputCid === "string" ? ev.outputCid : null,
              error: typeof ev.error === "string" ? ev.error : null,
            },
          });
        }
        if (
          ev.status === "finished" ||
          ev.status === "crashed" ||
          ev.status === "interrupted" ||
          ev.status === "disconnected"
        ) {
          return;
        }
      }
    };
    void step();
  };

  const replyToInner = (
    id: string | number,
    payload:
      | { readonly result: unknown }
      | { readonly error: { code: number; message: string; data?: unknown } },
  ): void => {
    postToInner({ jsonrpc: "2.0", id, ...payload });
  };

  const fetchAndMountView = async (
    sessionId: string,
    viewUri: string | null,
    webUrl: string | null,
    fetchOpts: {
      readonly allowHttpUpgrade: boolean;
      readonly failedFrameUrl: string | null;
      readonly reason: "initial" | "timeout" | "error" | "csp" | "retry";
    },
  ): Promise<void> => {
    clearMountTimer();
    clearHttpFallbackTimer();
    const wasHttp = mountMode === "http" || mountingHttp;
    mountingHttp = false;
    allowHttpRefresh = false;
    currentFrameUrl = null;
    mounted = false;
    mountMode = "idle";
    innerInitialized = false;
    if (wasHttp && typeof options.innerFrame.setSrc === "function") {
      try {
        options.innerFrame.setSrc("about:blank");
      } catch {
        // Ignore neutralization errors before recovery fetch.
      }
    }
    const generation = ++mountGeneration;
    currentSessionId = sessionId;
    currentViewUri = viewUri;
    lastTarget = { sessionId, viewUri, webUrl };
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
      const structured =
        isRecord(result) && isRecord(result.structuredContent)
          ? result.structuredContent
          : null;
      const resolvedWebUrl =
        (structured ? extractWebUrl(structured) : null) ?? webUrl;
      const resolvedViewUri =
        structured && typeof structured.viewUri === "string"
          ? structured.viewUri
          : viewUri;
      const resolvedFrameUrl = structured ? extractFrameUrl(structured) : null;
      lastTarget = {
        sessionId,
        viewUri: resolvedViewUri,
        webUrl: resolvedWebUrl,
      };
      if (isRecord(result) && result.isError === true) {
        const errMsg =
          extractHtmlFromFetchResult(result) ??
          `Failed to load UI for session ${sessionId}.`;
        options.onError?.(errMsg);
        updateFallback(resolvedWebUrl, true);
        return;
      }
      const shouldMountRefreshedHttp =
        fetchOpts.allowHttpUpgrade &&
        !httpFrameBlocked &&
        resolvedFrameUrl !== null &&
        typeof options.innerFrame.setSrc === "function" &&
        (fetchOpts.failedFrameUrl === null ||
          resolvedFrameUrl !== fetchOpts.failedFrameUrl ||
          fetchOpts.reason === "error");
      if (shouldMountRefreshedHttp) {
        mountHttpView(
          sessionId,
          resolvedViewUri,
          resolvedWebUrl,
          resolvedFrameUrl,
          false,
        );
        return;
      }
      const html = extractHtmlFromFetchResult(result);
      if (html === null) {
        options.onError?.(`Session ${sessionId} did not return HTML content.`);
        updateFallback(resolvedWebUrl, true);
        return;
      }
      updateFallback(resolvedWebUrl, false);
      try {
        mountTimer = setTimeout(() => {
          if (generation === mountGeneration) {
            markFrameUnavailable();
          }
        }, mountTimeoutMs);
        options.innerFrame.setSrcdoc(html);
        currentSessionId = sessionId;
        currentViewUri = resolvedViewUri;
        mounted = true;
        mountMode = "srcdoc";
      } catch {
        currentSessionId = null;
        currentViewUri = null;
        mountMode = "idle";
        markFrameUnavailable();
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

  function fallbackFromHttp(
    generation: number,
    reason: "timeout" | "error" | "csp" = "timeout",
  ): void {
    if (
      disposed ||
      !mountingHttp ||
      generation !== mountGeneration ||
      !currentSessionId
    ) {
      return;
    }
    clearHttpFallbackTimer();
    mountingHttp = false;
    const sessionId = currentSessionId;
    const viewUri = currentViewUri;
    const webUrl = currentWebUrl;
    const failedFrameUrl = currentFrameUrl;
    const canRefresh =
      allowHttpRefresh && !httpFrameBlocked && reason !== "csp";
    void fetchAndMountView(sessionId, viewUri, webUrl, {
      allowHttpUpgrade: canRefresh,
      failedFrameUrl,
      reason,
    });
  }

  function mountHttpView(
    sessionId: string,
    viewUri: string | null,
    webUrl: string | null,
    frameUrl: string,
    allowRefreshAfterFailure: boolean,
  ): void {
    clearMountTimer();
    clearHttpFallbackTimer();
    const generation = ++mountGeneration;
    currentSessionId = sessionId;
    currentViewUri = viewUri;
    currentFrameUrl = frameUrl;
    lastTarget = { sessionId, viewUri, webUrl };
    allowHttpRefresh = allowRefreshAfterFailure;
    mounted = false;
    innerInitialized = false;
    mountingHttp = true;
    mountMode = "http";
    options.onStatus?.(`Loading session ${sessionId}...`);
    updateFallback(webUrl, false);
    try {
      httpFallbackTimer = setTimeout(() => {
        fallbackFromHttp(generation, "timeout");
      }, httpFallbackTimeoutMs);
      options.innerFrame.setSrc!(frameUrl);
      mounted = true;
    } catch {
      clearHttpFallbackTimer();
      mountingHttp = false;
      void fetchAndMountView(sessionId, viewUri, webUrl, {
        allowHttpUpgrade: allowRefreshAfterFailure && !httpFrameBlocked,
        failedFrameUrl: frameUrl,
        reason: "error",
      });
    }
  }

  const mountSessionView = (
    sessionId: string,
    viewUri: string | null,
    webUrl: string | null,
    frameUrl: string | null,
  ): void => {
    lastTarget = { sessionId, viewUri, webUrl };
    if (
      frameUrl !== null &&
      !httpFrameBlocked &&
      typeof options.innerFrame.setSrc === "function"
    ) {
      mountHttpView(sessionId, viewUri, webUrl, frameUrl, true);
      return;
    }
    void fetchAndMountView(sessionId, viewUri, webUrl, {
      allowHttpUpgrade: !httpFrameBlocked,
      failedFrameUrl: null,
      reason: "initial",
    });
  };

  const retry = (): void => {
    if (disposed || !lastTarget) return;
    void fetchAndMountView(
      lastTarget.sessionId,
      lastTarget.viewUri,
      lastTarget.webUrl,
      {
        allowHttpUpgrade: !httpFrameBlocked,
        failedFrameUrl: null,
        reason: "retry",
      },
    );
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
      if (mounted && innerInitialized) {
        postToInner({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params,
        });
      } else {
        pendingToolInput = params;
      }
      return;
    }

    if (method === "ui/notifications/tool-result") {
      const target = extractSessionTarget(params);
      const unwrapped = params;
      if (!target.sessionId) {
        if (mounted && innerInitialized) {
          postToInner({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: unwrapped,
          });
        } else {
          pendingToolResult = unwrapped;
        }
        return;
      }
      const sameSession =
        mounted &&
        currentSessionId === target.sessionId &&
        (target.viewUri === null || currentViewUri === target.viewUri);
      if (sameSession) {
        // Do NOT rebuild inner iframe srcdoc; forward notification only to preserve focus/state.
        if (innerInitialized) {
          postToInner({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: unwrapped,
          });
        } else {
          pendingToolResult = unwrapped;
        }
        return;
      }
      pendingToolResult = unwrapped;
      mountSessionView(
        target.sessionId,
        target.viewUri,
        target.webUrl,
        target.frameUrl,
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
        innerInitialized = true;
        mountingHttp = false;
        clearMountTimer();
        clearHttpFallbackTimer();
        options.onStatus?.(`Connected to session ${currentSessionId ?? ""}`);
        hideFallback();
        if (pendingToolInput !== null) {
          const inputToReplay = pendingToolInput;
          pendingToolInput = null;
          postToInner({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-input",
            params: inputToReplay,
          });
        }
        if (pendingToolResult !== null) {
          const resultToReplay = pendingToolResult;
          pendingToolResult = null;
          postToInner({
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: resultToReplay,
          });
        }
        if (currentSessionId) {
          startSessionWaitLoop(currentSessionId, mountGeneration);
        }
        return;
      }
      if (
        method === "ui/notifications/size-changed" &&
        isOuterCapabilityAllowed("sizeChanged")
      ) {
        postToOuter({
          jsonrpc: "2.0",
          method: "ui/notifications/size-changed",
          params,
        });
      }
      return;
    }

    const innerId = data.id;
    if (typeof innerId !== "number" && typeof innerId !== "string") return;

    if (method === "ui/initialize") {
      if (!mounted && mountGeneration > 0) return;
      if (
        typeof params.protocolVersion !== "string" ||
        params.protocolVersion !== MCP_APPS_PROTOCOL_VERSION
      ) {
        replyToInner(innerId, {
          error: {
            code: -32602,
            message: `Unsupported or missing MCP Apps protocolVersion (expected "${MCP_APPS_PROTOCOL_VERSION}").`,
          },
        });
        return;
      }
      if (mountingHttp) {
        mountingHttp = false;
        clearHttpFallbackTimer();
      }
      replyToInner(innerId, {
        result: {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: {
            name: "ipab-session-host",
            version: "0.1.0",
          },
          hostCapabilities: computeInnerHostCapabilities(),
          hostContext: { ...cachedHostContext },
        },
      });
      return;
    }

    if (method === "tools/call") {
      if (!mounted || !currentSessionId) {
        replyToInner(innerId, {
          error: {
            code: -32000,
            message: "No active IPAB session bound to this viewport.",
          },
        });
        return;
      }
      const boundSessionId = currentSessionId;
      const boundGeneration = mountGeneration;
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs = isRecord(params.arguments) ? params.arguments : {};
      void sendOuterRequest("tools/call", {
        name: "session_ui_call",
        arguments: {
          sessionId: boundSessionId,
          tool: toolName,
          arguments: toolArgs,
        },
      }).then(
        (result) => {
          if (disposed || mountGeneration !== boundGeneration) return;
          replyToInner(innerId, { result });
        },
        (error: unknown) => {
          if (disposed || mountGeneration !== boundGeneration) return;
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

    if (method === "resources/read") {
      if (!mounted || !currentSessionId) {
        replyToInner(innerId, {
          error: {
            code: -32000,
            message: "No active IPAB session bound to this viewport.",
          },
        });
        return;
      }
      const boundSessionId = currentSessionId;
      const boundGeneration = mountGeneration;
      const uri = typeof params.uri === "string" ? params.uri : "";
      void sendOuterRequest("tools/call", {
        name: "session_ui_read_resource",
        arguments: {
          sessionId: boundSessionId,
          uri,
        },
      }).then(
        (result) => {
          if (disposed || mountGeneration !== boundGeneration) return;
          if (isRecord(result) && result.isError === true) {
            replyToInner(innerId, {
              error: {
                code: -32002,
                message: extractRpcErrorMessage(
                  result,
                  `Failed to read resource "${uri}".`,
                ),
              },
            });
            return;
          }
          if (
            isRecord(result) &&
            isRecord(result.structuredContent) &&
            Array.isArray(result.structuredContent.contents)
          ) {
            const unwrapped: Record<string, unknown> = {
              contents: result.structuredContent.contents,
              ...(result.structuredContent._meta !== undefined
                ? { _meta: result.structuredContent._meta }
                : {}),
            };
            replyToInner(innerId, { result: unwrapped });
            return;
          }
          replyToInner(innerId, { result });
        },
        (error: unknown) => {
          if (disposed || mountGeneration !== boundGeneration) return;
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

    if (method === "ui/update-model-context") {
      if (!isOuterCapabilityAllowed("updateModelContext")) {
        replyToInner(innerId, {
          error: {
            code: -32601,
            message:
              "Outer host does not support ui/update-model-context capability.",
          },
        });
        return;
      }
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

    if (method === "ui/message") {
      if (!isOuterCapabilityAllowed("message")) {
        replyToInner(innerId, {
          error: {
            code: -32601,
            message: "Outer host does not support ui/message capability.",
          },
        });
        return;
      }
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

    if (method === "ui/open-link") {
      if (!isOuterCapabilityAllowed("openLinks")) {
        replyToInner(innerId, {
          error: {
            code: -32601,
            message: "Outer host does not support ui/open-link capability.",
          },
        });
        return;
      }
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
    mountingHttp = false;
    clearMountTimer();
    clearHttpFallbackTimer();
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
      if (isRecord(initResult) && isRecord(initResult.hostCapabilities)) {
        outerHostCapabilities = { ...initResult.hostCapabilities };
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
        mountMode,
        httpFrameBlocked,
        hostContext: { ...cachedHostContext },
      };
    },

    reportFrameError,
    reportCspViolation,
    retry,
    dispose,
  };
}

/**
 * Render the static HTML shell for `ui://ipab/session-host`.
 * Zero external network dependencies (strict CSP allowing only loopback `http://127.0.0.1:*` in `frameDomains`).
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
#ipab-shell-reload{padding:4px 10px;border:1px solid ButtonBorder;border-radius:4px;background:ButtonFace;color:ButtonText;font:inherit;cursor:pointer}
#ipab-shell-reload[hidden]{display:none}
#ipab-shell-web-url{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;user-select:all;word-break:break-all}
#ipab-app-frame{width:100%;height:100%;border:0;display:block;background:transparent}
</style>
</head>
<body>
<div id="ipab-shell-status">Connecting to IPAB session...</div>
<iframe id="ipab-app-frame" sandbox="allow-scripts allow-forms"></iframe>
<div id="ipab-shell-fallback" hidden><span id="ipab-shell-fallback-hint" hidden>Use session_call to continue.</span><button id="ipab-shell-reload" type="button" hidden>Reload</button><a id="ipab-shell-web" target="_blank" rel="noopener noreferrer" hidden>Open Web UI</a><code id="ipab-shell-web-url" hidden></code></div>
<script>
(function(){
  "use strict";
  var PROTOCOL_VERSION = ${JSON.stringify(MCP_APPS_PROTOCOL_VERSION)};
  var frame = document.getElementById("ipab-app-frame");
  var statusEl = document.getElementById("ipab-shell-status");
  var fallbackEl = document.getElementById("ipab-shell-fallback");
  var fallbackHint = document.getElementById("ipab-shell-fallback-hint");
  var reloadBtn = document.getElementById("ipab-shell-reload");
  var webLink = document.getElementById("ipab-shell-web");
  var webUrlEl = document.getElementById("ipab-shell-web-url");
  var mountTimer;
  var httpFallbackTimer;
  var currentWebUrl = null;
  var currentFrameUrl = null;
  var currentSessionId = null;
  var currentViewUri = null;
  var lastTarget = null;
  var allowHttpRefresh = false;
  var mounted = false;
  var mountMode = "idle";
  var mountingHttp = false;
  var httpFrameBlocked = false;
  var innerInitialized = false;
  var mountGeneration = 0;
  var disposed = false;
  var nextOuterId = 1;
  var cachedHostContext = {};
  var outerHostCapabilities = null;
  var pendingToolInput = null;
  var pendingToolResult = null;
  var pendingOuter = new Map();
  var pendingTeardowns = new Map();

  function isRecord(v){ return v !== null && typeof v === "object" && !Array.isArray(v); }
  function isOuterCapAllowed(name){
    if (outerHostCapabilities === null) return true;
    return Object.prototype.hasOwnProperty.call(outerHostCapabilities, name) &&
      outerHostCapabilities[name] !== false &&
      outerHostCapabilities[name] !== undefined;
  }
  function computeInnerCaps(){
    var caps = { serverTools: {}, serverResources: {} };
    var embeddedViewsForbidden = false;
    if (outerHostCapabilities !== null) {
      var keys = ["message", "updateModelContext", "openLinks", "sizeChanged"];
      for (var i = 0; i < keys.length; i++) {
        if (isOuterCapAllowed(keys[i])) caps[keys[i]] = outerHostCapabilities[keys[i]];
      }
      var outerEmbedded = outerHostCapabilities.embeddedViews;
      if (outerEmbedded === false || (isRecord(outerEmbedded) && outerEmbedded.srcdoc === false)) {
        embeddedViewsForbidden = true;
      }
    }
    caps.embeddedViews = embeddedViewsForbidden
      ? { srcdoc: false }
      : { srcdoc: true, nestedLevel: 2 };
    return caps;
  }
  function extractErrMsg(res, fallback){
    if (!isRecord(res)) return fallback;
    if (isRecord(res.structuredContent) && isRecord(res.structuredContent.error) && typeof res.structuredContent.error.message === "string") {
      return res.structuredContent.error.message;
    }
    return extractHtml(res) || fallback;
  }
  function webUrlFrom(src){
    if (!isRecord(src) || typeof src.webUrl !== "string") return null;
    try {
      var url = new URL(src.webUrl);
      return url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password ? url.href : null;
    } catch (_) { return null; }
  }
  function frameUrlFrom(src){
    if (!isRecord(src) || typeof src.frameUrl !== "string") return null;
    try {
      var url = new URL(src.frameUrl);
      return url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password && url.pathname.indexOf("/ui/r/") === 0 ? url.href : null;
    } catch (_) { return null; }
  }
  function isLoopbackUri(uri){
    try {
      var u = new URL(uri);
      return u.protocol === "http:" && u.hostname === "127.0.0.1";
    } catch (_) { return false; }
  }
  function showFallback(url, degraded){
    currentWebUrl = url;
    var isDegraded = Boolean(degraded);
    if (fallbackHint) fallbackHint.hidden = !isDegraded;
    if (reloadBtn) reloadBtn.hidden = !(isDegraded && Boolean(lastTarget));
    webLink.hidden = !url;
    if (url) webLink.href = url;
    else webLink.removeAttribute("href");
    if (webUrlEl) {
      webUrlEl.hidden = !url;
      webUrlEl.textContent = url || "";
    }
    fallbackEl.hidden = !(isDegraded || url);
  }
  function markFrameUnavailable(){
    if (disposed) return;
    clearTimeout(mountTimer);
    clearTimeout(httpFallbackTimer);
    mountingHttp = false;
    mounted = false;
    mountMode = "idle";
    setStatus("Embedded App UI is unavailable. Open the Web UI or use session_call to continue.", true);
    showFallback(currentWebUrl, true);
  }
  function fallbackFromHttp(gen, reason){
    if (disposed || !mountingHttp || gen !== mountGeneration || !currentSessionId) return;
    clearTimeout(httpFallbackTimer);
    mountingHttp = false;
    var failedUrl = currentFrameUrl;
    var effectiveReason = reason || "timeout";
    var canRefresh = allowHttpRefresh && !httpFrameBlocked && effectiveReason !== "csp";
    fetchAndMount(currentSessionId, currentViewUri, currentWebUrl, {
      allowHttpUpgrade: canRefresh,
      failedFrameUrl: failedUrl,
      reason: effectiveReason
    });
  }
  function frameFailed(){
    if (disposed) return;
    if (mountingHttp) {
      fallbackFromHttp(mountGeneration, "error");
      return;
    }
    if (!mounted && mountMode === "idle") return;
    markFrameUnavailable();
  }
  frame.addEventListener("error", frameFailed);
  if (reloadBtn && typeof reloadBtn.addEventListener === "function") {
    reloadBtn.addEventListener("click", function(){
      if (disposed || !lastTarget) return;
      fetchAndMount(lastTarget.sessionId, lastTarget.viewUri, lastTarget.webUrl, {
        allowHttpUpgrade: !httpFrameBlocked,
        failedFrameUrl: null,
        reason: "retry"
      });
    });
  }
  window.addEventListener("securitypolicyviolation", function(ev){
    if (disposed || !mountingHttp) return;
    var dir = ev && typeof ev.effectiveDirective === "string" ? ev.effectiveDirective.toLowerCase() : (ev && typeof ev.violatedDirective === "string" ? ev.violatedDirective.toLowerCase() : "");
    var uri = ev && typeof ev.blockedURI === "string" ? ev.blockedURI : "";
    var matchesDir = dir.indexOf("frame-src") !== -1 || dir.indexOf("child-src") !== -1 || dir.indexOf("default-src") !== -1;
    var matchesUri = uri.length > 0 && ((currentFrameUrl && (currentFrameUrl.indexOf(uri) === 0 || uri.indexOf(currentFrameUrl) === 0)) || isLoopbackUri(uri));
    if (matchesDir || matchesUri || (dir === "" && uri === "")) {
      httpFrameBlocked = true;
      fallbackFromHttp(mountGeneration, "csp");
    }
  });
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
    var meta = isRecord(params._meta) ? params._meta : {};
    var call = meta["io.ipab/session-call"];
    var system = meta["io.ipab/session-view"];
    var src = isRecord(call) && call.version === 1 && typeof call.sessionId === "string" && typeof call.tool === "string"
      ? call : isRecord(system) && system.version === 1 ? (isRecord(params.structuredContent) ? params.structuredContent : params) : {};
    var sid = typeof src.sessionId === "string" && src.sessionId.trim() ? src.sessionId.trim() : null;
    var uri = typeof src.viewUri === "string" && src.viewUri.trim() ? src.viewUri.trim() : null;
    return { sessionId: sid, viewUri: uri, webUrl: webUrlFrom(src), frameUrl: frameUrlFrom(src) };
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
  function mountHttp(sessionId, viewUri, webUrl, frameUrl, allowRefresh){
    clearTimeout(mountTimer);
    clearTimeout(httpFallbackTimer);
    var gen = ++mountGeneration;
    currentSessionId = sessionId;
    currentViewUri = viewUri;
    currentFrameUrl = frameUrl;
    lastTarget = { sessionId: sessionId, viewUri: viewUri, webUrl: webUrl };
    allowHttpRefresh = Boolean(allowRefresh);
    mounted = false;
    innerInitialized = false;
    mountingHttp = true;
    mountMode = "http";
    setStatus("Loading session " + sessionId + "...", false);
    showFallback(webUrl, false);
    try {
      httpFallbackTimer = setTimeout(function(){ fallbackFromHttp(gen, "timeout"); }, 8000);
      if (typeof frame.removeAttribute === "function") frame.removeAttribute("srcdoc");
      frame.src = frameUrl;
      mounted = true;
    } catch (err) {
      clearTimeout(httpFallbackTimer);
      mountingHttp = false;
      fetchAndMount(sessionId, viewUri, webUrl, {
        allowHttpUpgrade: Boolean(allowRefresh) && !httpFrameBlocked,
        failedFrameUrl: frameUrl,
        reason: "error"
      });
    }
  }
  function fetchAndMount(sessionId, viewUri, webUrl, opts){
    clearTimeout(mountTimer);
    clearTimeout(httpFallbackTimer);
    var wasHttp = mountMode === "http" || mountingHttp;
    mountingHttp = false;
    allowHttpRefresh = false;
    currentFrameUrl = null;
    mounted = false;
    mountMode = "idle";
    innerInitialized = false;
    if (wasHttp) {
      try {
        if (typeof frame.removeAttribute === "function") frame.removeAttribute("srcdoc");
        frame.src = "about:blank";
      } catch (_) {}
    }
    var gen = ++mountGeneration;
    currentSessionId = sessionId;
    currentViewUri = viewUri;
    lastTarget = { sessionId: sessionId, viewUri: viewUri, webUrl: webUrl };
    setStatus("Loading session " + sessionId + "...", false);
    showFallback(webUrl, false);
    var args = { sessionId: sessionId };
    if (viewUri !== null) args.viewUri = viewUri;
    sendOuterRequest("tools/call", { name: "session_ui_fetch", arguments: args }).then(function(res){
      if (disposed || gen !== mountGeneration) return;
      var structured = isRecord(res) && isRecord(res.structuredContent) ? res.structuredContent : null;
      var resolvedWebUrl = (structured ? webUrlFrom(structured) : null) || webUrl;
      var resolvedViewUri = (structured && typeof structured.viewUri === "string") ? structured.viewUri : viewUri;
      var resolvedFrameUrl = structured ? frameUrlFrom(structured) : null;
      lastTarget = { sessionId: sessionId, viewUri: resolvedViewUri, webUrl: resolvedWebUrl };
      if (isRecord(res) && res.isError === true) {
        setStatus(extractHtml(res) || "Failed to load session UI.", true);
        showFallback(resolvedWebUrl, true);
        return;
      }
      var shouldUpgradeHttp =
        opts &&
        opts.allowHttpUpgrade &&
        !httpFrameBlocked &&
        resolvedFrameUrl !== null &&
        (opts.failedFrameUrl === null ||
          resolvedFrameUrl !== opts.failedFrameUrl ||
          opts.reason === "error");
      if (shouldUpgradeHttp) {
        mountHttp(sessionId, resolvedViewUri, resolvedWebUrl, resolvedFrameUrl, false);
        return;
      }
      var html = extractHtml(res);
      if (html === null) {
        setStatus("Session did not return HTML content.", true);
        showFallback(resolvedWebUrl, true);
        return;
      }
      showFallback(resolvedWebUrl, false);
      try {
        mountTimer = setTimeout(function(){ if (gen === mountGeneration) markFrameUnavailable(); }, 10000);
        if (typeof frame.removeAttribute === "function") frame.removeAttribute("src");
        frame.srcdoc = html;
        currentSessionId = sessionId;
        currentViewUri = resolvedViewUri;
        mounted = true;
        mountMode = "srcdoc";
      } catch (err) {
        currentSessionId = null;
        currentViewUri = null;
        mountMode = "idle";
        markFrameUnavailable();
      }
    }, function(err){
      if (disposed || gen !== mountGeneration) return;
      setStatus((err && err.message) ? err.message : String(err), true);
      showFallback(currentWebUrl, true);
    });
  }
  function mountSession(sessionId, viewUri, webUrl, frameUrl){
    lastTarget = { sessionId: sessionId, viewUri: viewUri, webUrl: webUrl };
    if (frameUrl && !httpFrameBlocked) {
      mountHttp(sessionId, viewUri, webUrl, frameUrl, true);
      return;
    }
    fetchAndMount(sessionId, viewUri, webUrl, {
      allowHttpUpgrade: !httpFrameBlocked,
      failedFrameUrl: null,
      reason: "initial"
    });
  }
  function startSessionWaitLoop(boundSessionId, boundGen){
    var lastSeq = 0;
    function step(){
      if (disposed || !mounted || !innerInitialized || currentSessionId !== boundSessionId || mountGeneration !== boundGen) return;
      sendOuterRequest("tools/call", {
        name: "session_ui_wait",
        arguments: { sessionId: boundSessionId, afterSeq: lastSeq, timeoutMs: 15000 }
      }).then(function(res){
        if (disposed || !mounted || currentSessionId !== boundSessionId || mountGeneration !== boundGen) return;
        if (!isRecord(res) || res.isError === true) return;
        var ev = isRecord(res.structuredContent) ? res.structuredContent : res;
        if (!isRecord(ev) || typeof ev.status !== "string") return;
        var seq = (typeof ev.eventSeq === "number" && Number.isFinite(ev.eventSeq)) ? ev.eventSeq : lastSeq;
        var isNew = ev.changed === true || seq > lastSeq;
        if (seq > lastSeq) lastSeq = seq;
        if (isNew || ev.status === "finished" || ev.status === "crashed" || ev.status === "interrupted" || ev.status === "disconnected") {
          postInner({
            jsonrpc: "2.0",
            method: "ui/notifications/session-updated",
            params: {
              sessionId: typeof ev.sessionId === "string" ? ev.sessionId : boundSessionId,
              eventSeq: seq,
              status: ev.status,
              revision: typeof ev.revision === "number" ? ev.revision : null,
              targetBaseCid: typeof ev.targetBaseCid === "string" ? ev.targetBaseCid : null,
              saved: Boolean(ev.saved),
              outputCid: typeof ev.outputCid === "string" ? ev.outputCid : null,
              error: typeof ev.error === "string" ? ev.error : null
            }
          });
        }
        if (ev.status === "finished" || ev.status === "crashed" || ev.status === "interrupted" || ev.status === "disconnected") return;
        step();
      }, function(){
        // Stop wait loop on host error or unsupported tool.
      });
    }
    step();
  }
  function cleanup(){
    if (disposed) return;
    disposed = true;
    mountingHttp = false;
    clearTimeout(mountTimer);
    clearTimeout(httpFallbackTimer);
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
        if (mounted && innerInitialized) postInner({ jsonrpc: "2.0", method: method, params: params });
        else pendingToolInput = params;
        return;
      }
      if (method === "ui/notifications/tool-result") {
        var target = extractTarget(params);
        var unwrapped = params;
        if (!target.sessionId) {
          if (mounted && innerInitialized) postInner({ jsonrpc: "2.0", method: method, params: unwrapped });
          else pendingToolResult = unwrapped;
          return;
        }
        var unchanged = mounted && currentSessionId === target.sessionId && (target.viewUri === null || currentViewUri === target.viewUri);
        if (unchanged) {
          if (innerInitialized) postInner({ jsonrpc: "2.0", method: method, params: unwrapped });
          else pendingToolResult = unwrapped;
          return;
        }
        pendingToolResult = unwrapped;
        mountSession(target.sessionId, target.viewUri, target.webUrl, target.frameUrl);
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
          innerInitialized = true;
          mountingHttp = false;
          clearTimeout(mountTimer);
          clearTimeout(httpFallbackTimer);
          setStatus("", false);
          fallbackEl.hidden = true;
          if (fallbackHint) fallbackHint.hidden = true;
          if (reloadBtn) reloadBtn.hidden = true;
          if (pendingToolInput !== null) {
            var inputReplay = pendingToolInput;
            pendingToolInput = null;
            postInner({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: inputReplay });
          }
          if (pendingToolResult !== null) {
            var resultReplay = pendingToolResult;
            pendingToolResult = null;
            postInner({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: resultReplay });
          }
          if (currentSessionId) {
            startSessionWaitLoop(currentSessionId, mountGeneration);
          }
          return;
        }
        if (method === "ui/notifications/size-changed" && isOuterCapAllowed("sizeChanged")) {
          var sizeParams = isRecord(data.params) ? data.params : {};
          postOuter({ jsonrpc: "2.0", method: method, params: sizeParams });
        }
        return;
      }
      var innerId = data.id;
      var innerParams = isRecord(data.params) ? data.params : {};
      if (method === "ui/initialize") {
        if (!mounted && mountGeneration > 0) return;
        if (typeof innerParams.protocolVersion !== "string" || innerParams.protocolVersion !== PROTOCOL_VERSION) {
          postInner({
            jsonrpc: "2.0",
            id: innerId,
            error: { code: -32602, message: "Unsupported or missing MCP Apps protocolVersion (expected " + PROTOCOL_VERSION + ")." }
          });
          return;
        }
        if (mounted && mountingHttp) {
          mountingHttp = false;
          clearTimeout(httpFallbackTimer);
        }
        postInner({
          jsonrpc: "2.0",
          id: innerId,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            hostInfo: { name: "ipab-session-host", version: "0.1.0" },
            hostCapabilities: computeInnerCaps(),
            hostContext: Object.assign({}, cachedHostContext)
          }
        });
        return;
      }
      if (method === "tools/call") {
        if (!mounted || !currentSessionId) {
          postInner({ jsonrpc: "2.0", id: innerId, error: { code: -32000, message: "No active IPAB session" } });
          return;
        }
        var boundSessionId = currentSessionId;
        var boundGen = mountGeneration;
        var toolName = typeof innerParams.name === "string" ? innerParams.name : "";
        var toolArgs = isRecord(innerParams.arguments) ? innerParams.arguments : {};
        sendOuterRequest("tools/call", {
          name: "session_ui_call",
          arguments: { sessionId: boundSessionId, tool: toolName, arguments: toolArgs }
        }).then(function(result){
          if (disposed || mountGeneration !== boundGen) return;
          postInner({ jsonrpc: "2.0", id: innerId, result: result });
        }, function(err){
          if (disposed || mountGeneration !== boundGen) return;
          postInner({ jsonrpc: "2.0", id: innerId, error: err });
        });
        return;
      }
      if (method === "resources/read") {
        if (!mounted || !currentSessionId) {
          postInner({ jsonrpc: "2.0", id: innerId, error: { code: -32000, message: "No active IPAB session" } });
          return;
        }
        var resSessionId = currentSessionId;
        var resGen = mountGeneration;
        var resUri = typeof innerParams.uri === "string" ? innerParams.uri : "";
        sendOuterRequest("tools/call", {
          name: "session_ui_read_resource",
          arguments: { sessionId: resSessionId, uri: resUri }
        }).then(function(result){
          if (disposed || mountGeneration !== resGen) return;
          if (isRecord(result) && result.isError === true) {
            postInner({ jsonrpc: "2.0", id: innerId, error: { code: -32002, message: extractErrMsg(result, "Failed to read resource: " + resUri) } });
            return;
          }
          if (isRecord(result) && isRecord(result.structuredContent) && Array.isArray(result.structuredContent.contents)) {
            var resOut = { contents: result.structuredContent.contents };
            if (result.structuredContent._meta !== undefined) resOut._meta = result.structuredContent._meta;
            postInner({ jsonrpc: "2.0", id: innerId, result: resOut });
            return;
          }
          postInner({ jsonrpc: "2.0", id: innerId, result: result });
        }, function(err){
          postInner({ jsonrpc: "2.0", id: innerId, error: err });
        });
        return;
      }
      if (method === "ui/update-model-context") {
        if (!isOuterCapAllowed("updateModelContext")) {
          postInner({ jsonrpc: "2.0", id: innerId, error: { code: -32601, message: "Outer host does not support ui/update-model-context" } });
          return;
        }
        sendOuterRequest(method, innerParams).then(function(result){
          postInner({ jsonrpc: "2.0", id: innerId, result: result });
        }, function(err){
          postInner({ jsonrpc: "2.0", id: innerId, error: err });
        });
        return;
      }
      if (method === "ui/message") {
        if (!isOuterCapAllowed("message")) {
          postInner({ jsonrpc: "2.0", id: innerId, error: { code: -32601, message: "Outer host does not support ui/message" } });
          return;
        }
        sendOuterRequest(method, innerParams).then(function(result){
          postInner({ jsonrpc: "2.0", id: innerId, result: result });
        }, function(err){
          postInner({ jsonrpc: "2.0", id: innerId, error: err });
        });
        return;
      }
      if (method === "ui/open-link") {
        if (!isOuterCapAllowed("openLinks")) {
          postInner({ jsonrpc: "2.0", id: innerId, error: { code: -32601, message: "Outer host does not support ui/open-link" } });
          return;
        }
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
    if (isRecord(initResult) && isRecord(initResult.hostCapabilities)) {
      outerHostCapabilities = Object.assign({}, initResult.hostCapabilities);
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
