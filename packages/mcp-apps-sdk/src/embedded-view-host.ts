import type {
  McpAppHostCapabilities,
  McpAppMessageEventLike,
  McpAppParentTargetLike,
  McpAppViewClient,
} from "./view.js";

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView protocol.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export const EMBEDDED_VIEW_PROTOCOL = "ipab.embedded-view/v1" as const;

const DEFAULT_TOOL_NAME = "ipab_embedded_view_load";
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_CACHE_ENTRIES = 16;
const MIN_RESIZE_HEIGHT = 1;
const MAX_RESIZE_HEIGHT = 10_000;

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView support status.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export type EmbeddedViewSupportStatus = "supported" | "unsupported" | "unknown";

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView support result.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface EmbeddedViewSupportResult {
  readonly status: EmbeddedViewSupportStatus;
  readonly reason?: string;
  readonly nestedLevel?: number;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView host status.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export type EmbeddedViewHostStatus =
  "idle" | "loading" | "mounting" | "ready" | "error" | "unsupported";

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView host state.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface EmbeddedViewHostState {
  readonly status: EmbeddedViewHostStatus;
  readonly cid: string | null;
  readonly entry: string | null;
  readonly cacheHit: boolean;
  readonly height: number | null;
  readonly error: string | null;
  readonly mountSeq: number;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewIframeContentWindowLike {
  postMessage(message: unknown, targetOrigin: string): void;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewStyleLike {
  width: string;
  height: string;
  border: string;
  display: string;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewIframeLike {
  readonly contentWindow: EmbeddedViewIframeContentWindowLike | null;
  readonly style: EmbeddedViewStyleLike;
  srcdoc: string;
  setAttribute(name: string, value: string): void;
  remove(): void;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewContainerLike {
  appendChild(child: EmbeddedViewIframeLike): unknown;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewDocumentLike {
  createElement(tagName: "iframe"): EmbeddedViewIframeLike;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewWindowLike {
  addEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
  readonly crypto?: { readonly randomUUID?: () => string };
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView host options.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface CreateEmbeddedViewHostOptions {
  readonly client: Pick<McpAppViewClient, "callTool"> & {
    readonly hostCapabilities?: McpAppHostCapabilities;
  };
  readonly container: EmbeddedViewContainerLike;
  readonly toolName?: string;
  readonly timeoutMs?: number;
  readonly maxCacheEntries?: number;
  readonly onStateChange?: (state: EmbeddedViewHostState) => void;
  readonly onResize?: (height: number) => void;
  readonly onError?: (
    message: string,
    detail?: { readonly code?: string },
  ) => void;
  readonly window?: EmbeddedViewWindowLike;
  readonly document?: EmbeddedViewDocumentLike;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView mount params.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface EmbeddedViewMountParams {
  readonly cid: string;
  readonly entry: string;
  readonly payload?: unknown;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView host.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface EmbeddedViewHost {
  readonly state: EmbeddedViewHostState;
  readonly capability: EmbeddedViewSupportResult;
  mount(params: EmbeddedViewMountParams): Promise<void>;
  update(payload: unknown): void;
  unmount(): void;
  clearCache(): void;
  invalidate(cid: string, entry: string): void;
  dispose(): void;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewResizeObserverLike {
  observe(target: unknown): void;
  disconnect(): void;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewChildErrorEventLike {
  readonly message?: string;
  readonly error?: unknown;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewChildRejectionEventLike {
  readonly reason?: unknown;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewChildWindowLike {
  readonly parent: McpAppParentTargetLike;
  addEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
  addEventListener(
    type: "error",
    listener: (event: EmbeddedViewChildErrorEventLike) => void,
  ): void;
  addEventListener(
    type: "unhandledrejection",
    listener: (event: EmbeddedViewChildRejectionEventLike) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
  removeEventListener(
    type: "error",
    listener: (event: EmbeddedViewChildErrorEventLike) => void,
  ): void;
  removeEventListener(
    type: "unhandledrejection",
    listener: (event: EmbeddedViewChildRejectionEventLike) => void,
  ): void;
  readonly ResizeObserver?: new (
    callback: () => void,
  ) => EmbeddedViewResizeObserverLike;
}

/** @deprecated Legacy single-file `srcdoc` EmbeddedView type. Use `createEmbeddedSessionHostBridge` instead. */
export interface EmbeddedViewChildDocumentLike {
  readonly documentElement?: { readonly scrollHeight: number } | null;
  readonly body?: { readonly scrollHeight: number } | null;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView client options.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface ConnectEmbeddedViewOptions {
  readonly onRender: (payload: unknown) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
  readonly autoResize?: boolean;
  readonly window?: EmbeddedViewChildWindowLike;
  readonly document?: EmbeddedViewChildDocumentLike;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView client.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface EmbeddedViewClient {
  reportHeight(height: number): void;
  reportError(message: string, code?: string): void;
  dispose(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeClientEntry(entry: string): string {
  const parts = entry.split("/").filter((seg) => seg !== "" && seg !== ".");
  return parts.length > 0 ? parts.join("/") : entry;
}

function makeCacheKey(cid: string, entry: string): string {
  return `${cid}\0${normalizeClientEntry(entry)}`;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView capability detector.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function detectEmbeddedViewSupport(
  hostCapabilities?: McpAppHostCapabilities,
): EmbeddedViewSupportResult {
  if (!isRecord(hostCapabilities)) {
    return {
      status: "unknown",
      reason:
        "Host did not advertise embeddedViews capability; will probe at mount time.",
    };
  }

  const raw = hostCapabilities["embeddedViews"];
  if (raw === false) {
    return {
      status: "unsupported",
      reason:
        "Current MCP host explicitly disables nested srcdoc embedded views.",
    };
  }

  if (isRecord(raw)) {
    if (raw["srcdoc"] === false) {
      return {
        status: "unsupported",
        reason:
          "Current MCP host explicitly disables nested srcdoc embedded views.",
      };
    }
    if (raw["srcdoc"] === true) {
      const nestedLevel =
        typeof raw["nestedLevel"] === "number" &&
        Number.isFinite(raw["nestedLevel"])
          ? raw["nestedLevel"]
          : undefined;
      return {
        status: "supported",
        ...(nestedLevel !== undefined ? { nestedLevel } : {}),
      };
    }
  }

  return {
    status: "unknown",
    reason:
      "Host did not advertise embeddedViews capability; will probe at mount time.",
  };
}

let fallbackInstanceCounter = 0;

function generateInstanceId(win: EmbeddedViewWindowLike): string {
  if (typeof win.crypto?.randomUUID === "function") {
    return win.crypto.randomUUID();
  }
  fallbackInstanceCounter += 1;
  return `ev-${String(fallbackInstanceCounter)}-${Math.random().toString(36).slice(2, 10)}`;
}

function extractToolErrorMessage(
  result: Readonly<Record<string, unknown>>,
): string {
  const content = result["content"];
  if (Array.isArray(content)) {
    for (const item of content) {
      if (
        isRecord(item) &&
        item["type"] === "text" &&
        typeof item["text"] === "string" &&
        item["text"].trim().length > 0
      ) {
        return item["text"];
      }
    }
  }
  return "Failed to load embedded view.";
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView host.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function createEmbeddedViewHost(
  options: CreateEmbeddedViewHostOptions,
): EmbeddedViewHost {
  const globals = globalThis as unknown as {
    readonly window?: EmbeddedViewWindowLike;
    readonly document?: EmbeddedViewDocumentLike;
  };
  const resolvedWin = options.window ?? globals.window;
  const resolvedDoc = options.document ?? globals.document;
  if (!resolvedWin || !resolvedDoc) {
    throw new Error("Embedded view host requires browser window and document.");
  }
  const win: EmbeddedViewWindowLike = resolvedWin;
  const doc: EmbeddedViewDocumentLike = resolvedDoc;

  const toolName = options.toolName ?? DEFAULT_TOOL_NAME;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxCacheEntries = Math.max(
    1,
    options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES,
  );
  const capability = detectEmbeddedViewSupport(options.client.hostCapabilities);

  const cache = new Map<string, string>();
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  let currentMountSeq = 0;
  let activeKey: string | null = null;
  let activeInstanceId: string | null = null;
  let activeIframe: EmbeddedViewIframeLike | null = null;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingPayload: unknown = undefined;

  let currentState: EmbeddedViewHostState = {
    status: "idle",
    cid: null,
    entry: null,
    cacheHit: false,
    height: null,
    error: null,
    mountSeq: 0,
  };

  function setState(next: EmbeddedViewHostState): void {
    currentState = next;
    options.onStateChange?.(next);
  }

  function clearHandshakeTimer(): void {
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer);
      handshakeTimer = undefined;
    }
  }

  function removeActiveIframe(): void {
    clearHandshakeTimer();
    if (activeIframe !== null) {
      activeIframe.remove();
      activeIframe = null;
    }
    activeInstanceId = null;
  }

  function cacheGet(key: string): string | undefined {
    const html = cache.get(key);
    if (html === undefined) return undefined;
    cache.delete(key);
    cache.set(key, html);
    return html;
  }

  function cacheSet(key: string, html: string): void {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= maxCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(key, html);
  }

  function sendRender(payload: unknown): void {
    if (activeIframe === null || activeInstanceId === null) return;
    const targetWindow = activeIframe.contentWindow;
    if (!targetWindow) return;
    targetWindow.postMessage(
      {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "render",
        instanceId: activeInstanceId,
        payload,
      },
      "*",
    );
  }

  function buildTimeoutMessage(): string {
    const base = `Embedded view timed out after ${String(timeoutMs)}ms waiting for ready handshake.`;
    if (capability.status === "unknown") {
      return `${base} The current MCP host did not advertise embeddedViews support; nested srcdoc iframes may be restricted by the host.`;
    }
    if (capability.nestedLevel !== undefined && capability.nestedLevel >= 2) {
      return `${base} Running inside nested session host (level ${String(capability.nestedLevel)}); check host policy or open in Daemon Web UI.`;
    }
    return base;
  }

  function onMessage(event: McpAppMessageEventLike): void {
    if (disposed || activeIframe === null || activeInstanceId === null) {
      return;
    }
    const activeWindow = activeIframe.contentWindow;
    if (!activeWindow || event.source !== activeWindow) {
      return;
    }
    const data = event.data;
    if (!isRecord(data) || data["protocol"] !== EMBEDDED_VIEW_PROTOCOL) {
      return;
    }

    const msgInstanceId = data["instanceId"];
    if (msgInstanceId !== undefined) {
      if (
        typeof msgInstanceId !== "string" ||
        msgInstanceId !== activeInstanceId
      ) {
        return;
      }
    }

    const type = data["type"];
    if (type === "ready") {
      clearHandshakeTimer();
      setState({
        ...currentState,
        status: "ready",
        error: null,
      });
      sendRender(pendingPayload);
      return;
    }

    if (type === "resize") {
      const rawHeight = data["height"];
      if (
        typeof rawHeight !== "number" ||
        !Number.isFinite(rawHeight) ||
        rawHeight <= 0
      ) {
        return;
      }
      const clampedHeight = Math.min(
        MAX_RESIZE_HEIGHT,
        Math.max(MIN_RESIZE_HEIGHT, rawHeight),
      );
      activeIframe.style.height = `${String(clampedHeight)}px`;
      setState({
        ...currentState,
        height: clampedHeight,
      });
      options.onResize?.(clampedHeight);
      return;
    }

    if (type === "error") {
      clearHandshakeTimer();
      const message =
        typeof data["message"] === "string" && data["message"].trim().length > 0
          ? data["message"]
          : "Embedded view reported an error.";
      const code = typeof data["code"] === "string" ? data["code"] : undefined;
      setState({
        ...currentState,
        status: "error",
        error: message,
      });
      options.onError?.(message, code !== undefined ? { code } : undefined);
    }
  }

  win.addEventListener("message", onMessage);

  function mountIframe(
    seq: number,
    cid: string,
    entry: string,
    html: string,
    cacheHit: boolean,
  ): void {
    if (disposed || seq !== currentMountSeq) return;
    removeActiveIframe();

    const instanceId = generateInstanceId(win);
    const iframe = doc.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.style.width = "100%";
    iframe.style.border = "0";
    iframe.style.display = "block";
    iframe.srcdoc = html;

    activeInstanceId = instanceId;
    activeIframe = iframe;

    setState({
      status: "mounting",
      cid,
      entry,
      cacheHit,
      height: null,
      error: null,
      mountSeq: seq,
    });

    options.container.appendChild(iframe);

    handshakeTimer = setTimeout(() => {
      if (disposed || seq !== currentMountSeq) return;
      removeActiveIframe();
      const message = buildTimeoutMessage();
      setState({
        ...currentState,
        status: "error",
        error: message,
      });
      options.onError?.(message, { code: "HANDSHAKE_TIMEOUT" });
    }, timeoutMs);
  }

  async function mount(params: EmbeddedViewMountParams): Promise<void> {
    if (disposed) {
      throw new Error("Embedded view host has been disposed.");
    }

    const { cid, entry, payload } = params;
    const key = makeCacheKey(cid, entry);

    if (capability.status === "unsupported") {
      currentMountSeq += 1;
      removeActiveIframe();
      activeKey = null;
      const reason =
        capability.reason ??
        "Current MCP host explicitly disables nested srcdoc embedded views.";
      setState({
        status: "unsupported",
        cid,
        entry,
        cacheHit: false,
        height: null,
        error: reason,
        mountSeq: currentMountSeq,
      });
      options.onError?.(reason, { code: "UNSUPPORTED_HOST" });
      return;
    }

    if (activeKey === key) {
      pendingPayload = payload;
      if (currentState.status === "ready") {
        sendRender(payload);
        return;
      }
      if (
        currentState.status === "loading" ||
        currentState.status === "mounting"
      ) {
        return;
      }
    }

    const seq = ++currentMountSeq;
    activeKey = key;
    pendingPayload = payload;
    removeActiveIframe();

    const cachedHtml = cacheGet(key);
    if (cachedHtml !== undefined) {
      mountIframe(seq, cid, entry, cachedHtml, true);
      return;
    }

    setState({
      status: "loading",
      cid,
      entry,
      cacheHit: false,
      height: null,
      error: null,
      mountSeq: seq,
    });

    try {
      const result = await options.client.callTool(toolName, { cid, entry });
      if (isDisposed() || seq !== currentMountSeq) return;

      if (result.isError === true) {
        activeKey = null;
        const message = extractToolErrorMessage(result);
        setState({
          status: "error",
          cid,
          entry,
          cacheHit: false,
          height: null,
          error: message,
          mountSeq: seq,
        });
        options.onError?.(message, { code: "LOAD_FAILED" });
        return;
      }

      const structured = result.structuredContent;
      if (
        !isRecord(structured) ||
        structured["protocol"] !== EMBEDDED_VIEW_PROTOCOL ||
        typeof structured["html"] !== "string"
      ) {
        activeKey = null;
        const message =
          "Embedded view tool returned an invalid response payload.";
        setState({
          status: "error",
          cid,
          entry,
          cacheHit: false,
          height: null,
          error: message,
          mountSeq: seq,
        });
        options.onError?.(message, { code: "INVALID_RESPONSE" });
        return;
      }

      const html = structured["html"];
      cacheSet(key, html);
      mountIframe(seq, cid, entry, html, false);
    } catch (error) {
      if (isDisposed() || seq !== currentMountSeq) return;
      activeKey = null;
      const message =
        error instanceof Error
          ? error.message
          : "Failed to load embedded view.";
      setState({
        status: "error",
        cid,
        entry,
        cacheHit: false,
        height: null,
        error: message,
        mountSeq: seq,
      });
      options.onError?.(message, { code: "RPC_ERROR" });
    }
  }

  function update(payload: unknown): void {
    if (disposed || activeKey === null) return;
    pendingPayload = payload;
    if (currentState.status === "ready") {
      sendRender(payload);
    }
  }

  function unmount(): void {
    currentMountSeq += 1;
    removeActiveIframe();
    activeKey = null;
    pendingPayload = undefined;
    if (!disposed) {
      setState({
        status: "idle",
        cid: null,
        entry: null,
        cacheHit: false,
        height: null,
        error: null,
        mountSeq: currentMountSeq,
      });
    }
  }

  function clearCache(): void {
    cache.clear();
  }

  function invalidate(cid: string, entry: string): void {
    cache.delete(makeCacheKey(cid, entry));
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    currentMountSeq += 1;
    removeActiveIframe();
    activeKey = null;
    pendingPayload = undefined;
    cache.clear();
    win.removeEventListener("message", onMessage);
  }

  return {
    get state() {
      return currentState;
    },
    get capability() {
      return capability;
    },
    mount,
    update,
    unmount,
    clearCache,
    invalidate,
    dispose,
  };
}

function formatUnknownError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.length > 0) {
    return error;
  }
  return "Embedded view error";
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView child client.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function connectEmbeddedView(
  options: ConnectEmbeddedViewOptions,
): EmbeddedViewClient {
  const globals = globalThis as unknown as {
    readonly window?: EmbeddedViewChildWindowLike;
    readonly document?: EmbeddedViewChildDocumentLike;
  };
  const resolvedWin = options.window ?? globals.window;
  const doc = options.document ?? globals.document;
  if (!resolvedWin) {
    throw new Error("Embedded view client requires a browser window.");
  }
  const win: EmbeddedViewChildWindowLike = resolvedWin;

  let disposed = false;
  let activeInstanceId: string | null = null;
  let renderSeq = 0;
  let resizeObserver: EmbeddedViewResizeObserverLike | null = null;

  function postToParent(message: Record<string, unknown>): void {
    if (disposed) return;
    win.parent.postMessage(
      activeInstanceId !== null && message["instanceId"] === undefined
        ? { ...message, instanceId: activeInstanceId }
        : message,
      "*",
    );
  }

  function reportHeight(height: number): void {
    if (disposed || !Number.isFinite(height) || height <= 0) return;
    postToParent({
      protocol: EMBEDDED_VIEW_PROTOCOL,
      type: "resize",
      height: Math.round(height),
    });
  }

  function reportError(message: string, code?: string): void {
    if (disposed) return;
    postToParent({
      protocol: EMBEDDED_VIEW_PROTOCOL,
      type: "error",
      message,
      ...(code !== undefined ? { code } : {}),
    });
  }

  function measureAndReportHeight(): void {
    const height = Math.max(
      doc?.body?.scrollHeight ?? 0,
      doc?.documentElement?.scrollHeight ?? 0,
    );
    if (height > 0) {
      reportHeight(height);
    }
  }

  function onMessage(event: McpAppMessageEventLike): void {
    if (disposed || event.source !== win.parent) return;
    const data = event.data;
    if (
      !isRecord(data) ||
      data["protocol"] !== EMBEDDED_VIEW_PROTOCOL ||
      data["type"] !== "render"
    ) {
      return;
    }
    if (typeof data["instanceId"] === "string") {
      activeInstanceId = data["instanceId"];
    }
    const seq = ++renderSeq;
    try {
      const result = options.onRender(data["payload"]);
      Promise.resolve(result).then(
        () => {
          if (!disposed && seq === renderSeq && options.autoResize !== false) {
            measureAndReportHeight();
          }
        },
        (error: unknown) => {
          if (!disposed && seq === renderSeq) {
            options.onError?.(error);
            reportError(formatUnknownError(error), "RENDER_ERROR");
          }
        },
      );
    } catch (error) {
      options.onError?.(error);
      reportError(formatUnknownError(error), "RENDER_ERROR");
    }
  }

  function onWindowError(event: EmbeddedViewChildErrorEventLike): void {
    if (disposed) return;
    const err = event.error ?? event.message ?? "Uncaught error";
    options.onError?.(err);
    reportError(formatUnknownError(err), "UNCAUGHT_ERROR");
  }

  function onUnhandledRejection(
    event: EmbeddedViewChildRejectionEventLike,
  ): void {
    if (disposed) return;
    const err = event.reason ?? "Unhandled promise rejection";
    options.onError?.(err);
    reportError(formatUnknownError(err), "UNHANDLED_REJECTION");
  }

  win.addEventListener("message", onMessage);
  win.addEventListener("error", onWindowError);
  win.addEventListener("unhandledrejection", onUnhandledRejection);

  if (
    options.autoResize !== false &&
    typeof win.ResizeObserver === "function"
  ) {
    const target = doc?.documentElement ?? doc?.body;
    if (target) {
      resizeObserver = new win.ResizeObserver(() => {
        measureAndReportHeight();
      });
      resizeObserver.observe(target);
    }
  }

  postToParent({
    protocol: EMBEDDED_VIEW_PROTOCOL,
    type: "ready",
  });

  return {
    reportHeight,
    reportError,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      resizeObserver?.disconnect();
      resizeObserver = null;
      win.removeEventListener("message", onMessage);
      win.removeEventListener("error", onWindowError);
      win.removeEventListener("unhandledrejection", onUnhandledRejection);
    },
  };
}
