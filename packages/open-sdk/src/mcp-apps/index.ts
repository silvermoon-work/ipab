import { safePath } from "@ipab/bundle/data";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type {
  AppAction,
  AppActionName,
  AppModel,
  OpenAction,
  OpenAppDefinition,
} from "../declarations.js";
import { readOpenFile, type OpenHostContext } from "../host.js";
import { runOpenApp, type RunOpenAppOptions } from "../run.js";
import type { OpenSession, SessionFor } from "../session.js";

export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;
export const MCP_APPS_MIME_TYPE = "text/html;profile=mcp-app" as const;
export const MAX_MCP_APP_ASSET_BYTES = 2 * 1024 * 1024;

export type McpAppVisibility = "model" | "app";

export interface McpAppCsp {
  readonly connectDomains?: readonly string[];
  readonly resourceDomains?: readonly string[];
  readonly frameDomains?: readonly string[];
  readonly baseUriDomains?: readonly string[];
}

export interface NormalizedMcpAppCsp {
  readonly connectDomains: readonly string[];
  readonly resourceDomains: readonly string[];
  readonly frameDomains: readonly string[];
  readonly baseUriDomains: readonly string[];
}

export type ReadAppAsset = (
  path: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<Uint8Array>;

export interface McpAppViewRenderContext {
  readonly readAppAsset?: ReadAppAsset;
  readonly signal?: AbortSignal;
}

export interface McpAppViewDefinition<Model = unknown> {
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  readonly csp?: McpAppCsp;
  readonly prefersBorder?: boolean;
  readonly renderHtml: (
    session: OpenSession<Model>,
    context: McpAppViewRenderContext,
  ) => string | Promise<string>;
}

export interface McpAppToolResult {
  readonly content: CallToolResult["content"];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly _meta?: Record<string, unknown>;
}

export interface McpAppToolBinding<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema?: z.ZodType;
  readonly visibility?: readonly McpAppVisibility[];
  readonly viewUri?: `ui://${string}`;
  readonly annotations?: ToolAnnotations;
  readonly handler: (
    input: unknown,
    context: {
      readonly session: OpenSession<Model, Actions>;
      readonly signal?: AbortSignal;
    },
  ) => Promise<McpAppToolResult> | McpAppToolResult;
}

export interface McpAppLifecycleToolsOptions {
  readonly stateToolName?: string;
  readonly exposeWriteLifecycle?: boolean;
}

export interface McpAppDefinition<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
> {
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly views: readonly McpAppViewDefinition<Model>[];
  readonly tools: readonly McpAppToolBinding<Model, Actions>[];
  readonly lifecycleTools?: McpAppLifecycleToolsOptions;
  readonly resources?: (
    server: McpServer,
    session: OpenSession<Model, Actions>,
  ) => void;
}

export interface CreateMcpAppServerOptions {
  readonly readAppAsset?: ReadAppAsset;
}

export interface RunMcpAppOptions<
  App extends OpenAppDefinition = OpenAppDefinition,
> extends Omit<RunOpenAppOptions<App>, "mcp"> {
  readonly mcpApp:
    | McpAppDefinition<
        AppModel<App>,
        { readonly [Name in AppActionName<App>]: AppAction<App, Name> }
      >
    | ((
        session: SessionFor<App>,
      ) => McpAppDefinition<
        AppModel<App>,
        { readonly [Name in AppActionName<App>]: AppAction<App, Name> }
      >);
}

const emptyInputSchema = z.object({}).strict();

function validateUiResourceUri(uri: string): void {
  if (!uri.startsWith("ui://")) {
    throw new Error(
      `Invalid MCP App view resourceUri "${uri}": must start with "ui://"`,
    );
  }
  if (/\s/.test(uri)) {
    throw new Error(
      `Invalid MCP App view resourceUri "${uri}": must not contain whitespace`,
    );
  }
  const rest = uri.slice("ui://".length);
  if (!rest || rest.startsWith("/")) {
    throw new Error(
      `Invalid MCP App view resourceUri "${uri}": must include a non-empty host/path after "ui://"`,
    );
  }
}

function dedupeDomains(domains?: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(domains ?? [])]);
}

export function normalizeCsp(csp?: McpAppCsp): NormalizedMcpAppCsp {
  return Object.freeze({
    connectDomains: dedupeDomains(csp?.connectDomains),
    resourceDomains: dedupeDomains(csp?.resourceDomains),
    frameDomains: dedupeDomains(csp?.frameDomains),
    baseUriDomains: dedupeDomains(csp?.baseUriDomains),
  });
}

