/**
 * Shared harness for the Daemon MCP Server test suites (TC-01–TC-48).
 *
 * Provides:
 * - an isolated `stateDir` / store workspace per test,
 * - a real `DaemonService` + `SessionRegistry` behind a real `serveDaemon`
 *   loopback listener with the `/mcp` endpoint mounted (so loopback auth,
 *   Host/Origin checks, and body limits are exercised for real),
 * - an in-process MCP client connected to that `/mcp` endpoint,
 * - deterministic fake downstream Open Apps and fake managed App processes.
 *
 * Tests assert the Daemon-side contract (static tool set, routing, visibility
 * filtering, revision/checkpoint tracking, lifecycle state machine, viewport
 * isolation). The App runtime itself is covered by its own suites.
 */
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  CallToolResult,
  Resource,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { IpfsStore } from "@ipab/ipfs-store";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { DaemonClient } from "../src/daemon-client.js";
import type { PreparedRun } from "../src/daemon-client.js";
import { daemonClientEndpoint, serveDaemon } from "../src/daemon.js";
import { DaemonMcpServer } from "../src/daemon-mcp.js";
import { DaemonTelemetry } from "../src/daemon-telemetry.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import {
  SessionRegistry,
  type DownstreamMcpClient,
  type ManagedDaemonApp,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { LOCAL_SWARM_URL } from "../src/config.js";

/** Syntactically valid CIDv1 values for fake App/Bundle identifiers. */
export const FAKE_APP_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
export const FAKE_BUNDLE_CID =
  "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
export const FAKE_VIEW_URI = "ui://fake-app/view";

export const LOCAL = LOCAL_SWARM_URL;

export interface FakeAppTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: Tool["annotations"];
  /** Emulates `_meta.ui.visibility` on the downstream tool. */
  readonly visibility?: readonly string[];
  /** Emulates `_meta.ui.resourceUri` on the downstream tool. */
  readonly uri?: string;
  readonly handler?: (
    args: Record<string, unknown>,
  ) => CallToolResult | Promise<CallToolResult>;
}

export interface FakeAppView {
  readonly uri: string;
  readonly html: string;
  readonly mimeType?: string;
}

/**
 * An in-memory downstream Open App exposing tools/resources exactly as a
 * real `@ipab/open-sdk` App does over its loopback MCP endpoint.
 */
export class FakeDownstreamApp {
  readonly tools = new Map<string, FakeAppTool>();
  readonly views = new Map<string, FakeAppView>();
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  closed = 0;

  addTool(tool: FakeAppTool): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  addView(view: FakeAppView): this {
    this.views.set(view.uri, view);
    return this;
  }

  /** Register extra model-visible tools to cross the inline threshold. */
  addEchoTools(count: number, prefix = "app_tool"): this {
    for (let index = 1; index <= count; index += 1) {
      this.addTool({
        name: `${prefix}_${index}`,
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          additionalProperties: false,
        },
      });
    }
    return this;
  }

  toWireTool(tool: FakeAppTool): Tool {
    const meta: Record<string, unknown> = {};
    if (tool.visibility) meta.ui = { visibility: [...tool.visibility] };
    if (tool.uri) meta.ui = { ...(meta.ui as object), resourceUri: tool.uri };
    return {
      name: tool.name,
      description: tool.description ?? tool.name,
      inputSchema: (tool.inputSchema ?? {
        type: "object",
        properties: {},
        additionalProperties: false,
      }) as Tool["inputSchema"],
      ...(tool.annotations !== undefined
        ? { annotations: tool.annotations }
        : {}),
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    };
  }

  toResource(view: FakeAppView): Resource {
    return {
      uri: view.uri,
      name: view.uri,
      mimeType: view.mimeType ?? "text/html;profile=mcp-app",
    };
  }

  /** Wrap this App as the `DownstreamMcpClient` the registry consumes. */
  asClient(): DownstreamMcpClient {
    return {
      listTools: () =>
        Promise.resolve({
          tools: [...this.tools.values()].map((tool) => this.toWireTool(tool)),
        }),
      listResources: () =>
        Promise.resolve({
          resources: [...this.views.values()].map((view) =>
            this.toResource(view),
          ),
        }),
      callTool: async (params) => {
        const tool = this.tools.get(params.name);
        if (!tool) throw new Error(`Unknown tool ${params.name}`);
        const args = params.arguments ?? {};
        this.calls.push({ name: params.name, args });
        if (tool.handler) return await tool.handler(args);
        return {
          content: [{ type: "text", text: `${tool.name} ok` }],
          structuredContent: { tool: tool.name, args },
        };
      },
      readResource: (params) => {
        const view = this.views.get(params.uri);
        if (!view) throw new Error(`Unknown resource ${params.uri}`);
        return Promise.resolve({
          contents: [
            {
              uri: view.uri,
              mimeType: view.mimeType ?? "text/html;profile=mcp-app",
              text: view.html,
            },
          ],
        });
      },
      close: () => {
        this.closed += 1;
        return Promise.resolve();
      },
    };
  }
}

