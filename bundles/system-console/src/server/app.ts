import { IpabAbiError, type IpabAppContext } from "@ipab/app-sdk";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  createAppAssetReader,
  createIpabChannelTransport,
  createMcpAppServer,
  defineMcpApp,
  IPAB_MCP_CHANNEL_NAME,
} from "@ipab/mcp-apps-sdk";
import { z } from "zod";
import {
  CONSOLE_VIEW_URI,
  consoleConfigSchema,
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
  type StorageResponse,
  type SwarmsResponse,
} from "../shared/model.js";
import {
  requireSystemConsolePort,
  type SystemConsoleHostContext,
  type SystemConsoleHostPort,
} from "./host.js";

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
      "save",
      "discard",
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
  };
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

function optObj(input: unknown): unknown {
  return input ?? {};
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

  const mcp = defineMcpApp({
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
          const extraParts: string[] = [];
          if (data.recordRemoved !== undefined) {
            extraParts.push(`recordRemoved=${String(data.recordRemoved)}`);
          }
          if (data.outputCleanup !== undefined) {
            extraParts.push(`outputCleanup=${data.outputCleanup.status}`);
          }
          const extra =
            extraParts.length > 0 ? `, ${extraParts.join(", ")}` : "";
          return {
            content: [
              {
                type: "text",
                text: `Close operation ${data.operationId}: status=${data.status}, savedConfirmed=${String(data.savedConfirmed)}, processExited=${String(data.processExited)}${extra}.`,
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
          const extraParts: string[] = [];
          if (op.recordRemoved !== undefined) {
            extraParts.push(`recordRemoved=${String(op.recordRemoved)}`);
          }
          if (op.outputCleanup !== undefined) {
            extraParts.push(`outputCleanup=${op.outputCleanup.status}`);
          }
          const extra =
            extraParts.length > 0 ? `, ${extraParts.join(", ")}` : "";
          return {
            content: [
              {
                type: "text",
                text: `Operation ${op.operationId}: status=${op.status}, processExited=${String(op.processExited)}${extra}.`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
    ],
  });

  const server = createMcpAppServer(mcp, { readAppAsset: readAsset });
  let channel: Awaited<ReturnType<IpabAppContext["openChannel"]>> | undefined;
  let unsubClose: (() => void) | undefined;
  let onStop: (() => void) | undefined;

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
      process.on("SIGINT", finish);
      process.on("SIGTERM", finish);
      options.signal?.addEventListener("abort", finish, { once: true });
      if (channel!.closed || options.signal?.aborted) {
        finish();
      }
    });
  } finally {
    if (onStop) {
      process.removeListener("SIGINT", onStop);
      process.removeListener("SIGTERM", onStop);
      options.signal?.removeEventListener("abort", onStop);
    }
    unsubClose?.();
    await Promise.allSettled([
      server.close(),
      channel && !channel.closed ? channel.close("closed") : Promise.resolve(),
    ]);
  }
}
