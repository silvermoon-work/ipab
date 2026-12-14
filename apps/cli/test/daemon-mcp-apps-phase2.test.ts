import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolResultSchema,
  type CallToolResult,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  UI_RPC_HEADER_NAME,
  UI_SESSION_COOKIE_NAME,
} from "../src/daemon-browser-host.js";
import type { JsonRpcMessage } from "@ipab/app-sdk";
import type { KernelChannelEndpoint } from "@ipab/app-sdk/protocol";
import {
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  SESSION_HOST_CSP,
  createSessionHostController,
  renderSessionHostShellHtml,
  type PostMessageTargetLike,
  type SessionHostController,
  type SessionHostFallbackState,
  type SessionHostInnerFrameLike,
} from "../src/daemon-mcp-shell.js";
import {
  createKernelChannelTransport,
  defaultCreateDownstreamClientFromChannel,
  type DownstreamMcpClient,
} from "../src/daemon-session-registry.js";
import { app as makeAppBundle } from "./helpers.js";
import {
  FAKE_APP_CID,
  FAKE_BUNDLE_CID,
  FakeDownstreamApp,
  fakeManagedApp,
  installFakeSessionBackend,
  startHarness,
  type ControllableManagedApp,
  type Harness,
} from "./daemon-mcp-harness.js";

const APP_SDK_URL = new URL(
  `file:///${fileURLToPath(new URL("../../../packages/app-sdk/dist/index.js", import.meta.url)).replace(/\\/g, "/")}`,
).href;
const MCP_APPS_SDK_URL = new URL(
  `file:///${fileURLToPath(new URL("../../../packages/mcp-apps-sdk/dist/index.js", import.meta.url)).replace(/\\/g, "/")}`,
).href;
const ZOD_URL = new URL(
  `file:///${fileURLToPath(new URL("../node_modules/zod/index.js", import.meta.url)).replace(/\\/g, "/")}`,
).href;
const OPEN_SDK_URL = new URL(
  "../../../packages/open-sdk/dist/index.js",
  import.meta.url,
).href;
const OPEN_MCP_URL = new URL(
  "../../../packages/open-sdk/dist/mcp-apps/index.js",
  import.meta.url,
).href;
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const image = {
  type: "image" as const,
  data: PNG,
  mimeType: "image/png",
  annotations: { audience: ["user" as const], priority: 0.5 },
  _meta: { "example/image": "original" },
};

function createNativeImageAppSource(): string {
  return `
(async () => {
  const { getAppContext } = await import(${JSON.stringify(APP_SDK_URL)});
  const { createIpabChannelTransport } = await import(${JSON.stringify(MCP_APPS_SDK_URL)});
  const { defineEditor, defineViewer, createOpenSession, ImageContentSchema } = await import(${JSON.stringify(OPEN_SDK_URL)});
  const { createEditorMcpServer, createViewerMcpServer } = await import(${JSON.stringify(OPEN_MCP_URL)});
  const { z } = await import(${JSON.stringify(ZOD_URL)});
  const ctx = getAppContext();
  const viewer = process.argv.includes("viewer");
  const input = z.object({ image: ImageContentSchema, title: z.string() }).strict();
  const result = (image, isError = false) => ({
    content: [
      { type: "text", text: "Preview", annotations: { audience: ["assistant"] } },
      image,
      { type: "text", text: "End", _meta: { "example/block": 1 } },
    ],
    structuredContent: { model: "business-only", meta: {}, result: { content: "ordinary" }, sessionId: "not-routing" },
    _meta: { "example/result": { trace: 1 } },
    isError,
  });
  const modelSchema = z.object({ title: z.string(), privateSentinel: z.string() }).strict();
  const type = { contentType: "application/json" };
  const { encodeSchema } = await import(${JSON.stringify(new URL("../../../packages/bundle/dist/data.js", import.meta.url).href)});
  const typeCid = (await encodeSchema(type)).cid.toString();
  const base = {
    name: viewer ? "image-viewer" : "image-editor", version: "1",
    model: modelSchema,
    codecs: [{
      type, load: () => ({ title: "initial", privateSentinel: "PRIVATE-NATIVE-IMAGE-SENTINEL" }),
      save: () => ({}),
    }],
    queries: {
      inspect_image: { description: "Return the input image", input, viewUri: "ui://native-image/main", execute: (_model, args) => result(args.image, args.title === "native-error") },
      snapshot_identity: {
        description: "Read authoritative snapshot provenance", input: z.object({}).strict(),
        execute: (model, _input, query) => ({
          content: [], structuredContent: { sessionId: query.sessionId, revision: query.revision, title: model.title },
        }),
      },
    },
    views: [{ name: "image", resourceUri: "ui://native-image/main", entry: "resources/mcp/image.html" }],
  };
  const definition = viewer ? defineViewer(base) : defineEditor({
    ...base,
    operators: {
      annotate_image: { description: "Annotate image", input, apply: (prev, args) => ({ model: { ...prev, title: args.title }, result: result(args.image, args.title === "native-error") }) },
      reserved_result: { description: "Must not commit", input, apply: (prev, args) => ({ model: { ...prev, title: "SPOOFED" }, result: { ...result(args.image), _meta: { "io.ipab/session-call": { version: 1 } } } }) },
    },
  });
  const channel = await ctx.openChannel("ipab.mcp");
  const session = await createOpenSession({
    editor: definition, bundleCid: ctx.appCid,
    sessionId: channel.sessionId,
    storage: {
      open: async (cid) => ({
        cid, typeCid, type,
        manifest: { title: "Native image fixture", description: "", entry: "entry.json", type: "type.json" },
        files: ["entry.json"], readFile: async () => ReadableStream.from([]),
      }),
      save: async () => ctx.appCid, submit: async () => {},
    },
  });
  const server = (viewer ? createViewerMcpServer : createEditorMcpServer)(definition, session, {
    readAppAsset: async () => new TextEncoder().encode("<html><body>Native image fixture</body></html>"),
  });
  server.registerTool("layer1_reserved", {
    description: "Test a non-Layer2 metadata collision", inputSchema: { key: z.enum(["io.ipab/session-call", "io.ipab/session-view"]) },
  }, async ({ key }) => ({ content: [], _meta: { [key]: { version: 1, source: "author" } } }));
  await server.connect(createIpabChannelTransport(channel));
  channel.onClose(() => { void session.abort(); });
  process.on("SIGTERM", () => { void session.abort(); void server.close(); });
  await session.closed;
})().catch((error) => { console.error(error); process.exitCode = 1; });
`;
}

