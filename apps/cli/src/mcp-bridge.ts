import type { Readable, Writable } from "node:stream";
import type { OpenDescriptor } from "@ipab/bundle/open";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolResult,
  type ClientCapabilities,
  type ReadResourceResult,
  type Resource,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  DEFAULT_MANAGED_APP_GRACE_MS,
  resolveLocalPathIfPresent,
  startManagedPreparedApp,
  type ManagedAppCloseOptions,
  type ManagedPreparedApp,
  type StartManagedPreparedAppOptions,
} from "./cli-daemon.js";
import type { DaemonClient, PreparedRun } from "./daemon-client.js";
import { parseNameReference } from "./name-reference.js";

export const MAX_MANAGED_SESSIONS = 8;
export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
export const DEFAULT_DOWNSTREAM_TIMEOUT_MS = 30_000;
export const DEFAULT_CLOSE_GRACE_MS = DEFAULT_MANAGED_APP_GRACE_MS;
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;
export const MCP_APPS_MIME_TYPE = "text/html;profile=mcp-app" as const;
export const IPAB_MCP_APP_CONFIG_ID = "ipab-mcp-app-config" as const;

export type ManagedSessionStatus = "starting" | "active" | "closing" | "closed";

export interface ManagedSessionSummary {
  readonly sessionId: string;
  readonly target: string;
  readonly bundleCid: string | null;
  readonly appCid: string | null;
  readonly webUrl: string | null;
  readonly status: ManagedSessionStatus;
  readonly openedAt: string;
  readonly viewTool: string | null;
  readonly resourceUri: string | null;
  readonly readOnly: boolean;
}

