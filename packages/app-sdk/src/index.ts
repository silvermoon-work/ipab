import { adaptLegacyAppContext, isLegacyAppContext } from "./legacy-adapter.js";
import {
  IPAB_SHUTDOWN_CODE_PATTERN,
  IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS,
  isShutdownCancelFrame,
  isShutdownRequestFrame,
  isShutdownRequestReason,
  isShutdownResponseFrame,
  sanitizeShutdownCode,
  sanitizeShutdownReason,
  type ShutdownCancelFrame,
  type ShutdownRequestFrame,
  type ShutdownResponseDecision,
  type ShutdownResponseFrame,
} from "./protocol.js";
import {
  IPAB_ABI_VERSION,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_CODE_MAX_CHARS,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  IpabAbiError,
  type DirEntry,
  type IpabAbiErrorCode,
  type IpabAppContext,
  type IpabChannel,
  type IpabOpenSessionExtension,
  type IpabRawBlockExtension,
  type IpabShutdownNegotiationExtension,
  type JsonRpcMessage,
  type OpenChannelOptions,
  type OutputContent,
  type ShutdownDecision,
  type ShutdownRequest,
  type ShutdownRequestHandler,
  type ShutdownRequestReason,
  type VfsNode,
} from "./types.js";

export {
  IPAB_ABI_VERSION,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_CODE_MAX_CHARS,
  IPAB_SHUTDOWN_CODE_PATTERN,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS,
  IpabAbiError,
  isShutdownCancelFrame,
  isShutdownRequestFrame,
  isShutdownRequestReason,
  isShutdownResponseFrame,
  sanitizeShutdownCode,
  sanitizeShutdownReason,
};

export type {
  DirEntry,
  IpabAbiErrorCode,
  IpabAppContext,
  IpabChannel,
  IpabOpenSessionExtension,
  IpabRawBlockExtension,
  IpabShutdownNegotiationExtension,
  JsonRpcMessage,
  OpenChannelOptions,
  OutputContent,
  ShutdownCancelFrame,
  ShutdownDecision,
  ShutdownRequest,
  ShutdownRequestFrame,
  ShutdownRequestHandler,
  ShutdownRequestReason,
  ShutdownResponseDecision,
  ShutdownResponseFrame,
  VfsNode,
};

declare global {
  var ipab: IpabAppContext | undefined;
}

function isValidAppContext(value: unknown): value is IpabAppContext {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const capabilities = candidate.capabilities;
  return (
    typeof candidate.abiVersion === "number" &&
    Number.isSafeInteger(candidate.abiVersion) &&
    candidate.abiVersion >= 0 &&
    typeof candidate.appCid === "string" &&
    candidate.appCid.length > 0 &&
    typeof capabilities === "object" &&
    capabilities !== null &&
    typeof (capabilities as { has?: unknown }).has === "function" &&
    typeof candidate.get === "function" &&
    typeof candidate.put === "function" &&
    typeof candidate.openChannel === "function"
  );
}

export function hasAppContext(): boolean {
  const raw: unknown = globalThis.ipab;
  return isValidAppContext(raw) || isLegacyAppContext(raw);
}

export function getAppContext(options?: {
  readonly minAbiVersion?: number;
}): IpabAppContext {
  const minAbiVersion = options?.minAbiVersion;
  if (
    minAbiVersion !== undefined &&
    (!Number.isSafeInteger(minAbiVersion) || minAbiVersion < 0)
  ) {
    throw new IpabAbiError(
      "OPERATION_FAILED",
      "minAbiVersion must be a non-negative safe integer.",
    );
  }

  const raw: unknown = globalThis.ipab;
  let context: IpabAppContext;
  if (isValidAppContext(raw)) {
    context = raw;
  } else if (isLegacyAppContext(raw)) {
    context = adaptLegacyAppContext(raw);
  } else {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      "IPAB app context is not available on globalThis.ipab.",
    );
  }

  if (context.abiVersion > IPAB_ABI_VERSION) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      `IPAB ABI version ${String(context.abiVersion)} is higher than supported version ${String(IPAB_ABI_VERSION)}.`,
    );
  }

  const requiredMin = minAbiVersion ?? 0;
  if (context.abiVersion < requiredMin) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      `IPAB ABI version ${String(context.abiVersion)} is below required minimum version ${String(requiredMin)}.`,
    );
  }

  return context;
}

