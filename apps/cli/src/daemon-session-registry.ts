import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IpabAbiError } from "@ipab/app-sdk";
import { parseOpenDescriptor, type OpenDescriptor } from "@ipab/bundle/open";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ErrorCode,
  McpError,
  type CallToolResult,
  type ClientCapabilities,
  type JSONRPCMessage,
  type ReadResourceResult,
  type Resource,
  type Tool,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import {
  DEFAULT_MANAGED_APP_GRACE_MS,
  MAX_OPEN_DESCRIPTOR_LINE_BYTES,
  resolveLocalPathIfPresent,
} from "./cli-daemon.js";
import { requestFrame, type Reply } from "./context.js";
import type { PreparedOpenTargetInfo, PreparedRun } from "./daemon-client.js";
import {
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
} from "./daemon-mcp-shell.js";
import { builtinApps } from "./builtin-apps.js";
import { HostError } from "./host-error.js";
import type {
  ContextServer,
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "./ipc.js";
import { readPrivate, writePrivate } from "./swarm-files.js";
import type { RunRecord } from "./state.js";

export const IPAB_MCP_CHANNEL_NAME = "ipab.mcp" as const;

export const DEFAULT_MAX_MANAGED_SESSIONS = 8;
export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
export const DEFAULT_DOWNSTREAM_TIMEOUT_MS = 30_000;
export const DEFAULT_CLOSE_GRACE_MS = DEFAULT_MANAGED_APP_GRACE_MS;
export const SESSIONS_PERSIST_FILE = "sessions.json";

export type SessionMode = "open" | "exec";
export type SessionOrigin = "daemon" | "cli";
export type SessionStatus =
  "starting" | "active" | "detached" | "closing" | "finished" | "crashed";

export interface SessionCheckpoint {
  readonly bundleCid: string;
  readonly revision: number;
  readonly createdAt: string;
}

export interface AppToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: ToolAnnotations;
  readonly visibility: readonly string[];
  readonly uiResourceUri?: string;
}

export interface SessionBrowserSnapshot {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly status: SessionStatus;
  readonly target: string | null;
  readonly bundleCid: string | null;
  readonly appCid: string | null;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly preferredViewUri: string | null;
  readonly views: readonly AppViewSpec[];
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly error?: string | null;
  readonly updatedAt: string;
}

export interface AppToolInlineSummary {
  readonly name: string;
  readonly description: string;
  readonly parameters?: readonly string[];
  readonly inputSchema?: Record<string, unknown>;
}

export interface AppViewSpec {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly origin: SessionOrigin;
  readonly status: SessionStatus;
  readonly target: string | null;
  readonly bundleCid: string | null;
  readonly appCid: string | null;
  readonly runId: string | null;
  readonly readOnly: boolean;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly pid: number | null;
  readonly revision: number | null;
  readonly checkpointsCount: number;
  readonly openedAt: string;
  readonly updatedAt: string;
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly error?: string | null;
}

export interface SessionSdkMetadata {
  readonly sequence: number;
  readonly revision: number;
  readonly status: "open" | "finishing" | "finished" | "cancelled" | "closed";
  readonly inputCid: string;
  readonly lastSavedRevision: number | null;
  readonly dirty: boolean;
  readonly changedFromInput: boolean;
  readonly outcomeStatus: "finished" | "cancelled" | "closed" | null;
  readonly receivedAt: string;
}

export interface SessionReadOnlySnapshot extends SessionDetail {
  readonly metadataSource: "sdk-report" | "mcp-tool" | "none";
  readonly sdkMetadata: SessionSdkMetadata | null;
  readonly candidateOutputCid: string | null;
  readonly hasFinishTool: boolean;
  readonly hasCancelTool: boolean;
  readonly processAlive: boolean | null;
}

export type PreparedOpenTarget = PreparedOpenTargetInfo;

export interface ResolvedOpenTarget {
  readonly reuseKey: string;
  readonly kind: "uri" | "cid" | "local";
  readonly targetLabel: string;
  readonly normalizedTarget: string;
  readonly bundleCid: string;
  readonly appCid: string;
  readonly inputSchema?: string;
  readonly swarmUrl: string | null;
  readonly openTarget: PreparedOpenTarget | null;
}

export interface SessionStateEvent {
  readonly sessionId: string;
  readonly eventSeq: number;
  readonly status: SessionStatus;
  readonly revision: number | null;
  readonly targetBaseCid: string | null;
  readonly saved: boolean;
  readonly outputCid: string | null;
  readonly error: string | null;
  readonly updatedAt: string;
}

export interface SessionWaitResult {
  readonly sessionId: string;
  readonly status: "finished" | "crashed";
  readonly exitCode: number;
  readonly saved: boolean;
  readonly outputCid: string | null;
  readonly error: string | null;
}

export interface OpenSessionMetadataReportInput {
  readonly sequence: number;
  readonly revision: number;
  readonly status: "open" | "finishing" | "finished" | "cancelled" | "closed";
  readonly inputCid: string;
  readonly lastSavedRevision: number | null;
  readonly dirty: boolean;
  readonly changedFromInput: boolean;
  readonly targetBaseCid?: string | null;
  readonly checkpoint?: {
    readonly bundleCid: string;
    readonly revision: number;
  };
  readonly outcome?:
    | {
        readonly status: "finished";
        readonly bundleCid: string;
        readonly revision: number;
      }
    | { readonly status: "cancelled" | "closed" };
}

export interface VerifiedSessionCloseResult {
  readonly sessionId: string;
  readonly status: "completed" | "failed" | "uncertain";
  readonly action: "save" | "discard" | "close" | "cleanup";
  readonly saveRequested: boolean;
  readonly savedConfirmed: boolean;
  readonly processExited: boolean;
  readonly outputCid: string | null;
  readonly candidateOutputCid: string | null;
  readonly error: string | null;
}

export interface SessionDetail extends SessionSummary {
  readonly mcpUrl: string | null;
  readonly checkpoints: readonly SessionCheckpoint[];
  readonly attachedViewports: readonly string[];
  readonly published?: { readonly target: string; readonly cid: string } | null;
}

export interface SessionCloseRequestSignal {
  readonly save: boolean;
  readonly publishTarget?: string;
  readonly requestedAt: string;
}

export interface SessionCloseResult {
  readonly sessionId: string;
  readonly status: "finished";
  readonly saved: boolean;
  readonly outputCid: string | null;
  readonly published?: { readonly target: string; readonly cid: string } | null;
}

export interface SessionViewResult {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly status: SessionStatus;
  readonly webUrl: string | null;
  readonly viewUri: string | null;
  readonly summary: string;
}

export interface SessionFetchViewResult {
  readonly sessionId: string;
  readonly webUrl: string | null;
  readonly viewUri: string;
  readonly mimeType: string;
  readonly html: string;
  readonly meta?: Record<string, unknown>;
}

export interface SessionOpenParams {
  readonly target: string;
  readonly swarm?: string;
  readonly app?: string;
  readonly refresh?: boolean;
  readonly openBrowser?: boolean;
  readonly newSession?: boolean;
  readonly raw?: boolean;
  readonly log?: boolean;
}

export interface SessionExecParams {
  readonly app: string;
  readonly swarm?: string;
  readonly argv?: readonly string[];
  readonly refresh?: boolean;
  readonly openBrowser?: boolean;
  readonly log?: boolean;
}

export interface RegisterCliSessionParams {
  readonly sessionId?: string;
  readonly mode: SessionMode;
  readonly runId?: string | null;
  readonly mcpUrl?: string | null;
  readonly webUrl?: string | null;
  readonly target?: string | null;
  readonly bundleCid?: string | null;
  readonly appCid?: string | null;
  readonly pid?: number | null;
  readonly readOnly?: boolean;
  readonly revision?: number | null;
}

export interface RegisterCliChannelSessionParams {
  readonly sessionId?: string;
  readonly mode: SessionMode;
  readonly runId: string;
  readonly channelEndpoint: KernelChannelEndpoint;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly target?: string | null;
  readonly bundleCid?: string | null;
  readonly appCid?: string | null;
  readonly pid?: number | null;
  readonly readOnly?: boolean;
}

export interface HeartbeatCliSessionParams {
  readonly revision?: number | null;
  readonly checkpoint?: {
    readonly bundleCid: string;
    readonly revision: number;
  };
  readonly webUrl?: string | null;
  readonly mcpUrl?: string | null;
}

export interface UnregisterCliSessionParams {
  readonly saved?: boolean;
  readonly outputCid?: string | null;
  readonly crashed?: boolean;
  readonly error?: string | null;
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

export interface ManagedDaemonAppExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly exitCode: number;
  readonly cancelled: boolean;
  readonly outputCid: string | null;
  readonly error?: string | null;
}

export type ManagedAppReadyResult =
  | OpenDescriptor
  | {
      readonly kind: "descriptor";
      readonly descriptor: OpenDescriptor;
    }
  | {
      readonly kind: "channel";
      readonly endpoint: KernelChannelEndpoint;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    };

export interface ManagedDaemonApp {
  readonly pid: number | null;
  readonly ready: Promise<ManagedAppReadyResult>;
  readonly exited: Promise<ManagedDaemonAppExit>;
  close(options?: {
    readonly cancel?: boolean;
    readonly reason?: string;
  }): Promise<void>;
}

export interface SessionRunHost {
  resolveOpenTarget?(params: {
    readonly target: string;
    readonly swarm?: string;
    readonly appCid?: string;
    readonly refresh?: boolean;
    readonly raw?: boolean;
  }): Promise<ResolvedOpenTarget>;
  prepareRun(params: {
    readonly origin: "open" | "exec";
    readonly target?: string;
    readonly swarm?: string;
    readonly appCid?: string;
    readonly argv?: readonly string[];
    readonly refresh?: boolean;
    readonly raw?: boolean;
    readonly log?: boolean;
    readonly history?: boolean;
    readonly retain?: boolean;
    readonly preResolved?: ResolvedOpenTarget;
  }): Promise<PreparedRun>;
  runIpc(
    runId: string,
    operation: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<unknown>;
  attachContextServer?(
    runId: string,
    child: ChildProcess,
    options: {
      readonly fatal: (error: Error) => void;
      readonly channels?: ReadonlyMap<string, KernelChannelHandler>;
    },
  ): ContextServer;
  finishRun(
    runId: string,
    params: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly fatalError?: string;
      readonly cancellation?: number;
      readonly logComplete?: boolean;
    },
  ): Promise<{ readonly exitCode: number; readonly record: RunRecord }>;
  cancelRun(
    runId: string,
    params: { readonly exitCode?: number; readonly reason?: string },
  ): Promise<{ readonly exitCode: number; readonly record: RunRecord }>;
  publishOutput?(
    publishTarget: string,
    outputCid: string,
    swarm?: string,
  ): Promise<{ readonly target: string; readonly cid: string }>;
}

export interface SessionRegistryOptions {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxSessions?: number;
  readonly startupTimeoutMs?: number;
  readonly downstreamTimeoutMs?: number;
  readonly graceMs?: number;
  readonly runHost?: SessionRunHost;
  readonly resolveTarget?: (input: string) => Promise<string>;
  readonly startManagedApp?: (
    prepared: PreparedRun,
    options: {
      readonly sessionId: string;
      readonly openBrowser?: boolean;
      readonly graceMs: number;
      readonly onDiagnostic: (text: string) => void;
    },
  ) => ManagedDaemonApp;
  readonly createDownstreamClient?: (
    url: string,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  readonly createDownstreamClientFromChannel?: (
    endpoint: KernelChannelEndpoint,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly onDiagnostic?: (text: string) => void;
  readonly getDaemonPort?: () => number | null;
  readonly openBrowserUrl?: (url: string) => void;
}

export class SessionRegistryError extends HostError {
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    messageText: string,
    details?: Record<string, unknown>,
    exitCode = 1,
  ) {
    super(messageText, exitCode, code, "session");
    this.name = "SessionRegistryError";
    if (details !== undefined) {
      this.details = details;
    }
  }
}

interface PersistedSessionRecord {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly origin: SessionOrigin;
  readonly status: SessionStatus;
  readonly target: string | null;
  readonly bundleCid: string | null;
  readonly appCid: string | null;
  readonly runId: string | null;
  readonly readOnly: boolean;
  readonly webUrl: string | null;
  readonly mcpUrl: string | null;
  readonly viewUri: string | null;
  readonly pid: number | null;
  readonly revision: number | null;
  readonly checkpoints: readonly SessionCheckpoint[];
  readonly openedAt: string;
  readonly updatedAt: string;
  readonly error?: string | null;
}

interface PersistedSessionsFile {
  readonly v: 1;
  readonly nextSessionNumber: number;
  readonly sessions: readonly PersistedSessionRecord[];
}

interface InternalSession {
  readonly sessionId: string;
  readonly uiToken: string;
  readonly mode: SessionMode;
  readonly origin: SessionOrigin;
  status: SessionStatus;
  target: string | null;
  swarm: string | null;
  bundleCid: string | null;
  appCid: string | null;
  runId: string | null;
  readOnly: boolean;
  webUrl: string | null;
  mcpUrl: string | null;
  viewUri: string | null;
  pid: number | null;
  revision: number | null;
  checkpoints: SessionCheckpoint[];
  openedAt: string;
  updatedAt: string;
  saved?: boolean;
  outputCid?: string | null;
  published?: { readonly target: string; readonly cid: string } | null;
  error?: string | null;
  allTools: AppToolSpec[];
  views: AppViewSpec[];
  declaredResources: Set<string>;
  supportsOpenSave: boolean;
  toolsLoaded: boolean;
  attachedViewports: Set<string>;
  managedApp?: ManagedDaemonApp | undefined;
  channelEndpoint?: KernelChannelEndpoint | undefined;
  unsubChannelClose?: (() => void) | undefined;
  downstreamClient?: DownstreamMcpClient | undefined;
  connectingPromise?: Promise<DownstreamMcpClient> | undefined;
  pendingCloseRequest?: SessionCloseRequestSignal | undefined;
  cliCloseWaiters: Array<() => void>;
  closingPromise?: Promise<SessionCloseResult> | undefined;
  sdkMetadata?: SessionSdkMetadata | undefined;
  candidateOutputCid?: string | null | undefined;
  metadataSource?: "sdk-report" | "mcp-tool" | "none" | undefined;
  reuseKey: string | null;
  targetBaseCid: string | null;
  eventSeq: number;
  eventListeners: Set<(event: SessionStateEvent) => void>;
  exitCode: number | null;
  exitWaiters: Set<(result: SessionWaitResult) => void>;
}

const RESERVED_BUILTIN_APP_NAMES = new Set(
  builtinApps.filter((entry) => entry.reserved).map((entry) => entry.name),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function parseMaxSessions(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (
    explicit !== undefined &&
    Number.isSafeInteger(explicit) &&
    explicit > 0
  ) {
    return explicit;
  }
  const raw = env.IPAB_MAX_MANAGED_SESSIONS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_MANAGED_SESSIONS;
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause as { code?: unknown }).code === "EPERM"
    ) {
      return true;
    }
    return false;
  }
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidJsonRpcMessage(value: unknown): value is JSONRPCMessage {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0") {
    return false;
  }
  if (typeof value.method === "string") {
    return value.method.length > 0;
  }
  const id = value.id;
  if (typeof id !== "string" && typeof id !== "number") {
    return false;
  }
  return "result" in value || isPlainObject(value.error);
}

