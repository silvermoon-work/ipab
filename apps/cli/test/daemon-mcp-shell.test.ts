import { afterEach, describe, expect, it } from "vitest";
import {
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  SESSION_HOST_CSP,
  SESSION_HOST_URI,
  createSessionHostController,
  renderSessionHostShellHtml,
  type PostMessageTargetLike,
  type SessionHostController,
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
      for (const name of ["session_ui_fetch", "session_ui_call"] as const) {
        const tool = tools.tools.find((entry) => entry.name === name);
        expect(tool, name).toBeDefined();
        const meta = tool!._meta as { ui?: { visibility?: string[] } };
        expect(meta.ui?.visibility, name).toEqual(["app"]);
      }

      // All CSP lists are empty, so the frame can never reach the network.
      for (const value of Object.values(SESSION_HOST_CSP)) {
        expect(value).toEqual([]);
      }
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
    it("replies to inner ui/initialize, translates tools/call to session_call and forwards UI notifications", async () => {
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
        { jsonrpc: "2.0", id: 100, method: "ui/initialize", params: {} },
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
          params: { sessionId: "sess-1", viewUri: "ui://fake/view" },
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
        params: { sessionId: "sess-A" },
      },
      first.outer,
    );
    secondController.handleMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { sessionId: "sess-B" },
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
            params: { sessionId, viewUri },
          },
          host.outer,
        );
      };

      announce("sess-1", "ui://fake/view");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(host.srcdocs).toHaveLength(1);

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
    it("degrades losslessly when srcdoc is blocked, while MCP session_call and webUrl still work", async () => {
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
          params: { sessionId: structured.sessionId },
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
  },
);
