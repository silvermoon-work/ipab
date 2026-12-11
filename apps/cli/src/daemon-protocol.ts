export interface DaemonErrorPayload {
  code: string;
  message: string;
  exitCode: number;
  phase: string;
  details?: Record<string, unknown>;
}

export type DaemonNdjsonFrame =
  | { type: "diagnostic"; text: string; progress?: boolean }
  | { type: "result"; data: unknown }
  | ({ type: "error" } & DaemonErrorPayload);

export interface EncodedBytes {
  __ipabBytes: string;
}

export function encodeIpcValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return {
      __ipabBytes: Buffer.from(
        value.buffer,
        value.byteOffset,
        value.byteLength,
      ).toString("base64"),
    } satisfies EncodedBytes;
  }
  if (Array.isArray(value)) {
    return value.map((item) => encodeIpcValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = encodeIpcValue(v);
    }
    return out;
  }
  return value;
}

export function decodeIpcValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => decodeIpcValue(item));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.length === 1 &&
      keys[0] === "__ipabBytes" &&
      typeof record.__ipabBytes === "string"
    ) {
      return new Uint8Array(Buffer.from(record.__ipabBytes, "base64"));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      out[k] = decodeIpcValue(v);
    }
    return out;
  }
  return value;
}
