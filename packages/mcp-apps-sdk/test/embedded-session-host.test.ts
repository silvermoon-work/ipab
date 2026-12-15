import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ModuleKind, transpileModule } from "typescript";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createEmbeddedSessionHostBridge as createBridgeFromIndex,
  DEFAULT_EMBED_AUTO_HEIGHT_SIZING as INDEX_DEFAULT_AUTO_HEIGHT,
  DEFAULT_EMBED_CONTROL_PARAMS as INDEX_DEFAULT_CONTROL_PARAMS,
  DEFAULT_EMBED_LIMITS_CONFIG as INDEX_DEFAULT_LIMITS,
  EMBEDDED_VIEW_PROTOCOL as INDEX_LEGACY_PROTOCOL,
} from "../src/index.js";
import {
  createEmbeddedSessionHostBridge,
  DEFAULT_EMBED_AUTO_HEIGHT_SIZING,
  DEFAULT_EMBED_CONTROL_PARAMS,
  DEFAULT_EMBED_LIMITS_CONFIG,
  EMBEDDED_SESSION_HOST_INFO,
  EMBEDDED_VIEW_PROTOCOL as VIEW_LEGACY_PROTOCOL,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
  IPAB_EMBED_SHELL_PROTOCOL,
  MCP_APPS_PROTOCOL_VERSION,
  normalizeEmbedSessionOpenRequest,
  resolveEmbedControlParams,
  resolveEmbedDetachRequest,
  resolveEmbedEventsRequest,
  resolveEmbedLimitsConfig,
  resolveEmbedSizingPolicy,
  type EmbedDetachDirtyPolicy,
  type EmbedEventsResponse,
  type EmbedEventsSpec,
  type EmbedHeadlessSessionHandle,
  type EmbedMcpAppSessionHandle,
  type EmbedRpcRequest,
  type EmbedRpcResponse,
  type EmbedSessionSnapshot,
  type EmbedWebAppSessionHandle,
  type EmbeddedSessionContainerLike,
  type EmbeddedSessionDocumentLike,
  type EmbeddedSessionFrameState,
  type EmbeddedSessionIframeLike,
  type EmbeddedSessionMediaQueryListLike,
  type EmbeddedSessionResizeObserverEntryLike,
  type EmbeddedSessionResizeObserverLike,
  type EmbeddedSessionSecurityPolicyViolationEventLike,
  type EmbeddedSessionTransport,
  type EmbeddedSessionWindowLike,
  type McpAppHostContext,
  type McpAppMessageEventLike,
} from "../src/view.js";

const packageRoot = resolve(import.meta.dirname, "..");

const FRAME_URL =
  "http://127.0.0.1:43210/ui/r/bafyreitestchildassetscid/index.html";
const EMBED_SHELL_URL =
  "http://127.0.0.1:43210/ui/sessions/s4/embed?embedToken=secret";
const WEB_URL = "http://127.0.0.1:43210/ui/sessions/s4";

function makeMcpHandle(
  overrides?: Partial<EmbedMcpAppSessionHandle>,
): EmbedMcpAppSessionHandle {
  return {
    uiKind: "mcp-app",
    embedId: "emb_0123456789abcdef0123456789abcdef",
    childSessionId: "s4",
    attachMode: "attach",
    status: "active",
    readOnly: false,
    viewUri: "ui://note/main",
    frameUrl: FRAME_URL,
    embedShellUrl: EMBED_SHELL_URL,
    webUrl: WEB_URL,
    prefersBorder: false,
    ...overrides,
  };
}

function makeSnapshot(
  overrides?: Partial<EmbedSessionSnapshot>,
): EmbedSessionSnapshot {
  return {
    sessionId: "s4",
    mode: "open",
    status: "active",
    target: "ipab://local/notes/demo",
    bundleCid: "bafybundle",
    appCid: "bafyapp",
    readOnly: false,
    confirmedCid: "bafyconfirmed",
    dirty: false,
    pendingDraft: null,
    webUrl: WEB_URL,
    viewUri: "ui://note/main",
    preferredViewUri: "ui://note/main",
    views: [{ uri: "ui://note/main", name: "Main" }],
    updatedAt: "2026-12-14T15:00:00.000Z",
    ...overrides,
  };
}

interface MockBridgeEnv {
  readonly win: EmbeddedSessionWindowLike;
  readonly doc: EmbeddedSessionDocumentLike;
  readonly container: EmbeddedSessionContainerLike;
  readonly iframe: EmbeddedSessionIframeLike;
  readonly childWindow: {
    postMessage(message: unknown, targetOrigin: string): void;
  };
  readonly otherWindow: {
    postMessage(message: unknown, targetOrigin: string): void;
  };
  readonly attributes: Record<string, string>;
  readonly postedToChild: Array<{
    readonly message: Record<string, unknown>;
    readonly targetOrigin: string;
  }>;
  readonly dispatchMessage: (source: unknown, data: unknown) => void;
  readonly dispatchChildMessage: (data: unknown) => void;
  readonly dispatchIframeLoad: () => void;
  readonly dispatchIframeError: () => void;
  readonly dispatchCspViolation: (
    event: EmbeddedSessionSecurityPolicyViolationEventLike,
  ) => void;
  readonly setSystemDark: (matches: boolean) => void;
  readonly triggerContainerResize: (width: number, height?: number) => void;
  readonly getListenerCounts: () => {
    readonly message: number;
    readonly csp: number;
    readonly load: number;
    readonly error: number;
    readonly media: number;
    readonly resizeObserversConnected: number;
  };
}