/** Build a downstream client backed by a fresh default fake App. */
export function defaultFakeApp(): FakeDownstreamApp {
  return new FakeDownstreamApp()
    .addTool({
      name: "session_state",
      visibility: ["app"],
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    })
    .addTool({
      name: "read_note",
      description: "Read the open note",
      uri: FAKE_VIEW_URI,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    })
    .addView({
      uri: FAKE_VIEW_URI,
      html: "<!doctype html><html><body>fake app view</body></html>",
    });
}

/**
 * A deterministic `SessionRunHost` recording every lifecycle transition so
 * tests can assert `finishRun` / `cancelRun` / `publishOutput` wiring.
 */
export class FakeSessionRunHost implements SessionRunHost {
  readonly prepared: PreparedRun[] = [];
  readonly finished: Array<{
    runId: string;
    code: number | null;
    signal: NodeJS.Signals | null;
    fatalError?: string;
    cancellation?: number;
  }> = [];
  readonly cancelled: Array<{
    runId: string;
    exitCode?: number;
    reason?: string;
  }> = [];
  readonly published: Array<{
    publishTarget: string;
    outputCid: string;
    swarm?: string;
  }> = [];
  private readonly descriptor: Partial<PreparedRun>;

  constructor(options: { descriptor?: Partial<PreparedRun> } = {}) {
    this.descriptor = options.descriptor ?? {};
  }

  prepareRun(
    params: Parameters<SessionRunHost["prepareRun"]>[0],
  ): Promise<PreparedRun> {
    const runId = `run-${this.prepared.length + 1}`;
    const prepared: PreparedRun = {
      runId,
      origin: params.origin,
      appCid: FAKE_APP_CID,
      entryPath: "resources/app.cjs",
      argv: [...(params.argv ?? [])],
      supportedSchemas: [],
      logConfig: { enabled: false },
      ...(params.target !== undefined ? { targetCid: params.target } : {}),
      ...this.descriptor,
    };
    this.prepared.push(prepared);
    return Promise.resolve(prepared);
  }

  runIpc(): Promise<unknown> {
    return Promise.resolve({});
  }

  finishRun(runId: string, params: Parameters<SessionRunHost["finishRun"]>[1]) {
    this.finished.push({ runId, ...params });
    return Promise.resolve({
      exitCode: params.code ?? 0,
      record: runRecord(runId, "succeeded", params.code ?? 0),
    });
  }

  cancelRun(runId: string, params: Parameters<SessionRunHost["cancelRun"]>[1]) {
    this.cancelled.push({ runId, ...params });
    return Promise.resolve({
      exitCode: params.exitCode ?? 0,
      record: runRecord(runId, "cancelled", params.exitCode ?? 0),
    });
  }

