import {
  IpabAbiError,
  registerShutdownHandler,
  type IpabAppContext,
} from "@ipab/app-sdk";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  createAppAssetReader,
  createIpabChannelTransport,
  createMcpAppServer,
  defineMcpApp,
  IPAB_MCP_CHANNEL_NAME,
  type EmbedDetachRequest,
  type EmbedDetachResult,
  type EmbedEventsRequest,
  type EmbedEventsResponse,
  type EmbedRpcRequest,
  type EmbedRpcResponse,
  type EmbedSessionHandle,
  type EmbedSessionOpenRequest,
  type McpAppDefinition,
  type McpAppToolResult,
  type ReadAppAsset,
} from "@ipab/mcp-apps-sdk";
import { z } from "zod";
import {
  CONSOLE_VIEW_URI,
  formatBytes,
  type CloseOperationResponse,
  type ClosePreviewResponse,
  type ConnectionsResponse,
  type ConsoleConfig,
  type ConsoleFsListResponse,
  type ConsoleFsSearchResponse,
  type ConsoleFsStatResponse,
  type ConsoleProfileResponse,
  type DiagnosticsResponse,
  type LogPageResponse,
  type OverviewResponse,
  type RefreshResponse,
  type RunsResponse,
  type SessionDetailResponse,
  type SessionNoteHistoryResponse,
  type SetSessionNoteResult,
  type StorageResponse,
  type SwarmsResponse,
} from "../shared/model.js";
import {
  requireSystemConsolePort,
  type SystemConsoleHostContext,
  type SystemConsoleHostPort,
} from "./host.js";

export const consoleConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    title: z.string().min(1).max(120),
    defaultTab: z
      .enum([
        "files",
        "overview",
        "runs",
        "connections",
        "storage",
        "diagnostics",
        "profile",
      ])
      .default("files"),
  })
  .strict();

