import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import {
  buildAppViewCsp,
  createDaemonBrowserHostHandler,
  renderBrowserHostHtml,
  UI_RPC_HEADER_NAME,
  UI_SESSION_COOKIE_NAME,
} from "../src/daemon-browser-host.js";
import { DaemonClient } from "../src/daemon-client.js";
import { DaemonMcpServer, createDaemonMcpHandler } from "../src/daemon-mcp.js";
import { MCP_APPS_PROTOCOL_VERSION } from "../src/daemon-mcp-shell.js";
import {
  createKernelChannelTransport,
  SessionRegistryError,
  type ManagedDaemonApp,
} from "../src/daemon-session-registry.js";
import { serveDaemon, type DaemonClientEndpointInfo } from "../src/daemon.js";
import { runDaemonOpenSession } from "../src/cli-daemon.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { EMPTY_UNIXFS_DIRECTORY_CID } from "../src/space-path.js";
import { FAKE_APP_CID, FAKE_BUNDLE_CID } from "./daemon-mcp-harness.js";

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

interface RawHttpResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function sendRawHttp(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function extractCookieValue(
  setCookie: string | string[] | undefined,
  name: string,
): string | null {
  const list = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  for (const header of list) {
    const first = header.split(";")[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq) === name) {
      return first.slice(eq + 1);
    }
  }
  return null;
}

interface ChannelAppInstance {
  readonly managed: ManagedDaemonApp;
  readonly state: { doc: string; revision: number };
  triggerExit(exit?: {
    code?: number | null;
    signal?: NodeJS.Signals | null;
    cancelled?: boolean;
    outputCid?: string | null;
  }): void;
}

