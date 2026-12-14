export {
  createEmbeddedSessionHostBridge,
  type CreateEmbeddedSessionHostBridgeOptions,
  type EmbeddedSessionBridgeError,
  type EmbeddedSessionBridgeErrorCode,
  type EmbeddedSessionClosedEvent,
  type EmbeddedSessionContainerLike,
  type EmbeddedSessionDocumentLike,
  type EmbeddedSessionHostBridge,
  type EmbeddedSessionIframeContentWindowLike,
  type EmbeddedSessionIframeLike,
  type EmbeddedSessionIframeStyleLike,
  type EmbeddedSessionMediaQueryListLike,
  type EmbeddedSessionReadyEvent,
  type EmbeddedSessionResizeObserverConstructorLike,
  type EmbeddedSessionResizeObserverEntryLike,
  type EmbeddedSessionResizeObserverLike,
  type EmbeddedSessionSecurityPolicyViolationEventLike,
  type EmbeddedSessionSizeChangedEvent,
  type EmbeddedSessionTransport,
  type EmbeddedSessionWindowLike,
} from "./embedded-session-host.js";
export {
  DEFAULT_EMBED_AUTO_HEIGHT_SIZING,
  DEFAULT_EMBED_CONTROL_PARAMS,
  DEFAULT_EMBED_LIMITS_CONFIG,
  EMBEDDED_SESSION_HOST_INFO,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
  IPAB_EMBED_SHELL_PROTOCOL,
  normalizeEmbedSessionOpenRequest,
  resolveEmbedControlParams,
  resolveEmbedDetachRequest,
  resolveEmbedEventsRequest,
  resolveEmbedLimitsConfig,
  resolveEmbedSizingPolicy,
  type EmbedAttachMode,
  type EmbedAutoHeightSizingPolicy,
  type EmbedContainerDimensions,
  type EmbedControlEvent,
  type EmbedControlParams,
  type EmbedControlParamsInput,
  type EmbedDegradedReason,
  type EmbedDetachDirtyPolicy,
  type EmbedDetachOutcome,
  type EmbedDetachRequest,
  type EmbedDetachResult,
  type EmbedDetachSpec,
  type EmbedDisplayMode,
  type EmbeddedContainerDimensionsWire,
  type EmbeddedHostContextPayload,
  type EmbeddedSessionFrameState,
  type EmbedErrorCode,
  type EmbedEventsRequest,
  type EmbedEventsResponse,
  type EmbedEventsSpec,
  type EmbedFixedSizingPolicy,
  type EmbedHeadlessSessionHandle,
  type EmbedJsonRpcError,
  type EmbedJsonRpcRequest,
  type EmbedJsonRpcResponse,
  type EmbedLimitsConfig,
  type EmbedMcpAppSessionHandle,
  type EmbedRpcRequest,
  type EmbedRpcResponse,
  type EmbedSessionAttachRequest,
  type EmbedSessionAttachSpec,
  type EmbedSessionHandle,
  type EmbedSessionHandleBase,
  type EmbedSessionOpenRequest,
  type EmbedSessionOpenSpec,
  type EmbedSessionSnapshot,
  type EmbedSessionStatus,
  type EmbedSessionStatusReason,
  type EmbedSessionStatusReasonCode,
  type EmbedSessionStatusReasonSource,
  type EmbedSessionTargetRequest,
  type EmbedSessionTargetSpec,
  type EmbedSessionViewSpec,
  type EmbedShellChildMessage,
  type EmbedShellParentMessage,
  type EmbedSizingPolicy,
  type EmbedSizingPolicyInput,
  type EmbedTheme,
  type EmbedUiKind,
  type EmbedWebAppSessionHandle,
  type EmbedWidthPolicy,
  type McpAppIpabHostExtension,
} from "./embedded-session-types.js";
export {
  connectEmbeddedView,
  createEmbeddedViewHost,
  detectEmbeddedViewSupport,
  EMBEDDED_VIEW_PROTOCOL,
  type ConnectEmbeddedViewOptions,
  type CreateEmbeddedViewHostOptions,
  type EmbeddedViewChildDocumentLike,
  type EmbeddedViewChildErrorEventLike,
  type EmbeddedViewChildRejectionEventLike,
  type EmbeddedViewChildWindowLike,
  type EmbeddedViewClient,
  type EmbeddedViewContainerLike,
  type EmbeddedViewDocumentLike,
  type EmbeddedViewHost,
  type EmbeddedViewHostState,
  type EmbeddedViewHostStatus,
  type EmbeddedViewIframeContentWindowLike,
  type EmbeddedViewIframeLike,
  type EmbeddedViewMountParams,
  type EmbeddedViewResizeObserverLike,
  type EmbeddedViewStyleLike,
  type EmbeddedViewSupportResult,
  type EmbeddedViewSupportStatus,
  type EmbeddedViewWindowLike,
} from "./embedded-view-host.js";
import type { McpAppIpabHostExtension } from "./embedded-session-types.js";