function createBridgeEnv(options?: {
  readonly initialDark?: boolean;
  readonly initialWidth?: number;
  readonly useClientWidthOnly?: boolean;
}): MockBridgeEnv {
  const messageListeners = new Set<(event: McpAppMessageEventLike) => void>();
  const cspListeners = new Set<
    (event: EmbeddedSessionSecurityPolicyViolationEventLike) => void
  >();
  const loadListeners = new Set<() => void>();
  const errorListeners = new Set<() => void>();
  const mediaListeners = new Set<
    (event: { readonly matches: boolean }) => void
  >();
  const resizeCallbacks = new Set<
    (entries: readonly EmbeddedSessionResizeObserverEntryLike[]) => void
  >();

  let darkMatches = options?.initialDark ?? true;
  let currentWidth = options?.initialWidth ?? 640;
  const attributes: Record<string, string> = {};
  const postedToChild: Array<{
    readonly message: Record<string, unknown>;
    readonly targetOrigin: string;
  }> = [];

  const childWindow = {
    postMessage(message: unknown, targetOrigin: string) {
      postedToChild.push({
        message: message as Record<string, unknown>,
        targetOrigin,
      });
    },
  };
  const otherWindow = {
    postMessage: vi.fn(),
  };

  const mediaQueryList: EmbeddedSessionMediaQueryListLike = {
    get matches() {
      return darkMatches;
    },
    addEventListener(_type, listener) {
      mediaListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      mediaListeners.delete(listener);
    },
  };

  class MockResizeObserver implements EmbeddedSessionResizeObserverLike {
    readonly #cb: (
      entries: readonly EmbeddedSessionResizeObserverEntryLike[],
    ) => void;
    #connected = false;

    constructor(
      callback: (
        entries: readonly EmbeddedSessionResizeObserverEntryLike[],
      ) => void,
    ) {
      this.#cb = callback;
    }

    observe(): void {
      this.#connected = true;
      resizeCallbacks.add(this.#cb);
    }

    disconnect(): void {
      if (this.#connected) {
        this.#connected = false;
        resizeCallbacks.delete(this.#cb);
      }
    }
  }

  const win: EmbeddedSessionWindowLike = {
    addEventListener(_type, listener) {
      messageListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      messageListeners.delete(listener);
    },
    matchMedia() {
      return mediaQueryList;
    },
    ResizeObserver: MockResizeObserver,
  };

  const doc: EmbeddedSessionDocumentLike = {
    addEventListener(_type, listener) {
      cspListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      cspListeners.delete(listener);
    },
  };

  const container: EmbeddedSessionContainerLike =
    options?.useClientWidthOnly === true
      ? {
          get clientWidth() {
            return currentWidth;
          },
        }
      : {
          get clientWidth() {
            return currentWidth;
          },
          getBoundingClientRect() {
            return { width: currentWidth, height: 480 };
          },
        };

  const iframe: EmbeddedSessionIframeLike = {
    contentWindow: childWindow,
    style: { width: "", height: "", border: "", display: "" },
    src: "",
    setAttribute(name, value) {
      attributes[name] = value;
    },
    getAttribute(name) {
      return attributes[name] ?? null;
    },
    addEventListener(type, listener) {
      if (type === "load") loadListeners.add(listener);
      else errorListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "load") loadListeners.delete(listener);
      else errorListeners.delete(listener);
    },
  };

  function dispatchMessage(source: unknown, data: unknown): void {
    for (const listener of [...messageListeners]) {
      listener({ source, data });
    }
  }

  return {
    win,
    doc,
    container,
    iframe,
    childWindow,
    otherWindow,
    attributes,
    postedToChild,
    dispatchMessage,
    dispatchChildMessage(data) {
      dispatchMessage(childWindow, data);
    },
    dispatchIframeLoad() {
      for (const listener of [...loadListeners]) {
        listener();
      }
    },
    dispatchIframeError() {
      for (const listener of [...errorListeners]) {
        listener();
      }
    },
    dispatchCspViolation(event) {
      for (const listener of [...cspListeners]) {
        listener(event);
      }
    },
    setSystemDark(matches) {
      darkMatches = matches;
      for (const listener of [...mediaListeners]) {
        listener({ matches });
      }
    },
    triggerContainerResize(width, height = 480) {
      currentWidth = width;
      for (const cb of [...resizeCallbacks]) {
        cb([{ contentRect: { width, height } }]);
      }
    },
    getListenerCounts() {
      return {
        message: messageListeners.size,
        csp: cspListeners.size,
        load: loadListeners.size,
        error: errorListeners.size,
        media: mediaListeners.size,
        resizeObserversConnected: resizeCallbacks.size,
      };
    },
  };
}

