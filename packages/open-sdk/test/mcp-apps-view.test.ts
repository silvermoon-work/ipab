// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootEditorView,
  MCP_APPS_PROTOCOL_VERSION,
  McpAppRpcError,
  OpenViewSyncError,
  OPEN_SESSION_UPDATED_NOTIFICATION,
  connectMcpAppView,
  subscribeOpenSessionUpdates,
  type ConnectMcpAppViewOptions,
  type EditorViewMount,
  type EditorViewRuntime,
  type McpAppToolCallResult,
  type McpAppViewClient,
  type OpenSessionViewState,
} from "../src/mcp-apps/view.js";
import { imageResult } from "./tool-fixtures.js";

interface JsdomDocument {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
  dispatchEvent(event: Event): boolean;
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
  readonly targetOrigin: string;
}

function setupHostHarness() {
  const sent: SentMessage[] = [];
  const postMessage = vi
    .spyOn(domGlobals.window.parent, "postMessage")
    .mockImplementation((message: unknown, targetOrigin?: unknown) => {
      sent.push({
        message: message as Record<string, unknown>,
        targetOrigin: typeof targetOrigin === "string" ? targetOrigin : "",
      });
    });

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

  return { sent, sendFromHost, lastSent, postMessage };
}

const activeClients = new Set<McpAppViewClient>();

async function nativeRuntimeHarness() {
  const host = setupHostHarness();
  const requests: Record<string, unknown>[] = [];
  const waiting: Array<(request: Record<string, unknown>) => void> = [];
  const toolNames: string[] = [];
  host.postMessage.mockImplementation((raw: unknown) => {
    const request = raw as Record<string, unknown>;
    if (request["method"] === "ui/initialize") {
      queueMicrotask(() => {
        host.sendFromHost({
          jsonrpc: "2.0",
          id: request["id"],
          result: { hostContext: {}, hostCapabilities: {} },
        });
      });
    } else if (request["method"] === "tools/call") {
      const params = request["params"] as { name: string };
      toolNames.push(params.name);
      const waiter = waiting.shift();
      if (waiter) waiter(request);
      else requests.push(request);
    }
  });
  const take = (): Promise<Record<string, unknown>> => {
    const request = requests.shift();
    return request
      ? Promise.resolve(request)
      : new Promise((resolve) => waiting.push(resolve));
  };
  const reply = (
    request: Record<string, unknown>,
    result: McpAppToolCallResult,
  ) => {
    host.sendFromHost({ jsonrpc: "2.0", id: request["id"], result });
  };
  const state = (
    title: string,
    revision: number,
    saved = false,
  ): McpAppToolCallResult => ({
    content: [],
    structuredContent: {
      model: { title },
      meta: {
        revision,
        confirmedCid: saved ? "cid-saved" : "cid-0",
        dirty: !saved,
        readOnly: false,
        status: "open",
        target: {
          uri: "ipab://local/test",
          writable: true,
          baseCid: saved ? "cid-saved" : "cid-0",
        },
        pendingDraft: null,
      },
    },
  });
  let runtime!: EditorViewRuntime<{ title: string }>;
  const starting = bootEditorView<{ title: string }>({
    appInfo: { name: "native-view", version: "1" },
    container: { textContent: "" },
    debounceMs: 0,
    mount: (_container, value) => {
      runtime = value;
    },
  });
  reply(await take(), state("A", 0));
  const handle = await starting;
  const event = (eventSeq: number, status = "active") => {
    host.sendFromHost({
      jsonrpc: "2.0",
      method: OPEN_SESSION_UPDATED_NOTIFICATION,
      params: {
        sessionId: "s1",
        eventSeq,
        status,
        revision: eventSeq,
        targetBaseCid: "cid-0",
      },
    });
  };
  return { ...host, take, reply, state, runtime, handle, toolNames, event };
}