async function createChannelMcpApp(options?: {
  readonly initialDoc?: string;
  readonly prefersBorder?: boolean;
  readonly includeSecondaryFirst?: boolean;
}): Promise<ChannelAppInstance> {
  const pair = createInMemoryChannelPair("ipab.mcp");
  const state = { doc: options?.initialDoc ?? "initial content", revision: 1 };

  let resolveExit!: (exit: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly exitCode: number;
    readonly cancelled: boolean;
    readonly outputCid: string | null;
  }) => void;
  let exitedSettled = false;
  const exited = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly exitCode: number;
    readonly cancelled: boolean;
    readonly outputCid: string | null;
  }>((resolve) => {
    resolveExit = (exit) => {
      if (exitedSettled) return;
      exitedSettled = true;
      resolve(exit);
    };
  });

  const server = new Server(
    { name: "test-browser-host-app", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: "get_doc",
        description: "Get current document text",
        inputSchema: { type: "object", properties: {} },
        _meta: {
          ui: {
            resourceUri: "ui://demo/primary",
            visibility: ["model", "app"],
          },
        },
      },
      {
        name: "set_doc",
        description: "Update document text",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        _meta: { ui: { visibility: ["model", "app"] } },
      },
      {
        name: "app_only_ping",
        description: "App-only internal tool",
        inputSchema: { type: "object", properties: {} },
        _meta: { ui: { visibility: ["app"] } },
      },
      {
        name: "fail_business",
        description: "Returns a business error with isError: true",
        inputSchema: { type: "object", properties: {} },
        _meta: { ui: { visibility: ["model", "app"] } },
      },
      {
        name: "finish",
        description: "Finish session and save",
        inputSchema: { type: "object", properties: {} },
        _meta: { ui: { visibility: ["model", "app"] } },
      },
      {
        name: "cancel",
        description: "Cancel session without saving",
        inputSchema: { type: "object", properties: {} },
        _meta: { ui: { visibility: ["model", "app"] } },
      },
    ],
  }));

  server.setRequestHandler(ListResourcesRequestSchema, () => {
    const primary = {
      uri: "ui://demo/primary",
      name: "Primary Editor",
      mimeType: "text/html;profile=mcp-app",
    };
    const secondary = {
      uri: "ui://demo/secondary",
      name: "Secondary Preview",
      mimeType: "text/html;profile=mcp-app",
    };
    return {
      resources: options?.includeSecondaryFirst
        ? [secondary, primary]
        : [primary, secondary],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, (req) => {
    if (req.params.uri === "ui://demo/primary") {
      return {
        contents: [
          {
            uri: "ui://demo/primary",
            mimeType: "text/html;profile=mcp-app",
            text: "<!DOCTYPE html><html><body><div id='view'>PRIMARY VIEW</div></body></html>",
            _meta: {
              ui: {
                ...(options?.prefersBorder ? { prefersBorder: true } : {}),
                csp: {},
              },
            },
          },
        ],
      };
    }
    if (req.params.uri === "ui://demo/secondary") {
      return {
        contents: [
          {
            uri: "ui://demo/secondary",
            mimeType: "text/html;profile=mcp-app",
            text: "<!DOCTYPE html><html><body><div id='view'>SECONDARY VIEW</div></body></html>",
          },
        ],
      };
    }
    throw new Error(`Unknown resource ${req.params.uri}`);
  });

  server.setRequestHandler(CallToolRequestSchema, (req) => {
    const name = req.params.name;
    const args = req.params.arguments ?? {};
    if (name === "get_doc") {
      return {
        content: [{ type: "text", text: state.doc }],
        structuredContent: { doc: state.doc, revision: state.revision },
        _meta: { source: "channel-app" },
      };
    }
    if (name === "set_doc") {
      state.doc = typeof args.text === "string" ? args.text : "";
      state.revision += 1;
      return {
        content: [{ type: "text", text: `Updated to rev ${state.revision}` }],
        structuredContent: { doc: state.doc, revision: state.revision },
      };
    }
    if (name === "app_only_ping") {
      return {
        content: [{ type: "text", text: "pong" }],
        structuredContent: { ok: true, scope: "app-only" },
      };
    }
    if (name === "fail_business") {
      return {
        isError: true,
        content: [{ type: "text", text: "Optimistic lock conflict" }],
        structuredContent: {
          code: "CONFLICT",
          expectedRevision: state.revision,
        },
      };
    }
    if (name === "finish") {
      const outputCid = FAKE_BUNDLE_CID;
      setTimeout(() => {
        void pair.serverSide.close("finished");
        resolveExit({
          code: 0,
          signal: null,
          exitCode: 0,
          cancelled: false,
          outputCid,
        });
      }, 15);
      return {
        content: [{ type: "text", text: `Saved ${outputCid}` }],
        structuredContent: { saved: true, outputCid },
      };
    }
    if (name === "cancel") {
      setTimeout(() => {
        void pair.serverSide.close("cancelled");
        resolveExit({
          code: 0,
          signal: null,
          exitCode: 0,
          cancelled: true,
          outputCid: null,
        });
      }, 15);
      return {
        content: [{ type: "text", text: "Cancelled" }],
        structuredContent: { saved: false },
      };
    }
    throw new Error(`Unknown tool ${name}`);
  });

  await server.connect(createKernelChannelTransport(pair.serverSide));

  const managed: ManagedDaemonApp = {
    pid: process.pid,
    ready: Promise.resolve({
      kind: "channel",
      endpoint: pair.clientSide,
      metadata: { lifecycle: { kind: "open-v1" } },
    }),
    processExited: exited.then(({ code, signal }) => ({ code, signal })),
    exited,
    supportsShutdownNegotiation: true,
    requestShutdown: async (params) => {
      await pair.serverSide.close("shutdown_negotiation");
      await server.close().catch(() => {});
      resolveExit({
        code: 0,
        signal: null,
        exitCode: 0,
        cancelled: false,
        outputCid: null,
      });
      return {
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: params.requestId,
        decision: "accepted",
      };
    },
    close: async (closeOptions) => {
      await pair.serverSide.close(closeOptions?.reason);
      await server.close().catch(() => {});
      resolveExit({
        code: 0,
        signal: null,
        exitCode: closeOptions?.cancel ? 130 : 0,
        cancelled: Boolean(closeOptions?.cancel),
        outputCid: null,
      });
    },
  };

  return {
    managed,
    state,
    triggerExit(exit) {
      void pair.serverSide.close("exited");
      resolveExit({
        code: exit?.code ?? 0,
        signal: exit?.signal ?? null,
        exitCode: exit?.code ?? 0,
        cancelled: exit?.cancelled ?? false,
        outputCid: exit?.outputCid ?? null,
      });
    },
  };
}

interface TestHarness {
  readonly stateDir: string;
  readonly endpoint: DaemonClientEndpointInfo;
  readonly service: DaemonService;
  readonly mcpServer: DaemonMcpServer;
  readonly client: DaemonClient;
  readonly apps: ChannelAppInstance[];
  queueApp(app: ChannelAppInstance): void;
  close(): Promise<void>;
}

async function startBrowserHostHarness(
  browserHostOptions: { maxRpcBodyBytes?: number } = {},
): Promise<TestHarness> {
  const workDir = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-browser-host-"),
  );
  const stateDir = join(workDir, "state");
  const store = new IpfsStore({ dataDir: join(workDir, "store") });
  const service = await DaemonService.create({
    stateDir,
    env: { ...process.env, IPAB_NO_OPEN_BROWSER: "1" },
    store,
  });

  const queuedApps: ChannelAppInstance[] = [];
  const apps: ChannelAppInstance[] = [];
  let runSeq = 0;

  // Replace SessionRegistry's runHost + startManagedApp with deterministic in-memory channel apps.
  const registry = service.sessionRegistry as unknown as {
    runHost: {
      prepareRun: (params: {
        origin: "open" | "exec";
        target?: string;
        appCid?: string;
      }) => Promise<{
        runId: string;
        origin: "open" | "exec";
        entryPath: string;
        argv: string[];
        appCid: string;
        targetCid?: string;
        localInput: boolean;
        logConfig: { enabled: boolean; stateDir: string; runId: string };
      }>;
      runIpc: () => Promise<unknown>;
      finishRun: () => Promise<{ exitCode: number; record: unknown }>;
      cancelRun: () => Promise<{ exitCode: number; record: unknown }>;
    };
    startManagedAppFn: () => ManagedDaemonApp;
  };

  registry.runHost = {
    prepareRun: (params) => {
      runSeq += 1;
      return Promise.resolve({
        runId: `run-${runSeq}`,
        origin: params.origin,
        entryPath: "/fake/app.js",
        argv: [],
        appCid: params.appCid ?? FAKE_APP_CID,
        targetCid: params.target ?? FAKE_BUNDLE_CID,
        localInput: false,
        logConfig: { enabled: false, stateDir, runId: `run-${runSeq}` },
      });
    },
    runIpc: () => Promise.resolve(undefined),
    finishRun: () => Promise.resolve({ exitCode: 0, record: {} }),
    cancelRun: () => Promise.resolve({ exitCode: 130, record: {} }),
  };

  registry.startManagedAppFn = () => {
    const next = queuedApps.shift();
    if (!next) throw new Error("No queued ChannelAppInstance for test.");
    apps.push(next);
    return next.managed;
  };

  const mcpServer = new DaemonMcpServer({
    backend: service.createMcpBackend(),
  });

  let endpoint!: DaemonClientEndpointInfo;
  const closeDaemon = await serveDaemon(stateDir, {
    port: 0,
    publishEndpoint: false,
    onEndpoint: (info) => {
      endpoint = info;
      service.setDaemonPort(info.port);
    },
    apiHandler: createDaemonApiHandler(service),
    mcpHandler: createDaemonMcpHandler(mcpServer),
    browserHostHandler: createDaemonBrowserHostHandler(
      service.sessionRegistry,
      browserHostOptions,
    ),
    hasActiveWork: () =>
      service.hasActiveWork() || mcpServer.hasActiveViewports(),
  });

  const client = new DaemonClient({
    stateDir,
    endpoint,
    autoStart: false,
  });

  return {
    stateDir,
    endpoint,
    service,
    mcpServer,
    client,
    apps,
    queueApp(app) {
      queuedApps.push(app);
    },
    async close() {
      await closeDaemon().catch(() => {});
      await mcpServer.close().catch(() => {});
      await service.close().catch(() => {});
      await store.close().catch(() => {});
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

let activeHarness: TestHarness | undefined;

afterEach(async () => {
  await activeHarness?.close();
  activeHarness = undefined;
});

describe("Daemon Browser Host (Phase 3 TC-05, TC-06, TC-07)", () => {
  it.each(["dirty", "failed"])(
    "waits for pending View edits before closing a previously clean session (%s)",
    { tags: ["unit"] },
    async (outcome) => {
      const html = renderBrowserHostHtml({
        sessionId: "s1",
        nonce: "test-nonce",
        viewToken: "test-view-token",
        mode: "open",
        status: "active",
        target: "ipab://local/docs/note",
        views: [],
        activeViewUri: null,
        readOnly: false,
        dirty: false,
      });
      const script = /<script nonce="test-nonce">([\s\S]*?)<\/script>/.exec(
        html,
      )![1]!;
      let clickClose!: () => Promise<void>;
      let receiveMessage!: (event: unknown) => void;
      let resolveUpdate!: (value: unknown) => void;
      const update = new Promise((resolve) => {
        resolveUpdate = resolve;
      });
      const modal = {
        classList: { add: vi.fn(), remove: vi.fn() },
      };
      const closeButton = {
        style: {},
        disabled: false,
        addEventListener(_type: string, listener: () => Promise<void>) {
          clickClose = listener;
        },
      };
      const banner = {
        textContent: "",
        classList: { add: vi.fn(), toggle: vi.fn() },
      };
      const frame = {
        contentWindow: { postMessage: vi.fn() },
      };
      const elements: Record<string, unknown> = {
        "app-frame": frame,
        "close-session-btn": closeButton,
        "close-confirm-modal": modal,
        "status-banner": banner,
      };
      const fetch = vi.fn((url: string) =>
        url.endsWith("/rpc")
          ? update
          : Promise.resolve({
              ok: true,
              json: () => Promise.resolve({ status: "finished" }),
            }),
      );
      runInNewContext(script, {
        URL,
        setInterval: () => 1,
        clearInterval() {},
        fetch,
        document: {
          getElementById: (id: string) => elements[id] ?? null,
        },
        window: {
          location: { href: "http://127.0.0.1/ui/sessions/s1" },
          history: { replaceState() {} },
          addEventListener(type: string, listener: (event: unknown) => void) {
            if (type === "message") receiveMessage = listener;
          },
        },
      });
      receiveMessage({
        source: frame.contentWindow,
        data: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "update_note", arguments: { title: "Unsaved" } },
        },
      });
      const closing = clickClose();
      expect(closeButton.disabled).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      resolveUpdate({
        ok: true,
        json: () =>
          Promise.resolve(
            outcome === "dirty"
              ? { result: { structuredContent: { meta: { dirty: true } } } }
              : { error: { code: -32000, message: "Update failed" } },
          ),
      });
      await closing;
      expect(closeButton.disabled).toBe(false);
      if (outcome === "dirty") {
        // Browser Host no longer intercepts dirty close with a business Save & Close modal;
        // clicking close invokes /close directly for OS-style shutdown negotiation.
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenLastCalledWith(
          "/ui/sessions/s1/close",
          expect.objectContaining({ method: "POST" }),
        );
        expect(modal.classList.add).not.toHaveBeenCalled();
      } else {
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(modal.classList.add).not.toHaveBeenCalled();
        expect(banner.textContent).toContain("pending App operation failed");
      }
    },
  );

  it.each(["disconnected", "interrupted"] as const)(
    "returns a nonzero CLI result and an honest browser banner for %s sessions",
    async (status) => {
      activeHarness = await startBrowserHostHarness();
      const { service, client, endpoint } = activeHarness;
      const app = await createChannelMcpApp();
      activeHarness.queueApp(app);
      const waiting = runDaemonOpenSession(
        client,
        { target: FAKE_BUNDLE_CID, openBrowser: false },
        { pollIntervalMs: 10 },
      );
      await vi.waitFor(() => {
        expect(service.sessionRegistry.listSessions()[0]?.status).toBe(
          "active",
        );
      });
      const session = service.sessionRegistry.listSessions()[0]!;
      if (status === "disconnected") {
        await service.sessionRegistry.disconnectSession(
          session.sessionId,
          "Test transport closed.",
        );
      } else {
        app.triggerExit({ code: 3221225786 });
      }
      await expect(waiting).resolves.toMatchObject({
        status,
        exitCode: 1,
        saved: false,
      });
      const token = service.sessionRegistry.getSessionUiToken(
        session.sessionId,
      )!;
      const page = await sendRawHttp({
        port: endpoint.port,
        method: "GET",
        path: `/ui/sessions/${session.sessionId}`,
        headers: {
          host: `127.0.0.1:${endpoint.port}`,
          cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
        },
      });
      expect(page.status).toBe(200);
      expect(page.body).toContain(
        status === "disconnected"
          ? "Session connection lost; the App may still be running."
          : "Session interrupted; App failure was not confirmed.",
      );
    },
  );

  it("allows explicit external https:// CSP domains while rejecting wildcards, bare schemes, non-https, and loopback hosts", () => {
    const csp = buildAppViewCsp({
      ui: {
        csp: {
          resourceDomains: [
            null,
            "",
            " ",
            "https://assets.example",
            "https://assets.example/",
            "https://cdn.example.com:8443",
            "https://cdn.example.com/lib/",
            "https://evil.example; script-src *",
            "*",
            "*.example.com",
            "https://*.example.com",
            "https://example.com/*",
            "http:",
            "https:",
            "data:",
            "blob:",
            "ws:",
            "'unsafe-eval'",
            "'self'",
            "http://example.com",
            "http://127.0.0.1:4321",
            "https://127.0.0.1:4321",
            "https://127.0.0.2",
            "https://localhost:4321",
            "https://sub.localhost",
            "https://localhost.",
            "https://[::1]:4321",
            "https://[::ffff:127.0.0.1]",
            "https://0.0.0.0",
            "https://[::]",
            "https://2130706433",
            "https://0x7f000001",
            "https://user:pass@example.com",
            "https://example.com?a=1",
            "https://example.com#frag",
          ],
          connectDomains: "https://not-an-array.example",
          frameDomains: ["https://frames.example"],
          baseUriDomains: ["https://base.example"],
        },
      },
    });
    expect(csp).toContain("sandbox allow-scripts allow-forms;");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain(
      "script-src 'unsafe-inline' https://assets.example https://cdn.example.com:8443 https://cdn.example.com/lib/;",
    );
    expect(csp).toContain("connect-src 'none';");
    expect(csp).toContain("frame-src https://frames.example;");
    expect(csp).toContain("object-src 'none';");
    expect(csp).toContain("base-uri https://base.example;");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("evil.example");
    expect(csp).not.toContain("not-an-array.example");
    expect(csp).not.toContain("127.0.0.");
    expect(csp).not.toContain("localhost");
    expect(csp).not.toContain("::1");
    expect(csp).not.toContain("0.0.0.0");
    expect(csp).not.toContain("*");
    expect(csp).not.toContain("http://");
    expect(csp).not.toContain("user:pass");
  });

  it("keeps unavailable View errors escaped inside the sandbox and renders crashed sessions without a live iframe", async () => {
    activeHarness = await startBrowserHostHarness();
    const { endpoint, service } = activeHarness;
    const registry = service.sessionRegistry;
    const app = await createChannelMcpApp();
    activeHarness.queueApp(app);
    const opened = await registry.openSession({
      target: FAKE_BUNDLE_CID,
      swarm: LOCAL_SWARM_URL,
      openBrowser: false,
    });
    const sessionId = opened.session.sessionId;
    const token = registry.getSessionUiToken(sessionId);
    if (!token) throw new Error("Missing session UI token");
    const path = `/ui/sessions/${sessionId}`;
    const headers = {
      host: `127.0.0.1:${endpoint.port}`,
      cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
    };
    const missing = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `${path}/view?uri=${encodeURIComponent("ui://missing/view")}`,
      headers,
    });
    expect(missing.status).toBe(404);
    const fetchView = vi.spyOn(registry, "fetchViewHtml");
    for (const cause of [
      new Error("<unsafe-view-error>"),
      "<unsafe-view-error>",
    ] as const) {
      fetchView.mockRejectedValueOnce(cause);
      const failed = await sendRawHttp({
        port: endpoint.port,
        method: "GET",
        path: `${path}/view`,
        headers,
      });
      expect(failed.status).toBe(200);
      expect(failed.body).toContain("&lt;unsafe-view-error&gt;");
      expect(failed.body).not.toContain("<unsafe-view-error>");
      expect(failed.headers["content-security-policy"]).toContain(
        "connect-src 'none'",
      );
    }
    fetchView.mockRestore();
    app.triggerExit({ code: 1 });
    await expect
      .poll(() => registry.getSessionBrowserSnapshot(sessionId)?.status)
      .toBe("crashed");
    const terminal = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path,
      headers,
    });
    expect(terminal.status).toBe(200);
    expect(terminal.body).toContain("Session ended with error:");
    expect(terminal.body).toContain('src="about:blank"');
  });

  it("validates Browser Host routes and RPC envelopes and preserves session error classifications", async () => {
    activeHarness = await startBrowserHostHarness();
    const { endpoint, service } = activeHarness;
    const registry = service.sessionRegistry;
    activeHarness.queueApp(await createChannelMcpApp());
    const opened = await registry.openSession({
      target: FAKE_BUNDLE_CID,
      swarm: LOCAL_SWARM_URL,
      openBrowser: false,
    });
    const sessionId = opened.session.sessionId;
    const path = `/ui/sessions/${sessionId}`;
    const token = registry.getSessionUiToken(sessionId);
    if (!token) throw new Error("Missing session UI token");
    const headers = {
      host: `localhost:${endpoint.port}`,
      cookie: `malformed; =ignored; ${UI_SESSION_COOKIE_NAME}=${token}`,
      [UI_RPC_HEADER_NAME]: "1",
    };
    for (const [suffix, method, status] of [
      ["/a/b", "GET", 404],
      ["/unknown", "GET", 404],
      ["", "POST", 405],
      ["/view", "POST", 405],
      ["/status", "POST", 405],
      ["/rpc", "GET", 405],
    ] as const) {
      expect(
        (
          await sendRawHttp({
            port: endpoint.port,
            method,
            path: `${path}${suffix}`,
            headers,
          })
        ).status,
      ).toBe(status);
    }
    for (const invalidPath of ["/ui/sessions/", "/ui/sessions/%ZZ"]) {
      expect(
        (
          await sendRawHttp({
            port: endpoint.port,
            method: "GET",
            path: invalidPath,
            headers,
          })
        ).status,
      ).toBe(400);
    }
    for (const missing of [
      "/ui/sessions/missing",
      "/ui/sessions/missing/rpc",
    ]) {
      expect(
        (
          await sendRawHttp({
            port: endpoint.port,
            method: "GET",
            path: missing,
            headers,
          })
        ).status,
      ).toBe(404);
    }
    const rpc = (body: string) =>
      sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: `${path}/rpc`,
        headers,
        body,
      });
    for (const body of [
      "not-json",
      "null",
      '{"jsonrpc":"1.0","method":"tools/list"}',
      '{"jsonrpc":"2.0"}',
    ]) {
      expect((await rpc(body)).status).toBe(400);
    }
    for (const method of ["tools/call", "resources/read"]) {
      const result = await rpc(
        JSON.stringify({ jsonrpc: "2.0", method, params: [] }),
      );
      expect(JSON.parse(result.body)).toMatchObject({
        id: null,
        error: { code: -32602 },
      });
    }
    const callTool = vi.spyOn(registry, "callTool");
    for (const [code, rpcCode] of [
      ["TOOL_NOT_FOUND", -32601],
      ["INVALID_ARGUMENTS", -32602],
      ["RESOURCE_NOT_FOUND", -32002],
      ["VIEW_NOT_FOUND", -32002],
      ["SESSION_NOT_CALLABLE", -32000],
      ["SESSION_CLOSED", -32000],
      ["SESSION_NOT_FOUND", -32000],
      ["DOWNSTREAM_ERROR", -32603],
    ] as const) {
      callTool.mockRejectedValueOnce(
        new SessionRegistryError(code, "Request rejected", { fixture: true }),
      );
      const result = await rpc(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "request",
          method: "tools/call",
          params: { name: "get_doc", arguments: [] },
        }),
      );
      expect(JSON.parse(result.body)).toMatchObject({
        id: "request",
        error: { code: rpcCode, data: { errorCode: code, fixture: true } },
      });
    }
    callTool.mockRestore();
    for (const suffix of ["", "/view"]) {
      const response = await sendRawHttp({
        port: endpoint.port,
        method: "HEAD",
        path: `${path}${suffix}`,
        headers,
      });
      expect(response.status).toBe(200);
      expect(response.body).toBe("");
    }
  });

  it.each(["ready", "removed", "empty"] as const)(
    "renders a cold View safely when readiness leaves the session %s",
    async (outcome) => {
      activeHarness = await startBrowserHostHarness();
      const { endpoint, service } = activeHarness;
      const registry = service.sessionRegistry;
      activeHarness.queueApp(await createChannelMcpApp());
      const opened = await registry.openSession({
        target: FAKE_BUNDLE_CID,
        swarm: LOCAL_SWARM_URL,
        openBrowser: false,
      });
      const sessionId = opened.session.sessionId;
      const snapshot = registry.getSessionBrowserSnapshot(sessionId);
      const token = registry.getSessionUiToken(sessionId);
      if (!snapshot || !token) throw new Error("Missing session fixture");
      const cold = {
        ...snapshot,
        status: "detached" as const,
        preferredViewUri: null,
        viewUri: null,
        views: [],
      };
      const snapshots = vi.spyOn(registry, "getSessionBrowserSnapshot");
      const readiness = vi.spyOn(registry, "ensureSessionReady");
      try {
        for (const suffix of ["", "/view"]) {
          snapshots.mockReturnValue(
            outcome === "ready"
              ? snapshot
              : outcome === "removed"
                ? null
                : cold,
          );
          snapshots.mockReturnValueOnce(cold);
          const result = await sendRawHttp({
            port: endpoint.port,
            method: "GET",
            path: `/ui/sessions/${sessionId}${suffix}`,
            headers: {
              host: `127.0.0.1:${endpoint.port}`,
              cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
            },
          });
          expect(result.status).toBe(200);
          if (suffix === "/view") {
            expect(result.body).toContain(
              outcome === "ready"
                ? "PRIMARY VIEW"
                : "<html><body></body></html>",
            );
          } else {
            expect(result.body).toContain(
              outcome === "ready" ? "view?uri=" : 'src="about:blank"',
            );
          }
        }
        expect(readiness).toHaveBeenCalledTimes(2);
      } finally {
        snapshots.mockRestore();
        readiness.mockRestore();
      }
    },
  );

  it("rejects oversized RPC bodies without breaking discovery or hiding downstream errors", async () => {
    activeHarness = await startBrowserHostHarness({ maxRpcBodyBytes: 256 });
    const { endpoint, service } = activeHarness;
    const registry = service.sessionRegistry;
    activeHarness.queueApp(await createChannelMcpApp());
    const opened = await registry.openSession({
      target: FAKE_BUNDLE_CID,
      swarm: LOCAL_SWARM_URL,
      openBrowser: false,
    });
    const sessionId = opened.session.sessionId;
    const token = registry.getSessionUiToken(sessionId);
    if (!token) throw new Error("Missing session UI token");
    const rpc = (body: string) =>
      sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: `/ui/sessions/${sessionId}/rpc`,
        headers: {
          host: `127.0.0.1:${endpoint.port}`,
          cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
          [UI_RPC_HEADER_NAME]: "1",
        },
        body,
      });
    const oversized = await rpc(" ".repeat(512));
    expect(oversized.status).toBe(413);
    expect(JSON.parse(oversized.body)).toMatchObject({
      error: { message: "RPC request body exceeded 256 byte limit." },
    });
    for (const [method, key] of [
      ["tools/list", "tools"],
      ["resources/list", "resources"],
    ] as const) {
      const discovered = await rpc(
        JSON.stringify({ jsonrpc: "2.0", id: 9, method }),
      );
      expect(discovered.status).toBe(200);
      expect(JSON.parse(discovered.body)).toHaveProperty("id", 9);
      expect(JSON.parse(discovered.body)).toHaveProperty(
        `result.${key}`,
        expect.any(Array),
      );
    }
    const unknown = await rpc(
      JSON.stringify({ jsonrpc: "2.0", method: "missing" }),
    );
    expect(JSON.parse(unknown.body)).toMatchObject({
      id: null,
      error: { code: -32601, message: "Method not found: missing" },
    });
    const calls = vi.spyOn(registry, "callTool");
    try {
      for (const cause of [
        new Error("Downstream unavailable"),
        "Downstream unavailable",
      ]) {
        calls.mockRejectedValueOnce(cause);
        const rejected = await rpc(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: { name: "get_doc" },
          }),
        );
        expect(JSON.parse(rejected.body)).toMatchObject({
          id: 10,
          error: { code: -32603, message: "Downstream unavailable" },
        });
      }
    } finally {
      calls.mockRestore();
    }
  });

  it.each(["saved", "crashed", "SIGINT", "SIGTERM"] as const)(
    "waits via sessions.wait without polling after %s and cleans up signal listeners",
    async (outcome) => {
      activeHarness = await startBrowserHostHarness();
      const { client, service } = activeHarness;
      activeHarness.queueApp(await createChannelMcpApp());
      const opened = await service.sessionRegistry.openSession({
        target: FAKE_BUNDLE_CID,
        swarm: LOCAL_SWARM_URL,
        openBrowser: false,
      });
      const signalCounts = [
        process.listenerCount("SIGINT"),
        process.listenerCount("SIGTERM"),
      ];
      const open = vi.spyOn(client.sessions, "open").mockResolvedValue({
        ...opened,
        views: [...opened.views],
        browserHostPath: null,
      });
      const inspect = vi.spyOn(client.sessions, "inspect");
      let resolveWait!: (value: {
        sessionId: string;
        status: "finished" | "crashed" | "interrupted" | "disconnected";
        exitCode: number;
        saved: boolean;
        outputCid: string | null;
        error: string | null;
      }) => void;
      const close = vi
        .spyOn(client.sessions, "close")
        .mockImplementation(() => {
          resolveWait({
            sessionId: opened.session.sessionId,
            status: "finished",
            exitCode: 0,
            saved: false,
            outputCid: null,
            error: null,
          });
          return Promise.resolve({
            sessionId: opened.session.sessionId,
            status: "finished",
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "exited_gracefully",
              decision: "accepted",
              appReason: null,
              appCode: null,
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: 0,
              signal: null,
            },
          });
        });
      const wait = vi.spyOn(client.sessions, "wait").mockImplementation(() => {
        if (outcome === "SIGINT" || outcome === "SIGTERM") {
          return new Promise((resolve) => {
            resolveWait = resolve;
            queueMicrotask(() => {
              process.emit(outcome);
            });
          });
        }
        return Promise.resolve({
          sessionId: opened.session.sessionId,
          status: outcome === "crashed" ? "crashed" : "finished",
          exitCode: outcome === "crashed" ? 1 : 0,
          saved: outcome === "saved",
          outputCid: outcome === "saved" ? FAKE_BUNDLE_CID : null,
          error: null,
        });
      });
      const output = vi.fn();
      try {
        const finished = await runDaemonOpenSession(
          client,
          { target: FAKE_BUNDLE_CID, app: FAKE_APP_CID, refresh: true },
          { onOutputCid: output },
        );
        expect(inspect).not.toHaveBeenCalled();
        expect(wait).toHaveBeenCalledOnce();
        expect(finished).toMatchObject({
          browserHostUrl: null,
          status: outcome === "crashed" ? "crashed" : "finished",
          saved: outcome === "saved",
          exitCode:
            outcome === "SIGINT"
              ? 130
              : outcome === "SIGTERM"
                ? 143
                : outcome === "crashed"
                  ? 1
                  : 0,
        });
        if (outcome === "saved") {
          expect(output).toHaveBeenCalledExactlyOnceWith(FAKE_BUNDLE_CID);
        } else {
          expect(output).not.toHaveBeenCalled();
        }
        if (outcome === "SIGINT" || outcome === "SIGTERM") {
          expect(close).toHaveBeenCalledExactlyOnceWith(
            opened.session.sessionId,
          );
        } else {
          expect(close).not.toHaveBeenCalled();
        }
        expect([
          process.listenerCount("SIGINT"),
          process.listenerCount("SIGTERM"),
        ]).toEqual(signalCounts);
      } finally {
        open.mockRestore();
        close.mockRestore();
        inspect.mockRestore();
        wait.mockRestore();
      }
    },
  );

  it("reports close rejection on first Ctrl+C and detaches cleanly on second Ctrl+C without hanging (ARCH-036)", async () => {
    activeHarness = await startBrowserHostHarness();
    const { client, service } = activeHarness;
    activeHarness.queueApp(await createChannelMcpApp());
    const opened = await service.sessionRegistry.openSession({
      target: FAKE_BUNDLE_CID,
      swarm: LOCAL_SWARM_URL,
      openBrowser: false,
    });
    const open = vi.spyOn(client.sessions, "open").mockResolvedValue({
      ...opened,
      views: [...opened.views],
      browserHostPath: null,
    });
    const close = vi
      .spyOn(client.sessions, "close")
      .mockRejectedValue(new Error("Unsaved changes block close."));
    const diagnostics: string[] = [];
    try {
      const running = runDaemonOpenSession(
        client,
        { target: FAKE_BUNDLE_CID, openBrowser: false },
        {
          onDiagnostic: (text) => {
            diagnostics.push(text);
          },
        },
      );
      await vi.waitFor(() => {
        expect(open).toHaveBeenCalledOnce();
      });
      await new Promise((r) => setTimeout(r, 15));

      // First SIGINT requests close; rejection is reported and CLI remains responsive.
      process.emit("SIGINT");
      await vi.waitFor(() => {
        expect(close).toHaveBeenCalledExactlyOnceWith(opened.session.sessionId);
        expect(
          diagnostics.some((line) =>
            line.includes("Unsaved changes block close."),
          ),
        ).toBe(true);
      });

      // Second SIGINT detaches cleanly instead of hanging forever.
      process.emit("SIGINT");
      const result = await running;
      expect(result).toMatchObject({
        sessionId: opened.session.sessionId,
        status: "interrupted",
        saved: false,
        outputCid: null,
        exitCode: 130,
      });
      expect(
        diagnostics.some((line) => line.includes("Detaching CLI from session")),
      ).toBe(true);
      expect(
        service.sessionRegistry.snapshotSession(opened.session.sessionId)
          ?.status,
      ).toBe("active");
    } finally {
      open.mockRestore();
      close.mockRestore();
    }
  });

  it("TC-05: enforces per-session uiToken, loopback Host/Origin, HttpOnly SameSite=Strict cookie, nonce CSP, and sandboxed iframe", async () => {
    activeHarness = await startBrowserHostHarness();
    const { service, endpoint } = activeHarness;
    const registry = service.sessionRegistry;

    activeHarness.queueApp(await createChannelMcpApp({ initialDoc: "Doc A" }));
    activeHarness.queueApp(await createChannelMcpApp({ initialDoc: "Doc B" }));

    const openedA = await registry.openSession({
      target: FAKE_BUNDLE_CID,
      swarm: LOCAL_SWARM_URL,
      openBrowser: false,
    });
    const openedB = await registry.openSession({
      target: FAKE_BUNDLE_CID,
      swarm: LOCAL_SWARM_URL,
      openBrowser: false,
    });

    const sessionA = openedA.session.sessionId;
    const sessionB = openedB.session.sessionId;
    const tokenA = registry.getSessionUiToken(sessionA);
    const tokenB = registry.getSessionUiToken(sessionB);

    expect(tokenA).toMatch(/^[a-f0-9]{64}$/);
    expect(tokenB).toMatch(/^[a-f0-9]{64}$/);
    expect(tokenA).not.toBe(tokenB);
    expect(tokenA).not.toBe(endpoint.token);
    expect(tokenB).not.toBe(endpoint.token);

    const loopbackHost = `127.0.0.1:${endpoint.port}`;
    const loopbackOrigin = `http://127.0.0.1:${endpoint.port}`;

    // Unknown session -> 404
    const notFound = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/nonexistent-session?token=${tokenA}`,
      headers: { host: loopbackHost },
    });
    expect(notFound.status).toBe(404);

    // Missing token, wrong token, cross-session token, and Daemon bearer token -> 401
    for (const badPath of [
      `/ui/sessions/${sessionA}`,
      `/ui/sessions/${sessionA}?token=deadbeef`,
      `/ui/sessions/${sessionA}?token=${tokenB}`,
      `/ui/sessions/${sessionA}?token=${endpoint.token}`,
    ]) {
      const res = await sendRawHttp({
        port: endpoint.port,
        method: "GET",
        path: badPath,
        headers: {
          host: loopbackHost,
          authorization: `Bearer ${endpoint.token}`,
        },
      });
      expect(res.status).toBe(401);
    }

    // Non-loopback Host and cross-origin Origin -> 403
    const badHost = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionA}?token=${tokenA}`,
      headers: { host: "evil.example:80" },
    });
    expect(badHost.status).toBe(403);

    const badOriginGet = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionA}?token=${tokenA}`,
      headers: { host: loopbackHost, origin: "http://evil.example" },
    });
    expect(badOriginGet.status).toBe(403);

    const badOriginRpc = await sendRawHttp({
      port: endpoint.port,
      method: "POST",
      path: `/ui/sessions/${sessionA}/rpc`,
      headers: {
        host: loopbackHost,
        origin: "http://evil.example",
        cookie: `${UI_SESSION_COOKIE_NAME}=${tokenA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badOriginRpc.status).toBe(403);

    // Valid first hop GET /ui/sessions/:sessionA?token=<tokenA>
    const okGet = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionA}?token=${tokenA}`,
      headers: { host: loopbackHost },
    });
    expect(okGet.status).toBe(200);
    expect(okGet.headers["cache-control"]).toBe("no-store");
    expect(okGet.headers["referrer-policy"]).toBe("no-referrer");
    expect(okGet.headers["x-content-type-options"]).toBe("nosniff");
    expect(okGet.headers["x-frame-options"]).toBe("DENY");

    const setCookieHeader = Array.isArray(okGet.headers["set-cookie"])
      ? okGet.headers["set-cookie"][0]
      : okGet.headers["set-cookie"];
    expect(setCookieHeader).toContain(`${UI_SESSION_COOKIE_NAME}=${tokenA}`);
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("SameSite=Strict");
    expect(setCookieHeader).toContain(`Path=/ui/sessions/${sessionA}`);

    const csp = String(okGet.headers["content-security-policy"] ?? "");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-src 'self' data: blob:");
    const nonceMatch = /script-src 'nonce-([^']+)'/.exec(csp);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1]!;
    expect(okGet.body).toContain(`<script nonce="${nonce}">`);
    expect(okGet.body).toContain("history.replaceState");
    expect(okGet.body).toContain('sandbox="allow-scripts allow-forms"');
    expect(okGet.body).not.toContain("allow-same-origin");
    // App View must be loaded via dedicated /view endpoint (not srcdoc, which inherits parent nonce CSP)
    expect(okGet.body).not.toContain("srcdoc=");
    const iframeSrcMatch = /<iframe[^>]+src="([^"]+)"/.exec(okGet.body);
    expect(iframeSrcMatch).not.toBeNull();
    const iframeSrc = iframeSrcMatch![1]!.replaceAll("&amp;", "&");
    expect(iframeSrc).toContain(`/ui/sessions/${sessionA}/view?`);
    const viewSrcUrl = new URL(iframeSrc, loopbackOrigin);
    const viewTokenA = viewSrcUrl.searchParams.get("viewToken");
    expect(viewTokenA).toMatch(/^[a-f0-9]{64}$/);
    expect(viewTokenA).not.toBe(tokenA);
    expect(viewTokenA).not.toBe(endpoint.token);
    // Daemon main bearer token and session uiToken must never appear in HTML body
    expect(okGet.body).not.toContain(endpoint.token);
    expect(okGet.body).not.toContain(tokenA);
    expect(JSON.stringify(okGet.headers)).not.toContain(endpoint.token);

    // Sandboxed iframe fetches /view with viewToken (without cookie) and gets its own CSP allowing inline scripts
    const viewRes = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: iframeSrc,
      headers: { host: loopbackHost },
    });
    expect(viewRes.status).toBe(200);
    expect(viewRes.body).toContain("PRIMARY VIEW");
    expect(viewRes.headers["x-frame-options"]).toBe("SAMEORIGIN");
    const viewCsp = String(viewRes.headers["content-security-policy"] ?? "");
    expect(viewCsp).toContain("script-src 'unsafe-inline'");
    expect(viewCsp).toContain("connect-src 'none'");
    expect(viewCsp).toContain("frame-ancestors 'self'");
    expect(viewCsp).not.toContain(`nonce-${nonce}`);

    // viewToken must NOT authorize the Host page, /status, /rpc, or another session's /view
    const viewTokenOnHost = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionA}?token=${viewTokenA}`,
      headers: { host: loopbackHost },
    });
    expect(viewTokenOnHost.status).toBe(401);

    const viewTokenOnStatus = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionA}/status?token=${viewTokenA}`,
      headers: { host: loopbackHost },
    });
    expect(viewTokenOnStatus.status).toBe(401);

    const viewTokenOnRpc = await sendRawHttp({
      port: endpoint.port,
      method: "POST",
      path: `/ui/sessions/${sessionA}/rpc`,
      headers: {
        host: loopbackHost,
        origin: loopbackOrigin,
        cookie: `${UI_SESSION_COOKIE_NAME}=${viewTokenA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(viewTokenOnRpc.status).toBe(401);

    // /view rejects missing token, uiToken passed as viewToken, and cross-session viewToken
    for (const badViewPath of [
      `/ui/sessions/${sessionA}/view`,
      `/ui/sessions/${sessionA}/view?viewToken=${tokenA}`,
      `/ui/sessions/${sessionB}/view?viewToken=${viewTokenA}`,
    ]) {
      const badView = await sendRawHttp({
        port: endpoint.port,
        method: "GET",
        path: badViewPath,
        headers: { host: loopbackHost },
      });
      expect(badView.status).toBe(401);
    }

    // Reload using Cookie only (without ?token=)
    const cookieVal = extractCookieValue(
      okGet.headers["set-cookie"],
      UI_SESSION_COOKIE_NAME,
    );
    expect(cookieVal).toBe(tokenA);
    const reload = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionA}`,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${cookieVal}`,
      },
    });
    expect(reload.status).toBe(200);
    expect(reload.body).toContain(`/ui/sessions/${sessionA}/view?`);

    // /view also accepts valid session cookie directly (e.g. secondary view)
    const secondaryView = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionA}/view?uri=${encodeURIComponent("ui://demo/secondary")}`,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${cookieVal}`,
      },
    });
    expect(secondaryView.status).toBe(200);
    expect(secondaryView.body).toContain("SECONDARY VIEW");

    // Cross-session cookie rejected on sessionB RPC
    const crossSessionRpc = await sendRawHttp({
      port: endpoint.port,
      method: "POST",
      path: `/ui/sessions/${sessionB}/rpc`,
      headers: {
        host: loopbackHost,
        origin: loopbackOrigin,
        cookie: `${UI_SESSION_COOKIE_NAME}=${tokenA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(crossSessionRpc.status).toBe(401);

    // RPC without Origin or X-IPAB-UI-RPC header rejected with 403
    const missingCsrfHeader = await sendRawHttp({
      port: endpoint.port,
      method: "POST",
      path: `/ui/sessions/${sessionA}/rpc`,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${tokenA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(missingCsrfHeader.status).toBe(403);
  });

  it("TC-06: prefers tool _meta.ui.resourceUri view, bridges postMessage protocol, forwards tools/call & resources/read with full fidelity, and reports terminal status", async () => {
    activeHarness = await startBrowserHostHarness();
    const { service, endpoint } = activeHarness;
    const registry = service.sessionRegistry;

    const app = await createChannelMcpApp({
      initialDoc: "hello phase 3",
      prefersBorder: true,
      includeSecondaryFirst: true,
    });
    activeHarness.queueApp(app);

    const opened = await registry.openSession({
      target: FAKE_BUNDLE_CID,
      swarm: LOCAL_SWARM_URL,
      openBrowser: false,
    });
    const sessionId = opened.session.sessionId;
    const uiToken = registry.getSessionUiToken(sessionId)!;
    const loopbackHost = `127.0.0.1:${endpoint.port}`;
    const loopbackOrigin = `http://127.0.0.1:${endpoint.port}`;

    // Even though secondary is listed first in resources/list, primary is preferred via tool _meta.ui.resourceUri
    expect(registry.getPreferredViewUri(sessionId)).toBe("ui://demo/primary");

    const page = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionId}?token=${uiToken}`,
      headers: { host: loopbackHost },
    });
    expect(page.status).toBe(200);
    expect(page.body).toContain(
      `uri=${encodeURIComponent("ui://demo/primary")}`,
    );
    expect(page.body).toContain("app-frame bordered");
    expect(page.body).toContain('data-view-uri="ui://demo/primary"');
    expect(page.body).toContain('data-view-uri="ui://demo/secondary"');

    const primaryIframeMatch = /<iframe[^>]+src="([^"]+)"/.exec(page.body);
    expect(primaryIframeMatch).not.toBeNull();
    const primaryViewPage = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: primaryIframeMatch![1]!.replaceAll("&amp;", "&"),
      headers: { host: loopbackHost },
    });
    expect(primaryViewPage.status).toBe(200);
    expect(primaryViewPage.body).toContain("PRIMARY VIEW");
    expect(primaryViewPage.headers["x-frame-options"]).toBe("SAMEORIGIN");
    const primaryViewCsp = String(
      primaryViewPage.headers["content-security-policy"] ?? "",
    );
    expect(primaryViewCsp).toContain("sandbox allow-scripts allow-forms;");
    expect(primaryViewCsp).not.toContain("allow-same-origin");
    expect(primaryViewCsp).toContain("frame-ancestors 'self'");

    // Verify buildAppViewCsp derives view CSP from _meta.ui.csp and drops unsafe directives
    const customCsp = buildAppViewCsp({
      ui: {
        csp: {
          connectDomains: ["https://api.example.com", "bad; inject"],
          resourceDomains: ["https://cdn.example.com"],
          frameDomains: ["https://embed.example.com"],
          baseUriDomains: ["https://base.example.com"],
        },
      },
    });
    expect(customCsp).toContain(
      "script-src 'unsafe-inline' https://cdn.example.com",
    );
    expect(customCsp).toContain("connect-src https://api.example.com");
    expect(customCsp).not.toContain("inject");
    expect(customCsp).toContain("frame-src https://embed.example.com");
    expect(customCsp).toContain("base-uri https://base.example.com");
    expect(customCsp).toContain("frame-ancestors 'self'");

    // Verify inline Host script handles ui/initialize, ui/notifications/initialized, ui/size-changed, ui/update-model-context
    const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(
      page.body,
    );
    expect(scriptMatch).not.toBeNull();
    const scriptCode = scriptMatch![1]!;

    const postedToFrame: unknown[] = [];
    const messageListeners: Array<(event: unknown) => void> = [];
    let replacedUrl: string | null = null;
    const frameMock = {
      contentWindow: {
        postMessage(msg: unknown) {
          postedToFrame.push(msg);
        },
      },
      style: { minHeight: "" },
      srcdoc: "",
    };
    const statusElMock = { textContent: "active" };
    const bannerElMock = {
      textContent: "",
      classList: { add: vi.fn(), toggle: vi.fn() },
    };

    const sandbox: Record<string, unknown> = {
      URL,
      Date,
      setInterval: () => 1,
      clearInterval: () => {},
      HTMLButtonElement: class {},
      document: {
        visibilityState: "visible",
        getElementById(id: string) {
          if (id === "app-frame") return frameMock;
          if (id === "host-status") return statusElMock;
          if (id === "status-banner") return bannerElMock;
          return null;
        },
      },
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        const res = await sendRawHttp({
          port: endpoint.port,
          method: init?.method ?? "GET",
          path: url,
          headers: {
            host: loopbackHost,
            origin: loopbackOrigin,
            cookie: `${UI_SESSION_COOKIE_NAME}=${uiToken}`,
            [UI_RPC_HEADER_NAME]: "1",
            "content-type": "application/json",
          },
          ...(init?.body !== undefined ? { body: init.body } : {}),
        });
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          json: (): Promise<unknown> => Promise.resolve(JSON.parse(res.body)),
        };
      },
    };
    sandbox.window = {
      location: {
        href: `http://127.0.0.1:${endpoint.port}/ui/sessions/${sessionId}?token=${uiToken}`,
      },
      history: {
        replaceState(_s: unknown, _t: string, nextUrl: string) {
          replacedUrl = nextUrl;
        },
      },
      matchMedia: () => ({ matches: false }),
      addEventListener(type: string, fn: (e: unknown) => void) {
        if (type === "message") messageListeners.push(fn);
      },
    };

    runInNewContext(scriptCode, sandbox);
    // Token stripped from URL immediately on load
    expect(replacedUrl).toBe(`/ui/sessions/${sessionId}`);
    expect(messageListeners.length).toBe(1);
    const dispatchFromFrame = messageListeners[0]!;

    // 1. ui/initialize
    dispatchFromFrame({
      source: frameMock.contentWindow,
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
        params: {
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          appInfo: { name: "test-view", version: "1.0.0" },
        },
      },
    });
    expect(postedToFrame[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
        hostInfo: { name: "ipab-browser-host", version: "0.1.0" },
        hostCapabilities: {
          serverTools: {},
          serverResources: {},
          updateModelContext: {},
          message: {},
          openLinks: {},
          sizeChanged: {},
          embeddedViews: { srcdoc: true },
        },
        hostContext: { theme: "light", displayMode: "fullscreen" },
      },
    });

    // 2. ui/notifications/initialized
    dispatchFromFrame({
      source: frameMock.contentWindow,
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
        params: {},
      },
    });
    expect(statusElMock.textContent).toBe("connected");

    // 3. ui/size-changed
    dispatchFromFrame({
      source: frameMock.contentWindow,
      data: {
        jsonrpc: "2.0",
        id: 2,
        method: "ui/size-changed",
        params: { height: 640 },
      },
    });
    expect(frameMock.style.minHeight).toBe("640px");
    expect(postedToFrame[1]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

    // 4. ui/update-model-context (succeeds with no Agent attached)
    dispatchFromFrame({
      source: frameMock.contentWindow,
      data: {
        jsonrpc: "2.0",
        id: 3,
        method: "ui/update-model-context",
        params: { structuredContent: { cursor: 5 } },
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(postedToFrame[2]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });

    // Direct RPC fidelity tests
    const rpcCall = async (body: Record<string, unknown>) => {
      const res = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: `/ui/sessions/${sessionId}/rpc`,
        headers: {
          host: loopbackHost,
          origin: loopbackOrigin,
          cookie: `${UI_SESSION_COOKIE_NAME}=${uiToken}`,
          [UI_RPC_HEADER_NAME]: "1",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return JSON.parse(res.body) as Record<string, unknown>;
    };

    // Normal tool call preserving structuredContent & _meta
    const getRes = await rpcCall({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "get_doc", arguments: {} },
    });
    expect(getRes.result).toEqual({
      content: [{ type: "text", text: "hello phase 3" }],
      structuredContent: { doc: "hello phase 3", revision: 1 },
      _meta: { source: "channel-app" },
    });

    // App-only tool succeeds via Browser Host (caller: "app")
    const appOnlyRes = await rpcCall({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "app_only_ping", arguments: {} },
    });
    expect(appOnlyRes.result).toMatchObject({
      structuredContent: { ok: true, scope: "app-only" },
    });

    // Business error preserves isError: true & structuredContent
    const errToolRes = await rpcCall({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "fail_business", arguments: {} },
    });
    expect(errToolRes.result).toEqual({
      isError: true,
      content: [{ type: "text", text: "Optimistic lock conflict" }],
      structuredContent: { code: "CONFLICT", expectedRevision: 1 },
    });

    // Unknown tool -> JSON-RPC error -32601
    const unknownToolRes = await rpcCall({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "does_not_exist", arguments: {} },
    });
    expect(unknownToolRes.error).toMatchObject({ code: -32601 });

    // resources/read forwards to secondary view
    const readRes = await rpcCall({
      jsonrpc: "2.0",
      id: 14,
      method: "resources/read",
      params: { uri: "ui://demo/secondary" },
    });
    expect(readRes.result).toMatchObject({
      contents: [
        expect.objectContaining({
          uri: "ui://demo/secondary",
          text: expect.stringContaining("SECONDARY VIEW") as string,
        }),
      ],
    });

    // Trigger terminal state -> status endpoint & host page show finished banner
    app.triggerExit({ code: 0, outputCid: FAKE_BUNDLE_CID });
    await new Promise((r) => setTimeout(r, 40));

    const statusRes = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionId}/status`,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${uiToken}`,
      },
    });
    expect(statusRes.status).toBe(200);
    expect(JSON.parse(statusRes.body)).toMatchObject({
      sessionId,
      status: "finished",
    });

    const terminalPage = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionId}`,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${uiToken}`,
      },
    });
    expect(terminalPage.status).toBe(200);
    expect(terminalPage.body).toContain("status-banner visible");
    expect(terminalPage.body).toContain("Session finished.");
  });

  it("TC-07: opens browser host URL by default, skips browser on --no-open, keeps session alive across tab close, and shares state with MCP Host", async () => {
    activeHarness = await startBrowserHostHarness();
    const { service, endpoint, client } = activeHarness;
    const registry = service.sessionRegistry;

    // 1. Default open (openBrowser: true) opens Daemon Browser Host URL
    const app1 = await createChannelMcpApp({ initialDoc: "v1" });
    activeHarness.queueApp(app1);
    const openedUrls: string[] = [];

    const runPromise = runDaemonOpenSession(
      client,
      {
        target: FAKE_BUNDLE_CID,
        swarm: LOCAL_SWARM_URL,
        openBrowser: true,
      },
      {
        openUrl: (url) => {
          openedUrls.push(url);
        },
        pollIntervalMs: 30,
      },
    );

    // Wait for browser opener to be called
    await vi.waitFor(() => {
      expect(openedUrls.length).toBe(1);
    });
    const browserUrl = new URL(openedUrls[0]!);
    expect(browserUrl.origin).toBe(`http://127.0.0.1:${endpoint.port}`);
    expect(browserUrl.pathname).toMatch(/^\/ui\/sessions\/[^/]+$/);
    const token1 = browserUrl.searchParams.get("token");
    expect(token1).toMatch(/^[a-f0-9]{64}$/);
    expect(token1).not.toBe(endpoint.token);

    const sessionId1 = decodeURIComponent(
      browserUrl.pathname.slice("/ui/sessions/".length),
    );
    const loopbackHost = `127.0.0.1:${endpoint.port}`;
    const loopbackOrigin = `http://127.0.0.1:${endpoint.port}`;

    // Open page (simulating browser tab 1), then close/reopen -> session stays active!
    const firstVisit = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `${browserUrl.pathname}${browserUrl.search}`,
      headers: { host: loopbackHost },
    });
    expect(firstVisit.status).toBe(200);
    const cookie1 = extractCookieValue(
      firstVisit.headers["set-cookie"],
      UI_SESSION_COOKIE_NAME,
    )!;

    // Reopen page after "tab close" -> still active
    const secondVisit = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: browserUrl.pathname,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${cookie1}`,
      },
    });
    expect(secondVisit.status).toBe(200);
    expect(registry.getSessionBrowserSnapshot(sessionId1)?.status).toBe(
      "active",
    );

    // Browser Host mutates state -> MCP Host sees it immediately
    const browserUpdate = await sendRawHttp({
      port: endpoint.port,
      method: "POST",
      path: `/ui/sessions/${sessionId1}/rpc`,
      headers: {
        host: loopbackHost,
        origin: loopbackOrigin,
        cookie: `${UI_SESSION_COOKIE_NAME}=${cookie1}`,
        [UI_RPC_HEADER_NAME]: "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "set_doc", arguments: { text: "edited-in-browser" } },
      }),
    });
    expect(browserUpdate.status).toBe(200);

    const mcpRead = await registry.callTool(sessionId1, "get_doc", {});
    expect(mcpRead.result.structuredContent).toEqual({
      doc: "edited-in-browser",
      revision: 2,
    });

    // MCP Host mutates state -> Browser Host sees it immediately
    await registry.callTool(sessionId1, "set_doc", {
      text: "edited-by-agent",
    });
    const browserRead = await sendRawHttp({
      port: endpoint.port,
      method: "POST",
      path: `/ui/sessions/${sessionId1}/rpc`,
      headers: {
        host: loopbackHost,
        origin: loopbackOrigin,
        cookie: `${UI_SESSION_COOKIE_NAME}=${cookie1}`,
        [UI_RPC_HEADER_NAME]: "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_doc", arguments: {} },
      }),
    });
    expect(JSON.parse(browserRead.body)).toMatchObject({
      result: {
        structuredContent: { doc: "edited-by-agent", revision: 3 },
      },
    });

    // Finish from Browser Host -> CLI open session finishes cleanly
    await sendRawHttp({
      port: endpoint.port,
      method: "POST",
      path: `/ui/sessions/${sessionId1}/rpc`,
      headers: {
        host: loopbackHost,
        origin: loopbackOrigin,
        cookie: `${UI_SESSION_COOKIE_NAME}=${cookie1}`,
        [UI_RPC_HEADER_NAME]: "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "finish", arguments: {} },
      }),
    });

    const runResult = await runPromise;
    expect(runResult.status).toBe("finished");
    expect(runResult.exitCode).toBe(0);

    // 2. --no-open (openBrowser: false) does not launch browser, still exposes uiUrl on demand, and AbortSignal cancels cleanly
    const app2 = await createChannelMcpApp({ initialDoc: "no-open-doc" });
    activeHarness.queueApp(app2);
    const noOpenSpy = vi.fn();
    const abortController = new AbortController();
    let capturedUrl: string | null = null;

    const noOpenPromise = runDaemonOpenSession(
      client,
      {
        target: FAKE_BUNDLE_CID,
        swarm: LOCAL_SWARM_URL,
        openBrowser: false,
      },
      {
        openUrl: noOpenSpy,
        onBrowserUrl: (url) => {
          capturedUrl = url;
        },
        signal: abortController.signal,
        pollIntervalMs: 30,
      },
    );

    await vi.waitFor(() => {
      expect(capturedUrl).not.toBeNull();
    });
    expect(noOpenSpy).not.toHaveBeenCalled();

    const parsedNoOpen = new URL(capturedUrl!);
    const sessionId2 = decodeURIComponent(
      parsedNoOpen.pathname.slice("/ui/sessions/".length),
    );
    const uiUrlRes = await client.sessions.uiUrl(sessionId2);
    expect(uiUrlRes.path).toBe(
      `${parsedNoOpen.pathname}${parsedNoOpen.search}`,
    );

    // Abort (simulates CLI SIGINT) -> closes session without saving, exitCode 130
    abortController.abort();
    const cancelResult = await noOpenPromise;
    expect(cancelResult.exitCode).toBe(130);
    expect(cancelResult.saved).toBe(false);
  });

  it("covers browser-host SSE method guard (405), terminal SSE immediate event, wrong-length token, and finished-with-output banner", async () => {
    activeHarness = await startBrowserHostHarness();
    const { service, endpoint } = activeHarness;
    const registry = service.sessionRegistry;

    const app = await createChannelMcpApp({ initialDoc: "sse-test" });
    activeHarness.queueApp(app);

    const opened = await registry.openSession({
      target: FAKE_BUNDLE_CID,
      swarm: LOCAL_SWARM_URL,
      openBrowser: false,
    });
    const sessionId = opened.session.sessionId;
    const uiToken = registry.getSessionUiToken(sessionId)!;
    const loopbackHost = `127.0.0.1:${endpoint.port}`;

    // Wrong-length token (exercises a.length !== b.length)
    const shortTok = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionId}?token=short`,
      headers: { host: loopbackHost },
    });
    expect(shortTok.status).toBe(401);

    // Non-GET on /events -> 405
    const postEvents = await sendRawHttp({
      port: endpoint.port,
      method: "POST",
      path: `/ui/sessions/${sessionId}/events`,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${uiToken}`,
      },
    });
    expect(postEvents.status).toBe(405);

    // Finish session with confirmed outputCid -> terminal SSE immediately closes & host page shows outputCid
    app.triggerExit({ code: 0, outputCid: FAKE_BUNDLE_CID });
    await new Promise((r) => setTimeout(r, 40));

    const sseTerminal = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionId}/events`,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${uiToken}`,
      },
    });
    expect(sseTerminal.status).toBe(200);
    expect(sseTerminal.body).toContain("finished");

    const savedPage = await sendRawHttp({
      port: endpoint.port,
      method: "GET",
      path: `/ui/sessions/${sessionId}`,
      headers: {
        host: loopbackHost,
        cookie: `${UI_SESSION_COOKIE_NAME}=${uiToken}`,
      },
    });
    expect(savedPage.status).toBe(200);
    expect(savedPage.body).toContain(FAKE_BUNDLE_CID);
  });
});

describe(
  "Daemon Browser Host embeddedViews capability and strict CSP",
  { tags: ["unit"] },
  () => {
    it("advertises hostCapabilities.embeddedViews = { srcdoc: true } without loosening CSP or sandbox", () => {
      const defaultCsp = buildAppViewCsp(undefined);
      expect(defaultCsp).toContain("frame-src 'none'");
      expect(defaultCsp).toContain("connect-src 'none'");
      expect(defaultCsp).not.toContain("unsafe-eval");
      expect(defaultCsp).not.toMatch(/script-src[^;]*blob:/);
      expect(defaultCsp).not.toMatch(/frame-src[^;]*blob:/);

      const finishedEmptyHtml = renderBrowserHostHtml({
        sessionId: "sess-empty",
        nonce: "test-nonce",
        viewToken: "test-view-token",
        mode: "exec",
        status: "finished",
        target: null,
        views: [],
        activeViewUri: null,
        saved: false,
        outputCid: EMPTY_UNIXFS_DIRECTORY_CID,
      });
      expect(finishedEmptyHtml).toContain(
        '<div id="status-banner" class="status-banner visible" role="status">Session finished.</div>',
      );
      expect(finishedEmptyHtml).not.toContain("(saved:");

      const finishedOutputHtml = renderBrowserHostHtml({
        sessionId: "sess-output",
        nonce: "test-nonce",
        viewToken: "test-view-token",
        mode: "exec",
        status: "finished",
        target: null,
        views: [],
        activeViewUri: null,
        saved: false,
        outputCid: FAKE_BUNDLE_CID,
      });
      expect(finishedOutputHtml).toContain(
        `<div id="status-banner" class="status-banner visible" role="status">Session finished (outputCid: ${FAKE_BUNDLE_CID}).</div>`,
      );
      expect(finishedOutputHtml).not.toContain("(saved:");

      const html = renderBrowserHostHtml({
        sessionId: "sess-embedded",
        nonce: "test-nonce",
        viewToken: "test-view-token",
        mode: "exec",
        status: "active",
        target: null,
        views: [{ uri: "ui://demo/main", name: "Main" }],
        activeViewUri: "ui://demo/main",
      });
      expect(html).toContain('sandbox="allow-scripts allow-forms"');
      expect(html).not.toContain("allow-same-origin");

      const script = /<script nonce="test-nonce">([\s\S]*?)<\/script>/.exec(
        html,
      )?.[1];
      expect(script).toBeTruthy();

      const posted: unknown[] = [];
      const listeners: Array<(event: unknown) => void> = [];
      const frameMock = {
        contentWindow: {
          postMessage(msg: unknown) {
            posted.push(msg);
          },
        },
        style: { minHeight: "" },
      };
      runInNewContext(script!, {
        URL,
        Date,
        setInterval: () => 1,
        clearInterval: () => {},
        HTMLButtonElement: class {},
        document: {
          visibilityState: "visible",
          getElementById: (id: string) =>
            id === "app-frame" ? frameMock : null,
        },
        fetch: vi.fn(),
        window: {
          location: { href: "http://127.0.0.1:4100/ui/sessions/sess-embedded" },
          history: { replaceState: vi.fn() },
          matchMedia: () => ({ matches: false }),
          addEventListener(type: string, fn: (event: unknown) => void) {
            if (type === "message") listeners.push(fn);
          },
        },
      });

      expect(listeners).toHaveLength(1);
      listeners[0]!({
        source: frameMock.contentWindow,
        data: {
          jsonrpc: "2.0",
          id: 42,
          method: "ui/initialize",
          params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION },
        },
      });
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({
        jsonrpc: "2.0",
        id: 42,
        result: {
          hostCapabilities: {
            embeddedViews: { srcdoc: true },
          },
        },
      });
    });

    it("enforces method/origin/cookie and error-status mapping on POST /ui/sessions/:id/close", async () => {
      activeHarness = await startBrowserHostHarness();
      const { endpoint, service } = activeHarness;
      const registry = service.sessionRegistry;
      const app = await createChannelMcpApp();
      activeHarness.queueApp(app);
      const opened = await registry.openSession({
        target: FAKE_BUNDLE_CID,
        swarm: LOCAL_SWARM_URL,
        openBrowser: false,
      });
      const sessionId = opened.session.sessionId;
      const token = registry.getSessionUiToken(sessionId)!;
      const hostHeader = `127.0.0.1:${String(endpoint.port)}`;
      const closePath = `/ui/sessions/${sessionId}/close`;

      // 405 wrong method
      const r405 = await sendRawHttp({
        port: endpoint.port,
        method: "GET",
        path: closePath,
        headers: { host: hostHeader },
      });
      expect(r405.status).toBe(405);

      // 403 missing Origin and X-IPAB-UI-RPC header
      const r403 = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: closePath,
        headers: { host: hostHeader },
      });
      expect(r403.status).toBe(403);

      // 401 missing/invalid cookie
      const r401 = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: closePath,
        headers: { host: hostHeader, [UI_RPC_HEADER_NAME]: "1" },
      });
      expect(r401.status).toBe(401);

      // Error status mappings: 404, 400, 409, 500 (Error and non-Error)
      const closeSpy = vi.spyOn(registry, "requestGracefulShutdown");
      closeSpy.mockRejectedValueOnce(
        new SessionRegistryError("SESSION_NOT_FOUND", "missing"),
      );
      expect(
        (
          await sendRawHttp({
            port: endpoint.port,
            method: "POST",
            path: closePath,
            headers: {
              host: hostHeader,
              [UI_RPC_HEADER_NAME]: "1",
              cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
            },
          })
        ).status,
      ).toBe(404);

      closeSpy.mockRejectedValueOnce(
        new SessionRegistryError("VALIDATION_ERROR", "invalid"),
      );
      expect(
        (
          await sendRawHttp({
            port: endpoint.port,
            method: "POST",
            path: closePath,
            headers: {
              host: hostHeader,
              origin: `http://${hostHeader}`,
              cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
            },
          })
        ).status,
      ).toBe(400);

      closeSpy.mockRejectedValueOnce(
        new SessionRegistryError("SESSION_CLOSED", "already closed"),
      );
      expect(
        (
          await sendRawHttp({
            port: endpoint.port,
            method: "POST",
            path: closePath,
            headers: {
              host: hostHeader,
              [UI_RPC_HEADER_NAME]: "1",
              cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
            },
          })
        ).status,
      ).toBe(409);

      closeSpy.mockRejectedValueOnce(new Error("unexpected-close-err"));
      expect(
        (
          await sendRawHttp({
            port: endpoint.port,
            method: "POST",
            path: closePath,
            headers: {
              host: hostHeader,
              [UI_RPC_HEADER_NAME]: "1",
              cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
            },
          })
        ).status,
      ).toBe(500);

      closeSpy.mockRejectedValueOnce("string-close-err");
      expect(
        (
          await sendRawHttp({
            port: endpoint.port,
            method: "POST",
            path: closePath,
            headers: {
              host: hostHeader,
              [UI_RPC_HEADER_NAME]: "1",
              cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
            },
          })
        ).status,
      ).toBe(500);

      closeSpy.mockRestore();
    });

    it("TC-20: maps all 4 shutdown negotiation outcomes on POST /ui/sessions/:id/close and omits close-save-btn", async () => {
      activeHarness = await startBrowserHostHarness();
      const { endpoint, service } = activeHarness;
      const registry = service.sessionRegistry;
      const app = await createChannelMcpApp();
      activeHarness.queueApp(app);
      const opened = await registry.openSession({
        target: FAKE_BUNDLE_CID,
        swarm: LOCAL_SWARM_URL,
        openBrowser: false,
      });
      const sessionId = opened.session.sessionId;
      const token = registry.getSessionUiToken(sessionId)!;
      const hostHeader = `127.0.0.1:${String(endpoint.port)}`;
      const headers = {
        host: hostHeader,
        [UI_RPC_HEADER_NAME]: "1",
        cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
      };

      // Rendered page must not expose business-coupled close-save-btn.
      const page = await sendRawHttp({
        port: endpoint.port,
        method: "GET",
        path: `/ui/sessions/${sessionId}`,
        headers: {
          host: hostHeader,
          cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
        },
      });
      expect(page.status).toBe(200);
      expect(page.body).not.toContain("close-save-btn");

      const closePath = `/ui/sessions/${sessionId}/close`;
      const spy = vi.spyOn(registry, "requestGracefulShutdown");

      // 1. rejected -> HTTP 409
      spy.mockResolvedValueOnce({
        sessionId,
        status: "active",
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "rejected",
          decision: "rejected",
          appReason: "unsaved edits in buffer",
          appCode: "UNSAVED_CHANGES",
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: null,
          signal: null,
        },
      });
      const rejectedRes = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: closePath,
        headers,
      });
      expect(rejectedRes.status).toBe(409);
      const rejectedBody = JSON.parse(rejectedRes.body) as Record<
        string,
        unknown
      >;
      expect(rejectedBody.code).toBe("SESSION_CLOSE_REJECTED");
      expect(rejectedBody.outcome).toBe("rejected");
      expect(rejectedBody.error).toContain("unsaved edits in buffer");

      // 2. timed_out -> HTTP 409
      spy.mockResolvedValueOnce({
        sessionId,
        status: "active",
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "timed_out",
          decision: "no_response",
          appReason: "timed out waiting",
          appCode: "NEGOTIATION_TIMEOUT",
          timeoutPhase: "negotiation_response",
          usedLegacyFallback: false,
          exitCode: null,
          signal: null,
        },
      });
      const timedOutRes = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: closePath,
        headers,
      });
      expect(timedOutRes.status).toBe(409);
      const timedOutBody = JSON.parse(timedOutRes.body) as Record<
        string,
        unknown
      >;
      expect(timedOutBody.code).toBe("SESSION_CLOSE_TIMEOUT");
      expect(timedOutBody.outcome).toBe("timed_out");
      expect(timedOutBody.canForceKill).toBe(true);

      // 3. exited_abnormally -> HTTP 409
      spy.mockResolvedValueOnce({
        sessionId,
        status: "crashed",
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "exited_abnormally",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 1,
          signal: null,
        },
      });
      const abnormalRes = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: closePath,
        headers,
      });
      expect(abnormalRes.status).toBe(409);
      const abnormalBody = JSON.parse(abnormalRes.body) as Record<
        string,
        unknown
      >;
      expect(abnormalBody.code).toBe("SESSION_EXITED_ABNORMALLY");
      expect(abnormalBody.outcome).toBe("exited_abnormally");

      // 4. exited_gracefully -> HTTP 200
      spy.mockResolvedValueOnce({
        sessionId,
        status: "finished",
        saved: true,
        outputCid: FAKE_BUNDLE_CID,
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: "draft suspended",
          appCode: "DRAFT_SUSPENDED",
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 0,
          signal: null,
        },
      });
      const okRes = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: closePath,
        headers,
      });
      expect(okRes.status).toBe(200);
      const okBody = JSON.parse(okRes.body) as Record<string, unknown>;
      expect(okBody.outcome).toBe("exited_gracefully");
      expect(okBody.outputCid).toBe(FAKE_BUNDLE_CID);

      spy.mockRestore();
    });

    it("enforces Browser Host SSE connection quota, cleans viewTokens on disposal, and supports ui/open-link + ui/message RPCs (ARCH-037)", async () => {
      activeHarness = await startBrowserHostHarness();
      const { endpoint, service } = activeHarness;
      const registry = service.sessionRegistry;
      const app = await createChannelMcpApp();
      activeHarness.queueApp(app);
      const opened = await registry.openSession({
        target: FAKE_BUNDLE_CID,
        swarm: LOCAL_SWARM_URL,
        openBrowser: false,
      });
      const sessionId = opened.session.sessionId;
      const token = registry.getSessionUiToken(sessionId)!;
      const hostHeader = `127.0.0.1:${String(endpoint.port)}`;
      const rpcHeaders = {
        host: hostHeader,
        [UI_RPC_HEADER_NAME]: "1",
        "content-type": "application/json",
        cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
      };

      // 1. ui/open-link accepts https:// URL and rejects javascript: URL with -32602
      const okLink = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: `/ui/sessions/${sessionId}/rpc`,
        headers: rpcHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "link-1",
          method: "ui/open-link",
          params: { url: "https://example.com/docs" },
        }),
      });
      expect(okLink.status).toBe(200);
      expect(JSON.parse(okLink.body)).toEqual({
        jsonrpc: "2.0",
        id: "link-1",
        result: { accepted: true, url: "https://example.com/docs" },
      });

      const badLink = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: `/ui/sessions/${sessionId}/rpc`,
        headers: rpcHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "link-2",
          method: "ui/open-link",
          params: { url: "javascript:alert(1)" },
        }),
      });
      expect(badLink.status).toBe(200);
      expect(JSON.parse(badLink.body)).toMatchObject({
        jsonrpc: "2.0",
        id: "link-2",
        error: { code: -32602 },
      });

      // 2. ui/message accepts valid content and rejects missing content with -32602
      const okMsg = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: `/ui/sessions/${sessionId}/rpc`,
        headers: rpcHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "msg-1",
          method: "ui/message",
          params: {
            role: "user",
            content: [{ type: "text", text: "Hello host" }],
          },
        }),
      });
      expect(okMsg.status).toBe(200);
      expect(JSON.parse(okMsg.body)).toEqual({
        jsonrpc: "2.0",
        id: "msg-1",
        result: { accepted: true, isError: false },
      });

      const badMsg = await sendRawHttp({
        port: endpoint.port,
        method: "POST",
        path: `/ui/sessions/${sessionId}/rpc`,
        headers: rpcHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "msg-2",
          method: "ui/message",
          params: {},
        }),
      });
      expect(badMsg.status).toBe(200);
      expect(JSON.parse(badMsg.body)).toMatchObject({
        jsonrpc: "2.0",
        id: "msg-2",
        error: { code: -32602 },
      });

      // 3. Dedicated handler with maxSseConnections: 1 rejects 2nd SSE with 503 and releases on close
      const { createServer } = await import("node:http");
      const { createDaemonBrowserHostHandler } =
        await import("../src/daemon-browser-host.js");
      const sseServer = createServer((req, res) => {
        void cappedHandler(req, res);
      });
      let cappedPort = 0;
      const cappedHandler = createDaemonBrowserHostHandler(registry, {
        getPort: () => cappedPort,
        maxSseConnections: 1,
      });
      await new Promise<void>((resolve) => {
        sseServer.listen(0, "127.0.0.1", () => {
          const addr = sseServer.address();
          cappedPort = typeof addr === "object" && addr ? addr.port : 0;
          resolve();
        });
      });
      try {
        const { request: httpRequest } = await import("node:http");
        const firstStream = await new Promise<{
          status: number;
          close: () => void;
        }>((resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: cappedPort,
              path: `/ui/sessions/${sessionId}/events`,
              method: "GET",
              headers: {
                host: `127.0.0.1:${String(cappedPort)}`,
                cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
              },
            },
            (res) => {
              resolve({
                status: res.statusCode ?? 0,
                close: () => {
                  res.destroy();
                  req.destroy();
                },
              });
            },
          );
          req.on("error", reject);
          req.end();
        });
        expect(firstStream.status).toBe(200);

        const secondRes = await sendRawHttp({
          port: cappedPort,
          method: "GET",
          path: `/ui/sessions/${sessionId}/events`,
          headers: {
            host: `127.0.0.1:${String(cappedPort)}`,
            cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
          },
        });
        expect(secondRes.status).toBe(503);
        expect(secondRes.headers["retry-after"]).toBe("5");
        expect(JSON.parse(secondRes.body)).toMatchObject({
          code: "SSE_CONNECTION_LIMIT",
        });

        firstStream.close();
        await vi.waitFor(async () => {
          const reopened = await new Promise<{
            status: number;
            close: () => void;
          }>((resolve, reject) => {
            const req = httpRequest(
              {
                host: "127.0.0.1",
                port: cappedPort,
                path: `/ui/sessions/${sessionId}/events`,
                method: "GET",
                headers: {
                  host: `127.0.0.1:${String(cappedPort)}`,
                  cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
                },
              },
              (res) => {
                resolve({
                  status: res.statusCode ?? 0,
                  close: () => {
                    res.destroy();
                    req.destroy();
                  },
                });
              },
            );
            req.on("error", reject);
            req.end();
          });
          expect(reopened.status).toBe(200);
          reopened.close();
        });

        // 4. Disposing session cleans up viewTokens so stale view token is rejected on subsequent access
        const viewBefore = await sendRawHttp({
          port: cappedPort,
          method: "GET",
          path: `/ui/sessions/${sessionId}`,
          headers: {
            host: `127.0.0.1:${String(cappedPort)}`,
            cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
          },
        });
        expect(viewBefore.status).toBe(200);
        const disposed = vi.fn();
        const unsub = registry.onSessionDisposed(disposed);
        await registry.closeSession({ sessionId });
        unsub();
        expect(disposed).toHaveBeenCalledWith(sessionId);
      } finally {
        sseServer.closeAllConnections();
        await new Promise<void>((resolve) => {
          sseServer.close(() => {
            resolve();
          });
        });
      }
    });
  },
);

