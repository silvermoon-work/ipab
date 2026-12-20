import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  SESSION_HOST_CSP,
  SESSION_HOST_URI,
  createSessionHostController,
  renderSessionHostShellHtml,
  type PostMessageTargetLike,
  type SessionHostController,
  type SessionHostFallbackState,
  type SessionHostInnerFrameLike,
  type SessionHostState,
} from "../src/daemon-mcp-shell.js";
import {
  defaultFakeApp,
  installFakeSessionBackend,
  startHarness,
  type Harness,
} from "./daemon-mcp-harness.js";

let harness: Harness | undefined;
let controller: SessionHostController | undefined;

afterEach(async () => {
  controller?.dispose();
  controller = undefined;
  await harness?.close();
  harness = undefined;
  vi.useRealTimers();
});

interface Recorded {
  readonly origin: "outer" | "inner";
  readonly message: Record<string, unknown>;
}

/**
 * Drives the shell controller: records every postMessage and answers outer
 * JSON-RPC requests through a caller-supplied router.
 */
class FakeHost {
  readonly recorded: Recorded[] = [];
  readonly srcdocs: string[] = [];
  readonly outer: PostMessageTargetLike;
  readonly innerFrame: SessionHostInnerFrameLike;

  constructor(
    router: (request: {
      readonly id: string | number;
      readonly method: string;
      readonly params: Record<string, unknown>;
    }) => unknown,
    options: { readonly withInnerWindow?: boolean } = {},
  ) {
    const withWindow = options.withInnerWindow ?? true;
    const innerWindow: PostMessageTargetLike = {
      postMessage: (message: unknown) => {
        this.recorded.push({
          origin: "inner",
          message: message as Record<string, unknown>,
        });
      },
    };
    this.innerFrame = {
      get contentWindow() {
        return withWindow ? innerWindow : null;
      },
      setSrcdoc: (html: string) => {
        this.srcdocs.push(html);
      },
    };
    this.outer = {
      postMessage: (message: unknown): void => {
        const record = message as Record<string, unknown>;
        this.recorded.push({ origin: "outer", message: record });
        const method = record.method;
        if (typeof method !== "string" || record.id === undefined) return;
        const id = record.id as string | number;
        const params = (record.params ?? {}) as Record<string, unknown>;
        queueMicrotask(() => {
          const result = router({ id, method, params });
          if (result instanceof Error) {
            controller?.handleMessage(
              {
                jsonrpc: "2.0",
                id,
                error: { code: -32000, message: result.message },
              },
              this.outer,
            );
            return;
          }
          controller?.handleMessage({ jsonrpc: "2.0", id, result }, this.outer);
        });
      },
    };
  }

  messagesFrom(target: "outer" | "inner"): Record<string, unknown>[] {
    return this.recorded
      .filter((entry) => entry.origin === target)
      .map((entry) => entry.message);
  }

  responsesToInner(): Record<string, unknown>[] {
    return this.messagesFrom("inner").filter(
      (message) => message.id !== undefined && message.method === undefined,
    );
  }

  /** The `result` payload of the inner reply with the given id. */
  resultFor(id: string | number): Record<string, unknown> {
    const entry = this.responsesToInner().find((message) => message.id === id);
    if (!entry) throw new Error(`No inner reply for id ${String(id)}`);
    return (entry.result ?? {}) as Record<string, unknown>;
  }

  /** The JSON-RPC error payload of the inner reply with the given id. */
  errorFor(id: string | number): Record<string, unknown> {
    const entry = this.responsesToInner().find((message) => message.id === id);
    if (!entry) throw new Error(`No inner reply for id ${String(id)}`);
    return (entry.error ?? {}) as Record<string, unknown>;
  }
}

function state(): SessionHostState {
  return controller!.getState();
}

function create(
  router: ConstructorParameters<typeof FakeHost>[0],
  options: { readonly withInnerWindow?: boolean } = {},
): FakeHost {
  const host = new FakeHost(router, options);
  controller = createSessionHostController({
    outerParent: host.outer,
    innerFrame: host.innerFrame,
    requestTimeoutMs: 1_000,
    teardownTimeoutMs: 50,
  });
  void host;
  return host;
}

function rpcResult(html = "<html>inner</html>"): unknown {
  return {
    content: [{ type: "text", text: html }],
    structuredContent: { html, sessionId: "sess-1", viewUri: "ui://fake/view" },
  };
}

describe(
  "TC-34: static UI resource binding and app-only visibility",
  { tags: ["unit"] },
  () => {
    it("binds sessions to ui://ipab/session-host, hides session_ui_fetch from the model and keeps CSP local-only", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000 });
      installFakeSessionBackend(harness.registry);
      const client = await harness.connectClient({ name: "tc34" });

      const resources = await client.listResources();
      const shell = resources.resources.find(
        (resource) => resource.uri === SESSION_HOST_URI,
      );
      expect(SESSION_HOST_URI).toBe("ui://ipab/session-host");
      expect(shell).toBeDefined();
      expect(shell?.mimeType).toBe(MCP_APPS_MIME_TYPE);

      const tools = await client.listTools();
      for (const name of [
        "session_ui_fetch",
        "session_ui_call",
        "session_ui_read_resource",
      ] as const) {
        const tool = tools.tools.find((entry) => entry.name === name);
        expect(tool, name).toBeDefined();
        const meta = tool!._meta as { ui?: { visibility?: string[] } };
        expect(meta.ui?.visibility, name).toEqual(["app"]);
      }

      // Only loopback HTTP frameDomains is allowed; connect/resource/baseUri remain strictly empty.
      expect(SESSION_HOST_CSP).toEqual({
        connectDomains: [],
        resourceDomains: [],
        frameDomains: ["http://127.0.0.1:*"],
        baseUriDomains: [],
      });
      const html = renderSessionHostShellHtml();
      expect(html).toContain(MCP_APPS_PROTOCOL_VERSION);
      expect(html).not.toMatch(/https?:\/\//);

      // Session lifecycle tools are bound to the static shell resource, which is
      // what an MCP Apps host mounts; the per-result viewUri stays the App view.
      for (const name of [
        "session_open",
        "session_exec",
        "session_view",
      ] as const) {
        const tool = tools.tools.find((entry) => entry.name === name);
        const meta = tool!._meta as { ui?: { resourceUri?: string } };
        expect(meta.ui?.resourceUri, name).toBe(SESSION_HOST_URI);
      }

      const opened = await client.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
      });
      expect(opened.isError).toBeFalsy();
      const structured = opened.structuredContent as {
        viewUri?: string;
        webUrl?: string | null;
      };
      expect(structured.viewUri).toBeTypeOf("string");
    });
  },
);

describe(
  "TC-35: postMessage bridging and tool-call translation",
  { tags: ["unit"] },
  () => {
    it("replies to inner ui/initialize, translates tools/call to session_ui_call and forwards UI notifications", async () => {
      const calls: Array<{ id: string | number; method: string }> = [];
      const host = create((request) => {
        calls.push({ id: request.id, method: request.method });
        if (request.method === "ui/initialize") {
          return {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostContext: { theme: "dark" },
          };
        }
        if (request.method === "tools/call") {
          if (
            (request.params as { name?: string }).name === "session_ui_fetch"
          ) {
            return rpcResult();
          }
          return {
            content: [{ type: "text", text: "called" }],
            structuredContent: { ok: true },
          };
        }
        return {};
      });

      await controller!.start();
      expect(calls.some((call) => call.method === "ui/initialize")).toBe(true);
      expect(
        host
          .messagesFrom("outer")
          .some((message) => message.method === "ui/notifications/initialized"),
      ).toBe(true);

      // Mount a session by announcing a tool result that carries a session.
      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "sess-1",
              viewUri: "ui://fake/view",
            },
          },
        },
        host.outer,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(host.srcdocs).toHaveLength(1);
      expect(state().mounted).toBe(true);
      expect(state().sessionId).toBe("sess-1");

      // Inner initialize is answered with the shell protocol version + host context.
      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          id: 100,
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        host.innerFrame.contentWindow,
      );
      const initResult = host.resultFor(100);
      expect(initResult.protocolVersion).toBe(MCP_APPS_PROTOCOL_VERSION);
      expect(initResult.hostContext).toMatchObject({ theme: "dark" });

      // Inner tools/call is translated into an outer session_ui_call.
      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          id: 101,
          method: "tools/call",
          params: { name: "edit_note", arguments: { text: "hi" } },
        },
        host.innerFrame.contentWindow,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      const forwarded = host
        .messagesFrom("outer")
        .find(
          (message) =>
            message.method === "tools/call" &&
            (message.params as { name?: string }).name === "session_ui_call",
        ) as { params?: { arguments?: Record<string, unknown> } };
      expect(forwarded).toBeDefined();
      expect(forwarded.params?.arguments).toMatchObject({
        sessionId: "sess-1",
        tool: "edit_note",
        arguments: { text: "hi" },
      });
      expect(host.resultFor(101)).toMatchObject({
        structuredContent: { ok: true },
      });

      // ui/update-model-context and ui/message are forwarded and answered.
      for (const [index, method] of [
        "ui/update-model-context",
        "ui/message",
      ].entries()) {
        controller!.handleMessage(
          { jsonrpc: "2.0", id: 200 + index, method, params: { value: index } },
          host.innerFrame.contentWindow,
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(
          host
            .messagesFrom("outer")
            .some((message) => message.method === method),
          method,
        ).toBe(true);
      }

      // Swarm Explorer focus context payload and clear payload ({ content: [] }) are forwarded intact.
      const explorerFocusParams = {
        content: [
          {
            type: "text",
            text: "[IPAB Focus Context]\napp: ipab-swarm-explorer\nreadOnly: true\nstateVersion: 7\nrootCid: bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi\ndirectoryPath: /notes\nselectionState: selected\nselectionPath: notes/plan\nselectionName: plan\nselectionKind: bundle\nselectionCid: bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          },
        ],
        structuredContent: {
          kind: "ipab-focus-context",
          app: "ipab-swarm-explorer",
          readOnly: true,
          stateVersion: 7,
          rootCid:
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          directoryPath: "/notes",
          selection: {
            path: "notes/plan",
            name: "plan",
            kind: "bundle",
            cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          },
        },
      };
      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          id: 210,
          method: "ui/update-model-context",
          params: explorerFocusParams,
        },
        host.innerFrame.contentWindow,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(
        host
          .messagesFrom("outer")
          .find(
            (message) =>
              message.method === "ui/update-model-context" &&
              typeof message.params === "object" &&
              message.params !== null &&
              "structuredContent" in message.params,
          )?.params,
      ).toEqual(explorerFocusParams);
      expect(host.resultFor(210)).toBeDefined();

      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          id: 211,
          method: "ui/update-model-context",
          params: { content: [] },
        },
        host.innerFrame.contentWindow,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(
        host
          .messagesFrom("outer")
          .find(
            (message) =>
              message.method === "ui/update-model-context" &&
              typeof message.params === "object" &&
              message.params !== null &&
              Array.isArray(
                (message.params as { content?: unknown[] }).content,
              ) &&
              (message.params as { content: unknown[] }).content.length === 0,
          )?.params,
      ).toEqual({ content: [] });
      expect(host.resultFor(211)).toBeDefined();

      // Unknown methods get a JSON-RPC method-not-found error.
      controller!.handleMessage(
        { jsonrpc: "2.0", id: 300, method: "unknown/method", params: {} },
        host.innerFrame.contentWindow,
      );
      expect(host.errorFor(300).code).toBe(-32601);
    });
  },
);

