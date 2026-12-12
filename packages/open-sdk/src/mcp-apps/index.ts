import { getAppContext, type IpabAppContext } from "@ipab/app-sdk";
import {
  createAppAssetReader as createLayer1AppAssetReader,
  createEmbeddedViewRegistry,
  createEmbeddedViewTool as createLayer1EmbeddedViewTool,
  createMcpAppServer as createLayer1McpAppServer,
  DEFAULT_EMBEDDED_VIEW_TOOL_NAME,
  DEFAULT_MAX_EMBEDDED_VIEW_BYTES,
  EMBEDDED_VIEW_CHILD_CSP,
  EMBEDDED_VIEW_PROTOCOL,
  hasMcpAppsUiCapability,
  injectEmbeddedViewCsp,
  IPAB_MCP_CHANNEL_NAME,
  MAX_EMBEDDED_VIEW_BYTES_CAP,
  MAX_MCP_APP_ASSET_BYTES,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  normalizeCsp,
  normalizeEmbeddedViewEntry,
  validateEmbeddedViewCid,
  wrapEmbeddedViewModule,
  type CreateEmbeddedViewToolOptions,
  type CreateMcpAppServerOptions,
  type EmbeddedViewEntry,
  type EmbeddedViewMode,
  type EmbeddedViewRegistry,
  type EmbeddedViewRegistryOptions,
  type McpAppCsp,
  type McpAppDefinition as Layer1McpAppDefinition,
  type McpAppPermissions,
  type McpAppToolBinding as Layer1McpAppToolBinding,
  type McpAppToolResult,
  type McpAppViewDefinition as Layer1McpAppViewDefinition,
  type McpAppViewRenderContext,
  type McpAppVisibility,
  type NormalizedEmbeddedViewEntry,
  type NormalizedMcpAppCsp,
  type ReadAppAsset,
} from "@ipab/mcp-apps-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type {
  AppAction,
  AppActionName,
  AppModel,
  OpenAction,
  OpenAppDefinition,
} from "../declarations.js";
import { runOpenApp, type RunOpenAppOptions } from "../run.js";
import type { OpenSession, SessionFor } from "../session.js";

export {
  createEmbeddedViewRegistry,
  DEFAULT_EMBEDDED_VIEW_TOOL_NAME,
  DEFAULT_MAX_EMBEDDED_VIEW_BYTES,
  EMBEDDED_VIEW_CHILD_CSP,
  EMBEDDED_VIEW_PROTOCOL,
  hasMcpAppsUiCapability,
  injectEmbeddedViewCsp,
  IPAB_MCP_CHANNEL_NAME,
  MAX_EMBEDDED_VIEW_BYTES_CAP,
  MAX_MCP_APP_ASSET_BYTES,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  normalizeCsp,
  normalizeEmbeddedViewEntry,
  validateEmbeddedViewCid,
  wrapEmbeddedViewModule,
  type CreateEmbeddedViewToolOptions,
  type CreateMcpAppServerOptions,
  type EmbeddedViewEntry,
  type EmbeddedViewMode,
  type EmbeddedViewRegistry,
  type EmbeddedViewRegistryOptions,
  type McpAppCsp,
  type McpAppPermissions,
  type McpAppToolResult,
  type McpAppViewRenderContext,
  type McpAppVisibility,
  type NormalizedEmbeddedViewEntry,
  type NormalizedMcpAppCsp,
  type ReadAppAsset,
};