export function createKernelChannelTransport(
  endpoint: KernelChannelEndpoint,
): Transport {
  let started = false;
  let closed = false;
  let closeNotified = false;
  let closePromise: Promise<void> | undefined;
  let unsubMessage: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;

  const unsubscribeAll = (): void => {
    const msgUnsub = unsubMessage;
    const clsUnsub = unsubClose;
    unsubMessage = undefined;
    unsubClose = undefined;
    msgUnsub?.();
    clsUnsub?.();
  };

  const notifyClose = (): void => {
    if (closeNotified) return;
    closeNotified = true;
    transport.onclose?.();
  };

  const transport: Transport = {
    start(): Promise<void> {
      if (closed || endpoint.closed) {
        closed = true;
        unsubscribeAll();
        notifyClose();
        return Promise.resolve();
      }
      if (started) return Promise.resolve();
      started = true;
      unsubMessage = endpoint.onMessage((payload) => {
        if (closed) return;
        if (!isValidJsonRpcMessage(payload)) {
          transport.onerror?.(
            new Error(
              "Received invalid JSON-RPC 2.0 message on IPAB MCP channel.",
            ),
          );
          return;
        }
        try {
          transport.onmessage?.(payload);
        } catch (error) {
          transport.onerror?.(
            error instanceof Error
              ? error
              : new Error("Unhandled error in MCP transport onmessage handler"),
          );
        }
      });
      unsubClose = endpoint.onClose(() => {
        closed = true;
        unsubscribeAll();
        notifyClose();
      });
      return Promise.resolve();
    },
    async send(message: JSONRPCMessage): Promise<void> {
      if (closed || endpoint.closed) {
        throw new IpabAbiError(
          "CHANNEL_CLOSED",
          "Cannot send message on a closed IPAB MCP transport.",
        );
      }
      await endpoint.send(
        JSON.parse(JSON.stringify(message)) as JSONRPCMessage,
      );
    },
    close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      unsubscribeAll();
      closePromise = (async () => {
        try {
          if (!endpoint.closed) {
            await endpoint.close();
          }
        } finally {
          notifyClose();
        }
      })();
      return closePromise;
    },
  };

  return transport;
}

function wrapMcpClient(client: Client): DownstreamMcpClient {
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

export async function defaultCreateDownstreamClient(
  url: string,
  capabilities: ClientCapabilities,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<DownstreamMcpClient> {
  const client = new Client(
    { name: "ipab-daemon-session", version: "0.1.0" },
    { capabilities },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  });
  return wrapMcpClient(client);
}

export async function defaultCreateDownstreamClientFromChannel(
  endpoint: KernelChannelEndpoint,
  capabilities: ClientCapabilities,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
): Promise<DownstreamMcpClient> {
  const client = new Client(
    { name: "ipab-daemon-session", version: "0.1.0" },
    { capabilities },
  );
  const transport = createKernelChannelTransport(endpoint);
  await client.connect(transport, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  });
  return wrapMcpClient(client);
}

function extractToolVisibility(tool: Tool): readonly string[] {
  if (isRecord(tool._meta) && isRecord(tool._meta.ui)) {
    const raw = tool._meta.ui.visibility;
    if (Array.isArray(raw)) {
      const strings = raw.filter((v): v is string => typeof v === "string");
      if (strings.length > 0) return strings;
    }
  }
  return ["model", "app"];
}

function toAppToolSpec(tool: Tool): AppToolSpec {
  const uiResourceUri = extractToolResourceUri(tool);
  return {
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: isRecord(tool.inputSchema)
      ? tool.inputSchema
      : { type: "object", properties: {} },
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    visibility: extractToolVisibility(tool),
    ...(uiResourceUri ? { uiResourceUri } : {}),
  };
}

function extractToolResourceUri(tool: Tool): string | null {
  if (!isRecord(tool._meta)) return null;
  if (
    isRecord(tool._meta.ui) &&
    typeof tool._meta.ui.resourceUri === "string" &&
    tool._meta.ui.resourceUri.startsWith("ui://")
  ) {
    return tool._meta.ui.resourceUri;
  }
  const legacy = tool._meta["ui/resourceUri"];
  if (typeof legacy === "string" && legacy.startsWith("ui://")) {
    return legacy;
  }
  return null;
}

const OFFLINE_CSP_KEYS = [
  "connectDomains",
  "resourceDomains",
  "frameDomains",
  "baseUriDomains",
] as const;

function validateOfflineViewMeta(
  sessionId: string,
  viewUri: string,
  meta: Record<string, unknown> | undefined,
): void {
  if (!meta || !isRecord(meta.ui)) return;
  const uiMeta = meta.ui;
  if (isRecord(uiMeta.csp)) {
    for (const key of OFFLINE_CSP_KEYS) {
      const domains = uiMeta.csp[key];
      if (Array.isArray(domains) && domains.length > 0) {
        throw new SessionRegistryError(
          "VIEW_CSP_UNSUPPORTED",
          `View "${viewUri}" declares non-empty CSP ${key} (${domains.map(String).join(", ")}), which is unsupported by the offline self-contained Session Shell. Use pure-text session_call instead.`,
          { sessionId, viewUri, field: `csp.${key}`, domains },
        );
      }
    }
  }
  if (isRecord(uiMeta.permissions)) {
    const enabledPermissions = Object.entries(uiMeta.permissions)
      .filter(([, val]) => val !== false && val !== null && val !== undefined)
      .map(([key]) => key);
    if (enabledPermissions.length > 0) {
      throw new SessionRegistryError(
        "VIEW_CSP_UNSUPPORTED",
        `View "${viewUri}" requests browser permissions (${enabledPermissions.join(", ")}), which are unsupported by the offline self-contained Session Shell. Use pure-text session_call instead.`,
        {
          sessionId,
          viewUri,
          field: "permissions",
          permissions: enabledPermissions,
        },
      );
    }
  }
  if (typeof uiMeta.domain === "string" && uiMeta.domain.trim().length > 0) {
    throw new SessionRegistryError(
      "VIEW_CSP_UNSUPPORTED",
      `View "${viewUri}" requires dedicated domain "${uiMeta.domain}", which is unsupported by the offline self-contained Session Shell. Use pure-text session_call instead.`,
      { sessionId, viewUri, field: "domain", domain: uiMeta.domain },
    );
  }
}

function inferReadOnly(
  tools: readonly AppToolSpec[],
  mode: SessionMode,
): boolean {
  if (mode === "exec") {
    return (
      tools.length > 0 &&
      tools.every((tool) => tool.annotations?.readOnlyHint === true)
    );
  }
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

export function summarizeToolsForInline(
  tools: readonly AppToolSpec[],
): AppToolInlineSummary[] {
  const inlineFull = tools.length <= 8;
  return tools.map((tool) => {
    const props = isRecord(tool.inputSchema.properties)
      ? Object.keys(tool.inputSchema.properties)
      : [];
    return {
      name: tool.name,
      description: tool.description,
      ...(inlineFull
        ? { inputSchema: tool.inputSchema }
        : { parameters: props }),
    };
  });
}

function matchesJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return true;
  }
}

export function validateJsonSchema(
  schema: Record<string, unknown>,
  value: unknown,
  path = "$",
): { readonly valid: boolean; readonly errors: readonly string[] } {
  const errors: string[] = [];

  const check = (node: Record<string, unknown>, val: unknown, loc: string) => {
    if ("const" in node && JSON.stringify(val) !== JSON.stringify(node.const)) {
      errors.push(`${loc}: must equal ${JSON.stringify(node.const)}`);
      return;
    }

    if (Array.isArray(node.enum)) {
      const matched = node.enum.some(
        (candidate) => JSON.stringify(candidate) === JSON.stringify(val),
      );
      if (!matched) {
        errors.push(
          `${loc}: must be one of ${node.enum.map((e) => JSON.stringify(e)).join(", ")}`,
        );
        return;
      }
    }

    if (typeof node.type === "string") {
      if (!matchesJsonType(val, node.type)) {
        errors.push(`${loc}: expected type "${node.type}"`);
        return;
      }
    } else if (Array.isArray(node.type)) {
      const allowed = node.type.filter(
        (t): t is string => typeof t === "string",
      );
      if (allowed.length > 0 && !allowed.some((t) => matchesJsonType(val, t))) {
        errors.push(`${loc}: expected one of types ${allowed.join(", ")}`);
        return;
      }
    }

    if (typeof val === "string") {
      if (typeof node.minLength === "number" && val.length < node.minLength) {
        errors.push(`${loc}: string length must be >= ${node.minLength}`);
      }
      if (typeof node.maxLength === "number" && val.length > node.maxLength) {
        errors.push(`${loc}: string length must be <= ${node.maxLength}`);
      }
      if (typeof node.pattern === "string") {
        try {
          if (!new RegExp(node.pattern).test(val)) {
            errors.push(`${loc}: string must match pattern ${node.pattern}`);
          }
        } catch {
          // Ignore invalid regex in downstream schema.
        }
      }
    }

    if (typeof val === "number") {
      if (typeof node.minimum === "number" && val < node.minimum) {
        errors.push(`${loc}: must be >= ${node.minimum}`);
      }
      if (typeof node.maximum === "number" && val > node.maximum) {
        errors.push(`${loc}: must be <= ${node.maximum}`);
      }
      if (
        typeof node.exclusiveMinimum === "number" &&
        val <= node.exclusiveMinimum
      ) {
        errors.push(`${loc}: must be > ${node.exclusiveMinimum}`);
      }
      if (
        typeof node.exclusiveMaximum === "number" &&
        val >= node.exclusiveMaximum
      ) {
        errors.push(`${loc}: must be < ${node.exclusiveMaximum}`);
      }
    }

    if (Array.isArray(val)) {
      if (typeof node.minItems === "number" && val.length < node.minItems) {
        errors.push(`${loc}: array length must be >= ${node.minItems}`);
      }
      if (typeof node.maxItems === "number" && val.length > node.maxItems) {
        errors.push(`${loc}: array length must be <= ${node.maxItems}`);
      }
      if (isRecord(node.items)) {
        for (let i = 0; i < val.length; i++) {
          check(node.items, val[i], `${loc}[${i}]`);
        }
      }
    }

    if (isRecord(val)) {
      if (Array.isArray(node.required)) {
        for (const reqKey of node.required) {
          if (typeof reqKey === "string" && !Object.hasOwn(val, reqKey)) {
            errors.push(`${loc}: missing required property "${reqKey}"`);
          }
        }
      }
      const props = isRecord(node.properties) ? node.properties : undefined;
      for (const [k, propVal] of Object.entries(val)) {
        if (props && Object.hasOwn(props, k)) {
          const propSchema = props[k];
          if (isRecord(propSchema)) {
            check(propSchema, propVal, `${loc}.${k}`);
          }
        } else if (node.additionalProperties === false) {
          errors.push(`${loc}: unexpected property "${k}"`);
        } else if (isRecord(node.additionalProperties)) {
          check(node.additionalProperties, propVal, `${loc}.${k}`);
        }
      }
    }

    if (Array.isArray(node.allOf)) {
      for (const sub of node.allOf) {
        if (isRecord(sub)) check(sub, val, loc);
      }
    }
    if (Array.isArray(node.anyOf)) {
      const subSchemas = node.anyOf.filter(isRecord);
      if (
        subSchemas.length > 0 &&
        !subSchemas.some((sub) => validateJsonSchema(sub, val, loc).valid)
      ) {
        errors.push(`${loc}: value does not match any allowed schema in anyOf`);
      }
    }
    if (Array.isArray(node.oneOf)) {
      const subSchemas = node.oneOf.filter(isRecord);
      if (subSchemas.length > 0) {
        const matchCount = subSchemas.filter(
          (sub) => validateJsonSchema(sub, val, loc).valid,
        ).length;
        if (matchCount !== 1) {
          errors.push(
            `${loc}: value must match exactly one schema in oneOf (matched ${matchCount})`,
          );
        }
      }
    }
  };

  check(schema, value, path);
  return { valid: errors.length === 0, errors };
}