describe(
  "TC-36: MCP Apps protocol-level compatibility",
  { tags: ["unit"] },
  () => {
    it("allows app-only session_state through session_ui_call but not session_call", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000 });
      const app = defaultFakeApp();
      installFakeSessionBackend(harness.registry, { app });
      const client = await harness.connectClient({ name: "tc36-app-only" });
      const opened = await client.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
      });
      const sessionId = (opened.structuredContent as Record<string, unknown>)
        .sessionId;
      expect(sessionId).toBeTypeOf("string");
      const args = { sessionId, tool: "session_state" };
      const rejected = await client.callTool({
        name: "session_call",
        arguments: args,
      });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected)).toContain("TOOL_NOT_FOUND");
      const allowed = await client.callTool({
        name: "session_ui_call",
        arguments: args,
      });
      expect(allowed.isError).toBeFalsy();
      expect(
        app.calls.filter((call) => call.name === "session_state"),
      ).toHaveLength(1);
    });

    it("preserves content, structuredContent and isError across the inner frame boundary", async () => {
      const host = create((request) => {
        if (request.method === "ui/initialize") {
          return {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostContext: {},
          };
        }
        if (request.method === "tools/call") {
          const name = (request.params as { name?: string }).name;
          if (name === "session_ui_fetch")
            return rpcResult("<!doctype html><body>app</body>");
          return {
            content: [{ type: "text", text: "boom" }],
            structuredContent: { code: "INVALID_ARGUMENTS" },
            isError: true,
          };
        }
        return {};
      });

      await controller!.start();
      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            sessionId: "sess-1",
            viewUri: "ui://fake/view",
          },
        },
        host.outer,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(host.srcdocs[0]).toContain("app");

      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          id: 500,
          method: "tools/call",
          params: { name: "edit_note", arguments: {} },
        },
        host.innerFrame.contentWindow,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      const replyResult = host.resultFor(500);
      expect(replyResult.isError).toBe(true);
      expect(replyResult.structuredContent).toMatchObject({
        code: "INVALID_ARGUMENTS",
      });
      expect(replyResult.content).toEqual([{ type: "text", text: "boom" }]);
    });
  },
);

describe("TC-37: multi-session closure isolation", { tags: ["unit"] }, () => {
  it("keeps each shell instance's session state in its own closure without shared storage", async () => {
    const makeHost = () => {
      const local = create(() => ({}));
      return local;
    };
    const first = makeHost();
    const firstController = controller!;
    const second = makeHost();
    const secondController = controller!;

    firstController.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "sess-A",
        },
      },
      first.outer,
    );
    secondController.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          sessionId: "sess-B",
        },
      },
      second.outer,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(firstController.getState().sessionId).toBe("sess-A");
    expect(secondController.getState().sessionId).toBe("sess-B");
    expect(first.srcdocs).toEqual([]);
    expect(second.srcdocs).toEqual([]);

    const html = renderSessionHostShellHtml();
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");
    expect(html).not.toContain("BroadcastChannel");
    expect(html).toContain("iframe");
  });
});

describe(
  "TC-38: repeated session_view avoids reloads",
  { tags: ["unit"] },
  () => {
    it("does not rebuild srcdoc for the same session and view, and reloads for a different session", async () => {
      const host = create((request) => {
        if (request.method === "ui/initialize") {
          return {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostContext: {},
          };
        }
        if (request.method === "tools/call") return rpcResult();
        return {};
      });
      await controller!.start();

      const announce = (sessionId: string, viewUri: string) => {
        controller!.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: {
              _meta: { "io.ipab/session-view": { version: 1 } },
              sessionId,
              viewUri,
            },
          },
          host.outer,
        );
      };

      announce("sess-1", "ui://fake/view");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(host.srcdocs).toHaveLength(1);

      // Inner iframe finishes handshake so subsequent same-view updates forward immediately.
      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/initialized",
        },
        host.innerFrame.contentWindow,
      );

      // Same session + same view: forward the notification, keep the iframe.
      announce("sess-1", "ui://fake/view");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(host.srcdocs).toHaveLength(1);
      expect(
        host
          .messagesFrom("inner")
          .some(
            (message) =>
              message.method === "ui/notifications/tool-result" &&
              message.id === undefined,
          ),
      ).toBe(true);

      // Different session: reload the frame.
      announce("sess-2", "ui://fake/view");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(host.srcdocs).toHaveLength(2);
      expect(state().sessionId).toBe("sess-2");
    });
  },
);

describe(
  "TC-39: fallback when the inner frame cannot mount",
  { tags: ["unit"] },
  () => {
    it("keeps the plain MCP path usable and includes webUrl in the UI fetch result", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000 });
      installFakeSessionBackend(harness.registry, { app: defaultFakeApp() });
      const client = await harness.connectClient({ name: "tc39" });

      const opened = await client.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
      });
      expect(opened.isError).toBeFalsy();
      const structured = opened.structuredContent as {
        sessionId: string;
        webUrl?: string | null;
        viewUri?: string;
      };
      expect(structured.webUrl).toBeTruthy();
      expect(structured.viewUri).toBeTypeOf("string");
      const fetched = await client.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId: structured.sessionId },
      });
      expect(
        (fetched.structuredContent as Record<string, unknown>).webUrl,
      ).toBe(structured.webUrl);

      // Without a mountable inner window the shell must not throw and the
      // session remains callable through plain MCP tools.
      const host = create(
        (request) => {
          if (request.method === "ui/initialize") return { hostContext: {} };
          return {};
        },
        { withInnerWindow: false },
      );
      await controller!.start();
      controller!.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            sessionId: structured.sessionId,
          },
        },
        host.outer,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(host.srcdocs).toHaveLength(0);

      const called = await client.callTool({
        name: "session_call",
        arguments: { sessionId: structured.sessionId, tool: "read_note" },
      });
      expect(called.isError, JSON.stringify(called.content)).toBeFalsy();

      const closed = await client.callTool({
        name: "session_close",
        arguments: { sessionId: structured.sessionId, save: false },
      });
      expect(closed.isError).toBeFalsy();
    });

    it("aligns controller fallback state, resets mounted on setSrcdoc throw or timeout, and clears fallback on initialized", async () => {
      vi.useFakeTimers();
      const errors: string[] = [];
      const fallbacks: SessionHostFallbackState[] = [];
      let shouldThrow = true;

      const host = new FakeHost((request) => {
        if (request.method === "ui/initialize") {
          return {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostContext: {},
          };
        }
        if (request.method === "tools/call") {
          return {
            content: [{ type: "text", text: "<html>app</html>" }],
            structuredContent: {
              html: "<html>app</html>",
              sessionId: "sess-1",
              viewUri: "ui://fake/view",
              webUrl: "http://127.0.0.1:12345/",
            },
          };
        }
        return {};
      });

      const innerFrame: SessionHostInnerFrameLike = {
        get contentWindow() {
          return host.innerFrame.contentWindow;
        },
        setSrcdoc(html: string) {
          if (shouldThrow) throw new Error("raw srcdoc failure");
          host.innerFrame.setSrcdoc(html);
        },
      };

      controller = createSessionHostController({
        outerParent: host.outer,
        innerFrame,
        requestTimeoutMs: 1_000,
        teardownTimeoutMs: 50,
        mountTimeoutMs: 1_000,
        onError: (message) => errors.push(message),
        onFallback: (fallback) => fallbacks.push(fallback),
      });

      const startPromise = controller.start();
      await vi.advanceTimersByTimeAsync(0);
      await startPromise;

      const announce = () => {
        controller!.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: {
              _meta: { "io.ipab/session-view": { version: 1 } },
              structuredContent: {
                sessionId: "sess-1",
                viewUri: "ui://fake/view",
                webUrl: "http://127.0.0.1:12345/",
              },
            },
          },
          host.outer,
        );
      };

      // 1. setSrcdoc throws -> unified error, mounted reset, degraded fallback.
      announce();
      await vi.advanceTimersByTimeAsync(0);
      expect(state().mounted).toBe(false);
      expect(host.srcdocs).toHaveLength(0);
      expect(errors).toEqual([
        "Embedded App UI is unavailable. Open the Web UI or use session_call to continue.",
      ]);
      expect(fallbacks.at(-1)).toEqual({
        visible: true,
        webUrl: "http://127.0.0.1:12345/",
        degraded: true,
      });

      // 2. Retry same session/view -> mounts, then mount timeout resets mounted.
      shouldThrow = false;
      announce();
      await vi.advanceTimersByTimeAsync(0);
      expect(host.srcdocs).toHaveLength(1);
      expect(state().mounted).toBe(true);
      expect(fallbacks.at(-1)).toEqual({
        visible: true,
        webUrl: "http://127.0.0.1:12345/",
        degraded: false,
      });

      await vi.advanceTimersByTimeAsync(1_000);
      expect(state().mounted).toBe(false);
      expect(errors).toHaveLength(2);
      expect(fallbacks.at(-1)).toEqual({
        visible: true,
        webUrl: "http://127.0.0.1:12345/",
        degraded: true,
      });

      // 3. Retry again after timeout -> reloads frame and clears fallback on initialized.
      announce();
      await vi.advanceTimersByTimeAsync(0);
      expect(host.srcdocs).toHaveLength(2);
      expect(state().mounted).toBe(true);

      controller.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        host.innerFrame.contentWindow,
      );
      expect(fallbacks.at(-1)).toEqual({
        visible: false,
        webUrl: "http://127.0.0.1:12345/",
        degraded: false,
      });
    });

    it("covers wait_session terminal states, tool-result meta/isError, missing inner window, and proxy error paths", async () => {
      vi.useFakeTimers();
      const statuses: string[] = [];
      let waitCalls = 0;

      // Test each terminal status + non-record / isError results
      for (const terminalStatus of [
        "crashed",
        "interrupted",
        "disconnected",
        "finished",
      ] as const) {
        waitCalls = 0;
        const host = new FakeHost((request) => {
          if (request.method === "ui/initialize") {
            return {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              hostContext: {},
            };
          }
          if (request.method === "tools/call") {
            const name = request.params.name;
            if (name === "session_ui_fetch") {
              return {
                structuredContent: {
                  html: "<html>ok</html>",
                  sessionId: `s-${terminalStatus}`,
                  viewUri: "ui://fake/v",
                  webUrl: "http://127.0.0.1:9999/",
                },
              };
            }
            if (name === "session_ui_wait") {
              waitCalls += 1;
              if (waitCalls === 1) {
                return {
                  structuredContent: {
                    sessionId: `s-${terminalStatus}`,
                    eventSeq: 1,
                    changed: true,
                    status: "running",
                    revision: 2,
                    targetBaseCid: "bafybase",
                    outputCid: "bafyout",
                    error: "warn",
                  },
                };
              }
              return {
                status: terminalStatus,
                saved: true,
              };
            }
            if (name === "session_ui_call") {
              const args = request.params.arguments as Record<string, unknown>;
              if (args.tool === "err_tool") {
                return new Error("tool boom");
              }
              return {
                content: [{ type: "text", text: "hi" }],
                isError: true,
                _meta: { trace: 1 },
              };
            }
            if (name === "session_ui_read_resource") {
              return new Error("read_resource failed");
            }
          }
          if (
            request.method === "resources/read" ||
            request.method === "ui/open-link" ||
            request.method === "ui/message" ||
            request.method === "ui/update-model-context"
          ) {
            return new Error(`${request.method} failed`);
          }
          return {};
        });

        controller = createSessionHostController({
          outerParent: host.outer,
          innerFrame: host.innerFrame,
          requestTimeoutMs: 1_000,
          teardownTimeoutMs: 50,
          mountTimeoutMs: 1_000,
          onStatus: (msg) => statuses.push(msg),
        });
        const p = controller.start();
        await vi.advanceTimersByTimeAsync(0);
        await p;

        controller.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: {
              content: [{ type: "text", text: "announced" }],
              isError: false,
              _meta: { source: "test", "io.ipab/session-view": { version: 1 } },
              structuredContent: {
                sessionId: `s-${terminalStatus}`,
                viewUri: "ui://fake/v",
                webUrl: "http://127.0.0.1:9999/",
              },
            },
          },
          host.outer,
        );
        await vi.advanceTimersByTimeAsync(0);

        // Complete inner handshake so wait_session loop starts
        controller.handleMessage(
          { jsonrpc: "2.0", id: "init-1", method: "ui/initialize", params: {} },
          host.innerFrame.contentWindow,
        );
        controller.handleMessage(
          { jsonrpc: "2.0", method: "ui/notifications/initialized" },
          host.innerFrame.contentWindow,
        );
        await vi.advanceTimersByTimeAsync(10);

        const updates = host.recorded.filter(
          (r) =>
            r.origin === "inner" &&
            r.message.method === "ui/notifications/session-updated",
        );
        expect(updates.length).toBeGreaterThanOrEqual(2);

        if (terminalStatus === "finished") {
          // Exercise inner->outer proxy error paths
          for (const req of [
            {
              jsonrpc: "2.0",
              id: "c1",
              method: "tools/call",
              params: { name: "err_tool", arguments: {} },
            },
            {
              jsonrpc: "2.0",
              id: "c2",
              method: "tools/call",
              params: { name: "ok_with_meta", arguments: {} },
            },
            {
              jsonrpc: "2.0",
              id: "r1",
              method: "resources/read",
              params: { uri: "ui://fake/res" },
            },
            {
              jsonrpc: "2.0",
              id: "l1",
              method: "ui/open-link",
              params: { url: "https://example.com" },
            },
            {
              jsonrpc: "2.0",
              id: "m1",
              method: "ui/message",
              params: { role: "user", content: [] },
            },
            {
              jsonrpc: "2.0",
              id: "u1",
              method: "ui/update-model-context",
              params: { content: [] },
            },
          ]) {
            controller.handleMessage(req, host.innerFrame.contentWindow);
          }
          await vi.advanceTimersByTimeAsync(10);
        }

        controller.dispose();
        controller = undefined;
      }

      // Missing inner contentWindow branch (!win -> false)
      const noWinHost = new FakeHost(
        (req) =>
          req.method === "ui/initialize"
            ? { protocolVersion: MCP_APPS_PROTOCOL_VERSION, hostContext: {} }
            : {},
        { withInnerWindow: false },
      );
      controller = createSessionHostController({
        outerParent: noWinHost.outer,
        innerFrame: noWinHost.innerFrame,
      });
      const pNoWin = controller.start();
      await vi.advanceTimersByTimeAsync(0);
      await pNoWin;
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: { isError: true, content: [{ type: "text", text: "err" }] },
        },
        noWinHost.outer,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses.length).toBeGreaterThan(0);
    });
  },
);