  publishOutput(publishTarget: string, outputCid: string, swarm?: string) {
    this.published.push({
      publishTarget,
      outputCid,
      ...(swarm !== undefined ? { swarm } : {}),
    });
    return Promise.resolve({ target: publishTarget, cid: outputCid });
  }
}

function runRecord(
  id: string,
  status: "succeeded" | "cancelled",
  appExitCode: number,
) {
  return {
    id,
    appCid: FAKE_APP_CID,
    origin: "open" as const,
    argv: [] as string[],
    startedAt: "2026-12-07T00:00:00.000Z",
    endedAt: "2026-12-07T00:00:01.000Z",
    status,
    outputCid: null,
    appExitCode,
    error: null,
    retention: { owned: false, state: "none" as const },
  };
}

export interface ManagedAppOptions {
  readonly pid?: number | null;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly outputCid?: string | null;
  /** Emit an unexpected exit after this delay (milliseconds). */
  readonly exitAfterMs?: number;
  /** Emit an unexpected exit on demand through the returned handle. */
  readonly onClose?: (options: { cancel?: boolean; reason?: string }) => void;
}

export interface ControllableManagedApp extends ManagedDaemonApp {
  /** Simulate the App process exiting without an explicit close. */
  crash(): void;
  /** Number of close() calls observed. */
  readonly closeCount: number;
}

/** A controllable in-memory managed App process handle. */
export function fakeManagedApp(
  options: ManagedAppOptions = {},
): ControllableManagedApp {
  type Exit = {
    code: number | null;
    signal: NodeJS.Signals | null;
    exitCode: number;
    cancelled: boolean;
    outputCid: string | null;
  };
  let settled = false;
  let resolveExit!: (exit: Exit) => void;
  const exited = new Promise<Exit>((done) => {
    resolveExit = done;
  });
  const settle = (cancelled: boolean, crashed = false) => {
    if (settled) return;
    settled = true;
    const code = options.exitCode ?? (crashed ? 1 : 0);
    resolveExit({
      code,
      signal: options.signal ?? null,
      exitCode: code,
      cancelled,
      outputCid: options.outputCid ?? null,
    });
  };
  if (options.exitAfterMs !== undefined) {
    const timer = setTimeout(() => {
      settle(false);
    }, options.exitAfterMs);
    timer.unref();
    void exited.finally(() => {
      clearTimeout(timer);
    });
  }
  const handle: ControllableManagedApp & { closeCount: number } = {
    pid: options.pid ?? null,
    ready: Promise.resolve({
      version: 1,
      appCid: FAKE_APP_CID,
      bundleCid: FAKE_BUNDLE_CID,
      interfaces: {
        mcp: { transport: "streamable-http", url: "http://127.0.0.1:1/mcp" },
        web: { url: "http://127.0.0.1:1/" },
      },
    }),
    processExited: exited.then(({ code, signal }) => ({ code, signal })),
    exited,
    supportsShutdownNegotiation: true,
    closeCount: 0,
    crash() {
      settle(false, true);
    },
    requestShutdown(params) {
      settle(false);
      return Promise.resolve({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: params.requestId,
        decision: "accepted",
      });
    },
    close(closeOptions) {
      handle.closeCount += 1;
      options.onClose?.(closeOptions ?? {});
      settle(closeOptions?.cancel === true);
      return Promise.resolve();
    },
  };
  return handle;
}

export interface HarnessOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly runHost?: SessionRunHost;
  readonly createDownstreamClient?: (
    url: string,
    capabilities: unknown,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  readonly startManagedApp?: (
    prepared: PreparedRun,
    options: unknown,
  ) => ManagedDaemonApp;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly resolveTarget?: (input: string) => Promise<string>;
  readonly maxSessions?: number;
  readonly startupTimeoutMs?: number;
  readonly downstreamTimeoutMs?: number;
  readonly graceMs?: number;
}