function startInProcessManagedApp(
  runHost: SessionRunHost,
  prepared: PreparedRun,
  options: {
    readonly sessionId: string;
    readonly openBrowser?: boolean;
    readonly graceMs: number;
    readonly onDiagnostic: (text: string) => void;
    readonly spawnChild?: (
      command: string,
      args: readonly string[],
      spawnOptions: SpawnOptions,
    ) => ChildProcess;
  },
): ManagedDaemonApp {
  const spawnFn =
    options.spawnChild ??
    ((command: string, args: readonly string[], spawnOptions: SpawnOptions) =>
      spawn(command, [...args], spawnOptions));

  const appArgv = [...prepared.argv];

  let resolveReady!: (readyResult: ManagedAppReadyResult) => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  const ready = new Promise<ManagedAppReadyResult>((res, rej) => {
    resolveReady = (readyResult) => {
      if (!readySettled) {
        readySettled = true;
        res(readyResult);
      }
    };
    rejectReady = (err) => {
      if (!readySettled) {
        readySettled = true;
        rej(err);
      }
    };
  });
  ready.catch(() => {});

  let resolveExited!: (exit: ManagedDaemonAppExit) => void;
  const exited = new Promise<ManagedDaemonAppExit>((res) => {
    resolveExited = res;
  });

  const useContextServer = typeof runHost.attachContextServer === "function";
  let contextServer: ContextServer | undefined;
  let channelOpened = false;
  let descriptorReceived = false;

  const ipcRequests = new Map<number, AbortController>();
  const ipcTasks = new Set<Promise<void>>();
  let logChain: Promise<void> = Promise.resolve();
  let logFailed = false;
  let stdoutLogPath: string | undefined;
  let stderrLogPath: string | undefined;
  if (prepared.logConfig.enabled) {
    const logDir = join(
      prepared.logConfig.stateDir,
      "logs",
      prepared.logConfig.runId,
    );
    stdoutLogPath = join(logDir, "stdout.log");
    stderrLogPath = join(logDir, "stderr.log");
    const outPath = stdoutLogPath;
    const errPath = stderrLogPath;
    logChain = mkdir(logDir, { recursive: true, mode: 0o700 })
      .then(() =>
        Promise.all([
          writeFile(outPath, "", { mode: 0o600 }),
          writeFile(errPath, "", { mode: 0o600 }),
        ]),
      )
      .then(() => undefined)
      .catch(() => {
        logFailed = true;
      });
  }
  const appendLogChunk = (
    targetPath: string | undefined,
    chunk: Buffer,
  ): void => {
    if (!targetPath) return;
    logChain = logChain
      .then(() => appendFile(targetPath, chunk))
      .catch(() => {
        logFailed = true;
      });
  };
  let child: ChildProcess | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  let ipcClosed = false;
  let fatalError: Error | undefined;
  let cancellation = 0;
  let finalizeStarted = false;
  let childExited = false;

  const terminateChild = (cancel: boolean, error?: Error) => {
    if (cancel) {
      if (!cancellation) cancellation = 130;
    } else if (error) {
      fatalError ??= error;
    }
    if (error) {
      for (const req of ipcRequests.values()) req.abort(error);
    }
    if (
      child &&
      !childExited &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      child.kill("SIGTERM");
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          if (
            child &&
            !childExited &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            child.kill("SIGKILL");
          }
        }, options.graceMs);
        graceTimer.unref();
      }
    }
  };

  const reply = (frame: Reply) => {
    if (child?.connected) {
      child.send(frame, (error) => {
        if (error && !ipcClosed) {
          terminateChild(false, error);
        }
      });
    }
  };

  const onMessage = (frame: unknown) => {
    if (!requestFrame(frame)) {
      terminateChild(false, new HostError("Invalid IPAB context frame."));
      return;
    }
    if (ipcClosed) {
      reply({ version: 1, id: frame.id, error: "Context server is closed." });
      return;
    }
    if (frame.operation === "cancel") {
      ipcRequests
        .get(Number(frame.args))
        ?.abort(new HostError("Context operation cancelled."));
      return;
    }
    if (ipcRequests.size >= 32 || ipcRequests.has(frame.id)) {
      terminateChild(
        false,
        new HostError("Context request capacity or identity violation."),
      );
      return;
    }
    const controller = new AbortController();
    ipcRequests.set(frame.id, controller);
    const task = runHost
      .runIpc(prepared.runId, frame.operation, frame.args, controller.signal)
      .then(
        (result) => {
          reply({ version: 1, id: frame.id, result });
        },
        (error: unknown) => {
          const errorCode = error instanceof HostError ? error.code : undefined;
          reply({
            version: 1,
            id: frame.id,
            error: formatError(error),
            ...(errorCode ? { errorCode } : {}),
          });
        },
      )
      .finally(() => {
        ipcRequests.delete(frame.id);
        ipcTasks.delete(task);
      });
    ipcTasks.add(task);
  };

  const finalize = (
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ) => {
    if (finalizeStarted) return;
    finalizeStarted = true;
    childExited = true;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
    if (spawnError) fatalError ??= spawnError;

    ipcClosed = true;
    child?.off("message", onMessage);
    const drainError = new HostError(
      cancellation ? "Session app cancelled." : "Session app finished.",
      cancellation || 1,
      cancellation ? "CANCELLED" : "CLOSED",
      "execution",
    );
    for (const req of ipcRequests.values()) req.abort(drainError);

    if (!readySettled) {
      if (
        useContextServer &&
        !spawnError &&
        !fatalError &&
        (prepared.origin === "exec" || (code === 0 && !signal))
      ) {
        resolveReady({ kind: "exited", code, signal });
      } else {
        rejectReady(
          spawnError ??
            fatalError ??
            new HostError(
              `App exited before emitting OpenDescriptor (code=${String(code)}, signal=${String(signal)}).`,
              code ?? 1,
              "APP_EXITED_EARLY",
              "execution",
            ),
        );
      }
    }

    void (async () => {
      await logChain;
      if (contextServer) {
        await contextServer.close().catch(() => {});
      }
      await Promise.allSettled([...ipcTasks]);
      let exitCode = code ?? (cancellation || (signal ? 143 : 1));
      let outputCid: string | null = null;
      let runErrorMessage: string | null = fatalError
        ? formatError(fatalError)
        : null;
      try {
        if (cancellation) {
          const cancelled = await runHost.cancelRun(prepared.runId, {
            exitCode: cancellation,
            reason: fatalError ? formatError(fatalError) : "Session cancelled.",
          });
          exitCode = cancelled.exitCode;
          outputCid = null;
          runErrorMessage = cancelled.record.error?.message ?? runErrorMessage;
        } else {
          const finished = await runHost.finishRun(prepared.runId, {
            code,
            signal,
            ...(fatalError ? { fatalError: formatError(fatalError) } : {}),
            ...(prepared.logConfig.enabled ? { logComplete: !logFailed } : {}),
          });
          exitCode = finished.exitCode;
          outputCid = finished.record.outputCid ?? null;
          runErrorMessage = finished.record.error?.message ?? runErrorMessage;
        }
      } catch (finishError) {
        options.onDiagnostic(
          `[session][${options.sessionId}] Failed to finalize run ${prepared.runId}: ${formatError(finishError)}`,
        );
      }
      resolveExited({
        code,
        signal,
        exitCode,
        cancelled: cancellation !== 0,
        outputCid,
        error: runErrorMessage,
      });
    })();
  };

  try {
    child = spawnFn(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/child.js", import.meta.url)),
        prepared.entryPath,
        ...appArgv,
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        serialization: "advanced",
        shell: false,
        windowsHide: true,
      },
    );
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    finalize(null, null, err);
    return {
      pid: null,
      ready,
      exited,
      close: async () => {
        await exited;
      },
    };
  }

  if (useContextServer) {
    const channels = new Map<string, KernelChannelHandler>([
      [
        IPAB_MCP_CHANNEL_NAME,
        {
          onOpen(endpoint, ctx) {
            if (descriptorReceived) {
              throw new IpabAbiError(
                "CHANNEL_ALREADY_OPEN",
                `Conflicting MCP registration: OpenDescriptor was already emitted for session "${options.sessionId}".`,
              );
            }
            channelOpened = true;
            resolveReady({
              kind: "channel",
              endpoint,
              ...(ctx.metadata !== undefined ? { metadata: ctx.metadata } : {}),
            });
          },
        },
      ],
    ]);
    try {
      contextServer = runHost.attachContextServer!(prepared.runId, child, {
        fatal: (error) => {
          terminateChild(false, error);
        },
        channels,
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      terminateChild(false, err);
      finalize(null, null, err);
      return {
        pid: child.pid ?? null,
        ready,
        exited,
        close: async () => {
          await exited;
        },
      };
    }

    // With ContextServer enabled, ordinary non-OpenDescriptor stdout text MUST NOT kill the child.
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let lineOversized = false;

    const processStdoutLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      if (trimmed.startsWith("{")) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          const descriptor = parseOpenDescriptor(parsed);
          if (channelOpened) {
            options.onDiagnostic(
              `[session][${options.sessionId}] Ignoring conflicting OpenDescriptor after ipab.mcp channel already opened.`,
            );
            return;
          }
          if (!descriptorReceived) {
            descriptorReceived = true;
            resolveReady({ kind: "descriptor", descriptor });
          }
          return;
        } catch {
          // Ordinary JSON-looking stdout line; ignore cleanly.
        }
      }
      options.onDiagnostic(
        `[session][${options.sessionId}][stdout] ${trimmed}`,
      );
    };

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      appendLogChunk(stdoutLogPath, chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const nlIndex = chunk.indexOf(0x0a, offset);
        if (nlIndex === -1) {
          const slice = chunk.subarray(offset);
          if (!lineOversized) {
            lineBytes += slice.length;
            if (lineBytes > MAX_OPEN_DESCRIPTOR_LINE_BYTES) {
              lineOversized = true;
              lineChunks = [];
            } else {
              lineChunks.push(slice);
            }
          }
          break;
        }
        const slice = chunk.subarray(offset, nlIndex);
        if (!lineOversized) {
          if (lineBytes + slice.length <= MAX_OPEN_DESCRIPTOR_LINE_BYTES) {
            lineChunks.push(slice);
            const rawLine = Buffer.concat(lineChunks)
              .toString("utf8")
              .replace(/\r$/, "");
            processStdoutLine(rawLine);
          }
        }
        lineChunks = [];
        lineBytes = 0;
        lineOversized = false;
        offset = nlIndex + 1;
      }
    });
  } else {
    child.on("message", onMessage);

    let firstLineDone = false;
    let firstLineBytes = 0;
    const firstLineChunks: Buffer[] = [];

    const handleFirstLineFailure = (error: HostError) => {
      firstLineDone = true;
      rejectReady(error);
      terminateChild(false, error);
    };

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      if (firstLineDone) {
        return;
      }
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex === -1) {
        firstLineBytes += chunk.length;
        if (firstLineBytes > MAX_OPEN_DESCRIPTOR_LINE_BYTES) {
          handleFirstLineFailure(
            new HostError(
              `Open App descriptor line exceeded ${MAX_OPEN_DESCRIPTOR_LINE_BYTES} byte limit.`,
              1,
              "DESCRIPTOR_TOO_LARGE",
              "execution",
            ),
          );
          return;
        }
        firstLineChunks.push(chunk);
        return;
      }
      const linePart = chunk.subarray(0, newlineIndex);
      if (firstLineBytes + linePart.length > MAX_OPEN_DESCRIPTOR_LINE_BYTES) {
        handleFirstLineFailure(
          new HostError(
            `Open App descriptor line exceeded ${MAX_OPEN_DESCRIPTOR_LINE_BYTES} byte limit.`,
            1,
            "DESCRIPTOR_TOO_LARGE",
            "execution",
          ),
        );
        return;
      }
      firstLineChunks.push(linePart);
      firstLineDone = true;
      const rawLine = Buffer.concat(firstLineChunks)
        .toString("utf8")
        .replace(/\r$/, "");
      firstLineChunks.length = 0;

      try {
        const parsed: unknown = JSON.parse(rawLine);
        const descriptor = parseOpenDescriptor(parsed);
        resolveReady(descriptor);
      } catch (error) {
        handleFirstLineFailure(
          new HostError(
            `Invalid OpenDescriptor from App: ${formatError(error)}`,
            1,
            "INVALID_OPEN_DESCRIPTOR",
            "execution",
          ),
        );
      }
    });
  }

  child.stderr?.on("data", (rawChunk: Buffer | string) => {
    const chunk =
      typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
    appendLogChunk(stderrLogPath, chunk);
    const text = chunk.toString("utf8");
    const trimmed = text.trim();
    if (trimmed) {
      options.onDiagnostic(`[session][${options.sessionId}] ${trimmed}`);
    }
  });

  child.once("error", (error) => {
    finalize(null, null, error);
  });
  child.once("close", (code, signal) => {
    finalize(code, signal);
  });

  return {
    pid: child.pid ?? null,
    ready,
    exited,
    async close(closeOptions) {
      const cancel = closeOptions?.cancel ?? false;
      const reason = closeOptions?.reason
        ? new HostError(
            closeOptions.reason,
            cancel ? 130 : 0,
            cancel ? "CANCELLED" : "CLOSED",
            "execution",
          )
        : undefined;
      terminateChild(cancel, cancel ? reason : undefined);
      await exited;
    },
  };
}

