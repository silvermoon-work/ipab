import type { Payload } from "@ipab/host-client";

/**
 * Kernel App Contract v0.3 JSON-RPC payload ceiling: 64 KiB UTF-8 bytes,
 * base64url encoded without trailing newline framing.
 */
export const MAX_ABI_UTF8_BYTES = 65_536;

export class McpBridgeError extends Error {
  readonly code: string;
  readonly rpcCode: number | undefined;

  constructor(code: string, message: string, rpcCode?: number) {
    super(message);
    this.name = "McpBridgeError";
    this.code = code;
    this.rpcCode = rpcCode;
  }
}

export interface JsonRpcResponse {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export function encodeJsonRpcToPayload(
  message: Record<string, unknown>,
): Payload {
  const serialized = JSON.stringify(message);
  const utf8 = Buffer.from(serialized, "utf8");
  if (utf8.byteLength > MAX_ABI_UTF8_BYTES) {
    throw new McpBridgeError(
      "MESSAGE_TOO_LARGE",
      `JSON-RPC payload size ${String(utf8.byteLength)} exceeds the ${String(MAX_ABI_UTF8_BYTES)}-byte ABI limit.`,
    );
  }
  return {
    data: utf8.toString("base64url"),
  };
}

export function decodePayloadToJsonRpc(payload: unknown): JsonRpcResponse {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("data" in payload) ||
    typeof (payload as { data?: unknown }).data !== "string"
  ) {
    throw new McpBridgeError(
      "DOWNSTREAM_PROTOCOL_ERROR",
      "Downstream app returned an invalid ABI payload envelope.",
    );
  }
  const rawData = (payload as { data: string }).data;
  // Normalize standard base64 (+, /, =) to base64url so both encodings decode cleanly.
  const normalized = rawData
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
  const utf8 = Buffer.from(normalized, "base64url");
  if (utf8.byteLength > MAX_ABI_UTF8_BYTES) {
    throw new McpBridgeError(
      "MESSAGE_TOO_LARGE",
      `Downstream JSON-RPC payload size ${String(utf8.byteLength)} exceeds the ${String(MAX_ABI_UTF8_BYTES)}-byte ABI limit.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8.toString("utf8"));
  } catch {
    throw new McpBridgeError(
      "DOWNSTREAM_PROTOCOL_ERROR",
      "Downstream app payload is not valid UTF-8 JSON.",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new McpBridgeError(
      "DOWNSTREAM_PROTOCOL_ERROR",
      "Downstream app payload must be a JSON-RPC object.",
    );
  }
  return parsed;
}
