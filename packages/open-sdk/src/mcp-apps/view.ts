import {
  connectMcpAppView,
  type McpAppDocumentLike,
  type McpAppHostContext,
  type McpAppInfo,
  type McpAppMessageEventLike,
  type McpAppModelContextParams,
  type McpAppToolCallResult,
  type McpAppViewClient,
  type McpAppWindowLike,
} from "@ipab/mcp-apps-sdk/view";
import type {
  OpenPendingDraft,
  OpenSaveResult,
  OpenSessionMeta,
  OpenSessionState,
  OpenSessionStatus,
  ViewerBundleInfo,
  ViewerSessionMeta,
} from "../session.js";
import { cloneToolArguments } from "../tool-data.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
export type {
  CallToolResult,
  ImageContent,
} from "@modelcontextprotocol/sdk/types.js";

export class OpenViewSyncError extends Error {
  readonly result: CallToolResult;

  constructor(result: CallToolResult, cause: unknown) {
    super("Operator completed, but session state could not be refreshed", {
      cause,
    });
    this.name = "OpenViewSyncError";
    this.result = result;
  }
}

export {
  connectEmbeddedView,
  connectMcpAppView,
  createEmbeddedViewHost,
  detectEmbeddedViewSupport,
  EMBEDDED_VIEW_PROTOCOL,
  MCP_APPS_PROTOCOL_VERSION,
  McpAppRpcError,
  type ConnectEmbeddedViewOptions,
  type ConnectMcpAppViewOptions,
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
  type McpAppDocumentLike,
  type McpAppHostCapabilities,
  type McpAppHostContext,
  type McpAppInfo,
  type McpAppMessageEventLike,
  type McpAppModelContextParams,
  type McpAppParentTargetLike,
  type McpAppPoller,
  type McpAppPollingOptions,
  type McpAppReadResourceResult,
  type McpAppSizeChangedParams,
  type McpAppToolCallResult,
  type McpAppViewClient,
  type McpAppWindowLike,
} from "@ipab/mcp-apps-sdk/view";

export type {
  OpenSaveResult,
  OpenSessionMeta,
  OpenSessionStatus,
  ViewerBundleInfo,
  ViewerSessionMeta,
};

export interface ViewerViewState<Model> {
  readonly model: Model;
  readonly meta: ViewerSessionMeta;
}

export type OpenSessionViewState<Model> = OpenSessionState<Model>;

/** Minimal structural DOM container type compatible with browser HTMLElement without requiring DOM lib. */
export interface ViewerViewContainer {
  textContent: string | null;
}

export type EditorViewContainer = ViewerViewContainer;

