import type { IpabAppContext } from "@ipab/app-sdk";
import {
  createAppAssetReader as createLayer1AppAssetReader,
  createEmbeddedViewRegistry,
  createEmbeddedViewTool,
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
import { z } from "zod";
import type { EditorDefinition, SchemaParser } from "../declarations.js";
import type { OpenSession } from "../session.js";

export {
  createEmbeddedViewRegistry,
  createEmbeddedViewTool,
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

const emptyInputSchema = z.object({}).strict();
const saveInputSchema = z
  .object({
    expectCid: z.string().min(1).optional(),
  })
  .strict();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toToolInputSchema(parser: SchemaParser<unknown>): z.ZodType {
  return parser instanceof z.ZodType ? parser : z.looseObject({});
}

function formatErrorResult(error: unknown): McpAppToolResult {
  const message =
    error instanceof Error ? error.message : "Editor tool execution failed";
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export function createAppAssetReader(
  context: Pick<IpabAppContext, "appCid" | "get">,
  options?: { readonly maxBytes?: number },
): ReadAppAsset {
  return createLayer1AppAssetReader(context as IpabAppContext, options);
}

/**
 * Automatically builds the MCP Server for an EditorDefinition and OpenSession:
 * - Registers declared `views` as `ui://` resources backed by `readAppAsset(view.entry)`
 * - Registers `queries` as read-only tools (`readOnlyHint: true`, `visibility: ["model", "app"]`)
 * - Registers `operators` as write tools (`visibility: ["model", "app"]`) only when `!session.readOnly`
 * - Registers built-in `session_state`, `save` (when writable), `close`, internal `session_suspend`,
 *   and draft recovery tools (`restore_draft` / `discard_draft`) when `session.pendingDraft !== null`.
 */
export function createEditorMcpServer<Model>(
  editor: EditorDefinition<Model>,
  session: OpenSession<Model>,
  options: CreateMcpAppServerOptions = {},
): McpServer {
  const views: Layer1McpAppViewDefinition[] = (editor.views ?? []).map(
    (view) => ({
      resourceUri: view.resourceUri,
      name: view.name,
      ...(view.description !== undefined
        ? { description: view.description }
        : {}),
      prefersBorder: true,
      renderHtml: async ({ readAppAsset, signal }) => {
        if (!readAppAsset) {
          throw new Error(
            `App asset reader is required to render view "${view.entry}"`,
          );
        }
        const bytes = await readAppAsset(
          view.entry,
          signal ? { signal } : undefined,
        );
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      },
    }),
  );

  const tools: Layer1McpAppToolBinding[] = [];

  for (const [name, queryDef] of Object.entries(editor.queries ?? {})) {
    tools.push({
      name,
      description: queryDef.description,
      inputSchema: toToolInputSchema(queryDef.input),
      visibility: ["model", "app"],
      annotations: { readOnlyHint: true },
      ...(queryDef.viewUri !== undefined ? { viewUri: queryDef.viewUri } : {}),
      handler: async (input, context) => {
        try {
          const output = await session.query(name, input, context.signal);
          const text = output === undefined ? "null" : JSON.stringify(output);
          return {
            content: [{ type: "text", text }],
            ...(isRecord(output) ? { structuredContent: output } : {}),
          };
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  if (!session.readOnly) {
    for (const [name, operatorDef] of Object.entries(editor.operators ?? {})) {
      tools.push({
        name,
        description: operatorDef.description,
        inputSchema: toToolInputSchema(operatorDef.input),
        visibility: ["model", "app"],
        handler: async (input, context) => {
          try {
            const nextState = await session.apply(name, input, context.signal);
            const payload: Record<string, unknown> = {
              model: nextState.model,
              meta: nextState.meta,
            };
            return {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            };
          } catch (error) {
            return formatErrorResult(error);
          }
        },
      });
    }
  }

  tools.push({
    name: "session_state",
    description:
      "Read the current IPAB Open session model and session metadata.",
    inputSchema: emptyInputSchema,
    visibility: ["app"],
    annotations: { readOnlyHint: true },
    handler: () => {
      const current = session.state();
      const payload: Record<string, unknown> = {
        model: current.model,
        meta: current.meta,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    },
  });

  if (!session.readOnly) {
    tools.push({
      name: "save",
      description:
        "Confirm current edits as an immutable Checkpoint Bundle CID (and atomically CAS-write to the bound Swarm target URI when writable).",
      inputSchema: saveInputSchema,
      visibility: ["model", "app"],
      handler: async (input, context) => {
        try {
          const parsed = saveInputSchema.parse(input);
          const result = await session.save({
            ...(parsed.expectCid !== undefined
              ? { expectCid: parsed.expectCid }
              : {}),
            ...(context.signal ? { signal: context.signal } : {}),
          });
          const payload: Record<string, unknown> = { ...result };
          const text =
            result.status === "saved"
              ? result.uri
                ? `Saved to ${result.uri} at revision ${String(result.revision)}: ${result.bundleCid}`
                : `Checkpoint saved at revision ${String(result.revision)}: ${result.bundleCid}`
              : result.status === "unchanged"
                ? `No changes to save at revision ${String(result.revision)}: ${result.bundleCid}`
                : `Conflict saving to ${result.uri} (baseCid=${result.baseCid}, remoteCid=${result.remoteCid ?? "null"}, localCid=${result.localCid})`;
          return {
            isError: false,
            content: [{ type: "text", text }],
            structuredContent: payload,
          };
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  tools.push({
    name: "close",
    description:
      "Gracefully close the session and submit the last confirmed Checkpoint CID (or inputCid if never saved).",
    inputSchema: emptyInputSchema,
    visibility: ["app"],
    handler: async (_input, context) => {
      try {
        const outcome = await session.close(
          context.signal ? { signal: context.signal } : {},
        );
        const payload: Record<string, unknown> = { ...outcome };
        const text =
          outcome.status === "closed"
            ? `Session closed at revision ${String(outcome.revision)}: ${outcome.bundleCid}`
            : `Session ended with status: ${outcome.status}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: payload,
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  });

  tools.push({
    name: "session_suspend",
    description:
      "Internal host suspend hook: preserve dirty edits as a local draft if supported, then submit confirmedCid and close.",
    inputSchema: emptyInputSchema,
    visibility: ["app"],
    handler: async (_input, context) => {
      try {
        const outcome = await session.suspendAndClose(
          context.signal ? { signal: context.signal } : {},
        );
        const payload: Record<string, unknown> = { ...outcome };
        const text =
          outcome.status === "closed"
            ? `Session suspended and closed at revision ${String(outcome.revision)}: ${outcome.bundleCid}`
            : `Session ended with status: ${outcome.status}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: payload,
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  });

  if (session.pendingDraft !== null) {
    if (!session.readOnly) {
      tools.push({
        name: "restore_draft",
        description:
          "Restore the pending local draft into memory without advancing confirmedCid.",
        inputSchema: emptyInputSchema,
        visibility: ["app"],
        handler: async (_input, context) => {
          try {
            const restored = await session.restoreDraft(
              context.signal ? { signal: context.signal } : {},
            );
            const payload: Record<string, unknown> = {
              model: restored.model,
              meta: restored.meta,
            };
            return {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            };
          } catch (error) {
            return formatErrorResult(error);
          }
        },
      });
    }

    tools.push({
      name: "discard_draft",
      description: "Discard the pending local draft for this session.",
      inputSchema: emptyInputSchema,
      visibility: ["app"],
      handler: async (_input, context) => {
        try {
          const next = await session.discardDraft(
            context.signal ? { signal: context.signal } : {},
          );
          const payload: Record<string, unknown> = {
            model: next.model,
            meta: next.meta,
          };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          };
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    });
  }

  const layer1Definition: Layer1McpAppDefinition = {
    serverInfo: { name: editor.name, version: editor.version },
    views,
    tools,
  };

  return createLayer1McpAppServer(layer1Definition, options);
}
