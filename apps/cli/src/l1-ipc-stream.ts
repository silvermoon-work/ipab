import type { IncomingMessage, ServerResponse } from "node:http";
import {
  KernelApiError,
  KernelProtocolError,
  parseStrictJson,
  type Target,
} from "@ipab/kernel-client";
import { HostApiError, type OpenBytes } from "./host-api.js";

export const MAX_IPC_BODY_BYTES = 2 * 1024 * 1024;
export const MEDIA_TYPE_JSON = "application/json";
export const MEDIA_TYPE_OCTET_STREAM = "application/octet-stream";
export const MEDIA_TYPE_CAR_V1 = "application/vnd.ipld.car; version=1";
export const MEDIA_TYPE_SSE = "text/event-stream";

export class L1IpcError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: string,
    message: string,
    statusCode = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "L1IpcError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

interface ActiveEntry {
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly resolveDone: () => void;
  readonly cleanup?: () => void;
}

/**
 * Tracks all active streaming / long-lived IPC calls so orderly shutdown can abort and drain them
 * cleanly without hanging `server.close()`.
 */
export class ActiveStreamRegistry {
  private nextId = 1;
  private readonly entries = new Map<number, ActiveEntry>();

  get activeCount(): number {
    return this.entries.size;
  }

  register(controller: AbortController, cleanup?: () => void): () => void {
    const id = this.nextId++;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.entries.set(id, {
      controller,
      done,
      resolveDone,
      ...(cleanup ? { cleanup } : {}),
    });

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = this.entries.get(id);
      if (entry) {
        this.entries.delete(id);
        entry.resolveDone();
      }
    };
  }

  async abortAllAndWait(timeoutMs = 1_500): Promise<void> {
    const snapshot = [...this.entries.values()];
    for (const entry of snapshot) {
      entry.controller.abort();
      try {
        entry.cleanup?.();
      } catch {
        // Ignore individual cleanup errors during shutdown.
      }
    }
    if (snapshot.length === 0) return;

    await Promise.race([
      Promise.allSettled(snapshot.map((e) => e.done)),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  }
}

export function createCallController(
  parentSignals: readonly (AbortSignal | undefined)[],
  timeoutMs?: number,
): { readonly controller: AbortController; dispose(): void } {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];

  for (const sig of parentSignals) {
    if (!sig) continue;
    if (sig.aborted) {
      controller.abort(sig.reason);
      break;
    }
    const onAbort = () => {
      controller.abort(sig.reason);
    };
    sig.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => {
      sig.removeEventListener("abort", onAbort);
    });
  }

  let timer: NodeJS.Timeout | null = null;
  if (timeoutMs !== undefined && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      controller.abort(new Error("Request timed out."));
    }, timeoutMs);
    timer.unref();
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const fn of cleanups) {
      fn();
    }
    cleanups.length = 0;
  };

  return { controller, dispose };
}

/**
 * Bind client disconnect detection to an AbortController.
 * Never treats a normal GET request body EOF (`req.close` after `req.complete`) as a disconnect.
 */
export function attachDisconnectAbort(
  req: IncomingMessage,
  res: ServerResponse,
  controller: AbortController,
  options: { readonly isStreamingBody: boolean },
): () => void {
  const onAborted = () => {
    controller.abort(new Error("Client aborted request."));
  };
  const onResClose = () => {
    if (!res.writableEnded) {
      controller.abort(new Error("Client disconnected before response ended."));
    }
  };
  const onReqClose = () => {
    if (options.isStreamingBody && !req.complete) {
      controller.abort(new Error("Client closed request stream prematurely."));
    }
  };

  req.once("aborted", onAborted);
  res.once("close", onResClose);
  if (options.isStreamingBody) {
    req.once("close", onReqClose);
  }

  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    req.off("aborted", onAborted);
    res.off("close", onResClose);
    if (options.isStreamingBody) {
      req.off("close", onReqClose);
    }
  };
}

const MAX_EARLY_REJECT_DRAIN_BYTES = 256 * 1024;
const EARLY_REJECT_CLOSE_GRACE_MS = 1_000;

