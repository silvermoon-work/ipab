// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MCP_APPS_PROTOCOL_VERSION,
  MCP_APP_CONFIG_ELEMENT_ID,
  McpAppRpcError,
  connectMcpAppView,
  readToolMapFromDocument,
  type ConnectMcpAppViewOptions,
  type McpAppViewClient,
} from "../src/mcp-apps/view.js";

interface JsdomScriptElement {
  id: string;
  type: string;
  textContent: string | null;
}

interface JsdomContainer {
  replaceChildren(): void;
  appendChild(node: JsdomScriptElement): void;
}

interface JsdomDocument {
  readonly head: JsdomContainer;
  readonly body: JsdomContainer;
  readonly visibilityState: string;
  createElement(tag: "script"): JsdomScriptElement;
  getElementById(id: string): { readonly textContent: string | null } | null;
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
  const postMessageSpy = vi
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

  return { sent, postMessageSpy, sendFromHost, lastSent };
}

const activeClients = new Set<McpAppViewClient>();

async function handshake(
  harness: ReturnType<typeof setupHostHarness>,
  options: Partial<ConnectMcpAppViewOptions> = {},
  hostContext: Record<string, unknown> = {
    theme: "dark",
    displayMode: "inline",
  },
): Promise<McpAppViewClient> {
  const connecting = connectMcpAppView({
    appInfo: { name: "test-view", version: "1.0.0" },
    ...options,
  });
  const initReq = harness.lastSent();
  harness.sendFromHost({
    jsonrpc: "2.0",
    id: initReq["id"],
    result: { hostContext },
  });
  const client = await connecting;
  activeClients.add(client);
  return client;
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(domGlobals.document, "visibilityState", {
    configurable: true,
    value: state,
  });
  domGlobals.document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  domGlobals.document.head.replaceChildren();
  domGlobals.document.body.replaceChildren();
  setVisibility("visible");
});

afterEach(() => {
  for (const client of activeClients) {
    client.close();
  }
  activeClients.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe(
  "TC-08: ui/initialize handshake and host notification dispatch",
  { tags: ["unit"] },
  () => {
    it("completes 2026-01-26 handshake and dispatches host notifications while ignoring stray messages", async () => {
      const harness = setupHostHarness();
      const onToolInput = vi.fn();
      const onToolResult = vi.fn();
      const onHostContextChanged = vi.fn();

      const connecting = connectMcpAppView({
        appInfo: { name: "test-view", version: "1.0.0" },
        onToolInput,
        onToolResult,
        onHostContextChanged,
      });

      expect(harness.sent).toHaveLength(1);
      const initReq = harness.sent[0]!.message;
      expect(initReq).toMatchObject({
        jsonrpc: "2.0",
        method: "ui/initialize",
        params: {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          appInfo: { name: "test-view", version: "1.0.0" },
          appCapabilities: {},
        },
      });
      expect(typeof initReq["id"]).toBe("number");

      harness.sendFromHost({
        jsonrpc: "2.0",
        id: initReq["id"],
        result: { hostContext: { theme: "dark", displayMode: "inline" } },
      });

      const client = await connecting;
      expect(client.hostContext).toEqual({
        theme: "dark",
        displayMode: "inline",
      });
      expect(harness.sent).toHaveLength(2);
      expect(harness.sent[1]!.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
      });
      expect("id" in harness.sent[1]!.message).toBe(false);

      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { id: "n1" } },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: { revision: 1 } },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light" },
      });
      // Stray non-protocol messages should be silently ignored
      harness.sendFromHost("hello-stray");
      harness.sendFromHost({ foo: "bar" });
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/unknown",
        params: {},
      });

      expect(onToolInput).toHaveBeenCalledExactlyOnceWith({
        arguments: { id: "n1" },
      });
      expect(onToolResult).toHaveBeenCalledExactlyOnceWith({
        structuredContent: { revision: 1 },
      });
      expect(onHostContextChanged).toHaveBeenCalledExactlyOnceWith({
        theme: "light",
      });
      expect(client.hostContext.theme).toBe("light");

      client.close();
      expect(client.closed).toBe(true);
    });

    it("cleans up listener and rejects if ui/initialize fails", async () => {
      const harness = setupHostHarness();
      const removeSpy = vi.spyOn(domGlobals.window, "removeEventListener");
      const connecting = connectMcpAppView({
        appInfo: { name: "test-view", version: "1.0.0" },
      });
      const initReq = harness.lastSent();
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: initReq["id"],
        error: { code: -32603, message: "Init rejected" },
      });
      await expect(connecting).rejects.toThrow("Init rejected");
      expect(removeSpy).toHaveBeenCalledWith("message", expect.any(Function));
    });
  },
);