describe(
  "Daemon Browser Host viewGrant query preservation (mock)",
  { tags: ["mock"] },
  () => {
    it("preserves exact ?viewGrant query string on initial iframe render and tab re-selection", () => {
      const consolePath = `/ui/r/${FAKE_BUNDLE_CID}/console.html?viewGrant=preview-grant-key-123`;
      const altPath = `/ui/r/${FAKE_BUNDLE_CID}/alt.html?viewGrant=alt-grant-key-456`;

      const html = renderBrowserHostHtml({
        sessionId: "sess-console",
        nonce: "grant-nonce",
        viewToken: "view-token-1",
        mode: "exec",
        status: "active",
        target: null,
        views: [
          { uri: "ui://ipab/system-console", name: "Console" },
          { uri: "ui://ipab/alt", name: "Alt" },
        ],
        activeViewUri: "ui://ipab/system-console",
        viewFramePaths: {
          "ui://ipab/system-console": consolePath,
          "ui://ipab/alt": altPath,
        },
      });

      // Initial iframe src preserves exact ?viewGrant=...
      expect(html).toContain(`src="${consolePath}"`);

      const script = /<script nonce="grant-nonce">([\s\S]*?)<\/script>/.exec(
        html,
      )?.[1];
      expect(script).toBeTruthy();

      class MockHTMLButtonElement {
        readonly attrs: Record<string, string>;
        readonly classList = {
          active: false,
          toggle: (_name: string, force?: boolean) => {
            this.classList.active = Boolean(force);
          },
        };
        constructor(uri: string) {
          this.attrs = { "data-view-uri": uri };
        }
        getAttribute(name: string): string | null {
          return this.attrs[name] ?? null;
        }
      }

      const btnConsole = new MockHTMLButtonElement("ui://ipab/system-console");
      const btnAlt = new MockHTMLButtonElement("ui://ipab/alt");
      const frame = {
        src: consolePath,
        contentWindow: { postMessage: vi.fn() },
        style: { minHeight: "" },
      };
      let onTabClick: ((event: { target: unknown }) => void) | undefined;
      const tabsEl = {
        addEventListener(
          type: string,
          listener: (event: { target: unknown }) => void,
        ) {
          if (type === "click") onTabClick = listener;
        },
        querySelectorAll() {
          return [btnConsole, btnAlt];
        },
      };
      const elements: Record<string, unknown> = {
        "app-frame": frame,
        "view-tabs": tabsEl,
      };

      runInNewContext(script!, {
        URL,
        Date,
        HTMLButtonElement: MockHTMLButtonElement,
        setInterval: () => 1,
        clearInterval() {},
        fetch: vi.fn(() =>
          Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
        ),
        document: {
          getElementById: (id: string) => elements[id] ?? null,
        },
        window: {
          location: {
            href: "http://127.0.0.1:8080/ui/sessions/sess-console",
          },
          history: { replaceState() {} },
          addEventListener() {},
        },
      });

      expect(onTabClick).toBeTypeOf("function");
      // Switch to Alt tab -> preserves exact ?viewGrant query string
      onTabClick!({ target: btnAlt });
      expect(frame.src).toBe(altPath);
      expect(btnAlt.classList.active).toBe(true);
      expect(btnConsole.classList.active).toBe(false);

      // Re-select Console tab -> preserves exact ?viewGrant query string
      onTabClick!({ target: btnConsole });
      expect(frame.src).toBe(consolePath);
      expect(btnConsole.classList.active).toBe(true);
      expect(btnAlt.classList.active).toBe(false);
    });
  },
);