async function assertNativeShellForwarding(raw: CallToolResult): Promise<void> {
  for (const implementation of ["typed", "inline"] as const) {
    const forwarded: Record<string, unknown>[] = [];
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let mounts = 0;
    let mounted!: () => void;
    const mount = new Promise<void>((resolve) => {
      mounted = resolve;
    });
    let listener: ((data: unknown, source: unknown) => void) | undefined;
    let typed: SessionHostController | undefined;
    const inner = {
      postMessage: (message: unknown) =>
        forwarded.push(message as Record<string, unknown>),
    };
    const outer = {
      postMessage(message: unknown) {
        const request = message as {
          id?: number | string;
          method?: string;
          params?: { name?: string };
        };
        if (request.id === undefined) return;
        if (
          request.method === "tools/call" &&
          request.params?.name === "wait_session"
        )
          return;
        queueMicrotask(() =>
          listener?.(
            {
              jsonrpc: "2.0",
              id: request.id,
              result:
                request.method === "ui/initialize"
                  ? {
                      protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                      hostContext: {},
                      hostCapabilities: {},
                    }
                  : {
                      content: [],
                      structuredContent: {
                        html: "<html>image view</html>",
                        viewUri: "ui://native-image/main",
                      },
                    },
            },
            outer,
          ),
        );
      },
    };
    const setHtml = () => {
      mounts++;
      mounted();
    };
    if (implementation === "typed") {
      typed = createSessionHostController({
        outerParent: outer,
        innerFrame: { contentWindow: inner, setSrcdoc: setHtml },
      });
      listener = (data, source) => typed?.handleMessage(data, source);
      await typed.start();
    } else {
      const frame = {
        contentWindow: inner,
        addEventListener() {},
        set srcdoc(_value: string) {
          setHtml();
        },
      };
      const element = {
        hidden: true,
        textContent: "",
        className: "",
        href: "",
        removeAttribute() {},
      };
      const script = /<script>([\s\S]*?)<\/script>/.exec(
        renderSessionHostShellHtml(),
      )?.[1];
      if (!script) throw new Error("Missing inline shell script");
      runInNewContext(script, {
        window: {
          parent: outer,
          addEventListener(
            name: string,
            handler: (event: { data: unknown; source: unknown }) => void,
          ) {
            if (name === "message")
              listener = (data, source) => {
                handler({ data, source });
              };
          },
        },
        document: {
          getElementById: (id: string) =>
            id === "ipab-app-frame" ? frame : element,
        },
        URL,
        setTimeout(callback: () => void, delay: number) {
          const timer = setTimeout(callback, delay);
          timers.add(timer);
          return timer;
        },
        clearTimeout,
      });
      await Promise.resolve();
    }
    const notify = (params: unknown) =>
      listener?.(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params,
        },
        outer,
      );
    try {
      const business = {
        ...raw,
        structuredContent: {
          sessionId: "spoofed",
          tool: "spoofed",
          result: { model: "business", content: [] },
          viewUri: "ui://spoof/main",
        },
      };
      for (const meta of [
        { "example/result": true },
        {
          "io.ipab/session-call": {
            version: 2,
            sessionId: "spoofed",
            tool: "spoofed",
          },
        },
        { "io.ipab/session-view": { version: 2 } },
      ])
        notify({ ...business, _meta: meta });
      expect(mounts).toBe(0);
      notify(raw);
      await mount;
      expect(mounts).toBe(1);
      expect(
        forwarded.filter(
          (message) => message["method"] === "ui/notifications/tool-result",
        ),
      ).toHaveLength(0);
      listener?.(
        {
          jsonrpc: "2.0",
          id: "native-init",
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        inner,
      );
      listener?.(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        inner,
      );
      expect(forwarded.at(-1)).toMatchObject({
        method: "ui/notifications/tool-result",
        params: raw,
      });
      notify(business);
      expect(mounts).toBe(1);
      expect(forwarded.at(-1)?.["params"]).toEqual(business);
    } finally {
      typed?.dispose();
      for (const timer of timers) clearTimeout(timer);
    }
  }
}

describe(
  "native multimodal real process channel",
  { tags: ["release-e2e"] },
  () => {
    it.each(["viewer", "editor"] as const)(
      "TC-09: Host-initiated zero-port %s PNG through Daemon, UI RPC, and raw result metadata",
      async (mode) => {
        harness = await startHarness({
          startupTimeoutMs: 10_000,
          graceMs: 1_000,
        });
        const appCid = await makeAppBundle(
          harness.store,
          createNativeImageAppSource(),
        );
        const client = await harness.connectClient({
          name: "native-image-e2e",
        });
        const started = CallToolResultSchema.parse(
          await client.callTool({
            name: "session_exec",
            arguments: { app: appCid, argv: [mode] },
          }),
        );
        expect(started.isError, JSON.stringify(started)).toBeFalsy();
        const sessionId = started.structuredContent?.["sessionId"];
        if (typeof sessionId !== "string")
          throw new Error("Missing session ID");
        const snapshot = () =>
          client.callTool({
            name: "session_call",
            arguments: { sessionId, tool: "snapshot_identity", arguments: {} },
          });
        expect((await snapshot()).structuredContent).toEqual({
          sessionId,
          revision: 0,
          title: "initial",
        });
        const args = { image, title: "annotated" };
        const tools =
          mode === "viewer"
            ? ["inspect_image"]
            : ["inspect_image", "annotate_image"];
        for (const tool of tools) {
          const raw = CallToolResultSchema.parse(
            await client.callTool({
              name: "session_call",
              arguments: { sessionId, tool, arguments: args },
            }),
          );
          expect(raw.isError, JSON.stringify(raw)).toBe(false);
          expect(raw.content.map((block) => block.type)).toEqual([
            "text",
            "image",
            "text",
          ]);
          expect(raw.content[1]).toEqual(image);
          const returned = raw.content[1];
          if (returned?.type !== "image")
            throw new Error("Image block was lost");
          expect(Buffer.from(returned.data, "base64")).toEqual(
            Buffer.from(PNG, "base64"),
          );
          expect(Buffer.from(returned.data, "base64")).toHaveLength(69);
          expect(raw._meta).toEqual({
            "example/result": { trace: 1 },
            "io.ipab/session-call": { version: 1, sessionId, tool },
          });
          expect(raw.structuredContent).toEqual({
            model: "business-only",
            meta: {},
            result: { content: "ordinary" },
            sessionId: "not-routing",
          });
          expect(JSON.stringify(raw)).not.toContain(
            "PRIVATE-NATIVE-IMAGE-SENTINEL",
          );
          const ui = await client.callTool({
            name: "session_ui_call",
            arguments: { sessionId, tool, arguments: args },
          });
          expect(ui).toEqual({
            ...raw,
            _meta: { "example/result": { trace: 1 } },
          });

          const path = harness.registry.getSessionBrowserHostPath(sessionId);
          if (!path) throw new Error("Missing browser path");
          const token = new URL(path, "http://127.0.0.1").searchParams.get(
            "token",
          );
          if (!token) throw new Error("Missing browser token");
          const browser = await fetch(
            new URL(`/ui/sessions/${sessionId}/rpc`, harness.mcpEndpoint.url),
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                [UI_RPC_HEADER_NAME]: "1",
                Cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: tool, arguments: args },
              }),
            },
          );
          expect(browser.status).toBe(200);
          const rpc: unknown = await browser.json();
          expect(rpc).toMatchObject({ result: ui });
          await assertNativeShellForwarding(raw);
          const failed = CallToolResultSchema.parse(
            await client.callTool({
              name: "session_call",
              arguments: {
                sessionId,
                tool,
                arguments: { ...args, title: "native-error" },
              },
            }),
          );
          expect(failed).toEqual({ ...raw, isError: true });
          await assertNativeShellForwarding(failed);
        }
        const denied = await client.callTool({
          name: "session_call",
          arguments: { sessionId, tool: "session_state" },
        });
        expect(denied.isError).toBe(true);
        for (const key of ["io.ipab/session-call", "io.ipab/session-view"]) {
          const collision = await client.callTool({
            name: "session_call",
            arguments: {
              sessionId,
              tool: "layer1_reserved",
              arguments: { key },
            },
          });
          expect(collision.isError).toBe(true);
          expect(JSON.stringify(collision)).toContain("Reserved result");
        }
        if (mode === "editor") {
          const rejected = await client.callTool({
            name: "session_call",
            arguments: { sessionId, tool: "reserved_result", arguments: args },
          });
          expect(rejected.isError).toBe(true);
          const state = await client.callTool({
            name: "session_ui_call",
            arguments: { sessionId, tool: "session_state" },
          });
          expect(state.structuredContent).toMatchObject({
            model: { title: "annotated" },
            meta: { revision: 1 },
          });
        }
        expect((await snapshot()).structuredContent).toEqual({
          sessionId,
          revision: mode === "viewer" ? 0 : 1,
          title: mode === "viewer" ? "initial" : "annotated",
        });
        const inspected = await harness.registry.inspectSession(sessionId);
        expect(inspected.session.mcpUrl).toBeNull();
        await harness.registry.closeSession({ sessionId, save: false });
      },
      30_000,
    );
  },
);