describe(
  "TC-09: #ipab-mcp-app-config toolMap mapping and callTool proxy",
  { tags: ["unit"] },
  () => {
    it("maps bridged tool names from #ipab-mcp-app-config and falls back to identity mapping", async () => {
      const script = domGlobals.document.createElement("script");
      script.id = MCP_APP_CONFIG_ELEMENT_ID;
      script.type = "application/json";
      script.textContent = JSON.stringify({
        toolMap: {
          session_state: "s1__session_state",
          update_note: "s1__update_note",
        },
      });
      domGlobals.document.head.appendChild(script);

      const harness = setupHostHarness();
      const client = await handshake(harness);

      const p1 = client.callTool("session_state", {});
      expect(harness.lastSent()).toMatchObject({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "s1__session_state", arguments: {} },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        result: { structuredContent: { revision: 2 } },
      });
      expect(await p1).toEqual({ structuredContent: { revision: 2 } });

      const p2 = client.callTool("update_note", { title: "T" });
      expect(harness.lastSent()).toMatchObject({
        method: "tools/call",
        params: { name: "s1__update_note", arguments: { title: "T" } },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        result: { content: [{ type: "text", text: "ok" }] },
      });
      expect(await p2).toEqual({ content: [{ type: "text", text: "ok" }] });

      const p3 = client.callTool("unmapped_tool", { x: 1 });
      expect(harness.lastSent()).toMatchObject({
        method: "tools/call",
        params: { name: "unmapped_tool", arguments: { x: 1 } },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        result: { ok: true },
      });
      expect(await p3).toEqual({ ok: true });

      client.close();
    });

    it("falls back to identity mapping when config tag is missing or invalid JSON", async () => {
      expect(readToolMapFromDocument(null)).toEqual({});
      expect(readToolMapFromDocument(domGlobals.document)).toEqual({});

      const badScript = domGlobals.document.createElement("script");
      badScript.id = MCP_APP_CONFIG_ELEMENT_ID;
      badScript.type = "application/json";
      badScript.textContent = "{not-valid-json";
      domGlobals.document.head.appendChild(badScript);
      expect(readToolMapFromDocument(domGlobals.document)).toEqual({});

      badScript.textContent = JSON.stringify("not-an-object");
      expect(readToolMapFromDocument(domGlobals.document)).toEqual({});

      badScript.textContent = JSON.stringify({ toolMap: ["not-a-map"] });
      expect(readToolMapFromDocument(domGlobals.document)).toEqual({});

      domGlobals.document.head.replaceChildren();
      const harness = setupHostHarness();
      const client = await handshake(harness);

      const p = client.callTool("session_state", {});
      expect(harness.lastSent()).toMatchObject({
        method: "tools/call",
        params: { name: "session_state", arguments: {} },
      });
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        result: { structuredContent: { revision: 0 } },
      });
      expect(await p).toEqual({ structuredContent: { revision: 0 } });
      client.close();
    });

    it("handles JSON-RPC errors, tool-level isError results, and request timeouts cleanly", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();
      const client = await handshake(harness, { requestTimeoutMs: 500 });

      // 1. JSON-RPC error
      const rpcErrPromise = client.callTool("update_note", {});
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        error: { code: -32603, message: "boom", data: { detail: 1 } },
      });
      await expect(rpcErrPromise).rejects.toMatchObject({
        name: "McpAppRpcError",
        code: -32603,
        message: "boom",
        data: { detail: 1 },
      });
      expect(
        await rpcErrPromise.catch((e: unknown) => e instanceof McpAppRpcError),
      ).toBe(true);

      // 2. Tool-level isError: true preserved for caller
      const toolErrPromise = client.callTool("update_note", {});
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        result: {
          isError: true,
          content: [{ type: "text", text: "conflict" }],
        },
      });
      expect(await toolErrPromise).toEqual({
        isError: true,
        content: [{ type: "text", text: "conflict" }],
      });

      // 3. Timeout cleans pending map and ignores late reply
      const timedOutPromise = client.callTool("session_state", {});
      const timedOutId = harness.lastSent()["id"];
      const assertion = expect(timedOutPromise).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(500);
      await assertion;

      // Late reply must not throw
      expect(() => {
        harness.sendFromHost({
          jsonrpc: "2.0",
          id: timedOutId,
          result: { late: true },
        });
      }).not.toThrow();

      client.close();
    });
  },
);