describe(
  "native browser results and ordered synchronization",
  { tags: ["mock"] },
  () => {
    it("TC-01/06: returns full results and native errors, refreshes only known state, including draft actions", async () => {
      const h = await nativeRuntimeHarness();
      try {
        const raw = imageResult();
        const query = h.runtime.query("inspect");
        const queryRequest = await h.take();
        expect(queryRequest["params"]).toEqual({
          name: "inspect",
          arguments: {},
        });
        h.reply(queryRequest, raw);
        expect(await query).toEqual(raw);
        expect(h.runtime.current.model.title).toBe("A");
        for (const name of ["annotate", "restore_draft", "discard_draft"]) {
          let settled = false;
          const applying = h.runtime.apply(name, {}).then((result) => {
            settled = true;
            return result;
          });
          h.reply(await h.take(), raw);
          const refresh = await h.take();
          expect(refresh["params"]).toEqual({
            name: "session_state",
            arguments: {},
          });
          expect(settled).toBe(false);
          h.reply(refresh, h.state("authoritative", 1));
          expect(await applying).toEqual(raw);
          expect(h.runtime.current.model.title).toBe("authoritative");
        }
        for (const call of [
          () => h.runtime.query("failed"),
          () => h.runtime.apply("failed", {}),
        ]) {
          const pending = call();
          h.reply(await h.take(), { ...raw, isError: true });
          expect(await pending).toEqual({ ...raw, isError: true });
        }
        for (const invalid of [null, [], "argument"]) {
          // @ts-expect-error TC-01/02: explicit invalid roots cannot be converted to {}.
          await expect(h.runtime.query("inspect", invalid)).rejects.toThrow(
            "plain JSON object",
          );
          // @ts-expect-error TC-01/02: apply requires a JSON object too.
          await expect(h.runtime.apply("annotate", invalid)).rejects.toThrow(
            "plain JSON object",
          );
        }
        expect(h.toolNames.filter((name) => name === "failed")).toHaveLength(2);
      } finally {
        h.handle.dispose();
      }
    });

    it.each(["transport", "protocol", "invalid"] as const)(
      "TC-08: retains committed result and cause after %s refresh failure without write replay",
      async (failure) => {
        const h = await nativeRuntimeHarness();
        try {
          const raw = imageResult();
          const applying = h.runtime.apply("annotate", {});
          h.reply(await h.take(), raw);
          const refresh = await h.take();
          const rejected =
            expect(applying).rejects.toBeInstanceOf(OpenViewSyncError);
          if (failure === "transport") {
            h.sendFromHost({
              jsonrpc: "2.0",
              id: refresh["id"],
              error: { code: -32000, message: "state unavailable" },
            });
          } else {
            h.reply(
              refresh,
              failure === "protocol"
                ? { content: [], isError: true }
                : { content: [], structuredContent: { invalid: true } },
            );
          }
          await rejected;
          const error: unknown = await applying.catch(
            (cause: unknown) => cause,
          );
          if (!(error instanceof OpenViewSyncError))
            throw new Error("Missing sync error");
          expect(error.result).toEqual(raw);
          expect(error.cause).toBeInstanceOf(Error);
          expect(error.message).not.toContain("iVBOR");
          expect(h.runtime.current.model.title).toBe("A");
          expect(
            h.toolNames.filter((name) => name === "annotate"),
          ).toHaveLength(1);
          const next = h.runtime.apply("new-write", {});
          h.reply(await h.take(), { content: [] });
          h.reply(await h.take(), h.state("B", 2));
          await next;
          expect(h.runtime.current.model.title).toBe("B");
        } finally {
          h.handle.dispose();
        }
      },
    );

    it("TC-07: serializes old event reads, apply plus fresh read, and same-revision save metadata", async () => {
      const h = await nativeRuntimeHarness();
      try {
        h.event(1);
        const stale = await h.take();
        const applying = h.runtime.apply("annotate", {});
        const saving = h.runtime.save();
        expect(h.toolNames).toEqual(["session_state", "session_state"]);
        h.reply(stale, h.state("old-event", 1));
        const operator = await h.take();
        expect(operator["params"]).toMatchObject({ name: "annotate" });
        h.reply(operator, imageResult());
        const fresh = await h.take();
        expect(fresh["params"]).toMatchObject({ name: "session_state" });
        expect(h.toolNames).not.toContain("save");
        h.reply(fresh, h.state("B", 2));
        await applying;
        const save = await h.take();
        h.reply(save, {
          content: [],
          structuredContent: {
            status: "saved",
            revision: 2,
            bundleCid: "cid-saved",
            uri: "ipab://local/test",
          },
        });
        await saving;
        expect(h.runtime.current).toMatchObject({
          model: { title: "B" },
          meta: {
            revision: 2,
            dirty: false,
            confirmedCid: "cid-saved",
            target: { baseCid: "cid-saved" },
          },
        });
        h.event(3);
        const afterSave = await h.take();
        h.reply(afterSave, h.state("B", 2, true));
        await Promise.resolve();
        expect(h.runtime.current.meta.confirmedCid).toBe("cid-saved");
      } finally {
        h.handle.dispose();
      }
    });

    it.each(["terminal", "dispose"] as const)(
      "TC-07: ignores late open fetch after %s",
      async (end) => {
        const h = await nativeRuntimeHarness();
        const changed = vi.fn();
        h.runtime.subscribe(changed);
        h.event(1);
        const refresh = await h.take();
        if (end === "terminal") h.event(2, "finished");
        else h.handle.dispose();
        const before = changed.mock.calls.length;
        h.reply(refresh, h.state("late-open", 1));
        await Promise.resolve();
        await Promise.resolve();
        expect(h.runtime.current.model.title).toBe("A");
        expect(changed).toHaveBeenCalledTimes(before);
        if (end === "terminal")
          expect(h.runtime.current.meta.status).toBe("closed");
        h.handle.dispose();
      },
    );
  },
);

async function handshake(
  harness: ReturnType<typeof setupHostHarness>,
  options: Partial<ConnectMcpAppViewOptions> = {},
): Promise<McpAppViewClient> {
  const connecting = connectMcpAppView({
    appInfo: { name: "test-view", version: "1.0.0" },
    ...options,
  });
  const initReq = harness.lastSent();
  harness.sendFromHost({
    jsonrpc: "2.0",
    id: initReq["id"],
    result: {
      hostContext: { theme: "dark", displayMode: "inline" },
      hostCapabilities: { openLinks: {} },
    },
  });
  const client = await connecting;
  activeClients.add(client);
  return client;
}

