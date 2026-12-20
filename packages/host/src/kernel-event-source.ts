import http, { type IncomingMessage } from "node:http";
import {
  buildTargetQuery,
  KernelApiError,
  KernelProtocolError,
  MAX_ERROR_RESPONSE_BYTES,
  parseFailureEnvelope,
  type Target,
} from "@ipab/kernel-client";
import {
  HostApiError,
  type CarRead,
  type EventFilter,
  type OpenBytes,
} from "@ipab/host-client";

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

/**
 * Open a dedicated, independent SSE connection to the verified local L0 kernel (`GET /v1/events`).
 * Resolves only after HTTP 200 + `text/event-stream` handshake completes (before the first frame).
 * Preserves L0 `KernelApiError` (400, 409 `events.invalidCursor`, etc.) on non-200 responses.
 */
export function openKernelEventStream(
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

  const query =
    filter.rawQuery !== undefined
      ? filter.rawQuery
      : `topics=${filter.topics}&sessions=${filter.sessions}`;
  const routePath = query.length > 0 ? `/v1/events?${query}` : "/v1/events";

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
      path: routePath,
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
      clearHandshakeTimer();
      const status = res.statusCode!;

      if (status !== 200) {
        void readKernelNonOkError(res, status).then((err) => {
          signal.removeEventListener("abort", onAbortDuringHandshake);
          settler.reject(err);
        });
        return;
      }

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
        bytes: res,
        cancel,
      });
    });

    req.end();
  });
}

/**
 * Forward `GET /v1/content/car` with an explicit `Range` header to L0 kernel so L0's
 * actual 0.3.0 behavior (200 or error) is preserved without synthesizing fake 206.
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
      path: `/v1/content/car?${query}`,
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
