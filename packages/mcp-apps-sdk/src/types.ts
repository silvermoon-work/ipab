import type { IpabAppContext, IpabChannel } from "@ipab/app-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;
export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;
export const MCP_APPS_MIME_TYPE = "text/html;profile=mcp-app" as const;
export const IPAB_MCP_CHANNEL_NAME = "ipab.mcp" as const;
export const DEFAULT_MCP_APP_ASSET_ROOT = "resources/mcp" as const;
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

export type McpAppPermissions = Readonly<Record<string, unknown>>;

export type ReadAppAsset = (
  path: string,
  options?: { readonly signal?: AbortSignal },
) => Promise<Uint8Array>;

export interface McpAppViewRenderContext {
  readonly readAppAsset?: ReadAppAsset;
  readonly signal?: AbortSignal;
}

export interface McpAppViewDefinition {
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  readonly assetRoot?: string;
  readonly assetEntry?: string;
  readonly csp?: McpAppCsp;
  readonly prefersBorder?: boolean;
  readonly domain?: string;
  readonly permissions?: McpAppPermissions;
  readonly renderHtml?: (
    context: McpAppViewRenderContext,
  ) => string | Promise<string>;
}

export interface McpAppToolResult {
  readonly content: CallToolResult["content"];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly _meta?: Record<string, unknown>;
}

export interface McpAppToolContext {
  readonly signal?: AbortSignal;
}

export interface McpAppToolBinding {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema?: z.ZodType;
  readonly visibility?: readonly McpAppVisibility[];
  readonly viewUri?: `ui://${string}`;
  readonly annotations?: ToolAnnotations;
  readonly handler: (
    input: unknown,
    context: McpAppToolContext,
  ) => Promise<McpAppToolResult> | McpAppToolResult;
}

export interface McpAppResourceRegistrationContext {
  readonly readAppAsset?: ReadAppAsset;
}

export interface McpAppDefinition {
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly assetRoot?: string;
  readonly views: readonly McpAppViewDefinition[];
  readonly tools: readonly McpAppToolBinding[];
  readonly resources?: (
    server: McpServer,
    context: McpAppResourceRegistrationContext,
  ) => void;
}

export interface CreateMcpAppServerOptions {
  readonly readAppAsset?: ReadAppAsset;
}

export interface StartMcpAppOptions {
  readonly context?: IpabAppContext;
  readonly mcpApp: McpAppDefinition;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly maxAssetBytes?: number;
  readonly signal?: AbortSignal;
}

export interface RunningMcpApp {
  readonly channel: IpabChannel;
  readonly server: McpServer;
  readonly closed: Promise<void>;
  close(reason?: string): Promise<void>;
}