/** Read-only Viewer runtime exposed to Browser Views (strictly excludes apply and save). */
export interface ViewerViewRuntime<Model, State = ViewerViewState<Model>> {
  readonly current: State;
  readonly hostContext: McpAppHostContext;
  subscribe(listener: (state: State) => void): () => void;
  subscribeHostContext(
    listener: (context: McpAppHostContext) => void,
  ): () => void;
  scheduleModelContext(
    params: McpAppModelContextParams | null,
    options?: { readonly debounceMs?: number },
  ): Promise<void>;
  query(name: string, input?: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

/** Writable Editor runtime: superset of ViewerViewRuntime adding apply and save. */
export interface EditorViewRuntime<Model> extends ViewerViewRuntime<
  Model,
  OpenSessionViewState<Model>
> {
  apply(
    operator: string,
    input: Record<string, unknown>,
  ): Promise<CallToolResult>;
  save(options?: { readonly expectCid?: string }): Promise<OpenSaveResult>;
}

export type ViewerViewMount<Model, Container = ViewerViewContainer> = (
  container: Container,
  runtime: ViewerViewRuntime<Model>,
) => void | (() => void);

export interface BootViewerViewOptions<Model, Container = ViewerViewContainer> {
  readonly appInfo: McpAppInfo;
  readonly container: Container;
  readonly mount: ViewerViewMount<Model, Container>;
  readonly window?: McpAppWindowLike;
  readonly document?: McpAppDocumentLike;
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly debounceMs?: number;
  readonly fallbackPollIntervalMs?: number;
}

export type EditorViewMount<Model, Container = EditorViewContainer> = (
  container: Container,
  runtime: EditorViewRuntime<Model>,
) => void | (() => void);

export interface BootEditorViewOptions<Model, Container = EditorViewContainer> {
  readonly appInfo: McpAppInfo;
  readonly container: Container;
  readonly mount: EditorViewMount<Model, Container>;
  readonly window?: McpAppWindowLike;
  readonly document?: McpAppDocumentLike;
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly debounceMs?: number;
  readonly fallbackPollIntervalMs?: number;
}

export const OPEN_SESSION_UPDATED_NOTIFICATION =
  "ui/notifications/session-updated" as const;

export interface OpenSessionUpdatedNotificationParams {
  readonly sessionId: string;
  readonly eventSeq: number;
  readonly status: string;
  readonly revision: number | null;
  readonly targetBaseCid: string | null;
  readonly confirmedCid?: string | null;
  readonly dirty?: boolean;
  readonly pendingDraft?: OpenPendingDraft | null;
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly error?: string | null;
}

export interface SubscribeOpenSessionUpdatesOptions<
  State = McpAppToolCallResult,
> {
  readonly stateToolName?: string;
  readonly stateToolArgs?: Record<string, unknown>;
  readonly fetchState?: () => Promise<State>;
  readonly initialRevision?: number | null;
  readonly initialTargetBaseCid?: string | null;
  readonly initialConfirmedCid?: string | null;
  readonly initialDirty?: boolean | null;
  readonly initialPendingDraftCid?: string | null;
  readonly initialEventSeq?: number;
  readonly debounceMs?: number;
  readonly fallbackPollIntervalMs?: number;
  readonly window?: McpAppWindowLike;
  readonly isDirty?: () => boolean;
  readonly onRemoteUpdate: (
    state: State,
    event: OpenSessionUpdatedNotificationParams | null,
  ) => void;
  readonly onDirtyRemoteUpdate?: (
    state: State,
    event: OpenSessionUpdatedNotificationParams | null,
  ) => void;
  readonly onSessionEnded?: (
    event: OpenSessionUpdatedNotificationParams,
  ) => void;
  readonly onError?: (error: unknown) => void;
}

export interface OpenSessionUpdateSubscription {
  syncState(known: {
    readonly revision?: number | null;
    readonly targetBaseCid?: string | null;
    readonly confirmedCid?: string | null;
    readonly dirty?: boolean | null;
    readonly pendingDraftCid?: string | null;
  }): void;
  refresh(): Promise<void>;
  unsubscribe(): void;
}

const DEFAULT_DEBOUNCE_MS = 50;
const TERMINAL_STATUSES = new Set(["closed", "aborted", "finished", "crashed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parsePendingDraft(raw: unknown): OpenPendingDraft | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || typeof raw["draftCid"] !== "string") {
    return undefined;
  }
  return {
    baseCid: typeof raw["baseCid"] === "string" ? raw["baseCid"] : "",
    draftCid: raw["draftCid"],
    remoteCid: typeof raw["remoteCid"] === "string" ? raw["remoteCid"] : "",
    updatedAt: typeof raw["updatedAt"] === "string" ? raw["updatedAt"] : "",
  };
}

function parseSessionUpdatedParams(
  raw: unknown,
): OpenSessionUpdatedNotificationParams | null {
  if (!isRecord(raw)) return null;
  const sessionId = raw["sessionId"];
  const eventSeq = raw["eventSeq"];
  const status = raw["status"];
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof eventSeq !== "number" ||
    !Number.isFinite(eventSeq) ||
    typeof status !== "string" ||
    status.length === 0
  ) {
    return null;
  }
  const rawRevision = raw["revision"];
  const revision =
    typeof rawRevision === "number" && Number.isFinite(rawRevision)
      ? rawRevision
      : null;
  const rawTargetBaseCid = raw["targetBaseCid"];
  const targetBaseCid =
    typeof rawTargetBaseCid === "string" ? rawTargetBaseCid : null;
  const pendingDraft = parsePendingDraft(raw["pendingDraft"]);

  return {
    sessionId,
    eventSeq,
    status,
    revision,
    targetBaseCid,
    ...(typeof raw["confirmedCid"] === "string" || raw["confirmedCid"] === null
      ? { confirmedCid: raw["confirmedCid"] }
      : {}),
    ...(typeof raw["dirty"] === "boolean" ? { dirty: raw["dirty"] } : {}),
    ...(pendingDraft !== undefined ? { pendingDraft } : {}),
    ...(typeof raw["saved"] === "boolean" ? { saved: raw["saved"] } : {}),
    ...(typeof raw["outputCid"] === "string" || raw["outputCid"] === null
      ? { outputCid: raw["outputCid"] }
      : {}),
    ...(typeof raw["error"] === "string" || raw["error"] === null
      ? { error: raw["error"] }
      : {}),
  };
}

function extractStateMeta(state: unknown): {
  readonly revision?: number;
  readonly targetBaseCid?: string | null;
  readonly confirmedCid?: string | null;
  readonly dirty?: boolean;
  readonly pendingDraftCid?: string | null;
} {
  if (!isRecord(state)) return {};
  const root = isRecord(state["structuredContent"])
    ? state["structuredContent"]
    : state;
  const container = isRecord(root["meta"]) ? root["meta"] : root;
  const revision =
    typeof container["revision"] === "number" &&
    Number.isFinite(container["revision"])
      ? container["revision"]
      : undefined;
  let targetBaseCid: string | null | undefined;
  if (container["target"] === null) {
    targetBaseCid = null;
  } else if (
    isRecord(container["target"]) &&
    typeof container["target"]["baseCid"] === "string"
  ) {
    targetBaseCid = container["target"]["baseCid"];
  }
  const confirmedCid =
    typeof container["confirmedCid"] === "string" ||
    container["confirmedCid"] === null
      ? container["confirmedCid"]
      : undefined;
  const dirty =
    typeof container["dirty"] === "boolean" ? container["dirty"] : undefined;
  let pendingDraftCid: string | null | undefined;
  if (container["pendingDraft"] === null) {
    pendingDraftCid = null;
  } else if (
    isRecord(container["pendingDraft"]) &&
    typeof container["pendingDraft"]["draftCid"] === "string"
  ) {
    pendingDraftCid = container["pendingDraft"]["draftCid"];
  }
  return {
    ...(revision !== undefined ? { revision } : {}),
    ...(targetBaseCid !== undefined ? { targetBaseCid } : {}),
    ...(confirmedCid !== undefined ? { confirmedCid } : {}),
    ...(dirty !== undefined ? { dirty } : {}),
    ...(pendingDraftCid !== undefined ? { pendingDraftCid } : {}),
  };
}

function extractToolErrorMessage(
  result: McpAppToolCallResult,
  fallback: string,
): string {
  const first = result.content[0];
  if (first?.type === "text" && first.text.length > 0) {
    return first.text;
  }
  return fallback;
}

function parseToolPayload(result: McpAppToolCallResult): unknown {
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const first = result.content[0];
  if (first?.type === "text") {
    try {
      return JSON.parse(first.text) as unknown;
    } catch {
      return first.text;
    }
  }
  return undefined;
}

function parseViewState<Model>(
  result: McpAppToolCallResult,
): OpenSessionViewState<Model> | null {
  const payload = parseToolPayload(result);
  if (
    !isRecord(payload) ||
    !("model" in payload) ||
    !isRecord(payload["meta"])
  ) {
    return null;
  }
  return {
    model: payload["model"] as Model,
    meta: payload["meta"] as unknown as OpenSessionMeta,
  };
}

export function subscribeOpenSessionUpdates<State = McpAppToolCallResult>(
  client: Pick<McpAppViewClient, "callTool"> & { readonly closed?: boolean },
  options: SubscribeOpenSessionUpdatesOptions<State>,
): OpenSessionUpdateSubscription {
  const globals = globalThis as unknown as {
    readonly window?: McpAppWindowLike;
  };
  const win = options.window ?? globals.window;
  const stateToolName = options.stateToolName ?? "session_state";
  const stateToolArgs = options.stateToolArgs ?? {};
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const fallbackPollIntervalMs = options.fallbackPollIntervalMs ?? 0;

  let knownRevision: number | null = options.initialRevision ?? null;
  let knownTargetBaseCid: string | null = options.initialTargetBaseCid ?? null;
  let knownConfirmedCid: string | null = options.initialConfirmedCid ?? null;
  let knownDirty: boolean | null = options.initialDirty ?? null;
  let knownPendingDraftCid: string | null =
    options.initialPendingDraftCid ?? null;
  let knownEventSeq: number = options.initialEventSeq ?? -1;
  let unsubscribed = false;
  let ended = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let pendingEvent: OpenSessionUpdatedNotificationParams | null = null;
  let needsRefetch = false;

  const loadState: () => Promise<State> =
    options.fetchState ??
    (() => client.callTool(stateToolName, stateToolArgs) as Promise<State>);

  function clearDebounceTimer(): void {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  }

  function clearFallbackTimer(): void {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
  }

  function scheduleFallbackPoll(): void {
    clearFallbackTimer();
    if (unsubscribed || ended || client.closed || fallbackPollIntervalMs <= 0) {
      return;
    }
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      void runFetch(null, true).finally(() => {
        scheduleFallbackPoll();
      });
    }, fallbackPollIntervalMs);
  }

  function deliverState(
    state: State,
    event: OpenSessionUpdatedNotificationParams | null,
    fromFallbackPoll: boolean,
  ): void {
    if (unsubscribed || ended) return;
    const meta = extractStateMeta(state);
    const nextRevision =
      meta.revision !== undefined
        ? meta.revision
        : event?.revision !== undefined
          ? event.revision
          : knownRevision;
    const nextTargetBaseCid =
      meta.targetBaseCid !== undefined
        ? meta.targetBaseCid
        : event !== null
          ? event.targetBaseCid
          : knownTargetBaseCid;
    const nextConfirmedCid =
      meta.confirmedCid !== undefined
        ? meta.confirmedCid
        : event?.confirmedCid !== undefined
          ? event.confirmedCid
          : knownConfirmedCid;
    const nextDirty =
      meta.dirty !== undefined
        ? meta.dirty
        : event?.dirty !== undefined
          ? event.dirty
          : knownDirty;
    const nextPendingDraftCid =
      meta.pendingDraftCid !== undefined
        ? meta.pendingDraftCid
        : event?.pendingDraft !== undefined
          ? (event.pendingDraft?.draftCid ?? null)
          : knownPendingDraftCid;

    const changed =
      nextRevision !== knownRevision ||
      nextTargetBaseCid !== knownTargetBaseCid ||
      nextConfirmedCid !== knownConfirmedCid ||
      nextDirty !== knownDirty ||
      nextPendingDraftCid !== knownPendingDraftCid;

    if (event !== null && event.eventSeq > knownEventSeq) {
      knownEventSeq = event.eventSeq;
    }
    knownRevision = nextRevision;
    knownTargetBaseCid = nextTargetBaseCid;
    knownConfirmedCid = nextConfirmedCid;
    knownDirty = nextDirty;
    knownPendingDraftCid = nextPendingDraftCid;

    if (fromFallbackPoll && !changed) {
      return;
    }

    const dirty = Boolean(options.isDirty?.());
    if (dirty) {
      options.onDirtyRemoteUpdate?.(state, event);
    } else {
      options.onRemoteUpdate(state, event);
    }
  }

  function runFetch(
    event: OpenSessionUpdatedNotificationParams | null,
    fromFallbackPoll = false,
  ): Promise<void> {
    if (unsubscribed || ended || client.closed) {
      return Promise.resolve();
    }
    if (inFlight) {
      if (event !== null) {
        pendingEvent = event;
      }
      needsRefetch = true;
      return inFlight;
    }

    const activeEvent = event;
    const task = loadState()
      .then(
        (state) => {
          deliverState(state, activeEvent, fromFallbackPoll);
        },
        (error: unknown) => {
          if (!unsubscribed && !ended) {
            options.onError?.(error);
          }
        },
      )
      .finally(() => {
        inFlight = undefined;
        if (needsRefetch && !unsubscribed && !ended && !client.closed) {
          const nextEvent = pendingEvent;
          pendingEvent = null;
          needsRefetch = false;
          void runFetch(nextEvent, false);
        }
      });

    inFlight = task;
    return task;
  }

  function scheduleDebouncedFetch(
    event: OpenSessionUpdatedNotificationParams,
  ): void {
    pendingEvent = event;
    clearDebounceTimer();
    if (debounceMs === 0) {
      const next = pendingEvent;
      pendingEvent = null;
      void runFetch(next, false);
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      const next = pendingEvent;
      pendingEvent = null;
      if (next !== null) {
        void runFetch(next, false);
      }
    }, debounceMs);
  }

  function onMessage(event: McpAppMessageEventLike): void {
    if (unsubscribed || ended) return;
    if (win && event.source !== win.parent) return;
    const data = event.data;
    if (!isRecord(data) || data["jsonrpc"] !== "2.0") return;
    if ("id" in data && data["id"] !== undefined) return;
    if (data["method"] !== OPEN_SESSION_UPDATED_NOTIFICATION) return;

    const params = parseSessionUpdatedParams(data["params"]);
    if (!params) return;
    if (knownEventSeq >= 0 && params.eventSeq <= knownEventSeq) return;

    if (TERMINAL_STATUSES.has(params.status)) {
      knownEventSeq = params.eventSeq;
      ended = true;
      clearDebounceTimer();
      clearFallbackTimer();
      pendingEvent = null;
      needsRefetch = false;
      options.onSessionEnded?.(params);
      return;
    }

    const targetChanged = params.targetBaseCid !== knownTargetBaseCid;
    const confirmedChanged =
      params.confirmedCid !== undefined &&
      params.confirmedCid !== knownConfirmedCid;
    const dirtyChanged =
      params.dirty !== undefined && params.dirty !== knownDirty;
    const pendingDraftChanged =
      params.pendingDraft !== undefined &&
      (params.pendingDraft?.draftCid ?? null) !== knownPendingDraftCid;
    const revisionChanged =
      params.revision !== null
        ? params.revision !== knownRevision
        : params.eventSeq > knownEventSeq;

    if (
      !revisionChanged &&
      !targetChanged &&
      !confirmedChanged &&
      !dirtyChanged &&
      !pendingDraftChanged
    ) {
      knownEventSeq = params.eventSeq;
      return;
    }

    scheduleDebouncedFetch(params);
  }

  win?.addEventListener("message", onMessage);
  scheduleFallbackPoll();

  return {
    syncState(known) {
      if (known.revision !== undefined) {
        knownRevision = known.revision;
      }
      if (known.targetBaseCid !== undefined) {
        knownTargetBaseCid = known.targetBaseCid;
      }
      if (known.confirmedCid !== undefined) {
        knownConfirmedCid = known.confirmedCid;
      }
      if (known.dirty !== undefined) {
        knownDirty = known.dirty;
      }
      if (known.pendingDraftCid !== undefined) {
        knownPendingDraftCid = known.pendingDraftCid;
      }
    },
    refresh() {
      clearDebounceTimer();
      const next = pendingEvent;
      pendingEvent = null;
      return runFetch(next, false);
    },
    unsubscribe() {
      if (unsubscribed) return;
      unsubscribed = true;
      clearDebounceTimer();
      clearFallbackTimer();
      pendingEvent = null;
      needsRefetch = false;
      win?.removeEventListener("message", onMessage);
    },
  };
}

