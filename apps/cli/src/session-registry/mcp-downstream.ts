import { IpabAbiError } from "@ipab/app-protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ErrorCode,
  McpError,
  type CallToolResult,
  type ClientCapabilities,
  type JSONRPCMessage,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { KernelChannelEndpoint } from "../ipc.js";
import {
  SessionRegistryError,
  isRecord,
  type AppToolInlineSummary,
  type AppToolSpec,
  type DownstreamMcpClient,
  type SessionMode,
} from "./types.js";

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isValidJsonRpcMessage(value: unknown): value is JSONRPCMessage {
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

export function wrapMcpClient(client: Client): DownstreamMcpClient {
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

export function extractToolVisibility(tool: Tool): readonly string[] {
  if (isRecord(tool._meta) && isRecord(tool._meta.ui)) {
    const raw = tool._meta.ui.visibility;
    if (Array.isArray(raw)) {
      const strings = raw.filter((v): v is string => typeof v === "string");
      if (strings.length > 0) return strings;
    }
  }
  return ["model", "app"];
}

export function toAppToolSpec(tool: Tool): AppToolSpec {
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

export function extractToolResourceUri(tool: Tool): string | null {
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

export function validateOfflineViewMeta(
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

export function inferReadOnly(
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
    (tool) =>
      tool.name === "save" ||
      tool.name === "checkpoint" ||
      tool.name === "finish",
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