export interface Harness {
  readonly workDir: string;
  readonly stateDir: string;
  readonly storeDir: string;
  readonly store: IpfsStore;
  readonly telemetry: DaemonTelemetry;
  readonly service: DaemonService;
  readonly registry: SessionRegistry;
  readonly mcpServer: DaemonMcpServer;
  readonly runHost: SessionRunHost;
  readonly mcpEndpoint: { port: number; token: string; url: string };
  readonly client: DaemonClient;
  /** Connect a fresh in-process MCP client to Daemon `/mcp`. */
  connectClient(options?: {
    readonly name?: string;
    readonly capabilities?: Record<string, unknown>;
  }): Promise<Client>;
  /**
   * Terminate a client's MCP session the way a closing host viewport does:
   * sends `DELETE /mcp`, which makes the Daemon drop the viewport.
   */
  terminate(client: Client): Promise<void>;
  close(): Promise<void>;
}

/**
 * Point a live `SessionRegistry` at deterministic fakes.
 *
 * `DaemonService` constructs its registry with production defaults (real
 * subprocess startup, path resolution, downstream HTTP client). Tests that
 * exercise Daemon-side session behaviour must not spawn real Apps, so this
 * helper swaps only those four collaborators, leaving the state machine,
 * persistence and MCP plumbing of the registry under test untouched.
 */
export function installFakeSessionBackend(
  registry: SessionRegistry,
  options: {
    readonly app?: FakeDownstreamApp | (() => DownstreamMcpClient);
    readonly managed?:
      ManagedDaemonApp | ((prepared: PreparedRun) => ManagedDaemonApp);
    readonly isProcessAlive?: (pid: number) => boolean;
    /** Replace the run host; defaults to a fresh `FakeSessionRunHost`. */
    readonly runHost?: SessionRunHost;
  } = {},
): SessionRunHost {
  const downstream =
    options.app === undefined
      ? () => defaultFakeApp().asClient()
      : typeof options.app === "function"
        ? options.app
        : () => (options.app as FakeDownstreamApp).asClient();
  const managed = options.managed ?? (() => fakeManagedApp());
  const runHost = options.runHost ?? new FakeSessionRunHost();
  const target = registry as unknown as Record<string, unknown>;
  target.resolveTarget = (input: string) => Promise.resolve(input);
  target.createDownstreamClientFn = () => Promise.resolve(downstream());
  target.startManagedAppFn = (prepared: PreparedRun) =>
    typeof managed === "function" ? managed(prepared) : managed;
  // The Daemon's real run host resolves bundle content from the local Store;
  // tests substituted fake CIDs, so a deterministic run host is required.
  target.runHost = runHost;
  if (options.isProcessAlive) target.isProcessAlive = options.isProcessAlive;
  return runHost;
}

/**
 * Boot an isolated Daemon with the persistent MCP server mounted on `/mcp`.
 */