export class SessionRegistry {
  readonly maxSessions: number;
  private readonly stateDir: string;
  private readonly startupTimeoutMs: number;
  private readonly downstreamTimeoutMs: number;
  private readonly graceMs: number;
  private readonly runHost: SessionRunHost | undefined;
  private readonly resolveTarget: (input: string) => Promise<string>;
  private readonly startManagedAppFn:
    | ((
        prepared: PreparedRun,
        options: {
          readonly sessionId: string;
          readonly openBrowser?: boolean;
          readonly graceMs: number;
          readonly onDiagnostic: (text: string) => void;
        },
      ) => ManagedDaemonApp)
    | undefined;
  private readonly createDownstreamClientFn: (
    url: string,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  private readonly createDownstreamClientFromChannelFn: (
    endpoint: KernelChannelEndpoint,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly onDiagnostic: (text: string) => void;
  private readonly getDaemonPort: (() => number | null) | undefined;
  private readonly openBrowserUrlFn: ((url: string) => void) | undefined;

  private readonly sessions = new Map<string, InternalSession>();
  private readonly inFlightOpenByKey = new Map<
    string,
    Promise<{
      readonly session: SessionSummary;
      readonly tools: AppToolInlineSummary[];
      readonly views: readonly AppViewSpec[];
      readonly reused: boolean;
    }>
  >();
  private pendingSessionStarts = 0;
  private nextSessionNumber = 1;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: SessionRegistryOptions) {
    this.stateDir = options.stateDir;
    this.maxSessions = parseMaxSessions(
      options.maxSessions,
      options.env ?? process.env,
    );
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.downstreamTimeoutMs =
      options.downstreamTimeoutMs ?? DEFAULT_DOWNSTREAM_TIMEOUT_MS;
    this.graceMs = options.graceMs ?? DEFAULT_CLOSE_GRACE_MS;
    this.runHost = options.runHost;
    this.resolveTarget = options.resolveTarget ?? resolveLocalPathIfPresent;
    this.startManagedAppFn = options.startManagedApp;
    this.createDownstreamClientFn =
      options.createDownstreamClient ?? defaultCreateDownstreamClient;
    this.createDownstreamClientFromChannelFn =
      options.createDownstreamClientFromChannel ??
      defaultCreateDownstreamClientFromChannel;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.onDiagnostic = options.onDiagnostic ?? (() => {});
    this.getDaemonPort = options.getDaemonPort;
    this.openBrowserUrlFn = options.openBrowserUrl;
  }

  /**
   * Load persisted session metadata on Daemon startup and probe PIDs.
   * Any non-finished session whose process is no longer alive is marked `"crashed"`.
   */
  async init(): Promise<void> {
    let raw: unknown;
    try {
      raw = await readPrivate<unknown>(
        join(this.stateDir, "swarm-daemon"),
        SESSIONS_PERSIST_FILE,
      );
    } catch {
      return;
    }
    if (!isRecord(raw)) return;
    if (
      typeof raw.nextSessionNumber === "number" &&
      Number.isSafeInteger(raw.nextSessionNumber) &&
      raw.nextSessionNumber > this.nextSessionNumber
    ) {
      this.nextSessionNumber = raw.nextSessionNumber;
    }
    if (!Array.isArray(raw.sessions)) return;
    const now = new Date().toISOString();
    let changed = false;

    for (const item of raw.sessions) {
      if (!isRecord(item) || typeof item.sessionId !== "string") continue;
      const mode: SessionMode = item.mode === "exec" ? "exec" : "open";
      const origin: SessionOrigin = item.origin === "cli" ? "cli" : "daemon";
      const persistedStatus =
        typeof item.status === "string"
          ? (item.status as SessionStatus)
          : "crashed";
      if (persistedStatus === "finished") continue;

      const pid = typeof item.pid === "number" ? item.pid : null;
      const alive = pid !== null && this.isProcessAlive(pid);

      let nextStatus: SessionStatus = persistedStatus;
      let errorMsg: string | null =
        typeof item.error === "string" ? item.error : null;

      if (!alive) {
        if (nextStatus !== "crashed") {
          nextStatus = "crashed";
          errorMsg =
            errorMsg ??
            "Session process is no longer running after daemon restart.";
          changed = true;
        }
      } else if (origin === "daemon") {
        // After a daemon restart, previous daemon-owned sessions lost their IPC channel;
        // mark detached if still alive or crashed if no mcpUrl.
        nextStatus =
          typeof item.mcpUrl === "string" && item.mcpUrl.length > 0
            ? "detached"
            : "crashed";
        if (nextStatus === "crashed") {
          errorMsg = errorMsg ?? "Session lost daemon IPC after restart.";
        }
        changed = true;
      }

      const checkpoints: SessionCheckpoint[] = Array.isArray(item.checkpoints)
        ? item.checkpoints
            .filter(isRecord)
            .filter(
              (cp) =>
                typeof cp.bundleCid === "string" &&
                typeof cp.revision === "number",
            )
            .map((cp) => ({
              bundleCid: cp.bundleCid as string,
              revision: cp.revision as number,
              createdAt: typeof cp.createdAt === "string" ? cp.createdAt : now,
            }))
        : [];

      const session: InternalSession = {
        sessionId: item.sessionId,
        uiToken: randomBytes(32).toString("hex"),
        mode,
        origin,
        status: nextStatus,
        target: typeof item.target === "string" ? item.target : null,
        swarm: null,
        bundleCid: typeof item.bundleCid === "string" ? item.bundleCid : null,
        appCid: typeof item.appCid === "string" ? item.appCid : null,
        runId: typeof item.runId === "string" ? item.runId : null,
        readOnly: typeof item.readOnly === "boolean" ? item.readOnly : false,
        webUrl: typeof item.webUrl === "string" ? item.webUrl : null,
        mcpUrl: typeof item.mcpUrl === "string" ? item.mcpUrl : null,
        viewUri: typeof item.viewUri === "string" ? item.viewUri : null,
        pid,
        revision: typeof item.revision === "number" ? item.revision : null,
        checkpoints,
        openedAt: typeof item.openedAt === "string" ? item.openedAt : now,
        updatedAt: changed
          ? now
          : typeof item.updatedAt === "string"
            ? item.updatedAt
            : now,
        error: errorMsg,
        allTools: [],
        views: [],
        declaredResources: new Set<string>(),
        supportsOpenSave: mode === "open",
        toolsLoaded: false,
        attachedViewports: new Set<string>(),
        cliCloseWaiters: [],
        reuseKey: null,
        targetBaseCid: null,
        eventSeq: 0,
        eventListeners: new Set(),
        exitCode: nextStatus === "crashed" ? 1 : null,
        exitWaiters: new Set(),
      };
      this.sessions.set(session.sessionId, session);

      const numMatch = /^s(\d+)$/.exec(session.sessionId);
      if (numMatch) {
        const parsedNum = Number(numMatch[1]);
        if (parsedNum >= this.nextSessionNumber) {
          this.nextSessionNumber = parsedNum + 1;
        }
      }
    }

    if (changed) {
      await this.persist();
    }
  }

  private persist(): Promise<void> {
    const records: PersistedSessionRecord[] = [];
    for (const s of this.sessions.values()) {
      if (s.status === "finished") continue;
      records.push({
        sessionId: s.sessionId,
        mode: s.mode,
        origin: s.origin,
        status: s.status,
        target: s.target,
        bundleCid: s.bundleCid,
        appCid: s.appCid,
        runId: s.runId,
        readOnly: s.readOnly,
        webUrl: s.webUrl,
        mcpUrl: s.mcpUrl,
        viewUri: s.viewUri,
        pid: s.pid,
        revision: s.revision,
        checkpoints: [...s.checkpoints],
        openedAt: s.openedAt,
        updatedAt: s.updatedAt,
        ...(s.error ? { error: s.error } : {}),
      });
    }
    const payload: PersistedSessionsFile = {
      v: 1,
      nextSessionNumber: this.nextSessionNumber,
      sessions: records,
    };
    this.persistChain = this.persistChain
      .then(() =>
        writePrivate(
          join(this.stateDir, "swarm-daemon"),
          SESSIONS_PERSIST_FILE,
          payload,
        ),
      )
      .catch((cause: unknown) => {
        this.onDiagnostic(
          `[session] Failed to persist sessions.json: ${formatError(cause)}`,
        );
      });
    return this.persistChain;
  }

  private allocateSessionId(): string {
    for (;;) {
      const candidate = `s${this.nextSessionNumber++}`;
      if (!this.sessions.has(candidate)) return candidate;
    }
  }

  private activeSlotCount(): number {
    let count = this.pendingSessionStarts;
    for (const s of this.sessions.values()) {
      if (
        s.status === "starting" ||
        s.status === "active" ||
        s.status === "detached" ||
        s.status === "closing"
      ) {
        count++;
      }
    }
    return count;
  }

  private enforceCapacity(): void {
    if (this.activeSlotCount() >= this.maxSessions) {
      throw new SessionRegistryError(
        "MAX_SESSIONS_REACHED",
        `Maximum concurrent managed sessions (${this.maxSessions}) reached. Close an existing session with session_close first.`,
        { maxSessions: this.maxSessions, activeCount: this.activeSlotCount() },
      );
    }
  }

  private reserveCapacitySlot(): () => void {
    this.enforceCapacity();
    this.pendingSessionStarts++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.pendingSessionStarts--;
      }
    };
  }

  hasActiveWork(): boolean {
    if (this.pendingSessionStarts > 0) return true;
    for (const s of this.sessions.values()) {
      if (
        s.status === "starting" ||
        s.status === "active" ||
        s.status === "detached"
      ) {
        return true;
      }
    }
    return false;
  }

  counts(): {
    readonly activeSessions: number;
    readonly detachedSessions: number;
    readonly crashedSessions: number;
  } {
    let activeSessions = 0;
    let detachedSessions = 0;
    let crashedSessions = 0;
    for (const s of this.sessions.values()) {
      if (s.status === "active" || s.status === "starting") activeSessions++;
      else if (s.status === "detached") detachedSessions++;
      else if (s.status === "crashed") crashedSessions++;
    }
    return { activeSessions, detachedSessions, crashedSessions };
  }

  private toSummary(s: InternalSession): SessionSummary {
    return {
      sessionId: s.sessionId,
      mode: s.mode,
      origin: s.origin,
      status: s.status,
      target: s.target,
      bundleCid: s.bundleCid,
      appCid: s.appCid,
      runId: s.runId,
      readOnly: s.readOnly,
      webUrl: s.webUrl,
      viewUri: s.viewUri,
      pid: s.pid,
      revision: s.revision,
      checkpointsCount: s.checkpoints.length,
      openedAt: s.openedAt,
      updatedAt: s.updatedAt,
      ...(s.saved !== undefined ? { saved: s.saved } : {}),
      ...(s.outputCid !== undefined ? { outputCid: s.outputCid } : {}),
      ...(s.error ? { error: s.error } : {}),
    };
  }

  private toDetail(s: InternalSession): SessionDetail {
    return {
      ...this.toSummary(s),
      mcpUrl: s.mcpUrl,
      checkpoints: [...s.checkpoints],
      attachedViewports: [...s.attachedViewports],
      ...(s.published !== undefined ? { published: s.published } : {}),
    };
  }

  private toReadOnlySnapshot(s: InternalSession): SessionReadOnlySnapshot {
    const processAlive =
      s.pid === null
        ? null
        : s.status === "finished"
          ? false
          : this.isProcessAlive(s.pid);
    return {
      ...this.toDetail(s),
      metadataSource:
        s.metadataSource ?? (s.revision !== null ? "mcp-tool" : "none"),
      sdkMetadata: s.sdkMetadata ?? null,
      candidateOutputCid: s.candidateOutputCid ?? null,
      hasFinishTool: s.allTools.some((tool) => tool.name === "finish"),
      hasCancelTool: s.allTools.some((tool) => tool.name === "cancel"),
      processAlive,
    };
  }

  /** Pure read-only snapshot; never connects downstream or mutates detached state. */
  snapshotSessions(options?: {
    readonly includeFinished?: boolean;
  }): readonly SessionReadOnlySnapshot[] {
    const includeFinished = options?.includeFinished ?? true;
    const result: SessionReadOnlySnapshot[] = [];
    for (const s of this.sessions.values()) {
      if (!includeFinished && s.status === "finished") continue;
      result.push(this.toReadOnlySnapshot(s));
    }
    return result;
  }

  snapshotSession(sessionId: string): SessionReadOnlySnapshot | null {
    const s = this.sessions.get(sessionId);
    return s ? this.toReadOnlySnapshot(s) : null;
  }

  verifySessionUiToken(sessionId: string, candidate: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !candidate) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(session.uiToken, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  getSessionUiToken(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.uiToken ?? null;
  }

  getSessionBrowserHostPath(sessionId: string): string | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (
      !session.channelEndpoint &&
      !session.mcpUrl &&
      session.views.length === 0
    ) {
      return null;
    }
    return `/ui/sessions/${encodeURIComponent(session.sessionId)}?token=${session.uiToken}`;
  }

  getPreferredViewUri(sessionId: string): string | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const toolViewUri =
      session.allTools.find((t) => t.uiResourceUri !== undefined)
        ?.uiResourceUri ?? null;
    return toolViewUri ?? session.viewUri ?? session.views[0]?.uri ?? null;
  }

  getSessionBrowserSnapshot(sessionId: string): SessionBrowserSnapshot | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      status: session.status,
      target: session.target,
      bundleCid: session.bundleCid,
      appCid: session.appCid,
      webUrl: session.webUrl,
      viewUri: session.viewUri,
      preferredViewUri: this.getPreferredViewUri(sessionId),
      views: [...session.views],
      ...(session.saved !== undefined ? { saved: session.saved } : {}),
      ...(session.outputCid !== undefined
        ? { outputCid: session.outputCid }
        : {}),
      ...(session.error !== undefined ? { error: session.error } : {}),
      updatedAt: session.updatedAt,
    };
  }

  /** Accept typed SDK metadata bound strictly to the caller's own runId. */
  reportOpenSessionMetadata(
    runId: string,
    report: OpenSessionMetadataReportInput,
  ): boolean {
    let target: InternalSession | undefined;
    for (const candidate of this.sessions.values()) {
      if (candidate.runId === runId) {
        target = candidate;
        break;
      }
    }
    if (!target) return false;
    if (
      !Number.isSafeInteger(report.sequence) ||
      report.sequence < 1 ||
      !Number.isSafeInteger(report.revision) ||
      report.revision < 0
    ) {
      return false;
    }
    const previous = target.sdkMetadata;
    if (previous) {
      if (report.sequence <= previous.sequence) return false;
      if (report.revision < previous.revision) return false;
    }
    const receivedAt = new Date().toISOString();
    target.sdkMetadata = {
      sequence: report.sequence,
      revision: report.revision,
      status: report.status,
      inputCid: report.inputCid,
      lastSavedRevision: report.lastSavedRevision,
      dirty: report.dirty,
      changedFromInput: report.changedFromInput,
      outcomeStatus: report.outcome?.status ?? null,
      receivedAt,
    };
    target.metadataSource = "sdk-report";
    target.revision = report.revision;
    if (report.checkpoint) {
      const exists = target.checkpoints.some(
        (cp) =>
          cp.bundleCid === report.checkpoint!.bundleCid &&
          cp.revision === report.checkpoint!.revision,
      );
      if (!exists) {
        target.checkpoints.push({
          bundleCid: report.checkpoint.bundleCid,
          revision: report.checkpoint.revision,
          createdAt: receivedAt,
        });
      }
    }
    if (report.outcome?.status === "finished") {
      target.candidateOutputCid = report.outcome.bundleCid;
    }
    if (report.targetBaseCid !== undefined) {
      target.targetBaseCid = report.targetBaseCid;
    }
    target.updatedAt = receivedAt;
    this.emitSessionState(target);
    return true;
  }

  /** Update live targetBaseCid after a successful host saveOpenTarget and broadcast. */
  notifyOpenTargetSaved(runId: string, newCid: string): boolean {
    for (const candidate of this.sessions.values()) {
      if (candidate.runId === runId) {
        candidate.targetBaseCid = newCid;
        candidate.updatedAt = new Date().toISOString();
        this.emitSessionState(candidate);
        return true;
      }
    }
    return false;
  }

  private buildSessionStateEvent(s: InternalSession): SessionStateEvent {
    return {
      sessionId: s.sessionId,
      eventSeq: s.eventSeq,
      status: s.status,
      revision: s.revision,
      targetBaseCid: s.targetBaseCid,
      saved: Boolean(s.saved),
      outputCid: s.outputCid ?? null,
      error: s.error ?? null,
      updatedAt: s.updatedAt,
    };
  }

  private buildWaitResult(s: InternalSession): SessionWaitResult {
    const status: "finished" | "crashed" =
      s.status === "crashed" ? "crashed" : "finished";
    const exitCode =
      s.exitCode !== null ? s.exitCode : status === "crashed" ? 1 : 0;
    return {
      sessionId: s.sessionId,
      status,
      exitCode,
      saved: Boolean(s.saved),
      outputCid: s.outputCid ?? null,
      error: s.error ?? null,
    };
  }

  private emitSessionState(s: InternalSession): void {
    s.eventSeq += 1;
    const event = this.buildSessionStateEvent(s);
    for (const listener of [...s.eventListeners]) {
      try {
        listener(event);
      } catch {
        // Ignore individual subscriber errors.
      }
    }
    if (s.status === "finished" || s.status === "crashed") {
      const waitResult = this.buildWaitResult(s);
      const waiters = [...s.exitWaiters];
      s.exitWaiters.clear();
      for (const wake of waiters) {
        try {
          wake(waitResult);
        } catch {
          // Ignore waiter callback errors.
        }
      }
    }
  }

  getSessionStateEvent(sessionId: string): SessionStateEvent | null {
    const s = this.sessions.get(sessionId);
    return s ? this.buildSessionStateEvent(s) : null;
  }

  subscribeSessionEvents(
    sessionId: string,
    listener: (event: SessionStateEvent) => void,
  ): () => void {
    const s = this.requireSession(sessionId);
    s.eventListeners.add(listener);
    return () => {
      s.eventListeners.delete(listener);
    };
  }

  waitForSessionEvent(
    sessionId: string,
    afterSeq = 0,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<{ readonly event: SessionStateEvent; readonly changed: boolean }> {
    const s = this.requireSession(sessionId);
    const clampedTimeout = Math.max(0, Math.min(25_000, Math.floor(timeoutMs)));
    if (
      s.eventSeq > afterSeq ||
      s.status === "finished" ||
      s.status === "crashed" ||
      clampedTimeout === 0
    ) {
      return Promise.resolve({
        event: this.buildSessionStateEvent(s),
        changed: s.eventSeq > afterSeq,
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({
        event: this.buildSessionStateEvent(s),
        changed: false,
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (event: SessionStateEvent, changed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.eventListeners.delete(onEvent);
        signal?.removeEventListener("abort", onAbort);
        resolve({ event, changed });
      };
      const onEvent = (event: SessionStateEvent) => {
        if (
          event.eventSeq > afterSeq ||
          event.status === "finished" ||
          event.status === "crashed"
        ) {
          finish(event, event.eventSeq > afterSeq);
        }
      };
      const onAbort = () => {
        finish(this.buildSessionStateEvent(s), s.eventSeq > afterSeq);
      };
      const timer = setTimeout(() => {
        finish(this.buildSessionStateEvent(s), s.eventSeq > afterSeq);
      }, clampedTimeout);
      timer.unref();
      s.eventListeners.add(onEvent);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  waitForSessionExit(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionWaitResult> {
    const s = this.requireSession(sessionId);
    if (s.status === "finished" || s.status === "crashed") {
      return Promise.resolve(this.buildWaitResult(s));
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new HostError("Wait aborted.", 130, "CANCELLED", "session"),
      );
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onExit = (result: SessionWaitResult) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        s.exitWaiters.delete(onExit);
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new HostError("Wait aborted.", 130, "CANCELLED", "session"),
        );
      };
      s.exitWaiters.add(onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private modelVisibleTools(s: InternalSession): AppToolSpec[] {
    return s.allTools.filter((tool) => tool.visibility.includes("model"));
  }

  private requireSession(sessionId: string): InternalSession {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw new SessionRegistryError(
        "SESSION_NOT_FOUND",
        `Session "${sessionId}" not found. Call session_list to inspect available sessions.`,
        { sessionId },
      );
    }
    return s;
  }

  private async ensureDownstreamConnected(
    session: InternalSession,
  ): Promise<DownstreamMcpClient> {
    if (
      session.status === "closing" ||
      session.status === "finished" ||
      session.status === "crashed"
    ) {
      throw new SessionRegistryError(
        "SESSION_CLOSED",
        `Session "${session.sessionId}" is in status "${session.status}" and cannot connect to downstream MCP.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.downstreamClient && session.toolsLoaded) {
      return session.downstreamClient;
    }
    if (session.connectingPromise) {
      return session.connectingPromise;
    }
    if (!session.mcpUrl && !session.channelEndpoint) {
      throw new SessionRegistryError(
        "SESSION_NO_MCP",
        `Session "${session.sessionId}" does not expose a downstream MCP endpoint.`,
        { sessionId: session.sessionId },
      );
    }

    const connectTask = (async (): Promise<DownstreamMcpClient> => {
      let client = session.downstreamClient;
      let createdHere = false;
      try {
        if (!client) {
          const capabilities: ClientCapabilities = {
            extensions: {
              [MCP_APPS_EXTENSION_ID]: {
                mimeTypes: [MCP_APPS_MIME_TYPE],
              },
            },
          };
          const channelEndpoint = session.channelEndpoint;
          client = await withTimeout(
            (signal) =>
              channelEndpoint
                ? this.createDownstreamClientFromChannelFn(
                    channelEndpoint,
                    capabilities,
                    {
                      signal,
                      timeoutMs: this.startupTimeoutMs,
                    },
                  )
                : this.createDownstreamClientFn(session.mcpUrl!, capabilities, {
                    signal,
                    timeoutMs: this.startupTimeoutMs,
                  }),
            this.startupTimeoutMs,
            `Downstream MCP connect for session ${session.sessionId}`,
          );
          createdHere = true;
          if (
            session.status === "closing" ||
            session.status === "finished" ||
            session.status === "crashed"
          ) {
            throw new SessionRegistryError(
              "SESSION_CLOSED",
              `Session "${session.sessionId}" transitioned to "${session.status}" while connecting to downstream MCP.`,
              { sessionId: session.sessionId, status: session.status },
            );
          }
        }
        if (!session.toolsLoaded) {
          const [toolsRes, resourcesRes] = await withTimeout(
            (signal) =>
              Promise.all([
                client!.listTools({ signal }),
                client!.listResources({ signal }),
              ]),
            this.startupTimeoutMs,
            `Downstream MCP discovery for session ${session.sessionId}`,
          );
          if (
            session.status === "closing" ||
            session.status === "finished" ||
            session.status === "crashed"
          ) {
            throw new SessionRegistryError(
              "SESSION_CLOSED",
              `Session "${session.sessionId}" transitioned to "${session.status}" during downstream MCP discovery.`,
              { sessionId: session.sessionId, status: session.status },
            );
          }
          session.allTools = toolsRes.tools.map(toAppToolSpec);
          const viewsMap = new Map<string, AppViewSpec>();
          const declaredResources = new Set<string>();
          for (const r of resourcesRes.resources) {
            declaredResources.add(r.uri);
            if (r.uri.startsWith("ui://")) {
              viewsMap.set(r.uri, {
                uri: r.uri,
                name: r.name,
                ...(r.description !== undefined
                  ? { description: r.description }
                  : {}),
                ...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
              });
            }
          }
          for (const tool of toolsRes.tools) {
            const toolViewUri = extractToolResourceUri(tool);
            if (toolViewUri) {
              declaredResources.add(toolViewUri);
              if (!viewsMap.has(toolViewUri)) {
                viewsMap.set(toolViewUri, {
                  uri: toolViewUri,
                  name: tool.name,
                  mimeType: MCP_APPS_MIME_TYPE,
                });
              }
            }
          }
          session.views = [...viewsMap.values()];
          session.declaredResources = declaredResources;
          const primaryToolViewUri =
            session.allTools.find((t) => t.uiResourceUri !== undefined)
              ?.uiResourceUri ?? null;
          session.viewUri = primaryToolViewUri ?? session.views[0]?.uri ?? null;
          session.readOnly = inferReadOnly(session.allTools, session.mode);
          session.toolsLoaded = true;
        }
        session.downstreamClient = client;
        return client;
      } catch (cause) {
        if (createdHere && client) {
          await client.close().catch(() => {});
        }
        throw cause;
      }
    })().finally(() => {
      if (session.connectingPromise === connectTask) {
        session.connectingPromise = undefined;
      }
    });

    session.connectingPromise = connectTask;
    return connectTask;
  }

  private startManagedAppFor(
    prepared: PreparedRun,
    sessionId: string,
    openBrowser?: boolean,
  ): ManagedDaemonApp {
    if (this.startManagedAppFn) {
      return this.startManagedAppFn(prepared, {
        sessionId,
        ...(openBrowser !== undefined ? { openBrowser } : {}),
        graceMs: this.graceMs,
        onDiagnostic: this.onDiagnostic,
      });
    }
    if (!this.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    return startInProcessManagedApp(this.runHost, prepared, {
      sessionId,
      ...(openBrowser !== undefined ? { openBrowser } : {}),
      graceMs: this.graceMs,
      onDiagnostic: this.onDiagnostic,
    });
  }

  private maybeOpenBrowserForSession(session: InternalSession): void {
    if (session.webUrl) {
      try {
        this.openBrowserUrlFn?.(session.webUrl);
      } catch (cause) {
        this.onDiagnostic(
          `[session][${session.sessionId}] Failed to open browser URL: ${formatError(cause)}`,
        );
      }
      return;
    }
    if (session.channelEndpoint || session.mcpUrl) {
      const hostPath = this.getSessionBrowserHostPath(session.sessionId);
      const daemonPort = this.getDaemonPort?.() ?? null;
      if (hostPath && daemonPort && daemonPort > 0) {
        const browserUrl = `http://127.0.0.1:${daemonPort}${hostPath}`;
        try {
          this.openBrowserUrlFn?.(browserUrl);
        } catch (cause) {
          this.onDiagnostic(
            `[session][${session.sessionId}] Failed to open browser host URL: ${formatError(cause)}`,
          );
        }
      }
    }
  }

  private findReusableSession(reuseKey: string): InternalSession | undefined {
    for (const s of this.sessions.values()) {
      if (s.mode !== "open") continue;
      if (s.reuseKey !== reuseKey) continue;
      if (s.status !== "active" && s.status !== "detached") continue;
      if (s.pid !== null && !this.isProcessAlive(s.pid)) continue;
      return s;
    }
    return undefined;
  }

  private async attachReusableSession(
    session: InternalSession,
    options: {
      readonly viewportId?: string;
      readonly openBrowser?: boolean;
    },
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: true;
  }> {
    let changed = false;
    if (options.viewportId) {
      session.attachedViewports.add(options.viewportId);
    }
    if (session.status === "detached") {
      session.status = "active";
      changed = true;
    }
    session.updatedAt = new Date().toISOString();
    if (changed) {
      await this.persist();
      this.emitSessionState(session);
    }
    if (options.openBrowser === true) {
      this.maybeOpenBrowserForSession(session);
    }
    return {
      session: this.toSummary(session),
      tools: summarizeToolsForInline(this.modelVisibleTools(session)),
      views: [...session.views],
      reused: true,
    };
  }

  private async launchDaemonSession(
    mode: SessionMode,
    prepared: PreparedRun,
    meta: {
      readonly target: string | null;
      readonly swarm: string | null;
      readonly openBrowser?: boolean;
      readonly viewportId?: string;
      readonly reuseKey?: string | null;
      readonly targetBaseCid?: string | null;
    },
    releaseReservedSlot?: () => void,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
  }> {
    if (!releaseReservedSlot) {
      this.enforceCapacity();
    }
    const sessionId = this.allocateSessionId();
    const now = new Date().toISOString();

    const session: InternalSession = {
      sessionId,
      uiToken: randomBytes(32).toString("hex"),
      mode,
      origin: "daemon",
      status: "starting",
      target: meta.target,
      swarm: meta.swarm,
      bundleCid: prepared.targetCid ?? null,
      appCid: prepared.appCid,
      runId: prepared.runId,
      readOnly: false,
      webUrl: null,
      mcpUrl: null,
      viewUri: null,
      pid: null,
      revision: null,
      checkpoints: [],
      openedAt: now,
      updatedAt: now,
      allTools: [],
      views: [],
      declaredResources: new Set<string>(),
      supportsOpenSave: mode === "open",
      toolsLoaded: false,
      attachedViewports: new Set(meta.viewportId ? [meta.viewportId] : []),
      cliCloseWaiters: [],
      reuseKey: meta.reuseKey ?? null,
      targetBaseCid:
        meta.targetBaseCid ?? prepared.openTarget?.initialCid ?? null,
      eventSeq: 0,
      eventListeners: new Set(),
      exitCode: null,
      exitWaiters: new Set(),
    };
    releaseReservedSlot?.();
    this.sessions.set(sessionId, session);
    await this.persist();

    let managedApp: ManagedDaemonApp | undefined;
    try {
      managedApp = this.startManagedAppFor(
        prepared,
        sessionId,
        meta.openBrowser,
      );
      session.managedApp = managedApp;
      session.pid = managedApp.pid;

      // Monitor process exit -> normal code 0 exit transitions to finished; non-zero or signal transitions to crashed
      void managedApp.exited.then((exit) => {
        if (session.status === "active" || session.status === "detached") {
          session.unsubChannelClose?.();
          session.unsubChannelClose = undefined;
          session.channelEndpoint = undefined;
          const client = session.downstreamClient;
          session.downstreamClient = undefined;
          void client?.close().catch(() => {});
          session.exitCode = exit.exitCode;
          if (exit.code === 0 && !exit.signal && !exit.cancelled) {
            session.status = "finished";
            session.saved = false;
            session.outputCid = exit.outputCid ?? null;
            session.error = null;
          } else {
            session.status = "crashed";
            session.error = `App process exited unexpectedly (code=${String(exit.code)}, signal=${String(exit.signal)}).`;
          }
          session.updatedAt = new Date().toISOString();
          void this.persist();
          this.emitSessionState(session);
        }
      });

      const readyResult = await withTimeout(
        () => managedApp!.ready,
        this.startupTimeoutMs,
        `Starting ${mode} app for session ${sessionId}`,
      );
      if ("kind" in readyResult && readyResult.kind === "exited") {
        // Non-MCP batch exec App finished before opening an MCP channel.
        const exit = await managedApp.exited;
        session.exitCode = exit.exitCode;
        session.outputCid = exit.outputCid ?? null;
        session.saved = false;
        if (exit.exitCode === 0 && !exit.signal && !exit.cancelled) {
          session.status = "finished";
          session.error = null;
        } else {
          session.status = "crashed";
          session.error =
            exit.error ??
            `App process exited with code ${String(exit.exitCode)}${exit.signal ? ` (signal=${exit.signal})` : ""}.`;
        }
        session.updatedAt = new Date().toISOString();
        await this.persist();
        this.emitSessionState(session);
        return {
          session: this.toSummary(session),
          tools: [],
          views: [],
        };
      }
      if ("kind" in readyResult && readyResult.kind === "channel") {
        session.webUrl = null;
        session.mcpUrl = null;
        session.channelEndpoint = readyResult.endpoint;
        if (
          isRecord(readyResult.metadata) &&
          isRecord(readyResult.metadata.lifecycle) &&
          readyResult.metadata.lifecycle.kind === "open-v1"
        ) {
          session.supportsOpenSave = true;
        }
        session.unsubChannelClose = readyResult.endpoint.onClose(() => {
          if (session.status === "active" || session.status === "detached") {
            session.channelEndpoint = undefined;
            const client = session.downstreamClient;
            session.downstreamClient = undefined;
            void client?.close().catch(() => {});
          }
        });
        await this.ensureDownstreamConnected(session);
      } else {
        const descriptor =
          "kind" in readyResult ? readyResult.descriptor : readyResult;
        session.webUrl = descriptor.interfaces.web?.url ?? null;
        session.mcpUrl = descriptor.interfaces.mcp?.url ?? null;
        if (descriptor.bundleCid) session.bundleCid = descriptor.bundleCid;
        if (descriptor.appCid) session.appCid = descriptor.appCid;

        if (session.mcpUrl) {
          await this.ensureDownstreamConnected(session);
        }
      }

      session.status = "active";
      session.updatedAt = new Date().toISOString();
      await this.persist();
      this.emitSessionState(session);

      if (meta.openBrowser === true && !session.webUrl) {
        this.maybeOpenBrowserForSession(session);
      }

      return {
        session: this.toSummary(session),
        tools: summarizeToolsForInline(this.modelVisibleTools(session)),
        views: [...session.views],
      };
    } catch (cause) {
      session.unsubChannelClose?.();
      session.unsubChannelClose = undefined;
      session.channelEndpoint = undefined;
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
      if (managedApp) {
        await managedApp
          .close({ cancel: true, reason: formatError(cause) })
          .catch(() => {});
      } else if (this.runHost) {
        await this.runHost
          .cancelRun(prepared.runId, {
            exitCode: 1,
            reason: formatError(cause),
          })
          .catch(() => {});
      }
      this.sessions.delete(sessionId);
      await this.persist();
      throw cause;
    }
  }

  async openSession(
    params: SessionOpenParams,
    viewportId?: string,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: boolean;
  }> {
    if (!this.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }

    const resolvedTarget = await this.resolveTarget(params.target);
    const resolvedApp =
      params.app !== undefined
        ? await this.resolveTarget(params.app)
        : undefined;

    let preResolved: ResolvedOpenTarget | undefined;
    if (this.runHost.resolveOpenTarget) {
      preResolved = await this.runHost.resolveOpenTarget({
        target: resolvedTarget,
        ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
        ...(resolvedApp !== undefined ? { appCid: resolvedApp } : {}),
        ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
        ...(params.raw !== undefined ? { raw: params.raw } : {}),
      });
    }

    const reuseKey = preResolved?.reuseKey ?? null;

    // 1. Check reusable active/detached session & in-flight coalescing unless newSession is true.
    if (!params.newSession && reuseKey !== null) {
      const existing = this.findReusableSession(reuseKey);
      if (existing) {
        return await this.attachReusableSession(existing, {
          ...(viewportId !== undefined ? { viewportId } : {}),
          ...(params.openBrowser !== undefined
            ? { openBrowser: params.openBrowser }
            : {}),
        });
      }

      const inFlight = this.inFlightOpenByKey.get(reuseKey);
      if (inFlight) {
        const created = await inFlight;
        const targetSession = this.sessions.get(created.session.sessionId);
        if (
          targetSession &&
          targetSession.mode === "open" &&
          (targetSession.status === "active" ||
            targetSession.status === "detached") &&
          (targetSession.pid === null || this.isProcessAlive(targetSession.pid))
        ) {
          return await this.attachReusableSession(targetSession, {
            ...(viewportId !== undefined ? { viewportId } : {}),
            ...(params.openBrowser !== undefined
              ? { openBrowser: params.openBrowser }
              : {}),
          });
        }
      }
    }

    const launchTask = (async (): Promise<{
      readonly session: SessionSummary;
      readonly tools: AppToolInlineSummary[];
      readonly views: readonly AppViewSpec[];
      readonly reused: boolean;
    }> => {
      const releaseSlot = this.reserveCapacitySlot();
      let prepared: PreparedRun | undefined;
      let handedOff = false;
      try {
        prepared = await this.runHost!.prepareRun({
          origin: "open",
          target: preResolved?.normalizedTarget ?? resolvedTarget,
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(resolvedApp !== undefined ? { appCid: resolvedApp } : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          ...(params.raw !== undefined ? { raw: params.raw } : {}),
          ...(params.log !== undefined ? { log: params.log } : {}),
          ...(preResolved !== undefined ? { preResolved } : {}),
          history: true,
          retain: true,
        });
        handedOff = true;
        const launched = await this.launchDaemonSession(
          "open",
          prepared,
          {
            target: preResolved?.targetLabel ?? params.target,
            swarm: preResolved?.swarmUrl ?? params.swarm ?? null,
            reuseKey,
            targetBaseCid:
              preResolved?.openTarget?.initialCid ??
              prepared.openTarget?.initialCid ??
              null,
            ...(params.openBrowser !== undefined
              ? { openBrowser: params.openBrowser }
              : {}),
            ...(viewportId !== undefined ? { viewportId } : {}),
          },
          releaseSlot,
        );
        return { ...launched, reused: false };
      } catch (cause) {
        if (prepared && !handedOff) {
          await this.runHost!.cancelRun(prepared.runId, {
            exitCode: 1,
            reason: formatError(cause),
          }).catch(() => {});
        }
        throw cause;
      } finally {
        releaseSlot();
      }
    })();

    if (!params.newSession && reuseKey !== null) {
      this.inFlightOpenByKey.set(reuseKey, launchTask);
      void launchTask
        .finally(() => {
          if (this.inFlightOpenByKey.get(reuseKey) === launchTask) {
            this.inFlightOpenByKey.delete(reuseKey);
          }
        })
        .catch(() => {});
    }

    return await launchTask;
  }

  async execSession(
    params: SessionExecParams,
    viewportId?: string,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
  }> {
    if (!this.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const releaseSlot = this.reserveCapacitySlot();
    let prepared: PreparedRun | undefined;
    let handedOff = false;
    try {
      const normalizedApp = params.app.trim();
      const bareReserved = normalizedApp.startsWith("builtin:app.")
        ? normalizedApp.slice("builtin:app.".length)
        : normalizedApp;
      const resolvedApp = RESERVED_BUILTIN_APP_NAMES.has(bareReserved)
        ? normalizedApp
        : await this.resolveTarget(params.app);
      prepared = await this.runHost.prepareRun({
        origin: "exec",
        appCid: resolvedApp,
        ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
        ...(params.argv !== undefined ? { argv: params.argv } : {}),
        ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
        ...(params.log !== undefined ? { log: params.log } : {}),
        history: true,
        retain: true,
      });
      handedOff = true;
      return await this.launchDaemonSession(
        "exec",
        prepared,
        {
          target: null,
          swarm: params.swarm ?? null,
          reuseKey: null,
          targetBaseCid: null,
          ...(params.openBrowser !== undefined
            ? { openBrowser: params.openBrowser }
            : {}),
          ...(viewportId !== undefined ? { viewportId } : {}),
        },
        releaseSlot,
      );
    } catch (cause) {
      if (prepared && !handedOff) {
        await this.runHost
          .cancelRun(prepared.runId, {
            exitCode: 1,
            reason: formatError(cause),
          })
          .catch(() => {});
      }
      throw cause;
    } finally {
      releaseSlot();
    }
  }

  async registerCliSession(
    params: RegisterCliSessionParams,
  ): Promise<SessionSummary> {
    this.enforceCapacity();
    const sessionId =
      params.sessionId && params.sessionId.trim().length > 0
        ? params.sessionId.trim()
        : this.allocateSessionId();
    const now = new Date().toISOString();

    const session: InternalSession = {
      sessionId,
      uiToken: randomBytes(32).toString("hex"),
      mode: params.mode,
      origin: "cli",
      status: "active",
      target: params.target ?? null,
      swarm: null,
      bundleCid: params.bundleCid ?? null,
      appCid: params.appCid ?? null,
      runId: params.runId ?? null,
      readOnly: params.readOnly ?? params.mode === "exec",
      webUrl: params.webUrl ?? null,
      mcpUrl: params.mcpUrl ?? null,
      viewUri: null,
      pid: params.pid ?? null,
      revision: params.revision ?? null,
      checkpoints: [],
      openedAt: now,
      updatedAt: now,
      allTools: [],
      views: [],
      declaredResources: new Set<string>(),
      supportsOpenSave: params.mode === "open",
      toolsLoaded: false,
      attachedViewports: new Set<string>(),
      cliCloseWaiters: [],
      reuseKey: null,
      targetBaseCid: null,
      eventSeq: 0,
      eventListeners: new Set(),
      exitCode: null,
      exitWaiters: new Set(),
    };
    this.sessions.set(sessionId, session);
    if (session.mcpUrl) {
      await this.ensureDownstreamConnected(session).catch((cause: unknown) => {
        this.onDiagnostic(
          `[session][${sessionId}] Deferred downstream MCP discovery: ${formatError(cause)}`,
        );
      });
    }
    await this.persist();
    return this.toSummary(session);
  }

  async registerCliChannelSession(
    params: RegisterCliChannelSessionParams,
  ): Promise<{
    readonly session: SessionSummary;
    readonly browserHostPath: string | null;
  }> {
    this.enforceCapacity();
    const sessionId =
      params.sessionId && params.sessionId.trim().length > 0
        ? params.sessionId.trim()
        : this.allocateSessionId();
    const now = new Date().toISOString();
    const hasOpenV1Lifecycle =
      isRecord(params.metadata) &&
      isRecord(params.metadata.lifecycle) &&
      params.metadata.lifecycle.kind === "open-v1";

    const session: InternalSession = {
      sessionId,
      uiToken: randomBytes(32).toString("hex"),
      mode: params.mode,
      origin: "cli",
      status: "active",
      target: params.target ?? null,
      swarm: null,
      bundleCid: params.bundleCid ?? null,
      appCid: params.appCid ?? null,
      runId: params.runId,
      readOnly: params.readOnly ?? params.mode === "exec",
      webUrl: null,
      mcpUrl: null,
      channelEndpoint: params.channelEndpoint,
      viewUri: null,
      pid: params.pid ?? null,
      revision: null,
      checkpoints: [],
      openedAt: now,
      updatedAt: now,
      allTools: [],
      views: [],
      declaredResources: new Set<string>(),
      supportsOpenSave: params.mode === "open" || hasOpenV1Lifecycle,
      toolsLoaded: false,
      attachedViewports: new Set<string>(),
      cliCloseWaiters: [],
      reuseKey: null,
      targetBaseCid: null,
      eventSeq: 0,
      eventListeners: new Set(),
      exitCode: null,
      exitWaiters: new Set(),
    };
    session.unsubChannelClose = params.channelEndpoint.onClose(() => {
      if (session.status === "active" || session.status === "detached") {
        session.channelEndpoint = undefined;
        const client = session.downstreamClient;
        session.downstreamClient = undefined;
        void client?.close().catch(() => {});
      }
    });
    this.sessions.set(sessionId, session);
    await this.persist();
    return {
      session: this.toSummary(session),
      browserHostPath: this.getSessionBrowserHostPath(sessionId),
    };
  }

  async ensureSessionReady(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.status !== "active" && session.status !== "detached") return;
    if (session.toolsLoaded) return;
    if (!session.channelEndpoint && !session.mcpUrl) return;
    await this.ensureDownstreamConnected(session);
  }

  async heartbeatCliSession(
    sessionId: string,
    params: HeartbeatCliSessionParams = {},
  ): Promise<{
    readonly ok: true;
    readonly status: SessionStatus;
    readonly closeRequest: SessionCloseRequestSignal | null;
  }> {
    const session = this.requireSession(sessionId);
    session.updatedAt = new Date().toISOString();
    if (params.revision !== undefined) session.revision = params.revision;
    if (params.webUrl !== undefined) session.webUrl = params.webUrl;
    if (params.mcpUrl !== undefined) session.mcpUrl = params.mcpUrl;
    if (params.checkpoint) {
      session.checkpoints.push({
        bundleCid: params.checkpoint.bundleCid,
        revision: params.checkpoint.revision,
        createdAt: session.updatedAt,
      });
    }
    await this.persist();
    return {
      ok: true,
      status: session.status,
      closeRequest: session.pendingCloseRequest ?? null,
    };
  }

  async unregisterCliSession(
    sessionId: string,
    params: UnregisterCliSessionParams = {},
  ): Promise<SessionSummary> {
    const session = this.requireSession(sessionId);
    session.unsubChannelClose?.();
    session.unsubChannelClose = undefined;
    const channelEndpoint = session.channelEndpoint;
    session.channelEndpoint = undefined;
    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    await client?.close().catch(() => {});
    await channelEndpoint?.close("CLI session ended.").catch(() => {});

    session.updatedAt = new Date().toISOString();
    if (params.crashed) {
      session.status = "crashed";
      session.exitCode = 1;
      session.error = params.error ?? "CLI session exited abnormally.";
    } else {
      session.status = "finished";
      session.exitCode = 0;
      session.saved = params.saved ?? false;
      session.outputCid = params.outputCid ?? null;
    }

    const waiters = session.cliCloseWaiters.splice(0);
    for (const wake of waiters) wake();

    await this.persist();
    this.emitSessionState(session);
    return this.toSummary(session);
  }

  listSessions(
    options: { readonly includeCrashed?: boolean } = {},
  ): SessionSummary[] {
    const includeCrashed = options.includeCrashed ?? true;
    const result: SessionSummary[] = [];
    for (const s of this.sessions.values()) {
      if (s.status === "finished") continue;
      if (!includeCrashed && s.status === "crashed") continue;
      result.push(this.toSummary(s));
    }
    return result;
  }

  async inspectSession(sessionId: string): Promise<{
    readonly session: SessionDetail;
    readonly tools: readonly AppToolSpec[];
    readonly views: readonly AppViewSpec[];
  }> {
    const session = this.requireSession(sessionId);
    if (
      (session.status === "active" || session.status === "detached") &&
      (session.mcpUrl || session.channelEndpoint) &&
      !session.toolsLoaded
    ) {
      await this.ensureDownstreamConnected(session);
    }
    return {
      session: this.toDetail(session),
      tools: this.modelVisibleTools(session),
      views: [...session.views],
    };
  }

  attachViewport(sessionId: string, viewportId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.attachedViewports.add(viewportId);
  }

  async onViewportDisconnected(viewportId: string): Promise<void> {
    let changed = false;
    const now = new Date().toISOString();
    for (const session of this.sessions.values()) {
      if (!session.attachedViewports.has(viewportId)) continue;
      session.attachedViewports.delete(viewportId);
      if (
        session.origin === "daemon" &&
        session.status === "active" &&
        session.attachedViewports.size === 0
      ) {
        session.status = "detached";
        session.updatedAt = now;
        changed = true;
        this.emitSessionState(session);
      }
    }
    if (changed) {
      await this.persist();
    }
  }

  async viewSession(
    sessionId: string,
    viewUri?: string,
    viewportId?: string,
  ): Promise<SessionViewResult> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot be viewed.`,
        { sessionId, status: session.status },
      );
    }
    if ((session.mcpUrl || session.channelEndpoint) && !session.toolsLoaded) {
      await this.ensureDownstreamConnected(session);
    }
    let resolvedViewUri = viewUri ?? session.viewUri;
    if (viewUri !== undefined) {
      const matched = session.views.find((v) => v.uri === viewUri);
      if (!matched) {
        throw new SessionRegistryError(
          "VIEW_NOT_FOUND",
          `View "${viewUri}" not found in session "${sessionId}". Available views: ${session.views.map((v) => v.uri).join(", ") || "(none)"}.`,
          {
            sessionId,
            viewUri,
            availableViews: session.views.map((v) => v.uri),
          },
        );
      }
      resolvedViewUri = matched.uri;
    }

    let changed = false;
    if (session.status === "detached") {
      session.status = "active";
      changed = true;
    }
    if (viewportId) {
      session.attachedViewports.add(viewportId);
    }
    session.updatedAt = new Date().toISOString();
    if (changed) {
      await this.persist();
      this.emitSessionState(session);
    }

    const summary = `Session ${session.sessionId} (${session.mode}, ${session.status})${session.webUrl ? ` — Web UI: ${session.webUrl}` : ""}`;
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      status: session.status,
      webUrl: session.webUrl,
      viewUri: resolvedViewUri,
      summary,
    };
  }

  async fetchViewHtml(
    sessionId: string,
    viewUri?: string,
  ): Promise<SessionFetchViewResult> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot serve UI views.`,
        { sessionId, status: session.status },
      );
    }
    const client = await this.ensureDownstreamConnected(session);
    const resolvedUri = viewUri ?? session.viewUri ?? session.views[0]?.uri;
    if (!resolvedUri) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `Session "${sessionId}" does not expose any MCP App UI view.`,
        { sessionId },
      );
    }
    if (
      viewUri !== undefined &&
      !session.views.some((v) => v.uri === viewUri)
    ) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `View "${viewUri}" is not declared by session "${sessionId}". Available views: ${session.views.map((v) => v.uri).join(", ") || "(none)"}.`,
        {
          sessionId,
          viewUri,
          availableViews: session.views.map((v) => v.uri),
        },
      );
    }

    const result = await withTimeout(
      (signal) =>
        client.readResource(
          { uri: resolvedUri },
          { signal, timeoutMs: this.downstreamTimeoutMs },
        ),
      this.downstreamTimeoutMs,
      `Fetching view ${resolvedUri} for session ${sessionId}`,
    );

    const htmlEntry =
      result.contents.find(
        (item) =>
          "text" in item &&
          typeof item.text === "string" &&
          typeof item.mimeType === "string" &&
          item.mimeType.toLowerCase().startsWith("text/html"),
      ) ??
      result.contents.find(
        (item) => "text" in item && typeof item.text === "string",
      );

    if (
      !htmlEntry ||
      !("text" in htmlEntry) ||
      typeof htmlEntry.text !== "string"
    ) {
      throw new SessionRegistryError(
        "VIEW_NOT_FOUND",
        `View "${resolvedUri}" in session "${sessionId}" returned no HTML text content.`,
        { sessionId, viewUri: resolvedUri },
      );
    }

    const entryMeta =
      "_meta" in htmlEntry && isRecord(htmlEntry._meta)
        ? htmlEntry._meta
        : undefined;
    const resultMeta =
      "_meta" in result && isRecord(result._meta) ? result._meta : undefined;
    const meta =
      resultMeta || entryMeta
        ? { ...(resultMeta ?? {}), ...(entryMeta ?? {}) }
        : undefined;

    validateOfflineViewMeta(sessionId, resolvedUri, meta);

    return {
      sessionId,
      viewUri: resolvedUri,
      webUrl: session.webUrl,
      mimeType: htmlEntry.mimeType ?? MCP_APPS_MIME_TYPE,
      html: htmlEntry.text,
      ...(meta !== undefined ? { meta } : {}),
    };
  }

  async readSessionResource(
    sessionId: string,
    uri: string,
  ): Promise<ReadResourceResult> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot read resources.`,
        { sessionId, status: session.status },
      );
    }
    const client = await this.ensureDownstreamConnected(session);
    if (!session.declaredResources.has(uri)) {
      throw new SessionRegistryError(
        "RESOURCE_NOT_FOUND",
        `Resource "${uri}" is not declared by session "${sessionId}".`,
        {
          sessionId,
          uri,
          availableResources: [...session.declaredResources],
        },
      );
    }
    return await withTimeout(
      (signal) =>
        client.readResource(
          { uri },
          { signal, timeoutMs: this.downstreamTimeoutMs },
        ),
      this.downstreamTimeoutMs,
      `Reading resource ${uri} for session ${sessionId}`,
    );
  }

  async callTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    options: {
      readonly viewportId?: string;
      readonly caller?: "model" | "app";
    } = {},
  ): Promise<{
    readonly sessionId: string;
    readonly tool: string;
    readonly result: CallToolResult;
  }> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot accept tool calls.`,
        { sessionId, status: session.status },
      );
    }

    // 1. Detached -> active auto-activation
    let statusChanged = false;
    if (session.status === "detached") {
      session.status = "active";
      statusChanged = true;
    }
    if (options.viewportId) {
      session.attachedViewports.add(options.viewportId);
    }
    session.updatedAt = new Date().toISOString();

    const client = await this.ensureDownstreamConnected(session);
    const caller = options.caller ?? "model";

    // 2. Tool existence & visibility check
    const toolSpec = session.allTools.find((t) => t.name === toolName);
    const visibleTools = session.allTools.filter((t) =>
      t.visibility.includes(caller),
    );
    if (!toolSpec || !toolSpec.visibility.includes(caller)) {
      const availableTools = visibleTools.map((t) => t.name);
      throw new SessionRegistryError(
        "TOOL_NOT_FOUND",
        `Tool "${toolName}" is not available in session "${sessionId}". Available tools: ${availableTools.join(", ") || "(none)"}.`,
        { sessionId, tool: toolName, availableTools },
      );
    }

    // 3. JSON Schema pre-validation
    const validation = validateJsonSchema(toolSpec.inputSchema, args);
    if (!validation.valid) {
      throw new SessionRegistryError(
        "INVALID_ARGUMENTS",
        `Invalid arguments for tool "${toolName}" in session "${sessionId}": ${validation.errors.join("; ")}`,
        {
          sessionId,
          tool: toolName,
          errors: validation.errors,
          inputSchema: toolSpec.inputSchema,
        },
        2,
      );
    }

    // 4. Forward to downstream MCP server & sync observation state
    const seqBeforeCall = session.eventSeq;
    const result = await withTimeout(
      (signal) =>
        client.callTool(
          { name: toolName, arguments: args },
          { signal, timeoutMs: this.downstreamTimeoutMs },
        ),
      this.downstreamTimeoutMs,
      `Tool "${toolName}" in session ${sessionId}`,
    );

    this.syncObservationsFromResult(session, toolName, result);
    session.updatedAt = new Date().toISOString();
    if (
      statusChanged ||
      session.revision !== null ||
      session.checkpoints.length > 0
    ) {
      await this.persist();
    }
    if (
      statusChanged ||
      (!result.isError &&
        toolSpec.annotations?.readOnlyHint !== true &&
        session.eventSeq === seqBeforeCall)
    ) {
      this.emitSessionState(session);
    }

    return {
      sessionId,
      tool: toolName,
      result,
    };
  }

  private syncObservationsFromResult(
    session: InternalSession,
    toolName: string,
    result: CallToolResult,
  ): void {
    if (result.isError) return;
    const sc = isRecord(result.structuredContent)
      ? result.structuredContent
      : undefined;
    if (!sc) return;
    if (typeof sc.revision === "number" && Number.isFinite(sc.revision)) {
      session.revision = sc.revision;
    }
    if (
      toolName === "checkpoint" &&
      typeof sc.bundleCid === "string" &&
      typeof sc.revision === "number"
    ) {
      const exists = session.checkpoints.some(
        (cp) => cp.bundleCid === sc.bundleCid && cp.revision === sc.revision,
      );
      if (!exists) {
        session.checkpoints.push({
          bundleCid: sc.bundleCid,
          revision: sc.revision,
          createdAt: new Date().toISOString(),
        });
      }
    }
  }

  async closeSession(params: {
    readonly sessionId: string;
    readonly save?: boolean;
    readonly publishTarget?: string;
  }): Promise<SessionCloseResult> {
    const session = this.requireSession(params.sessionId);

    if (session.status === "finished") {
      return {
        sessionId: session.sessionId,
        status: "finished",
        saved: session.saved ?? false,
        outputCid: session.outputCid ?? null,
        ...(session.published !== undefined
          ? { published: session.published }
          : {}),
      };
    }

    if (session.closingPromise) {
      return session.closingPromise;
    }

    // Crashed session cleanup -> finished
    if (session.status === "crashed") {
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
      session.status = "finished";
      session.exitCode = session.exitCode ?? 0;
      session.saved = false;
      session.outputCid = null;
      session.updatedAt = new Date().toISOString();
      await this.persist();
      this.emitSessionState(session);
      return {
        sessionId: session.sessionId,
        status: "finished",
        saved: false,
        outputCid: null,
      };
    }

    // Non-Open sessions cannot save or publish Open outputs
    if (
      !session.supportsOpenSave &&
      (params.save === true || params.publishTarget !== undefined)
    ) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Session "${session.sessionId}" does not support Open save/publish semantics (requires open mode or open-v1 lifecycle).`,
        {
          sessionId: session.sessionId,
          mode: session.mode,
          supportsOpenSave: false,
        },
        2,
      );
    }

    // Editable open session requires explicit save: boolean
    if (
      session.mode === "open" &&
      !session.readOnly &&
      typeof params.save !== "boolean"
    ) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Editable open session "${session.sessionId}" requires an explicit "save" boolean (true to save changes, false to discard).`,
        { sessionId: session.sessionId, mode: session.mode, readOnly: false },
        2,
      );
    }

    const effectiveSave =
      typeof params.save === "boolean" ? params.save : false;

    session.status = "closing";
    session.updatedAt = new Date().toISOString();

    const closeTask = (async (): Promise<SessionCloseResult> => {
      try {
        await this.persist();
        this.emitSessionState(session);
        let outputCid: string | null = null;
        let published: {
          readonly target: string;
          readonly cid: string;
        } | null = null;

        if (session.origin === "daemon") {
          // Trigger downstream finish/cancel tool if available so open-sdk submits/cancels cleanly
          if (session.downstreamClient && !session.readOnly) {
            const lifecycleTool = effectiveSave ? "finish" : "cancel";
            const hasLifecycleTool = session.allTools.some(
              (t) => t.name === lifecycleTool,
            );
            if (hasLifecycleTool) {
              try {
                const res = await withTimeout(
                  (signal) =>
                    session.downstreamClient!.callTool(
                      { name: lifecycleTool, arguments: {} },
                      { signal, timeoutMs: this.downstreamTimeoutMs },
                    ),
                  this.downstreamTimeoutMs,
                  `Downstream ${lifecycleTool} for session ${session.sessionId}`,
                );
                if (
                  effectiveSave &&
                  !res.isError &&
                  isRecord(res.structuredContent) &&
                  typeof res.structuredContent.bundleCid === "string"
                ) {
                  outputCid = res.structuredContent.bundleCid;
                }
              } catch (cause) {
                this.onDiagnostic(
                  `[session][${session.sessionId}] Downstream ${lifecycleTool} error: ${formatError(cause)}`,
                );
              }
            }
          }

          session.unsubChannelClose?.();
          session.unsubChannelClose = undefined;
          session.channelEndpoint = undefined;
          const client = session.downstreamClient;
          session.downstreamClient = undefined;
          await client?.close().catch(() => {});

          if (session.managedApp) {
            const shouldCancel =
              session.supportsOpenSave && !effectiveSave && !session.readOnly;
            let exit: ManagedDaemonAppExit | undefined;
            if (effectiveSave) {
              exit = await new Promise<ManagedDaemonAppExit | undefined>(
                (resolveWait) => {
                  let settled = false;
                  const timer = setTimeout(() => {
                    if (!settled) {
                      settled = true;
                      resolveWait(undefined);
                    }
                  }, this.graceMs);
                  timer.unref();
                  session.managedApp!.exited.then(
                    (result) => {
                      if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolveWait(result);
                      }
                    },
                    () => {
                      if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolveWait(undefined);
                      }
                    },
                  );
                },
              );
            }
            if (!exit) {
              await session.managedApp.close({
                cancel: shouldCancel,
                reason: effectiveSave
                  ? "Session closed with save."
                  : "Session closed without saving.",
              });
              exit = await session.managedApp.exited;
            }
            if (effectiveSave || session.mode === "exec") {
              outputCid = exit.outputCid ?? outputCid;
            } else {
              outputCid = null;
            }
            session.managedApp = undefined;
          }
        } else {
          // origin === "cli"
          session.pendingCloseRequest = {
            save: effectiveSave,
            ...(params.publishTarget !== undefined
              ? { publishTarget: params.publishTarget }
              : {}),
            requestedAt: new Date().toISOString(),
          };

          // Best-effort trigger downstream finish/cancel tool if connected
          if (session.downstreamClient) {
            const lifecycleTool = effectiveSave ? "finish" : "cancel";
            const hasLifecycleTool = session.allTools.some(
              (t) => t.name === lifecycleTool,
            );
            if (hasLifecycleTool) {
              try {
                const res = await withTimeout(
                  (signal) =>
                    session.downstreamClient!.callTool(
                      { name: lifecycleTool, arguments: {} },
                      { signal, timeoutMs: this.graceMs },
                    ),
                  this.graceMs,
                  `CLI downstream ${lifecycleTool} for session ${session.sessionId}`,
                );
                if (
                  effectiveSave &&
                  !res.isError &&
                  isRecord(res.structuredContent) &&
                  typeof res.structuredContent.bundleCid === "string"
                ) {
                  outputCid = res.structuredContent.bundleCid;
                }
              } catch {
                // CLI process may handle close via heartbeat signal.
              }
            }
          }

          // Wait briefly for CLI to unregister cleanly
          const isAlreadyFinished = (): boolean =>
            session.status === "finished";
          if (!isAlreadyFinished()) {
            await new Promise<void>((resolveWait) => {
              const timer = setTimeout(
                resolveWait,
                Math.min(this.graceMs, 1000),
              );
              timer.unref();
              session.cliCloseWaiters.push(() => {
                clearTimeout(timer);
                resolveWait();
              });
            });
          }

          const client = session.downstreamClient;
          session.downstreamClient = undefined;
          await client?.close().catch(() => {});
          if (session.outputCid) {
            outputCid = session.outputCid;
          }
        }

        if (
          effectiveSave &&
          params.publishTarget &&
          outputCid &&
          this.runHost?.publishOutput
        ) {
          published = await this.runHost.publishOutput(
            params.publishTarget,
            outputCid,
            session.swarm ?? undefined,
          );
        }

        session.status = "finished";
        session.saved = effectiveSave;
        session.outputCid =
          effectiveSave || session.mode === "exec" ? outputCid : null;
        session.published = published;
        session.updatedAt = new Date().toISOString();
        await this.persist();

        return {
          sessionId: session.sessionId,
          status: "finished",
          saved: session.saved,
          outputCid: session.outputCid,
          ...(published ? { published } : {}),
        };
      } finally {
        session.closingPromise = undefined;
      }
