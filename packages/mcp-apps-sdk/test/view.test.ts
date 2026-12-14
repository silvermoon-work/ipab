import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModuleKind, transpileModule } from "typescript";
import {
  connectMcpAppView,
  MCP_APPS_PROTOCOL_VERSION,
  McpAppRpcError,
  type McpAppDocumentLike,
  type McpAppMessageEventLike,
  type McpAppParentTargetLike,
  type McpAppWindowLike,
} from "../src/view.js";

const packageRoot = resolve(import.meta.dirname, "..");

interface MockHarness {
  readonly win: McpAppWindowLike;
  readonly doc: McpAppDocumentLike & { setVisibility(state: string): void };
  readonly parent: McpAppParentTargetLike;
  readonly posted: Array<{ message: Record<string, unknown>; origin: string }>;
  dispatchFromParent(data: unknown): void;
  dispatchFromForeign(data: unknown, source?: unknown): void;
  setResponder(
    handler: (
      msg: Record<string, unknown>,
    ) => { result?: unknown; error?: Record<string, unknown> } | undefined,
  ): void;
}

function createViewHarness(): MockHarness {
  const messageListeners = new Set<(event: McpAppMessageEventLike) => void>();
  const visibilityListeners = new Set<() => void>();
  const posted: Array<{ message: Record<string, unknown>; origin: string }> =
    [];
  let visibilityState = "visible";
  let responder:
    | ((
        msg: Record<string, unknown>,
      ) => { result?: unknown; error?: Record<string, unknown> } | undefined)
    | undefined;

  const parent: McpAppParentTargetLike = {
    postMessage(message, targetOrigin) {
      const record = message as Record<string, unknown>;
      posted.push({ message: record, origin: targetOrigin });
      if (responder && "id" in record) {
        const reply = responder(record);
        if (reply) {
          queueMicrotask(() => {
            dispatchFromParent({
              jsonrpc: "2.0",
              id: record["id"],
              ...(reply.error !== undefined
                ? { error: reply.error }
                : { result: reply.result }),
            });
          });
        }
      }
    },
  };

  function dispatchFromParent(data: unknown): void {
    for (const listener of [...messageListeners]) {
      listener({ data, source: parent });
    }
  }

  function dispatchFromForeign(data: unknown, source: unknown = {}): void {
    for (const listener of [...messageListeners]) {
      listener({ data, source });
    }
  }

  const win: McpAppWindowLike = {
    parent,
    addEventListener(_type, listener) {
      messageListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      messageListeners.delete(listener);
    },
  };

  const doc: McpAppDocumentLike & { setVisibility(state: string): void } = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(_type, listener) {
      visibilityListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      visibilityListeners.delete(listener);
    },
    setVisibility(state: string) {
      visibilityState = state;
      for (const listener of [...visibilityListeners]) {
        listener();
      }
    },
  };

  return {
    win,
    doc,
    parent,
    posted,
    dispatchFromParent,
    dispatchFromForeign,
    setResponder(handler) {
      responder = handler;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe(
  "TC-04: pure browser view client handshake, tool/resource calls, and teardown",
  { tags: ["unit"] },
  () => {
    it("emits zero node:* or server SDK runtime imports from src/view.ts (TC-11)", async () => {
      const source = await readFile(
        resolve(packageRoot, "src/view.ts"),
        "utf8",
      );
      const runtime = transpileModule(source, {
        compilerOptions: { module: ModuleKind.ESNext },
      }).outputText;
      expect(runtime).not.toMatch(/(?:from|import\s*\()\s*["']node:/);
      expect(runtime).not.toMatch(/(?:from|import\s*\()\s*["']@ipab\//);
      expect(runtime).not.toMatch(
        /(?:from|import\s*\()\s*["']@modelcontextprotocol\//,
      );
      expect(runtime).not.toMatch(/(?:from|import\s*\()\s*["']zod["']/);
    });

    it("throws when browser window is unavailable", async () => {
      await expect(
        connectMcpAppView({
          appInfo: { name: "view", version: "1.0.0" },
        }),
      ).rejects.toThrow(/requires a browser window/);
    });

    it("completes 2026-01-26 handshake, calls tools/resources, sends host interactions, and handles teardown", async () => {
      const harness = createViewHarness();
      harness.setResponder((msg) => {
        switch (msg["method"]) {
          case "ui/initialize":
            return {
              result: {
                protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                hostContext: { theme: "dark", displayMode: "inline" },
                hostCapabilities: {
                  serverTools: {},
                  serverResources: {},
                },
              },
            };
          case "tools/call": {
            const params = msg["params"] as { name: string };
            if (params.name === "fail_tool") {
              return {
                error: {
                  code: -32602,
                  message: "Invalid params",
                  data: { field: "id" },
                },
              };
            }
            return {
              result: {
                content: [{ type: "text", text: "ok" }],
                structuredContent: { cpu: 12 },
                _meta: { trace: "abc" },
              },
            };
          }
          case "resources/read":
            return {
              result: {
                contents: [
                  {
                    uri: "ui://demo/data",
                    mimeType: "application/json",
                    text: '{"n":1}',
                  },
                ],
                _meta: { rev: 2 },
              },
            };
          case "ui/update-model-context":
          case "ui/message":
            return { result: {} };
          default:
            return undefined;
        }
      });

      const onToolInput = vi.fn();
      const onToolResult = vi.fn();
      const onToolCancelled = vi.fn();
      const onHostContextChanged = vi.fn();
      const onTeardown = vi.fn();

      const client = await connectMcpAppView({
        appInfo: { name: "demo-view", version: "1.0.0" },
        appCapabilities: { custom: true },
        window: harness.win,
        document: harness.doc,
        onToolInput,
        onToolResult,
        onToolCancelled,
        onHostContextChanged,
        onTeardown,
      });

      expect(harness.posted[0]?.message).toMatchObject({
        jsonrpc: "2.0",
        method: "ui/initialize",
        params: {
          protocolVersion: "2026-01-26",
          appInfo: { name: "demo-view", version: "1.0.0" },
          appCapabilities: { custom: true },
        },
      });
      expect(harness.posted[1]?.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
      });
      expect(client.hostContext).toEqual({
        theme: "dark",
        displayMode: "inline",
      });
      expect(client.hostCapabilities).toEqual({
        serverTools: {},
        serverResources: {},
      });

      // callTool preserves raw name and full result including _meta
      const toolRes = await client.callTool("get_metrics", { window: "5m" });
      expect(toolRes).toEqual({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { cpu: 12 },
        _meta: { trace: "abc" },
      });

      // JSON-RPC error becomes McpAppRpcError
      await expect(client.callTool("fail_tool")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof McpAppRpcError &&
          err.code === -32602 &&
          err.message === "Invalid params" &&
          JSON.stringify(err.data) === JSON.stringify({ field: "id" }),
      );

      // readResource passes URI and returns full result
      const resRead = await client.readResource("ui://demo/data");
      expect(resRead._meta).toEqual({ rev: 2 });
      expect(resRead.contents?.[0]).toMatchObject({ uri: "ui://demo/data" });

      // updateModelContext, sendMessage, notifySizeChanged
      await client.updateModelContext({
        content: [{ type: "text", text: "selected item 1" }],
        structuredContent: { id: 1 },
      });
      await client.updateModelContext(null);
      await client.sendMessage("Please summarize");
      client.notifySizeChanged({ width: 640, height: 480 });
      expect(harness.posted.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { width: 640, height: 480 },
      });

      // Messages from non-parent (including null source) are strictly dropped
      harness.dispatchFromForeign(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { evil: true },
        },
        null,
      );
      harness.dispatchFromForeign(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { evil: true },
        },
        {},
      );
      expect(onToolInput).not.toHaveBeenCalled();

      // Valid parent notifications
      harness.dispatchFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { a: 1 } },
      });
      harness.dispatchFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: { done: true } },
      });
      harness.dispatchFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-cancelled",
        params: { reason: "timeout" },
      });
      harness.dispatchFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light" },
      });

      expect(onToolInput).toHaveBeenCalledWith({ arguments: { a: 1 } });
      expect(onToolResult).toHaveBeenCalledWith({
        structuredContent: { done: true },
      });
      expect(onToolCancelled).toHaveBeenCalledWith({ reason: "timeout" });
      expect(onHostContextChanged).toHaveBeenCalledWith({ theme: "light" });
      expect(client.hostContext.theme).toBe("light");

      // Teardown request triggers onTeardown, replies {}, and closes client
      harness.dispatchFromParent({
        jsonrpc: "2.0",
        id: "td-1",
        method: "ui/resource-teardown",
        params: { reason: "host-unmount" },
      });

      expect(onTeardown).toHaveBeenCalledWith({ reason: "host-unmount" });
      expect(harness.posted.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        id: "td-1",
        result: {},
      });
      expect(client.closed).toBe(true);
      await expect(client.callTool("get_metrics")).rejects.toThrow(/closed/);
    });

    it("supports debounced scheduleModelContext, request timeouts, and visibility-aware polling", async () => {
      vi.useFakeTimers();
      const harness = createViewHarness();
      let pollCount = 0;

      harness.setResponder((msg) => {
        if (msg["method"] === "ui/initialize") {
          return { result: { hostContext: {}, hostCapabilities: {} } };
        }
        if (msg["method"] === "ui/update-model-context") {
          return { result: {} };
        }
        if (msg["method"] === "tools/call") {
          const params = msg["params"] as { name: string };
          if (params.name === "slow_tool") {
            return undefined; // never replies -> timeout
          }
          pollCount += 1;
          if (pollCount === 2) {
            return { error: { code: -32000, message: "transient" } };
          }
          return {
            result: { content: [], structuredContent: { count: pollCount } },
          };
        }
        return undefined;
      });

      const client = await connectMcpAppView({
        appInfo: { name: "poll-view", version: "1.0.0" },
        window: harness.win,
        document: harness.doc,
        modelContextDebounceMs: 50,
      });

      // Debounced model context coalesces rapid calls
      const p1 = client.scheduleModelContext({
        structuredContent: { step: 1 },
      });
      const p2 = client.scheduleModelContext({
        structuredContent: { step: 2 },
      });
      await vi.advanceTimersByTimeAsync(50);
      await Promise.all([p1, p2]);

      const ctxPosts = harness.posted.filter(
        (p) => p.message["method"] === "ui/update-model-context",
      );
      expect(ctxPosts).toHaveLength(1);
      const firstParams = ctxPosts[0]?.message["params"] as Record<
        string,
        unknown
      >;
      expect(firstParams).toEqual({
        content: [
          {
            type: "text",
            text: '```json\n{\n  "step": 2\n}\n```',
          },
        ],
      });
      expect("structuredContent" in firstParams).toBe(false);

      // Identical context is skipped
      await client.scheduleModelContext({ structuredContent: { step: 2 } });
      expect(
        harness.posted.filter(
          (p) => p.message["method"] === "ui/update-model-context",
        ),
      ).toHaveLength(1);

      // Timeout rejects cleanly
      const slowPromise = client.callTool("slow_tool", {}, { timeoutMs: 25 });
      const slowAssertion = expect(slowPromise).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(25);
      await slowAssertion;

      // Polling with visibility pause/resume and error callback
      const onData = vi.fn();
      const onError = vi.fn();
      const poller = client.startPolling({
        toolName: "get_metrics",
        intervalMs: 100,
        onData,
        onError,
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(onData).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(onError).toHaveBeenCalledTimes(1);

      // Hidden pauses polling
      harness.doc.setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(300);
      expect(pollCount).toBe(2);

      // Visible triggers refresh
      harness.doc.setVisibility("visible");
      await vi.advanceTimersByTimeAsync(0);
      expect(pollCount).toBe(3);
      expect(onData).toHaveBeenCalledTimes(2);

      poller.stop();
      poller.stop(); // idempotent
      client.close();
      expect(client.closed).toBe(true);

      // Operations on closed client are handled cleanly
      await expect(
        client.scheduleModelContext({ structuredContent: { x: 1 } }),
      ).rejects.toThrow(/closed/);
      const closedPostCount = harness.posted.length;
      client.notifySizeChanged({ width: 100 });
      expect(harness.posted).toHaveLength(closedPostCount);
      const closedPoller = client.startPolling({
        toolName: "get_metrics",
        onData: vi.fn(),
      });
      await closedPoller.refresh();
      closedPoller.stop();
    });

    it("handles handshake failure, malformed parent messages, debounce flushing, and teardown errors", async () => {
      vi.useFakeTimers();

      // 1. Handshake rejection cleans up listener
      const badHarness = createViewHarness();
      badHarness.setResponder(() => ({
        error: { code: -32601, message: "Unsupported" },
      }));
      await expect(
        connectMcpAppView({
          appInfo: { name: "bad-view", version: "1.0.0" },
          window: badHarness.win,
        }),
      ).rejects.toBeInstanceOf(McpAppRpcError);

      // 2. Normal client for edge cases
      const harness = createViewHarness();
      let failNextCtx = false;
      harness.setResponder((msg) => {
        switch (msg["method"]) {
          case "ui/initialize":
            return { result: "non-record-init" };
          case "ui/update-model-context":
            if (failNextCtx) {
              return { error: {} }; // missing code & message -> defaults
            }
            return { result: {} };
          case "tools/call":
            return { result: "scalar-result" };
          case "resources/read":
            return { result: "scalar-resource" };
          default:
            return undefined;
        }
      });

      const client = await connectMcpAppView({
        appInfo: { name: "edge-view", version: "1.0.0" },
        window: harness.win,
        onTeardown: () => {
          throw new Error("teardown callback error");
        },
      });

      expect(client.hostContext).toEqual({});
      expect(client.hostCapabilities).toEqual({});

      // Tool results require native content; resource behavior is unchanged.
      await expect(client.callTool("scalar")).rejects.toThrow(
        "Invalid native tool result",
      );
      expect(await client.readResource("ui://demo/scalar")).toEqual({});

      // Malformed / unknown messages from parent are ignored without throwing
      harness.dispatchFromParent(null);
      harness.dispatchFromParent({ jsonrpc: "1.0", id: 1, result: {} });
      harness.dispatchFromParent({ jsonrpc: "2.0", id: {}, result: {} });
      harness.dispatchFromParent({ jsonrpc: "2.0", id: 9999, result: {} });
      harness.dispatchFromParent({ jsonrpc: "2.0" });
      harness.dispatchFromParent({
        jsonrpc: "2.0",
        id: "req-unknown",
        method: "ui/unknown-request",
      });
      harness.dispatchFromParent({
        jsonrpc: "2.0",
        method: "ui/notifications/unknown",
      });

      // updateModelContext with debounceMs delegates to scheduleModelContext, then immediate flush supersedes it
      const debounced = client.updateModelContext(
        { structuredContent: { v: 1 } },
        { debounceMs: 100 },
      );
      const immediate = client.updateModelContext({
        structuredContent: { v: 2 },
      });
      await Promise.all([debounced, immediate]);

      // Error in immediate flush rejects pending debounced waiters too
      failNextCtx = true;
      const pendingWaiter = client.scheduleModelContext(
        { structuredContent: { v: 3 } },
        { debounceMs: 100 },
      );
      const failingFlush = client.updateModelContext({
        structuredContent: { v: 4 },
      });
      await expect(pendingWaiter).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof McpAppRpcError &&
          err.code === -32603 &&
          err.message === "JSON-RPC error",
      );
      await expect(failingFlush).rejects.toBeInstanceOf(McpAppRpcError);

      // Concurrent poller refresh shares in-flight promise
      const poller = client.startPolling({
        toolName: "scalar",
        intervalMs: 1000,
        onData: vi.fn(),
      });
      await Promise.all([poller.refresh(), poller.refresh()]);

      // Pending debounced context & teardown throwing still replies {} and rejects waiter
      const pendingBeforeTeardown = client.scheduleModelContext(
        { structuredContent: { v: 5 } },
        { debounceMs: 500 },
      );
      harness.dispatchFromParent({
        jsonrpc: "2.0",
        id: "td-err",
        method: "ui/resource-teardown",
      });
      await expect(pendingBeforeTeardown).rejects.toThrow(/torn down/);
      expect(harness.posted.at(-1)?.message).toEqual({
        jsonrpc: "2.0",
        id: "td-err",
        result: {},
      });
      expect(client.closed).toBe(true);
    });
  },
);

