import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { encodeSchema } from "@ipab/bundle/data";
import {
  createOpenSession,
  defineAction,
  defineEditor,
  defineFormat,
  defineModel,
  defineOpenApp,
  readOpenFile,
  startOpenApp,
  type OpenStorage,
} from "@ipab/open-sdk";
import {
  createAppAssetReader,
  createMcpAppServer,
  defineMcpApp,
} from "@ipab/open-sdk/mcp-apps";
import {
  defineWebAppMethod,
  type JsonValue,
  type WebAppMethod,
} from "@ipab/web-app-sdk";
import { z } from "zod";
import {
  CONSOLE_VIEW_URI,
  consoleConfigSchema,
  consoleConfigType,
  formatBytes,
  type CloseOperationResponse,
  type ClosePreviewResponse,
  type ConnectionsResponse,
  type ConsoleConfig,
  type DiagnosticsResponse,
  type InitialConsoleBootstrap,
  type LogPageResponse,
  type OverviewResponse,
  type RefreshResponse,
  type RunsResponse,
  type SessionDetailResponse,
  type StorageResponse,
} from "../shared/model.js";
import { ConsoleApp } from "../shared/ConsoleApp.js";
import {
  requireSystemConsolePort,
  type SystemConsoleHostContext,
  type SystemConsoleHostPort,
} from "./host.js";

const configModel = defineModel<ConsoleConfig>({
  parse: (value) => consoleConfigSchema.parse(value),
});

const emptyInput = z.object({}).strict();
const runsInput = z
  .object({
    scope: z.enum(["active", "history"]).optional(),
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
  })
  .strict();
const closePreviewInput = z
  .object({
    sessionId: z.string().min(1).max(128),
    action: z.enum(["save", "discard", "close", "cleanup"]),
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

export async function loadConsoleConfig(
  context: SystemConsoleHostContext,
  signal?: AbortSignal,
): Promise<{ readonly config: ConsoleConfig; readonly configCid: string }> {
  const bytes = await readOpenFile(
    await context.readFile(
      context.appCid,
      "resources/console-config.json",
      optSignal(signal),
    ),
    64 * 1024,
    signal,
  );
  const raw = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as unknown;
  const config = consoleConfigSchema.parse(raw);
  const digest = await sha256.digest(bytes);
  const configCid = CID.createV1(0x55, digest).toString();
  return { config, configCid };
}

async function createReadOnlyConfigStorage(
  config: ConsoleConfig,
  configCid: string,
): Promise<OpenStorage> {
  const typeCid = (await encodeSchema(consoleConfigType)).cid.toString();
  const payload = new TextEncoder().encode(JSON.stringify(config));
  const rejectReadOnly = () =>
    Promise.reject(
      new Error("System Console config session is strictly read-only."),
    );
  return {
    open() {
      return Promise.resolve({
        cid: configCid,
        typeCid,
        type: consoleConfigType,
        manifest: {
          title: config.title,
          description:
            "Read-only built-in configuration for IPAB System Console.",
          entry: "config.json",
          type: ".bundle-type.yaml",
        },
        files: ["config.json"],
        readFile() {
          return Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(payload));
                controller.close();
              },
            }),
          );
        },
      });
    },
    save: rejectReadOnly,
    checkpoint: rejectReadOnly,
    submit: rejectReadOnly,
  };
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
    runs: (input: z.infer<typeof runsInput>, signal?: AbortSignal) =>
      port.query(
        { kind: "runs", ...input },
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

const anyJsonParser = {
  parse(value: unknown): JsonValue {
    return value as JsonValue;
  },
};

function optObj(input: unknown): unknown {
  return input ?? {};
}

export function createWebHandlers(
  service: ReturnType<typeof createConsoleService>,
): Record<string, WebAppMethod> {
  return {
    overview: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (_input, { signal }) =>
        (await service.overview(signal)) as unknown as JsonValue,
    }),
    runs: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.runs(
          runsInput.parse(optObj(input)),
          signal,
        )) as unknown as JsonValue,
    }),
    session: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.session(
          sessionInput.parse(input),
          signal,
        )) as unknown as JsonValue,
    }),
    connections: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.connections(
          pagedInput.parse(optObj(input)),
          signal,
        )) as unknown as JsonValue,
    }),
    storage: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.storage(
          pagedInput.parse(optObj(input)),
          signal,
        )) as unknown as JsonValue,
    }),
    diagnostics: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.diagnostics(
          pagedInput.parse(optObj(input)),
          signal,
        )) as unknown as JsonValue,
    }),
    log: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.log(
          logInput.parse(input),
          signal,
        )) as unknown as JsonValue,
    }),
    refresh: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.refresh(
          refreshInput.parse(optObj(input)),
          signal,
        )) as unknown as JsonValue,
    }),
    closePreview: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.closePreview(
          closePreviewInput.parse(input),
          signal,
        )) as unknown as JsonValue,
    }),
    closeCommit: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.closeCommit(
          closeCommitInput.parse(input),
          signal,
        )) as unknown as JsonValue,
    }),
    closeStatus: defineWebAppMethod({
      request: anyJsonParser,
      response: anyJsonParser,
      handle: async (input, { signal }) =>
        (await service.closeStatus(
          closeStatusInput.parse(input),
          signal,
        )) as unknown as JsonValue,
    }),
  };
}