export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;

export interface McpAppInfo {
  readonly name: string;
  readonly version: string;
}

export interface McpAppContainerDimensions {
  readonly width?: number;
  readonly height?: number;
  readonly maxHeight?: number;
}

export interface McpAppHostContext {
  readonly theme?: string;
  readonly displayMode?: string;
  readonly containerDimensions?: McpAppContainerDimensions;
  readonly ipab?: McpAppIpabHostExtension;
  readonly styles?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface McpAppHostCapabilities {
  readonly [key: string]: unknown;
}

export type McpAppToolCallResult = CallToolResult;

export interface McpAppReadResourceResult {
  readonly contents?: readonly Record<string, unknown>[];
  readonly _meta?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface McpAppModelContextParams {
  readonly content?: readonly {
    readonly type: "text";
    readonly text: string;
  }[];
  readonly structuredContent?: Record<string, unknown>;
}

export interface McpAppSizeChangedParams {
  readonly width?: number;
  readonly height?: number;
}

export interface McpAppPollingOptions {
  readonly intervalMs?: number;
  readonly toolName: string;
  readonly args?: Record<string, unknown>;
  readonly onData: (result: McpAppToolCallResult) => void;
  readonly onError?: (error: unknown) => void;
}

export interface McpAppPoller {
  refresh(): Promise<void>;
  stop(): void;
}

export interface McpAppMessageEventLike {
  readonly data: unknown;
  readonly source: unknown;
}

export interface McpAppParentTargetLike {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface McpAppWindowLike {
  readonly parent: McpAppParentTargetLike;
  addEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: McpAppMessageEventLike) => void,
  ): void;
}

export interface McpAppDocumentLike {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface ConnectMcpAppViewOptions {
  readonly appInfo: McpAppInfo;
  readonly appCapabilities?: Record<string, unknown>;
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly modelContextDebounceMs?: number;
  readonly window?: McpAppWindowLike;
  readonly document?: McpAppDocumentLike;
  readonly onToolInput?: (params: Record<string, unknown>) => void;
  readonly onToolResult?: (params: Record<string, unknown>) => void;
  readonly onToolCancelled?: (params: Record<string, unknown>) => void;
  readonly onHostContextChanged?: (params: McpAppHostContext) => void;
  readonly onTeardown?: (params: Record<string, unknown>) => void;
}

export interface McpAppViewClient {
  readonly hostContext: McpAppHostContext;
  readonly hostCapabilities: McpAppHostCapabilities;
  readonly closed: boolean;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { readonly timeoutMs?: number },
  ): Promise<McpAppToolCallResult>;
  readResource(
    uri: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<McpAppReadResourceResult>;
  updateModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly timeoutMs?: number; readonly debounceMs?: number },
  ): Promise<void>;
  scheduleModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly debounceMs?: number },
  ): Promise<void>;
  sendMessage(
    text: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<void>;
  notifySizeChanged(params: McpAppSizeChangedParams): void;
  startPolling(options: McpAppPollingOptions): McpAppPoller;
  close(): void;
}