describe(
  "Model context single-bubble Markdown collapse",
  { tags: ["unit"] },
  () => {
    async function connectContextClient(modelContextDebounceMs = 50) {
      const harness = createViewHarness();
      harness.setResponder((msg) => {
        if (msg["method"] === "ui/initialize") {
          return { result: { hostContext: {}, hostCapabilities: {} } };
        }
        if (msg["method"] === "ui/update-model-context") {
          return { result: {} };
        }
        return undefined;
      });
      const client = await connectMcpAppView({
        appInfo: { name: "ctx-view", version: "1.0.0" },
        window: harness.win,
        document: harness.doc,
        modelContextDebounceMs,
      });
      const getContextParams = (): Record<string, unknown>[] =>
        harness.posted
          .filter((p) => p.message["method"] === "ui/update-model-context")
          .map((p) => p.message["params"] as Record<string, unknown>);
      return { client, harness, getContextParams };
    }

    it("TC-01: collapses simultaneous content and structuredContent into a single Markdown text block without wire structuredContent", async () => {
      const { client, getContextParams } = await connectContextClient();
      await client.updateModelContext({
        content: [{ type: "text", text: "Slide 3: Architecture Overview" }],
        structuredContent: { slideIndex: 3, selectedBlockId: "b-12" },
      });

      const sent = getContextParams();
      expect(sent).toHaveLength(1);
      expect("structuredContent" in sent[0]!).toBe(false);
      expect(sent[0]).toEqual({
        content: [
          {
            type: "text",
            text: 'Slide 3: Architecture Overview\n\n```json\n{\n  "slideIndex": 3,\n  "selectedBlockId": "b-12"\n}\n```',
          },
        ],
      });
    });

    it("TC-02: preserves single and multiline content verbatim without trimming or heading prefixes", async () => {
      const { client, getContextParams } = await connectContextClient();
      await client.updateModelContext({
        content: [{ type: "text", text: "hello" }],
      });
      await client.updateModelContext({
        content: [{ type: "text", text: "  Line 1\n  Line 2  " }],
      });

      const sent = getContextParams();
      expect(sent).toHaveLength(2);
      expect("structuredContent" in sent[0]!).toBe(false);
      expect("structuredContent" in sent[1]!).toBe(false);
      expect(sent[0]).toEqual({
        content: [{ type: "text", text: "hello" }],
      });
      expect(sent[1]).toEqual({
        content: [{ type: "text", text: "  Line 1\n  Line 2  " }],
      });
    });

    it("TC-03: filters strictly empty text items and joins remaining items with double newlines", async () => {
      const { client, getContextParams } = await connectContextClient();
      await client.updateModelContext({
        content: [
          { type: "text", text: "Section A" },
          { type: "text", text: "" },
          { type: "text", text: "Section B" },
          { type: "text", text: "   " },
        ],
      });

      const sent = getContextParams();
      expect(sent).toHaveLength(1);
      expect("structuredContent" in sent[0]!).toBe(false);
      expect(sent[0]).toEqual({
        content: [{ type: "text", text: "Section A\n\nSection B\n\n   " }],
      });
    });

    it("TC-04: formats structuredContent-only, empty object, empty text + structuredContent, and all-undefined properties", async () => {
      const { client, getContextParams } = await connectContextClient();
      await client.updateModelContext({
        structuredContent: { step: 2, active: true, note: null },
      });
      await client.updateModelContext({ structuredContent: {} });
      await client.updateModelContext({
        content: [{ type: "text", text: "" }],
        structuredContent: { id: 1 },
      });
      await client.updateModelContext({
        structuredContent: { a: undefined },
      });

      const sent = getContextParams();
      expect(sent).toHaveLength(4);
      for (const params of sent) {
        expect("structuredContent" in params).toBe(false);
      }
      expect(sent[0]).toEqual({
        content: [
          {
            type: "text",
            text: '```json\n{\n  "step": 2,\n  "active": true,\n  "note": null\n}\n```',
          },
        ],
      });
      expect(sent[1]).toEqual({
        content: [{ type: "text", text: "```json\n{}\n```" }],
      });
      expect(sent[2]).toEqual({
        content: [{ type: "text", text: '```json\n{\n  "id": 1\n}\n```' }],
      });
      expect(sent[3]).toEqual({
        content: [{ type: "text", text: "```json\n{}\n```" }],
      });
    });

    it("TC-05: sends { content: [] } for all clear payload variants without structuredContent", async () => {
      const { client, getContextParams } = await connectContextClient();
      const variants = [
        null,
        {},
        { content: [] },
        { content: [{ type: "text" as const, text: "" }] },
        {
          content: [
            { type: "text" as const, text: "" },
            { type: "text" as const, text: "" },
          ],
        },
      ];
      for (const variant of variants) {
        await client.updateModelContext(variant);
      }

      const sent = getContextParams();
      expect(sent).toHaveLength(variants.length);
      for (const params of sent) {
        expect(params).toEqual({ content: [] });
        expect("structuredContent" in params).toBe(false);
      }
    });

    it("TC-06: rejects with TypeError on unserializable structuredContent without sending RPC or corrupting state", async () => {
      vi.useFakeTimers();
      const { client, getContextParams } = await connectContextClient(50);

      const cyclic: Record<string, unknown> = {};
      cyclic["self"] = cyclic;

      // Queue a valid pending context first to verify failed calls do not disrupt it
      const pendingValid = client.scheduleModelContext(
        { content: [{ type: "text", text: "queued-valid" }] },
        { debounceMs: 50 },
      );

      await expect(
        client.updateModelContext({ structuredContent: cyclic }),
      ).rejects.toBeInstanceOf(TypeError);
      await expect(
        client.scheduleModelContext({ structuredContent: cyclic }),
      ).rejects.toBeInstanceOf(TypeError);
      await expect(
        client.updateModelContext({ structuredContent: { big: 1n } }),
      ).rejects.toBeInstanceOf(TypeError);
      await expect(
        client.scheduleModelContext({ structuredContent: { big: 1n } }),
      ).rejects.toBeInstanceOf(TypeError);

      // No RPC was emitted by the failed calls
      expect(getContextParams()).toHaveLength(0);

      // Previously queued valid context still flushes cleanly
      await vi.advanceTimersByTimeAsync(50);
      await pendingValid;
      expect(getContextParams()).toEqual([
        { content: [{ type: "text", text: "queued-valid" }] },
      ]);

      // Subsequent valid call also succeeds
      await client.updateModelContext({
        content: [{ type: "text", text: "recovered" }],
      });
      expect(getContextParams()).toHaveLength(2);
      expect(getContextParams()[1]).toEqual({
        content: [{ type: "text", text: "recovered" }],
      });
    });

    it("TC-07: dynamically expands CommonMark backtick fence length to Math.max(3, maxRun + 1)", async () => {
      const { client, getContextParams } = await connectContextClient();
      const cases = [
        { input: { snippet: "plain text" }, fence: "```" },
        { input: { snippet: "inline ``code``" }, fence: "```" },
        { input: { snippet: "```ts\nconst x = 1;\n```" }, fence: "````" },
        {
          input: { snippet: "````md\n```json\n{}\n```\n````" },
          fence: "`````",
        },
      ];

      for (const { input } of cases) {
        await client.updateModelContext({ structuredContent: input });
      }

      const sent = getContextParams();
      expect(sent).toHaveLength(cases.length);
      cases.forEach(({ input, fence }, idx) => {
        const expectedJson = JSON.stringify(input, null, 2);
        expect(sent[idx]).toEqual({
          content: [
            {
              type: "text",
              text: `${fence}json\n${expectedJson}\n${fence}`,
            },
          ],
        });
      });
    });

    it("TC-08: deduplicates semantically equivalent collapsed payloads and never suppresses clear payloads", async () => {
      vi.useFakeTimers();
      const { client, getContextParams } = await connectContextClient(50);

      const p1 = client.scheduleModelContext({
        content: [
          { type: "text", text: "A" },
          { type: "text", text: "" },
          { type: "text", text: "B" },
        ],
      });
      await vi.advanceTimersByTimeAsync(50);
      await p1;
      expect(getContextParams()).toEqual([
        { content: [{ type: "text", text: "A\n\nB" }] },
      ]);

      // Semantically equivalent payload is deduplicated
      await client.scheduleModelContext({
        content: [{ type: "text", text: "A\n\nB" }],
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(getContextParams()).toHaveLength(1);

      // Clear payloads are never skipped by deduplication and reset lastSentContextKey
      const pClear1 = client.scheduleModelContext(null);
      await vi.advanceTimersByTimeAsync(50);
      await pClear1;

      const pClear2 = client.scheduleModelContext({});
      await vi.advanceTimersByTimeAsync(50);
      await pClear2;

      // Re-reporting prior non-empty payload sends again after clear reset
      const pResend = client.scheduleModelContext({
        content: [{ type: "text", text: "A\n\nB" }],
      });
      await vi.advanceTimersByTimeAsync(50);
      await pResend;

      expect(getContextParams()).toEqual([
        { content: [{ type: "text", text: "A\n\nB" }] },
        { content: [] },
        { content: [] },
        { content: [{ type: "text", text: "A\n\nB" }] },
      ]);
    });

    it("TC-09: coalesces debounced updates and does not skip reverting to lastSentContextKey while pending", async () => {
      vi.useFakeTimers();
      const { client, getContextParams } = await connectContextClient(50);

      // Initial state A
      const pA = client.scheduleModelContext(
        { content: [{ type: "text", text: "A" }], structuredContent: { v: 1 } },
        { debounceMs: 50 },
      );
      await vi.advanceTimersByTimeAsync(50);
      await pA;

      // Coalesce B -> C within debounce window
      const pB = client.scheduleModelContext(
        { content: [{ type: "text", text: "B" }], structuredContent: { v: 2 } },
        { debounceMs: 50 },
      );
      const pC = client.scheduleModelContext(
        { content: [{ type: "text", text: "C" }], structuredContent: { v: 3 } },
        { debounceMs: 50 },
      );
      await vi.advanceTimersByTimeAsync(50);
      await Promise.all([pB, pC]);

      const expectedC = {
        content: [
          {
            type: "text",
            text: 'C\n\n```json\n{\n  "v": 3\n}\n```',
          },
        ],
      };
      expect(getContextParams()).toHaveLength(2);
      expect(getContextParams()[1]).toEqual(expectedC);

      // Queue D then revert to C (which matches lastSentContextKey) before debounce fires
      const pD = client.scheduleModelContext(
        { content: [{ type: "text", text: "D" }] },
        { debounceMs: 50 },
      );
      const pRevertC = client.scheduleModelContext(
        { content: [{ type: "text", text: "C" }], structuredContent: { v: 3 } },
        { debounceMs: 50 },
      );
      await vi.advanceTimersByTimeAsync(50);
      await Promise.all([pD, pRevertC]);

      expect(getContextParams()).toHaveLength(3);
      expect(getContextParams()[2]).toEqual(expectedC);
    });

    it("TC-10: immediate updateModelContext flushes pending debounce and debounceMs delegates to scheduleModelContext", async () => {
      vi.useFakeTimers();
      const { client, getContextParams } = await connectContextClient(50);

      const pPending = client.scheduleModelContext(
        { content: [{ type: "text", text: "stale" }] },
        { debounceMs: 100 },
      );
      const pImmediate = client.updateModelContext({
        content: [{ type: "text", text: "fresh" }],
        structuredContent: { ok: true },
      });
      await Promise.all([pPending, pImmediate]);

      expect(getContextParams()).toEqual([
        {
          content: [
            {
              type: "text",
              text: 'fresh\n\n```json\n{\n  "ok": true\n}\n```',
            },
          ],
        },
      ]);
      expect("structuredContent" in getContextParams()[0]!).toBe(false);

      // Old timer must not emit "stale"
      await vi.advanceTimersByTimeAsync(200);
      expect(getContextParams()).toHaveLength(1);

      // updateModelContext with debounceMs delegates to scheduleModelContext
      const pDebounced = client.updateModelContext(
        { content: [{ type: "text", text: "later" }] },
        { debounceMs: 80 },
      );
      await vi.advanceTimersByTimeAsync(40);
      expect(getContextParams()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(40);
      await pDebounced;
      expect(getContextParams()).toHaveLength(2);
      expect(getContextParams()[1]).toEqual({
        content: [{ type: "text", text: "later" }],
      });
    });
  },
);