/**
 * Browser entrypoint: completes the MCP Apps handshake, loads initial `session_state`,
 * subscribes to incremental session updates, and mounts the View with an `EditorViewRuntime`.
 */
export async function bootEditorView<Model, Container = EditorViewContainer>(
  options: BootEditorViewOptions<Model, Container>,
): Promise<{ dispose(): void }> {
  const hostContextListeners = new Set<(context: McpAppHostContext) => void>();
  let currentHostContext: McpAppHostContext = {};
  let disposed = false;

  const client = await connectMcpAppView({
    appInfo: options.appInfo,
    ...(options.window ? { window: options.window } : {}),
    ...(options.document ? { document: options.document } : {}),
    ...(options.targetOrigin !== undefined
      ? { targetOrigin: options.targetOrigin }
      : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    onHostContextChanged(context) {
      currentHostContext = { ...currentHostContext, ...context };
      if (disposed) return;
      for (const listener of [...hostContextListeners]) {
        try {
          listener(currentHostContext);
        } catch {
          /* View listener errors must not break host context updates. */
        }
      }
    },
  });
  currentHostContext = { ...client.hostContext };

  let initialResult: McpAppToolCallResult;
  try {
    initialResult = await client.callTool("session_state", {});
  } catch (error) {
    client.close();
    throw error;
  }

  if (initialResult.isError) {
    client.close();
    throw new Error(
      extractToolErrorMessage(
        initialResult,
        "Failed to load initial session_state",
      ),
    );
  }

  const initialState = parseViewState<Model>(initialResult);
  if (!initialState) {
    client.close();
    throw new Error("Invalid session_state payload returned by host");
  }

  let currentState: OpenSessionViewState<Model> = initialState;
  const listeners = new Set<(state: OpenSessionViewState<Model>) => void>();
  let operationQueue: Promise<void> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = operationQueue.then(operation);
    operationQueue = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  function notifyListeners(): void {
    for (const listener of [...listeners]) {
      try {
        listener(currentState);
      } catch {
        /* View listener errors must not break runtime updates. */
      }
    }
  }

  function setState(next: OpenSessionViewState<Model>): void {
    if (disposed) return;
    if (
      TERMINAL_STATUSES.has(currentState.meta.status) &&
      !TERMINAL_STATUSES.has(next.meta.status)
    )
      return;
    currentState = next;
    subscription.syncState({
      revision: next.meta.revision,
      targetBaseCid: next.meta.target?.baseCid ?? null,
      confirmedCid: next.meta.confirmedCid,
      dirty: next.meta.dirty,
      pendingDraftCid: next.meta.pendingDraft?.draftCid ?? null,
    });
    notifyListeners();
  }

  async function fetchViewState(): Promise<OpenSessionViewState<Model>> {
    const result = await client.callTool("session_state", {});
    if (result.isError) {
      throw new Error("Failed to refresh session_state");
    }
    const next = parseViewState<Model>(result);
    if (!next)
      throw new Error("Invalid session_state payload returned by host");
    return next;
  }

  async function refreshState(): Promise<OpenSessionViewState<Model>> {
    const next = await fetchViewState();
    setState(next);
    return next;
  }

  const subscription = subscribeOpenSessionUpdates<OpenSessionViewState<Model>>(
    client,
    {
      initialRevision: initialState.meta.revision,
      initialTargetBaseCid: initialState.meta.target?.baseCid ?? null,
      initialConfirmedCid: initialState.meta.confirmedCid,
      initialDirty: initialState.meta.dirty,
      initialPendingDraftCid: initialState.meta.pendingDraft?.draftCid ?? null,
      ...(options.window ? { window: options.window } : {}),
      ...(options.debounceMs !== undefined
        ? { debounceMs: options.debounceMs }
        : {}),
      ...(options.fallbackPollIntervalMs !== undefined
        ? { fallbackPollIntervalMs: options.fallbackPollIntervalMs }
        : {}),
      fetchState: () => enqueue(fetchViewState),
      onRemoteUpdate(next) {
        setState(next);
      },
      onSessionEnded(event) {
        if (disposed) return;
        const nextStatus =
          event.status === "aborted" || event.status === "crashed"
            ? "aborted"
            : "closed";
        setState({
          model: currentState.model,
          meta: {
            ...currentState.meta,
            status: nextStatus,
          },
        });
      },
    },
  );

  const runtime: EditorViewRuntime<Model> = {
    get current() {
      return currentState;
    },
    get hostContext() {
      return currentHostContext;
    },
    subscribe(listener) {
      if (disposed) {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeHostContext(listener) {
      if (disposed) {
        return () => {};
      }
      hostContextListeners.add(listener);
      return () => {
        hostContextListeners.delete(listener);
      };
    },
    scheduleModelContext(params, scheduleOptions) {
      if (disposed || client.closed) {
        return Promise.resolve();
      }
      return client.scheduleModelContext(params, scheduleOptions);
    },
    async query(name, input = {}) {
      return client.callTool(name, cloneToolArguments(input));
    },
    async apply(
      operator: string,
      input: Record<string, unknown>,
    ): Promise<CallToolResult> {
      const args = cloneToolArguments(input);
      return enqueue(async () => {
        const result = await client.callTool(operator, args);
        if (!result.isError) {
          try {
            await refreshState();
          } catch (cause) {
            throw new OpenViewSyncError(result, cause);
          }
        }
        return result;
      });
    },
    async save(saveOptions) {
      return enqueue(async () => {
        const args =
          saveOptions?.expectCid !== undefined
            ? { expectCid: saveOptions.expectCid }
            : {};
        const result = await client.callTool("save", args);
        if (result.isError) {
          throw new Error(extractToolErrorMessage(result, "Save failed"));
        }
        const payload = parseToolPayload(result);
        if (!isRecord(payload) || typeof payload["status"] !== "string") {
          throw new Error("Invalid save result payload");
        }
        const saveResult = payload as unknown as OpenSaveResult;
        if (saveResult.status === "saved") {
          setState({
            model: currentState.model,
            meta: {
              ...currentState.meta,
              revision: saveResult.revision,
              confirmedCid: saveResult.bundleCid,
              dirty: false,
              pendingDraft: null,
              target:
                currentState.meta.target && saveResult.uri !== null
                  ? {
                      ...currentState.meta.target,
                      baseCid: saveResult.bundleCid,
                    }
                  : currentState.meta.target,
            },
          });
        }
        return saveResult;
      });
    },
    async close() {
      return enqueue(async () => {
        const result = await client.callTool("close", {});
        if (result.isError) {
          throw new Error(extractToolErrorMessage(result, "Close failed"));
        }
        setState({
          model: currentState.model,
          meta: {
            ...currentState.meta,
            status: "closed",
          },
        });
      });
    },
  };

  let unmount: void | (() => void);
  try {
    unmount = options.mount(options.container, runtime);
  } catch (error) {
    disposed = true;
    subscription.unsubscribe();
    listeners.clear();
    hostContextListeners.clear();
    client.close();
    throw error;
  }

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      subscription.unsubscribe();
      listeners.clear();
      hostContextListeners.clear();
      try {
        unmount?.();
      } finally {
        client.close();
      }
    },
  };
}

function toViewerSessionMeta(rawMeta: unknown): ViewerSessionMeta {
  const meta = isRecord(rawMeta) ? rawMeta : {};
  const status = (
    typeof meta["status"] === "string" ? meta["status"] : "open"
  ) as OpenSessionStatus;
  const rawBundle = isRecord(meta["bundle"]) ? meta["bundle"] : undefined;
  const cid =
    typeof rawBundle?.["cid"] === "string"
      ? rawBundle["cid"]
      : typeof meta["confirmedCid"] === "string"
        ? meta["confirmedCid"]
        : "";
  const typeCid =
    typeof rawBundle?.["typeCid"] === "string" ? rawBundle["typeCid"] : "";
  const title =
    typeof rawBundle?.["title"] === "string" ? rawBundle["title"] : undefined;
  const description =
    typeof rawBundle?.["description"] === "string"
      ? rawBundle["description"]
      : undefined;
  return {
    status,
    bundle: {
      cid,
      typeCid,
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
    },
  };
}

function toViewerViewState<Model>(
  state: OpenSessionViewState<Model>,
): ViewerViewState<Model> {
  return {
    model: state.model,
    meta: toViewerSessionMeta(state.meta),
  };
}

/**
 * Browser entrypoint for read-only Viewer Views: reuses `bootEditorView` handshake and
 * incremental subscription while exposing a strictly narrowed `ViewerViewRuntime`
 * (read-only state, host context, focus model context, query, and close; never apply or save).
 */
export async function bootViewerView<Model, Container = ViewerViewContainer>(
  options: BootViewerViewOptions<Model, Container>,
): Promise<{ dispose(): void }> {
  return bootEditorView<Model, Container>({
    appInfo: options.appInfo,
    container: options.container,
    ...(options.window ? { window: options.window } : {}),
    ...(options.document ? { document: options.document } : {}),
    ...(options.targetOrigin !== undefined
      ? { targetOrigin: options.targetOrigin }
      : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    ...(options.debounceMs !== undefined
      ? { debounceMs: options.debounceMs }
      : {}),
    ...(options.fallbackPollIntervalMs !== undefined
      ? { fallbackPollIntervalMs: options.fallbackPollIntervalMs }
      : {}),
    mount(container, editorRuntime) {
      const viewerRuntime: ViewerViewRuntime<Model> = {
        get current() {
          return toViewerViewState(editorRuntime.current);
        },
        get hostContext() {
          return editorRuntime.hostContext;
        },
        subscribe(listener) {
          return editorRuntime.subscribe((next) => {
            listener(toViewerViewState(next));
          });
        },
        subscribeHostContext(listener) {
          return editorRuntime.subscribeHostContext(listener);
        },
        scheduleModelContext(params, scheduleOptions) {
          return editorRuntime.scheduleModelContext(params, scheduleOptions);
        },
        query(name, input) {
          return editorRuntime.query(name, input);
        },
        close() {
          return editorRuntime.close();
        },
      };
      return options.mount(container, viewerRuntime);
    },
  });
}