describe(
  "TC-10: updateModelContext request semantics, errors and debounce/dedupe",
  { tags: ["unit"] },
  () => {
    it("sends ui/update-model-context as a JSON-RPC request and propagates errors", async () => {
      const harness = setupHostHarness();
      const client = await handshake(harness);

      let resolved = false;
      const p1 = client
        .updateModelContext({
          content: [{ type: "text", text: "focus A" }],
        })
        .then(() => {
          resolved = true;
        });

      const req1 = harness.lastSent();
      expect(req1).toMatchObject({
        jsonrpc: "2.0",
        method: "ui/update-model-context",
        params: { content: [{ type: "text", text: "focus A" }] },
      });
      expect(typeof req1["id"]).toBe("number");
      await Promise.resolve();
      expect(resolved).toBe(false);

      harness.sendFromHost({ jsonrpc: "2.0", id: req1["id"], result: {} });
      await p1;
      expect(resolved).toBe(true);

      const p2 = client.updateModelContext({
        content: [{ type: "text", text: "focus B" }],
      });
      const req2 = harness.lastSent();
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: req2["id"],
        error: { code: -32601, message: "Method not found" },
      });
      await expect(p2).rejects.toMatchObject({
        code: -32601,
        message: "Method not found",
      });

      const msgPromise = client.sendMessage("Please summarize");
      const msgReq = harness.lastSent();
      expect(msgReq).toMatchObject({
        jsonrpc: "2.0",
        method: "ui/message",
        params: {
          role: "user",
          content: [{ type: "text", text: "Please summarize" }],
        },
      });
      harness.sendFromHost({ jsonrpc: "2.0", id: msgReq["id"], result: {} });
      await msgPromise;

      client.close();
    });

    it("debounces rapid updates, deduplicates identical context, and resets cache on clear", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();
      const client = await handshake(harness, { modelContextDebounceMs: 150 });
      const sentBefore = harness.sent.length;

      const p1 = client.scheduleModelContext({
        content: [{ type: "text", text: "block-1" }],
      });
      await vi.advanceTimersByTimeAsync(50);
      const p2 = client.scheduleModelContext({
        content: [{ type: "text", text: "block-2" }],
      });
      await vi.advanceTimersByTimeAsync(50);
      const p3 = client.updateModelContext(
        { content: [{ type: "text", text: "block-3" }] },
        { debounceMs: 150 },
      );

      expect(harness.sent.length).toBe(sentBefore);
      await vi.advanceTimersByTimeAsync(150);
      expect(harness.sent.length).toBe(sentBefore + 1);
      const req = harness.lastSent();
      expect(req).toMatchObject({
        method: "ui/update-model-context",
        params: { content: [{ type: "text", text: "block-3" }] },
      });
      harness.sendFromHost({ jsonrpc: "2.0", id: req["id"], result: {} });
      await Promise.all([p1, p2, p3]);

      // Identical value is deduplicated
      await client.scheduleModelContext({
        content: [{ type: "text", text: "block-3" }],
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(harness.sent.length).toBe(sentBefore + 1);

      // Clear selection sends empty context and resets dedupe cache
      const clearPromise = client.scheduleModelContext(null);
      await vi.advanceTimersByTimeAsync(150);
      expect(harness.sent.length).toBe(sentBefore + 2);
      const clearReq = harness.lastSent();
      expect(clearReq).toMatchObject({
        method: "ui/update-model-context",
        params: { content: [] },
      });
      harness.sendFromHost({ jsonrpc: "2.0", id: clearReq["id"], result: {} });
      await clearPromise;

      // Selecting block-3 again now sends a new request and propagates rejection if host errors
      const reselectPromise = client.scheduleModelContext({
        content: [{ type: "text", text: "block-3" }],
        structuredContent: { id: "block-3" },
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(harness.sent.length).toBe(sentBefore + 3);
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        error: { code: -32603, message: "context failed" },
      });
      await expect(reselectPromise).rejects.toThrow("context failed");

      client.close();
    });

    it("cancels pending debounced context and settles its waiters when immediate updateModelContext is called", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();
      const client = await handshake(harness, { modelContextDebounceMs: 150 });
      const sentBefore = harness.sent.length;

      // Schedule debounced old context, then call immediate updateModelContext before debounce fires
      const pendingOld = client.scheduleModelContext({
        content: [{ type: "text", text: "old-context" }],
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(harness.sent.length).toBe(sentBefore);

      const immediateNew = client.updateModelContext({
        content: [{ type: "text", text: "new-context" }],
      });
      expect(harness.sent.length).toBe(sentBefore + 1);
      const immediateReq = harness.lastSent();
      expect(immediateReq).toMatchObject({
        method: "ui/update-model-context",
        params: { content: [{ type: "text", text: "new-context" }] },
      });

      harness.sendFromHost({
        jsonrpc: "2.0",
        id: immediateReq["id"],
        result: {},
      });
      await Promise.all([pendingOld, immediateNew]);

      // Advancing past debounce window must not send the stale old context
      await vi.advanceTimersByTimeAsync(300);
      expect(harness.sent.length).toBe(sentBefore + 1);

      // lastSentContextKey reflects "new-context", so scheduling it again is deduplicated
      await client.scheduleModelContext({
        content: [{ type: "text", text: "new-context" }],
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(harness.sent.length).toBe(sentBefore + 1);

      // If immediate update rejects, pending debounced waiters reject together without dangling
      const pendingErr = client.scheduleModelContext({
        content: [{ type: "text", text: "stale-before-error" }],
      });
      const immediateErr = client.updateModelContext({
        content: [{ type: "text", text: "immediate-will-fail" }],
      });
      expect(harness.sent.length).toBe(sentBefore + 2);
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        error: { code: -32603, message: "immediate failed" },
      });
      await expect(immediateErr).rejects.toThrow("immediate failed");
      await expect(pendingErr).rejects.toThrow("immediate failed");

      await vi.advanceTimersByTimeAsync(300);
      expect(harness.sent.length).toBe(sentBefore + 2);

      client.close();
    });
  },
);

