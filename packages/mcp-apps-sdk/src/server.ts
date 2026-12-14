import {
  getAppContext,
  IpabAbiError,
  registerShutdownHandler,
  type OpenChannelOptions,
} from "@ipab/app-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createAppAssetReader,
  normalizeAssetPath,
  normalizeAssetRoot,
} from "./assets.js";
import { createIpabChannelTransport } from "./transport.js";
import {
  DEFAULT_MCP_APP_ASSET_ROOT,
  IPAB_MCP_CHANNEL_NAME,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  type CreateMcpAppServerOptions,
  type McpAppCsp,
  type McpAppDefinition,
  type McpAppToolBinding,
  type McpAppViewDefinition,
  type McpAppViewRenderContext,
  type McpAppVisibility,
  type NormalizedMcpAppCsp,
  type RunningMcpApp,
  type StartMcpAppOptions,
} from "./types.js";

const DEFAULT_VISIBILITY: readonly McpAppVisibility[] = Object.freeze([
  "model",
  "app",
]);

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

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

function normalizeVisibility(
  toolName: string,
  visibility?: readonly McpAppVisibility[],
): readonly McpAppVisibility[] {
  if (visibility === undefined) {
    return DEFAULT_VISIBILITY;
  }
  if (visibility.length === 0) {
    throw new Error(
      `MCP App tool "${toolName}" visibility must be a non-empty subset of ["model", "app"]`,
    );
  }
  const normalized: McpAppVisibility[] = [];
  for (const entry of visibility) {
    const value: unknown = entry;
    if (value !== "model" && value !== "app") {
      throw new Error(
        `MCP App tool "${toolName}" has invalid visibility value "${String(value)}"`,
      );
    }
    if (!normalized.includes(value)) {
      normalized.push(value);
    }
  }
  return Object.freeze(normalized);
}

export function normalizeCsp(csp?: McpAppCsp): NormalizedMcpAppCsp {
  return Object.freeze({
    connectDomains: dedupeDomains(csp?.connectDomains),
    resourceDomains: dedupeDomains(csp?.resourceDomains),
    frameDomains: dedupeDomains(csp?.frameDomains),
    baseUriDomains: dedupeDomains(csp?.baseUriDomains),
  });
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

function resolveViewAssetConfig(
  view: McpAppViewDefinition,
  normalizedAppAssetRoot: string | undefined,
): {
  readonly normalizedViewAssetRoot: string | undefined;
  readonly effectiveAssetRoot: string | undefined;
  readonly normalizedAssetEntry: string | undefined;
} {
  const normalizedViewAssetRoot =
    view.assetRoot !== undefined
      ? normalizeAssetRoot(view.assetRoot)
      : undefined;
  const effectiveAssetRoot = normalizedViewAssetRoot ?? normalizedAppAssetRoot;
  const normalizedAssetEntry =
    view.assetEntry !== undefined
      ? normalizeAssetPath(view.assetEntry)
      : undefined;

  if (view.renderHtml === undefined && normalizedAssetEntry === undefined) {
    throw new Error(
      `MCP App view "${view.name}" must specify either "renderHtml" or "assetEntry".`,
    );
  }

  if (
    normalizedAssetEntry !== undefined &&
    effectiveAssetRoot !== undefined &&
    normalizedAssetEntry.startsWith("resources/") &&
    !normalizedAssetEntry.startsWith(`${effectiveAssetRoot}/`)
  ) {
    throw new Error(
      `MCP App view "${view.name}" assetEntry "${normalizedAssetEntry}" must be inside assetRoot "${effectiveAssetRoot}/".`,
    );
  }

  return {
    normalizedViewAssetRoot,
    effectiveAssetRoot,
    normalizedAssetEntry,
  };
}

export function defineMcpApp(definition: McpAppDefinition): McpAppDefinition {
  if (!definition.serverInfo.name.trim()) {
    throw new Error("MCP App serverInfo.name must not be empty");
  }
  if (!definition.serverInfo.version.trim()) {
    throw new Error("MCP App serverInfo.version must not be empty");
  }

  const normalizedAppAssetRoot =
    definition.assetRoot !== undefined
      ? normalizeAssetRoot(definition.assetRoot)
      : undefined;

  const viewNames = new Set<string>();
  const viewUris = new Set<string>();
  const frozenViews: McpAppViewDefinition[] = [];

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
    const { normalizedViewAssetRoot, normalizedAssetEntry } =
      resolveViewAssetConfig(view, normalizedAppAssetRoot);
    frozenViews.push(
      Object.freeze({
        ...view,
        ...(normalizedViewAssetRoot !== undefined
          ? { assetRoot: normalizedViewAssetRoot }
          : {}),
        ...(normalizedAssetEntry !== undefined
          ? { assetEntry: normalizedAssetEntry }
          : {}),
        ...(view.csp ? { csp: normalizeCsp(view.csp) } : {}),
        ...(view.permissions
          ? { permissions: Object.freeze({ ...view.permissions }) }
          : {}),
      }),
    );
  }

  const toolNames = new Set<string>();
  const frozenTools: McpAppToolBinding[] = [];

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
    const visibility = normalizeVisibility(tool.name, tool.visibility);
    toolNames.add(tool.name);
    frozenTools.push(
      Object.freeze({
        ...tool,
        visibility,
        ...(tool.annotations
          ? { annotations: Object.freeze({ ...tool.annotations }) }
          : {}),
      }),
    );
  }

  return Object.freeze({
    serverInfo: Object.freeze({ ...definition.serverInfo }),
    ...(normalizedAppAssetRoot !== undefined
      ? { assetRoot: normalizedAppAssetRoot }
      : {}),
    views: Object.freeze(frozenViews),
    tools: Object.freeze(frozenTools),
    ...(definition.resources ? { resources: definition.resources } : {}),
  });
}