function createIdleTransport(): EmbeddedSessionTransport {
  return {
    rpc: vi.fn((req: EmbedRpcRequest) =>
      Promise.resolve<EmbedRpcResponse>({
        embedId: req.embedId,
        payload: {
          jsonrpc: "2.0",
          id: req.payload.id ?? null,
          result: {},
        },
      }),
    ),
    events: vi.fn(
      (_req: EmbedEventsSpec, options?: { readonly signal?: AbortSignal }) =>
        new Promise<EmbedEventsResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    ),
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe(
  "TC-E01: boundary request normalizers and default config expansion",
  { tags: ["unit"] },
  () => {
    it("exports aligned constants across index and view entrypoints", () => {
      expect(IPAB_EMBED_CHANNEL_NAME).toBe("ipab.embed/v1");
      expect(IPAB_EMBED_CAPABILITY).toBe("session.embed");
      expect(IPAB_EMBED_SHELL_PROTOCOL).toBe("ipab:embed/v1");
      expect(EMBEDDED_SESSION_HOST_INFO).toEqual({
        name: "ipab-embedded-session-host",
        version: "0.1.0",
      });
      expect(createBridgeFromIndex).toBe(createEmbeddedSessionHostBridge);
      expect(INDEX_DEFAULT_AUTO_HEIGHT).toBe(DEFAULT_EMBED_AUTO_HEIGHT_SIZING);
      expect(INDEX_DEFAULT_CONTROL_PARAMS).toBe(DEFAULT_EMBED_CONTROL_PARAMS);
      expect(INDEX_DEFAULT_LIMITS).toBe(DEFAULT_EMBED_LIMITS_CONFIG);
      expect(INDEX_LEGACY_PROTOCOL).toBe(VIEW_LEGACY_PROTOCOL);
    });

    it("normalizes session and target open requests with zero undefined fields", () => {
      const minimalSession = normalizeEmbedSessionOpenRequest({
        kind: "session",
        sessionId: "s1",
      });
      expect(minimalSession).toEqual({
        kind: "session",
        sessionId: "s1",
        viewUri: null,
        readOnly: false,
      });
      expect(Object.values(minimalSession)).not.toContain(undefined);

      expect(
        normalizeEmbedSessionOpenRequest({
          kind: "session",
          sessionId: "s1",
          viewUri: "ui://note/main",
          readOnly: true,
        }),
      ).toEqual({
        kind: "session",
        sessionId: "s1",
        viewUri: "ui://note/main",
        readOnly: true,
      });

      const minimalTarget = normalizeEmbedSessionOpenRequest({
        kind: "target",
        target: "ipab://local/notes/a",
      });
      expect(minimalTarget).toEqual({
        kind: "target",
        target: "ipab://local/notes/a",
        swarm: null,
        appCid: null,
        newSession: false,
        viewUri: null,
        readOnly: false,
      });
      expect(Object.values(minimalTarget)).not.toContain(undefined);

      expect(
        normalizeEmbedSessionOpenRequest({
          kind: "target",
          target: "bafy...",
          swarm: "team",
          appCid: "bafyapp",
          newSession: true,
          viewUri: "ui://app/v2",
          readOnly: true,
        }),
      ).toEqual({
        kind: "target",
        target: "bafy...",
        swarm: "team",
        appCid: "bafyapp",
        newSession: true,
        viewUri: "ui://app/v2",
        readOnly: true,
      });

      // Blank optional strings normalize to null; empty required keys reject.
      expect(
        normalizeEmbedSessionOpenRequest({
          kind: "target",
          target: "  ipab://local/notes/a  ",
          swarm: "   ",
          appCid: null,
        }),
      ).toEqual({
        kind: "target",
        target: "ipab://local/notes/a",
        swarm: null,
        appCid: null,
        newSession: false,
        viewUri: null,
        readOnly: false,
      });
      expect(() =>
        normalizeEmbedSessionOpenRequest({ kind: "session", sessionId: "   " }),
      ).toThrow(RangeError);
      expect(() =>
        normalizeEmbedSessionOpenRequest({ kind: "target", target: "" }),
      ).toThrow(RangeError);
    });

    it("resolves control params and sizing policies and rejects invalid bounds", () => {
      expect(resolveEmbedControlParams()).toEqual(DEFAULT_EMBED_CONTROL_PARAMS);
      expect(resolveEmbedControlParams(undefined)).toEqual({
        sizing: {
          mode: "auto-height",
          width: { kind: "fill" },
          minHeight: 120,
          maxHeight: 4096,
          initialHeight: 320,
        },
        displayMode: "inline",
        theme: "system",
        readOnly: false,
      });

      expect(
        resolveEmbedControlParams({
          sizing: { mode: "auto-height", minHeight: 200 },
          theme: "dark",
        }),
      ).toEqual({
        sizing: {
          mode: "auto-height",
          width: { kind: "fill" },
          minHeight: 200,
          maxHeight: 4096,
          initialHeight: 320,
        },
        displayMode: "inline",
        theme: "dark",
        readOnly: false,
      });

      const fixedParams = resolveEmbedControlParams({
        sizing: {
          mode: "fixed",
          height: 520,
          width: { kind: "fixed", px: 640 },
        },
        displayMode: "fullscreen",
        readOnly: true,
      });
      expect(fixedParams).toEqual({
        sizing: {
          mode: "fixed",
          width: { kind: "fixed", px: 640 },
          height: 520,
        },
        displayMode: "fullscreen",
        theme: "system",
        readOnly: true,
      });
      expect("minHeight" in fixedParams.sizing).toBe(false);
      expect("maxHeight" in fixedParams.sizing).toBe(false);
      expect("initialHeight" in fixedParams.sizing).toBe(false);

      // Default initialHeight clamps into custom [minHeight, maxHeight].
      expect(
        resolveEmbedSizingPolicy({ mode: "auto-height", maxHeight: 200 }),
      ).toEqual({
        mode: "auto-height",
        width: { kind: "fill" },
        minHeight: 120,
        maxHeight: 200,
        initialHeight: 200,
      });
      expect(
        resolveEmbedSizingPolicy({ mode: "auto-height", minHeight: 400 }),
      ).toEqual({
        mode: "auto-height",
        width: { kind: "fill" },
        minHeight: 400,
        maxHeight: 4096,
        initialHeight: 400,
      });

      // Invalid sizing bounds reject deterministically.
      expect(() =>
        resolveEmbedSizingPolicy({ mode: "fixed", height: 0 }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({ mode: "fixed", height: Number.NaN }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({ mode: "fixed", height: -10 }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({
          mode: "auto-height",
          minHeight: 500,
          maxHeight: 200,
        }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({
          mode: "auto-height",
          initialHeight: Number.POSITIVE_INFINITY,
        }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedSizingPolicy({
          mode: "fixed",
          height: 300,
          width: { kind: "fixed", px: 0 },
        }),
      ).toThrow(RangeError);
    });

    it("resolves limits, detach, and events requests with exact defaults and overrides", () => {
      const defaults = resolveEmbedLimitsConfig();
      expect(defaults).toEqual({
        maxEmbedDepth: 1,
        maxEmbedsPerParent: 4,
        ephemeralCleanupGraceMs: 1_500,
        httpMountTimeoutMs: 3_000,
        initHandshakeTimeoutMs: 8_000,
        eventPollTimeoutMs: 20_000,
        maxDiscreteEventsPerEmbed: 32,
        surfaceTokenTtlMs: 900_000,
        maxAutoHeightPx: 8_192,
      });

      const customLimits = resolveEmbedLimitsConfig({
        ephemeralCleanupGraceMs: 2_500,
        eventPollTimeoutMs: 5_000,
      });
      expect(customLimits.ephemeralCleanupGraceMs).toBe(2_500);
      expect(customLimits.eventPollTimeoutMs).toBe(5_000);
      expect(customLimits.maxAutoHeightPx).toBe(8_192);

      expect(
        resolveEmbedDetachRequest({ embedId: "emb_01" }, customLimits),
      ).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "negotiate-close",
        graceMs: 2_500,
      });
      expect(
        resolveEmbedDetachRequest(
          { embedId: "emb_01", dirtyPolicy: "keep-detached", graceMs: 0 },
          customLimits,
        ),
      ).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "keep-detached",
        graceMs: 0,
      });
      expect(resolveEmbedDetachRequest({ embedId: "emb_01" })).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "negotiate-close",
        graceMs: 1_500,
      });

      expect(
        resolveEmbedEventsRequest({ embedId: "emb_01" }, customLimits),
      ).toEqual({
        embedId: "emb_01",
        afterSeq: 0,
        timeoutMs: 5_000,
      });
      expect(
        resolveEmbedEventsRequest(
          { embedId: "emb_01", afterSeq: 7, timeoutMs: 1_000 },
          customLimits,
        ),
      ).toEqual({
        embedId: "emb_01",
        afterSeq: 7,
        timeoutMs: 1_000,
      });
      expect(resolveEmbedEventsRequest({ embedId: "emb_01" })).toEqual({
        embedId: "emb_01",
        afterSeq: 0,
        timeoutMs: 20_000,
      });

      // Invalid limits and negative values reject.
      expect(() => resolveEmbedLimitsConfig({ maxEmbedDepth: -1 })).toThrow(
        RangeError,
      );
      expect(() => resolveEmbedLimitsConfig({ maxEmbedsPerParent: 0 })).toThrow(
        RangeError,
      );
      expect(() =>
        resolveEmbedDetachRequest({ embedId: "emb_01", graceMs: -1 }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedEventsRequest({ embedId: "emb_01", afterSeq: -1 }),
      ).toThrow(RangeError);
    });
  },
);

describe(
  "TC-E21: createEmbeddedSessionHostBridge source verification, ui/initialize payload, and shallow diff",
  { tags: ["unit"] },
  () => {
    it("verifies event.source, responds to ui/initialize with full required hostContext, and diffs updates", () => {
      vi.useFakeTimers();
      const env = createBridgeEnv({ initialDark: true, initialWidth: 640 });
      const transport = createIdleTransport();
      const onReady = vi.fn();

      const bridge = createEmbeddedSessionHostBridge({
        handle: makeMcpHandle({ prefersBorder: true }),
        iframe: env.iframe,
        container: env.container,
        transport,
        window: env.win,
        document: env.doc,
        controlParams: {
          theme: "system",
          displayMode: "inline",
          readOnly: true,
          sizing: { mode: "auto-height", maxHeight: 720 },
        },
        onReady,
      });

      expect(env.iframe.src).toBe(FRAME_URL);
      expect(env.attributes["sandbox"]).toBe("allow-scripts allow-forms");
      expect(env.attributes["referrerpolicy"]).toBe("no-referrer");
      expect(env.iframe.style.border).toBe("1px solid currentColor");
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();

      // Foreign iframe and malformed messages are strictly ignored.
      env.dispatchMessage(env.otherWindow, {
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
      });
      env.dispatchChildMessage(null);
      env.dispatchChildMessage({
        jsonrpc: "1.0",
        id: 2,
        method: "ui/initialize",
      });
      env.dispatchChildMessage({ jsonrpc: "2.0", id: 3 });
      expect(env.postedToChild).toHaveLength(0);
      expect(onReady).not.toHaveBeenCalled();

      // Unsupported protocolVersion receives -32602 JSON-RPC error.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: "bad-ver",
        method: "ui/initialize",
        params: { protocolVersion: "2024-01-01" },
      });
      expect(env.postedToChild).toHaveLength(1);
      expect(env.postedToChild[0]?.message).toMatchObject({
        jsonrpc: "2.0",
        id: "bad-ver",
        error: { code: -32602 },
      });

      // Valid ui/initialize receives full required EmbeddedHostContextPayload.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
      });
      expect(env.postedToChild).toHaveLength(2);
      const initReply = env.postedToChild[1]?.message as {
        jsonrpc: string;
        id: number;
        result: {
          protocolVersion: string;
          hostInfo: { name: string; version: string };
          hostContext: McpAppHostContext;
          hostCapabilities: Record<string, unknown>;
        };
      };
      expect(initReply).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: {
            name: "ipab-embedded-session-host",
            version: "0.1.0",
          },
          hostContext: {
            theme: "dark",
            displayMode: "inline",
            containerDimensions: { width: 640, maxHeight: 720 },
            ipab: { embedded: true, readOnly: true },
          },
          hostCapabilities: {
            serverTools: {},
            serverResources: {},
          },
        },
      });
      expect(
        "height" in (initReply.result.hostContext.containerDimensions ?? {}),
      ).toBe(false);
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(bridge.state.phase).toBe("ready");

      // Redundant ui/notifications/initialized does not duplicate onReady.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
      });
      expect(onReady).toHaveBeenCalledTimes(1);

      // Semantically identical update sends 0 host-context-changed notifications.
      const countBeforeNoop = env.postedToChild.length;
      bridge.updateControlParams({
        theme: "system",
        displayMode: "inline",
        readOnly: true,
        sizing: { mode: "auto-height", maxHeight: 720 },
      });
      expect(env.postedToChild).toHaveLength(countBeforeNoop);

      // Update displayMode + readOnly -> 1 notification.
      bridge.updateControlParams({
        displayMode: "fullscreen",
        readOnly: false,
      });
      expect(env.postedToChild).toHaveLength(countBeforeNoop + 1);
      expect(env.postedToChild.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "dark",
          displayMode: "fullscreen",
          containerDimensions: { width: 640, maxHeight: 720 },
          ipab: { embedded: true, readOnly: false },
        },
      });

      // System matchMedia switches to light -> 1 notification.
      env.setSystemDark(false);
      expect(env.postedToChild).toHaveLength(countBeforeNoop + 2);
      expect(env.postedToChild.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "light",
          displayMode: "fullscreen",
          containerDimensions: { width: 640, maxHeight: 720 },
          ipab: { embedded: true, readOnly: false },
        },
      });

      // ResizeObserver width change: <2px ignored; >=2px debounced 60ms.
      const countBeforeResize = env.postedToChild.length;
      env.triggerContainerResize(641);
      vi.advanceTimersByTime(100);
      expect(env.postedToChild).toHaveLength(countBeforeResize);

      env.triggerContainerResize(700);
      env.triggerContainerResize(760);
      vi.advanceTimersByTime(59);
      expect(env.postedToChild).toHaveLength(countBeforeResize);
      vi.advanceTimersByTime(1);
      expect(env.postedToChild).toHaveLength(countBeforeResize + 1);
      expect(env.postedToChild.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          theme: "light",
          displayMode: "fullscreen",
          containerDimensions: { width: 760, maxHeight: 720 },
          ipab: { embedded: true, readOnly: false },
        },
      });

      // Switch to fixed sizing -> containerDimensions uses { width, height } without maxHeight.
      bridge.updateControlParams({
        sizing: { mode: "fixed", height: 500 },
      });
      const fixedMsg = env.postedToChild.at(-1)?.message as {
        params: { containerDimensions: Record<string, unknown> };
      };
      expect(fixedMsg.params.containerDimensions).toEqual({
        width: 760,
        height: 500,
      });
      expect("maxHeight" in fixedMsg.params.containerDimensions).toBe(false);
      expect(env.iframe.style.height).toBe("500px");

      // Switch to fixed width -> uses fixed px width and ignores ResizeObserver updates.
      bridge.updateControlParams({
        sizing: {
          mode: "fixed",
          height: 500,
          width: { kind: "fixed", px: 480 },
        },
      });
      expect(bridge.controlParams.sizing).toEqual({
        mode: "fixed",
        height: 500,
        width: { kind: "fixed", px: 480 },
      });
      expect(bridge.hostContext.containerDimensions).toEqual({
        width: 480,
        height: 500,
      });
      expect(env.iframe.style.width).toBe("480px");
      const countAfterFixedWidth = env.postedToChild.length;
      env.triggerContainerResize(900);
      vi.advanceTimersByTime(100);
      expect(env.postedToChild).toHaveLength(countAfterFixedWidth);

      bridge.dispose();
      // Updates after dispose are safe no-ops.
      bridge.updateControlParams({ theme: "dark" });
      expect(env.postedToChild).toHaveLength(countAfterFixedWidth);
    });

    it("captures pre-handshake ResizeObserver width and explicit theme without pushing premature notifications", () => {
      vi.useFakeTimers();
      const env = createBridgeEnv({ initialDark: true, initialWidth: 640 });
      const bridge = createEmbeddedSessionHostBridge({
        handle: makeMcpHandle(),
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
        controlParams: { theme: "light" },
      });

      // Pre-handshake width & param updates do not emit notifications before ui/initialize.
      env.triggerContainerResize(720);
      bridge.updateControlParams({ displayMode: "pip" });
      env.setSystemDark(false);
      expect(env.postedToChild).toHaveLength(0);

      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
        params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
      });
      expect(env.postedToChild[0]?.message).toMatchObject({
        id: 1,
        result: {
          hostContext: {
            theme: "light",
            displayMode: "pip",
            containerDimensions: { width: 720, maxHeight: 4096 },
          },
        },
      });
      bridge.dispose();
    });
  },
);