function writeJsonAndClose(
  res: ServerResponse,
  statusCode: number,
  data: Buffer,
  extraHeaders?: Record<string, string>,
): void {
  const req = res.req as IncomingMessage | undefined;
  const socket = res.socket;
  const isEarlyError =
    statusCode >= 400 &&
    req !== undefined &&
    !req.complete &&
    socket !== null &&
    !socket.destroyed;

  if (!isEarlyError) {
    res.writeHead(statusCode, {
      "Content-Type": MEDIA_TYPE_JSON,
      "Content-Length": String(data.length),
      Connection: "close",
      ...extraHeaders,
    });
    res.end(data);
    return;
  }

  // Early rejection while the client is still writing its request body:
  // pause reading, prevent Node's resOnFinish from immediately calling
  // socket.destroy() (which triggers EPIPE on UDS/Named Pipe before the client
  // reads the error response), half-close the server->client write side once
  // flushed, and release the socket boundedly on peer EOF or drain cap.
  req.pause();
  res.shouldKeepAlive = true;
  res.writeHead(statusCode, {
    "Content-Type": MEDIA_TYPE_JSON,
    "Content-Length": String(data.length),
    ...extraHeaders,
  });
  res.end(data, () => {
    if (socket.destroyed) return;
    socket.end();
    if (req.complete || req.readableEnded || socket.readableEnded) {
      socket.destroy();
      return;
    }
    let drained = 0;
    const finish = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", finish);
      socket.off("end", finish);
      socket.off("error", finish);
      socket.off("close", finish);
      if (!socket.destroyed) {
        socket.destroy();
      }
    };
    const onData = (chunk: Buffer) => {
      drained += chunk.length;
      if (drained >= MAX_EARLY_REJECT_DRAIN_BYTES) {
        finish();
      }
    };
    const timer = setTimeout(finish, EARLY_REJECT_CLOSE_GRACE_MS);
    timer.unref();
    req.on("data", onData);
    req.once("end", finish);
    socket.once("end", finish);
    socket.once("error", finish);
    socket.once("close", finish);
    req.resume();
  });
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const data = Buffer.from(JSON.stringify(payload), "utf8");
  if (data.length > MAX_IPC_BODY_BYTES) {
    const errBuf = Buffer.from(
      JSON.stringify({
        error: {
          code: "RESPONSE_TOO_LARGE",
          message: `L1 IPC response exceeded ${String(MAX_IPC_BODY_BYTES)} bytes.`,
        },
      }),
      "utf8",
    );
    writeJsonAndClose(res, 502, errBuf);
    return;
  }
  writeJsonAndClose(res, statusCode, data, extraHeaders);
}

export function sendHostError(res: ServerResponse, err: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (err instanceof KernelApiError) {
    const extraHeaders: Record<string, string> = {};
    if (err.allow) {
      extraHeaders.Allow = err.allow;
    }
    if (err.contentRange) {
      extraHeaders["Content-Range"] = err.contentRange;
    }
    const prefix = `${err.code} (HTTP ${String(err.httpStatus)}): `;
    const rawMessage = err.message.startsWith(prefix)
      ? err.message.slice(prefix.length)
      : err.message;
    sendJson(
      res,
      err.httpStatus,
      {
        error: {
          code: err.code,
          message: rawMessage,
          detail: err.detail,
        },
      },
      extraHeaders,
    );
    return;
  }
  if (err instanceof HostApiError || err instanceof L1IpcError) {
    sendJson(res, err.statusCode, {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    });
    return;
  }
  sendJson(res, 500, {
    error: {
      code: "INTERNAL_ERROR",
      message: err instanceof Error ? err.message : String(err),
    },
  });
}

export function assertMediaType(
  req: IncomingMessage,
  expected: "json" | "octet-stream" | "car",
): void {
  const value = req.headers["content-type"];

  if (expected === "json") {
    if (value === undefined) {
      const clRaw = req.headers["content-length"];
      const cl = typeof clRaw === "string" ? Number(clRaw) : 0;
      const hasBody =
        (Number.isFinite(cl) && cl > 0) ||
        req.headers["transfer-encoding"] !== undefined;
      if (hasBody) {
        throw new L1IpcError(
          "UNSUPPORTED_MEDIA_TYPE",
          `Expected Content-Type "${MEDIA_TYPE_JSON}".`,
          415,
        );
      }
      return;
    }
    const base = value.split(";", 1)[0]?.trim().toLowerCase();
    if (base !== MEDIA_TYPE_JSON) {
      throw new L1IpcError(
        "UNSUPPORTED_MEDIA_TYPE",
        `Expected Content-Type "${MEDIA_TYPE_JSON}".`,
        415,
      );
    }
    return;
  }

  if (expected === "octet-stream") {
    const base = value?.split(";", 1)[0]?.trim().toLowerCase();
    if (base !== MEDIA_TYPE_OCTET_STREAM) {
      throw new L1IpcError(
        "UNSUPPORTED_MEDIA_TYPE",
        `Expected Content-Type "${MEDIA_TYPE_OCTET_STREAM}".`,
        415,
      );
    }
    return;
  }

  if (
    !value ||
    !/^application\/vnd\.ipld\.car\s*;\s*version=1$/i.test(value.trim())
  ) {
    throw new L1IpcError(
      "UNSUPPORTED_MEDIA_TYPE",
      `Expected Content-Type "${MEDIA_TYPE_CAR_V1}".`,
      415,
    );
  }
}

