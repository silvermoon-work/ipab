// @vitest-environment jsdom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import * as editorViewEntry from "../src/editor/view.js";
import type { EditorViewRuntime } from "../src/editor/view.js";
import * as mcpAppsViewEntry from "../src/mcp-apps/view.js";
import {
  bootViewerView,
  type ViewerSessionMeta,
  type ViewerViewMount,
  type ViewerViewRuntime,
  type ViewerViewState,
} from "../src/viewer/view.js";
import * as viewerViewEntry from "../src/viewer/view.js";

interface JsdomDocument {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

interface JsdomWindow {
  readonly parent: {
    postMessage(message: unknown, targetOrigin?: unknown): void;
  };
  addEventListener(type: "message", listener: (event: unknown) => void): void;
  removeEventListener(
    type: "message",
    listener: (event: unknown) => void,
  ): void;
  dispatchEvent(event: Event): boolean;
}

const domGlobals = globalThis as unknown as {
  readonly window: JsdomWindow;
  readonly document: JsdomDocument;
  readonly MessageEvent: new (
    type: string,
    init: { data: unknown; source?: unknown },
  ) => Event;
};

interface SentMessage {
  readonly message: Record<string, unknown>;
}

function setupHostHarness() {
  const sent: SentMessage[] = [];
  vi.spyOn(domGlobals.window.parent, "postMessage").mockImplementation(
    (message: unknown) => {
      sent.push({ message: message as Record<string, unknown> });
    },
  );

  function sendFromHost(
    data: unknown,
    source: unknown = domGlobals.window.parent,
  ) {
    domGlobals.window.dispatchEvent(
      new domGlobals.MessageEvent("message", { data, source }),
    );
  }

  function lastSent(): Record<string, unknown> {
    const entry = sent[sent.length - 1];
    if (!entry) throw new Error("No messages sent");
    return entry.message;
  }

  return { sent, sendFromHost, lastSent };
}

beforeEach(() => {
  Object.defineProperty(domGlobals.document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe(
  "@ipab/open-sdk/viewer/view & bootViewerView",
  { tags: ["unit"] },
  () => {
    it("exports bootViewerView from ./viewer/view and ./mcp-apps/view without editor write APIs in ./viewer/view", () => {
      expect(typeof viewerViewEntry.bootViewerView).toBe("function");
      expect("bootEditorView" in viewerViewEntry).toBe(false);
      expect("subscribeOpenSessionUpdates" in viewerViewEntry).toBe(false);

      expect(typeof editorViewEntry.bootEditorView).toBe("function");
      expect(typeof editorViewEntry.subscribeOpenSessionUpdates).toBe(
        "function",
      );

      expect(typeof mcpAppsViewEntry.bootViewerView).toBe("function");
      expect(typeof mcpAppsViewEntry.bootEditorView).toBe("function");
    });

    it("narrows ViewerViewRuntime strictly to read-only members and ViewerSessionMeta to { status, bundle }", async () => {
      type Model = { readonly title: string };

      // Static type boundaries
      expectTypeOf<keyof ViewerViewRuntime<Model>>().toEqualTypeOf<
        | "current"
        | "hostContext"
        | "subscribe"
        | "subscribeHostContext"
        | "scheduleModelContext"
        | "query"
        | "close"
      >();
      expectTypeOf<keyof ViewerSessionMeta>().toEqualTypeOf<
        "status" | "bundle"
      >();
      expectTypeOf<EditorViewRuntime<Model>>().toMatchTypeOf<{
        apply: (
          operator: string,
          input: Record<string, unknown>,
        ) => Promise<unknown>;
        save: (options?: { readonly expectCid?: string }) => Promise<unknown>;
      }>();

      const harness = setupHostHarness();
      const container = { textContent: null as string | null };
      let capturedRuntime: ViewerViewRuntime<Model> | undefined;
      const observed: ViewerViewState<Model>[] = [];
      const observedHostContexts: Array<{ readonly theme?: string }> = [];
      const cleanup = vi.fn();

      const mount: ViewerViewMount<Model> = (el, runtime) => {
        capturedRuntime = runtime;
        el.textContent = `${runtime.current.model.title}:${runtime.current.meta.bundle.cid}`;
        const unsub = runtime.subscribe((next) => {
          observed.push(next);
          el.textContent = `${next.model.title}:${next.meta.status}`;
        });
        const unsubHost = runtime.subscribeHostContext((context) => {
          observedHostContexts.push(context);
        });
        return () => {
          unsub();
          unsubHost();
          cleanup();
        };
      };

      const booting = bootViewerView<Model>({
        appInfo: { name: "doc-viewer", version: "1.0.0" },
        container,
        mount,
      });

      // Complete ui/initialize handshake
      const initReq = harness.lastSent();
      expect(initReq["method"]).toBe("ui/initialize");
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: initReq["id"],
        result: {
          hostContext: { theme: "light" },
          hostCapabilities: {},
        },
      });

      // Wait for session_state request
      await vi.waitFor(() => {
        expect(harness.lastSent()["method"]).toBe("tools/call");
      });
      const stateReq = harness.lastSent();
      expect((stateReq["params"] as { name: string }).name).toBe(
        "session_state",
      );
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: stateReq["id"],
        result: {
          content: [],
          structuredContent: {
            model: { title: "Read-Only Doc" },
            meta: {
              status: "open",
              bundle: {
                cid: "bafyviewerdoc",
                typeCid: "bafytypecid",
                title: "Doc Title",
              },
            },
          },
        },
      });

      const handle = await booting;
      expect(capturedRuntime).toBeDefined();
      const runtime = capturedRuntime!;

      // Runtime key boundary: strictly no apply or save
      expect(Object.keys(runtime).sort()).toEqual([
        "close",
        "current",
        "hostContext",
        "query",
        "scheduleModelContext",
        "subscribe",
        "subscribeHostContext",
      ]);
      expect("apply" in runtime).toBe(false);
      expect("save" in runtime).toBe(false);

      // Host context initial value & updates
      expect(runtime.hostContext).toEqual({ theme: "light" });
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "dark" },
      });
      expect(runtime.hostContext).toEqual({ theme: "dark" });
      expect(observedHostContexts).toEqual([{ theme: "dark" }]);