describe(
  "TC-E22: auto-height validation, clamping, deadzone, debounce, zero oscillation, and fixed height lock",
  { tags: ["unit"] },
  () => {
    it("enforces auto-height bounds, deadzone, debounce, hard cap, and zero host-context feedback", () => {
      vi.useFakeTimers();
      const env = createBridgeEnv({
        initialWidth: 640,
        useClientWidthOnly: true,
      });
      const transport = createIdleTransport();
      const onSizeChanged = vi.fn();

      const bridge = createEmbeddedSessionHostBridge({
        handle: makeMcpHandle(),
        iframe: env.iframe,
        container: env.container,
        transport,
        window: env.win,
        document: env.doc,
        controlParams: {
          sizing: {
            mode: "auto-height",
            minHeight: 120,
            maxHeight: 1000,
            initialHeight: 320,
          },
        },
        onSizeChanged,
      });

      expect(env.iframe.style.height).toBe("320px");
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
        params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
      });
      const countAfterInit = env.postedToChild.length;

      // Invalid heights are silently discarded.
      for (const badHeight of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        -50,
        0,
        "400",
      ]) {
        env.dispatchChildMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/size-changed",
          params: { height: badHeight },
        });
      }
      vi.advanceTimersByTime(100);
      expect(env.iframe.style.height).toBe("320px");
      expect(onSizeChanged).not.toHaveBeenCalled();

      // Below minHeight clamps to 120px.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 40 },
      });
      vi.advanceTimersByTime(50);
      expect(env.iframe.style.height).toBe("120px");
      expect(onSizeChanged).toHaveBeenLastCalledWith({
        width: 640,
        height: 120,
        applied: true,
      });

      // Above maxHeight clamps to 1000px.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/size-changed",
        params: { height: 5000, width: 640 },
      });
      vi.advanceTimersByTime(50);
      expect(env.iframe.style.height).toBe("1000px");

      // Rapid updates within 30ms coalesce into a single 50ms debounced write (480px).
      onSizeChanged.mockClear();
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 400 },
      });
      vi.advanceTimersByTime(15);
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 450 },
      });
      vi.advanceTimersByTime(15);
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 480 },
      });
      vi.advanceTimersByTime(49);
      expect(env.iframe.style.height).toBe("1000px");
      expect(onSizeChanged).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(env.iframe.style.height).toBe("480px");
      expect(onSizeChanged).toHaveBeenCalledTimes(1);
      expect(onSizeChanged).toHaveBeenCalledWith({
        width: 640,
        height: 480,
        applied: true,
      });

      // <2px deadzone (481.5px vs 480px) is ignored.
      onSizeChanged.mockClear();
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 481.5 },
      });
      vi.advanceTimersByTime(100);
      expect(env.iframe.style.height).toBe("480px");
      expect(onSizeChanged).not.toHaveBeenCalled();

      // Zero oscillation: 0 host-context-changed messages sent during all auto-height updates.
      const hostContextNotifications = env.postedToChild
        .slice(countAfterInit)
        .filter(
          (entry) =>
            entry.message["method"] === "ui/notifications/host-context-changed",
        );
      expect(hostContextNotifications).toHaveLength(0);

      // Hard cap maxAutoHeightPx = 8192 enforced even if sizing.maxHeight > 8192.
      bridge.updateControlParams({
        sizing: { mode: "auto-height", maxHeight: 20_000 },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 15_000 },
      });
      vi.advanceTimersByTime(50);
      expect(env.iframe.style.height).toBe("8192px");
      bridge.dispose();
    });

    it("locks iframe height in fixed mode and reports diagnostic size-changed as applied:false", () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const onSizeChanged = vi.fn();
      const bridge = createEmbeddedSessionHostBridge({
        handle: makeMcpHandle(),
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
        controlParams: {
          sizing: { mode: "fixed", height: 520 },
        },
        onSizeChanged,
      });

      expect(env.iframe.style.height).toBe("520px");
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: 900 },
      });
      vi.advanceTimersByTime(100);
      expect(env.iframe.style.height).toBe("520px");
      expect(onSizeChanged).toHaveBeenCalledWith({
        width: 640,
        height: 900,
        applied: false,
      });
      bridge.dispose();
    });
  },
);

