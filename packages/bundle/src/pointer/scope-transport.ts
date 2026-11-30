import { ServiceError } from "./protocol.js";

export const MAX_WIRE_BYTES = 128 * 1024;
const REQUEST_MS = 30_000;
const GET_ATTEMPT_MS = 8_000;
const BACKOFF_MS = [200, 500];
const retryStatus = new Set([502, 503, 504]);
const unknownWrite =
  "Write outcome unknown; inspect the operation state before resuming.";
const transient = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const permanent = new Set([
  "ENOTFOUND",
  "EPROTO",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// Inspect codes, never messages, addresses, headers, or the complete error tree.
function transportCodes(failure: unknown) {
  const pending: unknown[] = [failure];
  const codes = new Set<string>();
  let retry = true;
  for (let visited = 0; pending.length && visited < 8; visited++) {
    const item = pending.shift();
    if (!item || typeof item !== "object") {
      retry = false;
      continue;
    }
    const code = "code" in item ? item.code : undefined;
    if (item instanceof Error && item.name === "AbortError") retry = false;
    if (item instanceof Error && item.name === "TimeoutError")
      codes.add("ETIMEDOUT");
    else if (typeof code === "string" && transient.has(code)) codes.add(code);
    else {
      if (typeof code === "string" && permanent.has(code)) codes.add(code);
      if (
        code !== undefined ||
        !("cause" in item || item instanceof AggregateError)
      )
        retry = false;
    }
    if ("cause" in item) pending.push(item.cause);
    if (item instanceof AggregateError)
      pending.push(...(item.errors as unknown[]).slice(0, 9));
  }
  return {
    codes: [...codes],
    retry: retry && !pending.length && codes.size > 0,
  };
}

export class ScopeApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "ScopeApiError";
    // Keep structured protocol details available without logging the response.
    Object.defineProperty(this, "body", { enumerable: false });
  }
}

function httpError(
  status: number,
  label: string,
  read: boolean,
  body?: unknown,
) {
  const detail =
    body && typeof body === "object" && "error" in body
      ? body.error
      : undefined;
  const raw =
    detail && typeof detail === "object" && "code" in detail
      ? detail.code
      : undefined;
  const code =
    typeof raw === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(raw)
      ? raw
      : "http_error";
  const advice =
    status >= 500
      ? read
        ? "Check service availability."
        : unknownWrite
      : status === 401 || status === 403
        ? "Check the service and authorization."
        : status === 404 || status === 410
          ? "Verify the Scope or Variable reference."
          : "Check the operation and current resource state.";
  return new ScopeApiError(
    status,
    code,
    `${label}: HTTP ${status} (${code}). ${advice}`,
    body,
  );
}

function backoff(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const abort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

// A custom fetch port may settle late after abort. Do not retain its response
// or allow it to extend the client's deadline.
async function fetchHeaders(
  url: string,
  init: RequestInit,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<Response> {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => {
      reject(new DOMException("Scope request aborted", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const headers = fetcher(url, { ...init, signal }).then((response) => {
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {});
        signal.throwIfAborted();
      }
      return response;
    });
    return await Promise.race([headers, interrupted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function scopeRequest<T>(
  origin: string,
  path: string,
  init: RequestInit,
  fetcher: typeof fetch,
  caller?: AbortSignal,
  decode?: (value: unknown, response: Response) => Promise<T>,
): Promise<T> {
  const read = init.method === "GET";
  const label = `Scope ${read ? "GET" : "write"} at ${origin}`;
  const deadline = performance.now() + REQUEST_MS;
  for (let attempt = 0; ; attempt++) {
    caller?.throwIfAborted();
    const timeout = new AbortController();
    const signal = caller
      ? AbortSignal.any([caller, timeout.signal])
      : timeout.signal;
    const timer = setTimeout(
      () => {
        timeout.abort();
      },
      Math.min(
        read ? GET_ATTEMPT_MS : REQUEST_MS,
        deadline - performance.now(),
      ),
    );
    const base = read ? BACKOFF_MS[attempt] : undefined;
    const wait =
      base === undefined ? undefined : base + Math.floor(Math.random() * 51);
    const canRetry = () =>
      wait !== undefined &&
      deadline - performance.now() >= GET_ATTEMPT_MS + wait;
    let failure: Error;
    try {
      const response = await fetchHeaders(origin + path, init, fetcher, signal);
      if (!response.ok) {
        if (retryStatus.has(response.status) && canRetry()) {
          void response.body?.cancel().catch(() => {});
          throw httpError(response.status, label, read);
        }
        let body: unknown;
        try {
          body = JSON.parse(await boundedText(response, signal)) as unknown;
        } catch {
          // A proxy error may be HTML, truncated, too large, or empty.
          // Its HTTP status still controls retry, authorization and CAS.
        }
        throw httpError(response.status, label, read, body);
      }
      const text = await boundedText(response, signal);
      signal.throwIfAborted();
      if (response.status === 204 && decode)
        return await decode(undefined, response);
      let value: unknown;
      try {
        value = JSON.parse(text) as unknown;
      } catch {
        throw new ServiceError(502, "invalid_json", "invalid JSON response");
      }
      return decode ? await decode(value, response) : (value as T);
    } catch (cause) {
      caller?.throwIfAborted();
      if (cause instanceof ScopeApiError) {
        if (!retryStatus.has(cause.status)) throw cause;
        failure = cause;
      } else if (cause instanceof ServiceError) {
        throw new ServiceError(
          cause.status,
          cause.code,
          `${label}: ${cause.message}. ${read ? "Check the service response." : unknownWrite}`,
        );
      } else {
        const { codes, retry } = timeout.signal.aborted
          ? { codes: ["ETIMEDOUT"], retry: true }
          : transportCodes(cause);
        failure = new Error(
          `${label}: transport failure${codes.length ? ` (${codes.join(", ")})` : ""}. ` +
            (read ? "Check connectivity to the Scope service." : unknownWrite),
        );
        if (!retry) throw failure;
      }
    } finally {
      clearTimeout(timer);
    }
    if (wait === undefined || !canRetry()) throw failure;
    await backoff(wait, caller);
    caller?.throwIfAborted();
    if (deadline - performance.now() < GET_ATTEMPT_MS) throw failure;
  }
}

export async function boundedText(
  response: Response | Request,
  signal?: AbortSignal,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) cancel();
    for (;;) {
      signal?.throwIfAborted();
      const part = await reader.read();
      signal?.throwIfAborted();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_WIRE_BYTES) {
        cancel();
        throw new ServiceError(413, "too_large", "wire body exceeds 128 KiB");
      }
      chunks.push(part.value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ServiceError(400, "invalid_utf8", "body must be valid UTF-8");
  }
}