export async function startHarness(
  options: HarnessOptions = {},
): Promise<Harness> {
  const workDir = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-daemon-mcp-"),
  );
  const stateDir = join(workDir, "state");
  const storeDir = join(workDir, "blocks");
  const defaultHome = join(workDir, "home");
  await mkdir(storeDir, { recursive: true });
  await mkdir(defaultHome, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    HOME: defaultHome,
    USERPROFILE: defaultHome,
    ...(options.env ?? {}),
  };
  const telemetry = new DaemonTelemetry({
    env,
    logPath: join(stateDir, "swarm-daemon", "telemetry.log"),
  });
  const store = new IpfsStore({
    backend: "local",
    dataDir: storeDir,
    singleProcessCoordination: true,
  });

  const service = await DaemonService.create({
    stateDir,
    env,
    store,
    telemetry,
  });
  const registry = service.sessionRegistry;
  const mcpServer = new DaemonMcpServer({
    backend: service.createMcpBackend(),
  });

  const closeServer = await serveDaemon(stateDir, {
    port: 0,
    env,
    apiHandler: createDaemonApiHandler(service),
    mcpHandler: (request, response) =>
      mcpServer.handleHttpRequest(request, response),
    browserHostHandler: createDaemonBrowserHostHandler(registry, {
      previewRegistry: service.previewThumbnailRegistry,
      resolvePreviewCid: (cid, opts) => service.resolvePreviewCid(cid, opts),
    }),
    hasActiveWork: () =>
      service.hasActiveWork() || mcpServer.hasActiveViewports(),
    status: () => ({
      v: 1,
      pid: process.pid,
      stateDir,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      uiUrl: "http://127.0.0.1/",
      listen: "loopback",
      syncInterval: 60,
      swarms: [],
      logs: [],
      observability: telemetry.snapshot(),
    }),
  });

  const endpoint = await daemonClientEndpoint(stateDir);
  if (!endpoint) throw new Error("Expected a live daemon endpoint.");
  const client = new DaemonClient({ stateDir, endpoint, autoStart: false });

  const clients: Client[] = [];
  const transports = new Map<Client, StreamableHTTPClientTransport>();

  return {
    workDir,
    stateDir,
    storeDir,
    store,
    telemetry,
    service,
    registry,
    mcpServer,
    runHost: options.runHost ?? new FakeSessionRunHost(),
    mcpEndpoint: {
      port: endpoint.port,
      token: endpoint.token,
      url: `http://127.0.0.1:${endpoint.port}/mcp`,
    },
    client,
    async connectClient(clientOptions = {}) {
      const transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${endpoint.port}/mcp`),
        {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        },
      );
      const mcpClient = new Client(
        {
          name: clientOptions.name ?? "daemon-mcp-test-client",
          version: "0.0.0",
        },
        { capabilities: clientOptions.capabilities ?? {} },
      );
      await mcpClient.connect(transport);
      clients.push(mcpClient);
      transports.set(mcpClient, transport);
      return mcpClient;
    },
    async terminate(client) {
      const transport = transports.get(client);
      if (!transport) return;
      await transport.terminateSession().catch(() => {});
    },
    async close() {
      for (const mcpClient of clients.splice(0)) {
        await mcpClient.close().catch(() => {});
      }
      await registry.shutdown().catch(() => {});
      await closeServer().catch(() => {});
      await service.close().catch(() => {});
      await store.close().catch(() => {});
      await telemetry.flush().catch(() => {});
      await rm(workDir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/**
 * Directly construct a `SessionRegistry` (no HTTP Daemon) for pure
 * state-machine tests.
 */
export function makeRegistry(
  stateDir: string,
  options: Omit<HarnessOptions, "env"> & { env?: NodeJS.ProcessEnv } = {},
): SessionRegistry {
  return new SessionRegistry({
    stateDir,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.runHost !== undefined ? { runHost: options.runHost } : {}),
    ...(options.createDownstreamClient !== undefined
      ? { createDownstreamClient: options.createDownstreamClient }
      : {}),
    ...(options.startManagedApp !== undefined
      ? { startManagedApp: options.startManagedApp }
      : {}),
    ...(options.isProcessAlive !== undefined
      ? { isProcessAlive: options.isProcessAlive }
      : {}),
    ...(options.resolveTarget !== undefined
      ? { resolveTarget: options.resolveTarget }
      : {}),
    ...(options.maxSessions !== undefined
      ? { maxSessions: options.maxSessions }
      : {}),
    ...(options.startupTimeoutMs !== undefined
      ? { startupTimeoutMs: options.startupTimeoutMs }
      : {}),
    ...(options.downstreamTimeoutMs !== undefined
      ? { downstreamTimeoutMs: options.downstreamTimeoutMs }
      : {}),
    ...(options.graceMs !== undefined ? { graceMs: options.graceMs } : {}),
  });
}