function buildToolMeta(tool: McpAppToolBinding): Record<string, unknown> {
  const visibility = tool.visibility
    ? [...tool.visibility]
    : [...DEFAULT_VISIBILITY];
  const uiMeta: Record<string, unknown> = {
    visibility,
    ...(tool.viewUri !== undefined ? { resourceUri: tool.viewUri } : {}),
  };
  return {
    ui: uiMeta,
    ...(tool.viewUri !== undefined ? { "ui/resourceUri": tool.viewUri } : {}),
  };
}

export function createMcpAppServer(
  definition: McpAppDefinition,
  options: CreateMcpAppServerOptions = {},
): McpServer {
  const server = new McpServer(definition.serverInfo);
  const normalizedAppAssetRoot =
    definition.assetRoot !== undefined
      ? normalizeAssetRoot(definition.assetRoot)
      : undefined;

  for (const view of definition.views) {
    const csp = normalizeCsp(view.csp);
    const { effectiveAssetRoot, normalizedAssetEntry } = resolveViewAssetConfig(
      view,
      normalizedAppAssetRoot,
    );
    const uiMeta: Record<string, unknown> = {
      csp,
      ...(view.prefersBorder !== undefined
        ? { prefersBorder: view.prefersBorder }
        : {}),
      ...(view.domain !== undefined ? { domain: view.domain } : {}),
      ...(view.permissions !== undefined
        ? { permissions: { ...view.permissions } }
        : {}),
      ...(effectiveAssetRoot !== undefined
        ? { assetRoot: effectiveAssetRoot }
        : {}),
      ...(normalizedAssetEntry !== undefined
        ? { assetEntry: normalizedAssetEntry }
        : {}),
    };
    const listUiMeta: Record<string, unknown> = {
      ...(effectiveAssetRoot !== undefined
        ? { assetRoot: effectiveAssetRoot }
        : {}),
      ...(normalizedAssetEntry !== undefined
        ? { assetEntry: normalizedAssetEntry }
        : {}),
    };
    const hasListUiMeta = Object.keys(listUiMeta).length > 0;

    server.registerResource(
      view.name,
      view.resourceUri,
      {
        mimeType: MCP_APPS_MIME_TYPE,
        ...(view.description !== undefined
          ? { description: view.description }
          : {}),
        ...(hasListUiMeta ? { _meta: { ui: listUiMeta } } : {}),
      },
      async (_uri, extra) => {
        let html: string;
        if (view.renderHtml !== undefined) {
          const renderContext: McpAppViewRenderContext = {
            ...(options.readAppAsset
              ? { readAppAsset: options.readAppAsset }
              : {}),
            signal: extra.signal,
          };
          html = await view.renderHtml(renderContext);
        } else {
          const assetEntry = normalizedAssetEntry!;
          const bundleAssetPath = assetEntry.startsWith("resources/")
            ? assetEntry
            : `${effectiveAssetRoot ?? DEFAULT_MCP_APP_ASSET_ROOT}/${assetEntry}`;
          if (!options.readAppAsset) {
            throw new Error(
              `App asset reader is required to render view "${view.name}" from assetEntry "${bundleAssetPath}".`,
            );
          }
          const bytes = await options.readAppAsset(bundleAssetPath, {
            signal: extra.signal,
          });
          html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
        return {
          contents: [
            {
              uri: view.resourceUri,
              mimeType: MCP_APPS_MIME_TYPE,
              text: html,
              _meta: {
                ui: uiMeta,
              },
            },
          ],
        };
      },
    );
  }

  for (const tool of definition.tools) {
    const _meta = buildToolMeta(tool);
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        _meta,
      },
      async (input, extra) => {
        const result = await tool.handler(input, { signal: extra.signal });
        return result;
      },
    );
  }

  definition.resources?.(
    server,
    options.readAppAsset ? { readAppAsset: options.readAppAsset } : {},
  );
  return server;
}