let harness: Harness | undefined;
let controller: SessionHostController | undefined;

afterEach(async () => {
  controller?.dispose();
  controller = undefined;
  await harness?.close();
  harness = undefined;
});

async function until(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Condition not met before deadline.");
}

function createInMemoryChannelPair(name = "ipab.mcp"): {
  readonly serverSide: KernelChannelEndpoint;
  readonly clientSide: KernelChannelEndpoint;
} {
  let closed = false;
  const serverMsg = new Set<(m: JsonRpcMessage) => void>();
  const clientMsg = new Set<(m: JsonRpcMessage) => void>();
  const serverClose = new Set<(r?: string) => void>();
  const clientClose = new Set<(r?: string) => void>();

  const closeBoth = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const fn of [...serverClose]) fn(reason);
    for (const fn of [...clientClose]) fn(reason);
    serverMsg.clear();
    clientMsg.clear();
    serverClose.clear();
    clientClose.clear();
  };

  const makeSide = (
    myMsg: Set<(m: JsonRpcMessage) => void>,
    peerMsg: Set<(m: JsonRpcMessage) => void>,
    myClose: Set<(r?: string) => void>,
  ): KernelChannelEndpoint => ({
    channelId: `ch-${randomUUID()}`,
    name,
    get closed() {
      return closed;
    },
    send(payload) {
      if (closed) return Promise.reject(new Error("Channel closed"));
      const cloned = structuredClone(payload);
      queueMicrotask(() => {
        if (closed) return;
        for (const fn of [...peerMsg]) fn(cloned);
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      if (closed) return () => {};
      myMsg.add(listener);
      return () => {
        myMsg.delete(listener);
      };
    },
    onClose(listener) {
      if (closed) return () => {};
      myClose.add(listener);
      return () => {
        myClose.delete(listener);
      };
    },
    close(reason) {
      closeBoth(reason);
      return Promise.resolve();
    },
  });

  return {
    serverSide: makeSide(serverMsg, clientMsg, serverClose),
    clientSide: makeSide(clientMsg, serverMsg, clientClose),
  };
}

function createStandaloneZeroPortAppSource(): string {
  return `
(async () => {
  const { getAppContext } = await import(${JSON.stringify(APP_SDK_URL)});
  const { defineMcpApp, startMcpApp } = await import(${JSON.stringify(MCP_APPS_SDK_URL)});
  const { z } = await import(${JSON.stringify(ZOD_URL)});

  // Write ordinary non-OpenDescriptor lines to stdout (TC-05 fidelity)
  process.stdout.write("standalone zero-port app booting...\\n");
  process.stdout.write('{"not":"an open descriptor"}\\n');

  const ctx = getAppContext({ minAbiVersion: 1 });
  let counter = 0;

  const mcpApp = defineMcpApp({
    serverInfo: { name: "zero-port-sample", version: "1.0.0" },
    views: [
      {
        resourceUri: "ui://zero-port-sample/main",
        name: "Zero Port Sample",
        description: "Offline self-contained sample view",
        prefersBorder: true,
        renderHtml: () =>
          "<!doctype html><html><body><h1>Zero Port Sample</h1></body></html>",
      },
    ],
    tools: [
      {
        name: "increment",
        description: "Increment the in-memory counter",
        inputSchema: z.object({ by: z.number().int().positive().default(1) }),
        viewUri: "ui://zero-port-sample/main",
        annotations: { readOnlyHint: false },
        handler: (input) => {
          const by = typeof input === "object" && input !== null && "by" in input ? Number(input.by) : 1;
          counter += by;
          return {
            content: [{ type: "text", text: "counter=" + String(counter) }],
            structuredContent: { counter, appCid: ctx.appCid },
            _meta: { traceId: "inc-" + String(counter) },
          };
        },
      },
      {
        name: "app_only_ping",
        description: "App-only ping",
        inputSchema: z.object({}),
        visibility: ["app"],
        annotations: { readOnlyHint: true },
        handler: () => ({
          content: [{ type: "text", text: "pong" }],
          structuredContent: { pong: true, counter },
          _meta: { source: "app-only" },
        }),
      },
      {
        name: "model_only_summary",
        description: "Model-only summary",
        inputSchema: z.object({}),
        visibility: ["model"],
        annotations: { readOnlyHint: true },
        handler: () => ({
          content: [{ type: "text", text: "summary:" + String(counter) }],
          structuredContent: { summary: counter },
        }),
      },
    ],
    resources: (server) => {
      server.registerResource(
        "sample-info",
        "app://zero-port-sample/info.json",
        {
          title: "Sample Info",
          mimeType: "application/json",
        },
        () => ({
          contents: [
            {
              uri: "app://zero-port-sample/info.json",
              mimeType: "application/json",
              text: JSON.stringify({ app: "zero-port-sample", counter }),
            },
          ],
        }),
      );
    },
  });

  const running = await startMcpApp({ context: ctx, mcpApp });
  process.on("SIGTERM", () => {
    void running.close("SIGTERM");
  });
  await running.closed;
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
`;
}

async function importZeroPortSampleApp(target: Harness): Promise<string> {
  return await makeAppBundle(target.store, createStandaloneZeroPortAppSource());
}

describe(
  "TC-05 & TC-12: Daemon ContextServer ipab.mcp zero-port standalone App E2E",
  { tags: ["release-e2e"] },
  () => {
    it("runs a real zero-port non-Open App over ipab.mcp, preserves stdout, keeps HTTP IPC enableChannels=false, and completes full session lifecycle", async () => {
      harness = await startHarness({
        startupTimeoutMs: 10_000,
        graceMs: 1_000,
      });
      const appCid = await importZeroPortSampleApp(harness);
      const client = await harness.connectClient({ name: "tc05-tc12-client" });

      // 1. Launch via session_exec (real child.js + ContextServer + ipab.mcp, zero TCP ports)
      const started = await client.callTool({
        name: "session_exec",
        arguments: { app: appCid },
      });
      expect(started.isError, JSON.stringify(started)).toBeFalsy();
      const startedSc = started.structuredContent as {
        sessionId: string;
        mode: string;
        status: string;
        readOnly: boolean;
        webUrl: string | null;
        viewUri: string | null;
      };
      expect(startedSc.mode).toBe("exec");
      expect(startedSc.status).toBe("active");
      expect(startedSc.readOnly).toBe(false);
      expect(startedSc.webUrl).toBeNull();
      expect(startedSc.viewUri).toBe("ui://zero-port-sample/main");
      const sessionId = startedSc.sessionId;

      // 2. Inspect session: mcpUrl is null (zero TCP ports), model-visible tools exclude app_only_ping
      const inspected = await client.callTool({
        name: "session_inspect",
        arguments: { sessionId },
      });
      expect(inspected.isError).toBeFalsy();
      const inspectSc = inspected.structuredContent as {
        session: { mcpUrl: string | null; runId: string | null };
        tools: Array<{ name: string }>;
        views: Array<{ uri: string }>;
      };
      expect(inspectSc.session.mcpUrl).toBeNull();
      expect(inspectSc.tools.map((t) => t.name).sort()).toEqual([
        "increment",
        "model_only_summary",
      ]);
      expect(inspectSc.views.map((v) => v.uri)).toEqual([
        "ui://zero-port-sample/main",
      ]);

      // 3. Verify HTTP /v1/runs/:id/ipc path still keeps enableChannels: false
      const runId = inspectSc.session.runId!;
      expect(runId).toBeTruthy();
      await expect(
        harness.client.runs.ipc(
          runId,
          "channelOpen",
          { name: "ipab.mcp" },
          { signal: new AbortController().signal },
        ),
      ).rejects.toThrow(/Channels are not supported|CHANNEL_UNSUPPORTED/i);

      // 4. session_call works on model-visible tools and rejects app-only tools
      const incRes = await client.callTool({
        name: "session_call",
        arguments: { sessionId, tool: "increment", arguments: { by: 3 } },
      });
      expect(incRes.isError).toBeFalsy();
      expect(incRes.structuredContent).toMatchObject({
        counter: 3,
      });

      const rejectedAppOnly = await client.callTool({
        name: "session_call",
        arguments: { sessionId, tool: "app_only_ping", arguments: {} },
      });
      expect(rejectedAppOnly.isError).toBe(true);

      // 5. session_view, session_ui_fetch (with _meta.ui), session_ui_call (with _meta), session_ui_read_resource
      const viewed = await client.callTool({
        name: "session_view",
        arguments: { sessionId },
      });
      expect(viewed.isError).toBeFalsy();
      expect(viewed.structuredContent).toMatchObject({
        sessionId,
        viewUri: "ui://zero-port-sample/main",
      });

      const fetched = await client.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId },
      });
      expect(fetched.isError).toBeFalsy();
      const fetchedSc = fetched.structuredContent as {
        html: string;
        meta?: { ui?: { prefersBorder?: boolean } };
      };
      expect(fetchedSc.html).toContain("Zero Port Sample");
      expect(fetchedSc.meta?.ui?.prefersBorder).toBe(true);

      const uiPing = await client.callTool({
        name: "session_ui_call",
        arguments: { sessionId, tool: "app_only_ping", arguments: {} },
      });
      expect(uiPing.isError).toBeFalsy();
      expect(uiPing.structuredContent).toMatchObject({
        pong: true,
        counter: 3,
      });
      expect((uiPing as { _meta?: Record<string, unknown> })._meta).toEqual({
        source: "app-only",
      });

      const uiRead = await client.callTool({
        name: "session_ui_read_resource",
        arguments: { sessionId, uri: "app://zero-port-sample/info.json" },
      });
      expect(uiRead.isError).toBeFalsy();
      const uiReadSc = uiRead.structuredContent as {
        contents: Array<{ uri: string; text?: string }>;
      };
      expect(uiReadSc.contents[0]?.uri).toBe(
        "app://zero-port-sample/info.json",
      );
      expect(JSON.parse(uiReadSc.contents[0]!.text!)).toEqual({
        app: "zero-port-sample",
        counter: 3,
      });

      // 6. Non-Open exec session rejects save: true and closes cleanly without save
      const badSave = await client.callTool({
        name: "session_close",
        arguments: { sessionId, save: true },
      });
      expect(badSave.isError).toBe(true);
      expect(JSON.stringify(badSave)).toContain("VALIDATION_ERROR");

      const closed = await client.callTool({
        name: "session_close",
        arguments: { sessionId },
      });
      expect(closed.isError).toBeFalsy();
      expect(closed.structuredContent).toMatchObject({
        sessionId,
        status: "finished",
        saved: false,
      });
    }, 30_000);
  },
);