const emptyInput = z.object({}).strict();
const runsInput = z
  .object({
    scope: z.enum(["all", "active", "attention", "history"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();
const sessionInput = z
  .object({
    sessionId: z.string().min(1).max(128),
  })
  .strict();
const sessionNoteSetInput = z
  .object({
    sessionId: z.string().min(1).max(128),
    note: z.string().nullable(),
    expectedNoteVersion: z.number().int().min(0),
  })
  .strict();
const sessionNoteHistoryToolSchema = z
  .object({
    sessionId: z.string().min(1).max(128),
    limit: z.number().int().min(1).max(200).optional(),
    order: z.enum(["desc", "asc"]).optional(),
    beforeSeq: z.number().int().min(1).optional(),
    afterSeq: z.number().int().min(0).optional(),
  })
  .strict();
const sessionNoteHistoryInput = sessionNoteHistoryToolSchema.superRefine(
  (value, ctx) => {
    if (value.beforeSeq !== undefined && value.afterSeq !== undefined) {
      ctx.addIssue({
        code: "custom",
        message:
          'Parameters "beforeSeq" and "afterSeq" cannot be used together.',
      });
    }
    const effectiveOrder = value.order ?? "desc";
    if (value.beforeSeq !== undefined && effectiveOrder !== "desc") {
      ctx.addIssue({
        code: "custom",
        message: 'Parameter "beforeSeq" can only be used with order="desc".',
      });
    }
    if (value.afterSeq !== undefined && effectiveOrder !== "asc") {
      ctx.addIssue({
        code: "custom",
        message: 'Parameter "afterSeq" can only be used with order="asc".',
      });
    }
  },
);
const pagedInput = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();
const logInput = z
  .object({
    runId: z.string().min(1).max(128),
    stream: z.enum(["stdout", "stderr"]),
    offsetBytes: z.number().int().min(0).optional(),
    limitBytes: z
      .number()
      .int()
      .min(1)
      .max(16 * 1024)
      .optional(),
  })
  .strict();
const refreshInput = z
  .object({
    targets: z.array(z.string().min(1).max(128)).max(64).optional(),
    identityKeys: z.array(z.string().min(1).max(512)).max(64).optional(),
  })
  .strict();
const closePreviewInput = z
  .object({
    sessionId: z.string().min(1).max(128),
    action: z.enum([
      "close",
      "cleanup",
      "kill",
      "remove",
      "remove-with-output",
    ]),
  })
  .strict();
const closeCommitInput = z
  .object({
    ticket: z.string().min(1).max(256),
    expectedControlVersion: z.string().min(1).max(128),
    confirmed: z.literal(true),
  })
  .strict();
const closeStatusInput = z
  .object({
    operationId: z.string().min(1).max(128),
  })
  .strict();
const fsLsInput = z
  .object({
    identityKey: z.string().min(1).max(512),
    path: z.string().max(4096).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();
const fsStatInput = z
  .object({
    identityKey: z.string().min(1).max(512),
    path: z.string().min(1).max(4096),
  })
  .strict();
const fsSearchInput = z
  .object({
    identityKey: z.string().min(1).max(512),
    q: z.string().min(1).max(256),
    entryKind: z.enum(["all", "bundle", "dir", "file"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

const embedOpenAttachInput = z
  .object({
    kind: z.literal("session"),
    sessionId: z.string().min(1).max(128),
    viewUri: z.string().min(1).max(512).nullable().optional(),
    readOnly: z.boolean().optional(),
  })
  .strict();

const embedOpenTargetInput = z
  .object({
    kind: z.literal("target"),
    target: z.string().min(1).max(4096),
    swarm: z.string().min(1).max(512).nullable().optional(),
    appCid: z.string().min(1).max(512).nullable().optional(),
    newSession: z.boolean().optional(),
    viewUri: z.string().min(1).max(512).nullable().optional(),
    readOnly: z.boolean().optional(),
  })
  .strict();

const embedOpenToolSchema = z
  .object({
    kind: z.enum(["session", "target"]),
    sessionId: z.string().min(1).max(128).optional(),
    target: z.string().min(1).max(4096).optional(),
    swarm: z.string().min(1).max(512).nullable().optional(),
    appCid: z.string().min(1).max(512).nullable().optional(),
    newSession: z.boolean().optional(),
    viewUri: z.string().min(1).max(512).nullable().optional(),
    readOnly: z.boolean().optional(),
  })
  .strict();

const embedOpenInput = z.discriminatedUnion("kind", [
  embedOpenAttachInput,
  embedOpenTargetInput,
]);

const embedDetachInput = z
  .object({
    embedId: z.string().min(1).max(128),
    dirtyPolicy: z
      .enum(["negotiate-close", "keep-detached"])
      .default("negotiate-close"),
    graceMs: z.number().int().min(0).max(600_000).optional(),
  })
  .strict();

const embedRpcInput = z
  .object({
    embedId: z.string().min(1).max(128),
    payload: z
      .object({
        jsonrpc: z.literal("2.0"),
        id: z.union([z.string(), z.number(), z.null()]).optional(),
        method: z.string().min(1).max(256),
        params: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();

const embedEventsInput = z
  .object({
    embedId: z.string().min(1).max(128),
    afterSeq: z.number().int().min(0).optional(),
    timeoutMs: z.number().int().min(0).max(120_000).optional(),
  })
  .strict();

export async function loadConsoleConfig(
  context: SystemConsoleHostContext,
  signal?: AbortSignal,
): Promise<{ readonly config: ConsoleConfig; readonly configCid: string }> {
  const readAsset = createAppAssetReader(context, { maxBytes: 64 * 1024 });
  const bytes = await readAsset(
    "resources/console-config.json",
    optSignal(signal),
  );
  const raw = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as unknown;
  const config = consoleConfigSchema.parse(raw);
  const digest = await sha256.digest(bytes);
  const configCid = CID.createV1(0x55, digest).toString();
  return { config, configCid };
}

function optSignal(signal?: AbortSignal): { signal?: AbortSignal } {
  return signal ? { signal } : {};
}

export function createConsoleService(port: SystemConsoleHostPort) {
  return {
    overview: (signal?: AbortSignal) =>
      port.query(
        { kind: "overview" },
        optSignal(signal),
      ) as Promise<OverviewResponse>,
    swarms: (signal?: AbortSignal) =>
      port.query(
        { kind: "swarms" },
        optSignal(signal),
      ) as Promise<SwarmsResponse>,
    profile: (signal?: AbortSignal) =>
      port.query(
        { kind: "profile" },
        optSignal(signal),
      ) as Promise<ConsoleProfileResponse>,
    fsLs: (input: z.infer<typeof fsLsInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "fsLs", ...input },
        optSignal(signal),
      ) as Promise<ConsoleFsListResponse>,
    fsStat: (input: z.infer<typeof fsStatInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "fsStat", ...input },
        optSignal(signal),
      ) as Promise<ConsoleFsStatResponse>,
    fsSearch: (input: z.infer<typeof fsSearchInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "fsSearch", ...input },
        optSignal(signal),
      ) as Promise<ConsoleFsSearchResponse>,
    runs: (input: z.infer<typeof runsInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "runs", ...input, scope: input.scope ?? "active" },
        optSignal(signal),
      ) as Promise<RunsResponse>,
    session: (input: z.infer<typeof sessionInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "session", sessionId: input.sessionId },
        optSignal(signal),
      ) as Promise<SessionDetailResponse>,
    setSessionNote: (
      input: z.infer<typeof sessionNoteSetInput>,
      signal?: AbortSignal,
    ) =>
      port.setSessionNote(
        input,
        optSignal(signal),
      ) as Promise<SetSessionNoteResult>,
    sessionNoteHistory: (
      input: z.infer<typeof sessionNoteHistoryToolSchema>,
      signal?: AbortSignal,
    ) =>
      port.query(
        { kind: "sessionNoteHistory", ...input },
        optSignal(signal),
      ) as Promise<SessionNoteHistoryResponse>,
    connections: (input: z.infer<typeof pagedInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "connections", ...input },
        optSignal(signal),
      ) as Promise<ConnectionsResponse>,
    storage: (input: z.infer<typeof pagedInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "storage", ...input },
        optSignal(signal),
      ) as Promise<StorageResponse>,
    diagnostics: (input: z.infer<typeof pagedInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "diagnostics", ...input },
        optSignal(signal),
      ) as Promise<DiagnosticsResponse>,
    log: (input: z.infer<typeof logInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "log", ...input },
        optSignal(signal),
      ) as Promise<LogPageResponse>,
    refresh: (input: z.infer<typeof refreshInput>, signal?: AbortSignal) =>
      port.refresh(input, optSignal(signal)) as Promise<RefreshResponse>,
    closePreview: (
      input: z.infer<typeof closePreviewInput>,
      signal?: AbortSignal,
    ) =>
      port.closePreview(
        input,
        optSignal(signal),
      ) as Promise<ClosePreviewResponse>,
    closeCommit: (
      input: z.infer<typeof closeCommitInput>,
      signal?: AbortSignal,
    ) =>
      port.closeCommit(
        input,
        optSignal(signal),
      ) as Promise<CloseOperationResponse>,
    closeStatus: (
      input: z.infer<typeof closeStatusInput>,
      signal?: AbortSignal,
    ) =>
      port.query(
        { kind: "closeStatus", operationId: input.operationId },
        optSignal(signal),
      ) as Promise<{ readonly operation: CloseOperationResponse }>,
    embedOpen: (request: EmbedSessionOpenRequest, signal?: AbortSignal) =>
      port.embedOpen(request, optSignal(signal)) as Promise<EmbedSessionHandle>,
    embedDetach: (request: EmbedDetachRequest, signal?: AbortSignal) =>
      port.embedDetach(
        request,
        optSignal(signal),
      ) as Promise<EmbedDetachResult>,
    embedRpc: (request: EmbedRpcRequest, signal?: AbortSignal) =>
      port.embedRpc(request, optSignal(signal)) as Promise<EmbedRpcResponse>,
    embedEvents: (request: EmbedEventsRequest, signal?: AbortSignal) =>
      port.embedEvents(
        request,
        optSignal(signal),
      ) as Promise<EmbedEventsResponse>,
  };
}

function extractErrorCode(cause: unknown): string | undefined {
  if (!cause || typeof cause !== "object") return undefined;
  const record = cause as { code?: unknown };
  return typeof record.code === "string" && record.code.trim().length > 0
    ? record.code.trim()
    : undefined;
}

function extractErrorDetails(
  cause: unknown,
): Record<string, unknown> | undefined {
  if (!cause || typeof cause !== "object") return undefined;
  const record = cause as { details?: unknown };
  if (
    record.details &&
    typeof record.details === "object" &&
    !Array.isArray(record.details)
  ) {
    return record.details as Record<string, unknown>;
  }
  return undefined;
}

async function runEmbedTool<T extends object>(
  action: () => Promise<T>,
  summarize: (data: T) => string,
): Promise<McpAppToolResult> {
  try {
    const data = await action();
    return {
      content: [{ type: "text", text: summarize(data) }],
      structuredContent: data as unknown as Record<string, unknown>,
    };
  } catch (cause) {
    const code = extractErrorCode(cause);
    const message =
      cause instanceof Error && cause.message.length > 0
        ? cause.message
        : String(cause);
    const details = extractErrorDetails(cause);
    const errorPayload: Record<string, unknown> = {
      error: {
        ...(code !== undefined ? { code } : {}),
        message,
        ...(details !== undefined ? { details } : {}),
      },
      ...(code !== undefined ? { code } : {}),
      message,
      ...(details !== undefined ? { details } : {}),
    };
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: code !== undefined ? `${code}: ${message}` : message,
        },
      ],
      structuredContent: errorPayload,
    };
  }
}

export function formatOverviewSummary(
  overview: OverviewResponse,
  webUrl?: string,
): string {
  const runs = overview.runs.value;
  const conn = overview.connections.value;
  const st = overview.storage.value;
  const diag = overview.diagnostics.value;
  const lines = [
    "IPAB System Console (Read-Only Observation + Controlled Close)",
    `Sampled at: ${overview.sampledAt}`,
    runs
      ? `Runs & Sessions: ${runs.activeCount} active, ${runs.sessionsCount} sessions, ${runs.historySampleCount} recent history`
      : `Runs & Sessions: unavailable (${overview.runs.error?.message ?? "unknown"})`,
    conn
      ? `Connections: ${conn.total} total (${conn.unhealthy} unhealthy, ${conn.stale} stale)`
      : `Connections: unavailable (${overview.connections.error?.message ?? "unknown"})`,
    st
      ? `Storage: cached ${formatBytes(st.cachedBytes)}, pinned ${formatBytes(st.pinnedBytes)}, protected ${formatBytes(st.protectedBytes)}, reclaimable unknown (complete: ${String(st.complete)})`
      : `Storage: unavailable (${overview.storage.error?.message ?? "unknown"})`,
    diag
      ? `Diagnostics: ${diag.totalRetained} retained events (${diag.recentConflicts} conflicts)`
      : `Diagnostics: unavailable (${overview.diagnostics.error?.message ?? "unknown"})`,
  ];
  if (webUrl) lines.push(`Web UI: ${webUrl}`);
  return lines.join("\n");
}

function formatCloseOperationSummary(
  prefix: string,
  op: CloseOperationResponse,
): string {
  const parts: string[] = [`status=${op.status}`];
  if (op.negotiation) {
    parts.push(`outcome=${op.negotiation.outcome}`);
    if (op.negotiation.timeoutPhase) {
      parts.push(`timeoutPhase=${op.negotiation.timeoutPhase}`);
    }
    if (op.negotiation.appCode) {
      parts.push(`appCode=${op.negotiation.appCode}`);
    }
    if (op.negotiation.appReason) {
      parts.push(`appReason=${op.negotiation.appReason}`);
    }
  }
  parts.push(`processExited=${String(op.processExited)}`);
  if (op.recordRemoved !== undefined) {
    parts.push(`recordRemoved=${String(op.recordRemoved)}`);
  }
  if (op.outputCleanup !== undefined) {
    parts.push(`outputCleanup=${op.outputCleanup.status}`);
  }
  return `${prefix} ${op.operationId}: ${parts.join(", ")}.`;
}

function optObj(input: unknown): unknown {
  return input ?? {};
}

export function createSystemConsoleMcpDefinition(
  service: ReturnType<typeof createConsoleService>,
  readAsset: ReadAppAsset,
): McpAppDefinition {
  return defineMcpApp({
    serverInfo: { name: "ipab-system-console", version: "0.0.0" },
    views: [
      {
        resourceUri: CONSOLE_VIEW_URI,
        name: "system-console",
        description:
          "Unified IPAB System Console for Runtime, Sessions, Connections, Storage, and Conflict Diagnostics.",
        prefersBorder: true,
        assetEntry: "console.html",
        async renderHtml({ signal }) {
          return new TextDecoder("utf-8", { fatal: true }).decode(
            await readAsset("resources/mcp/console.html", optSignal(signal)),
          );
        },
      },
    ],
    tools: [
      {
        name: "console_overview",
        description:
          "Show unified IPAB System Console overview (runs, sessions, connections, storage, and diagnostics). Read-only.",
        inputSchema: emptyInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(_input, { signal }) {
          const overview = await service.overview(signal);
          return {
            content: [
              {
                type: "text",
                text: formatOverviewSummary(overview),
              },
            ],
            structuredContent: overview as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_swarms",
        description:
          "List local, Hub, and legacy registered Swarms with availability and CLI default resolution. Read-only.",
        inputSchema: emptyInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          emptyInput.parse(optObj(input));
          const data = await service.swarms(signal);
          return {
            content: [
              {
                type: "text",
                text: `Swarms: ${data.items.length} registered (default=${data.defaultResolution.status}).`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_profile",
        description:
          "Read the current local account profile display name without exposing secrets. Read-only.",
        inputSchema: emptyInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          emptyInput.parse(optObj(input));
          const data = await service.profile(signal);
          return {
            content: [
              {
                type: "text",
                text: data.displayName
                  ? `Profile: ${data.displayName}`
                  : "Profile: (unnamed)",
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_fs_ls",
        description:
          "List one directory level inside a registered Swarm by identityKey (on-demand, non-recursive). Read-only.",
        inputSchema: fsLsInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = fsLsInput.parse(input);
          const data = await service.fsLs(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: `Swarm ${data.identityKey} /${data.path}: ${data.entries.length} entry(ies)${data.truncated ? " (truncated)" : ""}.`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_fs_stat",
        description:
          "Inspect metadata and CID details for one path inside a registered Swarm. Read-only.",
        inputSchema: fsStatInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = fsStatInput.parse(input);
          const data = await service.fsStat(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: `Stat ${data.entry.path} (${data.entry.kind}, available=${String(data.entry.available)}).`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_fs_search",
        description:
          "Search names, paths, and Bundle metadata across an entire registered Swarm (does not search file body text). Read-only.",
        inputSchema: fsSearchInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = fsSearchInput.parse(input);
          const data = await service.fsSearch(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: `Search "${data.query}" in ${data.identityKey}: ${data.matches.length}/${data.total} match(es)${data.hasMore ? " (more available)" : ""}.`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_runs",
        description:
          "List active runs, sessions, or execution history with pagination. Read-only.",
        inputSchema: runsInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = runsInput.parse(optObj(input));
          const data = await service.runs(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: `Runs (${data.scope}): ${data.items.length} item(s).`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_session",
        description:
          "Inspect one active session or terminal history runId snapshot, checkpoints, SDK metadata, and allowed close/cleanup actions. Read-only.",
        inputSchema: sessionInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = sessionInput.parse(input);
          const data = await service.session(parsed, signal);
          const kindPart = data.session.targetKind
            ? `, targetKind=${data.session.targetKind}`
            : "";
          return {
            content: [
              {
                type: "text",
                text: `Session ${data.session.sessionId} (${data.session.status}, mode=${data.session.mode}, revision=${String(data.session.revision ?? "unknown")}${kindPart}).`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_session_note_set",
        description:
          "Set, update, or clear a session note with optimistic concurrency control (expectedNoteVersion). Never modifies runtime state or close safety.",
        inputSchema: sessionNoteSetInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = sessionNoteSetInput.parse(input);
          return runEmbedTool(
            () => service.setSessionNote(parsed, signal),
            (data) =>
              `Session ${data.sessionId} note v${String(data.noteVersion)} (${
                data.changed
                  ? data.note === null
                    ? "cleared"
                    : "updated"
                  : "unchanged"
              }).`,
          );
        },
      },
      {
        name: "console_session_note_history",
        description:
          "Read append-only session note change history with cursor pagination. Read-only.",
        inputSchema: sessionNoteHistoryToolSchema,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = sessionNoteHistoryInput.parse(input);
          return runEmbedTool(
            () => service.sessionNoteHistory(parsed, signal),
            (data) =>
              `Session ${data.sessionId} note history: ${String(data.events.length)}/${String(data.totalEvents)} event(s) (order=${data.order}).`,
          );
        },
      },
      {
        name: "console_connections",
        description:
          "Inspect local, registered Swarm, and independent Hub client connection health layers without making network requests.",
        inputSchema: pagedInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = pagedInput.parse(optObj(input));
          const data = await service.connections(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: `Connections: ${data.items.length} entry(ies).`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_storage",
        description:
          "Inspect local Store usage, retention owner attribution, and temporary protection without network fetches or GC.",
        inputSchema: pagedInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = pagedInput.parse(optObj(input));
          const data = await service.storage(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: `Storage: cached=${formatBytes(data.storage.cachedBytes)}, pinned=${formatBytes(data.storage.pinnedBytes)}, protected=${formatBytes(data.storage.protectedBytes)}, reclaimable=unknown.`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_diagnostics",
        description:
          "Inspect bounded recent client write conflicts (PATH_CONFLICT) and sync observations. Read-only.",
        inputSchema: pagedInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = pagedInput.parse(optObj(input));
          const data = await service.diagnostics(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: `Diagnostics: ${data.items.length} event(s) shown (${data.totalRetained} retained).`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_log",
        description:
          "Read a bounded redacted stdout/stderr page for one runId. Read-only.",
        inputSchema: logInput,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = logInput.parse(input);
          const data = await service.log(parsed, signal);
          const summary =
            data.page.state === "ok"
              ? data.page.text || "(empty log page)"
              : `Log ${data.stream} is ${data.page.state}.`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_refresh",
        description:
          "Explicitly probe registered Hub endpoints (read-only verification, no test writes or config mutations).",
        inputSchema: refreshInput,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        async handler(input, { signal }) {
          const parsed = refreshInput.parse(optObj(input));
          const data = await service.refresh(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: `Refreshed ${data.refreshed} endpoint(s); ${data.failed} failed.`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_close_preview",
        description:
          "Step 1 of controlled session close, kill, or history cleanup: inspect target consequences and issue a one-use 60s confirmation ticket.",
        inputSchema: closePreviewInput,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = closePreviewInput.parse(input);
          const data = await service.closePreview(parsed, signal);
          const guardPart = data.outputGuard
            ? `, outputGuard=${data.outputGuard.status} (eligible=${String(data.outputGuard.eligible)})`
            : "";
          return {
            content: [
              {
                type: "text",
                text: `Close preview for ${data.target.sessionId} (action=${parsed.action}, controlVersion=${data.controlVersion}, expires=${data.expiresAt}${guardPart}). Confirm with console_close_commit and confirmed=true.`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_close_commit",
        description:
          "Step 2 of controlled session close, kill, or history cleanup: consume one-use confirmation ticket with explicit confirmed=true. Never publishes.",
        inputSchema: closeCommitInput,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = closeCommitInput.parse(input);
          const data = await service.closeCommit(parsed, signal);
          return {
            content: [
              {
                type: "text",
                text: formatCloseOperationSummary("Close operation", data),
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_close_status",
        description:
          "Query progress and authoritative outcome of an existing close operationId. Read-only.",
        inputSchema: closeStatusInput,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = closeStatusInput.parse(input);
          const data = await service.closeStatus(parsed, signal);
          const op = data.operation;
          return {
            content: [
              {
                type: "text",
                text: formatCloseOperationSummary("Operation", op),
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_embed_open",
        description:
          "Attach to an active/detached App Session or open a target Bundle for embedded HTTP(S) rendering inside System Console.",
        inputSchema: embedOpenToolSchema,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["app"],
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = embedOpenInput.parse(input) as EmbedSessionOpenRequest;
          return runEmbedTool(
            () => service.embedOpen(parsed, signal),
            (handle) =>
              `Embedded ${handle.childSessionId} (embedId=${handle.embedId}, mode=${handle.attachMode}, uiKind=${handle.uiKind}).`,
          );
        },
      },
      {
        name: "console_embed_detach",
        description:
          "Detach an active embedded session handle from System Console.",
        inputSchema: embedDetachInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["app"],
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = embedDetachInput.parse(input) as EmbedDetachRequest;
          return runEmbedTool(
            () => service.embedDetach(parsed, signal),
            (result) =>
              `Detached ${result.embedId} (session=${result.childSessionId}, outcome=${result.outcome.kind}).`,
          );
        },
      },
      {
        name: "console_embed_rpc",
        description:
          "Relay an MCP Apps JSON-RPC request to an embedded child App Session.",
        inputSchema: embedRpcInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["app"],
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = embedRpcInput.parse(input) as EmbedRpcRequest;
          return runEmbedTool(
            () => service.embedRpc(parsed, signal),
            (res) => `Embed RPC completed for ${res.embedId}.`,
          );
        },
      },
      {
        name: "console_embed_events",
        description:
          "Poll incremental state events and latest snapshot for an embedded child App Session.",
        inputSchema: embedEventsInput,
        viewUri: CONSOLE_VIEW_URI,
        visibility: ["app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(input, { signal }) {
          const parsed = embedEventsInput.parse(input) as EmbedEventsRequest;
          return runEmbedTool(
            () => service.embedEvents(parsed, signal),
            (res) =>
              `Embed events ${res.embedId}: seq=${String(res.seq)}, status=${res.snapshot.status}, events=${String(res.events.length)}.`,
          );
        },
      },
    ],
  });
}

export async function startSystemConsole(
  context: SystemConsoleHostContext,
  options: { readonly signal?: AbortSignal } = {},
): Promise<void> {
  if (context.abiVersion < 1) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      `IPAB ABI version ${String(context.abiVersion)} is below required minimum version 1 for System Console.`,
    );
  }
  if (!context.capabilities.has("channels")) {
    throw new IpabAbiError(
      "CHANNEL_UNSUPPORTED",
      'IPAB runtime does not support the "channels" capability required for System Console.',
    );
  }

  const port = requireSystemConsolePort(context);
  const service = createConsoleService(port);
  await loadConsoleConfig(context, options.signal);

  const readAsset = createAppAssetReader(context);
  const mcp = createSystemConsoleMcpDefinition(service, readAsset);

  const server = createMcpAppServer(mcp, { readAppAsset: readAsset });
  let channel: Awaited<ReturnType<IpabAppContext["openChannel"]>> | undefined;
  let unsubClose: (() => void) | undefined;
  let unsubShutdown: (() => void) | undefined;
  let onStop: (() => void) | undefined;
  let teardownPromise: Promise<void> | undefined;

  const teardown = (): Promise<void> => {
    if (!teardownPromise) {
      teardownPromise = Promise.allSettled([
        server.close(),
        channel && !channel.closed
          ? channel.close("closed")
          : Promise.resolve(),
      ]).then(() => undefined);
    }
    return teardownPromise;
  };

  try {
    channel = await context.openChannel(
      IPAB_MCP_CHANNEL_NAME,
      optSignal(options.signal),
    );
    const transport = createIpabChannelTransport(channel);
    await server.connect(transport);

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      onStop = finish;
      unsubClose = channel!.onClose(finish);
      unsubShutdown = registerShutdownHandler(context, (request) => ({
        accepted: true,
        code: "CLEAN_CLOSE",
        finalize: async () => {
          if (request.signal.aborted) return;
          finish();
          await teardown();
        },
      }));
      process.on("SIGINT", finish);
      process.on("SIGTERM", finish);
      options.signal?.addEventListener("abort", finish, { once: true });
      if (channel!.closed || options.signal?.aborted) {
        finish();
      }
    });
  } finally {
    unsubShutdown?.();
    if (onStop) {
      process.removeListener("SIGINT", onStop);
      process.removeListener("SIGTERM", onStop);
      options.signal?.removeEventListener("abort", onStop);
    }
    unsubClose?.();
    await teardown();
  }
}