export async function startSystemConsole(
  context: SystemConsoleHostContext,
  options: { readonly openBrowser: boolean; readonly signal?: AbortSignal },
): Promise<void> {
  const port = requireSystemConsolePort(context);
  const service = createConsoleService(port);
  const { config, configCid } = await loadConsoleConfig(
    context,
    options.signal,
  );

  const readConfig = defineAction({
    kind: "read",
    model: configModel,
    input: emptyInput,
    output: consoleConfigSchema,
    run: ({ model }) => model,
  });
  const format = defineFormat({
    type: consoleConfigType,
    model: configModel,
    load: () => config,
  });
  const editor = defineEditor({
    id: "system-console",
    model: configModel,
    formats: [format],
    actions: { readConfig },
  });
  const app = defineOpenApp({ editors: [editor] });
  const storage = await createReadOnlyConfigStorage(config, configCid);
  const session = await createOpenSession({
    app,
    bundleCid: configCid,
    storage,
    readOnly: true,
    ...optSignal(options.signal),
  });

  const readAsset = createAppAssetReader(context);
  let webUrl: string | undefined;

  const mcp = defineMcpApp<
    ConsoleConfig,
    { readonly readConfig: typeof readConfig }
  >({
    serverInfo: { name: "ipab-system-console", version: "0.0.0" },
    views: [
      {
        resourceUri: CONSOLE_VIEW_URI,
        name: "system-console",
        description:
          "Unified IPAB System Console for Runtime, Sessions, Connections, Storage, and Conflict Diagnostics.",
        prefersBorder: true,
        async renderHtml(_session, { signal }) {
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
                text: formatOverviewSummary(overview, webUrl),
              },
            ],
            structuredContent: overview as unknown as Record<string, unknown>,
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
          "Inspect one session snapshot, checkpoints, SDK metadata, and allowed close actions. Read-only.",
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
          return {
            content: [
              {
                type: "text",
                text: `Session ${data.session.sessionId} (${data.session.status}, mode=${data.session.mode}, revision=${String(data.session.revision ?? "unknown")}).`,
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
          "Step 1 of controlled session close: inspect target consequences and issue a one-use 60s confirmation ticket.",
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
          return {
            content: [
              {
                type: "text",
                text: `Close preview for ${data.target.sessionId} (action=${parsed.action}, controlVersion=${data.controlVersion}, expires=${data.expiresAt}). Confirm with console_close_commit and confirmed=true.`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
      {
        name: "console_close_commit",
        description:
          "Step 2 of controlled session close: consume one-use confirmation ticket with explicit confirmed=true. Never publishes.",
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
                text: `Close operation ${data.operationId}: status=${data.status}, savedConfirmed=${String(data.savedConfirmed)}, processExited=${String(data.processExited)}.`,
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
          return {
            content: [
              {
                type: "text",
                text: `Operation ${data.operation.operationId}: status=${data.operation.status}, processExited=${String(data.operation.processExited)}.`,
              },
            ],
            structuredContent: data as unknown as Record<string, unknown>,
          };
        },
      },
    ],
    lifecycleTools: { exposeWriteLifecycle: false },
  });

  const webHandlers = createWebHandlers(service);
  try {
    const running = await startOpenApp({
      context,
      bundleCid: configCid,
      ...optSignal(options.signal),
      mcp: () => createMcpAppServer(mcp, session),
      web: {
        frontendRoot: "resources/web",
        openBrowser: options.openBrowser,
        handlers: webHandlers,
        async renderFrontend({ signal }) {
          const templateBytes = await readOpenFile(
            await context.readFile(context.appCid, "resources/web/index.html", {
              signal,
            }),
            512 * 1024,
            signal,
          );
          const template = new TextDecoder("utf-8", { fatal: true }).decode(
            templateBytes,
          );
          let initialOverview: OverviewResponse | null = null;
          let initialError: string | null = null;
          try {
            initialOverview = await service.overview(signal);
          } catch (cause) {
            initialError =
              cause instanceof Error ? cause.message : String(cause);
          }
          const bootstrap: InitialConsoleBootstrap = {
            config,
            overview: initialOverview,
            error: initialError,
          };
          const serialized = JSON.stringify(bootstrap)
            .replace(/</gu, "\\u003c")
            .replace(/\u2028/gu, "\\u2028")
            .replace(/\u2029/gu, "\\u2029");
          return template
            .replace("<!--ipab:console-->", () =>
              renderToString(createElement(ConsoleApp, { initial: bootstrap })),
            )
            .replace(
              "<!--ipab:state-->",
              () =>
                `<script id="console-state" type="application/json">${serialized}</script>`,
            );
        },
      },
    });
    webUrl = running.descriptor.interfaces.web?.url;
    await running.closed;
  } finally {
    await session.close();
  }
}