<<<<<<< HEAD

      if (
        effectiveSave &&
        params.publishTarget &&
        outputCid &&
        this.runHost?.publishOutput
      ) {
        published = await this.runHost.publishOutput(
          params.publishTarget,
          outputCid,
          session.swarm ?? undefined,
        );
      }

      session.status = "finished";
      session.exitCode = 0;
      session.saved = effectiveSave;
      session.outputCid =
        effectiveSave || session.mode === "exec" ? outputCid : null;
      session.published = published;
      session.updatedAt = new Date().toISOString();
      session.closingPromise = undefined;
      await this.persist();
      this.emitSessionState(session);

      return {
        sessionId: session.sessionId,
        status: "finished",
        saved: session.saved,
        outputCid: session.outputCid,
        ...(published ? { published } : {}),
      };
=======
>>>>>>> 0d301d8ff012b29794c14ccc34f8dc807e576061
    })();

    session.closingPromise = closeTask;
    return closeTask;
  }

  /**
   * Verified close path for System Console controlled actions.
   * Never fabricates save success or process exit; leaves failed saves retryable.
   */
  async closeSessionVerified(params: {
    readonly sessionId: string;
    readonly action: "save" | "discard" | "close" | "cleanup";
    readonly waitTimeoutMs?: number;
  }): Promise<VerifiedSessionCloseResult> {
    const session = this.requireSession(params.sessionId);
    const waitMs = Math.max(
      100,
      Math.min(30_000, params.waitTimeoutMs ?? this.graceMs),
    );
    const saveRequested = params.action === "save";

    if (session.status === "finished") {
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: params.action,
        saveRequested,
        savedConfirmed: Boolean(session.saved && session.outputCid),
        processExited: true,
        outputCid: session.outputCid ?? null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        error: null,
      };
    }

    if (params.action === "cleanup") {
      if (session.status !== "crashed") {
        return {
          sessionId: session.sessionId,
          status: "failed",
          action: "cleanup",
          saveRequested: false,
          savedConfirmed: false,
          processExited: false,
          outputCid: null,
          candidateOutputCid: session.candidateOutputCid ?? null,
          error: `Cleanup only applies to crashed sessions (current status: ${session.status}).`,
        };
      }
      if (session.pid !== null && this.isProcessAlive(session.pid)) {
        return {
          sessionId: session.sessionId,
          status: "failed",
          action: "cleanup",
          saveRequested: false,
          savedConfirmed: false,
          processExited: false,
          outputCid: null,
          candidateOutputCid: session.candidateOutputCid ?? null,
          error:
            "Target process PID still appears alive without verified control; refusing automatic kill/cleanup. Use ipab doctor to inspect.",
        };
      }
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
      session.status = "finished";
      session.saved = false;
      session.outputCid = null;
      session.updatedAt = new Date().toISOString();
      await this.persist();
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: "cleanup",
        saveRequested: false,
        savedConfirmed: false,
        processExited: true,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        error: null,
      };
    }

    if (
      params.action === "save" &&
      (session.readOnly || session.mode !== "open")
    ) {
      return {
        sessionId: session.sessionId,
        status: "failed",
        action: "save",
        saveRequested: true,
        savedConfirmed: false,
        processExited: false,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        error: "Save action is only supported on editable open sessions.",
      };
    }

    const previousStatus = session.status;
    session.status = "closing";
    session.updatedAt = new Date().toISOString();
    await this.persist();
    this.emitSessionState(session);

    let candidateOutputCid: string | null = session.candidateOutputCid ?? null;

    if (session.origin === "daemon") {
      if (params.action === "save") {
        if (session.downstreamClient) {
          const hasFinish = session.allTools.some((t) => t.name === "finish");
          if (!hasFinish) {
            session.status = previousStatus;
            session.updatedAt = new Date().toISOString();
            await this.persist();
            return {
              sessionId: session.sessionId,
              status: "failed",
              action: "save",
              saveRequested: true,
              savedConfirmed: false,
              processExited: false,
              outputCid: null,
              candidateOutputCid,
              error: "Session does not expose a downstream finish tool.",
            };
          }
          try {
            const res = await withTimeout(
              (signal) =>
                session.downstreamClient!.callTool(
                  { name: "finish", arguments: {} },
                  { signal, timeoutMs: waitMs },
                ),
              waitMs,
              `Downstream finish for session ${session.sessionId}`,
            );
            if (res.isError) {
              session.status = previousStatus;
              session.updatedAt = new Date().toISOString();
              await this.persist();
              return {
                sessionId: session.sessionId,
                status: "failed",
                action: "save",
                saveRequested: true,
                savedConfirmed: false,
                processExited: false,
                outputCid: null,
                candidateOutputCid,
                error:
                  "Downstream finish tool returned an error; session kept open for retry.",
              };
            }
            if (
              isRecord(res.structuredContent) &&
              typeof res.structuredContent.bundleCid === "string"
            ) {
              candidateOutputCid = res.structuredContent.bundleCid;
              session.candidateOutputCid = candidateOutputCid;
            }
          } catch (cause) {
            session.status = previousStatus;
            session.updatedAt = new Date().toISOString();
            await this.persist();
            return {
              sessionId: session.sessionId,
              status: "failed",
              action: "save",
              saveRequested: true,
              savedConfirmed: false,
              processExited: false,
              outputCid: null,
              candidateOutputCid,
              error: `Downstream finish failed: ${formatError(cause)}`,
            };
          }
        }
        if (!session.managedApp) {
          return {
            sessionId: session.sessionId,
            status: "uncertain",
            action: "save",
            saveRequested: true,
            savedConfirmed: false,
            processExited: false,
            outputCid: null,
            candidateOutputCid,
            error:
              "Managed process handle unavailable; cannot confirm process exit.",
          };
        }
        const exit = await new Promise<ManagedDaemonAppExit | undefined>(
          (resolveWait) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (!settled) {
                settled = true;
                resolveWait(undefined);
              }
            }, waitMs);
            timer.unref();
            session.managedApp!.exited.then(
              (result) => {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  resolveWait(result);
                }
              },
              () => {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  resolveWait(undefined);
                }
              },
            );
          },
        );
        if (!exit) {
          // Do NOT force-kill a saving session on timeout; report uncertain so user data stays safe.
          return {
            sessionId: session.sessionId,
            status: "uncertain",
            action: "save",
            saveRequested: true,
            savedConfirmed: false,
            processExited: false,
            outputCid: null,
            candidateOutputCid,
            error:
              "Timed out waiting for process exit and host finalization after finish request.",
          };
        }
        const client = session.downstreamClient;
        session.downstreamClient = undefined;
        await client?.close().catch(() => {});
        session.managedApp = undefined;
        const committedCid = exit.outputCid ?? null;
        const savedConfirmed =
          exit.exitCode === 0 && !exit.cancelled && Boolean(committedCid);
        session.status = "finished";
        session.saved = savedConfirmed;
        session.outputCid = committedCid;
        session.updatedAt = new Date().toISOString();
        await this.persist();
        return {
          sessionId: session.sessionId,
          status: savedConfirmed ? "completed" : "failed",
          action: "save",
          saveRequested: true,
          savedConfirmed,
          processExited: true,
          outputCid: committedCid,
          candidateOutputCid,
          error: savedConfirmed
            ? null
            : `Process exited with code ${exit.exitCode} without a committed output CID.`,
        };
      }

      // discard or close on daemon-managed session
      if (session.downstreamClient && !session.readOnly) {
        const hasCancel = session.allTools.some((t) => t.name === "cancel");
        if (hasCancel) {
          await withTimeout(
            (signal) =>
              session.downstreamClient!.callTool(
                { name: "cancel", arguments: {} },
                { signal, timeoutMs: waitMs },
              ),
            waitMs,
            `Downstream cancel for session ${session.sessionId}`,
          ).catch(() => {});
        }
      }
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
      if (!session.managedApp) {
        return {
          sessionId: session.sessionId,
          status: "uncertain",
          action: params.action,
          saveRequested: false,
          savedConfirmed: false,
          processExited: false,
          outputCid: null,
          candidateOutputCid,
          error:
            "Managed process handle unavailable; cannot confirm process exit.",
        };
      }
      await session.managedApp.close({
        cancel: params.action === "discard",
        reason:
          params.action === "discard"
            ? "Session discarded via System Console."
            : "Session closed via System Console.",
      });
      const exit = await session.managedApp.exited;
      session.managedApp = undefined;
      const committedCid =
        params.action === "close" && session.mode === "exec"
          ? exit.outputCid
          : null;
      session.status = "finished";
      session.saved = false;
      session.outputCid = committedCid;
      session.updatedAt = new Date().toISOString();
      await this.persist();
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: params.action,
        saveRequested: false,
        savedConfirmed: false,
        processExited: true,
        outputCid: committedCid,
        candidateOutputCid,
        error: null,
      };
    }

    // origin === "cli"
    session.pendingCloseRequest = {
      save: saveRequested,
      requestedAt: new Date().toISOString(),
    };
    if (session.downstreamClient && !session.readOnly) {
      const lifecycleTool = saveRequested ? "finish" : "cancel";
      if (session.allTools.some((t) => t.name === lifecycleTool)) {
        try {
          const res = await withTimeout(
            (signal) =>
              session.downstreamClient!.callTool(
                { name: lifecycleTool, arguments: {} },
                { signal, timeoutMs: waitMs },
              ),
            waitMs,
            `CLI downstream ${lifecycleTool} for session ${session.sessionId}`,
          );
          if (saveRequested && res.isError) {
            session.pendingCloseRequest = undefined;
            session.status = previousStatus;
            session.updatedAt = new Date().toISOString();
            await this.persist();
            return {
              sessionId: session.sessionId,
              status: "failed",
              action: "save",
              saveRequested: true,
              savedConfirmed: false,
              processExited: false,
              outputCid: null,
              candidateOutputCid,
              error:
                "CLI downstream finish tool returned an error; session kept open.",
            };
          }
          if (
            saveRequested &&
            isRecord(res.structuredContent) &&
            typeof res.structuredContent.bundleCid === "string"
          ) {
            candidateOutputCid = res.structuredContent.bundleCid;
            session.candidateOutputCid = candidateOutputCid;
          }
        } catch (cause) {
          if (saveRequested) {
            session.pendingCloseRequest = undefined;
            session.status = previousStatus;
            session.updatedAt = new Date().toISOString();
            await this.persist();
            return {
              sessionId: session.sessionId,
              status: "failed",
              action: "save",
              saveRequested: true,
              savedConfirmed: false,
              processExited: false,
              outputCid: null,
              candidateOutputCid,
              error: `CLI downstream finish failed: ${formatError(cause)}`,
            };
          }
        }
      }
    }

    // Wait up to waitMs for CLI to unregister with authoritative exit/output evidence.
    const isFinishedNow = (): boolean => session.status === "finished";
    if (!isFinishedNow()) {
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, waitMs);
        timer.unref();
        session.cliCloseWaiters.push(() => {
          clearTimeout(timer);
          resolveWait();
        });
      });
    }

    if (isFinishedNow()) {
      const committedCid = session.outputCid ?? null;
      const savedConfirmed =
        saveRequested && Boolean(session.saved && committedCid);
      return {
        sessionId: session.sessionId,
        status: saveRequested && !savedConfirmed ? "failed" : "completed",
        action: params.action,
        saveRequested,
        savedConfirmed,
        processExited: true,
        outputCid: committedCid,
        candidateOutputCid,
        error:
          saveRequested && !savedConfirmed
            ? (session.error ??
              "CLI exited without confirmed saved output CID.")
            : null,
      };
    }

    // CLI has not unregistered yet: never fabricate finished!
    return {
      sessionId: session.sessionId,
      status: "uncertain",
      action: params.action,
      saveRequested,
      savedConfirmed: false,
      processExited: false,
      outputCid: null,
      candidateOutputCid,
      error: "Waiting for CLI process to acknowledge close and unregister.",
    };
  }

  async shutdown(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      session.unsubChannelClose?.();
      session.unsubChannelClose = undefined;
      session.channelEndpoint = undefined;
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      if (client) {
        tasks.push(client.close().catch(() => {}));
      }
      if (session.origin === "daemon" && session.managedApp) {
        const app = session.managedApp;
        session.managedApp = undefined;
        tasks.push(
          app
            .close({ cancel: true, reason: "Daemon shutting down." })
            .catch(() => {}),
        );
      }
    }
    await Promise.allSettled(tasks);
    await this.persistChain;
  }
}