export interface McpAppViewDefinition<Model = unknown> {
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  readonly csp?: McpAppCsp;
  readonly prefersBorder?: boolean;
  readonly domain?: string;
  readonly permissions?: McpAppPermissions;
  readonly renderHtml: (
    session: OpenSession<Model>,
    context: McpAppViewRenderContext,
  ) => string | Promise<string>;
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
        ...(view.permissions
          ? { permissions: Object.freeze({ ...view.permissions }) }
          : {}),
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

export function createAppAssetReader(
  context: Pick<IpabAppContext, "appCid" | "get">,
  options?: { readonly maxBytes?: number },
): ReadAppAsset {
  return createLayer1AppAssetReader(context as IpabAppContext, options);
}

export function createEmbeddedViewTool<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
>(options: CreateEmbeddedViewToolOptions): McpAppToolBinding<Model, Actions> {
  const layer1Tool = createLayer1EmbeddedViewTool(options);
  return {
    name: layer1Tool.name,
    description: layer1Tool.description,
    inputSchema: layer1Tool.inputSchema,
    ...(layer1Tool.outputSchema
      ? { outputSchema: layer1Tool.outputSchema }
      : {}),
    ...(layer1Tool.visibility ? { visibility: layer1Tool.visibility } : {}),
    ...(layer1Tool.viewUri !== undefined
      ? { viewUri: layer1Tool.viewUri }
      : {}),
    ...(layer1Tool.annotations ? { annotations: layer1Tool.annotations } : {}),
    handler: (input, context) =>
      layer1Tool.handler(
        input,
        context.signal ? { signal: context.signal } : {},
      ),
  };
}

function formatErrorResult(error: unknown): McpAppToolResult {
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
  const adaptedViews: Layer1McpAppViewDefinition[] = definition.views.map(
    (view) => ({
      resourceUri: view.resourceUri,
      name: view.name,
      ...(view.description !== undefined
        ? { description: view.description }
        : {}),
      ...(view.csp !== undefined ? { csp: view.csp } : {}),
      prefersBorder: view.prefersBorder ?? true,
      ...(view.domain !== undefined ? { domain: view.domain } : {}),
      ...(view.permissions !== undefined
        ? { permissions: view.permissions }
        : {}),
      renderHtml: (context) => view.renderHtml(session, context),
    }),
  );

  const registeredTools = new Set<string>();
  const adaptedTools: Layer1McpAppToolBinding[] = [];

  for (const tool of definition.tools) {
    registeredTools.add(tool.name);
    adaptedTools.push({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      ...(tool.visibility ? { visibility: tool.visibility } : {}),
      ...(tool.viewUri !== undefined ? { viewUri: tool.viewUri } : {}),
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      handler: (input, context) =>
        tool.handler(input, {
          session,
          ...(context.signal ? { signal: context.signal } : {}),
        }),
    });
  }

  const stateToolName =
    definition.lifecycleTools?.stateToolName ?? "session_state";
  if (!registeredTools.has(stateToolName)) {
    registeredTools.add(stateToolName);
    adaptedTools.push({
      name: stateToolName,
      description:
        "Read the current IPAB Open session snapshot, revision, and bundle metadata.",
      inputSchema: emptyInputSchema,
      visibility: ["app"],
      annotations: { readOnlyHint: true },
      handler: () => {
        const snapshot = session.snapshot();
        const payload = {
          model: snapshot.model,
          revision: snapshot.revision,
          readOnly: session.readOnly,
          status: session.status,
          target: session.target,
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
    });
  }

  const exposeWriteLifecycle =
    !session.readOnly &&
    (definition.lifecycleTools?.exposeWriteLifecycle ?? true);

  if (exposeWriteLifecycle) {
    if (!registeredTools.has("checkpoint")) {
      registeredTools.add("checkpoint");
      adaptedTools.push({
        name: "checkpoint",
        description:
          "Save an immutable intermediate checkpoint Bundle CID while keeping the session open.",
        inputSchema: emptyInputSchema,
        visibility: ["model", "app"],
        handler: async (_input, context) => {
          try {
            const saved = await session.checkpoint(
              context.signal ? { signal: context.signal } : {},
            );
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
      });
    }

    if (!registeredTools.has("finish")) {
      registeredTools.add("finish");
      adaptedTools.push({
        name: "finish",
        description:
          "Save the final Bundle CID, submit it as the authoritative session result, and close the session.",
        inputSchema: emptyInputSchema,
        visibility: ["model", "app"],
        handler: async (_input, context) => {
          try {
            const outcome = await session.finish(
              context.signal ? { signal: context.signal } : {},
            );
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
      });
    }

    if (!registeredTools.has("cancel")) {
      registeredTools.add("cancel");
      adaptedTools.push({
        name: "cancel",
        description:
          "Cancel the current IPAB Open session without submitting a final Bundle result.",
        inputSchema: emptyInputSchema,
        visibility: ["model", "app"],
        handler: async () => {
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
      });
    }
  }

  const layer1Definition: Layer1McpAppDefinition = {
    serverInfo: definition.serverInfo,
    views: adaptedViews,
    tools: adaptedTools,
    ...(definition.resources
      ? {
          resources: (server) => {
            definition.resources!(server, session);
          },
        }
      : {}),
  };

  return createLayer1McpAppServer(layer1Definition, options);
}

export async function runMcpApp<App extends OpenAppDefinition>(
  options: RunMcpAppOptions<App>,
) {
  const { mcpApp, ...openOptions } = options;
  return runOpenApp({
    ...openOptions,
    mcp: (session) => {
      const resolvedContext =
        openOptions.context ?? getAppContext({ minAbiVersion: 1 });
      const readAppAsset = createAppAssetReader(resolvedContext);
      const definition =
        typeof mcpApp === "function" ? mcpApp(session) : mcpApp;
      return createMcpAppServer(definition, session, { readAppAsset });
    },
  });
}