describe("TC-39: rendered shell fallback", { tags: ["unit"] }, () => {
  function render(
    options: {
      readonly webUrl?: string;
      readonly throws?: boolean;
    } = {},
  ) {
    vi.useFakeTimers();
    let shouldThrow = options.throws ?? false;
    let srcdocCount = 0;
    const listeners = new Map<
      string,
      (event: { data?: unknown; source?: unknown }) => void
    >();
    const frameError = new Map<string, () => void>();
    const inner = { postMessage: vi.fn() };
    const frame = {
      contentWindow: inner,
      addEventListener: (name: string, handler: () => void) =>
        frameError.set(name, handler),
      set srcdoc(_html: string) {
        if (shouldThrow) throw new Error("srcdoc blocked");
        srcdocCount += 1;
      },
    };
    const status = { className: "", textContent: "" };
    const fallback = { hidden: true };
    const fallbackHint = { hidden: true };
    const link = {
      hidden: true,
      href: "",
      removeAttribute: () => {
        link.href = "";
      },
    };
    const webUrlEl = { hidden: true, textContent: "" };
    const elements: Record<string, unknown> = {
      "ipab-app-frame": frame,
      "ipab-shell-status": status,
      "ipab-shell-fallback": fallback,
      "ipab-shell-fallback-hint": fallbackHint,
      "ipab-shell-web": link,
      "ipab-shell-web-url": webUrlEl,
    };
    const send = (data: unknown, source: unknown) =>
      listeners.get("message")?.({ data, source });
    const parent = {
      postMessage: (request: {
        id?: number;
        method: string;
        params?: { arguments?: { sessionId?: string } };
      }) => {
        if (request.id === undefined) return;
        const result =
          request.method === "ui/initialize"
            ? { hostContext: {} }
            : {
                structuredContent: {
                  html: "<html>app</html>",
                  webUrl:
                    request.params?.arguments?.sessionId === "sess-2"
                      ? undefined
                      : options.webUrl,
                },
              };
        void Promise.resolve().then(() =>
          send({ jsonrpc: "2.0", id: request.id, result }, parent),
        );
      },
    };
    const html = renderSessionHostShellHtml();
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
    if (!script) throw new Error("Shell script is missing");
    runInNewContext(script, {
      window: {
        parent,
        addEventListener: (
          name: string,
          handler: Parameters<typeof listeners.set>[1],
        ) => listeners.set(name, handler),
      },
      document: { getElementById: (id: string) => elements[id] },
      URL,
      setTimeout,
      clearTimeout,
    });
    const announce = (sessionId: string, webUrl = options.webUrl) =>
      send(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: { sessionId, webUrl },
          },
        },
        parent,
      );
    const ready = () =>
      send(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/initialized",
        },
        inner,
      );
    const dispose = () =>
      send(
        {
          jsonrpc: "2.0",
          id: 99,
          method: "ui/resource-teardown",
        },
        parent,
      );
    return {
      html,
      status,
      fallback,
      fallbackHint,
      link,
      webUrlEl,
      announce,
      ready,
      dispose,
      frameError,
      setThrows: (value: boolean) => {
        shouldThrow = value;
      },
      getSrcdocCount: () => srcdocCount,
    };
  }

  it.each(["throw", "timeout", "error"] as const)(
    "shows a usable Web UI link, copyable URL, and degraded hint when srcdoc fails via %s, and allows retry",
    async (failure) => {
      const shell = render({
        webUrl: "http://127.0.0.1:12345/",
        throws: failure === "throw",
      });
      expect(shell.html).toContain("background:Canvas");
      expect(shell.html).toContain('id="ipab-shell-web-url"');
      await vi.advanceTimersByTimeAsync(0);
      shell.announce("sess-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(shell.fallback.hidden).toBe(false);
      expect(shell.link.href).toBe("http://127.0.0.1:12345/");
      expect(shell.webUrlEl.hidden).toBe(false);
      expect(shell.webUrlEl.textContent).toBe("http://127.0.0.1:12345/");
      if (failure !== "throw") {
        // Loading state shows Web UI link + URL without the degraded hint.
        expect(shell.fallbackHint.hidden).toBe(true);
      }
      if (failure === "error") shell.frameError.get("error")?.();
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(10_000);
      expect(shell.status.textContent).toContain(
        "Embedded App UI is unavailable",
      );
      expect(shell.status.textContent).toContain("session_call");
      expect(shell.fallbackHint.hidden).toBe(false);
      expect(shell.link.hidden).toBe(false);
      expect(shell.webUrlEl.hidden).toBe(false);
      expect(shell.webUrlEl.textContent).toBe("http://127.0.0.1:12345/");

      // Retry same session after failure: mounted was reset so srcdoc reloads.
      const beforeRetry = shell.getSrcdocCount();
      shell.setThrows(false);
      shell.announce("sess-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(shell.getSrcdocCount()).toBe(beforeRetry + 1);
      expect(shell.fallbackHint.hidden).toBe(true);
      shell.ready();
      expect(shell.status.textContent).toBe("");
      expect(shell.fallback.hidden).toBe(true);
      expect(shell.fallbackHint.hidden).toBe(true);

      shell.dispose();
      await vi.advanceTimersByTimeAsync(1_500);
    },
  );

  it("waits for the App handshake, preserves repeated views, and clears stale fallback links", async () => {
    const shell = render({ webUrl: "http://127.0.0.1:12345/" });
    await vi.advanceTimersByTimeAsync(0);
    shell.announce("sess-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(shell.fallback.hidden).toBe(false);
    expect(shell.fallbackHint.hidden).toBe(true);
    expect(shell.webUrlEl.textContent).toBe("http://127.0.0.1:12345/");
    shell.ready();
    expect(shell.fallback.hidden).toBe(true);
    shell.announce("sess-1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shell.status.textContent).toBe("");
    expect(shell.getSrcdocCount()).toBe(1);
    shell.announce("sess-2", "javascript:alert(1)");
    await vi.advanceTimersByTimeAsync(0);
    // Loading with invalid/missing webUrl keeps the fallback bar hidden.
    expect(shell.fallback.hidden).toBe(true);
    expect(shell.fallbackHint.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shell.fallback.hidden).toBe(false);
    expect(shell.fallbackHint.hidden).toBe(false);
    expect(shell.link.hidden).toBe(true);
    expect(shell.link.href).toBe("");
    expect(shell.webUrlEl.hidden).toBe(true);
    expect(shell.webUrlEl.textContent).toBe("");
    shell.dispose();
    await vi.advanceTimersByTimeAsync(1_500);
  });

  it.each([
    undefined,
    "javascript:alert(1)",
    "http://user:pass@127.0.0.1:12345/",
  ])(
    "offers session_call without an unsafe or missing Web URL (%s)",
    async (webUrl) => {
      const shell = render(webUrl === undefined ? {} : { webUrl });
      await vi.advanceTimersByTimeAsync(0);
      shell.announce("sess-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(shell.fallback.hidden).toBe(true);
      expect(shell.fallbackHint.hidden).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(shell.fallback.hidden).toBe(false);
      expect(shell.fallbackHint.hidden).toBe(false);
      expect(shell.link.hidden).toBe(true);
      expect(shell.link.href).toBe("");
      expect(shell.webUrlEl.hidden).toBe(true);
      expect(shell.webUrlEl.textContent).toBe("");
      expect(shell.status.textContent).toContain("session_call");
      shell.dispose();
      await vi.advanceTimersByTimeAsync(1_500);
    },
  );

  it("covers controller protocol guards, teardown timeout, pre-mount queuing, and srcdoc failure", async () => {
    vi.useFakeTimers();
    const errors: string[] = [];
    const statuses: string[] = [];
    let throwOnSrcdoc = false;

    const host = new FakeHost((req) => {
      if (req.method === "ui/initialize") {
        return {
          hostContext: { theme: "dark" },
          hostCapabilities: { sizeChanged: true },
        };
      }
      if (
        req.method === "tools/call" &&
        req.params.name === "session_ui_fetch"
      ) {
        return {
          structuredContent: {
            html: "<html><body>ok</body></html>",
            viewUri: "ui://app/main",
          },
        };
      }
      return new Error("unexpected outer error");
    });

    const origSetSrcdoc = (html: string) => {
      host.innerFrame.setSrcdoc(html);
    };
    const innerFrame: SessionHostInnerFrameLike = {
      get contentWindow() {
        return host.innerFrame.contentWindow;
      },
      setSrcdoc(html: string) {
        if (throwOnSrcdoc) throw new Error("srcdoc boom");
        origSetSrcdoc(html);
      },
    };

    controller = createSessionHostController({
      outerParent: host.outer,
      innerFrame,
      mountTimeoutMs: 500,
      teardownTimeoutMs: 200,
      onError: (msg) => errors.push(msg),
      onStatus: (msg) => statuses.push(msg),
    });

    await controller.start();
    const innerSrc = innerFrame.contentWindow;
    const outerSrc = host.outer;

    // Inner ui/initialize with invalid protocolVersion -> -32602 error
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "init-bad",
        method: "ui/initialize",
        params: { protocolVersion: "1999-01-01" },
      },
      innerSrc,
    );
    expect(
      host.recorded.some(
        (r) =>
          r.origin === "inner" &&
          r.message.id === "init-bad" &&
          (r.message.error as { code?: number } | undefined)?.code === -32602,
      ),
    ).toBe(true);

    // Inner tools/call before any session is mounted -> -32000 error
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "call-early",
        method: "tools/call",
        params: { name: "ping", arguments: {} },
      },
      innerSrc,
    );
    expect(
      host.recorded.some(
        (r) =>
          r.origin === "inner" &&
          r.message.id === "call-early" &&
          (r.message.error as { code?: number } | undefined)?.code === -32000,
      ),
    ).toBe(true);

    // Outer notifications before mount are queued
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { locale: "zh-CN" },
      },
      outerSrc,
    );
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { a: 1 } },
      },
      outerSrc,
    );
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { content: [{ type: "text", text: "no-session" }] },
      },
      outerSrc,
    );

    // Trigger mount failure when setSrcdoc throws
    throwOnSrcdoc = true;
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          structuredContent: { sessionId: "s-err", viewUri: "ui://app/main" },
        },
      },
      outerSrc,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(errors.length).toBeGreaterThan(0);

    // Now allow srcdoc and mount cleanly, then verify initialized replays queued notifications
    throwOnSrcdoc = false;
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          structuredContent: { sessionId: "s-ok", viewUri: "ui://app/main" },
        },
      },
      outerSrc,
    );
    await vi.advanceTimersByTimeAsync(0);
    // Inner ui/initialize with invalid protocolVersion while mounted -> -32602 error
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "init-bad",
        method: "ui/initialize",
        params: { protocolVersion: "1999-01-01" },
      },
      innerSrc,
    );
    expect(
      host.recorded.some(
        (r) =>
          r.origin === "inner" &&
          r.message.id === "init-bad" &&
          (r.message.error as { code?: number } | undefined)?.code === -32602,
      ),
    ).toBe(true);
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "init-ok",
        method: "ui/initialize",
        params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
      },
      innerSrc,
    );
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
      },
      innerSrc,
    );
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { width: 800, height: 600 },
      },
      innerSrc,
    );
    expect(statuses.some((s) => s.includes("s-ok"))).toBe(true);
    expect(
      host.recorded.some(
        (r) =>
          r.origin === "outer" &&
          r.message.method === "ui/notifications/size-changed",
      ),
    ).toBe(true);

    // Outer host-context-changed / tool-input / tool-result after mount forwards directly
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light" },
      },
      outerSrc,
    );
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { b: 2 } },
      },
      outerSrc,
    );
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { content: [{ type: "text", text: "after-mount" }] },
      },
      outerSrc,
    );

    // Outer teardown when inner does not respond times out cleanly and replies to outer
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "td-1",
        method: "ui/resource-teardown",
        params: {},
      },
      outerSrc,
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(
      host.recorded.some(
        (r) => r.origin === "outer" && r.message.id === "td-1",
      ),
    ).toBe(true);
  });

  it("covers resources/read, capability forwarding, raw business-shaped results, and unknown methods", async () => {
    vi.useFakeTimers();
    let caps: Record<string, unknown> = {};
    let outerMode: "ok" | "isError" | "plain" | "reject" = "ok";
    const host = new FakeHost((req) => {
      if (req.method === "ui/initialize") {
        return {
          hostContext: { theme: "dark" },
          hostCapabilities: caps,
        };
      }
      if (
        req.method === "tools/call" &&
        req.params.name === "session_ui_fetch"
      ) {
        return {
          structuredContent: {
            html: "<html><body>v</body></html>",
            viewUri: "ui://app/v",
          },
        };
      }
      if (
        req.method === "tools/call" &&
        req.params.name === "session_ui_read_resource"
      ) {
        if (outerMode === "isError") {
          return {
            isError: true,
            structuredContent: { error: { message: "resource denied" } },
          };
        }
        if (outerMode === "plain") {
          return { content: [{ type: "text", text: "plain" }] };
        }
        if (outerMode === "reject") {
          return new Error("read transport error");
        }
        return {
          structuredContent: {
            contents: [{ uri: "ui://app/data", text: "hello" }],
            _meta: { v: 1 },
          },
        };
      }
      if (
        req.method === "ui/update-model-context" ||
        req.method === "ui/message" ||
        req.method === "ui/open-link"
      ) {
        if (outerMode === "reject") return new Error("outer reject");
        return { ok: true };
      }
      return { ok: true };
    });

    // First run with NO capabilities enabled to test capability-denied paths + unmounted resources/read + unknown method
    controller = createSessionHostController({
      outerParent: host.outer,
      innerFrame: host.innerFrame,
    });
    await controller.start();
    const innerSrc = host.innerFrame.contentWindow;
    const outerSrc = host.outer;

    for (const [id, method, params] of [
      ["rr-unmounted", "resources/read", { uri: "ui://x" }],
      ["umc-denied", "ui/update-model-context", { content: [] }],
      ["msg-denied", "ui/message", { role: "user", content: [] }],
      ["link-denied", "ui/open-link", { url: "https://example.com" }],
      ["unknown-m", "ui/does-not-exist", {}],
    ] as const) {
      controller.handleMessage(
        { jsonrpc: "2.0", id, method, params },
        innerSrc,
      );
      expect(
        host.recorded.some(
          (r) =>
            r.origin === "inner" &&
            r.message.id === id &&
            r.message.error !== undefined,
        ),
      ).toBe(true);
    }

    // Teardown while unmounted immediately replies
    controller.handleMessage(
      { jsonrpc: "2.0", id: "td-unmounted", method: "ui/resource-teardown" },
      outerSrc,
    );
    expect(
      host.recorded.some(
        (r) => r.origin === "outer" && r.message.id === "td-unmounted",
      ),
    ).toBe(true);

    // Second run with ALL capabilities enabled
    caps = {
      updateModelContext: { text: {} },
      message: { text: {} },
      openLinks: {},
    };
    host.recorded.length = 0;
    controller = createSessionHostController({
      outerParent: host.outer,
      innerFrame: host.innerFrame,
    });
    await controller.start();

    // Mount session
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          _meta: { "io.ipab/session-view": { version: 1 } },
          structuredContent: { sessionId: "s-cap", viewUri: "ui://app/v" },
        },
      },
      outerSrc,
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => {
      expect(controller!.getState().mounted).toBe(true);
    });
    controller.handleMessage(
      {
        jsonrpc: "2.0",
        id: "init-cap",
        method: "ui/initialize",
        params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
      },
      innerSrc,
    );
    controller.handleMessage(
      { jsonrpc: "2.0", method: "ui/notifications/initialized" },
      innerSrc,
    );

    // Business-shaped fields must remain raw, never treated as old wrappers.
    for (const params of [
      {
        structuredContent: {
          sessionId: "s-cap",
          tool: "t1",
          result: { content: [{ type: "text", text: "a" }] },
        },
      },
      {
        structuredContent: {
          sessionId: "s-cap",
          tool: "t2",
          isError: true,
          result: { plainField: 42 },
        },
        content: [{ type: "text", text: "raw" }],
        _meta: { trace: "x" },
      },
      {
        structuredContent: {
          sessionId: "s-cap",
          tool: "t3",
          result: [{ type: "text", text: "arr" }],
        },
      },
      {
        sessionId: "s-cap",
        tool: "t4",
        result: { directObj: true },
      },
      {
        sessionId: "s-cap",
        tool: "t5",
        result: [{ type: "text", text: "directArr" }],
      },
    ]) {
      controller.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/tool-result", params },
        outerSrc,
      );
      expect(
        host.recorded.filter((entry) => entry.origin === "inner").at(-1)
          ?.message,
      ).toEqual({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params,
      });
    }

    // resources/read: ok, isError, plain, reject
    for (const [mode, id] of [
      ["ok", "rr-ok"],
      ["isError", "rr-err"],
      ["plain", "rr-plain"],
      ["reject", "rr-rej"],
    ] as const) {
      outerMode = mode;
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id,
          method: "resources/read",
          params: { uri: "ui://app/data" },
        },
        innerSrc,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(
        host.recorded.some((r) => r.origin === "inner" && r.message.id === id),
      ).toBe(true);
    }

    // Capability-allowed methods: success and reject
    for (const mode of ["ok", "reject"] as const) {
      outerMode = mode;
      for (const method of [
        "ui/update-model-context",
        "ui/message",
        "ui/open-link",
      ] as const) {
        const id = `${method}-${mode}`;
        controller.handleMessage(
          { jsonrpc: "2.0", id, method, params: {} },
          innerSrc,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(
          host.recorded.some(
            (r) => r.origin === "inner" && r.message.id === id,
          ),
        ).toBe(true);
      }
    }
  });
});