export class McpAppRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpAppRpcError";
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function computeBacktickFence(text: string): string {
  let maxRun = 0;
  let currentRun = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 96) {
      currentRun += 1;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function formatJsonCodeBlock(jsonText: string): string {
  const fence = computeBacktickFence(jsonText);
  return `${fence}json\n${jsonText}\n${fence}`;
}

interface NormalizedModelContext {
  readonly payload: Record<string, unknown>;
  readonly key: string | null;
}

interface PendingRequest {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface DebouncedContextState {
  timer: ReturnType<typeof setTimeout>;
  readonly waiters: Array<{
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
  }>;
}

export async function connectMcpAppView(
  options: ConnectMcpAppViewOptions,
): Promise<McpAppViewClient> {
  const globals = globalThis as unknown as {
    readonly window?: McpAppWindowLike;
    readonly document?: McpAppDocumentLike;
  };
  const resolvedWin = options.window ?? globals.window;
  const doc = options.document ?? globals.document;
  if (!resolvedWin) {
    throw new Error("MCP App view requires a browser window.");
  }
  const win: McpAppWindowLike = resolvedWin;
  const targetOrigin = options.targetOrigin ?? "*";
  const defaultTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const defaultDebounceMs = options.modelContextDebounceMs ?? 150;

  let nextId = 1;
  let isClosed = false;
  let hostContext: McpAppHostContext = {};
  let hostCapabilities: McpAppHostCapabilities = {};
  let lastSentContextKey: string | null = null;
  let pendingContext: DebouncedContextState | undefined;
  const pending = new Map<number | string, PendingRequest>();
  const activePollers = new Set<() => void>();

  function post(message: Record<string, unknown>): void {
    win.parent.postMessage(message, targetOrigin);
  }

  function sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = defaultTimeoutMs,
  ): Promise<unknown> {
    if (isClosed) {
      return Promise.reject(new Error("MCP App view is closed"));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `MCP App request "${method}" timed out after ${String(timeoutMs)}ms`,
          ),
        );
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      post({ jsonrpc: "2.0", id, method, params });
    });
  }

  function clearPendingDebounce(reason: Error): void {
    if (!pendingContext) return;
    clearTimeout(pendingContext.timer);
    const waiters = pendingContext.waiters;
    pendingContext = undefined;
    for (const waiter of waiters) {
      waiter.reject(reason);
    }
  }

  function cleanup(reason: Error): void {
    if (isClosed) return;
    isClosed = true;
    clearPendingDebounce(reason);
    for (const stopPoller of [...activePollers]) {
      stopPoller();
    }
    activePollers.clear();
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      pending.delete(id);
    }
    win.removeEventListener("message", onMessage);
  }

  function onMessage(event: McpAppMessageEventLike): void {
    if (event.source !== win.parent) return;
    const data = event.data;
    if (!isRecord(data) || data["jsonrpc"] !== "2.0") return;

    const method = data["method"];
    const hasId = "id" in data && data["id"] !== undefined;

    if (hasId && typeof method !== "string") {
      const id = data["id"];
      if (typeof id !== "number" && typeof id !== "string") return;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      const rpcError = data["error"];
      if (isRecord(rpcError)) {
        const code =
          typeof rpcError["code"] === "number" ? rpcError["code"] : -32603;
        const message =
          typeof rpcError["message"] === "string"
            ? rpcError["message"]
            : "JSON-RPC error";
        entry.reject(new McpAppRpcError(code, message, rpcError["data"]));
      } else {
        entry.resolve(data["result"]);
      }
      return;
    }

    if (typeof method !== "string") return;
    const params = isRecord(data["params"]) ? data["params"] : {};

    if (hasId) {
      if (method === "ui/resource-teardown") {
        const id = data["id"];
        try {
          options.onTeardown?.(params);
        } catch {
          // Teardown acknowledgement must still be sent.
        } finally {
          post({ jsonrpc: "2.0", id, result: {} });
          cleanup(new Error("MCP App view torn down"));
        }
      }
      return;
    }

    switch (method) {
      case "ui/notifications/tool-input":
        options.onToolInput?.(params);
        break;
      case "ui/notifications/tool-result":
        options.onToolResult?.(params);
        break;
      case "ui/notifications/tool-cancelled":
        options.onToolCancelled?.(params);
        break;
      case "ui/notifications/host-context-changed":
        hostContext = { ...hostContext, ...params };
        options.onHostContextChanged?.(params);
        break;
      default:
        break;
    }
  }

  win.addEventListener("message", onMessage);

  try {
    const initResult = await sendRequest("ui/initialize", {
      protocolVersion: MCP_APPS_PROTOCOL_VERSION,
      appInfo: {
        name: options.appInfo.name,
        version: options.appInfo.version,
      },
      appCapabilities: options.appCapabilities ?? {},
    });
    if (isRecord(initResult)) {
      if (isRecord(initResult["hostContext"])) {
        hostContext = { ...initResult["hostContext"] };
      }
      if (isRecord(initResult["hostCapabilities"])) {
        hostCapabilities = { ...initResult["hostCapabilities"] };
      }
    }
    post({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
  } catch (error) {
    cleanup(
      error instanceof Error ? error : new Error("MCP App initialize failed"),
    );
    throw error;
  }

  async function callTool(
    name: string,
    args: Record<string, unknown> = {},
    callOptions?: { readonly timeoutMs?: number },
  ): Promise<McpAppToolCallResult> {
    const result = await sendRequest(
      "tools/call",
      {
        name,
        arguments: args,
      },
      callOptions?.timeoutMs,
    );
    if (!isRecord(result) || !Array.isArray(result["content"])) {
      throw new Error("Invalid native tool result returned by host");
    }
    return result as McpAppToolCallResult;
  }

  async function readResource(
    uri: string,
    callOptions?: { readonly timeoutMs?: number },
  ): Promise<McpAppReadResourceResult> {
    const result = await sendRequest(
      "resources/read",
      { uri },
      callOptions?.timeoutMs,
    );
    return isRecord(result) ? result : {};
  }

  function normalizeModelContext(
    params: McpAppModelContextParams | null,
  ): NormalizedModelContext {
    if (params === null) {
      return { payload: { content: [] }, key: null };
    }
    const nonEmptyTexts: string[] = [];
    if (params.content !== undefined) {
      for (const item of params.content) {
        if (item.text.length > 0) {
          nonEmptyTexts.push(item.text);
        }
      }
    }
    const textPart = nonEmptyTexts.join("\n\n");
    if (textPart === "" && params.structuredContent === undefined) {
      return { payload: { content: [] }, key: null };
    }
    const jsonPart =
      params.structuredContent !== undefined
        ? formatJsonCodeBlock(JSON.stringify(params.structuredContent, null, 2))
        : "";
    const text =
      textPart !== "" && jsonPart !== ""
        ? `${textPart}\n\n${jsonPart}`
        : textPart !== ""
          ? textPart
          : jsonPart;
    const payload: Record<string, unknown> = {
      content: [{ type: "text", text }],
    };
    return { payload, key: JSON.stringify(payload) };
  }

  async function sendNormalizedModelContextNow(
    normalized: NormalizedModelContext,
    timeoutMs?: number,
  ): Promise<void> {
    await sendRequest("ui/update-model-context", normalized.payload, timeoutMs);
    lastSentContextKey = normalized.key;
  }

  function settleContextWaiters(
    waiters: DebouncedContextState["waiters"],
    promise: Promise<void>,
  ): void {
    promise.then(
      () => {
        for (const waiter of waiters) waiter.resolve();
      },
      (error: unknown) => {
        const normalizedError =
          error instanceof Error
            ? error
            : new Error("Failed to update model context");
        for (const waiter of waiters) {
          waiter.reject(normalizedError);
        }
      },
    );
  }

  function scheduleModelContext(
    params: McpAppModelContextParams | null,
    scheduleOptions?: { readonly debounceMs?: number },
  ): Promise<void> {
    if (isClosed) {
      return Promise.reject(new Error("MCP App view is closed"));
    }
    let normalized: NormalizedModelContext;
    try {
      normalized = normalizeModelContext(params);
    } catch (error) {
      return Promise.reject(
        error instanceof Error
          ? error
          : new Error("Failed to normalize model context"),
      );
    }
    if (
      normalized.key !== null &&
      normalized.key === lastSentContextKey &&
      !pendingContext
    ) {
      return Promise.resolve();
    }
    const debounceMs = scheduleOptions?.debounceMs ?? defaultDebounceMs;
    const existingWaiters = pendingContext ? pendingContext.waiters : [];
    if (pendingContext) {
      clearTimeout(pendingContext.timer);
      pendingContext = undefined;
    }
    return new Promise<void>((resolve, reject) => {
      const waiters = [...existingWaiters, { resolve, reject }];
      const timer = setTimeout(() => {
        const current = pendingContext!;
        pendingContext = undefined;
        settleContextWaiters(
          current.waiters,
          sendNormalizedModelContextNow(normalized),
        );
      }, debounceMs);
      pendingContext = { timer, waiters };
    });
  }

  function updateModelContext(
    params: McpAppModelContextParams | null,
    callOptions?: { readonly timeoutMs?: number; readonly debounceMs?: number },
  ): Promise<void> {
    if (callOptions?.debounceMs !== undefined) {
      return scheduleModelContext(params, {
        debounceMs: callOptions.debounceMs,
      });
    }
    let normalized: NormalizedModelContext;
    try {
      normalized = normalizeModelContext(params);
    } catch (error) {
      return Promise.reject(
        error instanceof Error
          ? error
          : new Error("Failed to normalize model context"),
      );
    }
    const pendingWaiters = pendingContext?.waiters;
    if (pendingContext) {
      clearTimeout(pendingContext.timer);
      pendingContext = undefined;
    }
    const request = sendNormalizedModelContextNow(
      normalized,
      callOptions?.timeoutMs,
    );
    if (pendingWaiters) {
      settleContextWaiters(pendingWaiters, request);
    }
    return request;
  }

  async function sendMessage(
    text: string,
    callOptions?: { readonly timeoutMs?: number },
  ): Promise<void> {
    await sendRequest(
      "ui/message",
      {
        role: "user",
        content: [{ type: "text", text }],
      },
      callOptions?.timeoutMs,
    );
  }

  function notifySizeChanged(params: McpAppSizeChangedParams): void {
    if (isClosed) return;
    const payload: Record<string, unknown> = {
      ...(params.width !== undefined ? { width: params.width } : {}),
      ...(params.height !== undefined ? { height: params.height } : {}),
    };
    post({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: payload,
    });
  }

  function startPolling(pollOptions: McpAppPollingOptions): McpAppPoller {
    const intervalMs = pollOptions.intervalMs ?? 1500;
    const toolName = pollOptions.toolName;
    const args = pollOptions.args ?? {};
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: Promise<void> | undefined;

    function clearTimer(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }

    function scheduleNext(): void {
      clearTimer();
      if (stopped || doc?.visibilityState === "hidden") return;
      timer = setTimeout(() => {
        timer = undefined;
        void pollOnce();
      }, intervalMs);
    }

    function pollOnce(): Promise<void> {
      if (stopped) return Promise.resolve();
      if (inFlight) return inFlight;
      clearTimer();
      const task = callTool(toolName, args)
        .then(
          (result) => {
            if (!stopped) {
              pollOptions.onData(result);
            }
          },
          (error: unknown) => {
            if (!stopped) {
              pollOptions.onError?.(error);
            }
          },
        )
        .finally(() => {
          inFlight = undefined;
          scheduleNext();
        });
      inFlight = task;
      return task;
    }

    function onVisibilityChange(): void {
      if (doc?.visibilityState === "hidden") {
        clearTimer();
      } else {
        void pollOnce();
      }
    }

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      clearTimer();
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      activePollers.delete(stop);
    };

    if (!isClosed) {
      doc?.addEventListener("visibilitychange", onVisibilityChange);
      activePollers.add(stop);
      scheduleNext();
    } else {
      stopped = true;
    }

    return {
      refresh: () => pollOnce(),
      stop,
    };
  }

  return {
    get hostContext() {
      return hostContext;
    },
    get hostCapabilities() {
      return hostCapabilities;
    },
    get closed() {
      return isClosed;
    },
    callTool,
    readResource,
    updateModelContext,
    scheduleModelContext,
    sendMessage,
    notifySizeChanged,
    startPolling,
    close() {
      cleanup(new Error("MCP App view closed"));
    },
  };
}
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