export async function readBoundedJsonBody(
  req: IncomingMessage,
  strict = false,
): Promise<Record<string, unknown>> {
  const clRaw = req.headers["content-length"];
  if (typeof clRaw === "string") {
    const declared = Number(clRaw);
    if (Number.isFinite(declared) && declared > MAX_IPC_BODY_BYTES) {
      req.resume();
      throw new L1IpcError(
        "PAYLOAD_TOO_LARGE",
        `Request body exceeded ${String(MAX_IPC_BODY_BYTES)} bytes.`,
        413,
      );
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_IPC_BODY_BYTES) {
      req.resume();
      throw new L1IpcError(
        "PAYLOAD_TOO_LARGE",
        `Request body exceeded ${String(MAX_IPC_BODY_BYTES)} bytes.`,
        413,
      );
    }
    chunks.push(buf);
  }

  const rawBuf = Buffer.concat(chunks, total);
  if (rawBuf.length === 0) {
    return {};
  }

  let parsed: unknown;
  if (strict) {
    try {
      parsed = parseStrictJson(rawBuf, MAX_IPC_BODY_BYTES);
    } catch (err) {
      if (err instanceof KernelProtocolError) {
        throw new L1IpcError("INVALID_JSON", err.message, 400);
      }
      throw new L1IpcError(
        "INVALID_JSON",
        "Request body is not valid JSON.",
        400,
      );
    }
  } else {
    const text = rawBuf.toString("utf8").trim();
    if (!text) return {};
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new L1IpcError(
        "INVALID_JSON",
        "Request body is not valid JSON.",
        400,
      );
    }
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new L1IpcError(
      "INVALID_JSON",
      "Request body must be a JSON object.",
      400,
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * Strictly parse `?root=<head|CID>&path=<percent-encoded-path>` without converting `+` to space.
 * Rejects duplicate `root` or `path` keys and invalid percent encodings.
 */
export function parseContentTargetQuery(rawSearch: string): Target {
  const query = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  if (!query) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Query parameters "root" and "path" are required.',
      400,
    );
  }

  let rootRaw: string | undefined;
  let pathRaw: string | undefined;

  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? "" : part.slice(eq + 1);

    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey);
      val = decodeURIComponent(rawVal);
    } catch {
      throw new L1IpcError(
        "INVALID_INPUT",
        "Invalid percent-encoding in query parameters.",
        400,
      );
    }

    if (key === "root") {
      if (rootRaw !== undefined) {
        throw new L1IpcError(
          "INVALID_INPUT",
          'Duplicate query parameter "root".',
          400,
        );
      }
      rootRaw = val;
    } else if (key === "path") {
      if (pathRaw !== undefined) {
        throw new L1IpcError(
          "INVALID_INPUT",
          'Duplicate query parameter "path".',
          400,
        );
      }
      pathRaw = val;
    }
  }

  if (rootRaw === undefined || !rootRaw) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Query parameter "root" is required.',
      400,
    );
  }
  if (pathRaw === undefined || !pathRaw) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Query parameter "path" is required.',
      400,
    );
  }

  return {
    root: rootRaw === "head" ? null : rootRaw,
    path: pathRaw,
  };
}

function waitForDrain(
  res: ServerResponse,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || res.destroyed || res.writableEnded) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onStop);
      res.off("error", onStop);
      signal.removeEventListener("abort", onStop);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onStop = () => {
      cleanup();
      resolve(false);
    };
    res.once("drain", onDrain);
    res.once("close", onStop);
    res.once("error", onStop);
    signal.addEventListener("abort", onStop, { once: true });
  });
}

/**
 * Forward an `OpenBytes` stream to an HTTP `ServerResponse` with backpressure and clean cancellation.
 * Never appends JSON after headers have been sent.
 */
export async function pumpBytesToResponse(
  openBytes: OpenBytes,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  const isAborted = () => signal.aborted;
  const onAbort = () => {
    openBytes.cancel();
    if (!res.destroyed) res.destroy();
  };
  if (isAborted()) {
    onAbort();
    return;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of openBytes.bytes) {
      if (isAborted() || res.destroyed) {
        onAbort();
        return;
      }
      if (chunk.byteLength === 0) continue;
      if (!res.write(chunk)) {
        const canContinue = await waitForDrain(res, signal);
        if (!canContinue) {
          onAbort();
          return;
        }
      }
    }
    if (!isAborted() && !res.destroyed && !res.writableEnded) {
      res.end();
    }
  } catch {
    onAbort();
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