describe(
  "TC-06: parallel same-named sessions isolation and bidirectional visibility",
  { tags: ["unit"] },
  () => {
    it("isolates identical tool names and view URIs across sessions and enforces model/app visibility", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      const makeTaggedApp = (tag: string) =>
        new FakeDownstreamApp()
          .addView({
            uri: "ui://same-app/main",
            html: `<!doctype html><body>${tag}</body>`,
          })
          .addTool({
            name: "get_state",
            visibility: ["model", "app"],
            handler: () => ({
              content: [{ type: "text", text: `state:${tag}` }],
              structuredContent: { tag },
            }),
          })
          .addTool({
            name: "model_only_tool",
            visibility: ["model"],
            handler: () => ({
              content: [{ type: "text", text: `model:${tag}` }],
              structuredContent: { tag },
            }),
          })
          .addTool({
            name: "app_only_tool",
            visibility: ["app"],
            handler: () => ({
              content: [{ type: "text", text: `app:${tag}` }],
              structuredContent: { tag },
            }),
          });

      const appA = makeTaggedApp("A");
      const appB = makeTaggedApp("B");
      let launchIndex = 0;

      installFakeSessionBackend(harness.registry, {
        managed: () => fakeManagedApp(),
      });
      // Override createDownstreamClient to hand out appA then appB
      const registryAny = harness.registry as unknown as {
        createDownstreamClientFn: () => Promise<DownstreamMcpClient>;
      };
      registryAny.createDownstreamClientFn = () => {
        const chosen = launchIndex++ === 0 ? appA : appB;
        return Promise.resolve(chosen.asClient());
      };

      const client = await harness.connectClient({ name: "tc06" });
      const sA = (
        (
          await client.callTool({
            name: "session_exec",
            arguments: { app: FAKE_APP_CID },
          })
        ).structuredContent as { sessionId: string }
      ).sessionId;
      const sB = (
        (
          await client.callTool({
            name: "session_exec",
            arguments: { app: FAKE_APP_CID },
          })
        ).structuredContent as { sessionId: string }
      ).sessionId;

      const resA = await client.callTool({
        name: "session_call",
        arguments: { sessionId: sA, tool: "get_state" },
      });
      const resB = await client.callTool({
        name: "session_call",
        arguments: { sessionId: sB, tool: "get_state" },
      });
      expect(resA.structuredContent).toMatchObject({ tag: "A" });
      expect(resB.structuredContent).toMatchObject({ tag: "B" });

      const viewA = await client.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId: sA, viewUri: "ui://same-app/main" },
      });
      const viewB = await client.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId: sB, viewUri: "ui://same-app/main" },
      });
      expect((viewA.structuredContent as { html: string }).html).toContain("A");
      expect((viewB.structuredContent as { html: string }).html).toContain("B");

      // Visibility checks
      const badModelCall = await client.callTool({
        name: "session_call",
        arguments: { sessionId: sA, tool: "app_only_tool" },
      });
      expect(badModelCall.isError).toBe(true);
      expect(JSON.stringify(badModelCall)).toContain("TOOL_NOT_FOUND");

      const badAppCall = await client.callTool({
        name: "session_ui_call",
        arguments: { sessionId: sA, tool: "model_only_tool" },
      });
      expect(badAppCall.isError).toBe(true);
      expect(JSON.stringify(badAppCall)).toContain("TOOL_NOT_FOUND");

      // Closing Session A leaves Session B working
      await client.callTool({
        name: "session_close",
        arguments: { sessionId: sA },
      });
      const afterCloseA = await client.callTool({
        name: "session_call",
        arguments: { sessionId: sA, tool: "get_state" },
      });
      expect(afterCloseA.isError).toBe(true);

      const afterCloseB = await client.callTool({
        name: "session_call",
        arguments: { sessionId: sB, tool: "get_state" },
      });
      expect(afterCloseB.isError).toBeFalsy();
      expect(afterCloseB.structuredContent).toMatchObject({
        tag: "B",
      });
    });
  },
);