describe(
  "TC-11: controlled polling with non-overlap, visibility pause/resume and manual refresh",
  { tags: ["unit"] },
  () => {
    it("prevents overlapping polls, pauses while hidden, resumes immediately when visible, and supports refresh()", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();
      const client = await handshake(harness);
      const onData = vi.fn();
      const onError = vi.fn();

      const countPolls = () =>
        harness.sent.filter(
          (item) =>
            item.message["method"] === "tools/call" &&
            (item.message["params"] as Record<string, unknown>)["name"] ===
              "session_state",
        ).length;

      const poller = client.startPolling({
        intervalMs: 1500,
        onData,
        onError,
      });

      // Step 1: 1st poll triggers at 1500ms; no overlap across 3000ms while in-flight
      await vi.advanceTimersByTimeAsync(1500);
      expect(countPolls()).toBe(1);
      const firstId = harness.lastSent()["id"];

      await vi.advanceTimersByTimeAsync(3000);
      expect(countPolls()).toBe(1);

      // Step 2: reply to 1st poll, next poll fires after 1500ms
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: firstId,
        result: { structuredContent: { revision: 1 } },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(onData).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1500);
      expect(countPolls()).toBe(2);
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        result: { structuredContent: { revision: 2 } },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(onData).toHaveBeenCalledTimes(2);

      // Step 3: hidden pauses polling for 6000ms
      setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(6000);
      expect(countPolls()).toBe(2);

      // Step 4: visible triggers immediate poll without waiting 1500ms
      setVisibility("visible");
      expect(countPolls()).toBe(3);
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        result: { structuredContent: { revision: 3 } },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(onData).toHaveBeenCalledTimes(3);

      // Step 5: manual refresh mid-interval triggers immediately and deduplicates in-flight
      await vi.advanceTimersByTimeAsync(500);
      const r1 = poller.refresh();
      const r2 = poller.refresh();
      expect(countPolls()).toBe(4);
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        result: { structuredContent: { revision: 4 } },
      });
      await Promise.all([r1, r2]);
      expect(onData).toHaveBeenCalledTimes(4);

      // Error forwarding via onError
      const errRefresh = poller.refresh();
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: harness.lastSent()["id"],
        error: { code: -32000, message: "poll failed" },
      });
      await errRefresh;
      expect(onError).toHaveBeenCalledTimes(1);

      poller.stop();
      client.close();
    });
  },
);