describe(
  "TC-E23: RPC forwarding, event polling sync, error isolation, and clean disposal",
  { tags: ["unit"] },
  () => {
    it("forwards tools/call, resources/read, ui/update-model-context and syncs external events", async () => {
      const env = createBridgeEnv();
      const rpcSpy = vi.fn(
        (req: EmbedRpcRequest): Promise<EmbedRpcResponse> => {
          if (req.payload.id === 13) {
            return Promise.resolve({
              embedId: req.embedId,
              payload: {
                jsonrpc: "2.0",
                id: 13,
                error: {
                  code: -32003,
                  message:
                    "Embedded session is attached in read-only mode; mutating tool 'save' is blocked.",
                  data: { code: "EMBED_READ_ONLY" },
                },
              },
            });
          }
          if (req.payload.id === 14) {
            return Promise.reject(new Error("RPC transport failure"));
          }
          if (req.payload.id === 16) {
            return Promise.reject(new Error(""));
          }
          return Promise.resolve({
            embedId: req.embedId,
            payload: {
              jsonrpc: "2.0",
              id: req.payload.id ?? null,
              result: { echoedMethod: req.payload.method },
            },
          });
        },
      );

      let resolveFirstPoll!: (res: EmbedEventsResponse) => void;
      let resolveSecondPoll!: (res: EmbedEventsResponse) => void;
      const pollCalls: EmbedEventsSpec[] = [];
      let abortedCount = 0;

      const eventsSpy = vi.fn(
        (
          req: EmbedEventsSpec,
          options?: { readonly signal?: AbortSignal },
        ): Promise<EmbedEventsResponse> => {
          pollCalls.push(req);
          options?.signal?.addEventListener("abort", () => {
            abortedCount += 1;
          });
          if (pollCalls.length === 1) {
            return new Promise<EmbedEventsResponse>((resolve) => {
              resolveFirstPoll = resolve;
            });
          }
          return new Promise<EmbedEventsResponse>((resolve) => {
            resolveSecondPoll = resolve;
          });
        },
      );

      const onStatusChanged = vi.fn();
      const onClosed = vi.fn();
      const onError = vi.fn();
      const handle = makeMcpHandle();

      const bridge = createEmbeddedSessionHostBridge({
        handle,
        iframe: env.iframe,
        container: env.container,
        transport: { rpc: rpcSpy, events: eventsSpy },
        window: env.win,
        document: env.doc,
        onStatusChanged,
        onClosed,
        onError,
      });

      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
      });

      // Forward the 3 standard MCP Apps methods + read-only error + thrown RPC error + unknown method.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "note_read", arguments: { id: "1" } },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "resources/read",
        params: { uri: "ui://note/state" },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 12,
        method: "ui/update-model-context",
        params: { content: [{ type: "text", text: "summary" }] },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "save", arguments: {} },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "boom", arguments: {} },
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 15,
        method: "ui/unknown",
      });
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "empty_err", arguments: {} },
      });
      // Notification-only forwarded method (no id) does not post a reply.
      env.dispatchChildMessage({
        jsonrpc: "2.0",
        method: "ui/update-model-context",
        params: { content: [] },
      });

      await flushMicrotasks();

      expect(rpcSpy).toHaveBeenCalledTimes(7);
      for (const call of rpcSpy.mock.calls) {
        expect(call[0].embedId).toBe(handle.embedId);
      }

      const byId = new Map(
        env.postedToChild
          .filter((entry) => "id" in entry.message)
          .map((entry) => [entry.message["id"], entry.message]),
      );
      expect(byId.get(10)).toEqual({
        jsonrpc: "2.0",
        id: 10,
        result: { echoedMethod: "tools/call" },
      });
      expect(byId.get(11)).toEqual({
        jsonrpc: "2.0",
        id: 11,
        result: { echoedMethod: "resources/read" },
      });
      expect(byId.get(12)).toEqual({
        jsonrpc: "2.0",
        id: 12,
        result: { echoedMethod: "ui/update-model-context" },
      });
      expect(byId.get(13)).toMatchObject({
        jsonrpc: "2.0",
        id: 13,
        error: {
          code: -32003,
          data: { code: "EMBED_READ_ONLY" },
        },
      });
      expect(byId.get(14)).toEqual({
        jsonrpc: "2.0",
        id: 14,
        error: {
          code: -32603,
          message: "RPC transport failure",
        },
      });
      expect(byId.get(15)).toMatchObject({
        jsonrpc: "2.0",
        id: 15,
        error: { code: -32601 },
      });
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "BRIDGE_RPC_ERROR",
          message: "RPC transport failure",
        }),
      );

      // First events batch: seq 5, dirty: true -> updates status, advances afterSeq to 5, notifies child.
      const dirtySnap = makeSnapshot({
        status: "active",
        dirty: true,
        retainedBundleCid: "bafyretained",
      });
      resolveFirstPoll({
        embedId: handle.embedId,
        seq: 5,
        snapshot: dirtySnap,
        events: [{ kind: "session-state", seq: 5, status: "active" }],
      });
      await flushMicrotasks();

      expect(onStatusChanged).toHaveBeenCalledWith(dirtySnap);
      expect(pollCalls).toHaveLength(2);
      expect(pollCalls[0]?.afterSeq).toBe(0);
      expect(pollCalls[1]?.afterSeq).toBe(5);
      const syncMsg = env.postedToChild.find(
        (entry) =>
          entry.message["method"] === "ui/notifications/session-state-changed",
      );
      expect(syncMsg?.message).toMatchObject({
        jsonrpc: "2.0",
        method: "ui/notifications/session-state-changed",
        params: {
          sessionId: "s4",
          status: "active",
          seq: 5,
          snapshot: { retainedBundleCid: "bafyretained" },
        },
      });

      // Second events batch: terminal finished -> triggers onClosed and stops polling.
      const finishedSnap = makeSnapshot({ status: "finished" });
      resolveSecondPoll({
        embedId: handle.embedId,
        seq: 6,
        snapshot: finishedSnap,
        events: [{ kind: "session-state", seq: 6, status: "finished" }],
      });
      await flushMicrotasks();

      expect(onClosed).toHaveBeenCalledWith({
        embedId: handle.embedId,
        childSessionId: "s4",
        status: "finished",
        reason: null,
      });
      expect(pollCalls).toHaveLength(2);

      // Dispose cleans up all listeners and observers cleanly.
      bridge.dispose();
      bridge.dispose(); // idempotent
      expect(abortedCount).toBeGreaterThanOrEqual(1);
      expect(env.getListenerCounts()).toEqual({
        message: 0,
        csp: 0,
        load: 0,
        error: 0,
        media: 0,
        resizeObserversConnected: 0,
      });
    });

    it("handles embed-revoked events and backs off cleanly on transient event poll errors", async () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const onError = vi.fn();
      const onClosed = vi.fn();
      let callIndex = 0;

      const transport: EmbeddedSessionTransport = {
        rpc: vi.fn(),
        events: vi.fn((req: EmbedEventsSpec) => {
          callIndex += 1;
          if (callIndex === 1) {
            return Promise.reject(new Error("temporary poll error"));
          }
          return Promise.resolve<EmbedEventsResponse>({
            embedId: req.embedId,
            seq: 2,
            snapshot: makeSnapshot({ status: "active" }),
            events: [
              {
                kind: "embed-revoked",
                seq: 2,
                reason: "Parent detached embed",
              },
            ],
          });
        }),
      };

      const bridge = createEmbeddedSessionHostBridge({
        handle: makeMcpHandle(),
        iframe: env.iframe,
        container: env.container,
        transport,
        window: env.win,
        document: env.doc,
        onError,
        onClosed,
      });

      await flushMicrotasks();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "BRIDGE_EVENTS_ERROR",
          message: "temporary poll error",
        }),
      );
      expect(callIndex).toBe(1);

      vi.advanceTimersByTime(500);
      await flushMicrotasks();

      expect(callIndex).toBe(2);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "EMBED_REVOKED",
          message: "Parent detached embed",
        }),
      );
      expect(onClosed).toHaveBeenCalledTimes(1);

      bridge.dispose();
    });

    it("stops event polling immediately on terminal EMBED_REVOKED and EMBED_FORBIDDEN rejections", async () => {
      vi.useFakeTimers();

      for (const code of ["EMBED_REVOKED", "EMBED_FORBIDDEN"] as const) {
        const env = createBridgeEnv();
        const onError = vi.fn();
        const onClosed = vi.fn();
        const handle = makeMcpHandle();
        const terminalError = Object.assign(
          new Error(`Terminal embed error: ${code}`),
          { code },
        );

        const eventsSpy = vi.fn(() => Promise.reject(terminalError));
        const bridge = createEmbeddedSessionHostBridge({
          handle,
          iframe: env.iframe,
          container: env.container,
          transport: {
            rpc: vi.fn(),
            events: eventsSpy,
          },
          window: env.win,
          document: env.doc,
          onError,
          onClosed,
        });

        await flushMicrotasks();

        expect(eventsSpy).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith(
          expect.objectContaining({
            code,
            message: `Terminal embed error: ${code}`,
            cause: terminalError,
          }),
        );
        expect(onClosed).toHaveBeenCalledTimes(1);
        expect(onClosed).toHaveBeenCalledWith({
          embedId: handle.embedId,
          childSessionId: handle.childSessionId,
          status: handle.status,
          reason: null,
        });

        // Verify zero retry calls after advancing timers by 5,000ms.
        vi.advanceTimersByTime(5_000);
        await flushMicrotasks();

        expect(eventsSpy).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onClosed).toHaveBeenCalledTimes(1);

        bridge.dispose();
      }
    });
  },
);

