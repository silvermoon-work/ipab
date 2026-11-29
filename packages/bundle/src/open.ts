import { CID } from "multiformats/cid";

/** Endpoint discovery only; readiness does not imply browser hydration. */
export interface OpenDescriptor {
  readonly version: 1;
  readonly appCid: string;
  readonly bundleCid: string;
  readonly interfaces: {
    readonly mcp?: {
      readonly transport: "streamable-http";
      readonly url: string;
    };
    readonly web?: { readonly url: string };
  };
}

function record(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Open Descriptor requires an object");
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !keys.includes(key)))
    throw new Error("Unknown Open Descriptor field");
  return result;
}

function cid(value: unknown): string {
  if (typeof value !== "string" || value.length > 256)
    throw new Error("Open Descriptor requires a CID");
  CID.parse(value);
  return value;
}

function url(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096)
    throw new Error("Open Descriptor requires an HTTP URL");
  const parsed = new URL(value);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  )
    throw new Error("Open Descriptor requires a credential-free HTTP URL");
  return parsed.href;
}

/** Portable protocol validation, with no dependency on the optional Open SDK. */
export function parseOpenDescriptor(value: unknown): OpenDescriptor {
  const descriptor = record(value, [
    "version",
    "appCid",
    "bundleCid",
    "interfaces",
  ]);
  if (descriptor.version !== 1)
    throw new Error("Unsupported Open Descriptor version");
  const interfaces = record(descriptor.interfaces, ["mcp", "web"]);
  if (!interfaces.mcp && !interfaces.web)
    throw new Error("Open Descriptor requires at least one interface");
  const mcp =
    interfaces.mcp === undefined
      ? undefined
      : record(interfaces.mcp, ["transport", "url"]);
  if (mcp && mcp.transport !== "streamable-http")
    throw new Error("Unsupported Open MCP transport");
  const web =
    interfaces.web === undefined ? undefined : record(interfaces.web, ["url"]);
  return {
    version: 1,
    appCid: cid(descriptor.appCid),
    bundleCid: cid(descriptor.bundleCid),
    interfaces: {
      ...(mcp
        ? { mcp: { transport: "streamable-http" as const, url: url(mcp.url) } }
        : {}),
      ...(web ? { web: { url: url(web.url) } } : {}),
    },
  };
}