export function defineMcpApp<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
>(
  definition: McpAppDefinition<Model, Actions>,
): McpAppDefinition<Model, Actions> {
  if (!definition.serverInfo.name.trim()) {
    throw new Error("MCP App serverInfo.name must not be empty");
  }
  if (!definition.serverInfo.version.trim()) {
    throw new Error("MCP App serverInfo.version must not be empty");
  }

  const viewNames = new Set<string>();
  const viewUris = new Set<string>();
  const frozenViews: McpAppViewDefinition<Model>[] = [];

  for (const view of definition.views) {
    if (!view.name.trim()) {
      throw new Error("MCP App view name must not be empty");
    }
    validateUiResourceUri(view.resourceUri);
    if (viewNames.has(view.name)) {
      throw new Error(`Duplicate MCP App view name: ${view.name}`);
    }
    if (viewUris.has(view.resourceUri)) {
      throw new Error(
        `Duplicate MCP App view resourceUri: ${view.resourceUri}`,
      );
    }
    viewNames.add(view.name);
    viewUris.add(view.resourceUri);
    frozenViews.push(
      Object.freeze({
        ...view,
        ...(view.csp ? { csp: normalizeCsp(view.csp) } : {}),
      }),
    );
  }

  const toolNames = new Set<string>();
  const frozenTools: McpAppToolBinding<Model, Actions>[] = [];

  for (const tool of definition.tools) {
    if (!tool.name.trim()) {
      throw new Error("MCP App tool name must not be empty");
    }
    if (toolNames.has(tool.name)) {
      throw new Error(`Duplicate MCP App tool name: ${tool.name}`);
    }
    if (tool.viewUri !== undefined) {
      validateUiResourceUri(tool.viewUri);
      if (!viewUris.has(tool.viewUri)) {
        throw new Error(
          `MCP App tool "${tool.name}" references undeclared viewUri: ${tool.viewUri}`,
        );
      }
    }
    toolNames.add(tool.name);
    frozenTools.push(
      Object.freeze({
        ...tool,
        ...(tool.visibility
          ? { visibility: Object.freeze([...tool.visibility]) }
          : {}),
        ...(tool.annotations
          ? { annotations: Object.freeze({ ...tool.annotations }) }
          : {}),
      }),
    );
  }

  return Object.freeze({
    serverInfo: Object.freeze({ ...definition.serverInfo }),
    views: Object.freeze(frozenViews),
    tools: Object.freeze(frozenTools),
    ...(definition.lifecycleTools
      ? { lifecycleTools: Object.freeze({ ...definition.lifecycleTools }) }
      : {}),
    ...(definition.resources ? { resources: definition.resources } : {}),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasMcpAppsUiCapability(capabilities: unknown): boolean {
  if (!isRecord(capabilities)) return false;
  const extensions = capabilities["extensions"];
  if (!isRecord(extensions)) return false;
  const uiExtension = extensions[MCP_APPS_EXTENSION_ID];
  if (!isRecord(uiExtension)) return false;
  const mimeTypes = uiExtension["mimeTypes"];
  return Array.isArray(mimeTypes) && mimeTypes.includes(MCP_APPS_MIME_TYPE);
}

export function createAppAssetReader(
  context: Pick<OpenHostContext, "appCid" | "readFile">,
): ReadAppAsset {
  return async (path, options) => {
    const validated = safePath(path);
    options?.signal?.throwIfAborted();
    const stream = await context.readFile(
      context.appCid,
      validated,
      options?.signal ? { signal: options.signal } : {},
    );
    return readOpenFile(stream, MAX_MCP_APP_ASSET_BYTES, options?.signal);
  };
}

function buildToolMeta(tool: {
  readonly viewUri?: `ui://${string}` | undefined;
  readonly visibility?: readonly McpAppVisibility[] | undefined;
}): Record<string, unknown> | undefined {
  const uiMeta: Record<string, unknown> = {};
  if (tool.viewUri !== undefined) {
    uiMeta["resourceUri"] = tool.viewUri;
  }
  if (tool.visibility !== undefined) {
    uiMeta["visibility"] = [...tool.visibility];
  }
  if (Object.keys(uiMeta).length === 0) {
    return undefined;
  }
  return {
    ui: uiMeta,
    ...(tool.viewUri !== undefined ? { "ui/resourceUri": tool.viewUri } : {}),
  };
}

function formatErrorResult(error: unknown): CallToolResult {
  const message =
    error instanceof Error ? error.message : "MCP App tool execution failed";
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export function createMcpAppServer<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
>(
  definition: McpAppDefinition<Model, Actions>,
  session: OpenSession<Model, Actions>,
  options: CreateMcpAppServerOptions = {},
): McpServer {
  const server = new McpServer(definition.serverInfo);

  for (const view of definition.views) {
    const csp = normalizeCsp(view.csp);
    const prefersBorder = view.prefersBorder ?? true;
    server.registerResource(
      view.name,
      view.resourceUri,
      {
        mimeType: MCP_APPS_MIME_TYPE,
        ...(view.description !== undefined
          ? { description: view.description }
          : {}),
      },
      async (_uri, extra) => {
        const renderContext: McpAppViewRenderContext = {
          ...(options.readAppAsset
            ? { readAppAsset: options.readAppAsset }
            : {}),
          signal: extra.signal,
        };
        const html = await view.renderHtml(session, renderContext);
        return {
          contents: [
            {
              uri: view.resourceUri,
              mimeType: MCP_APPS_MIME_TYPE,
              text: html,
              _meta: {
                ui: {
                  csp,
                  prefersBorder,
                },
              },
            },
          ],
        };
      },
    );
  }

  const registeredTools = new Set<string>();

  for (const tool of definition.tools) {
    registeredTools.add(tool.name);
    const _meta = buildToolMeta(tool);
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        ...(_meta ? { _meta } : {}),
      },
      async (input, extra) => {
        const result = await tool.handler(input, {
          session,
          signal: extra.signal,
        });
        return {
          content: result.content,
          ...(result.structuredContent !== undefined
            ? { structuredContent: result.structuredContent }
            : {}),
          ...(result.isError !== undefined ? { isError: result.isError } : {}),
          ...(result._meta !== undefined ? { _meta: result._meta } : {}),
        };
      },
    );
  }

  const stateToolName =
    definition.lifecycleTools?.stateToolName ?? "session_state";
  if (!registeredTools.has(stateToolName)) {
    registeredTools.add(stateToolName);
    server.registerTool(
      stateToolName,
      {
        description:
          "Read the current IPAB Open session snapshot, revision, and bundle metadata.",
        inputSchema: emptyInputSchema,
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ["app"] } },
      },
      () => {
        const snapshot = session.snapshot();
        const payload = {
          model: snapshot.model,
          revision: snapshot.revision,
          readOnly: session.readOnly,
          status: session.status,
          bundle: {
            cid: session.bundle.cid,
            typeCid: session.bundle.typeCid,
            title: session.bundle.manifest.title,
            description: session.bundle.manifest.description,
            entry: session.bundle.manifest.entry,
          },
        };
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      },
    );
  }

  const exposeWriteLifecycle =
    !session.readOnly &&
    (definition.lifecycleTools?.exposeWriteLifecycle ?? true);

  if (exposeWriteLifecycle) {
    if (!registeredTools.has("checkpoint")) {
      registeredTools.add("checkpoint");
      server.registerTool(
        "checkpoint",
        {
          description:
            "Save an immutable intermediate checkpoint Bundle CID while keeping the session open.",
          inputSchema: emptyInputSchema,
          _meta: { ui: { visibility: ["model", "app"] } },
        },
        async (_input, extra) => {
          try {
            const saved = await session.checkpoint({ signal: extra.signal });
            const payload = {
              bundleCid: saved.bundleCid,
              revision: saved.revision,
              status: session.status,
            };
            return {
              content: [
                {
                  type: "text",
                  text: `Checkpoint saved at revision ${String(saved.revision)}: ${saved.bundleCid}`,
                },
              ],
              structuredContent: payload,
            };
          } catch (error) {
            return formatErrorResult(error);
          }
        },
      );
    }

    if (!registeredTools.has("finish")) {
      registeredTools.add("finish");
      server.registerTool(
        "finish",
        {
          description:
            "Save the final Bundle CID, submit it as the authoritative session result, and close the session.",
          inputSchema: emptyInputSchema,
          _meta: { ui: { visibility: ["model", "app"] } },
        },
        async (_input, extra) => {
          try {
            const outcome = await session.finish({ signal: extra.signal });
            const payload: Record<string, unknown> = { ...outcome };
            const summary =
              outcome.status === "finished"
                ? `Session finished at revision ${String(outcome.revision)}: ${outcome.bundleCid}`
                : `Session ended with status: ${outcome.status}`;
            return {
              content: [{ type: "text", text: summary }],
              structuredContent: payload,
            };
          } catch (error) {
            return formatErrorResult(error);
          }
        },
      );
    }

    if (!registeredTools.has("cancel")) {
      registeredTools.add("cancel");
      server.registerTool(
        "cancel",
        {
          description:
            "Cancel the current IPAB Open session without submitting a final Bundle result.",
          inputSchema: emptyInputSchema,
          _meta: { ui: { visibility: ["model", "app"] } },
        },
        async () => {
          try {
            const outcome = await session.cancel();
            const payload: Record<string, unknown> = { ...outcome };
            return {
              content: [
                {
                  type: "text",
                  text: `Session cancelled (${outcome.status}) without submitting a final result.`,
                },
              ],
              structuredContent: payload,
            };
          } catch (error) {
            return formatErrorResult(error);
          }
        },
      );
    }
  }

  definition.resources?.(server, session);
  return server;
}

export async function runMcpApp<App extends OpenAppDefinition>(
  options: RunMcpAppOptions<App>,
) {
  const { mcpApp, ...openOptions } = options;
  const readAppAsset = createAppAssetReader(options.context);
  return runOpenApp({
    ...openOptions,
    mcp: (session) => {
      const definition =
        typeof mcpApp === "function" ? mcpApp(session) : mcpApp;
      return createMcpAppServer(definition, session, { readAppAsset });
    },
  });
}
