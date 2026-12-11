// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MCP_APPS_PROTOCOL_VERSION,
  McpAppRpcError,
  OPEN_SESSION_UPDATED_NOTIFICATION,
  connectMcpAppView,
  subscribeOpenSessionUpdates,
  type ConnectMcpAppViewOptions,
  type McpAppToolCallResult,
  type McpAppViewClient,
} from "../src/mcp-apps/view.js";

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
  vi.spyOn(domGlobals.window.parent, "postMessage").mockImplementation(
    (message: unknown, targetOrigin?: unknown) => {
      sent.push({
        message: message as Record<string, unknown>,
        targetOrigin: typeof targetOrigin === "string" ? targetOrigin : "",
      });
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

const activeClients = new Set<McpAppViewClient>();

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
        result: { structuredContent: { revision: 2 } },
      });
      expect(await toolPromise).toEqual({ structuredContent: { revision: 2 } });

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
  },
);