beforeEach(() => {
  Object.defineProperty(domGlobals.document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

afterEach(() => {
  for (const client of activeClients) {
    client.close();
  }
  activeClients.clear();
  vi.restoreAllMocks();
});

describe(
  "@ipab/open-sdk/mcp-apps/view re-export from @ipab/mcp-apps-sdk/view",
  { tags: ["unit"] },
  () => {
    it("performs 2026-01-26 handshake and supports callTool, readResource, notifySizeChanged, and teardown", async () => {
      const harness = setupHostHarness();
      const onTeardown = vi.fn();
      const client = await handshake(harness, { onTeardown });

      expect(MCP_APPS_PROTOCOL_VERSION).toBe("2026-01-26");
      expect(client.hostContext).toEqual({
        theme: "dark",
        displayMode: "inline",
      });
      expect(client.hostCapabilities).toEqual({ openLinks: {} });

      // Direct logical tool call without toolMap prefixing
      const toolPromise = client.callTool("session_state", { verbose: true });
      const toolReq = harness.lastSent();
      expect(toolReq).toMatchObject({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "session_state", arguments: { verbose: true } },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: toolReq["id"],
        result: { content: [], structuredContent: { revision: 2 } },
      });
      expect(await toolPromise).toEqual({
        content: [],
        structuredContent: { revision: 2 },
      });

      // readResource (Layer 1 capability)
      const resPromise = client.readResource("ui://test/view");
      const resReq = harness.lastSent();
      expect(resReq).toMatchObject({
        jsonrpc: "2.0",
        method: "resources/read",
        params: { uri: "ui://test/view" },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: resReq["id"],
        result: { contents: [{ uri: "ui://test/view", text: "ok" }] },
      });
      expect(await resPromise).toEqual({
        contents: [{ uri: "ui://test/view", text: "ok" }],
      });

      // notifySizeChanged (Layer 1 capability)
      client.notifySizeChanged({ width: 640, height: 480 });
      expect(harness.lastSent()).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { width: 640, height: 480 },
      });

      // RPC error propagation
      const errPromise = client.callTool("bad_tool");
      const errReq = harness.lastSent();
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: errReq["id"],
        error: { code: -32601, message: "Method not found" },
      });
      await expect(errPromise).rejects.toBeInstanceOf(McpAppRpcError);

      // Teardown
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: 99,
        method: "ui/resource-teardown",
        params: { reason: "host-closed" },
      });
      expect(onTeardown).toHaveBeenCalledExactlyOnceWith({
        reason: "host-closed",
      });
      expect(client.closed).toBe(true);
    });
  },
);