describe(
  "TC-07: capabilities.extensions, tool-referenced view discovery & normal exit attribution",
  { tags: ["unit"] },
  () => {
    it("sends capabilities.extensions over the wire, discovers hidden tool views, enforces Open-save rejection, and distinguishes normal exit vs crash", async () => {
      // 1. Over-the-wire ClientCapabilities.extensions check with real MCP SDK Server + Client over KernelChannelEndpoint
      const pair = createInMemoryChannelPair("ipab.mcp");
      const server = new Server(
        { name: "tc07-server", version: "1.0.0" },
        { capabilities: { tools: {}, resources: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [
          {
            name: "open_hidden",
            description: "Tool referencing hidden view",
            inputSchema: { type: "object", properties: {} },
            _meta: { ui: { resourceUri: "ui://hidden/view" } },
          },
        ],
      }));
      server.setRequestHandler(ListResourcesRequestSchema, () => ({
        resources: [],
      }));
      server.setRequestHandler(ReadResourceRequestSchema, (req) => {
        if (req.params.uri === "ui://hidden/view") {
          return {
            contents: [
              {
                uri: "ui://hidden/view",
                mimeType: MCP_APPS_MIME_TYPE,
                text: "<!doctype html><body>hidden view</body>",
              },
            ],
          };
        }
        throw new Error(`Unknown URI: ${req.params.uri}`);
      });
      server.setRequestHandler(CallToolRequestSchema, () => ({
        content: [{ type: "text", text: "ok" }],
      }));
      await server.connect(createKernelChannelTransport(pair.serverSide));

      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      const managedHandles: ControllableManagedApp[] = [];
      let modeIndex = 0;

      installFakeSessionBackend(harness.registry, {
        managed: () => {
          const idx = modeIndex++;
          const base = fakeManagedApp({
            exitCode: idx === 0 ? 0 : 1,
            outputCid: idx === 0 ? FAKE_BUNDLE_CID : null,
          });
          if (idx === 0) {
            const channelHandle: ControllableManagedApp = {
              ...base,
              ready: Promise.resolve({
                kind: "channel",
                endpoint: pair.clientSide,
              }),
              crash: () => {
                base.crash();
              },
              close: (opts) => base.close(opts),
            };
            managedHandles.push(channelHandle);
            return channelHandle;
          }
          managedHandles.push(base);
          return base;
        },
      });

      const client = await harness.connectClient({ name: "tc07" });

      // Start session 1 backed by real channel transport
      const started1 = await client.callTool({
        name: "session_exec",
        arguments: { app: FAKE_APP_CID },
      });
      expect(started1.isError).toBeFalsy();
      const s1 = (started1.structuredContent as { sessionId: string })
        .sessionId;
      expect(
        (started1.structuredContent as { readOnly: boolean }).readOnly,
      ).toBe(false);

      // Verify downstream server received capabilities.extensions["io.modelcontextprotocol/ui"]
      const receivedCaps = server.getClientCapabilities() as Record<
        string,
        unknown
      >;
      const extensions = receivedCaps.extensions as Record<string, unknown>;
      expect(extensions).toBeDefined();
      expect(extensions[MCP_APPS_EXTENSION_ID]).toEqual({
        mimeTypes: [MCP_APPS_MIME_TYPE],
      });

      // Tool-referenced hidden view is discovered & fetchable; undeclared URI is rejected
      const inspect1 = await client.callTool({
        name: "session_inspect",
        arguments: { sessionId: s1 },
      });
      expect(
        (inspect1.structuredContent as { views: Array<{ uri: string }> }).views,
      ).toEqual([
        {
          uri: "ui://hidden/view",
          name: "open_hidden",
          mimeType: MCP_APPS_MIME_TYPE,
        },
      ]);

      const hiddenView = await client.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId: s1, viewUri: "ui://hidden/view" },
      });
      expect(hiddenView.isError).toBeFalsy();
      expect((hiddenView.structuredContent as { html: string }).html).toContain(
        "hidden view",
      );

      const evilView = await client.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId: s1, viewUri: "ui://unknown/evil" },
      });
      expect(evilView.isError).toBe(true);
      expect(JSON.stringify(evilView)).toContain("VIEW_NOT_FOUND");

      // Non-Open session rejects save: true and publishTarget
      const saveErr = await client.callTool({
        name: "session_close",
        arguments: { sessionId: s1, save: true },
      });
      expect(saveErr.isError).toBe(true);
      expect(JSON.stringify(saveErr)).toContain("VALIDATION_ERROR");

      const pubErr = await client.callTool({
        name: "session_close",
        arguments: { sessionId: s1, publishTarget: "ipab://local/x" },
      });
      expect(pubErr.isError).toBe(true);
      expect(JSON.stringify(pubErr)).toContain("VALIDATION_ERROR");

      // Normal exit (code 0, no signal, not cancelled) -> status "finished" (NOT crashed)
      managedHandles[0]!.crash();
      await until(
        () => harness!.registry.snapshotSession(s1)?.status === "finished",
      );
      const snap1 = harness.registry.snapshotSession(s1)!;
      expect(snap1.status).toBe("finished");
      expect(snap1.error ?? null).toBeNull();
      expect(snap1.outputCid).toBe(FAKE_BUNDLE_CID);

      // Non-zero exit (code 1) -> status "crashed"
      const started2 = await client.callTool({
        name: "session_exec",
        arguments: { app: FAKE_APP_CID },
      });
      const s2 = (started2.structuredContent as { sessionId: string })
        .sessionId;
      managedHandles[1]!.crash();
      await until(
        () => harness!.registry.snapshotSession(s2)?.status === "crashed",
      );
      expect(harness.registry.snapshotSession(s2)?.status).toBe("crashed");

      await server.close();
      // Also verify defaultCreateDownstreamClientFromChannel is exported and callable
      expect(typeof defaultCreateDownstreamClientFromChannel).toBe("function");
    });
  },
);