describe(
  "TC-09..TC-12: Dual-mode HTTP iframe mounting, automatic srcdoc fallback, and full-protocol bridge",
  { tags: ["unit"] },
  () => {
    const VALID_FRAME_URL =
      "http://127.0.0.1:62439/ui/r/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/viewer.html";
    const SECOND_FRAME_URL =
      "http://127.0.0.1:62439/ui/r/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/detail.html";

    function createDualModeHost(
      router: (request: {
        readonly id: string | number;
        readonly method: string;
        readonly params: Record<string, unknown>;
      }) => unknown,
      options?: {
        readonly manualOuterResponses?: boolean;
        readonly httpFallbackTimeoutMs?: number;
        readonly mountTimeoutMs?: number;
        readonly onFallback?: (state: SessionHostFallbackState) => void;
        readonly onError?: (msg: string) => void;
      },
    ) {
      const recorded: Recorded[] = [];
      const srcs: string[] = [];
      const srcdocs: string[] = [];
      const outerRequests: Array<{
        readonly id: string | number;
        readonly method: string;
        readonly params: Record<string, unknown>;
      }> = [];

      const innerWindow: PostMessageTargetLike = {
        postMessage(message: unknown) {
          recorded.push({
            origin: "inner",
            message: message as Record<string, unknown>,
          });
        },
      };

      const innerFrame: SessionHostInnerFrameLike = {
        contentWindow: innerWindow,
        setSrc(url: string) {
          srcs.push(url);
        },
        setSrcdoc(html: string) {
          srcdocs.push(html);
        },
      };

      const outer: PostMessageTargetLike = {
        postMessage(message: unknown) {
          const rec = message as Record<string, unknown>;
          recorded.push({ origin: "outer", message: rec });
          if (typeof rec.method !== "string" || rec.id === undefined) return;
          const req = {
            id: rec.id as string | number,
            method: rec.method,
            params: (rec.params ?? {}) as Record<string, unknown>,
          };
          outerRequests.push(req);
          if (options?.manualOuterResponses) return;
          queueMicrotask(() => {
            const result = router(req);
            if (result === undefined) return;
            if (result instanceof Error) {
              controller?.handleMessage(
                {
                  jsonrpc: "2.0",
                  id: req.id,
                  error: { code: -32000, message: result.message },
                },
                outer,
              );
              return;
            }
            controller?.handleMessage(
              { jsonrpc: "2.0", id: req.id, result },
              outer,
            );
          });
        },
      };

      controller = createSessionHostController({
        outerParent: outer,
        innerFrame,
        requestTimeoutMs: 5_000,
        teardownTimeoutMs: 200,
        ...(options?.httpFallbackTimeoutMs !== undefined
          ? { httpFallbackTimeoutMs: options.httpFallbackTimeoutMs }
          : {}),
        ...(options?.mountTimeoutMs !== undefined
          ? { mountTimeoutMs: options.mountTimeoutMs }
          : {}),
        ...(options?.onFallback ? { onFallback: options.onFallback } : {}),
        ...(options?.onError ? { onError: options.onError } : {}),
      });

      return {
        recorded,
        srcs,
        srcdocs,
        outerRequests,
        outer,
        innerWindow,
        innerFrame,
        ctrl: controller,
      };
    }

    it("TC-09: declares loopback-only SESSION_HOST_CSP, mounts HTTP iframe with zero session_ui_fetch calls, and rejects unsafe frameUrls", async () => {
      vi.useFakeTimers();

      // 1. Check SESSION_HOST_CSP and shell HTML iframe sandbox
      expect(SESSION_HOST_CSP).toEqual({
        connectDomains: [],
        resourceDomains: [],
        frameDomains: ["http://127.0.0.1:*"],
        baseUriDomains: [],
      });
      const html = renderSessionHostShellHtml();
      const iframeMatch = /<iframe\s+id="ipab-app-frame"[^>]*>/i.exec(html);
      expect(iframeMatch).not.toBeNull();
      expect(iframeMatch![0]).toContain('sandbox="allow-scripts allow-forms"');
      expect(iframeMatch![0]).not.toContain("allow-same-origin");

      // Also verify ui://ipab/session-host resource _meta.ui.csp via MCP server
      harness = await startHarness({ startupTimeoutMs: 2_000 });
      const mcpClient = await harness.connectClient({ name: "tc09" });
      const resRead = await mcpClient.readResource({ uri: SESSION_HOST_URI });
      expect(
        (resRead.contents[0]?._meta as { ui?: { csp?: unknown } } | undefined)
          ?.ui?.csp,
      ).toEqual(SESSION_HOST_CSP);

      // 2. HTTP primary path with zero session_ui_fetch calls
      let fetchCalls = 0;
      const rig = createDualModeHost((req) => {
        if (req.method === "ui/initialize") {
          return {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostContext: { theme: "dark" },
          };
        }
        if (
          req.method === "tools/call" &&
          req.params.name === "session_ui_fetch"
        ) {
          fetchCalls++;
          return rpcResult("<html>srcdoc-fallback</html>");
        }
        return {};
      });

      const startP = rig.ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      await startP;

      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { file: "a.md" } },
        },
        rig.outer,
      );
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s1",
              viewUri: "ui://app/viewer",
              frameUrl: VALID_FRAME_URL,
            },
          },
        },
        rig.outer,
      );

      expect(rig.srcs).toEqual([VALID_FRAME_URL]);
      expect(rig.srcdocs).toEqual([]);
      expect(fetchCalls).toBe(0);
      expect(rig.ctrl.getState().mounted).toBe(true);
      expect(rig.ctrl.getState().mountMode).toBe("http");

      // 3. Inner sends ui/initialize + ui/notifications/initialized within timeout
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        rig.innerWindow,
      );
      // Advance well past 2500ms -> fallback timer must have been cleared by ui/initialize
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchCalls).toBe(0);
      expect(rig.srcdocs).toEqual([]);

      rig.ctrl.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        rig.innerWindow,
      );
      const innerMethods = rig.recorded
        .filter(
          (r) => r.origin === "inner" && typeof r.message.method === "string",
        )
        .map((r) => r.message.method);
      expect(innerMethods).toContain("ui/notifications/tool-input");
      expect(innerMethods).toContain("ui/notifications/tool-result");

      // 4. Reject non-loopback or non-/ui/r/ frameUrls -> falls back to session_ui_fetch + srcdoc
      for (const [sid, badUrl] of [
        ["s-evil", "https://evil.example/a.html"],
        ["s-ctrl", "http://127.0.0.1:62439/ui/sessions/s1"],
        ["s-creds", "http://user:pass@127.0.0.1:62439/ui/r/cid/a.html"],
      ] as const) {
        const prevFetchCount = fetchCalls;
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: {
              _meta: { "io.ipab/session-view": { version: 1 } },
              structuredContent: {
                sessionId: sid,
                viewUri: "ui://app/v",
                frameUrl: badUrl,
              },
            },
          },
          rig.outer,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(rig.srcs, badUrl).not.toContain(badUrl);
        expect(fetchCalls, badUrl).toBe(prevFetchCount + 1);
      }
    });

    it("TC-10: falls back immediately on securitypolicyviolation and remembers httpFrameBlocked for subsequent mounts", async () => {
      vi.useFakeTimers();

      let fetchCalls = 0;
      const rig = createDualModeHost((req) => {
        if (req.method === "ui/initialize") {
          return {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostContext: {},
          };
        }
        if (
          req.method === "tools/call" &&
          req.params.name === "session_ui_fetch"
        ) {
          fetchCalls++;
          const args = req.params.arguments as { sessionId?: string };
          return rpcResult(`<html>srcdoc-${args.sessionId ?? ""}</html>`);
        }
        return {};
      });

      const startP = rig.ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      await startP;

      // 1. Mount s1 via HTTP iframe
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s1",
              viewUri: "ui://app/v1",
              frameUrl: VALID_FRAME_URL,
            },
          },
        },
        rig.outer,
      );
      expect(rig.srcs).toEqual([VALID_FRAME_URL]);
      expect(fetchCalls).toBe(0);

      // 2. After only 50ms (< 2500ms), CSP securitypolicyviolation fires
      await vi.advanceTimersByTimeAsync(50);
      rig.ctrl.reportCspViolation(VALID_FRAME_URL, "frame-src");
      await vi.advanceTimersByTimeAsync(0);

      expect(fetchCalls).toBe(1);
      expect(rig.srcdocs).toEqual(["<html>srcdoc-s1</html>"]);
      expect(rig.ctrl.getState().httpFrameBlocked).toBe(true);
      expect(rig.ctrl.getState().mountMode).toBe("srcdoc");

      // 3. Fallback srcdoc inner completes handshake
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: 10,
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        rig.innerWindow,
      );
      rig.ctrl.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        rig.innerWindow,
      );
      expect(rig.ctrl.getState().mounted).toBe(true);

      // 4. Subsequent mount s2 with valid frameUrl skips HTTP and goes directly to session_ui_fetch + srcdoc
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s2",
              viewUri: "ui://app/v2",
              frameUrl: SECOND_FRAME_URL,
            },
          },
        },
        rig.outer,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.srcs).toEqual([VALID_FRAME_URL, "about:blank"]); // Neutralized once, never retried HTTP for s2!
      expect(fetchCalls).toBe(2);
      expect(rig.srcdocs).toEqual([
        "<html>srcdoc-s1</html>",
        "<html>srcdoc-s2</html>",
      ]);

      // Exercise remaining reportCspViolation matching variants & srcdoc frame errors
      for (const [blockedUri, directive, expectFallback] of [
        ["", "child-src", true],
        ["", "default-src", true],
        [VALID_FRAME_URL, "other-dir", true],
        ["http://127.0.0.1:62439/other", "other-dir", true],
        ["http://localhost:62439/other", "other-dir", false],
        ["not-a-url", "other-dir", false],
        [undefined, undefined, true],
        ["https://unrelated.example/x", "img-src", false],
      ] as ReadonlyArray<
        readonly [string | undefined, string | undefined, boolean]
      >) {
        let localFetches = 0;
        const r = createDualModeHost((req) => {
          if (req.method === "ui/initialize") {
            return {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              hostContext: {},
            };
          }
          if (
            req.method === "tools/call" &&
            req.params.name === "session_ui_fetch"
          ) {
            localFetches++;
            return rpcResult("<html>fallback</html>");
          }
          return {};
        });
        const sp = r.ctrl.start();
        await vi.advanceTimersByTimeAsync(0);
        await sp;
        r.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: {
              _meta: { "io.ipab/session-view": { version: 1 } },
              structuredContent: {
                sessionId: "s-csp-var",
                viewUri: "ui://app/v",
                frameUrl: VALID_FRAME_URL,
              },
            },
          },
          r.outer,
        );
        r.ctrl.reportCspViolation(blockedUri, directive);
        await vi.advanceTimersByTimeAsync(0);
        expect(localFetches > 0).toBe(expectFallback);
        r.ctrl.dispose();
        r.ctrl.reportCspViolation(VALID_FRAME_URL, "frame-src");
        r.ctrl.reportFrameError();
      }

      // reportCspViolation when not mountingHttp is ignored; reportFrameError during srcdoc triggers degraded fallback
      const r2 = createDualModeHost((req) => {
        if (req.method === "ui/initialize") {
          return {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostContext: {},
          };
        }
        if (
          req.method === "tools/call" &&
          req.params.name === "session_ui_fetch"
        ) {
          return rpcResult("<html>srcdoc-only</html>");
        }
        return {};
      });
      const sp2 = r2.ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      await sp2;
      r2.ctrl.reportCspViolation(VALID_FRAME_URL, "frame-src");
      r2.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-srcdoc-err",
              viewUri: "ui://app/v",
            },
          },
        },
        r2.outer,
      );
      await vi.advanceTimersByTimeAsync(0);
      r2.ctrl.reportFrameError();
      expect(r2.ctrl.getState().mountMode).toBe("idle");
      r2.ctrl.dispose();

      // Also verify inline shell HTML wires window.addEventListener("securitypolicyviolation", ...)
      const html = renderSessionHostShellHtml();
      const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
      expect(scriptMatch).not.toBeNull();
      const windowListeners = new Map<string, (ev: unknown) => void>();
      const frameRemovedAttrs: string[] = [];
      const inlineFrame = {
        src: "",
        srcdoc: "",
        contentWindow: { postMessage: () => {} },
        addEventListener: () => {},
        removeAttribute(attr: string) {
          frameRemovedAttrs.push(attr);
        },
      };
      const inlineOuterCalls: Array<Record<string, unknown>> = [];
      const inlineParent = {
        postMessage(msg: unknown) {
          const rec = msg as Record<string, unknown>;
          inlineOuterCalls.push(rec);
          if (rec.method === "ui/initialize" && rec.id !== undefined) {
            queueMicrotask(() => {
              windowListeners.get("message")?.({
                source: inlineParent,
                data: {
                  jsonrpc: "2.0",
                  id: rec.id,
                  result: { hostContext: {} },
                },
              });
            });
          } else if (
            rec.method === "tools/call" &&
            (rec.params as { name?: string } | undefined)?.name ===
              "session_ui_fetch"
          ) {
            queueMicrotask(() => {
              windowListeners.get("message")?.({
                source: inlineParent,
                data: {
                  jsonrpc: "2.0",
                  id: rec.id,
                  result: {
                    structuredContent: {
                      html: "<html>inline-fallback</html>",
                      viewUri: "ui://app/v1",
                    },
                  },
                },
              });
            });
          }
        },
      };
      runInNewContext(scriptMatch![1]!, {
        URL,
        Map,
        Promise,
        setTimeout,
        clearTimeout,
        window: {
          parent: inlineParent,
          addEventListener(type: string, fn: (ev: unknown) => void) {
            windowListeners.set(type, fn);
          },
        },
        document: {
          getElementById(id: string) {
            if (id === "ipab-app-frame") return inlineFrame;
            return {
              hidden: false,
              className: "",
              textContent: "",
              href: "",
              removeAttribute: () => {},
            };
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      windowListeners.get("message")?.({
        source: inlineParent,
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-inline",
              viewUri: "ui://app/v1",
              frameUrl: VALID_FRAME_URL,
            },
          },
        },
      });
      expect(inlineFrame.src).toBe(VALID_FRAME_URL);
      expect(frameRemovedAttrs).toContain("srcdoc");

      windowListeners.get("securitypolicyviolation")?.({
        effectiveDirective: "frame-src",
        blockedURI: VALID_FRAME_URL,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(frameRemovedAttrs).toContain("src");
      expect(inlineFrame.srcdoc).toBe("<html>inline-fallback</html>");
    });

    it("TC-11: falls back at 2500ms timeout preserving pending initial messages, guards mountGeneration, and degrades on double failure", async () => {
      vi.useFakeTimers();

      const fallbacks: SessionHostFallbackState[] = [];
      const errors: string[] = [];
      let fetchShouldFail = false;

      const rig = createDualModeHost(
        (req) => {
          if (req.method === "ui/initialize") {
            return {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              hostContext: {},
            };
          }
          if (
            req.method === "tools/call" &&
            req.params.name === "session_ui_fetch"
          ) {
            if (fetchShouldFail) {
              return new Error("fetch failed");
            }
            return {
              content: [{ type: "text", text: "<html>timeout-srcdoc</html>" }],
              structuredContent: {
                html: "<html>timeout-srcdoc</html>",
                sessionId: "s1",
                viewUri: "ui://app/v1",
                webUrl: "http://127.0.0.1:62439/ui/sessions/s1?token=abc",
              },
            };
          }
          return {};
        },
        {
          httpFallbackTimeoutMs: 2_500,
          mountTimeoutMs: 10_000,
          onFallback: (fb) => fallbacks.push(fb),
          onError: (msg) => errors.push(msg),
        },
      );

      const startP = rig.ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      await startP;

      // 1. Deliver tool-input then tool-result with frameUrl + webUrl
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { path: "note.md" } },
        },
        rig.outer,
      );
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s1",
              viewUri: "ui://app/v1",
              frameUrl: VALID_FRAME_URL,
              webUrl: "http://127.0.0.1:62439/ui/sessions/s1?token=abc",
            },
          },
        },
        rig.outer,
      );
      expect(rig.srcs).toEqual([VALID_FRAME_URL]);

      // 2. At 2499ms -> still in HTTP mode, no fallback yet
      await vi.advanceTimersByTimeAsync(2_499);
      expect(rig.srcdocs).toEqual([]);
      expect(rig.ctrl.getState().mountMode).toBe("http");

      // At 2500ms -> triggers srcdoc fallback
      await vi.advanceTimersByTimeAsync(1);
      expect(rig.srcdocs).toEqual(["<html>timeout-srcdoc</html>"]);
      expect(rig.ctrl.getState().mountMode).toBe("srcdoc");

      // 3. srcdoc inner initializes -> pendingToolInput & pendingToolResult replayed once in order
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        rig.innerWindow,
      );
      rig.ctrl.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        rig.innerWindow,
      );

      const replayed = rig.recorded
        .filter(
          (r) =>
            r.origin === "inner" &&
            (r.message.method === "ui/notifications/tool-input" ||
              r.message.method === "ui/notifications/tool-result"),
        )
        .map((r) => r.message.method);
      expect(replayed).toEqual([
        "ui/notifications/tool-input",
        "ui/notifications/tool-result",
      ]);

      // 4. mountGeneration cross-talk guard (manual response control)
      rig.ctrl.dispose();
      const manualFallbacks: SessionHostFallbackState[] = [];
      const manual = createDualModeHost(() => undefined, {
        manualOuterResponses: true,
        httpFallbackTimeoutMs: 2_500,
        mountTimeoutMs: 10_000,
        onFallback: (fb) => manualFallbacks.push(fb),
      });
      const mStart = manual.ctrl.start();
      const initReq = manual.outerRequests.find(
        (r) => r.method === "ui/initialize",
      )!;
      manual.ctrl.handleMessage(
        { jsonrpc: "2.0", id: initReq.id, result: { hostContext: {} } },
        manual.outer,
      );
      await mStart;

      // Start G1 (HTTP) -> timeout at 2500ms -> starts slow session_ui_fetch #1
      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "g1",
              viewUri: "ui://app/g1",
              frameUrl: VALID_FRAME_URL,
            },
          },
        },
        manual.outer,
      );
      await vi.advanceTimersByTimeAsync(2_500);
      const g1FetchReq = manual.outerRequests.find(
        (r) =>
          r.method === "tools/call" && r.params.name === "session_ui_fetch",
      )!;
      expect(g1FetchReq).toBeDefined();

      // Immediately start G2 while G1's session_ui_fetch is still pending
      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "g2",
              viewUri: "ui://app/g2",
              frameUrl: SECOND_FRAME_URL,
            },
          },
        },
        manual.outer,
      );
      expect(manual.srcs).toEqual([
        VALID_FRAME_URL,
        "about:blank",
        SECOND_FRAME_URL,
      ]);
      expect(manual.ctrl.getState().sessionId).toBe("g2");

      // Now G1's slow session_ui_fetch resolves late -> MUST be ignored!
      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: g1FetchReq.id,
          result: rpcResult("<html>stale-g1</html>"),
        },
        manual.outer,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(manual.srcdocs).toEqual([]);
      expect(manual.ctrl.getState().sessionId).toBe("g2");
      expect(manual.ctrl.getState().mountMode).toBe("http");

      // 5. Double failure: HTTP times out at 2500ms, then srcdoc times out at 10000ms -> degraded fallback with webUrl
      manual.ctrl.dispose();
      fallbacks.length = 0;
      errors.length = 0;
      fetchShouldFail = false;

      const dbl = createDualModeHost(
        (req) => {
          if (req.method === "ui/initialize") {
            return {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              hostContext: {},
            };
          }
          if (
            req.method === "tools/call" &&
            req.params.name === "session_ui_fetch"
          ) {
            return {
              content: [{ type: "text", text: "<html>stuck-srcdoc</html>" }],
              structuredContent: {
                html: "<html>stuck-srcdoc</html>",
                sessionId: "s-dbl",
                viewUri: "ui://app/dbl",
                webUrl: "http://127.0.0.1:62439/ui/sessions/s-dbl?token=xyz",
              },
            };
          }
          return {};
        },
        {
          httpFallbackTimeoutMs: 2_500,
          mountTimeoutMs: 10_000,
          onFallback: (fb) => fallbacks.push(fb),
          onError: (msg) => errors.push(msg),
        },
      );
      const dblStart = dbl.ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      await dblStart;

      dbl.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-dbl",
              viewUri: "ui://app/dbl",
              frameUrl: VALID_FRAME_URL,
              webUrl: "http://127.0.0.1:62439/ui/sessions/s-dbl?token=xyz",
            },
          },
        },
        dbl.outer,
      );
      // HTTP times out at 2500ms -> srcdoc loads
      await vi.advanceTimersByTimeAsync(2_500);
      expect(dbl.srcdocs).toEqual(["<html>stuck-srcdoc</html>"]);
      expect(fallbacks.at(-1)?.degraded).toBe(false);

      // srcdoc never initializes -> 10000ms mountTimer triggers degraded fallback with webUrl
      await vi.advanceTimersByTimeAsync(10_000);
      expect(dbl.ctrl.getState().mounted).toBe(false);
      expect(errors.length).toBeGreaterThan(0);
      expect(fallbacks.at(-1)).toEqual({
        visible: true,
        webUrl: "http://127.0.0.1:62439/ui/sessions/s-dbl?token=xyz",
        degraded: true,
      });
    });

    it("TC-12: bridges full bidirectional MCP postMessage protocol identically in HTTP primary and srcdoc fallback modes", async () => {
      vi.useFakeTimers();

      for (const mode of ["http", "srcdoc"] as const) {
        const rig = createDualModeHost((req) => {
          if (req.method === "ui/initialize") {
            return {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              hostContext: { theme: "light" },
              hostCapabilities: {
                message: {},
                updateModelContext: {},
                openLinks: {},
                sizeChanged: {},
              },
            };
          }
          if (req.method === "tools/call") {
            const toolName = req.params.name;
            if (toolName === "session_ui_fetch") {
              return rpcResult("<html>srcdoc-mode</html>");
            }
            if (toolName === "session_ui_call") {
              return {
                content: [{ type: "text", text: "tool-ok" }],
                structuredContent: { echoed: req.params.arguments },
              };
            }
            if (toolName === "session_ui_read_resource") {
              return {
                content: [{ type: "text", text: "ok" }],
                structuredContent: {
                  contents: [
                    {
                      uri: "ui://app/data.json",
                      mimeType: "application/json",
                      text: '{"v":1}',
                    },
                  ],
                },
              };
            }
            if (toolName === "session_ui_wait") {
              return undefined;
            }
          }
          if (req.method === "ui/update-model-context")
            return { updated: true };
          if (req.method === "ui/message") return { sent: true };
          if (req.method === "ui/open-link") return { opened: true };
          return {};
        });

        const startP = rig.ctrl.start();
        await vi.advanceTimersByTimeAsync(0);
        await startP;

        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: {
              _meta: { "io.ipab/session-view": { version: 1 } },
              structuredContent: {
                sessionId: `sess-${mode}`,
                viewUri: "ui://app/main",
                ...(mode === "http" ? { frameUrl: VALID_FRAME_URL } : {}),
              },
            },
          },
          rig.outer,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(rig.ctrl.getState().mountMode).toBe(mode);

        // Inner handshake
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            id: "init",
            method: "ui/initialize",
            params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
          },
          rig.innerWindow,
        );
        rig.ctrl.handleMessage(
          { jsonrpc: "2.0", method: "ui/notifications/initialized" },
          rig.innerWindow,
        );

        // 1. tools/call -> session_ui_call & resources/read -> session_ui_read_resource
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            id: "c1",
            method: "tools/call",
            params: { name: "save_note", arguments: { body: "hi" } },
          },
          rig.innerWindow,
        );
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            id: "r1",
            method: "resources/read",
            params: { uri: "ui://app/data.json" },
          },
          rig.innerWindow,
        );
        // 2. ui/update-model-context, ui/message, ui/open-link
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            id: "ctx1",
            method: "ui/update-model-context",
            params: { content: [{ type: "text", text: "ctx" }] },
          },
          rig.innerWindow,
        );
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            id: "msg1",
            method: "ui/message",
            params: { role: "user", content: [{ type: "text", text: "go" }] },
          },
          rig.innerWindow,
        );
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            id: "lnk1",
            method: "ui/open-link",
            params: { url: "https://example.com" },
          },
          rig.innerWindow,
        );
        // 3. ui/notifications/size-changed
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/size-changed",
            params: { width: 800, height: 600 },
          },
          rig.innerWindow,
        );
        // 4. Outer host-context-changed -> updates hostContext & forwards to inner
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/host-context-changed",
            params: { theme: "dark", styles: { fontSize: "14px" } },
          },
          rig.outer,
        );

        await vi.advanceTimersByTimeAsync(0);

        // Verify outer calls & inner replies
        expect(
          rig.outerRequests.some(
            (r) =>
              r.method === "tools/call" &&
              r.params.name === "session_ui_call" &&
              (r.params.arguments as { tool?: string }).tool === "save_note",
          ),
          mode,
        ).toBe(true);
        expect(
          rig.outerRequests.some(
            (r) =>
              r.method === "tools/call" &&
              r.params.name === "session_ui_read_resource" &&
              (r.params.arguments as { uri?: string }).uri ===
                "ui://app/data.json",
          ),
          mode,
        ).toBe(true);

        const innerReply = (id: string) =>
          rig.recorded.find((r) => r.origin === "inner" && r.message.id === id)
            ?.message.result;

        expect(innerReply("c1"), mode).toMatchObject({
          structuredContent: {
            echoed: {
              sessionId: `sess-${mode}`,
              tool: "save_note",
              arguments: { body: "hi" },
            },
          },
        });
        expect(innerReply("r1"), mode).toEqual({
          contents: [
            {
              uri: "ui://app/data.json",
              mimeType: "application/json",
              text: '{"v":1}',
            },
          ],
        });
        expect(innerReply("ctx1"), mode).toEqual({ updated: true });
        expect(innerReply("msg1"), mode).toEqual({ sent: true });
        expect(innerReply("lnk1"), mode).toEqual({ opened: true });

        expect(
          rig.recorded.some(
            (r) =>
              r.origin === "outer" &&
              r.message.method === "ui/notifications/size-changed",
          ),
          mode,
        ).toBe(true);
        expect(rig.ctrl.getState().hostContext, mode).toMatchObject({
          theme: "dark",
          styles: { fontSize: "14px" },
        });
        expect(
          rig.recorded.some(
            (r) =>
              r.origin === "inner" &&
              r.message.method === "ui/notifications/host-context-changed",
          ),
          mode,
        ).toBe(true);

        // 5. Outer ui/resource-teardown -> forwards to inner, inner acks -> outer gets {}
        rig.ctrl.handleMessage(
          {
            jsonrpc: "2.0",
            id: "td-outer",
            method: "ui/resource-teardown",
            params: {},
          },
          rig.outer,
        );
        const innerTd = rig.recorded.find(
          (r) =>
            r.origin === "inner" && r.message.method === "ui/resource-teardown",
        );
        expect(innerTd, mode).toBeDefined();

        rig.ctrl.handleMessage(
          { jsonrpc: "2.0", id: innerTd!.message.id, result: {} },
          rig.innerWindow,
        );
        expect(
          rig.recorded.some(
            (r) =>
              r.origin === "outer" &&
              r.message.id === "td-outer" &&
              r.message.result !== undefined,
          ),
          mode,
        ).toBe(true);
      }
    });

    it("regression: neutralizes dying HTTP iframe on fallback and ignores late ui/initialize while session_ui_fetch is in flight", async () => {
      vi.useFakeTimers();

      const manual = createDualModeHost(() => undefined, {
        manualOuterResponses: true,
        httpFallbackTimeoutMs: 2_500,
      });

      const startP = manual.ctrl.start();
      const initReq = manual.outerRequests.find(
        (r) => r.method === "ui/initialize",
      )!;
      manual.ctrl.handleMessage(
        { jsonrpc: "2.0", id: initReq.id, result: { hostContext: {} } },
        manual.outer,
      );
      await startP;

      // Queue initial tool-input and tool-result with frameUrl
      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { doc: "important" } },
        },
        manual.outer,
      );
      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-stale",
              viewUri: "ui://app/v1",
              frameUrl: VALID_FRAME_URL,
            },
          },
        },
        manual.outer,
      );
      expect(manual.srcs).toEqual([VALID_FRAME_URL]);

      // Timeout triggers fallback -> immediately neutralizes dying HTTP iframe with about:blank BEFORE session_ui_fetch resolves
      await vi.advanceTimersByTimeAsync(2_500);
      expect(manual.srcs).toEqual([VALID_FRAME_URL, "about:blank"]);
      expect(manual.ctrl.getState().mounted).toBe(false);

      const fetchReq = manual.outerRequests.find(
        (r) =>
          r.method === "tools/call" && r.params.name === "session_ui_fetch",
      )!;
      expect(fetchReq).toBeDefined();

      // Late handshake from the dying HTTP iframe arrives while session_ui_fetch is still pending -> MUST be ignored
      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: "late-http-init",
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        manual.innerWindow,
      );
      manual.ctrl.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        manual.innerWindow,
      );

      expect(
        manual.recorded.some(
          (r) => r.origin === "inner" && r.message.id === "late-http-init",
        ),
      ).toBe(false);
      expect(
        manual.recorded.some(
          (r) =>
            r.origin === "inner" &&
            (r.message.method === "ui/notifications/tool-input" ||
              r.message.method === "ui/notifications/tool-result"),
        ),
      ).toBe(false);

      // Now session_ui_fetch resolves and the real srcdoc iframe initializes -> pending messages replay cleanly once!
      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: fetchReq.id,
          result: rpcResult("<html>real-srcdoc</html>"),
        },
        manual.outer,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(manual.srcdocs).toEqual(["<html>real-srcdoc</html>"]);
      expect(manual.ctrl.getState().mounted).toBe(true);

      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: "real-srcdoc-init",
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        manual.innerWindow,
      );
      manual.ctrl.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        manual.innerWindow,
      );

      expect(
        manual.recorded.some(
          (r) =>
            r.origin === "inner" &&
            r.message.id === "real-srcdoc-init" &&
            r.message.result !== undefined,
        ),
      ).toBe(true);
      const replayed = manual.recorded
        .filter(
          (r) =>
            r.origin === "inner" &&
            (r.message.method === "ui/notifications/tool-input" ||
              r.message.method === "ui/notifications/tool-result"),
        )
        .map((r) => r.message.method);
      expect(replayed).toEqual([
        "ui/notifications/tool-input",
        "ui/notifications/tool-result",
      ]);
    });

    it("regression: refreshes stale frameUrl via session_ui_fetch after session switch, upgrades missing frameUrl, ignores idle-neutralization errors, and recovers via retry/Reload", async () => {
      vi.useFakeTimers();

      const STALE_FRAME_URL = `${VALID_FRAME_URL}?viewGrant=expired-grant`;
      const FRESH_FRAME_URL = `${VALID_FRAME_URL}?viewGrant=fresh-grant`;
      const errors: string[] = [];
      const fallbacks: SessionHostFallbackState[] = [];

      const rig = createDualModeHost(
        (req) => {
          if (req.method === "ui/initialize") {
            return {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              hostContext: {},
            };
          }
          if (
            req.method === "tools/call" &&
            req.params.name === "session_ui_fetch"
          ) {
            return {
              content: [
                {
                  type: "text",
                  text: '<html><script type="module" src="./assets/index.js"></script></html>',
                },
              ],
              structuredContent: {
                html: '<html><script type="module" src="./assets/index.js"></script></html>',
                sessionId: "s-switch",
                viewUri: "ui://wiki/view",
                webUrl: "http://127.0.0.1:62439/ui/sessions/s-switch",
                frameUrl: FRESH_FRAME_URL,
              },
            };
          }
          return {};
        },
        {
          // Exercise default 8000ms httpFallbackTimeoutMs (no override).
          mountTimeoutMs: 10_000,
          onError: (msg) => errors.push(msg),
          onFallback: (fb) => fallbacks.push(fb),
        },
      );

      // retry() before any target is a safe no-op.
      rig.ctrl.retry();
      expect(rig.srcs).toEqual([]);

      const startP = rig.ctrl.start();
      await vi.advanceTimersByTimeAsync(0);
      await startP;

      // 1. Replay historical tool-result carrying a stale viewGrant frameUrl.
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-switch",
              viewUri: "ui://wiki/view",
              frameUrl: STALE_FRAME_URL,
              webUrl: "http://127.0.0.1:62439/ui/sessions/s-switch",
            },
          },
        },
        rig.outer,
      );
      expect(rig.srcs).toEqual([STALE_FRAME_URL]);

      // Default HTTP timeout is 8000ms (must NOT prematurely fall back at 2500ms or 7999ms).
      await vi.advanceTimersByTimeAsync(7_999);
      expect(rig.srcs).toEqual([STALE_FRAME_URL]);
      expect(rig.srcdocs).toEqual([]);

      // At 8000ms -> neutralizes stale HTTP iframe, fetches refreshed frameUrl, and mounts it over HTTP (NOT srcdoc).
      await vi.advanceTimersByTimeAsync(1);
      expect(rig.srcs).toEqual([
        STALE_FRAME_URL,
        "about:blank",
        FRESH_FRAME_URL,
      ]);
      expect(rig.srcdocs).toEqual([]);
      expect(rig.ctrl.getState().mountMode).toBe("http");

      // Refreshed HTTP frame initializes cleanly with zero error state.
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: "fresh-init",
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        rig.innerWindow,
      );
      rig.ctrl.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        rig.innerWindow,
      );
      expect(errors).toEqual([]);
      expect(fallbacks.at(-1)?.degraded).toBe(false);

      // 2. Initial mount without frameUrl automatically upgrades to HTTP using session_ui_fetch frameUrl.
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-no-frame",
              viewUri: "ui://wiki/view",
            },
          },
        },
        rig.outer,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.srcs.at(-1)).toBe(FRESH_FRAME_URL);
      expect(rig.ctrl.getState().mountMode).toBe("http");

      // 3. Transient iframe error retries once over HTTP even when session_ui_fetch returns the same frameUrl;
      //    a second timeout does NOT loop infinitely and falls back to srcdoc -> degraded, then retry() recovers.
      rig.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-transient",
              viewUri: "ui://wiki/view",
              frameUrl: FRESH_FRAME_URL,
            },
          },
        },
        rig.outer,
      );
      expect(rig.srcs.at(-1)).toBe(FRESH_FRAME_URL);
      rig.ctrl.reportFrameError();
      await vi.advanceTimersByTimeAsync(0);
      // Retried over HTTP after transient error (about:blank -> FRESH_FRAME_URL).
      expect(rig.srcs.slice(-2)).toEqual(["about:blank", FRESH_FRAME_URL]);
      expect(rig.srcdocs).toEqual([]);

      // If the single automatic HTTP retry also times out, fall back to srcdoc (bounded, no loop).
      await vi.advanceTimersByTimeAsync(8_000);
      expect(rig.srcdocs).toHaveLength(1);
      expect(rig.ctrl.getState().mountMode).toBe("srcdoc");

      // Srcdoc times out -> degraded state; manual retry() fetches fresh frameUrl and recovers over HTTP.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fallbacks.at(-1)?.degraded).toBe(true);
      expect(errors.length).toBeGreaterThan(0);

      rig.ctrl.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.srcs.at(-1)).toBe(FRESH_FRAME_URL);
      expect(rig.ctrl.getState().mountMode).toBe("http");
      rig.ctrl.dispose();

      // 4. Stale iframe error arriving while about:blank neutralization / session_ui_fetch is in flight is ignored.
      const manualErrors: string[] = [];
      const manual = createDualModeHost(() => undefined, {
        manualOuterResponses: true,
        httpFallbackTimeoutMs: 2_500,
        onError: (msg) => manualErrors.push(msg),
      });
      const mStart = manual.ctrl.start();
      const mInit = manual.recorded.find(
        (r) => r.origin === "outer" && r.message.method === "ui/initialize",
      )!.message;
      manual.ctrl.handleMessage(
        { jsonrpc: "2.0", id: mInit.id, result: { hostContext: {} } },
        manual.outer,
      );
      await mStart;

      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-race",
              viewUri: "ui://wiki/view",
              frameUrl: STALE_FRAME_URL,
            },
          },
        },
        manual.outer,
      );
      // Timeout enters idle fetch state (about:blank sent, session_ui_fetch still in flight).
      await vi.advanceTimersByTimeAsync(2_500);
      expect(manual.ctrl.getState().mountMode).toBe("idle");
      expect(manual.ctrl.getState().mounted).toBe(false);

      // Delayed iframe error from old HTTP navigation must be ignored, not degrade the view.
      manual.ctrl.reportFrameError();
      expect(manualErrors).toEqual([]);

      const mFetch = manual.recorded.find(
        (r) =>
          r.origin === "outer" &&
          r.message.method === "tools/call" &&
          (r.message.params as { name?: string } | undefined)?.name ===
            "session_ui_fetch",
      )!.message;
      manual.ctrl.handleMessage(
        {
          jsonrpc: "2.0",
          id: mFetch.id,
          result: {
            structuredContent: {
              html: "<html>wiki</html>",
              sessionId: "s-race",
              viewUri: "ui://wiki/view",
              frameUrl: FRESH_FRAME_URL,
            },
          },
        },
        manual.outer,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(manual.srcs.at(-1)).toBe(FRESH_FRAME_URL);
      expect(manual.ctrl.getState().mountMode).toBe("http");
      expect(manualErrors).toEqual([]);
      manual.ctrl.dispose();

      // 5. Inline rendered HTML shell: stale frameUrl refresh + Reload button recovery.
      const shellHtml = renderSessionHostShellHtml();
      expect(shellHtml).toContain('id="ipab-shell-reload"');
      const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(shellHtml);
      expect(scriptMatch).not.toBeNull();

      const winListeners = new Map<string, (ev: unknown) => void>();
      const frameListeners = new Map<string, () => void>();
      const reloadListeners = new Map<string, () => void>();
      const inlineSrcs: string[] = [];
      let fetchMode: "fresh-http" | "srcdoc-only" = "fresh-http";
      const inlineInner = { postMessage: vi.fn() };
      const inlineFrame = {
        contentWindow: inlineInner,
        srcdoc: "",
        set src(url: string) {
          inlineSrcs.push(url);
        },
        get src() {
          return inlineSrcs.at(-1) ?? "";
        },
        addEventListener(type: string, fn: () => void) {
          frameListeners.set(type, fn);
        },
        removeAttribute: vi.fn(),
      };
      const reloadBtn = {
        hidden: true,
        addEventListener(type: string, fn: () => void) {
          reloadListeners.set(type, fn);
        },
      };
      const statusEl = { className: "", textContent: "" };
      const fallbackEl = { hidden: true };
      const fallbackHint = { hidden: true };
      const webLink = { hidden: true, href: "", removeAttribute: vi.fn() };
      const webUrlEl = { hidden: true, textContent: "" };
      const inlineElements: Record<string, unknown> = {
        "ipab-app-frame": inlineFrame,
        "ipab-shell-status": statusEl,
        "ipab-shell-fallback": fallbackEl,
        "ipab-shell-fallback-hint": fallbackHint,
        "ipab-shell-reload": reloadBtn,
        "ipab-shell-web": webLink,
        "ipab-shell-web-url": webUrlEl,
      };
      const inlineParent = {
        postMessage(msg: unknown) {
          const rec = msg as Record<string, unknown>;
          if (rec.method === "ui/initialize" && rec.id !== undefined) {
            queueMicrotask(() => {
              winListeners.get("message")?.({
                source: inlineParent,
                data: {
                  jsonrpc: "2.0",
                  id: rec.id,
                  result: { hostContext: {} },
                },
              });
            });
          } else if (
            rec.method === "tools/call" &&
            (rec.params as { name?: string } | undefined)?.name ===
              "session_ui_fetch"
          ) {
            queueMicrotask(() => {
              winListeners.get("message")?.({
                source: inlineParent,
                data: {
                  jsonrpc: "2.0",
                  id: rec.id,
                  result: {
                    structuredContent: {
                      html: "<html>wiki</html>",
                      viewUri: "ui://wiki/view",
                      webUrl: "http://127.0.0.1:62439/ui/sessions/s-inline",
                      ...(fetchMode === "fresh-http"
                        ? { frameUrl: FRESH_FRAME_URL }
                        : {}),
                    },
                  },
                },
              });
            });
          }
        },
      };
      runInNewContext(scriptMatch![1]!, {
        URL,
        Map,
        Promise,
        setTimeout,
        clearTimeout,
        window: {
          parent: inlineParent,
          addEventListener(type: string, fn: (ev: unknown) => void) {
            winListeners.set(type, fn);
          },
        },
        document: {
          getElementById(id: string) {
            return inlineElements[id];
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      // Stale frameUrl times out at 8000ms -> fetches fresh frameUrl and mounts it over HTTP.
      winListeners.get("message")?.({
        source: inlineParent,
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId: "s-inline",
              viewUri: "ui://wiki/view",
              frameUrl: STALE_FRAME_URL,
            },
          },
        },
      });
      expect(inlineSrcs).toEqual([STALE_FRAME_URL]);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(inlineSrcs).toEqual([
        STALE_FRAME_URL,
        "about:blank",
        FRESH_FRAME_URL,
      ]);

      // Force fallback to srcdoc + timeout to verify Reload button visibility and recovery.
      fetchMode = "srcdoc-only";
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(statusEl.textContent).toContain("Embedded App UI is unavailable");
      expect(reloadBtn.hidden).toBe(false);

      // Clicking Reload fetches fresh frameUrl, remounts HTTP, and hides Reload once initialized.
      fetchMode = "fresh-http";
      reloadListeners.get("click")?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(inlineSrcs.at(-1)).toBe(FRESH_FRAME_URL);
      winListeners.get("message")?.({
        source: inlineInner,
        data: {
          jsonrpc: "2.0",
          id: "inline-reload-init",
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
      });
      winListeners.get("message")?.({
        source: inlineInner,
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/initialized",
        },
      });
      expect(reloadBtn.hidden).toBe(true);
      expect(fallbackEl.hidden).toBe(true);
      expect(statusEl.textContent).toBe("");
    });
  },
);