describe(
  "TC-E24: HTTP-only degraded state machine (CSP vs 3s mount timeout vs 8s init timeout, web-app/none, crash isolation)",
  { tags: ["unit"] },
  () => {
    it("Branch A: transitions to blocked-by-host-csp on matching securitypolicyviolation and ignores unrelated CSP", () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const states: EmbeddedSessionFrameState[] = [];
      const handle = makeMcpHandle();

      const bridge = createEmbeddedSessionHostBridge({
        handle,
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
        generation: 3,
        onStateChange: (s) => states.push(s),
      });

      expect(bridge.state).toEqual({
        phase: "mounting-http",
        generation: 3,
        handle,
        frameUrl: FRAME_URL,
      });

      // Unrelated CSP violations (wrong directive, empty URI, or external non-loopback URI) are ignored.
      env.dispatchCspViolation({
        effectiveDirective: "img-src",
        blockedURI: FRAME_URL,
      });
      env.dispatchCspViolation({
        effectiveDirective: "frame-src",
        blockedURI: "",
      });
      env.dispatchCspViolation({
        effectiveDirective: "frame-src",
        blockedURI: "https://external.example.com/widget",
      });
      env.dispatchCspViolation({
        effectiveDirective: "frame-src",
        blockedURI: "not-a-valid-uri",
      });
      expect(bridge.state.phase).toBe("mounting-http");

      // Matching frame-src + frameUrl at 500ms transitions directly to blocked-by-host-csp.
      vi.advanceTimersByTime(500);
      env.dispatchCspViolation({
        effectiveDirective: "frame-src",
        blockedURI: FRAME_URL,
      });

      expect(bridge.state).toEqual({
        phase: "degraded",
        generation: 3,
        handle,
        reason: {
          kind: "blocked-by-host-csp",
          violatedDirective: "frame-src",
          blockedUri: FRAME_URL,
        },
      });
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();

      // Advancing past 3000ms does not overwrite the CSP diagnosis with mount-timeout.
      vi.advanceTimersByTime(10_000);
      expect(bridge.state.phase).toBe("degraded");
      if (bridge.state.phase === "degraded") {
        expect(bridge.state.reason.kind).toBe("blocked-by-host-csp");
      }
      expect(states.map((s) => s.phase)).toEqual(["mounting-http", "degraded"]);
      bridge.dispose();

      // Also supports violatedDirective fallback + loopback localhost blockedURI.
      const env2 = createBridgeEnv();
      const bridge2 = createEmbeddedSessionHostBridge({
        handle,
        iframe: env2.iframe,
        container: env2.container,
        transport: createIdleTransport(),
        window: env2.win,
        document: env2.doc,
      });
      env2.dispatchCspViolation({
        violatedDirective: "child-src 'none'",
        blockedURI: "http://localhost:43210/ui/r/other",
      });
      expect(bridge2.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle,
        reason: {
          kind: "blocked-by-host-csp",
          violatedDirective: "child-src 'none'",
          blockedUri: "http://localhost:43210/ui/r/other",
        },
      });
      bridge2.dispose();
    });

    it("Branch B: degrades to mount-timeout after 3000ms without claiming CSP block", () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const handle = makeMcpHandle();

      const bridge = createEmbeddedSessionHostBridge({
        handle,
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
      });

      vi.advanceTimersByTime(2_999);
      expect(bridge.state.phase).toBe("mounting-http");

      vi.advanceTimersByTime(1);
      expect(bridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle,
        reason: {
          kind: "mount-timeout",
          elapsedMs: 3_000,
        },
      });
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();
      bridge.dispose();
    });

    it("Branch C: transitions to initializing on load and degrades to init-timeout after 8000ms", () => {
      vi.useFakeTimers();
      const env = createBridgeEnv();
      const handle = makeMcpHandle();

      const bridge = createEmbeddedSessionHostBridge({
        handle,
        iframe: env.iframe,
        container: env.container,
        transport: createIdleTransport(),
        window: env.win,
        document: env.doc,
      });

      vi.advanceTimersByTime(200);
      env.dispatchIframeLoad();
      expect(bridge.state).toEqual({
        phase: "initializing",
        generation: 1,
        handle,
      });

      // 3000ms mount timer was cleared; at +7999ms still initializing.
      vi.advanceTimersByTime(7_999);
      expect(bridge.state.phase).toBe("initializing");

      // At +8000ms after load -> init-timeout.
      vi.advanceTimersByTime(1);
      expect(bridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle,
        reason: {
          kind: "init-timeout",
          elapsedMs: 8_000,
        },
      });
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();
      bridge.dispose();
    });

    it("Branch D: transitions to child-crashed on crashed event and isolates iframe load errors", async () => {
      const env = createBridgeEnv();
      const handle = makeMcpHandle();
      const onError = vi.fn();
      const onClosed = vi.fn();
      const crashReason = {
        code: "app_exit_nonzero" as const,
        source: "app_exit" as const,
        observedAt: "2026-12-14T15:01:00.000Z",
        exitCode: 1,
        signal: null,
      };

      const transport: EmbeddedSessionTransport = {
        rpc: vi.fn(),
        events: vi.fn((req: EmbedEventsSpec) =>
          Promise.resolve<EmbedEventsResponse>({
            embedId: req.embedId,
            seq: 9,
            snapshot: makeSnapshot({
              status: "crashed",
              reason: crashReason,
            }),
            events: [{ kind: "session-state", seq: 9, status: "crashed" }],
          }),
        ),
      };

      const bridge = createEmbeddedSessionHostBridge({
        handle,
        iframe: env.iframe,
        container: env.container,
        transport,
        window: env.win,
        document: env.doc,
        onError,
        onClosed,
      });

      env.dispatchIframeError();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "IFRAME_LOAD_ERROR" }),
      );

      await flushMicrotasks();

      expect(bridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle,
        reason: {
          kind: "child-crashed",
          status: "crashed",
          reason: crashReason,
        },
      });
      expect(onClosed).toHaveBeenCalledWith({
        embedId: handle.embedId,
        childSessionId: "s4",
        status: "crashed",
        reason: crashReason,
      });
      expect(env.iframe.getAttribute?.("srcdoc")).toBeNull();
      bridge.dispose();
    });

    it("degrades immediately without mounting iframe for web-app and none handles", () => {
      const env = createBridgeEnv();
      const transport = createIdleTransport();

      const webHandle: EmbedWebAppSessionHandle = {
        uiKind: "web-app",
        embedId: "emb_web",
        childSessionId: "s8",
        attachMode: "attach",
        status: "active",
        readOnly: false,
        webUrl: WEB_URL,
      };
      const webStates: EmbeddedSessionFrameState[] = [];
      const webBridge = createEmbeddedSessionHostBridge({
        handle: webHandle,
        iframe: env.iframe,
        transport,
        window: env.win,
        document: env.doc,
        onStateChange: (s) => webStates.push(s),
      });

      expect(webBridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle: webHandle,
        reason: { kind: "web-app-only", webUrl: WEB_URL },
      });
      expect(webStates).toHaveLength(1);
      expect(env.iframe.src).toBe("");
      expect(transport.events).not.toHaveBeenCalled();
      webBridge.updateControlParams({ theme: "dark" });
      expect(webBridge.hostContext.theme).toBe("dark");
      webBridge.dispose();

      const headlessHandle: EmbedHeadlessSessionHandle = {
        uiKind: "none",
        embedId: "emb_none",
        childSessionId: "s9",
        attachMode: "attach",
        status: "active",
        readOnly: true,
      };
      const noneBridge = createEmbeddedSessionHostBridge({
        handle: headlessHandle,
        transport,
        window: env.win,
        document: env.doc,
      });
      expect(noneBridge.state).toEqual({
        phase: "degraded",
        generation: 1,
        handle: headlessHandle,
        reason: { kind: "no-ui" },
      });
      expect(noneBridge.controlParams.readOnly).toBe(true);
      noneBridge.dispose();

      // Missing iframe or window for mcp-app throws a clear error.
      expect(() =>
        createEmbeddedSessionHostBridge({
          handle: makeMcpHandle(),
          transport,
          window: env.win,
        }),
      ).toThrow(/requires an iframe/);
      expect(() =>
        createEmbeddedSessionHostBridge({
          handle: makeMcpHandle(),
          iframe: env.iframe,
          transport,
        }),
      ).toThrow(/requires a browser window/);
    });
  },
);