      // Focus model context sync through narrowed runtime
      const contextPromise = runtime.scheduleModelContext(
        { content: [{ type: "text", text: "focus: section-1" }] },
        { debounceMs: 0 },
      );
      await vi.waitFor(() => {
        expect(harness.lastSent()["method"]).toBe("ui/update-model-context");
      });
      const contextReq = harness.lastSent();
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: contextReq["id"],
        result: {},
      });
      await contextPromise;

      // Meta key boundary: strictly { status, bundle }
      expect(runtime.current).toEqual({
        model: { title: "Read-Only Doc" },
        meta: {
          status: "open",
          bundle: {
            cid: "bafyviewerdoc",
            typeCid: "bafytypecid",
            title: "Doc Title",
          },
        },
      });
      expect("dirty" in runtime.current.meta).toBe(false);
      expect("confirmedCid" in runtime.current.meta).toBe(false);
      expect("pendingDraft" in runtime.current.meta).toBe(false);
      expect(container.textContent).toBe("Read-Only Doc:bafyviewerdoc");

      // Query works through narrowed runtime
      const queryPromise = runtime.query("read_doc", {});
      const queryReq = harness.lastSent();
      expect((queryReq["params"] as { name: string }).name).toBe("read_doc");
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: queryReq["id"],
        result: { content: [], structuredContent: { ok: true } },
      });
      await expect(queryPromise).resolves.toEqual({
        content: [],
        structuredContent: { ok: true },
      });

      // Close updates narrowed status to closed
      const closePromise = runtime.close();
      await Promise.resolve();
      const closeReq = harness.lastSent();
      expect((closeReq["params"] as { name: string }).name).toBe("close");
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: closeReq["id"],
        result: {
          content: [],
          structuredContent: { status: "closed", bundleCid: "bafyviewerdoc" },
        },
      });
      await closePromise;
      expect(observed).toHaveLength(1);
      expect(observed[0]!.meta.status).toBe("closed");
      expect(container.textContent).toBe("Read-Only Doc:closed");

      handle.dispose();
      expect(cleanup).toHaveBeenCalledTimes(1);

      // Post-dispose scheduleModelContext is a silent no-op
      const sentBefore = harness.sent.length;
      await runtime.scheduleModelContext(
        { content: [{ type: "text", text: "ignored" }] },
        { debounceMs: 0 },
      );
      expect(harness.sent.length).toBe(sentBefore);
    });

    it("forwards all bootViewerView options and normalizes fallback viewer meta fields", async () => {
      type Model = { readonly title: string };
      const harness = setupHostHarness();
      const container = { textContent: null as string | null };
      let capturedRuntime!: ViewerViewRuntime<Model>;

      const booting = bootViewerView<Model>({
        appInfo: { name: "doc-viewer-opts", version: "1.0.0" },
        container,
        window: domGlobals.window as unknown as NonNullable<
          Parameters<typeof bootViewerView>[0]["window"]
        >,
        document: domGlobals.document,
        targetOrigin: "*",
        requestTimeoutMs: 5_000,
        debounceMs: 25,
        fallbackPollIntervalMs: 10_000,
        mount(_el, runtime) {
          capturedRuntime = runtime;
          runtime.subscribe(() => {
            throw new Error("listener error isolated");
          });
          runtime.subscribeHostContext(() => {
            throw new Error("host context listener error isolated");
          });
        },
      });

      const initReq = harness.lastSent();
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: initReq["id"],
        result: { hostContext: { theme: "light" }, hostCapabilities: {} },
      });

      await vi.waitFor(() => {
        expect(harness.lastSent()["method"]).toBe("tools/call");
      });
      const stateReq = harness.lastSent();
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: stateReq["id"],
        result: {
          content: [],
          structuredContent: {
            model: { title: "With Desc" },
            meta: {
              status: 123,
              confirmedCid: "bafy-fallback-cid",
              bundle: {
                description: "Full description",
              },
            },
          },
        },
      });

      const handle = await booting;
      expect(capturedRuntime.current.meta).toEqual({
        status: "open",
        bundle: {
          cid: "bafy-fallback-cid",
          typeCid: "",
          description: "Full description",
        },
      });

      // Host context error in listener does not break delivery
      expect(() => {
        harness.sendFromHost({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { theme: "dark" },
        });
      }).not.toThrow();

      // Dispose and verify post-dispose subscribe/subscribeHostContext return no-op unsubscribers
      handle.dispose();
      const unsubA = capturedRuntime.subscribe(() => {});
      const unsubB = capturedRuntime.subscribeHostContext(() => {});
      expect(() => {
        unsubA();
        unsubB();
      }).not.toThrow();
    });

    it("TC-12: viewer and editor view runtimes consistently pass through single-bubble collapsed model context", async () => {
      type Model = { readonly title: string };
      const sharedInput = {
        content: [{ type: "text" as const, text: "Document: README.md" }],
        structuredContent: { path: "README.md", line: 42 },
      };
      const expectedParams = {
        content: [
          {
            type: "text",
            text: 'Document: README.md\n\n```json\n{\n  "path": "README.md",\n  "line": 42\n}\n```',
          },
        ],
      };

      // 1. Viewer runtime
      const viewerHarness = setupHostHarness();
      let viewerRuntime!: ViewerViewRuntime<Model>;
      const viewerBooting = bootViewerView<Model>({
        appInfo: { name: "doc-viewer-ctx", version: "1.0.0" },
        container: { textContent: null as string | null },
        debounceMs: 0,
        mount(_el, runtime) {
          viewerRuntime = runtime;
        },
      });
      const viewerInit = viewerHarness.lastSent();
      viewerHarness.sendFromHost({
        jsonrpc: "2.0",
        id: viewerInit["id"],
        result: { hostContext: {}, hostCapabilities: {} },
      });
      await vi.waitFor(() => {
        expect(viewerHarness.lastSent()["method"]).toBe("tools/call");
      });
      viewerHarness.sendFromHost({
        jsonrpc: "2.0",
        id: viewerHarness.lastSent()["id"],
        result: {
          content: [],
          structuredContent: {
            model: { title: "README.md" },
            meta: {
              status: "open",
              bundle: { cid: "bafyviewer", typeCid: "bafytype" },
            },
          },
        },
      });
      const viewerHandle = await viewerBooting;

      const viewerCtxPromise = viewerRuntime.scheduleModelContext(sharedInput, {
        debounceMs: 0,
      });
      await vi.waitFor(() => {
        expect(viewerHarness.lastSent()["method"]).toBe(
          "ui/update-model-context",
        );
      });
      const viewerCtxReq = viewerHarness.lastSent();
      viewerHarness.sendFromHost({
        jsonrpc: "2.0",
        id: viewerCtxReq["id"],
        result: {},
      });
      await viewerCtxPromise;
      const viewerParams = viewerCtxReq["params"] as Record<string, unknown>;
      viewerHandle.dispose();
      vi.restoreAllMocks();

      // 2. Editor runtime
      const editorHarness = setupHostHarness();
      let editorRuntime!: EditorViewRuntime<Model>;
      const editorBooting = editorViewEntry.bootEditorView<Model>({
        appInfo: { name: "doc-editor-ctx", version: "1.0.0" },
        container: { textContent: null as string | null },
        debounceMs: 0,
        mount(_el, runtime) {
          editorRuntime = runtime;
        },
      });
      const editorInit = editorHarness.lastSent();
      editorHarness.sendFromHost({
        jsonrpc: "2.0",
        id: editorInit["id"],
        result: { hostContext: {}, hostCapabilities: {} },
      });
      await vi.waitFor(() => {
        expect(editorHarness.lastSent()["method"]).toBe("tools/call");
      });
      editorHarness.sendFromHost({
        jsonrpc: "2.0",
        id: editorHarness.lastSent()["id"],
        result: {
          content: [],
          structuredContent: {
            model: { title: "README.md" },
            meta: {
              revision: 0,
              confirmedCid: "bafyeditor",
              dirty: false,
              readOnly: false,
              status: "open",
              target: {
                uri: "ipab://local/readme",
                writable: true,
                baseCid: "bafyeditor",
              },
              pendingDraft: null,
            },
          },
        },
      });
      const editorHandle = await editorBooting;

      const editorCtxPromise = editorRuntime.scheduleModelContext(sharedInput, {
        debounceMs: 0,
      });
      await vi.waitFor(() => {
        expect(editorHarness.lastSent()["method"]).toBe(
          "ui/update-model-context",
        );
      });
      const editorCtxReq = editorHarness.lastSent();
      editorHarness.sendFromHost({
        jsonrpc: "2.0",
        id: editorCtxReq["id"],
        result: {},
      });
      await editorCtxPromise;
      const editorParams = editorCtxReq["params"] as Record<string, unknown>;
      editorHandle.dispose();

      expect(viewerParams).toEqual(expectedParams);
      expect(editorParams).toEqual(expectedParams);
      expect(viewerParams).toEqual(editorParams);
      expect("structuredContent" in viewerParams).toBe(false);
      expect("structuredContent" in editorParams).toBe(false);
    });
  },
);