export interface DownstreamMcpClient {
  listTools(options?: { readonly signal?: AbortSignal }): Promise<{
    readonly tools: Tool[];
  }>;
  listResources(options?: { readonly signal?: AbortSignal }): Promise<{
    readonly resources: Resource[];
  }>;
  callTool(
    params: {
      readonly name: string;
      readonly arguments?: Record<string, unknown>;
    },
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<CallToolResult>;
  readResource(
    params: { readonly uri: string },
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<ReadResourceResult>;
  close(): Promise<void>;
}

export interface McpBridgeDaemonClient {
  readonly runs: Pick<DaemonClient["runs"], "prepare" | "ipc" | "finish">;
}

export interface McpBridgeOptions {
  readonly client: McpBridgeDaemonClient;
  readonly defaultSwarm?: string | undefined;
  readonly resolveSwarm: (reference: string) => string;
  readonly resolveTarget?: (input: string) => Promise<string>;
  readonly historyEnabled?: boolean;
  readonly retainOutput?: boolean;
  readonly maxSessions?: number;
  readonly startupTimeoutMs?: number;
  readonly downstreamTimeoutMs?: number;
  readonly graceMs?: number;
  readonly stderr?: Writable;
  readonly onDiagnostic?: (text: string, progress?: boolean) => void;
  readonly startManagedApp?: (
    client: McpBridgeDaemonClient,
    prepared: PreparedRun,
    options: StartManagedPreparedAppOptions,
  ) => ManagedPreparedApp;
  readonly createDownstreamClient?: (
    url: string,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  readonly onShutdown?: () => Promise<void> | void;
  readonly serverInfo?: { readonly name: string; readonly version: string };
}

export interface McpBridgeHandle {
  readonly server: Server;
  connect(transport: Transport): Promise<void>;
  shutdown(): Promise<void>;
  listSessions(): ManagedSessionSummary[];
  isClosing(): boolean;
}

export interface RunMcpStdioBridgeOptions extends McpBridgeOptions {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly registerSignals?: boolean;
}

const PREFIXED_TOOL_PATTERN = /^(s[1-9]\d*)__(.+)$/;
const UPSTREAM_UI_URI_PATTERN = /^(s[1-9]\d*)--(.+)$/;

const META_TOOLS: readonly Tool[] = [
  {
    name: "ipab_open",
    description:
      "Open an IPAB Bundle (CID, ipab:// Name URI, or local path) in a managed Open App and register its MCP tools and UI resources under a session prefix.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Bundle CID, ipab:// Name URI, or local path.",
        },
        swarm: {
          type: "string",
          description: "Optional Swarm alias or URL.",
        },
        refresh: {
          type: "boolean",
          description: "Refresh Swarm state before resolving target.",
        },
        openBrowser: {
          type: "boolean",
          description:
            "Open the standalone Web UI in the default browser (default: false).",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "ipab_list_sessions",
    description: "List all active or starting managed IPAB Open App sessions.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "ipab_close_session",
    description:
      "Close or cancel a managed IPAB Open App session, release its concurrency slot, and remove its bridged tools and resources.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Session ID returned by ipab_open (e.g. s1).",
        },
        mode: {
          type: "string",
          enum: ["close", "cancel"],
          description: "Close semantics (default: close).",
        },
        action: {
          type: "string",
          enum: ["close", "cancel"],
          description: "Alias for mode (default: close).",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function prefixToolName(sessionId: string, toolName: string): string {
  return `${sessionId}__${toolName}`;
}

export function parsePrefixedToolName(
  name: string,
): { readonly sessionId: string; readonly toolName: string } | undefined {
  const match = PREFIXED_TOOL_PATTERN.exec(name);
  if (!match) return undefined;
  return { sessionId: match[1]!, toolName: match[2]! };
}

export function rewriteUiUriToUpstream(sessionId: string, uri: string): string {
  if (!uri.startsWith("ui://")) return uri;
  return `ui://${sessionId}--${uri.slice("ui://".length)}`;
}

export function parseUpstreamUiUri(
  uri: string,
): { readonly sessionId: string; readonly downstreamUri: string } | undefined {
  if (!uri.startsWith("ui://")) return undefined;
  const match = UPSTREAM_UI_URI_PATTERN.exec(uri.slice("ui://".length));
  if (!match) return undefined;
  return {
    sessionId: match[1]!,
    downstreamUri: `ui://${match[2]!}`,
  };
}

export function extractToolViewUri(tool: Tool): string | undefined {
  const meta = tool._meta;
  if (!isRecord(meta)) return undefined;
  if (isRecord(meta.ui) && typeof meta.ui.resourceUri === "string") {
    return meta.ui.resourceUri;
  }
  if (typeof meta["ui/resourceUri"] === "string") {
    return meta["ui/resourceUri"];
  }
  return undefined;
}

export function rewriteToolForUpstream(sessionId: string, tool: Tool): Tool {
  const upstreamName = prefixToolName(sessionId, tool.name);
  if (!isRecord(tool._meta)) {
    return { ...tool, name: upstreamName };
  }

  const nextMeta: Record<string, unknown> = { ...tool._meta };
  let rewrittenResourceUri: string | undefined;

  if (isRecord(tool._meta.ui)) {
    const nextUi: Record<string, unknown> = { ...tool._meta.ui };
    if (
      typeof nextUi.resourceUri === "string" &&
      nextUi.resourceUri.startsWith("ui://")
    ) {
      rewrittenResourceUri = rewriteUiUriToUpstream(
        sessionId,
        nextUi.resourceUri,
      );
      nextUi.resourceUri = rewrittenResourceUri;
    }
    nextMeta.ui = nextUi;
  }

  if (
    typeof nextMeta["ui/resourceUri"] === "string" &&
    nextMeta["ui/resourceUri"].startsWith("ui://")
  ) {
    rewrittenResourceUri = rewriteUiUriToUpstream(
      sessionId,
      nextMeta["ui/resourceUri"],
    );
    nextMeta["ui/resourceUri"] = rewrittenResourceUri;
  } else if (rewrittenResourceUri !== undefined) {
    nextMeta["ui/resourceUri"] = rewrittenResourceUri;
  }

  return {
    ...tool,
    name: upstreamName,
    _meta: nextMeta,
  };
}

export function rewriteResourceForUpstream(
  sessionId: string,
  resource: Resource,
): Resource {
  if (!resource.uri.startsWith("ui://")) {
    return { ...resource };
  }
  return {
    ...resource,
    uri: rewriteUiUriToUpstream(sessionId, resource.uri),
  };
}

export function serializeSafeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function injectMcpAppConfigHtml(
  html: string,
  toolMap: Readonly<Record<string, string>>,
): string {
  const scriptTag = `<script id="${IPAB_MCP_APP_CONFIG_ID}" type="application/json">${serializeSafeInlineJson({ toolMap })}</script>`;
  const headClose = /<\/head>/i.exec(html);
  if (headClose) {
    return `${html.slice(0, headClose.index)}${scriptTag}${html.slice(headClose.index)}`;
  }
  const bodyOpen = /<body\b[^>]*>/i.exec(html);
  if (bodyOpen) {
    const insertAt = bodyOpen.index + bodyOpen[0].length;
    return `${html.slice(0, insertAt)}${scriptTag}${html.slice(insertAt)}`;
  }
  const htmlClose = /<\/html>/i.exec(html);
  if (htmlClose) {
    return `${html.slice(0, htmlClose.index)}${scriptTag}${html.slice(htmlClose.index)}`;
  }
  return `${scriptTag}${html}`;
}

export function rewriteReadResourceResult(
  sessionId: string,
  upstreamUri: string,
  result: ReadResourceResult,
  toolMap: Readonly<Record<string, string>>,
): ReadResourceResult {
  const contents = result.contents.map((item) => {
    const nextUri = item.uri.startsWith("ui://")
      ? rewriteUiUriToUpstream(sessionId, item.uri)
      : upstreamUri;
    if (
      "text" in item &&
      typeof item.text === "string" &&
      typeof item.mimeType === "string" &&
      item.mimeType.toLowerCase().startsWith("text/html")
    ) {
      return {
        ...item,
        uri: nextUri,
        text: injectMcpAppConfigHtml(item.text, toolMap),
      };
    }
    return {
      ...item,
      uri: nextUri,
    };
  });
  return {
    ...result,
    contents,
  };
}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let timeoutError: Error | undefined;
  try {
    return await Promise.race([
      operation(controller.signal).catch((error: unknown) => {
        throw timeoutError ?? error;
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timeoutError = new Error(`${label} timed out after ${timeoutMs}ms.`);
          reject(timeoutError);
          controller.abort(timeoutError);
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function defaultCreateDownstreamClient(
  url: string,
  capabilities: ClientCapabilities,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<DownstreamMcpClient> {
  const client = new Client(
    { name: "ipab-mcp-bridge", version: "0.1.0" },
    { capabilities },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  });

  return {
    async listTools(callOptions) {
      const response = await client.listTools(undefined, {
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      });
      return { tools: response.tools };
    },
    async listResources(callOptions) {
      try {
        const response = await client.listResources(undefined, {
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });
        return { resources: response.resources };
      } catch (error) {
        if (
          error instanceof McpError &&
          error.code === Number(ErrorCode.MethodNotFound)
        ) {
          return { resources: [] };
        }
        throw error;
      }
    },
    async callTool(params, callOptions) {
      const response = await client.callTool(
        {
          name: params.name,
          ...(params.arguments !== undefined
            ? { arguments: params.arguments }
            : {}),
        },
        undefined,
        {
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
          ...(callOptions?.timeoutMs !== undefined
            ? { timeout: callOptions.timeoutMs }
            : {}),
        },
      );
      return response as CallToolResult;
    },
    async readResource(params, callOptions) {
      return await client.readResource(
        { uri: params.uri },
        {
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
          ...(callOptions?.timeoutMs !== undefined
            ? { timeout: callOptions.timeoutMs }
            : {}),
        },
      );
    },
    async close() {
      await client.close();
    },
  };
}

interface ManagedSession {
  readonly sessionId: string;
  readonly target: string;
  readonly openedAt: string;
  status: ManagedSessionStatus;
  descriptor?: OpenDescriptor | undefined;
  prepared?: PreparedRun | undefined;
  managedApp?: ManagedPreparedApp | undefined;
  downstreamClient?: DownstreamMcpClient | undefined;
  toolMap: Record<string, string>;
  upstreamTools: Tool[];
  upstreamResources: Resource[];
  nonUiResourceUris: Set<string>;
  viewTool: string | null;
  resourceUri: string | null;
  readOnly: boolean;
  closeOptions?: ManagedAppCloseOptions | undefined;
  finalizePromise?: Promise<void>;
}

function errorToolResult(text: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text }],
  };
}

function inferReadOnly(tools: readonly Tool[]): boolean {
  const hasWriteLifecycle = tools.some(
    (tool) => tool.name === "checkpoint" || tool.name === "finish",
  );
  if (hasWriteLifecycle) return false;
  const hasWritableHint = tools.some(
    (tool) => tool.annotations?.readOnlyHint === false,
  );
  if (hasWritableHint) return false;
  return tools.length > 0;
}

export function createMcpBridge(options: McpBridgeOptions): McpBridgeHandle {
  const maxSessions = options.maxSessions ?? MAX_MANAGED_SESSIONS;
  const startupTimeoutMs =
    options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const downstreamTimeoutMs =
    options.downstreamTimeoutMs ?? DEFAULT_DOWNSTREAM_TIMEOUT_MS;
  const graceMs = options.graceMs ?? DEFAULT_CLOSE_GRACE_MS;
  const stderrOut = options.stderr ?? process.stderr;
  const resolveTarget = options.resolveTarget ?? resolveLocalPathIfPresent;
  const startManagedApp =
    options.startManagedApp ??
    ((
      client: McpBridgeDaemonClient,
      prepared: PreparedRun,
      startOptions: StartManagedPreparedAppOptions,
    ) =>
      startManagedPreparedApp(client as DaemonClient, prepared, startOptions));
  const createDownstreamClient =
    options.createDownstreamClient ?? defaultCreateDownstreamClient;
  const diagnostic =
    options.onDiagnostic ??
    ((text: string) => {
      stderrOut.write(`[ipab-mcp] ${text}\n`);
    });

  const server = new Server(
    options.serverInfo ?? { name: "ipab-mcp", version: "0.1.0" },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
      },
    },
  );

  const sessions = new Map<string, ManagedSession>();
  const closedSessions = new Set<string>();
  const pendingFinalizations = new Set<Promise<void>>();
  let nextSessionNumber = 1;
  let closing = false;
  let connected = false;
  let shutdownPromise: Promise<void> | undefined;

  const notifyListChanged = async () => {
    if (!connected || closing) return;
    await Promise.allSettled([
      server.sendToolListChanged(),
      server.sendResourceListChanged(),
    ]);
  };

  const toSummary = (session: ManagedSession): ManagedSessionSummary => ({
    sessionId: session.sessionId,
    target: session.target,
    bundleCid: session.descriptor?.bundleCid ?? null,
    appCid: session.descriptor?.appCid ?? null,
    webUrl: session.descriptor?.interfaces.web?.url ?? null,
    status: session.status,
    openedAt: session.openedAt,
    viewTool: session.viewTool,
    resourceUri: session.resourceUri,
    readOnly: session.readOnly,
  });

  const finishPreparedRun = (
    runId: string,
    closeOptions?: ManagedAppCloseOptions,
  ): Promise<void> => {
    const promise = options.client.runs
      .finish(
        runId,
        {
          code: null,
          signal: null,
          cancellation: closeOptions?.cancel ? 130 : 1,
          ...(closeOptions?.reason ? { fatalError: closeOptions.reason } : {}),
        },
        { ndjson: true, onDiagnostic: diagnostic },
      )
      .then(() => undefined)
      .catch(() => undefined);
    pendingFinalizations.add(promise);
    void promise.finally(() => {
      pendingFinalizations.delete(promise);
    });
    return promise;
  };

  const finalizeSession = (
    session: ManagedSession,
    closeOptions?: ManagedAppCloseOptions,
  ): Promise<void> => {
    if (session.finalizePromise) {
      return session.finalizePromise;
    }

    const wasActive = session.status === "active";
    session.status = "closing";
    session.closeOptions = closeOptions;
    closedSessions.add(session.sessionId);

    const finalizePromise = (async () => {
      try {
        const clientToClose = session.downstreamClient;
        session.downstreamClient = undefined;
        if (clientToClose) {
          await clientToClose.close().catch(() => {});
        }

        if (session.managedApp) {
          await session.managedApp.close(closeOptions).catch(() => {});
        } else if (session.prepared) {
          await finishPreparedRun(session.prepared.runId, closeOptions);
        }
      } finally {
        session.status = "closed";
        sessions.delete(session.sessionId);
      }

      if (wasActive && !closing) {
        await notifyListChanged();
      }
    })();

    session.finalizePromise = finalizePromise;
    pendingFinalizations.add(finalizePromise);
    void finalizePromise.finally(() => {
      pendingFinalizations.delete(finalizePromise);
    });

    return finalizePromise;
  };

  const buildDownstreamCapabilities = (): ClientCapabilities => {
    const upstream = server.getClientCapabilities();
    if (!upstream) return {};
    const record = upstream as Record<string, unknown>;
    if (isRecord(record.extensions)) {
      const uiExtension = record.extensions[MCP_APPS_EXTENSION_ID];
      if (isRecord(uiExtension)) {
        return {
          extensions: {
            [MCP_APPS_EXTENSION_ID]: uiExtension,
          },
        };
      }
    }
    return {};
  };

  const handleOpen = async (
    args: Record<string, unknown>,
  ): Promise<CallToolResult> => {
    if (closing) {
      return errorToolResult(
        "IPAB MCP bridge is shutting down; cannot open new sessions.",
      );
    }

    const target = typeof args.target === "string" ? args.target.trim() : "";
    if (!target) {
      return errorToolResult('Parameter "target" must be a non-empty string.');
    }

    const swarmParam =
      typeof args.swarm === "string" && args.swarm.trim()
        ? args.swarm.trim()
        : undefined;
    const refresh =
      typeof args.refresh === "boolean" ? args.refresh : undefined;
    const openBrowser = Boolean(args.openBrowser);

    // Atomic slot reservation before any await (counts starting + active + closing).
    if (sessions.size >= maxSessions) {
      return errorToolResult(
        `Maximum concurrent managed sessions (${maxSessions}) reached. Call ipab_list_sessions and ipab_close_session to close an existing session before opening another.`,
      );
    }

    const sessionId = `s${nextSessionNumber++}`;
    const session: ManagedSession = {
      sessionId,
      target,
      openedAt: new Date().toISOString(),
      status: "starting",
      toolMap: {},
      upstreamTools: [],
      upstreamResources: [],
      nonUiResourceUris: new Set(),
      viewTool: null,
      resourceUri: null,
      readOnly: false,
    };
    sessions.set(sessionId, session);

    const isSessionAborted = () => closing || Boolean(session.finalizePromise);

    try {
      const named = parseNameReference(target);
      const effectiveSwarm = swarmParam
        ? options.resolveSwarm(swarmParam)
        : named?.swarm
          ? options.resolveSwarm(named.swarm)
          : options.defaultSwarm;

      if (!effectiveSwarm) {
        throw new Error(
          "Open requires a selected Swarm. Pass swarm, use ipab://URL_OR_ALIAS/PATH, or configure a default Swarm.",
        );
      }

      const resolvedTarget = await resolveTarget(target);
      if (isSessionAborted()) {
        throw new Error("Session cancelled during startup.");
      }

      const prepared = await options.client.runs.prepare(
        {
          origin: "open",
          target: resolvedTarget,
          swarm: effectiveSwarm,
          history: Boolean(options.historyEnabled),
          retain: Boolean(options.retainOutput),
          ...(refresh !== undefined ? { refresh } : {}),
        },
        { ndjson: true, onDiagnostic: diagnostic },
      );

      if (isSessionAborted()) {
        await finishPreparedRun(prepared.runId, {
          cancel: session.closeOptions?.cancel ?? true,
          reason:
            session.closeOptions?.reason ?? "Session cancelled during startup.",
        });
        throw new Error("Session cancelled during startup.");
      }
      session.prepared = prepared;

      const managedApp = startManagedApp(options.client, prepared, {
        sessionId,
        openBrowser,
        stderr: stderrOut,
        onDiagnostic: diagnostic,
        graceMs,
      });
      session.managedApp = managedApp;
      void managedApp.exited.then(() => {
        void finalizeSession(session);
      });

      const startupResult = await withTimeout(
        async (signal) => {
          const descriptor = await managedApp.ready;
          signal.throwIfAborted();
          session.descriptor = descriptor;

          const mcpUrl = descriptor.interfaces.mcp?.url;
          if (!mcpUrl) {
            throw new Error(
              `Open App ${descriptor.appCid} did not expose an MCP Streamable HTTP interface.`,
            );
          }

          const downstreamClient = await createDownstreamClient(
            mcpUrl,
            buildDownstreamCapabilities(),
            { signal, timeoutMs: startupTimeoutMs },
          );
          if (signal.aborted || isSessionAborted()) {
            await downstreamClient.close().catch(() => {});
            throw new Error("Session startup aborted.");
          }
          session.downstreamClient = downstreamClient;

          const [
            { tools: downstreamTools },
            { resources: downstreamResources },
          ] = await Promise.all([
            downstreamClient.listTools({ signal }),
            downstreamClient.listResources({ signal }),
          ]);
          signal.throwIfAborted();

          return { descriptor, downstreamTools, downstreamResources };
        },
        startupTimeoutMs,
        `Open App startup handshake (${sessionId})`,
      );

      if (isSessionAborted()) {
        throw new Error("Session closed before startup completed.");
      }

      const toolMap: Record<string, string> = {};
      const upstreamTools: Tool[] = [];
      let viewTool: string | null = null;
      let resourceUri: string | null = null;

      for (const tool of startupResult.downstreamTools) {
        const upstreamName = prefixToolName(sessionId, tool.name);
        toolMap[tool.name] = upstreamName;
        const rewritten = rewriteToolForUpstream(sessionId, tool);
        upstreamTools.push(rewritten);
        if (viewTool === null) {
          const extracted = extractToolViewUri(rewritten);
          if (extracted?.startsWith("ui://")) {
            viewTool = rewritten.name;
            resourceUri = extracted;
          }
        }
      }

      const upstreamResources: Resource[] = [];
      const nonUiResourceUris = new Set<string>();
      for (const resource of startupResult.downstreamResources) {
        const rewritten = rewriteResourceForUpstream(sessionId, resource);
        upstreamResources.push(rewritten);
        if (!resource.uri.startsWith("ui://")) {
          nonUiResourceUris.add(resource.uri);
        }
      }

      session.toolMap = toolMap;
      session.upstreamTools = upstreamTools;
      session.upstreamResources = upstreamResources;
      session.nonUiResourceUris = nonUiResourceUris;
      session.viewTool = viewTool;
      session.resourceUri = resourceUri;
      session.readOnly = inferReadOnly(startupResult.downstreamTools);
      session.status = "active";

      await notifyListChanged();

      const webUrl = startupResult.descriptor.interfaces.web?.url ?? null;
      const payload = {
        sessionId,
        target,
        appCid: startupResult.descriptor.appCid,
        bundleCid: startupResult.descriptor.bundleCid,
        webUrl,
        viewTool,
        resourceUri,
        readOnly: session.readOnly,
        nextStep: viewTool
          ? `Call tool ${viewTool} to render the interactive MCP App view in chat.`
          : webUrl
            ? `Open ${webUrl} in a browser or call a ${sessionId}__* tool.`
            : `Call a ${sessionId}__* tool.`,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    } catch (error) {
      await finalizeSession(session, {
        cancel: true,
        reason: formatError(error),
      });
      return errorToolResult(
        `Failed to open "${target}" (${sessionId}): ${formatError(error)}`,
      );
    }
  };

  const listVisibleSessions = (): ManagedSessionSummary[] =>
    [...sessions.values()]
      .filter(
        (session) =>
          session.status === "starting" || session.status === "active",
      )
      .map(toSummary);

  const handleListSessions = (): CallToolResult => {
    const list = listVisibleSessions();
    const payload = { sessions: list };
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  };

  const handleCloseSession = async (
    args: Record<string, unknown>,
  ): Promise<CallToolResult> => {
    const sessionId =
      typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    if (!sessionId) {
      return errorToolResult(
        'Parameter "sessionId" must be a non-empty string.',
      );
    }

    const session = sessions.get(sessionId);
    if (!session) {
      return errorToolResult(
        closedSessions.has(sessionId)
          ? `Session "${sessionId}" is already closed.`
          : `Session "${sessionId}" does not exist.`,
      );
    }

    const rawMode =
      typeof args.mode === "string"
        ? args.mode
        : typeof args.action === "string"
          ? args.action
          : "close";
    const cancel = rawMode === "cancel";

    await finalizeSession(session, {
      cancel,
      reason: cancel
        ? `Session ${sessionId} cancelled via ipab_close_session.`
        : `Session ${sessionId} closed via ipab_close_session.`,
    });

    const payload = {
      sessionId,
      closed: true,
      mode: cancel ? "cancel" : "close",
    };
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  };

  server.setRequestHandler(ListToolsRequestSchema, () => {
    const tools: Tool[] = [...META_TOOLS];
    for (const session of sessions.values()) {
      if (session.status === "active") {
        tools.push(...session.upstreamTools);
      }
    }
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = isRecord(request.params.arguments)
      ? request.params.arguments
      : {};

    if (name === "ipab_open") {
      return await handleOpen(args);
    }
    if (name === "ipab_list_sessions") {
      return handleListSessions();
    }
    if (name === "ipab_close_session") {
      return await handleCloseSession(args);
    }

    const parsed = parsePrefixedToolName(name);
    if (!parsed) {
      return errorToolResult(`Unknown tool "${name}".`);
    }

    const session = sessions.get(parsed.sessionId);
    if (!session || session.status !== "active" || !session.downstreamClient) {
      return errorToolResult(
        closedSessions.has(parsed.sessionId)
          ? `Session "${parsed.sessionId}" is already closed; cannot call "${name}".`
          : `Session "${parsed.sessionId}" does not exist; cannot call "${name}".`,
      );
    }

    const downstreamClient = session.downstreamClient;
    try {
      return await withTimeout(
        (signal) =>
          downstreamClient.callTool(
            { name: parsed.toolName, arguments: args },
            { signal, timeoutMs: downstreamTimeoutMs },
          ),
        downstreamTimeoutMs,
        `Downstream tool call "${name}"`,
      );
    } catch (error) {
      return errorToolResult(
        `Downstream tool "${parsed.toolName}" on session "${parsed.sessionId}" failed: ${formatError(error)}`,
      );
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, () => {
    const resources: Resource[] = [];
    for (const session of sessions.values()) {
      if (session.status === "active") {
        resources.push(...session.upstreamResources);
      }
    }
    return { resources };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    const parsedUi = parseUpstreamUiUri(uri);

    if (parsedUi) {
      const session = sessions.get(parsedUi.sessionId);
      if (
        !session ||
        session.status !== "active" ||
        !session.downstreamClient
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          closedSessions.has(parsedUi.sessionId)
            ? `Session "${parsedUi.sessionId}" is already closed; cannot read resource "${uri}".`
            : `Session "${parsedUi.sessionId}" does not exist; cannot read resource "${uri}".`,
        );
      }
      const downstreamClient = session.downstreamClient;
      try {
        const result = await withTimeout(
          (signal) =>
            downstreamClient.readResource(
              { uri: parsedUi.downstreamUri },
              { signal, timeoutMs: downstreamTimeoutMs },
            ),
          downstreamTimeoutMs,
          `Downstream resource read "${uri}"`,
        );
        return rewriteReadResourceResult(
          session.sessionId,
          uri,
          result,
          session.toolMap,
        );
      } catch (error) {
        if (error instanceof McpError) throw error;
        throw new McpError(
          ErrorCode.InternalError,
          `Failed to read resource "${uri}": ${formatError(error)}`,
        );
      }
    }

    // Non-ui:// data resource: route to the most recently opened active session hosting it.
    let targetSession: ManagedSession | undefined;
    for (const session of sessions.values()) {
      if (
        session.status === "active" &&
        session.downstreamClient &&
        session.nonUiResourceUris.has(uri)
      ) {
        targetSession = session;
      }
    }

    if (!targetSession?.downstreamClient) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Resource "${uri}" is not available in any active session.`,
      );
    }

    const downstreamClient = targetSession.downstreamClient;
    try {
      return await withTimeout(
        (signal) =>
          downstreamClient.readResource(
            { uri },
            { signal, timeoutMs: downstreamTimeoutMs },
          ),
        downstreamTimeoutMs,
        `Downstream resource read "${uri}"`,
      );
    } catch (error) {
      if (error instanceof McpError) throw error;
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to read resource "${uri}": ${formatError(error)}`,
      );
    }
  });

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    closing = true;
    shutdownPromise = (async () => {
      const activeList = [...sessions.values()];
      await Promise.allSettled([
        ...activeList.map((session) =>
          finalizeSession(session, {
            cancel: true,
            reason: "IPAB MCP bridge shutting down.",
          }),
        ),
        ...pendingFinalizations,
      ]);
      while (pendingFinalizations.size > 0) {
        await Promise.allSettled([...pendingFinalizations]);
      }
      if (connected) {
        connected = false;
        await server.close().catch(() => {});
      }
      await options.onShutdown?.();
    })();
    return shutdownPromise;
  };

  server.onclose = () => {
    connected = false;
    void shutdown();
  };

  return {
    server,
    async connect(transport: Transport) {
      await server.connect(transport);
      connected = true;
    },
    shutdown,
    listSessions() {
      return listVisibleSessions();
    },
    isClosing() {
      return closing;
    },
  };
}

export async function runMcpStdioBridge(
  options: RunMcpStdioBridgeOptions,
): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const bridge = createMcpBridge(options);
  const transport = new StdioServerTransport(stdin, stdout);

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let shuttingDown = false;
  const triggerShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void bridge.shutdown().finally(() => {
      resolveDone();
    });
  };

  const prevOnClose = bridge.server.onclose;
  bridge.server.onclose = () => {
    prevOnClose?.();
    triggerShutdown();
  };

  const onStdinEnd = () => {
    triggerShutdown();
  };
  const onSignal = () => {
    triggerShutdown();
  };

  stdin.once("end", onStdinEnd);
  stdin.once("close", onStdinEnd);
  if (options.registerSignals !== false) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  try {
    await bridge.connect(transport);
    await done;
  } finally {
    stdin.off("end", onStdinEnd);
    stdin.off("close", onStdinEnd);
    if (options.registerSignals !== false) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    await bridge.shutdown();
  }
}
