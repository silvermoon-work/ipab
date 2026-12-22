import type { AppEnv, KernelEndpoint } from "./contracts.js";
import { AppProtocolError } from "./errors.js";
import {
  KERNEL_ENDPOINT_ENV,
  MAX_ARGV_BYTES,
  MAX_ARGV_ITEMS,
  MAX_ARGV_JSON_BYTES,
} from "./limits.js";
import { hasLoneSurrogate } from "./strict-json.js";

const textEncoder = new TextEncoder();

export function readKernelEndpoint(env: AppEnv): KernelEndpoint {
  const input: unknown = env;
  if (typeof input !== "object" || input === null) {
    throw new AppProtocolError("MISSING_ENDPOINT");
  }
  const raw: unknown = (input as Record<string, unknown>)[KERNEL_ENDPOINT_ENV];
  if (raw === undefined) {
    throw new AppProtocolError("MISSING_ENDPOINT");
  }
  if (
    typeof raw !== "string" ||
    raw.trim().length === 0 ||
    raw.includes("\0") ||
    hasLoneSurrogate(raw)
  ) {
    throw new AppProtocolError("INVALID_ENDPOINT");
  }
  return raw;
}

export function validateArgv(argv: readonly string[]): void {
  const input: unknown = argv;
  if (!Array.isArray(input)) {
    throw new AppProtocolError("INVALID_ARGV");
  }
  if (input.length > MAX_ARGV_ITEMS) {
    throw new AppProtocolError("ARGV_TOO_MANY");
  }

  const items: string[] = [];
  for (let i = 0; i < input.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(input, i)) {
      throw new AppProtocolError("INVALID_ARGV");
    }
    const item: unknown = input[i];
    if (
      typeof item !== "string" ||
      item.includes("\0") ||
      hasLoneSurrogate(item)
    ) {
      throw new AppProtocolError("INVALID_ARGV");
    }
    items.push(item);
  }

  let totalBytes = 0;
  for (const item of items) {
    totalBytes += textEncoder.encode(item).byteLength;
    if (totalBytes > MAX_ARGV_BYTES) {
      throw new AppProtocolError("ARGV_TOO_LARGE");
    }
  }

  const jsonBytes = textEncoder.encode(JSON.stringify(items)).byteLength;
  if (jsonBytes > MAX_ARGV_JSON_BYTES) {
    throw new AppProtocolError("ARGV_JSON_TOO_LARGE");
  }
}
