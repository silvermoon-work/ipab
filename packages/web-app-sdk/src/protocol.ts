export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const MAX_BYTES = 64 * 1024;
export const MAX_NODES = 4096;
export const MAX_DEPTH = 16;
export const MAX_METHOD_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_METHOD_RESPONSE_NODES = 65_536;

export interface JsonLimits {
  readonly maxBytes?: number;
  readonly maxNodes?: number;
  readonly maxDepth?: number;
}

export class PayloadLimitError extends Error {
  readonly kind: "bytes" | "nodes" | "depth";

  constructor(kind: "bytes" | "nodes" | "depth", message: string) {
    super(message);
    this.name = "PayloadLimitError";
    this.kind = kind;
  }
}

export function json(value: unknown, limits: JsonLimits = {}): JsonValue {
  const maxBytes = limits.maxBytes ?? MAX_BYTES;
  const maxNodes = limits.maxNodes ?? MAX_NODES;
  const maxDepth = limits.maxDepth ?? MAX_DEPTH;
  let nodes = 0;
  function visit(input: unknown, depth: number): asserts input is JsonValue {
    if (++nodes > maxNodes)
      throw new PayloadLimitError("nodes", "JSON limit exceeded");
    if (depth > maxDepth)
      throw new PayloadLimitError("depth", "JSON limit exceeded");
    if (
      input === null ||
      typeof input === "boolean" ||
      typeof input === "string"
    )
      return;
    if (typeof input === "number" && Number.isFinite(input)) return;
    if (typeof input !== "object") throw new Error("Expected plain JSON");
    if (Object.getOwnPropertySymbols(input).length)
      throw new Error("Unsafe JSON property");
    if (Array.isArray(input)) {
      if (Object.getPrototypeOf(input) !== Array.prototype)
        throw new Error("Expected plain JSON array");
      const descriptors = Object.getOwnPropertyDescriptors(input);
      for (const key of Object.keys(descriptors)) {
        if (key === "length") continue;
        const descriptor = descriptors[key]!;
        if (!/^(0|[1-9][0-9]*)$/.test(key) || !("value" in descriptor))
          throw new Error("Unsafe JSON property");
      }
      for (let index = 0; index < input.length; ++index)
        visit(input[index], depth + 1);
      return;
    }
    if (Object.getPrototypeOf(input) !== Object.prototype)
      throw new Error("Expected plain JSON object");
    for (const [key, descriptor] of Object.entries(
      Object.getOwnPropertyDescriptors(input),
    )) {
      if (
        key === "__proto__" ||
        key === "constructor" ||
        key === "prototype" ||
        !("value" in descriptor)
      )
        throw new Error("Unsafe JSON property");
      visit(descriptor.value, depth + 1);
    }
  }
  visit(value, 0);
  if (new TextEncoder().encode(JSON.stringify(value)).length > maxBytes)
    throw new PayloadLimitError("bytes", "JSON byte limit exceeded");
  return value;
}

export function object(
  value: unknown,
  limits?: JsonLimits,
): Record<string, JsonValue> {
  const parsed = json(value, limits);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Expected object");
  return parsed;
}

export function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; ++index) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function safeResourceDownloadPath(value: string): string {
  if (
    !value.startsWith("/resources/") ||
    value.length <= "/resources/".length ||
    value.length > 2048 ||
    value.includes("\\") ||
    hasControlChar(value)
  ) {
    throw new Error("Invalid resource download path");
  }
  const queryIndex = value.indexOf("?");
  const pathname = queryIndex >= 0 ? value.slice(0, queryIndex) : value;
  const relative = pathname.slice("/resources/".length);
  if (!relative) throw new Error("Invalid resource download path");
  for (const segment of relative.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error("Invalid resource download path");
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      hasControlChar(decoded)
    ) {
      throw new Error("Invalid resource download path");
    }
  }
  return value;
}

export function name(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(value)
  )
    throw new Error("Invalid name");
  return value;
}

export interface BackendEvent {
  name: string;
  data: JsonValue;
}

export function errorReply(id: string, code: string) {
  return { type: "error", id, error: { code, message: code } };
}