describe(
  "TC-08 & TC-09: Session Shell handshake negotiation, version validation, buffered ordered replay & unwrapping",
  { tags: ["unit"] },
  () => {
    it("TC-08: validates protocolVersion, intersects hostCapabilities, and rejects unsupported methods in both controller and HTML shell", async () => {
      const outerMessages: Array<Record<string, unknown>> = [];
      const innerMessages: Array<Record<string, unknown>> = [];
      const srcdocs: string[] = [];

      const innerWin: PostMessageTargetLike = {
        postMessage(msg) {
          innerMessages.push(msg as Record<string, unknown>);
        },
      };
      const innerFrame: SessionHostInnerFrameLike = {
        contentWindow: innerWin,
        setSrcdoc(html) {
          srcdocs.push(html);
        },
      };
      const outerParent: PostMessageTargetLike = {
        postMessage(msg) {
          const rec = msg as Record<string, unknown>;
          outerMessages.push(rec);
          if (typeof rec.method !== "string" || rec.id === undefined) return;
          const id = rec.id as string | number;
          queueMicrotask(() => {
            if (rec.method === "ui/initialize") {
              controller?.handleMessage(
                {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                    hostContext: { theme: "dark" },
                    hostCapabilities: { message: {}, sizeChanged: {} },
                  },
                },
                outerParent,
              );
              return;
            }
            if (rec.method === "tools/call") {
              controller?.handleMessage(
                {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [{ type: "text", text: "<html>ok</html>" }],
                    structuredContent: {
                      html: "<html>ok</html>",
                      sessionId: "s1",
                      viewUri: "ui://a/v1",
                    },
                  },
                },
                outerParent,
              );
              return;
            }
            controller?.handleMessage(
              { jsonrpc: "2.0", id, result: { ok: true } },
              outerParent,
            );
          });
        },
      };

      controller = createSessionHostController({
        outerParent,
        innerFrame,
        requestTimeoutMs: 1_000,
      });
      await controller.start();

      // Mount session
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: { sessionId: "s1", viewUri: "ui://a/v1" },
          },
        },
        outerParent,
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(srcdocs).toHaveLength(1);

      // 1. Valid ui/initialize returns intersected hostCapabilities
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        innerWin,
      );
      const okInit = innerMessages.find((m) => m.id === 1);
      expect(okInit?.result).toMatchObject({
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
        hostCapabilities: {
          serverTools: {},
          serverResources: {},
          message: {},
          sizeChanged: {},
        },
      });
      expect(
        (okInit?.result as { hostCapabilities: Record<string, unknown> })
          .hostCapabilities,
      ).not.toHaveProperty("updateModelContext");

      // 2. Missing or wrong protocolVersion returns -32602
      controller.handleMessage(
        { jsonrpc: "2.0", id: 2, method: "ui/initialize", params: {} },
        innerWin,
      );
      expect(innerMessages.find((m) => m.id === 2)?.error).toMatchObject({
        code: -32602,
      });

      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "ui/initialize",
          params: { protocolVersion: "1999-01-01" },
        },
        innerWin,
      );
      expect(innerMessages.find((m) => m.id === 3)?.error).toMatchObject({
        code: -32602,
      });

      // 3. Supported ui/message forwards; unsupported ui/update-model-context and unknown/foo return -32601
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "ui/message",
          params: { content: [] },
        },
        innerWin,
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(innerMessages.find((m) => m.id === 4)?.result).toEqual({
        ok: true,
      });

      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "ui/update-model-context",
          params: { content: [] },
        },
        innerWin,
      );
      expect(innerMessages.find((m) => m.id === 5)?.error).toMatchObject({
        code: -32601,
      });

      controller.handleMessage(
        { jsonrpc: "2.0", id: 6, method: "unknown/foo", params: {} },
        innerWin,
      );
      expect(innerMessages.find((m) => m.id === 6)?.error).toMatchObject({
        code: -32601,
      });

      // 4. ui/notifications/size-changed forwards to outer
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/size-changed",
          params: { width: 400, height: 300 },
        },
        innerWin,
      );
      expect(
        outerMessages.some((m) => m.method === "ui/notifications/size-changed"),
      ).toBe(true);

      // 5. Verify rendered HTML script parses cleanly in node:vm
      const html = renderSessionHostShellHtml();
      const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
      expect(scriptMatch).not.toBeNull();
      const fakeEl = () => ({
        hidden: true,
        className: "",
        textContent: "",
        href: "",
        srcdoc: "",
        contentWindow: null,
        removeAttribute() {},
        addEventListener() {},
      });
      const vmOuter: unknown[] = [];
      runInNewContext(scriptMatch![1]!, {
        document: { getElementById: fakeEl },
        window: {
          parent: {
            postMessage: (m: unknown) => {
              vmOuter.push(m);
            },
          },
          addEventListener() {},
        },
        setTimeout,
        clearTimeout,
        URL,
        Map,
      });
      expect(vmOuter.length).toBeGreaterThan(0);
    });

    it("TC-09: buffers tool-input & unwrapped tool-result until inner initialized, replays in strict order, and reuses same view", async () => {
      const innerMessages: Array<Record<string, unknown>> = [];
      const srcdocs: string[] = [];

      const innerWin: PostMessageTargetLike = {
        postMessage(msg) {
          innerMessages.push(msg as Record<string, unknown>);
        },
      };
      const innerFrame: SessionHostInnerFrameLike = {
        contentWindow: innerWin,
        setSrcdoc(html) {
          srcdocs.push(html);
        },
      };
      const outerParent: PostMessageTargetLike = {
        postMessage(msg) {
          const rec = msg as Record<string, unknown>;
          if (typeof rec.method !== "string" || rec.id === undefined) return;
          const id = rec.id as string | number;
          queueMicrotask(() => {
            if (rec.method === "ui/initialize") {
              controller?.handleMessage(
                {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                    hostContext: {},
                  },
                },
                outerParent,
              );
              return;
            }
            const args = (rec.params as { arguments?: { viewUri?: string } })
              .arguments;
            const uri = args?.viewUri ?? "ui://app/v1";
            controller?.handleMessage(
              {
                jsonrpc: "2.0",
                id,
                result: {
                  content: [{ type: "text", text: `<html>${uri}</html>` }],
                  structuredContent: {
                    html: `<html>${uri}</html>`,
                    sessionId: "s1",
                    viewUri: uri,
                  },
                },
              },
              outerParent,
            );
          });
        },
      };

      controller = createSessionHostController({
        outerParent,
        innerFrame,
        requestTimeoutMs: 1_000,
      });
      await controller.start();

      // Send tool-input and wrapped tool-result BEFORE inner is initialized
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: { arguments: { query: "hello" } },
        },
        outerParent,
      );
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            content: [{ type: "text", text: "found" }],
            structuredContent: { hits: 2 },
            _meta: {
              trace: "r1",
              "io.ipab/session-call": {
                version: 1,
                sessionId: "s1",
                tool: "search",
              },
            },
          },
        },
        outerParent,
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(srcdocs).toHaveLength(1);
      // Nothing delivered to inner yet
      expect(
        innerMessages.filter(
          (m) =>
            m.method === "ui/notifications/tool-input" ||
            m.method === "ui/notifications/tool-result",
        ),
      ).toHaveLength(0);

      // Inner completes handshake
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
        innerWin,
      );
      controller.handleMessage(
        { jsonrpc: "2.0", method: "ui/notifications/initialized" },
        innerWin,
      );

      const notifications = innerMessages.filter(
        (m) =>
          m.method === "ui/notifications/tool-input" ||
          m.method === "ui/notifications/tool-result",
      );
      expect(notifications.map((n) => n.method)).toEqual([
        "ui/notifications/tool-input",
        "ui/notifications/tool-result",
      ]);
      // The complete native tool result is replayed without wrapper heuristics.
      expect(notifications[1]!.params).toEqual({
        content: [{ type: "text", text: "found" }],
        structuredContent: { hits: 2 },
        _meta: {
          trace: "r1",
          "io.ipab/session-call": {
            version: 1,
            sessionId: "s1",
            tool: "search",
          },
        },
      });

      // Same (sessionId, viewUri) -> does NOT rebuild srcdoc, forwards unwrapped immediately
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            content: [{ type: "text", text: "second" }],
            structuredContent: { hits: 5 },
            _meta: {
              "io.ipab/session-call": {
                version: 1,
                sessionId: "s1",
                tool: "search",
              },
            },
          },
        },
        outerParent,
      );
      expect(srcdocs).toHaveLength(1);
      expect(innerMessages.at(-1)).toMatchObject({
        method: "ui/notifications/tool-result",
        params: {
          content: [{ type: "text", text: "second" }],
          structuredContent: { hits: 5 },
        },
      });

      // Different viewUri -> reloads srcdoc
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: { sessionId: "s1", viewUri: "ui://app/v2" },
          },
        },
        outerParent,
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(srcdocs).toHaveLength(2);
      expect(srcdocs[1]).toContain("ui://app/v2");
    });

    it("blocks stale inner iframe tools/call and resources/read during failed session switch", async () => {
      const outerCalls: Array<Record<string, unknown>> = [];
      const innerMessages: Array<Record<string, unknown>> = [];

      const innerWin: PostMessageTargetLike = {
        postMessage(msg) {
          innerMessages.push(msg as Record<string, unknown>);
        },
      };
      const innerFrame: SessionHostInnerFrameLike = {
        contentWindow: innerWin,
        setSrcdoc() {},
      };
      const outerParent: PostMessageTargetLike = {
        postMessage(msg) {
          const rec = msg as Record<string, unknown>;
          outerCalls.push(rec);
          if (typeof rec.method !== "string" || rec.id === undefined) return;
          const id = rec.id as string | number;
          queueMicrotask(() => {
            if (rec.method === "ui/initialize") {
              controller?.handleMessage(
                {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                    hostContext: {},
                  },
                },
                outerParent,
              );
              return;
            }
            const params = rec.params as {
              name?: string;
              arguments?: { sessionId?: string };
            };
            if (params.name === "session_ui_fetch") {
              if (params.arguments?.sessionId === "sess-A") {
                controller?.handleMessage(
                  {
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [{ type: "text", text: "<html>A</html>" }],
                      structuredContent: {
                        html: "<html>A</html>",
                        sessionId: "sess-A",
                        viewUri: "ui://a/main",
                      },
                    },
                  },
                  outerParent,
                );
              } else {
                // Failed switch to sess-B (e.g. VIEW_CSP_UNSUPPORTED)
                controller?.handleMessage(
                  {
                    jsonrpc: "2.0",
                    id,
                    result: {
                      isError: true,
                      content: [
                        { type: "text", text: "[VIEW_CSP_UNSUPPORTED]" },
                      ],
                    },
                  },
                  outerParent,
                );
              }
            }
          });
        },
      };

      controller = createSessionHostController({
        outerParent,
        innerFrame,
        requestTimeoutMs: 1_000,
      });
      await controller.start();

      // Mount sess-A cleanly
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: { sessionId: "sess-A" },
          },
        },
        outerParent,
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(controller.getState().mounted).toBe(true);

      // Attempt switch to sess-B, which fails session_ui_fetch
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: { sessionId: "sess-B" },
          },
        },
        outerParent,
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(controller.getState().mounted).toBe(false);

      // Stale iframe from sess-A attempts tools/call and resources/read -> must be rejected, never routed to sess-B
      outerCalls.length = 0;
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: "stale-call",
          method: "tools/call",
          params: { name: "secret_tool", arguments: {} },
        },
        innerWin,
      );
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: "stale-read",
          method: "resources/read",
          params: { uri: "app://b/secret" },
        },
        innerWin,
      );

      expect(outerCalls).toHaveLength(0);
      expect(innerMessages.find((m) => m.id === "stale-call")).toMatchObject({
        error: { code: -32000 },
      });
      expect(innerMessages.find((m) => m.id === "stale-read")).toMatchObject({
        error: { code: -32000 },
      });
    });
  },
);

