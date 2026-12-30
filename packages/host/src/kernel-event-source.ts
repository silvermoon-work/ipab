import http, { type IncomingMessage } from "node:http";
import {
  buildEventsQuery,
  buildTargetQuery,
  KernelApiError,
  KernelProtocolError,
  MAX_ERROR_RESPONSE_BYTES,
  parseFailureEnvelope,
  SseFrameParser,
  type KernelSseEvent,
  type Target,
} from "@ipab/kernel-client";
import {
  HostApiError,
  type CarRead,
  type EventFilter,
  type OpenBytes,
} from "@ipab/host-client";
import { MAIN_ROOT_ID } from "./kernel-abi.js";
import { parseCursor } from "./l1-reconciler.js";

export const DEFAULT_SSE_HANDSHAKE_TIMEOUT_MS = 5_000;

async function readBoundedErrorBody(
  res: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of res) {
    const chunk = Buffer.from(raw as Uint8Array);
    total += chunk.length;
    if (total > maxBytes) {
      res.destroy();
      throw new HostApiError(
        "BAD_GATEWAY",
        "Kernel error response exceeded maximum size.",
        502,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function readKernelNonOkError(
  res: IncomingMessage,
  status: number,
): Promise<Error> {
  try {
    const errBuf = await readBoundedErrorBody(res, MAX_ERROR_RESPONSE_BYTES);
    return parseFailureEnvelope(errBuf, status, res.headers);
  } catch (err) {
    if (err instanceof KernelApiError || err instanceof HostApiError) {
      return err;
    }
    if (err instanceof KernelProtocolError) {
      return new HostApiError("BAD_GATEWAY", err.message, 502);
    }
    return new HostApiError("BAD_GATEWAY", String(err), 502);
  }
}

function createSettler<T>(
  resolve: (value: T) => void,
  reject: (err: unknown) => void,
) {
  let settled = false;
  return {
    resolve(value: T) {
      if (settled) return;
      settled = true;
      resolve(value);
    },
    reject(err: unknown) {
      if (settled) return;
      settled = true;
      reject(err);
    },
  };
}

function headerStr(
  headers: http.IncomingHttpHeaders,
  name: string,
): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

function isSseMediaType(contentType: string | string[] | undefined): boolean {
  return (
    typeof contentType === "string" &&
    contentType.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream"
  );
}

function isCarMediaType(contentType: string | string[] | undefined): boolean {
  return (
    typeof contentType === "string" &&
    /^application\/vnd\.ipld\.car\s*;\s*version=1$/i.test(contentType.trim())
  );
}

async function* projectKernelEvents(
  res: IncomingMessage,
  cancel: () => void,
  lastEventId: string | undefined,
): AsyncGenerator<Uint8Array> {
  const parser = new SseFrameParser();
  let previous: ReturnType<typeof parseCursor> | undefined;
  const project = ({ id, event, data }: KernelSseEvent): Uint8Array => {
    const cursor = parseCursor(id);
    const checkpoint = event === "events.checkpoint";
    if (
      previous === undefined
        ? !checkpoint
        : previous.boot !== cursor.boot ||
          cursor.seq < previous.seq ||
          (cursor.seq === previous.seq && !checkpoint)
    ) {
      throw new KernelProtocolError("Kernel SSE cursor is out of order.");
    }
    previous = cursor;
    let projected: unknown = data;
    if (event === "content.headChanged") {
      if (data.rootId !== MAIN_ROOT_ID) {
        throw new KernelProtocolError(
          "Kernel emitted a head change for an unexpected root.",
        );
      }
      projected = { previousHead: data.previousHead, headCid: data.headCid };
    }
    return Buffer.from(
      `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(projected)}\n\n`,
    );
  };
  try {
    if (lastEventId !== undefined) previous = parseCursor(lastEventId);
    for await (const chunk of res) {
      for (const event of parser.push(chunk as Buffer)) yield project(event);
    }
    for (const event of parser.finish()) yield project(event);
    if (previous === undefined) {
      throw new KernelProtocolError("Missing initial Kernel SSE checkpoint.");
    }
  } finally {
    cancel();
  }
}

/**
 * Open a dedicated, independent SSE connection to the verified local L0 kernel (`GET /v2/events`).
 * Resolves only after HTTP 200 + `text/event-stream` handshake completes (before the first frame).
 * Preserves L0 `KernelApiError` (400, 409 `events.invalidCursor`, etc.) on non-200 responses.
 */
export async function openKernelEventStream(
  endpoint: string,
  filter: EventFilter,
  signal: AbortSignal,
  handshakeTimeoutMs = DEFAULT_SSE_HANDSHAKE_TIMEOUT_MS,
): Promise<OpenBytes> {
  if (signal.aborted) {
    return Promise.reject(
      new HostApiError("ABORTED", "Event stream request was aborted.", 499),
    );
  }

  let query: string;
  try {
    query = buildEventsQuery(
      filter.topics.split(","),
      filter.sessions.split(","),
      [MAIN_ROOT_ID],
    );
  } catch (error) {
    if (!(error instanceof KernelProtocolError)) throw error;
    throw new HostApiError("INVALID_INPUT", error.message, 400);
  }

  const headers: Record<string, string> = {
    Host: "localhost",
    Connection: "close",
    Accept: "text/event-stream",
  };
  if (filter.lastEventId !== undefined) {
    headers["Last-Event-ID"] = filter.lastEventId;
  }

  return new Promise<OpenBytes>((resolve, reject) => {
    const settler = createSettler(resolve, reject);

    const req = http.request({
      socketPath: endpoint,
      method: "GET",
      path: `/v2/events?${query}`,
      headers,
      agent: false,
    });

    const clearHandshakeTimer = () => {
      if (timer) clearTimeout(timer);
    };

    const onAbortDuringHandshake = () => {
      clearHandshakeTimer();
      req.destroy();
      settler.reject(
        new HostApiError("ABORTED", "Event stream request was aborted.", 499),
      );
    };

    const timer =
      handshakeTimeoutMs > 0
        ? setTimeout(() => {
            signal.removeEventListener("abort", onAbortDuringHandshake);
            req.destroy();
            settler.reject(
              new HostApiError(
                "GATEWAY_TIMEOUT",
                "Kernel SSE handshake timed out.",
                504,
              ),
            );
          }, handshakeTimeoutMs)
        : null;
    timer?.unref();

    signal.addEventListener("abort", onAbortDuringHandshake, { once: true });

    req.on("error", (err) => {
      clearHandshakeTimer();
      signal.removeEventListener("abort", onAbortDuringHandshake);
      settler.reject(
        new HostApiError(
          "BAD_GATEWAY",
          `Kernel SSE connection failed: ${err.message}`,
          502,
        ),
      );
    });

    req.on("response", (res) => {
      const status = res.statusCode!;

      if (status !== 200) {
        void readKernelNonOkError(res, status).then((err) => {
          clearHandshakeTimer();
          signal.removeEventListener("abort", onAbortDuringHandshake);
          settler.reject(err);
        });
        return;
      }

      clearHandshakeTimer();
      if (!isSseMediaType(res.headers["content-type"])) {
        signal.removeEventListener("abort", onAbortDuringHandshake);
        res.destroy();
        req.destroy();
        settler.reject(
          new HostApiError(
            "BAD_GATEWAY",
            "Kernel SSE endpoint returned unexpected media type.",
            502,
          ),
        );
        return;
      }

      signal.removeEventListener("abort", onAbortDuringHandshake);

      let cancelled = false;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        signal.removeEventListener("abort", cancel);
        res.destroy();
        req.destroy();
      };

      const cleanupSignal = () => {
        signal.removeEventListener("abort", cancel);
      };
      res.once("end", cleanupSignal);
      res.once("close", cleanupSignal);
      res.once("error", cleanupSignal);
      signal.addEventListener("abort", cancel, { once: true });

      settler.resolve({
        bytes: projectKernelEvents(res, cancel, filter.lastEventId),
        cancel,
      });
    });

    req.end();
  });
}

/**
 * Forward `GET /v2/content/car` with an explicit `Range` header without synthesizing a 206.
 */
export function openKernelCarWithRange(
  endpoint: string,
  target: Target,
  range: string,
  signal: AbortSignal,
): Promise<CarRead> {
  if (signal.aborted) {
    return Promise.reject(
      new HostApiError("ABORTED", "CAR download request was aborted.", 499),
    );
  }
  const query = buildTargetQuery(target);
  return new Promise<CarRead>((resolve, reject) => {
    const settler = createSettler(resolve, reject);
    const req = http.request({
      socketPath: endpoint,
      method: "GET",
      path: `/v2/content/car?${query}`,
      headers: {
        Host: "localhost",
        Connection: "close",
        Range: range,
      },
      agent: false,
    });

    const onAbort = () => {
      req.destroy();
      settler.reject(
        new HostApiError("ABORTED", "CAR download request was aborted.", 499),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      settler.reject(
        new HostApiError(
          "BAD_GATEWAY",
          `Kernel CAR connection failed: ${err.message}`,
          502,
        ),
      );
    });

    req.on("response", (res) => {
      const status = res.statusCode!;
      if (status !== 200) {
        void readKernelNonOkError(res, status).then((err) => {
          signal.removeEventListener("abort", onAbort);
          settler.reject(err);
        });
        return;
      }

      const rootCid = headerStr(res.headers, "ipab-root-cid");
      const nodeCid = headerStr(res.headers, "ipab-node-cid");
      if (
        !rootCid ||
        !nodeCid ||
        !isCarMediaType(res.headers["content-type"])
      ) {
        signal.removeEventListener("abort", onAbort);
        res.destroy();
        req.destroy();
        settler.reject(
          new HostApiError(
            "BAD_GATEWAY",
            "Missing required CAR download headers from kernel.",
            502,
          ),
        );
        return;
      }

      signal.removeEventListener("abort", onAbort);

      let cancelled = false;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        signal.removeEventListener("abort", cancel);
        res.destroy();
        req.destroy();
      };
      const cleanup = () => {
        signal.removeEventListener("abort", cancel);
      };
      res.once("end", cleanup);
      res.once("close", cleanup);
      res.once("error", cleanup);
      signal.addEventListener("abort", cancel, { once: true });

      settler.resolve({
        rootCid,
        nodeCid,
        bytes: res,
        cancel,
      });
    });

    req.end();
  });
}