describe(
  "TC-12: ui/resource-teardown cleanup and session lifecycle decoupling",
  { tags: ["unit"] },
  () => {
    it("cleans timers, rejects in-flight requests, unbinds message listener, replies once, and never calls finish/cancel", async () => {
      vi.useFakeTimers();
      const harness = setupHostHarness();
      const removeListenerSpy = vi.spyOn(
        domGlobals.window,
        "removeEventListener",
      );
      const onTeardown = vi.fn();

      const client = await handshake(harness, { onTeardown });
      const poller = client.startPolling({
        intervalMs: 1500,
        onData: vi.fn(),
      });

      const inFlightCall = client.callTool("update_note", { text: "pending" });
      const pendingContext = client.scheduleModelContext({
        content: [{ type: "text", text: "debounced-focus" }],
      });

      const sentBeforeTeardown = harness.sent.length;
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: 99,
        method: "ui/resource-teardown",
        params: {},
      });

      expect(client.closed).toBe(true);
      expect(onTeardown).toHaveBeenCalledExactlyOnceWith({});
      expect(removeListenerSpy).toHaveBeenCalledWith(
        "message",
        expect.any(Function),
      );
      await expect(inFlightCall).rejects.toThrow(/torn down/i);
      await expect(pendingContext).rejects.toThrow(/torn down/i);

      // Exactly one teardown acknowledgement response sent
      expect(harness.sent.length).toBe(sentBeforeTeardown + 1);
      expect(harness.lastSent()).toEqual({
        jsonrpc: "2.0",
        id: 99,
        result: {},
      });

      // Advance 10000ms and attempt further notifications/calls -> zero postMessage calls
      await vi.advanceTimersByTimeAsync(10_000);
      await poller.refresh();
      await expect(client.callTool("session_state", {})).rejects.toThrow(
        /closed/i,
      );
      await expect(client.scheduleModelContext(null)).rejects.toThrow(
        /closed/i,
      );

      expect(harness.sent.length).toBe(sentBeforeTeardown + 1);

      // Never sent finish or cancel tools/call
      const lifecycleCalls = harness.sent.filter(
        (item) =>
          item.message["method"] === "tools/call" &&
          ["finish", "cancel"].includes(
            String((item.message["params"] as Record<string, unknown>)["name"]),
          ),
      );
      expect(lifecycleCalls).toHaveLength(0);

      // Polling started after close is a no-op
      const closedPoller = client.startPolling({ onData: vi.fn() });
      await closedPoller.refresh();
      closedPoller.stop();
    });
  },
);