describe(
  "TC-E25: browser purity and legacy EmbeddedView @deprecated annotations",
  { tags: ["unit"] },
  () => {
    it("emits zero node:* or server SDK runtime imports from embedded-session modules", async () => {
      for (const relPath of [
        "src/embedded-session-types.ts",
        "src/embedded-session-host.ts",
        "src/view.ts",
      ]) {
        const source = await readFile(resolve(packageRoot, relPath), "utf8");
        const runtime = transpileModule(source, {
          compilerOptions: { module: ModuleKind.ESNext },
        }).outputText;
        expect(runtime).not.toMatch(/from\s+["']node:/);
        expect(runtime).not.toMatch(/from\s+["']@ipab\//);
        expect(runtime).not.toMatch(/from\s+["']@modelcontextprotocol\//);
        expect(runtime).not.toMatch(/from\s+["']zod["']/);
      }
      // Verify zero srcdoc references in embedded-session-host.ts or embedded-session-types.ts
      const hostSource = await readFile(
        resolve(packageRoot, "src/embedded-session-host.ts"),
        "utf8",
      );
      const typesSource = await readFile(
        resolve(packageRoot, "src/embedded-session-types.ts"),
        "utf8",
      );
      expect(hostSource).not.toMatch(/\bsrcdoc\b/i);
      expect(typesSource).not.toMatch(/\bsrcdoc\b/i);
      expect(typesSource).not.toMatch(/\bfetchHtml\b/i);
    });

    it("marks legacy single-file srcdoc EmbeddedView exports @deprecated in JSDoc", async () => {
      const serverSource = await readFile(
        resolve(packageRoot, "src/embedded-view.ts"),
        "utf8",
      );
      const hostSource = await readFile(
        resolve(packageRoot, "src/embedded-view-host.ts"),
        "utf8",
      );

      for (const symbol of [
        "EMBEDDED_VIEW_PROTOCOL",
        "createEmbeddedViewRegistry",
        "createEmbeddedViewTool",
        "injectEmbeddedViewCsp",
        "wrapEmbeddedViewModule",
      ]) {
        expect(serverSource).toMatch(
          new RegExp(
            `@deprecated[\\s\\S]{0,220}export\\s+(?:const|function)\\s+${symbol}\\b`,
          ),
        );
      }

      for (const symbol of [
        "EMBEDDED_VIEW_PROTOCOL",
        "detectEmbeddedViewSupport",
        "createEmbeddedViewHost",
        "connectEmbeddedView",
      ]) {
        expect(hostSource).toMatch(
          new RegExp(
            `@deprecated[\\s\\S]{0,220}export\\s+(?:const|function)\\s+${symbol}\\b`,
          ),
        );
      }
    });
  },
);

describe(
  "TC-12: EmbedDetachDirtyPolicy decoupling validation",
  { tags: ["unit"] },
  () => {
    it('restricts EmbedDetachDirtyPolicy to "negotiate-close" | "keep-detached" and rejects "save"/"discard"', () => {
      expectTypeOf<EmbedDetachDirtyPolicy>().toEqualTypeOf<
        "negotiate-close" | "keep-detached"
      >();

      expect(resolveEmbedDetachRequest({ embedId: "emb_01" })).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "negotiate-close",
        graceMs: DEFAULT_EMBED_LIMITS_CONFIG.ephemeralCleanupGraceMs,
      });

      expect(
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "negotiate-close",
          graceMs: 0,
        }),
      ).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "negotiate-close",
        graceMs: 0,
      });

      expect(
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "keep-detached",
          graceMs: 0,
        }),
      ).toEqual({
        embedId: "emb_01",
        dirtyPolicy: "keep-detached",
        graceMs: 0,
      });

      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "save" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "save" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(/negotiate-close/);

      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "discard" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(RangeError);
      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "discard" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(/negotiate-close/);

      expect(() =>
        resolveEmbedDetachRequest({
          embedId: "emb_01",
          dirtyPolicy: "invalid-policy" as unknown as EmbedDetachDirtyPolicy,
        }),
      ).toThrow(RangeError);
    });
  },
);