describe(
  "TC-12: subscribeOpenSessionUpdates realtime sync and dirty guard",
  { tags: ["unit"] },
  () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("coalesces burst notifications, skips duplicates, protects dirty local drafts, reacts to targetBaseCid changes, and handles terminal/unsubscribe", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();

      let currentState: McpAppToolCallResult = {
        content: [],
        structuredContent: {
          model: { text: "v0" },
          revision: 0,
          target: {
            uri: "ipab://local/demo/doc",
            writable: true,
            baseCid: "cid-base",
          },
        },
      };
      const callTool = vi.fn(() => Promise.resolve(currentState));
      const mockClient = { callTool, closed: false };

      let localDraft = "v0";
      let dirty = false;
      const onRemoteUpdate = vi.fn((state: McpAppToolCallResult) => {
        const sc = state.structuredContent as {
          model: { text: string };
        };
        localDraft = sc.model.text;
      });
      const onDirtyRemoteUpdate = vi.fn();
      const onSessionEnded = vi.fn();

      const sub = subscribeOpenSessionUpdates(mockClient, {
        initialRevision: 0,
        initialTargetBaseCid: "cid-base",
        debounceMs: 40,
        isDirty: () => dirty,
        onRemoteUpdate,
        onDirtyRemoteUpdate,
        onSessionEnded,
      });

      // Step 2: burst notifications (revision 1 and revision 2) coalesce into one session_state fetch
      currentState = {
        content: [],
        structuredContent: {
          model: { text: "v2" },
          revision: 2,
          target: {
            uri: "ipab://local/demo/doc",
            writable: true,
            baseCid: "cid-base",
          },
        },
      };
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s1",
          eventSeq: 1,
          status: "active",
          revision: 1,
          targetBaseCid: "cid-base",
        },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s1",
          eventSeq: 2,
          status: "active",
          revision: 2,
          targetBaseCid: "cid-base",
        },
      });

      await vi.advanceTimersByTimeAsync(50);
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(callTool).toHaveBeenCalledWith("session_state", {});
      expect(onRemoteUpdate).toHaveBeenCalledTimes(1);
      expect(localDraft).toBe("v2");
      expect(onDirtyRemoteUpdate).not.toHaveBeenCalled();

      // Step 3: duplicate notification with unchanged revision and targetBaseCid does not refetch
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s1",
          eventSeq: 3,
          status: "active",
          revision: 2,
          targetBaseCid: "cid-base",
        },
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(callTool).toHaveBeenCalledTimes(1);

      // Step 4: dirty local draft is never silently overwritten
      localDraft = "local draft";
      dirty = true;
      currentState = {
        content: [],
        structuredContent: {
          model: { text: "v3-remote" },
          revision: 3,
          target: {
            uri: "ipab://local/demo/doc",
            writable: true,
            baseCid: "cid-base",
          },
        },
      };
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s1",
          eventSeq: 4,
          status: "active",
          revision: 3,
          targetBaseCid: "cid-base",
        },
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(callTool).toHaveBeenCalledTimes(2);
      expect(localDraft).toBe("local draft");
      expect(onRemoteUpdate).toHaveBeenCalledTimes(1);
      expect(onDirtyRemoteUpdate).toHaveBeenCalledTimes(1);
      expect(onDirtyRemoteUpdate).toHaveBeenCalledWith(
        currentState,
        expect.objectContaining({ revision: 3, eventSeq: 4 }),
      );

      // Step 5: targetBaseCid change alone (same revision) triggers sync
      dirty = false;
      currentState = {
        content: [],
        structuredContent: {
          model: { text: "v3-remote" },
          revision: 3,
          target: {
            uri: "ipab://local/demo/doc",
            writable: true,
            baseCid: "cid-local-saved",
          },
        },
      };
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s1",
          eventSeq: 5,
          status: "active",
          revision: 3,
          targetBaseCid: "cid-local-saved",
          saved: true,
        },
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(callTool).toHaveBeenCalledTimes(3);
      expect(onRemoteUpdate).toHaveBeenCalledTimes(2);
      expect(onRemoteUpdate).toHaveBeenLastCalledWith(
        currentState,
        expect.objectContaining({ targetBaseCid: "cid-local-saved" }),
      );

      // Step 6: terminal notification invokes onSessionEnded, and unsubscribe ignores further events
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s1",
          eventSeq: 6,
          status: "finished",
          revision: 3,
          targetBaseCid: "cid-local-saved",
          outputCid: "bafy-final",
        },
      });
      expect(onSessionEnded).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: "finished",
          outputCid: "bafy-final",
        }),
      );

      sub.unsubscribe();
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s1",
          eventSeq: 7,
          status: "active",
          revision: 4,
          targetBaseCid: "cid-local-saved",
        },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(callTool).toHaveBeenCalledTimes(3);
    });

    it("refreshes when revision is null and eventSeq increases, and supports optional fallback polling", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();

      let rev = 0;
      const callTool = vi.fn(() =>
        Promise.resolve<McpAppToolCallResult>({
          content: [],
          structuredContent: { revision: rev, target: null },
        }),
      );
      const onRemoteUpdate = vi.fn();
      const onSessionEnded = vi.fn();

      const sub = subscribeOpenSessionUpdates(
        { callTool, closed: false },
        {
          debounceMs: 10,
          fallbackPollIntervalMs: 1000,
          onRemoteUpdate,
          onSessionEnded,
        },
      );

      // Custom Open App without reportOpenSession: revision is null, eventSeq increases
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s2",
          eventSeq: 1,
          status: "active",
          revision: null,
          targetBaseCid: null,
        },
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(onRemoteUpdate).toHaveBeenCalledTimes(1);

      // Fallback poll fires with unchanged revision -> no extra onRemoteUpdate
      await vi.advanceTimersByTimeAsync(1000);
      expect(callTool).toHaveBeenCalledTimes(2);
      expect(onRemoteUpdate).toHaveBeenCalledTimes(1);

      // Fallback poll fires after remote change -> delivers onRemoteUpdate
      rev = 1;
      await vi.advanceTimersByTimeAsync(1000);
      expect(callTool).toHaveBeenCalledTimes(3);
      expect(onRemoteUpdate).toHaveBeenCalledTimes(2);

      // Crashed status stops fallback polling
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s2",
          eventSeq: 2,
          status: "crashed",
          revision: null,
          targetBaseCid: null,
          error: "boom",
        },
      });
      expect(onSessionEnded).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: "crashed", error: "boom" }),
      );

      await vi.advanceTimersByTimeAsync(3000);
      expect(callTool).toHaveBeenCalledTimes(3);
      sub.unsubscribe();
    });

    it("covers message filtering, debounceMs=0, in-flight coalescing, onError, syncState, refresh, and idempotent unsubscribe", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();

      let resolveFirst: ((v: McpAppToolCallResult) => void) | undefined;
      let callNum = 0;
      const fetchState = vi.fn(() => {
        callNum++;
        if (callNum === 1) {
          return new Promise<McpAppToolCallResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        if (callNum === 2) {
          return Promise.reject(new Error("fetch failed"));
        }
        return Promise.resolve<McpAppToolCallResult>({
          content: [],
          structuredContent: {
            revision: 5,
            target: { baseCid: "cid-5" },
          },
        });
      });

      const onRemoteUpdate = vi.fn();
      const onError = vi.fn();
      const mockClient = {
        callTool: vi.fn(),
        closed: false,
      };

      const sub = subscribeOpenSessionUpdates(mockClient, {
        debounceMs: 0,
        fetchState,
        onRemoteUpdate,
        onError,
      });

      // Ignored messages: wrong source, non-record, wrong jsonrpc, has id, wrong method, invalid params
      harness.sendFromHost(
        { jsonrpc: "2.0", method: OPEN_SESSION_UPDATED_NOTIFICATION },
        {},
      );
      harness.sendFromHost("not-an-object");
      harness.sendFromHost({
        jsonrpc: "1.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: 1,
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
      });
      harness.sendFromHost({ jsonrpc: "2.0", method: "other/method" });
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: { sessionId: 123 },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s3",
          eventSeq: Number.NaN,
          status: "active",
          revision: 1,
          targetBaseCid: null,
        },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s3",
          eventSeq: 1,
          status: "",
          revision: 1,
          targetBaseCid: null,
        },
      });
      expect(fetchState).not.toHaveBeenCalled();

      // Valid event with debounceMs=0 triggers immediate fetch
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s3",
          eventSeq: 1,
          status: "active",
          revision: 1,
          targetBaseCid: "cid-1",
          saved: true,
          outputCid: "cid-out",
          error: null,
        },
      });
      expect(fetchState).toHaveBeenCalledTimes(1);

      // Second event while first fetch is in flight sets needsRefetch + pendingEvent
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s3",
          eventSeq: 2,
          status: "active",
          revision: 2,
          targetBaseCid: "cid-2",
        },
      });
      // Stale eventSeq <= knownEventSeq after first resolves will be ignored
      resolveFirst?.({
        content: [],
        structuredContent: {
          revision: 1,
          target: { baseCid: "cid-1" },
        },
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(onRemoteUpdate).toHaveBeenCalledTimes(1);
      // Coalesced second fetch ran and rejected -> onError called
      expect(fetchState).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledTimes(1);

      // Stale eventSeq is ignored
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s3",
          eventSeq: 1,
          status: "active",
          revision: 99,
          targetBaseCid: "cid-99",
        },
      });
      expect(fetchState).toHaveBeenCalledTimes(2);

      // syncState + manual refresh
      sub.syncState({ revision: 4, targetBaseCid: "cid-4" });
      await sub.refresh();
      expect(fetchState).toHaveBeenCalledTimes(3);
      expect(onRemoteUpdate).toHaveBeenCalledTimes(2);

      // Closed client short-circuits refresh
      mockClient.closed = true;
      await sub.refresh();
      expect(fetchState).toHaveBeenCalledTimes(3);

      // Idempotent unsubscribe
      sub.unsubscribe();
      sub.unsubscribe();

      // Exercise extractStateMeta variants (null state, flat state without structuredContent, missing revision/target) + explicit window/stateToolName/initialEventSeq + unsubscribe cancelling pending debounce
      const flatStates: unknown[] = [
        null,
        { revision: 10, target: { baseCid: "cid-flat" } },
        { revision: Number.NaN },
      ];
      let flatIdx = 0;
      const onFlatUpdate = vi.fn();
      const flatSub = subscribeOpenSessionUpdates<unknown>(
        { callTool: vi.fn(), closed: false },
        {
          window: domGlobals.window as unknown as NonNullable<
            Parameters<typeof subscribeOpenSessionUpdates>[1]["window"]
          >,
          stateToolName: "custom_state",
          stateToolArgs: { full: true },
          initialEventSeq: 5,
          debounceMs: 30,
          fetchState: () => Promise.resolve(flatStates[flatIdx++] ?? null),
          onRemoteUpdate: onFlatUpdate,
        },
      );
      await flatSub.refresh();
      await flatSub.refresh();
      await flatSub.refresh();
      expect(onFlatUpdate).toHaveBeenCalledTimes(3);

      // Schedule debounced fetch then unsubscribe before timer fires
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s-flat",
          eventSeq: 6,
          status: "active",
          revision: 11,
          targetBaseCid: "cid-flat-2",
        },
      });
      flatSub.unsubscribe();
      await vi.advanceTimersByTimeAsync(50);
      expect(onFlatUpdate).toHaveBeenCalledTimes(3);
    });

    it("triggers onRemoteUpdate when only pendingDraft transitions from non-null to null", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();
      const onRemoteUpdate = vi.fn();
      const draftState: McpAppToolCallResult = {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          model: { count: 1 },
          meta: {
            revision: 0,
            confirmedCid: "bafy-base",
            dirty: false,
            readOnly: false,
            status: "open",
            target: {
              uri: "ipab://s/n",
              baseCid: "bafy-base",
              readOnly: false,
            },
            pendingDraft: null,
          },
        },
      };
      const callTool = vi.fn(() => Promise.resolve(draftState));
      const mockClient = {
        callTool,
        closed: false,
      };

      const sub = subscribeOpenSessionUpdates(mockClient, {
        initialRevision: 0,
        initialTargetBaseCid: "bafy-base",
        initialConfirmedCid: "bafy-base",
        initialDirty: false,
        initialPendingDraftCid: "bafy-draft-1",
        initialEventSeq: 1,
        debounceMs: 20,
        onRemoteUpdate,
      });

      // Only pendingDraft changes from non-null to null; revision/targetBaseCid/confirmedCid/dirty are unchanged
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s-draft",
          eventSeq: 2,
          status: "active",
          revision: 0,
          targetBaseCid: "bafy-base",
          confirmedCid: "bafy-base",
          dirty: false,
          pendingDraft: null,
        },
      });

      await vi.advanceTimersByTimeAsync(30);
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(callTool).toHaveBeenCalledWith("session_state", {});
      expect(onRemoteUpdate).toHaveBeenCalledTimes(1);
      expect(onRemoteUpdate.mock.calls[0]?.[0]).toEqual(draftState);
      expect(onRemoteUpdate.mock.calls[0]?.[1]).toMatchObject({
        sessionId: "s-draft",
        eventSeq: 2,
        pendingDraft: null,
      });

      // Subsequent identical notification with pendingDraft: null should be deduplicated
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s-draft",
          eventSeq: 3,
          status: "active",
          revision: 0,
          targetBaseCid: "bafy-base",
          confirmedCid: "bafy-base",
          dirty: false,
          pendingDraft: null,
        },
      });

      await vi.advanceTimersByTimeAsync(30);
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(onRemoteUpdate).toHaveBeenCalledTimes(1);

      sub.unsubscribe();
    });
  },
);