describe(
  "TC-10: _meta full-chain fidelity and strict single-session resources/read isolation",
  { tags: ["unit"] },
  () => {
    it("preserves _meta across fetch & call, forwards bound resources/read, and blocks global tools & cross-session resources", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });

      const makeClientFor = (
        infoText: string,
        resourceUri: string,
      ): DownstreamMcpClient => ({
        listTools: () =>
          Promise.resolve({
            tools: [
              {
                name: "compute",
                description: "Compute with meta",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          }),
        listResources: () =>
          Promise.resolve({
            resources: [
              {
                uri: "ui://tc10/main",
                name: "Main",
                mimeType: MCP_APPS_MIME_TYPE,
              },
              {
                uri: resourceUri,
                name: "Info",
                mimeType: "application/json",
              },
            ],
          }),
        callTool: () =>
          Promise.resolve({
            content: [{ type: "text", text: "computed" }],
            structuredContent: { value: 42 },
            _meta: { traceId: "meta-42" },
          }),
        readResource: ({ uri }) => {
          if (uri === "ui://tc10/main") {
            return Promise.resolve({
              contents: [
                {
                  uri,
                  mimeType: MCP_APPS_MIME_TYPE,
                  text: "<!doctype html><body>tc10</body>",
                  _meta: {
                    ui: {
                      csp: {
                        connectDomains: [],
                        resourceDomains: [],
                        frameDomains: [],
                        baseUriDomains: [],
                      },
                      prefersBorder: true,
                    },
                  },
                },
              ],
            });
          }
          if (uri === resourceUri) {
            return Promise.resolve({
              contents: [
                {
                  uri,
                  mimeType: "application/json",
                  text: infoText,
                },
              ],
            });
          }
          return Promise.reject(new Error(`Unknown URI ${uri}`));
        },
        close: () => Promise.resolve(),
      });

      installFakeSessionBackend(harness.registry, {
        managed: () => fakeManagedApp(),
      });
      let idx = 0;
      const registryAny = harness.registry as unknown as {
        createDownstreamClientFn: () => Promise<DownstreamMcpClient>;
      };
      registryAny.createDownstreamClientFn = () => {
        const current = idx++;
        return Promise.resolve(
          current === 0
            ? makeClientFor('{"owner":"A"}', "app://data/info.json")
            : makeClientFor('{"owner":"B"}', "app://data/secret.json"),
        );
      };

      const mcpClient = await harness.connectClient({ name: "tc10" });
      const sA = (
        (
          await mcpClient.callTool({
            name: "session_exec",
            arguments: { app: FAKE_APP_CID },
          })
        ).structuredContent as { sessionId: string }
      ).sessionId;
      await mcpClient.callTool({
        name: "session_exec",
        arguments: { app: FAKE_APP_CID },
      });

      // Wire Session Shell controller to real DaemonMcpServer client!
      const innerReplies: Array<Record<string, unknown>> = [];
      const innerWin: PostMessageTargetLike = {
        postMessage(msg) {
          innerReplies.push(msg as Record<string, unknown>);
        },
      };
      const innerFrame: SessionHostInnerFrameLike = {
        contentWindow: innerWin,
        setSrcdoc() {},
      };
      const outerParent: PostMessageTargetLike = {
        postMessage(msg) {
          const rec = msg as Record<string, unknown>;
          if (typeof rec.method !== "string" || rec.id === undefined) return;
          const id = rec.id as string | number;
          void (async () => {
            if (rec.method === "ui/initialize") {
              controller?.handleMessage(
                {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                    hostContext: {},
                  },
                },
                outerParent,
              );
              return;
            }
            if (rec.method === "tools/call") {
              const p = rec.params as {
                name: string;
                arguments?: Record<string, unknown>;
              };
              const res = await mcpClient.callTool({
                name: p.name,
                arguments: p.arguments ?? {},
              });
              controller?.handleMessage(
                { jsonrpc: "2.0", id, result: res },
                outerParent,
              );
            }
          })();
        },
      };

      controller = createSessionHostController({ outerParent, innerFrame });
      await controller.start();

      // Mount Session A
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: { sessionId: sA },
          },
        },
        outerParent,
      );
      await until(() => controller!.getState().mounted);

      // 1. session_ui_fetch preserved _meta.ui
      const fetched = await mcpClient.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId: sA },
      });
      expect(
        (
          fetched.structuredContent as {
            meta?: { ui?: { prefersBorder?: boolean } };
          }
        ).meta?.ui?.prefersBorder,
      ).toBe(true);

      // 2. App View tools/call("compute") preserves _meta
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "compute", arguments: {} },
        },
        innerWin,
      );
      await until(() => innerReplies.some((r) => r.id === 10));
      expect(innerReplies.find((r) => r.id === 10)?.result).toMatchObject({
        content: [{ type: "text", text: "computed" }],
        structuredContent: { value: 42 },
        _meta: { traceId: "meta-42" },
      });

      // 3. App View resources/read for bound session's declared resource succeeds
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          id: 11,
          method: "resources/read",
          params: { uri: "app://data/info.json" },
        },
        innerWin,
      );
      await until(() => innerReplies.some((r) => r.id === 11));
      expect(innerReplies.find((r) => r.id === 11)?.result).toEqual({
        contents: [
          {
            uri: "app://data/info.json",
            mimeType: "application/json",
            text: '{"owner":"A"}',
          },
        ],
      });

      // 4. App View cannot call global IPAB tools (fs_ls, swarm_list, session_list)
      for (const [idxTool, globalTool] of [
        "fs_ls",
        "swarm_list",
        "session_list",
      ].entries()) {
        const reqId = 20 + idxTool;
        controller.handleMessage(
          {
            jsonrpc: "2.0",
            id: reqId,
            method: "tools/call",
            params: { name: globalTool, arguments: {} },
          },
          innerWin,
        );
        await until(() => innerReplies.some((r) => r.id === reqId));
        const reply = innerReplies.find((r) => r.id === reqId)?.result as
          { isError?: boolean } | undefined;
        expect(reply?.isError, globalTool).toBe(true);
      }

      // 5. App View cannot read Session B's resource or undeclared URI
      for (const [idxUri, forbiddenUri] of [
        "app://data/secret.json",
        "app://undeclared/evil.json",
      ].entries()) {
        const reqId = 30 + idxUri;
        controller.handleMessage(
          {
            jsonrpc: "2.0",
            id: reqId,
            method: "resources/read",
            params: { uri: forbiddenUri },
          },
          innerWin,
        );
        await until(() => innerReplies.some((r) => r.id === reqId));
        expect(innerReplies.find((r) => r.id === reqId)?.error).toMatchObject({
          code: -32002,
        });
      }
    });
  },
);