export async function startMcpApp(
  options: StartMcpAppOptions,
): Promise<RunningMcpApp> {
  const context = options.context ?? getAppContext({ minAbiVersion: 1 });

  if (context.abiVersion < 1) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      `IPAB ABI version ${String(context.abiVersion)} is below required minimum version 1 for MCP Apps.`,
    );
  }

  if (!context.capabilities.has("channels")) {
    throw new IpabAbiError(
      "CHANNEL_UNSUPPORTED",
      'IPAB runtime does not support the "channels" capability required for MCP Apps.',
    );
  }

  const signal = options.signal;
  if (signal?.aborted) {
    throw new IpabAbiError(
      "OPERATION_ABORTED",
      "MCP App startup was aborted.",
      { cause: signal.reason },
    );
  }

  const openOptions: OpenChannelOptions = {
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    ...(signal !== undefined ? { signal } : {}),
  };

  const channel = await context.openChannel(IPAB_MCP_CHANNEL_NAME, openOptions);
  const readAppAsset = createAppAssetReader(
    context,
    options.maxAssetBytes !== undefined
      ? { maxBytes: options.maxAssetBytes }
      : undefined,
  );
  const server = createMcpAppServer(options.mcpApp, { readAppAsset });
  const transport = createIpabChannelTransport(channel);

  async function cleanupStartup(reason: string): Promise<void> {
    await Promise.allSettled([
      server.close(),
      channel.closed ? Promise.resolve() : channel.close(reason),
    ]);
  }

  if (signal?.aborted) {
    await cleanupStartup("startup-aborted");
    throw new IpabAbiError(
      "OPERATION_ABORTED",
      "MCP App startup was aborted before transport connect.",
      { cause: signal.reason },
    );
  }

  let onAbort: (() => void) | undefined;
  try {
    const connectPromise = server.connect(transport);
    if (signal) {
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(
            new IpabAbiError(
              "OPERATION_ABORTED",
              "MCP App startup was aborted while connecting transport.",
              { cause: signal.reason },
            ),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      await Promise.race([connectPromise, abortPromise]);
    } else {
      await connectPromise;
    }
  } catch (error) {
    await cleanupStartup("startup-failed");
    throw error;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  let closePromise: Promise<void> | undefined;
  let unsubChannelClose: (() => void) | undefined;
  let unsubShutdown: (() => void) | undefined;

  function disposeShutdown(): void {
    const dispose = unsubShutdown;
    unsubShutdown = undefined;
    dispose?.();
  }

  function close(reason?: string): Promise<void> {
    if (closePromise) {
      return closePromise;
    }
    const unsub = unsubChannelClose;
    unsubChannelClose = undefined;
    unsub?.();

    closePromise = (async () => {
      try {
        await Promise.allSettled([server.close()]);
        if (!channel.closed) {
          await Promise.allSettled([channel.close(reason)]);
        }
      } finally {
        disposeShutdown();
        resolveClosed();
      }
    })();

    return closePromise;
  }

  try {
    unsubShutdown = registerShutdownHandler(context, async (request) => {
      let customReason: string | undefined;
      let customCode: string | undefined;
      let customFinalize: (() => Promise<void> | void) | undefined;

      if (options.onShutdownRequest) {
        const decision = await options.onShutdownRequest(request);
        if (decision !== undefined) {
          if (!decision.accepted) {
            return decision;
          }
          customReason = decision.reason;
          customCode = decision.code;
          customFinalize = decision.finalize;
        }
      }

      return {
        accepted: true,
        ...(customReason !== undefined ? { reason: customReason } : {}),
        code: customCode ?? "CLEAN_CLOSE",
        finalize: async () => {
          if (isAborted(request.signal)) return;
          await customFinalize?.();
          if (isAborted(request.signal)) return;
          await close("shutdown_negotiation");
        },
      };
    });

    unsubChannelClose = channel.onClose(() => {
      void close();
    });
  } catch (error) {
    disposeShutdown();
    await cleanupStartup("startup-failed");
    throw error;
  }

  if (channel.closed) {
    void close();
  }

  return {
    channel,
    server,
    closed,
    close,
  };
}