describe(
  "TC-02: bootEditorView / EditorViewRuntime / EditorViewMount lifecycle",
  { tags: ["unit"] },
  () => {
    it("completes handshake, loads session_state, mounts view, handles query/apply/remote updates/save/close, and cleans up on dispose", async () => {
      interface TestModel {
        readonly title: string;
      }

      let serverState: OpenSessionViewState<TestModel> = {
        model: { title: "v0" },
        meta: {
          revision: 0,
          confirmedCid: "cid-0",
          dirty: false,
          readOnly: false,
          status: "open",
          target: {
            uri: "ipab://local/notes/a.note",
            writable: true,
            baseCid: "cid-0",
          },
          pendingDraft: null,
        },
      };

      const sent: Record<string, unknown>[] = [];
      function respondFromHost(data: unknown) {
        domGlobals.window.dispatchEvent(
          new domGlobals.MessageEvent("message", {
            data,
            source: domGlobals.window.parent,
          }),
        );
      }

      vi.spyOn(domGlobals.window.parent, "postMessage").mockImplementation(
        (rawMessage: unknown) => {
          const msg = rawMessage as Record<string, unknown>;
          sent.push(msg);
          const id = msg["id"];
          const method = msg["method"];
          if (method === "ui/initialize") {
            queueMicrotask(() => {
              respondFromHost({
                jsonrpc: "2.0",
                id,
                result: {
                  hostContext: { theme: "light" },
                  hostCapabilities: {},
                },
              });
            });
            return;
          }
          if (method === "tools/call") {
            const params = msg["params"] as {
              name: string;
              arguments?: Record<string, unknown>;
            };
            queueMicrotask(() => {
              if (params.name === "session_state") {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: { content: [], structuredContent: serverState },
                });
              } else if (params.name === "read_summary") {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [],
                    structuredContent: {
                      summary: `Summary: ${serverState.model.title}`,
                    },
                  },
                });
              } else if (params.name === "set_title") {
                const rawTitle = params.arguments?.["title"];
                const title = typeof rawTitle === "string" ? rawTitle : "";
                serverState = {
                  model: { title },
                  meta: {
                    ...serverState.meta,
                    revision: serverState.meta.revision + 1,
                    dirty: true,
                  },
                };
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: { content: [] },
                });
              } else if (params.name === "save") {
                serverState = {
                  model: serverState.model,
                  meta: {
                    ...serverState.meta,
                    confirmedCid: "cid-saved-1",
                    dirty: false,
                    target: serverState.meta.target
                      ? { ...serverState.meta.target, baseCid: "cid-saved-1" }
                      : null,
                  },
                };
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [],
                    isError: false,
                    structuredContent: {
                      status: "saved",
                      bundleCid: "cid-saved-1",
                      revision: serverState.meta.revision,
                      uri: "ipab://local/notes/a.note",
                    },
                  },
                });
              } else if (params.name === "close") {
                serverState = {
                  model: serverState.model,
                  meta: { ...serverState.meta, status: "closed" },
                };
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [],
                    structuredContent: {
                      status: "closed",
                      bundleCid: serverState.meta.confirmedCid,
                      revision: serverState.meta.revision,
                    },
                  },
                });
              }
            });
          }
        },
      );

      const container = { textContent: "" };
      const cleanupSpy = vi.fn();
      const observedStates: OpenSessionViewState<TestModel>[] = [];
      let capturedRuntime!: EditorViewRuntime<TestModel>;

      const mount: EditorViewMount<TestModel, typeof container> = (
        el,
        runtime,
      ) => {
        capturedRuntime = runtime;
        el.textContent = `${runtime.current.model.title}@${String(runtime.current.meta.revision)}`;
        const unsub = runtime.subscribe((state) => {
          observedStates.push(state);
          el.textContent = `${state.model.title}@${String(state.meta.revision)}`;
        });
        return () => {
          unsub();
          cleanupSpy();
        };
      };

      const handle = await bootEditorView<TestModel, typeof container>({
        appInfo: { name: "note-view", version: "1.0.0" },
        container,
        mount,
        debounceMs: 0,
      });

      // Step 2: initial state
      expect(container.textContent).toBe("v0@0");
      expect(capturedRuntime.current.meta).toMatchObject({
        revision: 0,
        confirmedCid: "cid-0",
        dirty: false,
        readOnly: false,
        status: "open",
        pendingDraft: null,
      });

      // Step 3: query
      const summary = await capturedRuntime.query("read_summary", {});
      expect(summary.structuredContent).toEqual({ summary: "Summary: v0" });
      expect(capturedRuntime.current.meta.revision).toBe(0);

      // Step 4: apply operator
      const applied = await capturedRuntime.apply("set_title", { title: "v2" });
      expect(applied).toEqual({ content: [] });
      expect(capturedRuntime.current.model.title).toBe("v2");
      expect(capturedRuntime.current.meta.revision).toBe(1);
      expect(capturedRuntime.current.meta.dirty).toBe(true);
      expect(container.textContent).toBe("v2@1");

      // Step 5: external remote update notification
      serverState = {
        model: { title: "v3-agent" },
        meta: {
          ...serverState.meta,
          revision: 2,
          dirty: true,
        },
      };
      respondFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s-view",
          eventSeq: 1,
          status: "active",
          revision: 2,
          targetBaseCid: "cid-0",
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(capturedRuntime.current.model.title).toBe("v3-agent");
      expect(capturedRuntime.current.meta.revision).toBe(2);
      expect(container.textContent).toBe("v3-agent@2");

      // Step 6: save and close
      const saveRes = await capturedRuntime.save();
      expect(saveRes).toEqual({
        status: "saved",
        bundleCid: "cid-saved-1",
        revision: 2,
        uri: "ipab://local/notes/a.note",
      });
      expect(capturedRuntime.current.meta.confirmedCid).toBe("cid-saved-1");
      expect(capturedRuntime.current.meta.dirty).toBe(false);

      await capturedRuntime.close();
      expect(capturedRuntime.current.meta.status).toBe("closed");

      // Step 7: dispose cleans up mount and stops listening
      const countBeforeDispose = observedStates.length;
      handle.dispose();
      handle.dispose();
      expect(cleanupSpy).toHaveBeenCalledTimes(1);

      respondFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s-view",
          eventSeq: 2,
          status: "active",
          revision: 99,
          targetBaseCid: "cid-saved-1",
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(observedStates.length).toBe(countBeforeDispose);
    });

    it("handles bootEditorView error paths, conflict save, and remote session-ended notifications", async () => {
      interface SimpleModel {
        readonly v: number;
      }
      let mode: "ok" | "init-error" | "init-invalid" = "ok";

      function respondFromHost(data: unknown) {
        domGlobals.window.dispatchEvent(
          new domGlobals.MessageEvent("message", {
            data,
            source: domGlobals.window.parent,
          }),
        );
      }

      vi.spyOn(domGlobals.window.parent, "postMessage").mockImplementation(
        (rawMessage: unknown) => {
          const msg = rawMessage as Record<string, unknown>;
          const id = msg["id"];
          const method = msg["method"];
          if (method === "ui/initialize") {
            queueMicrotask(() => {
              respondFromHost({
                jsonrpc: "2.0",
                id,
                result: { hostContext: {}, hostCapabilities: {} },
              });
            });
            return;
          }
          if (method === "tools/call") {
            const params = msg["params"] as { name: string };
            queueMicrotask(() => {
              if (params.name === "session_state") {
                if (mode === "init-error") {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      isError: true,
                      content: [{ type: "text", text: "init-boom" }],
                    },
                  });
                } else if (mode === "init-invalid") {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    result: { content: [], structuredContent: { wrong: true } },
                  });
                } else {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify({
                            model: { v: 1 },
                            meta: {
                              revision: 0,
                              confirmedCid: "cid-0",
                              dirty: true,
                              readOnly: false,
                              status: "open",
                              target: null,
                              pendingDraft: null,
                            },
                          }),
                        },
                      ],
                    },
                  });
                }
              } else if (params.name === "fail_query") {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    isError: true,
                    content: [{ type: "text", text: "query-boom" }],
                  },
                });
              } else if (params.name === "fail_op") {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: { isError: true, content: [] },
                });
              } else if (params.name === "save") {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [],
                    isError: false,
                    structuredContent: {
                      status: "conflict",
                      uri: "ipab://local/a",
                      baseCid: "cid-0",
                      localCid: "cid-1",
                      remoteCid: "cid-r",
                      revision: 0,
                    },
                  },
                });
              }
            });
          }
        },
      );

      mode = "init-error";
      await expect(
        bootEditorView<SimpleModel>({
          appInfo: { name: "v", version: "1.0.0" },
          container: { textContent: "" },
          mount: () => {},
        }),
      ).rejects.toThrow("init-boom");

      mode = "init-invalid";
      await expect(
        bootEditorView<SimpleModel>({
          appInfo: { name: "v", version: "1.0.0" },
          container: { textContent: "" },
          mount: () => {},
        }),
      ).rejects.toThrow("Invalid session_state");

      mode = "ok";
      await expect(
        bootEditorView<SimpleModel>({
          appInfo: { name: "v", version: "1.0.0" },
          container: { textContent: "" },
          mount: () => {
            throw new Error("mount-boom");
          },
        }),
      ).rejects.toThrow("mount-boom");

      let rt!: EditorViewRuntime<SimpleModel>;
      const handle = await bootEditorView<SimpleModel>({
        appInfo: { name: "v", version: "1.0.0" },
        container: { textContent: "" },
        mount: (_el, runtime) => {
          rt = runtime;
        },
      });
      await expect(rt.query("fail_query")).resolves.toEqual({
        isError: true,
        content: [{ type: "text", text: "query-boom" }],
      });
      await expect(rt.apply("fail_op", {})).resolves.toEqual({
        isError: true,
        content: [],
      });
      const conflict = await rt.save({ expectCid: "cid-0" });
      expect(conflict.status).toBe("conflict");
      expect(rt.current.meta.dirty).toBe(true);

      respondFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s-end",
          eventSeq: 1,
          status: "aborted",
          revision: 0,
          targetBaseCid: null,
        },
      });
      expect(rt.current.meta.status).toBe("aborted");
      handle.dispose();
    });

    it("covers bootEditorView invalid/error tool responses, checkpoint save without target, and options forwarding", async () => {
      interface SimpleModel {
        readonly v: number;
      }
      let sessionStateReject = true;
      let saveMode: "error" | "invalid" | "checkpoint" = "error";

      function respondFromHost(data: unknown) {
        domGlobals.window.dispatchEvent(
          new domGlobals.MessageEvent("message", {
            data,
            source: domGlobals.window.parent,
          }),
        );
      }

      vi.spyOn(domGlobals.window.parent, "postMessage").mockImplementation(
        (rawMessage: unknown) => {
          const msg = rawMessage as Record<string, unknown>;
          const id = msg["id"];
          const method = msg["method"];
          if (method === "ui/initialize") {
            queueMicrotask(() => {
              respondFromHost({
                jsonrpc: "2.0",
                id,
                result: { hostContext: {}, hostCapabilities: {} },
              });
            });
            return;
          }
          if (method === "tools/call") {
            const params = msg["params"] as { name: string };
            queueMicrotask(() => {
              if (params.name === "session_state") {
                if (sessionStateReject) {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    error: { code: -32000, message: "rpc-init-fail" },
                  });
                } else {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [],
                      structuredContent: {
                        model: { v: 1 },
                        meta: {
                          revision: 0,
                          confirmedCid: "cid-0",
                          dirty: true,
                          readOnly: false,
                          status: "open",
                          target: null,
                          pendingDraft: {
                            baseCid: "cid-0",
                            draftCid: "cid-draft",
                            remoteCid: "cid-0",
                            updatedAt: "2026-12-13T00:00:00Z",
                          },
                        },
                      },
                    },
                  });
                }
              } else if (params.name === "bad_op") {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [],
                    structuredContent: { notState: true },
                  },
                });
              } else if (params.name === "plain_query") {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [{ type: "text", text: "plain-text-answer" }],
                  },
                });
              } else if (params.name === "save") {
                if (saveMode === "error") {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    result: { isError: true, content: [] },
                  });
                } else if (saveMode === "invalid") {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [],
                      structuredContent: { missingStatus: true },
                    },
                  });
                } else {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [],
                      isError: false,
                      structuredContent: {
                        status: "saved",
                        bundleCid: "cid-cp-1",
                        revision: 1,
                        uri: null,
                      },
                    },
                  });
                }
              } else if (params.name === "close") {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: { isError: true, content: [] },
                });
              }
            });
          }
        },
      );

      await expect(
        bootEditorView<SimpleModel>({
          appInfo: { name: "v", version: "1.0.0" },
          container: { textContent: "" },
          mount: () => {},
        }),
      ).rejects.toThrow("rpc-init-fail");

      sessionStateReject = false;
      let rt!: EditorViewRuntime<SimpleModel>;
      const handle = await bootEditorView<SimpleModel>({
        appInfo: { name: "v", version: "1.0.0" },
        container: { textContent: "" },
        window: domGlobals.window as unknown as NonNullable<
          Parameters<typeof bootEditorView>[0]["window"]
        >,
        document: domGlobals.document,
        targetOrigin: "*",
        requestTimeoutMs: 5_000,
        debounceMs: 10,
        fallbackPollIntervalMs: 10_000,
        mount: (_el, runtime) => {
          rt = runtime;
        },
      });

      // @ts-expect-error TC-01: non-object arguments are rejected, not silently replaced.
      await expect(rt.query("plain_query", "non-object-arg")).rejects.toThrow(
        "plain JSON object",
      );
      // @ts-expect-error TC-01: apply requires an arguments object.
      await expect(rt.apply("bad_op", "non-object-arg")).rejects.toThrow(
        "plain JSON object",
      );
      await expect(rt.query("plain_query", {})).resolves.toEqual({
        content: [{ type: "text", text: "plain-text-answer" }],
      });

      saveMode = "error";
      await expect(rt.save()).rejects.toThrow("Save failed");
      saveMode = "invalid";
      await expect(rt.save()).rejects.toThrow("Invalid save result payload");
      saveMode = "checkpoint";
      const cp = await rt.save();
      expect(cp.status).toBe("saved");
      expect(rt.current.meta.confirmedCid).toBe("cid-cp-1");
      expect(rt.current.meta.target).toBeNull();

      await expect(rt.close()).rejects.toThrow("Close failed");

      respondFromHost({
        jsonrpc: "2.0",
        method: OPEN_SESSION_UPDATED_NOTIFICATION,
        params: {
          sessionId: "s-end-2",
          eventSeq: 1,
          status: "finished",
          revision: 1,
          targetBaseCid: null,
        },
      });
      expect(rt.current.meta.status).toBe("closed");
      handle.dispose();
    });

    it("deduplicates unchanged fallback polls and notifies subscribers only when polled state changes", async () => {
      vi.useFakeTimers();
      let handle: { dispose(): void } | undefined;
      try {
        interface PollModel {
          readonly title: string;
        }
        let serverState: OpenSessionViewState<PollModel> = {
          model: { title: "v0" },
          meta: {
            revision: 0,
            confirmedCid: "cid-0",
            dirty: false,
            readOnly: false,
            status: "open",
            target: {
              uri: "ipab://local/notes/poll.note",
              writable: true,
              baseCid: "cid-0",
            },
            pendingDraft: null,
          },
        };
        let stateCallCount = 0;

        function respondFromHost(data: unknown) {
          domGlobals.window.dispatchEvent(
            new domGlobals.MessageEvent("message", {
              data,
              source: domGlobals.window.parent,
            }),
          );
        }

        vi.spyOn(domGlobals.window.parent, "postMessage").mockImplementation(
          (rawMessage: unknown) => {
            const msg = rawMessage as Record<string, unknown>;
            const id = msg["id"];
            const method = msg["method"];
            if (method === "ui/initialize") {
              queueMicrotask(() => {
                respondFromHost({
                  jsonrpc: "2.0",
                  id,
                  result: { hostContext: {}, hostCapabilities: {} },
                });
              });
              return;
            }
            if (method === "tools/call") {
              const params = msg["params"] as { name: string };
              if (params.name === "session_state") {
                stateCallCount += 1;
                queueMicrotask(() => {
                  respondFromHost({
                    jsonrpc: "2.0",
                    id,
                    result: { content: [], structuredContent: serverState },
                  });
                });
              }
            }
          },
        );

        let rt!: EditorViewRuntime<PollModel>;
        const listener = vi.fn();
        handle = await bootEditorView<PollModel>({
          appInfo: { name: "poll-view", version: "1.0.0" },
          container: { textContent: "" },
          fallbackPollIntervalMs: 1_000,
          mount: (_el, runtime) => {
            rt = runtime;
            return runtime.subscribe(listener);
          },
        });
        expect(stateCallCount).toBe(1);
        expect(listener).not.toHaveBeenCalled();

        // Unchanged fallback polls must not notify subscribers
        await vi.advanceTimersByTimeAsync(1_000);
        expect(stateCallCount).toBe(2);
        expect(listener).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1_000);
        expect(stateCallCount).toBe(3);
        expect(listener).not.toHaveBeenCalled();

        // Changed revision on fallback poll notifies subscribers and updates current
        serverState = {
          model: { title: "v1" },
          meta: {
            ...serverState.meta,
            revision: 1,
            dirty: true,
          },
        };
        await vi.advanceTimersByTimeAsync(1_000);
        expect(stateCallCount).toBe(4);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(rt.current.model.title).toBe("v1");
        expect(rt.current.meta.revision).toBe(1);

        // Subsequent unchanged poll after change is deduplicated again
        await vi.advanceTimersByTimeAsync(1_000);
        expect(stateCallCount).toBe(5);
        expect(listener).toHaveBeenCalledTimes(1);

        // Same-revision metadata change on fallback poll notifies subscribers
        serverState = {
          model: { title: "v1" },
          meta: {
            ...serverState.meta,
            confirmedCid: "cid-1",
            dirty: false,
            target: {
              uri: "ipab://local/notes/poll.note",
              writable: true,
              baseCid: "cid-1",
            },
          },
        };
        await vi.advanceTimersByTimeAsync(1_000);
        expect(stateCallCount).toBe(6);
        expect(listener).toHaveBeenCalledTimes(2);
        expect(rt.current.meta.confirmedCid).toBe("cid-1");
        expect(rt.current.meta.dirty).toBe(false);
      } finally {
        handle?.dispose();
        vi.useRealTimers();
      }
    });
  },
);