export function hasOpenExtension(
  context: IpabAppContext,
): context is IpabAppContext & IpabOpenSessionExtension {
  if (!context.capabilities.has("open-session")) return false;
  const candidate = context as unknown as Record<string, unknown>;
  return (
    typeof candidate.beginOpenSession === "function" &&
    typeof candidate.cancelOpenSession === "function" &&
    typeof candidate.deriveBundle === "function" &&
    typeof candidate.submitBundleResult === "function"
  );
}

export function requireOpenExtension(
  context: IpabAppContext,
): IpabAppContext & IpabOpenSessionExtension {
  if (!hasOpenExtension(context)) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      "IPAB Open session extension is not available in this runtime.",
    );
  }
  return context;
}

export function hasRawBlockExtension(
  context: IpabAppContext,
): context is IpabAppContext & IpabRawBlockExtension {
  if (!context.capabilities.has("raw-block")) return false;
  const candidate = context as unknown as Record<string, unknown>;
  return typeof candidate.readBlock === "function";
}

export function requireRawBlockExtension(
  context: IpabAppContext,
): IpabAppContext & IpabRawBlockExtension {
  if (!hasRawBlockExtension(context)) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      "IPAB raw-block extension is not available in this runtime.",
    );
  }
  return context;
}

export function hasShutdownNegotiation(
  context: IpabAppContext,
): context is IpabAppContext & IpabShutdownNegotiationExtension {
  if (!context.capabilities.has(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY)) {
    return false;
  }
  const candidate =
    context as unknown as Partial<IpabShutdownNegotiationExtension>;
  return typeof candidate.onShutdownRequest === "function";
}

export function registerShutdownHandler(
  context: IpabAppContext,
  handler: ShutdownRequestHandler,
): () => void {
  if (!hasShutdownNegotiation(context)) {
    return () => {};
  }
  const unsubscribe = context.onShutdownRequest(handler);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
  };
}

async function cancelQuietly(
  target: { cancel(reason?: unknown): Promise<void> },
  reason?: unknown,
): Promise<void> {
  try {
    await target.cancel(reason);
  } catch {
    // Best-effort stream cancellation.
  }
}

export async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  options?: { readonly signal?: AbortSignal },
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new IpabAbiError(
      "OPERATION_FAILED",
      "maxBytes must be a non-negative safe integer.",
    );
  }

  const signal = options?.signal;
  if (signal?.aborted) {
    await cancelQuietly(stream, signal.reason);
    throw new IpabAbiError("OPERATION_ABORTED", "Stream read was aborted.", {
      cause: signal.reason,
    });
  }

  const reader = stream.getReader();
  let onAbort: (() => void) | undefined;
  let abortPromise: Promise<never> | undefined;

  if (signal) {
    abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(
          new IpabAbiError("OPERATION_ABORTED", "Stream read was aborted.", {
            cause: signal.reason,
          }),
        );
        void cancelQuietly(reader, signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const readResult = abortPromise
        ? await Promise.race([reader.read(), abortPromise])
        : await reader.read();

      if (readResult.done) break;

      const chunk: unknown = readResult.value;
      if (!(chunk instanceof Uint8Array)) {
        await cancelQuietly(reader);
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Stream yielded a non-Uint8Array chunk.",
        );
      }

      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await cancelQuietly(reader);
        throw new IpabAbiError(
          "OPERATION_FAILED",
          `Stream exceeded maximum size of ${String(maxBytes)} bytes.`,
        );
      }

      if (chunk.byteLength > 0) {
        chunks.push(chunk);
      }
    }

    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0]!;

    const result = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock();
  }
}