describe(
  "embeddedViews capability propagation in controller and inline HTML shell",
  { tags: ["unit"] },
  () => {
    it.each([
      {
        label: "outer host sets embeddedViews: false",
        outerCaps: { embeddedViews: false },
        expected: { srcdoc: false },
      },
      {
        label: "outer host sets embeddedViews: { srcdoc: false }",
        outerCaps: { embeddedViews: { srcdoc: false } },
        expected: { srcdoc: false },
      },
      {
        label: "outer host omits embeddedViews",
        outerCaps: {},
        expected: { srcdoc: true, nestedLevel: 2 },
      },
      {
        label: "outer host sets embeddedViews: { srcdoc: true }",
        outerCaps: { embeddedViews: { srcdoc: true } },
        expected: { srcdoc: true, nestedLevel: 2 },
      },
      {
        label: "outer host omits hostCapabilities entirely",
        outerCaps: undefined,
        expected: { srcdoc: true, nestedLevel: 2 },
      },
    ])(
      "propagates $expected when $label (TS controller + inline HTML shell)",
      async ({ outerCaps, expected }) => {
        // 1. TS controller
        const host = create((request) => {
          if (request.method === "ui/initialize") {
            return {
              protocolVersion: MCP_APPS_PROTOCOL_VERSION,
              hostContext: {},
              ...(outerCaps !== undefined
                ? { hostCapabilities: outerCaps }
                : {}),
            };
          }
          return {};
        });
        await controller!.start();
        controller!.handleMessage(
          {
            jsonrpc: "2.0",
            id: "inner-init",
            method: "ui/initialize",
            params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
          },
          host.innerFrame.contentWindow,
        );
        expect(host.resultFor("inner-init").hostCapabilities).toMatchObject({
          embeddedViews: expected,
        });
        controller!.dispose();
        controller = undefined;

        // 2. Inline HTML shell script
        const listeners = new Map<
          string,
          (event: { data?: unknown; source?: unknown }) => void
        >();
        const innerPosted: Array<Record<string, unknown>> = [];
        const innerWin = {
          postMessage: (msg: unknown) => {
            innerPosted.push(msg as Record<string, unknown>);
          },
        };
        const frame = {
          contentWindow: innerWin,
          addEventListener: vi.fn(),
          srcdoc: "",
        };
        const elements: Record<string, unknown> = {
          "ipab-app-frame": frame,
          "ipab-shell-status": { className: "", textContent: "" },
          "ipab-shell-fallback": { hidden: true },
          "ipab-shell-fallback-hint": { hidden: true },
          "ipab-shell-web": {
            hidden: true,
            href: "",
            removeAttribute: vi.fn(),
          },
          "ipab-shell-web-url": { hidden: true, textContent: "" },
        };
        const dispatch = (data: unknown, source: unknown) =>
          listeners.get("message")?.({ data, source });
        const parent = {
          postMessage: (request: { id?: number; method?: string }) => {
            if (
              request.method === "ui/initialize" &&
              request.id !== undefined
            ) {
              void Promise.resolve().then(() =>
                dispatch(
                  {
                    jsonrpc: "2.0",
                    id: request.id,
                    result: {
                      protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                      hostContext: {},
                      ...(outerCaps !== undefined
                        ? { hostCapabilities: outerCaps }
                        : {}),
                    },
                  },
                  parent,
                ),
              );
            }
          },
        };
        const html = renderSessionHostShellHtml();
        const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
        expect(script).toBeTruthy();
        runInNewContext(script!, {
          window: {
            parent,
            addEventListener: (
              name: string,
              handler: (event: { data?: unknown; source?: unknown }) => void,
            ) => listeners.set(name, handler),
          },
          document: { getElementById: (id: string) => elements[id] },
          URL,
          setTimeout,
          clearTimeout,
        });
        await Promise.resolve();
        await Promise.resolve();
        dispatch(
          {
            jsonrpc: "2.0",
            id: "shell-inner-init",
            method: "ui/initialize",
            params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
          },
          innerWin,
        );
        const reply = innerPosted.find((m) => m.id === "shell-inner-init");
        expect(reply?.result).toMatchObject({
          hostCapabilities: {
            embeddedViews: expected,
          },
        });
      },
    );
  },
);
