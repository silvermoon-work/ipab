import {
  IPAB_ABI_VERSION,
  IPAB_BACKGROUND_RETENTION_CAPABILITY,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_RETENTION_MIN_TTL_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
  type DirEntry,
  type IpabAppContext,
  type IpabBackgroundRetentionExtension,
  type IpabChannel,
  type IpabOpenSessionExtension,
  type IpabRawBlockExtension,
  type IpabShutdownNegotiationExtension,
  type JsonRpcMessage,
  type OpenChannelOptions,
  type OutputContent,
  type SessionBackgroundRetention,
  type SetBackgroundRetentionParams,
  type ShutdownDecision,
  type ShutdownRequest,
  type ShutdownRequestHandler,
  type VfsNode,
} from "@ipab/app-protocol";
import {
  IPAB_CHANNEL_MAX_IN_FLIGHT,
  IPAB_CHANNEL_PRE_LISTENER_BUFFER,
  isChannelCloseFrame,
  isChannelMessageFrame,
  isIpabAbiErrorCode,
  isRetentionResponseFrame,
  isRpcReplyFrame,
  isRpcRequestFrame,
  isShutdownCancelFrame,
  isShutdownRequestFrame,
  isValidChannelName,
  isValidRetentionReason,
  sanitizeShutdownCode,
  sanitizeShutdownReason,
  validateChannelPayload,
  type ChannelCloseFrame,
  type ChannelMessageFrame,
  type RetentionReleaseFrame,
  type RetentionResponseFrame,
  type RetentionSetFrame,
  type RpcReplyFrame,
  type RpcRequestFrame,
  type ShutdownCancelFrame,
  type ShutdownRequestFrame,
  type ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import { HostError } from "./host-error.js";
import { CHUNK_BYTES, relativePath } from "./space-path.js";
import {
  beginShutdownSpan,
  endShutdownSpan,
  recordShutdownTrace,
} from "./shutdown-trace.js";

import type {
  BundleInspection,
  OpenPendingDraftDescriptor,
  OpenSessionReport,
  OpenTargetDescriptor,
  SaveOpenDraftResult,
  SaveOpenTargetResult,
} from "./context-types.js";
export type {
  BundleInspection,
  OpenPendingDraftDescriptor,
  OpenSessionReport,
  OpenTargetDescriptor,
  SaveOpenDraftResult,
  SaveOpenTargetResult,
  SessionBackgroundRetention,
  SessionRetentionOwner,
  SetBackgroundRetentionParams,
} from "./context-types.js";

const MAX_HOST_RETENTION_TTL_MS = 604_800_000;

export interface SystemConsoleContext {
  query(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  refresh(
    this: void,
    request?: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  closePreview(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  closeCommit(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  setSessionNote(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  embedOpen(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  embedDetach(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  embedRpc(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  embedEvents(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface AppContext
  extends
    IpabAppContext,
    IpabOpenSessionExtension,
    IpabRawBlockExtension,
    IpabShutdownNegotiationExtension,
    IpabBackgroundRetentionExtension {
  systemConsole?: SystemConsoleContext;
  reportOpenSession?(
    this: void,
    report: OpenSessionReport,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  getOpenTarget?(
    this: void,
    options?: { readonly signal?: AbortSignal },
  ): Promise<OpenTargetDescriptor | null>;
  saveOpenTarget?(
    this: void,
    params: { readonly cid: string; readonly expectCid: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<SaveOpenTargetResult>;
  saveOpenDraft?(
    this: void,
    params: {
      readonly baseCid: string;
      readonly draftCid: string;
      readonly revision: number;
    },
    options?: { readonly signal?: AbortSignal },
  ): Promise<SaveOpenDraftResult>;
  getOpenDraft?(
    this: void,
    options?: { readonly signal?: AbortSignal },
  ): Promise<OpenPendingDraftDescriptor | null>;
  clearOpenDraft?(
    this: void,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  /** Opt into explicit Bundle results; exiting without submission cancels the session. */
  beginOpenSession(
    inputCid: string,
    options?: { signal?: AbortSignal; supportedTypes?: readonly string[] },
  ): Promise<void>;
  cancelOpenSession(options?: { signal?: AbortSignal }): Promise<void>;
  /** Retained until execution ends; unchanged files retain their exact UnixFS CIDs. */
  deriveBundle(
    inputCid: string,
    replacements: Readonly<Record<string, Uint8Array>>,
    options?: {
      signal?: AbortSignal;
      previewPath?: string;
      removals?: readonly string[];
    },
  ): Promise<string>;
  /** Select an existing valid Bundle; only a successful process exit commits it. */
  submitBundleResult(
    cid: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  inspectBundle(
    reference: string,
    options?: { signal?: AbortSignal; swarm?: string },
  ): Promise<BundleInspection>;
  readBlock(
    cid: string,
    options?: { signal?: AbortSignal; maxBytes?: number },
  ): Promise<Uint8Array>;
  readFile(
    rootCid: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
  output: {
    writeFile(
      path: string,
      stream: ReadableStream<Uint8Array>,
      options?: { signal?: AbortSignal },
    ): Promise<string>;
    link(
      path: string,
      unixfsCid: string,
      options?: { signal?: AbortSignal },
    ): Promise<void>;
  };
}
export type Request = RpcRequestFrame;
export type Reply = RpcReplyFrame;
export interface Port {
  send(
    frame:
      | Request
      | Reply
      | ChannelMessageFrame
      | ChannelCloseFrame
      | ShutdownResponseFrame
      | RetentionSetFrame
      | RetentionReleaseFrame,
    callback: (error: Error | null) => void,
  ): void;
  on(event: "message", listener: (frame: unknown) => void): void;
  on(event: "disconnect", listener: () => void): void;
  off(event: "message", listener: (frame: unknown) => void): void;
  off(event: "disconnect", listener: () => void): void;
  ref?(): void;
  unref?(): void;
}
export function requestFrame(value: unknown): value is Request {
  return isRpcRequestFrame(value);
}

function toAbiError(error: unknown, signal?: AbortSignal): IpabAbiError {
  if (signal?.aborted) {
    if (error instanceof IpabAbiError && error.code === "OPERATION_ABORTED") {
      return error;
    }
    return new IpabAbiError(
      "OPERATION_ABORTED",
      error instanceof Error ? error.message : "Operation aborted.",
      { cause: error },
    );
  }
  if (error instanceof IpabAbiError) return error;
  if (error instanceof HostError && isIpabAbiErrorCode(error.code)) {
    return new IpabAbiError(error.code, error.message, { cause: error });
  }
  if (error instanceof Error && error.name === "AbortError") {
    return new IpabAbiError("OPERATION_ABORTED", error.message, {
      cause: error,
    });
  }
  return new IpabAbiError(
    "OPERATION_FAILED",
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

function isPlainCidLink(value: unknown): value is { readonly cid: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const cid = (value as Record<string, unknown>).cid;
  return typeof cid === "string" && cid.length > 0;
}

interface InternalClientChannel extends IpabChannel {
  deliverMessage(payload: JsonRpcMessage): void;
  closeLocally(reason: string | undefined, notifyRemote: boolean): void;
}

export function createContext(port: Port): {
  context: AppContext;
  initialize: () => Promise<void>;
  close: () => void;
} {
  let sequence = 0;
  let appCid: string | undefined;
  let initialized = false;
  let contextClosed = false;
  let reffed = false;
  let capabilitiesSet: ReadonlySet<string> = new Set<string>();
  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      onResolveSync?: (value: unknown) => void;
    }
  >();
  const pendingRetention = new Map<
    string,
    {
      resolve: (frame: RetentionResponseFrame) => void;
      reject: (error: Error) => void;
    }
  >();
  const activeChannels = new Map<string, InternalClientChannel>();
  const channelsByName = new Map<string, string>();
  const openingChannelNames = new Set<string>();
  const shutdownHandlers = new Set<ShutdownRequestHandler>();
  let activeShutdownCount = 0;
  let activeShutdown:
    | {
        readonly requestId: string;
        readonly controller: AbortController;
        cancelled: boolean;
      }
    | undefined;

  const refPort = () => {
    if (!reffed && !contextClosed) {
      reffed = true;
      port.ref?.();
    }
  };
  const maybeUnrefPort = () => {
    if (
      pending.size === 0 &&
      pendingRetention.size === 0 &&
      activeChannels.size === 0 &&
      activeShutdownCount === 0
    ) {
      reffed = false;
      port.unref?.();
    }
  };

  const releaseShutdownRef = () => {
    if (contextClosed) return;
    if (activeShutdownCount > 0) {
      activeShutdownCount -= 1;
    }
    maybeUnrefPort();
  };

  const sendShutdownResponse = (
    frame: ShutdownResponseFrame,
    alreadyRefCounted: boolean,
  ) => {
    if (contextClosed) {
      if (alreadyRefCounted) {
        releaseShutdownRef();
      }
      return;
    }
    if (!alreadyRefCounted) {
      activeShutdownCount += 1;
      refPort();
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      releaseShutdownRef();
    };
    try {
      port.send(frame, () => {
        finish();
      });
    } catch {
      finish();
    }
  };

  const handleShutdownCancel = (frame: ShutdownCancelFrame) => {
    if (!activeShutdown || activeShutdown.requestId !== frame.requestId) {
      return;
    }
    const cancelling = activeShutdown;
    activeShutdown = undefined;
    cancelling.cancelled = true;
    if (!cancelling.controller.signal.aborted) {
      cancelling.controller.abort(
        new IpabAbiError(
          "OPERATION_ABORTED",
          "Host cancelled shutdown request.",
        ),
      );
    }
  };

  const handleShutdownRequest = (frame: ShutdownRequestFrame) => {
    if (contextClosed) return;
    if (activeShutdown?.requestId === frame.requestId) {
      return;
    }
    if (activeShutdown) {
      sendShutdownResponse(
        {
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: frame.requestId,
          decision: "rejected",
          code: "SHUTDOWN_IN_PROGRESS",
          reason: "Another shutdown request is already in progress.",
        },
        false,
      );
      return;
    }
    if (shutdownHandlers.size === 0) {
      sendShutdownResponse(
        {
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: frame.requestId,
          decision: "unhandled",
        },
        false,
      );
      return;
    }

    activeShutdownCount += 1;
    refPort();
    const controller = new AbortController();
    const state = {
      requestId: frame.requestId,
      controller,
      cancelled: false,
    };
    activeShutdown = state;

    const timeoutTimer = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(
          new IpabAbiError(
            "OPERATION_ABORTED",
            "Shutdown grace timeout elapsed.",
          ),
        );
      }
    }, frame.graceMs);
    timeoutTimer.unref();

    const isContextClosed = () => contextClosed;
    const isAborted = () => controller.signal.aborted;
    const isCancelled = () => state.cancelled;

    const request: ShutdownRequest = {
      requestId: frame.requestId,
      reason: frame.reason,
      graceMs: frame.graceMs,
      requestedAt: frame.requestedAt,
      signal: controller.signal,
    };
    const handlers = [...shutdownHandlers].reverse();
    const shutdownStartMs = beginShutdownSpan();
    recordShutdownTrace({
      requestId: frame.requestId,
      operation: "child_shutdown",
      phase: "recv",
      count: handlers.length,
      detail: frame.reason,
    });

    void (async () => {
      let response: ShutdownResponseFrame | undefined;
      try {
        const finalizers: Array<() => Promise<void> | void> = [];
        let acceptedReason: string | undefined;
        let acceptedCode: string | undefined;

        for (const handler of handlers) {
          if (isAborted() || isContextClosed()) {
            break;
          }
          const handlerStartMs = beginShutdownSpan();
          let decision: ShutdownDecision | void;
          try {
            decision = await handler(request);
          } catch (error) {
            endShutdownSpan(handlerStartMs, {
              requestId: frame.requestId,
              operation: "child_shutdown",
              phase: "handler",
              ok: false,
            });
            if (isAborted() || isCancelled() || isContextClosed()) {
              return;
            }
            const errMsg =
              error instanceof Error ? error.message : String(error);
            response = {
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: frame.requestId,
              decision: "rejected",
              code: "HANDLER_ERROR",
              reason:
                sanitizeShutdownReason(errMsg) ??
                "Shutdown handler threw an error.",
            };
            return;
          }
          endShutdownSpan(handlerStartMs, {
            requestId: frame.requestId,
            operation: "child_shutdown",
            phase: "handler",
            ok: true,
            detail: decision
              ? decision.accepted
                ? "accepted"
                : "rejected"
              : "void",
          });

          if (isAborted() || isContextClosed()) {
            break;
          }

          if (!decision) {
            continue;
          }

          if (!decision.accepted) {
            const sanitizedCode = sanitizeShutdownCode(decision.code);
            const sanitizedReason =
              sanitizeShutdownReason(decision.reason) ??
              "App declined shutdown request.";
            response = {
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: frame.requestId,
              decision: "rejected",
              reason: sanitizedReason,
              ...(sanitizedCode !== undefined ? { code: sanitizedCode } : {}),
            };
            return;
          }

          const sanitizedReason = sanitizeShutdownReason(decision.reason);
          const sanitizedCode = sanitizeShutdownCode(decision.code);
          if (sanitizedReason !== undefined) {
            acceptedReason = sanitizedReason;
          }
          if (sanitizedCode !== undefined) {
            acceptedCode = sanitizedCode;
          }
          if (typeof decision.finalize === "function") {
            finalizers.push(decision.finalize);
          }
        }

        if (isAborted() || isContextClosed()) {
          return;
        }

        for (const finalize of finalizers) {
          if (isAborted() || isContextClosed()) {
            return;
          }
          const finStartMs = beginShutdownSpan();
          try {
            await finalize();
            endShutdownSpan(finStartMs, {
              requestId: frame.requestId,
              operation: "child_shutdown",
              phase: "finalizer",
              ok: true,
            });
          } catch (error) {
            endShutdownSpan(finStartMs, {
              requestId: frame.requestId,
              operation: "child_shutdown",
              phase: "finalizer",
              ok: false,
            });
            if (isAborted() || isCancelled() || isContextClosed()) {
              return;
            }
            const errMsg =
              error instanceof Error ? error.message : String(error);
            response = {
              version: 1,
              kind: "lifecycle.shutdown.response",
              requestId: frame.requestId,
              decision: "rejected",
              code: "FINALIZE_FAILED",
              reason:
                sanitizeShutdownReason(errMsg) ??
                "Shutdown finalize callback failed.",
            };
            return;
          }
        }

        if (isAborted() || isContextClosed()) {
          return;
        }

        response = {
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: frame.requestId,
          decision: "accepted",
          ...(acceptedReason !== undefined ? { reason: acceptedReason } : {}),
          ...(acceptedCode !== undefined ? { code: acceptedCode } : {}),
        };
      } finally {
        clearTimeout(timeoutTimer);
        if (activeShutdown === state) {
          activeShutdown = undefined;
        }
        if (response && !isAborted() && !isCancelled() && !isContextClosed()) {
          endShutdownSpan(shutdownStartMs, {
            requestId: frame.requestId,
            operation: "child_shutdown",
            phase: "send_response",
            ok: true,
            detail: response.decision,
          });
          sendShutdownResponse(response, true);
        } else {
          endShutdownSpan(shutdownStartMs, {
            requestId: frame.requestId,
            operation: "child_shutdown",
            phase: "suppressed",
            ok: false,
            detail: isCancelled()
              ? "cancelled"
              : isAborted()
                ? "aborted"
                : "closed",
          });
          releaseShutdownRef();
        }
      }
    })();
  };

  const close = () => {
    if (contextClosed) return;
    contextClosed = true;
    if (activeShutdown) {
      activeShutdown.cancelled = true;
      if (!activeShutdown.controller.signal.aborted) {
        activeShutdown.controller.abort(
          new IpabAbiError(
            "OPERATION_ABORTED",
            "IPAB context channel disconnected.",
          ),
        );
      }
      activeShutdown = undefined;
    }
    activeShutdownCount = 0;
    shutdownHandlers.clear();
    for (const channel of [...activeChannels.values()]) {
      channel.closeLocally("IPAB context channel disconnected.", false);
    }
    activeChannels.clear();
    channelsByName.clear();
    openingChannelNames.clear();
    for (const entry of pending.values())
      entry.reject(
        new IpabAbiError(
          "OPERATION_FAILED",
          "IPAB context channel disconnected.",
        ),
      );
    pending.clear();
    for (const entry of pendingRetention.values())
      entry.reject(
        new IpabAbiError(
          "OPERATION_FAILED",
          "IPAB context channel disconnected.",
        ),
      );
    pendingRetention.clear();
    port.off("message", receive);
    port.off("disconnect", close);
    reffed = false;
    port.unref?.();
  };

  const receive = (value: unknown) => {
    if (isShutdownRequestFrame(value)) {
      handleShutdownRequest(value);
      return;
    }
    if (isShutdownCancelFrame(value)) {
      handleShutdownCancel(value);
      return;
    }
    if (isRetentionResponseFrame(value, MAX_HOST_RETENTION_TTL_MS)) {
      const entry = pendingRetention.get(value.requestId);
      if (!entry) return;
      pendingRetention.delete(value.requestId);
      maybeUnrefPort();
      entry.resolve(value);
      return;
    }
    if (isChannelMessageFrame(value)) {
      activeChannels.get(value.channelId)?.deliverMessage(value.payload);
      return;
    }
    if (isChannelCloseFrame(value)) {
      activeChannels.get(value.channelId)?.closeLocally(value.reason, false);
      return;
    }
    if (!isRpcReplyFrame(value)) return;
    const entry = pending.get(value.id);
    if (!entry) return;
    pending.delete(value.id);
    if (typeof value.error === "string") {
      maybeUnrefPort();
      if (isIpabAbiErrorCode(value.errorCode)) {
        entry.reject(new IpabAbiError(value.errorCode, value.error));
      } else {
        const errorDetails =
          value.errorDetails &&
          typeof value.errorDetails === "object" &&
          !Array.isArray(value.errorDetails)
            ? value.errorDetails
            : undefined;
        entry.reject(
          new HostError(
            value.error,
            1,
            typeof value.errorCode === "string"
              ? value.errorCode
              : "OPERATION_FAILED",
            "state",
            errorDetails,
          ),
        );
      }
    } else {
      entry.onResolveSync?.(value.result);
      maybeUnrefPort();
      entry.resolve(value.result);
    }
  };
  port.on("message", receive);
  port.on("disconnect", close);
  port.unref?.();

  const rpc = async (
    operation: string,
    args: unknown,
    signal?: AbortSignal,
    onResolveSync?: (value: unknown) => void,
  ): Promise<unknown> => {
    signal?.throwIfAborted();
    if (contextClosed)
      throw new IpabAbiError(
        "OPERATION_FAILED",
        "IPAB context channel disconnected.",
      );
    if (pending.size >= 32)
      throw new IpabAbiError(
        "OPERATION_FAILED",
        "IPAB context request capacity exceeded.",
      );
    const id = ++sequence;
    refPort();
    const cancellation = () => {
      if (!contextClosed) {
        port.send(
          {
            version: 1,
            kind: "rpc.request",
            id: ++sequence,
            operation: "cancel",
            args: id,
          },
          () => {},
        );
      }
    };
    signal?.addEventListener("abort", cancellation, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, {
          resolve,
          reject,
          ...(onResolveSync ? { onResolveSync } : {}),
        });
        port.send(
          { version: 1, kind: "rpc.request", id, operation, args },
          (error) => {
            if (error) {
              pending.delete(id);
              maybeUnrefPort();
              reject(error);
            }
          },
        );
      });
    } finally {
      signal?.removeEventListener("abort", cancellation);
    }
  };

  const sendRetentionFrame = (
    frame: RetentionSetFrame | RetentionReleaseFrame,
    signal?: AbortSignal,
  ): Promise<RetentionResponseFrame> => {
    if (pendingRetention.size >= 32) {
      return Promise.reject(
        new IpabAbiError(
          "OPERATION_FAILED",
          "IPAB context retention request capacity exceeded.",
        ),
      );
    }
    refPort();
    return new Promise<RetentionResponseFrame>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        pendingRetention.delete(frame.requestId);
        maybeUnrefPort();
        cleanup();
        reject(
          new IpabAbiError(
            "OPERATION_ABORTED",
            "Background retention request aborted.",
            { cause: signal?.reason },
          ),
        );
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      pendingRetention.set(frame.requestId, {
        resolve: (response) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(response);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      });
      port.send(frame, (error) => {
        if (error && !settled) {
          settled = true;
          pendingRetention.delete(frame.requestId);
          maybeUnrefPort();
          cleanup();
          reject(
            new IpabAbiError("OPERATION_FAILED", error.message, {
              cause: error,
            }),
          );
        }
      });
    });
  };

  const writeStream = async (
    path: string,
    stream: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<string> => {
    relativePath(path);
    const id = (await rpc("write", { path }, signal)) as number;
    const reader = stream.getReader();
    const abort = () => {
      void reader.cancel(signal?.reason).catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      for (;;) {
        signal?.throwIfAborted();
        const item = await reader.read();
        if (item.done) break;
        if (!(item.value instanceof Uint8Array))
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "Output stream must contain bytes.",
          );
        for (let offset = 0; offset < item.value.length; offset += CHUNK_BYTES)
          await rpc(
            "chunk",
            { id, bytes: item.value.slice(offset, offset + CHUNK_BYTES) },
            signal,
          );
      }
      return (await rpc("end", id, signal)) as string;
    } catch (error) {
      await reader.cancel(error);
      await rpc("writeCancel", id).catch(() => {});
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      reader.releaseLock();
    }
  };

  const createClientChannel = (
    channelId: string,
    name: string,
    maxFrameBytes: number,
    sessionId: string | undefined,
  ): InternalClientChannel => {
    let channelClosed = false;
    let inFlight = 0;
    let hasHadListener = false;
    const preListenerBuffer: JsonRpcMessage[] = [];
    const messageListeners = new Set<(message: JsonRpcMessage) => void>();
    const closeListeners = new Set<(reason?: string) => void>();

    const closeLocally = (
      reason: string | undefined,
      notifyRemote: boolean,
    ) => {
      if (channelClosed) return;
      channelClosed = true;
      activeChannels.delete(channelId);
      if (channelsByName.get(name) === channelId) {
        channelsByName.delete(name);
      }
      preListenerBuffer.length = 0;
      messageListeners.clear();
      const listeners = [...closeListeners];
      closeListeners.clear();
      maybeUnrefPort();
      if (notifyRemote && !contextClosed) {
        const frame: ChannelCloseFrame = {
          version: 1,
          kind: "channel.close",
          channelId,
          ...(reason !== undefined ? { reason } : {}),
        };
        port.send(frame, () => {});
      }
      for (const listener of listeners) {
        listener(reason);
      }
    };

    const isClosed = () => channelClosed;

    const deliverMessage = (payload: JsonRpcMessage) => {
      if (isClosed()) return;
      if (!hasHadListener) {
        if (preListenerBuffer.length >= IPAB_CHANNEL_PRE_LISTENER_BUFFER) {
          closeLocally("Channel pre-listener buffer overflow.", true);
          return;
        }
        preListenerBuffer.push(payload);
        return;
      }
      for (const listener of [...messageListeners]) {
        if (isClosed()) break;
        listener(payload);
      }
    };

    const channel: InternalClientChannel = {
      ...(sessionId !== undefined ? { sessionId } : {}),
      get channelId() {
        return channelId;
      },
      get name() {
        return name;
      },
      get closed() {
        return channelClosed;
      },
      send(message: JsonRpcMessage): Promise<void> {
        if (channelClosed) {
          return Promise.reject(
            new IpabAbiError("CHANNEL_CLOSED", `Channel "${name}" is closed.`),
          );
        }
        try {
          validateChannelPayload(message, maxFrameBytes);
        } catch (error) {
          return Promise.reject(toAbiError(error));
        }
        if (inFlight >= IPAB_CHANNEL_MAX_IN_FLIGHT) {
          return Promise.reject(
            new IpabAbiError(
              "CHANNEL_BACKPRESSURE",
              `Channel "${name}" exceeded max in-flight limit of ${String(IPAB_CHANNEL_MAX_IN_FLIGHT)}.`,
            ),
          );
        }
        inFlight += 1;
        return new Promise<void>((resolve, reject) => {
          const frame: ChannelMessageFrame = {
            version: 1,
            kind: "channel.message",
            channelId,
            payload: message,
          };
          port.send(frame, (error) => {
            inFlight = Math.max(0, inFlight - 1);
            if (error) {
              reject(
                new IpabAbiError("OPERATION_FAILED", error.message, {
                  cause: error,
                }),
              );
            } else {
              resolve();
            }
          });
        });
      },
      onMessage(listener: (message: JsonRpcMessage) => void): () => void {
        if (channelClosed) return () => {};
        messageListeners.add(listener);
        if (!hasHadListener) {
          hasHadListener = true;
          const buffered = preListenerBuffer.splice(
            0,
            preListenerBuffer.length,
          );
          for (const msg of buffered) {
            if (isClosed()) break;
            for (const fn of [...messageListeners]) {
              if (isClosed()) break;
              fn(msg);
            }
          }
        }
        return () => {
          messageListeners.delete(listener);
        };
      },
      onClose(listener: (reason?: string) => void): () => void {
        if (channelClosed) return () => {};
        closeListeners.add(listener);
        return () => {
          closeListeners.delete(listener);
        };
      },
      close(reason?: string): Promise<void> {
        closeLocally(reason, true);
        return Promise.resolve();
      },
      deliverMessage,
      closeLocally,
    };

    return channel;
  };

  const context: AppContext = {
    abiVersion: IPAB_ABI_VERSION,
    appCid: "",
    capabilities: capabilitiesSet,
    async get(
      target: string,
      path?: string,
      options?: { readonly signal?: AbortSignal },
    ): Promise<VfsNode> {
      const signal = options?.signal;
      if (signal?.aborted) {
        throw new IpabAbiError("OPERATION_ABORTED", "VFS get aborted.", {
          cause: signal.reason,
        });
      }
      if (typeof target !== "string" || !target || target.length > 2048) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "VFS target must contain 1..2048 characters.",
        );
      }
      if (path !== undefined && path !== "") {
        try {
          relativePath(path);
        } catch (error) {
          throw toAbiError(error);
        }
      }
      let rawResult: unknown;
      try {
        rawResult = await rpc(
          "get",
          { target, ...(path ? { path } : {}) },
          signal,
        );
      } catch (error) {
        throw toAbiError(error, signal);
      }
      if (!rawResult || typeof rawResult !== "object") {
        throw new IpabAbiError("OPERATION_FAILED", "Invalid VFS get response.");
      }
      const data = rawResult as Record<string, unknown>;
      if (data.type === "directory") {
        if (typeof data.cid !== "string" || !Array.isArray(data.entries)) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "Invalid VFS directory response.",
          );
        }
        return {
          type: "directory",
          cid: data.cid,
          entries: data.entries as readonly DirEntry[],
        };
      }
      if (data.type === "file") {
        if (typeof data.cid !== "string") {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "Invalid VFS file response.",
          );
        }
        const fileCid = data.cid;
        const size = typeof data.size === "number" ? data.size : undefined;
        let readId: number | undefined;
        let streamClosed = false;
        const isStreamClosed = () => streamClosed;
        let abortListener: (() => void) | undefined;
        const cleanupAbort = () => {
          if (abortListener) {
            signal?.removeEventListener("abort", abortListener);
            abortListener = undefined;
          }
        };
        const content = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              if (isStreamClosed()) {
                controller.close();
                return;
              }
              if (signal?.aborted) {
                streamClosed = true;
                cleanupAbort();
                if (readId !== undefined) {
                  const idToCancel = readId;
                  readId = undefined;
                  await rpc("readCancel", idToCancel).catch(() => {});
                }
                controller.error(
                  new IpabAbiError(
                    "OPERATION_ABORTED",
                    "File read was aborted.",
                    { cause: signal.reason },
                  ),
                );
                return;
              }
              try {
                if (readId === undefined) {
                  const openedId = (await rpc(
                    "read",
                    { rootCid: fileCid },
                    signal,
                  )) as number;
                  if (signal?.aborted || isStreamClosed()) {
                    await rpc("readCancel", openedId).catch(() => {});
                    throw new IpabAbiError(
                      "OPERATION_ABORTED",
                      "File read was aborted.",
                      { cause: signal?.reason },
                    );
                  }
                  readId = openedId;
                  if (signal) {
                    abortListener = () => {
                      if (readId !== undefined) {
                        const idToCancel = readId;
                        readId = undefined;
                        void rpc("readCancel", idToCancel).catch(() => {});
                      }
                    };
                    signal.addEventListener("abort", abortListener, {
                      once: true,
                    });
                  }
                }
                const chunk = (await rpc(
                  "pull",
                  readId,
                  signal,
                )) as Uint8Array | null;
                if (chunk === null) {
                  streamClosed = true;
                  readId = undefined;
                  cleanupAbort();
                  controller.close();
                } else {
                  controller.enqueue(chunk);
                }
              } catch (error) {
                streamClosed = true;
                cleanupAbort();
                const idToCancel = readId;
                readId = undefined;
                if (idToCancel !== undefined) {
                  await rpc("readCancel", idToCancel).catch(() => {});
                }
                controller.error(toAbiError(error, signal));
              }
            },
            async cancel() {
              streamClosed = true;
              cleanupAbort();
              if (readId !== undefined) {
                const idToCancel = readId;
                readId = undefined;
                await rpc("readCancel", idToCancel).catch(() => {});
              }
            },
          },
          { highWaterMark: 0 },
        );
        return {
          type: "file",
          cid: fileCid,
          ...(size !== undefined ? { size } : {}),
          content,
        };
      }
      throw new IpabAbiError("OPERATION_FAILED", "Invalid VFS node type.");
    },
    async put(
      path: string,
      content: OutputContent,
      options?: { readonly signal?: AbortSignal },
    ): Promise<string> {
      const signal = options?.signal;
      if (signal?.aborted) {
        throw new IpabAbiError("OPERATION_ABORTED", "Output put aborted.", {
          cause: signal.reason,
        });
      }
      try {
        relativePath(path);
      } catch (error) {
        throw toAbiError(error);
      }
      if (content instanceof ReadableStream) {
        try {
          const cid = await writeStream(path, content, signal);
          if (typeof cid !== "string" || !cid) {
            throw new IpabAbiError(
              "OPERATION_FAILED",
              "Invalid output write CID response.",
            );
          }
          return cid;
        } catch (error) {
          throw toAbiError(error, signal);
        }
      }
      if (isPlainCidLink(content)) {
        try {
          const cid = await rpc("link", { path, rootCid: content.cid }, signal);
          if (typeof cid !== "string" || !cid) {
            throw new IpabAbiError(
              "OPERATION_FAILED",
              "Invalid output link CID response.",
            );
          }
          return cid;
        } catch (error) {
          throw toAbiError(error, signal);
        }
      }
      throw new IpabAbiError(
        "OPERATION_FAILED",
        "put() content must be a ReadableStream<Uint8Array> or { cid: string }.",
      );
    },
    async openChannel(
      name: string,
      options?: OpenChannelOptions,
    ): Promise<IpabChannel> {
      if (typeof name !== "string" || !isValidChannelName(name)) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          `Invalid channel name: ${String(name)}.`,
        );
      }
      const signal = options?.signal;
      if (signal?.aborted) {
        throw new IpabAbiError("OPERATION_ABORTED", "Channel open aborted.", {
          cause: signal.reason,
        });
      }
      if (options?.metadata !== undefined) {
        validateChannelPayload(
          options.metadata,
          IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
        );
      }
      if (initialized && !capabilitiesSet.has("channels")) {
        throw new IpabAbiError(
          "CHANNEL_UNSUPPORTED",
          `Channel "${name}" is not supported by this host.`,
        );
      }
      if (channelsByName.has(name) || openingChannelNames.has(name)) {
        throw new IpabAbiError(
          "CHANNEL_ALREADY_OPEN",
          `Channel "${name}" is already open.`,
        );
      }
      openingChannelNames.add(name);
      try {
        let registeredChannel: InternalClientChannel | undefined;
        const registerSync = (raw: unknown) => {
          if (contextClosed || !raw || typeof raw !== "object") return;
          const data = raw as Record<string, unknown>;
          if (
            typeof data.channelId !== "string" ||
            !data.channelId ||
            typeof data.maxFrameBytes !== "number" ||
            !Number.isSafeInteger(data.maxFrameBytes) ||
            data.maxFrameBytes <= 0 ||
            data.maxFrameBytes > IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES ||
            (data.sessionId !== undefined &&
              (typeof data.sessionId !== "string" || !data.sessionId.trim()))
          ) {
            return;
          }
          const ch = createClientChannel(
            data.channelId,
            name,
            data.maxFrameBytes,
            data.sessionId,
          );
          activeChannels.set(data.channelId, ch);
          channelsByName.set(name, data.channelId);
          refPort();
          registeredChannel = ch;
        };
        const raw = await rpc(
          "channelOpen",
          {
            name,
            ...(options?.metadata !== undefined
              ? { metadata: options.metadata }
              : {}),
          },
          signal,
          registerSync,
        );
        if (contextClosed) {
          throw new IpabAbiError(
            "CHANNEL_CLOSED",
            "IPAB context channel disconnected.",
          );
        }
        if (!registeredChannel) {
          if (!raw || typeof raw !== "object") {
            throw new IpabAbiError(
              "OPERATION_FAILED",
              "Invalid channelOpen response.",
            );
          }
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "Invalid channelOpen response.",
          );
        }
        return registeredChannel;
      } catch (error) {
        throw toAbiError(error, signal);
      } finally {
        openingChannelNames.delete(name);
      }
    },
    systemConsole: {
      query: (request, options = {}) =>
        rpc("consoleQuery", request, options.signal),
      refresh: (request = {}, options = {}) =>
        rpc("consoleRefresh", request, options.signal),
      closePreview: (request, options = {}) =>
        rpc("consoleClosePreview", request, options.signal),
      closeCommit: (request, options = {}) =>
        rpc("consoleCloseCommit", request, options.signal),
      setSessionNote: (request, options = {}) =>
        rpc("consoleSetSessionNote", request, options.signal),
      embedOpen: (request, options = {}) =>
        rpc("consoleEmbedOpen", request, options.signal),
      embedDetach: (request, options = {}) =>
        rpc("consoleEmbedDetach", request, options.signal),
      embedRpc: (request, options = {}) =>
        rpc("consoleEmbedRpc", request, options.signal),
      embedEvents: (request, options = {}) =>
        rpc("consoleEmbedEvents", request, options.signal),
    },
    async reportOpenSession(report, options = {}) {
      try {
        await rpc("reportOpenSession", report, options.signal);
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
    },
    async getOpenTarget(options = {}) {
      let result: unknown;
      try {
        result = await rpc("getOpenTarget", null, options.signal);
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
      if (result === null || result === undefined) return null;
      if (typeof result !== "object" || Array.isArray(result)) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid getOpenTarget response.",
        );
      }
      const data = result as Record<string, unknown>;
      if (
        typeof data.uri !== "string" ||
        typeof data.writable !== "boolean" ||
        typeof data.baseCid !== "string"
      ) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid getOpenTarget response.",
        );
      }
      return {
        uri: data.uri,
        writable: data.writable,
        baseCid: data.baseCid,
      };
    },
    async saveOpenTarget(params, options = {}) {
      if (
        typeof params.cid !== "string" ||
        !params.cid ||
        typeof params.expectCid !== "string" ||
        !params.expectCid
      ) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "saveOpenTarget requires non-empty cid and expectCid.",
        );
      }
      let result: unknown;
      try {
        result = await rpc(
          "saveOpenTarget",
          { cid: params.cid, expectCid: params.expectCid },
          options.signal,
        );
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid saveOpenTarget response.",
        );
      }
      const data = result as Record<string, unknown>;
      if (
        data.status === "saved" &&
        typeof data.uri === "string" &&
        typeof data.cid === "string" &&
        typeof data.previousCid === "string"
      ) {
        return {
          status: "saved",
          uri: data.uri,
          cid: data.cid,
          previousCid: data.previousCid,
        };
      }
      if (
        data.status === "conflict" &&
        typeof data.uri === "string" &&
        typeof data.baseCid === "string" &&
        typeof data.localCid === "string" &&
        (data.remoteCid === null || typeof data.remoteCid === "string")
      ) {
        return {
          status: "conflict",
          uri: data.uri,
          baseCid: data.baseCid,
          localCid: data.localCid,
          remoteCid: data.remoteCid,
        };
      }
      throw new IpabAbiError(
        "OPERATION_FAILED",
        "Invalid saveOpenTarget response.",
      );
    },
    async saveOpenDraft(params, options = {}) {
      if (
        typeof params.baseCid !== "string" ||
        !params.baseCid ||
        typeof params.draftCid !== "string" ||
        !params.draftCid ||
        typeof params.revision !== "number" ||
        !Number.isSafeInteger(params.revision) ||
        params.revision < 0
      ) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "saveOpenDraft requires non-empty baseCid, draftCid, and non-negative integer revision.",
        );
      }
      let result: unknown;
      try {
        result = await rpc(
          "saveOpenDraft",
          {
            baseCid: params.baseCid,
            draftCid: params.draftCid,
            revision: params.revision,
          },
          options.signal,
        );
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid saveOpenDraft response.",
        );
      }
      const data = result as Record<string, unknown>;
      if (
        data.status === "saved" &&
        typeof data.draftPath === "string" &&
        data.draftPath.length > 0
      ) {
        return {
          status: "saved",
          draftPath: data.draftPath,
        };
      }
      throw new IpabAbiError(
        "OPERATION_FAILED",
        "Invalid saveOpenDraft response.",
      );
    },
    async getOpenDraft(options = {}) {
      let result: unknown;
      try {
        result = await rpc("getOpenDraft", null, options.signal);
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
      if (result === null || result === undefined) return null;
      if (typeof result !== "object" || Array.isArray(result)) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid getOpenDraft response.",
        );
      }
      const data = result as Record<string, unknown>;
      if (
        typeof data.baseCid !== "string" ||
        typeof data.draftCid !== "string" ||
        typeof data.remoteCid !== "string" ||
        typeof data.updatedAt !== "string"
      ) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid getOpenDraft response.",
        );
      }
      return {
        baseCid: data.baseCid,
        draftCid: data.draftCid,
        remoteCid: data.remoteCid,
        updatedAt: data.updatedAt,
      };
    },
    async clearOpenDraft(options = {}) {
      try {
        await rpc("clearOpenDraft", null, options.signal);
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
    },
    async beginOpenSession(inputCid, options = {}) {
      try {
        await rpc(
          "beginOpenSession",
          {
            inputCid,
            ...(options.supportedTypes === undefined
              ? {}
              : { supportedTypes: options.supportedTypes }),
          },
          options.signal,
        );
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
    },
    async cancelOpenSession(options = {}) {
      try {
        await rpc("cancelOpenSession", null, options.signal);
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
    },
    async deriveBundle(inputCid, replacements, options = {}) {
      let result: unknown;
      try {
        result = await rpc(
          "deriveBundle",
          {
            inputCid,
            replacements,
            ...(options.previewPath !== undefined
              ? { previewPath: options.previewPath }
              : {}),
            ...(options.removals !== undefined
              ? { removals: options.removals }
              : {}),
          },
          options.signal,
        );
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
      if (typeof result !== "string" || !result)
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid derived Bundle response.",
        );
      return result;
    },
    async submitBundleResult(cid, options = {}) {
      try {
        await rpc("submitBundleResult", { cid }, options.signal);
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
    },
    async inspectBundle(reference, options = {}) {
      if (!reference || reference.length > 2048)
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Bundle reference must contain 1..2048 characters.",
        );
      let result: unknown;
      try {
        result = await rpc(
          "inspectBundle",
          {
            reference,
            ...(options.swarm ? { swarm: options.swarm } : {}),
          },
          options.signal,
        );
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
      if (!result || typeof result !== "object")
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid Bundle inspection response.",
        );
      const data = result as Partial<BundleInspection>;
      if (
        ![
          "targetCid",
          "cid",
          "title",
          "description",
          "entry",
          "contentType",
          "schemaCid",
        ].every((key) => typeof Reflect.get(data, key) === "string") ||
        !Array.isArray(data.files) ||
        !data.files.every((path) => typeof path === "string") ||
        (data.swarm !== undefined && typeof data.swarm !== "string")
      )
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid Bundle inspection response.",
        );
      return data as BundleInspection;
    },
    async readBlock(cid, options = {}) {
      const maxBytes = options.maxBytes ?? 65536;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65536)
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Block read limit must be 1..65536 bytes.",
        );
      let result: unknown;
      try {
        result = await rpc("readBlock", { cid, maxBytes }, options.signal);
      } catch (error) {
        throw toAbiError(error, options.signal);
      }
      if (!(result instanceof Uint8Array) || result.byteLength > maxBytes)
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid bounded block response.",
        );
      return result;
    },
    async readFile(rootCid, path, options = {}) {
      relativePath(path);
      const id = (await rpc(
        "read",
        { rootCid, path },
        options.signal,
      )) as number;
      if (options.signal?.aborted) {
        await rpc("readCancel", id).catch(() => {});
        options.signal.throwIfAborted();
      }
      const abort = () => {
        void rpc("readCancel", id).catch(() => {});
      };
      const finished = () => {
        options.signal?.removeEventListener("abort", abort);
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const value = (await rpc(
                "pull",
                id,
                options.signal,
              )) as Uint8Array | null;
              if (value === null) {
                finished();
                controller.close();
              } else controller.enqueue(value);
            } catch (error) {
              finished();
              controller.error(error);
              await rpc("readCancel", id).catch(() => {});
            }
          },
          async cancel() {
            finished();
            await rpc("readCancel", id);
          },
        },
        { highWaterMark: 0 },
      );
    },
    onShutdownRequest(handler: ShutdownRequestHandler): () => void {
      if (contextClosed) return () => {};
      shutdownHandlers.add(handler);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        shutdownHandlers.delete(handler);
      };
    },
    async setBackgroundRetention(
      params: SetBackgroundRetentionParams,
      options?: { readonly signal?: AbortSignal },
    ): Promise<SessionBackgroundRetention> {
      const signal = options?.signal;
      if (signal?.aborted) {
        throw new IpabAbiError(
          "OPERATION_ABORTED",
          "setBackgroundRetention aborted.",
          { cause: signal.reason },
        );
      }
      if (contextClosed) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "IPAB context channel disconnected.",
        );
      }
      if (!capabilitiesSet.has(IPAB_BACKGROUND_RETENTION_CAPABILITY)) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          `Host does not support "${IPAB_BACKGROUND_RETENTION_CAPABILITY}" capability.`,
        );
      }
      if (!isValidRetentionReason(params.reason)) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Background retention reason must be a non-empty string up to 256 characters without control characters.",
        );
      }
      if (
        params.ttlMs !== undefined &&
        (typeof params.ttlMs !== "number" ||
          !Number.isSafeInteger(params.ttlMs) ||
          params.ttlMs < IPAB_RETENTION_MIN_TTL_MS)
      ) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          `Background retention ttlMs must be an integer >= ${String(IPAB_RETENTION_MIN_TTL_MS)}.`,
        );
      }
      const requestId = `ret-${String(++sequence)}`;
      const frame: RetentionSetFrame = {
        version: 1,
        kind: "lifecycle.retention.set",
        requestId,
        reason: params.reason,
        ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
      };
      const response = await sendRetentionFrame(frame, signal);
      if (!response.ok) {
        if (isIpabAbiErrorCode(response.code)) {
          throw new IpabAbiError(
            response.code,
            response.error ?? "Background retention request failed.",
          );
        }
        throw new HostError(
          response.error ?? "Background retention request failed.",
          1,
          response.code ?? "OPERATION_FAILED",
          "session",
        );
      }
      if (!response.retention) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid background retention response: missing retention lease.",
        );
      }
      return response.retention;
    },
    async releaseBackgroundRetention(options?: {
      readonly signal?: AbortSignal;
    }): Promise<void> {
      const signal = options?.signal;
      if (signal?.aborted) {
        throw new IpabAbiError(
          "OPERATION_ABORTED",
          "releaseBackgroundRetention aborted.",
          { cause: signal.reason },
        );
      }
      if (contextClosed) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "IPAB context channel disconnected.",
        );
      }
      if (!capabilitiesSet.has(IPAB_BACKGROUND_RETENTION_CAPABILITY)) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          `Host does not support "${IPAB_BACKGROUND_RETENTION_CAPABILITY}" capability.`,
        );
      }
      const requestId = `ret-${String(++sequence)}`;
      const frame: RetentionReleaseFrame = {
        version: 1,
        kind: "lifecycle.retention.release",
        requestId,
      };
      const response = await sendRetentionFrame(frame, signal);
      if (!response.ok) {
        if (isIpabAbiErrorCode(response.code)) {
          throw new IpabAbiError(
            response.code,
            response.error ?? "Background retention release failed.",
          );
        }
        throw new HostError(
          response.error ?? "Background retention release failed.",
          1,
          response.code ?? "OPERATION_FAILED",
          "session",
        );
      }
    },
    output: {
      writeFile(path, stream, options = {}) {
        return writeStream(path, stream, options.signal);
      },
      async link(path, unixfsCid, options = {}) {
        relativePath(path);
        await rpc("link", { path, rootCid: unixfsCid }, options.signal);
      },
    },
  };

  Object.defineProperties(context, {
    abiVersion: {
      get() {
        return IPAB_ABI_VERSION;
      },
      enumerable: true,
      configurable: false,
    },
    appCid: {
      get() {
        if (!appCid)
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "IPAB context identity is not initialized.",
          );
        return appCid;
      },
      enumerable: true,
      configurable: false,
    },
    capabilities: {
      get() {
        return capabilitiesSet;
      },
      enumerable: true,
      configurable: false,
    },
  });

  return {
    context,
    close,
    async initialize() {
      const value = await rpc("handshake", {
        clientAbiVersion: IPAB_ABI_VERSION,
        clientCapabilities: [IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY],
      });
      if (!value || typeof value !== "object") {
        throw new IpabAbiError(
          "ABI_UNSUPPORTED",
          "Invalid IPAB kernel handshake response.",
        );
      }
      const data = value as Record<string, unknown>;
      if (data.abiVersion !== IPAB_ABI_VERSION) {
        throw new IpabAbiError(
          "ABI_UNSUPPORTED",
          `Unsupported IPAB kernel ABI version: ${String(data.abiVersion)}.`,
        );
      }
      if (typeof data.appCid !== "string" || !data.appCid) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid IPAB context identity.",
        );
      }
      if (
        !Array.isArray(data.capabilities) ||
        !data.capabilities.every((cap) => typeof cap === "string")
      ) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Invalid IPAB kernel capabilities.",
        );
      }
      appCid = data.appCid;
      capabilitiesSet = new Set(data.capabilities);
      initialized = true;
    },
  };
}