describe(
  "TC-11: Session Shell offline self-contained CSP boundary and progressive fallback",
  { tags: ["unit"] },
  () => {
    it("allows offline views, rejects external CSP / permissions / domain views with VIEW_CSP_UNSUPPORTED, and keeps session_call alive", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });

      const viewsByUri: Record<
        string,
        { html: string; meta?: Record<string, unknown> }
      > = {
        "ui://csp/offline": {
          html: "<!doctype html><body>offline ok</body>",
          meta: {
            ui: {
              csp: {
                connectDomains: [],
                resourceDomains: [],
                frameDomains: [],
                baseUriDomains: [],
              },
              prefersBorder: true,
            },
          },
        },
        "ui://csp/external-connect": {
          html: "<!doctype html><body>net</body>",
          meta: {
            ui: {
              csp: {
                connectDomains: ["https://api.example.com"],
                resourceDomains: [],
                frameDomains: [],
                baseUriDomains: [],
              },
            },
          },
        },
        "ui://csp/permissions": {
          html: "<!doctype html><body>perm</body>",
          meta: { ui: { permissions: { camera: {} } } },
        },
        "ui://csp/domain": {
          html: "<!doctype html><body>dom</body>",
          meta: { ui: { domain: "custom.example.com" } },
        },
      };

      const clientMock: DownstreamMcpClient = {
        listTools: () =>
          Promise.resolve({
            tools: [
              {
                name: "ping",
                description: "Text tool",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          }),
        listResources: () =>
          Promise.resolve({
            resources: Object.keys(viewsByUri).map((uri) => ({
              uri,
              name: uri,
              mimeType: MCP_APPS_MIME_TYPE,
            })),
          }),
        callTool: () =>
          Promise.resolve({
            content: [{ type: "text", text: "still-alive" }],
            structuredContent: { alive: true },
          }),
        readResource: ({ uri }) => {
          const entry = viewsByUri[uri];
          if (!entry) return Promise.reject(new Error(`Unknown ${uri}`));
          return Promise.resolve({
            contents: [
              {
                uri,
                mimeType: MCP_APPS_MIME_TYPE,
                text: entry.html,
                ...(entry.meta ? { _meta: entry.meta } : {}),
              },
            ],
          });
        },
        close: () => Promise.resolve(),
      };

      installFakeSessionBackend(harness.registry, {
        managed: () => fakeManagedApp(),
      });
      const registryAny = harness.registry as unknown as {
        createDownstreamClientFn: () => Promise<DownstreamMcpClient>;
      };
      registryAny.createDownstreamClientFn = () => Promise.resolve(clientMock);

      const mcpClient = await harness.connectClient({ name: "tc11" });
      const sessionId = (
        (
          await mcpClient.callTool({
            name: "session_exec",
            arguments: { app: FAKE_APP_CID },
          })
        ).structuredContent as { sessionId: string }
      ).sessionId;

      // SESSION_HOST_CSP permits only loopback HTTP frameDomains; all other domains remain strictly empty
      expect(SESSION_HOST_CSP).toEqual({
        connectDomains: [],
        resourceDomains: [],
        frameDomains: ["http://127.0.0.1:*"],
        baseUriDomains: [],
      });

      // View A (offline) succeeds
      const okView = await mcpClient.callTool({
        name: "session_ui_fetch",
        arguments: { sessionId, viewUri: "ui://csp/offline" },
      });
      expect(okView.isError).toBeFalsy();
      expect((okView.structuredContent as { html: string }).html).toContain(
        "offline ok",
      );

      // Views B, C, D are rejected with VIEW_CSP_UNSUPPORTED
      for (const badUri of [
        "ui://csp/external-connect",
        "ui://csp/permissions",
        "ui://csp/domain",
      ]) {
        const res = await mcpClient.callTool({
          name: "session_ui_fetch",
          arguments: { sessionId, viewUri: badUri },
        });
        expect(res.isError, badUri).toBe(true);
        expect(JSON.stringify(res), badUri).toContain("VIEW_CSP_UNSUPPORTED");
      }

      // Session Shell transitions to degraded fallback when mounting rejected view
      const fallbacks: SessionHostFallbackState[] = [];
      const errors: string[] = [];
      const outerParent: PostMessageTargetLike = {
        postMessage(msg) {
          const rec = msg as Record<string, unknown>;
          if (typeof rec.method !== "string" || rec.id === undefined) return;
          const id = rec.id as string | number;
          void (async () => {
            if (rec.method === "ui/initialize") {
              controller?.handleMessage(
                {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
                    hostContext: {},
                  },
                },
                outerParent,
              );
              return;
            }
            if (rec.method === "tools/call") {
              const p = rec.params as {
                name: string;
                arguments?: Record<string, unknown>;
              };
              const res = await mcpClient.callTool({
                name: p.name,
                arguments: p.arguments ?? {},
              });
              controller?.handleMessage(
                { jsonrpc: "2.0", id, result: res },
                outerParent,
              );
            }
          })();
        },
      };
      controller = createSessionHostController({
        outerParent,
        innerFrame: { contentWindow: null, setSrcdoc() {} },
        onFallback: (s) => fallbacks.push(s),
        onError: (e) => errors.push(e),
      });
      await controller.start();
      controller.handleMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            _meta: { "io.ipab/session-view": { version: 1 } },
            structuredContent: {
              sessionId,
              viewUri: "ui://csp/external-connect",
            },
          },
        },
        outerParent,
      );
      await until(() => fallbacks.some((f) => f.degraded));
      expect(errors.at(-1)).toContain("VIEW_CSP_UNSUPPORTED");

      // Session remains alive and pure-text session_call works
      const pingRes = await mcpClient.callTool({
        name: "session_call",
        arguments: { sessionId, tool: "ping" },
      });
      expect(pingRes.isError).toBeFalsy();
      expect(pingRes.structuredContent).toMatchObject({
        alive: true,
      });
    });
  },
);
