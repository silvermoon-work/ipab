import type { ByteRange, Target } from "./host-types.js";

export const MAX_IPC_BODY_BYTES = 2 * 1024 * 1024;
export const MEDIA_TYPE_JSON = "application/json";
export const MEDIA_TYPE_OCTET_STREAM = "application/octet-stream";
export const MEDIA_TYPE_CAR_V1 = "application/vnd.ipld.car; version=1";
export const MEDIA_TYPE_SSE = "text/event-stream";

export const MAX_EVENT_FILTER_ENTRIES = 128;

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

/**
 * Determine whether an error represents an unavailable L1 local transport
 * (`ENOENT` / `ECONNREFUSED`), never matching protocol/business `L1IpcError`.
 */
export function isL1TransportUnavailableError(err: unknown): boolean {
  if (err instanceof L1IpcError) return false;
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT" || code === "ECONNREFUSED") return true;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && cause !== err) {
    return isL1TransportUnavailableError(cause);
  }
  return false;
}

/**
 * Format an HTTP single-range `Range` header value (RFC 9110 / ABI §4.3).
 */
export function formatRangeHeader(range: ByteRange | string): string {
  if (typeof range === "string") {
    return range;
  }
  if ("suffix" in range) {
    return `bytes=-${range.suffix.toString()}`;
  }
  if (range.end !== undefined) {
    return `bytes=${range.start.toString()}-${range.end.toString()}`;
  }
  return `bytes=${range.start.toString()}-`;
}

/**
 * Encode `root=...&path=...` for `GET /v1/content/file` and `GET /v1/content/car`.
 */
export function buildTargetQuery(target: Target): string {
  const root = target.root === null ? "head" : encodeURIComponent(target.root);
  const encodedPath = encodeURIComponent(target.path);
  return `root=${root}&path=${encodedPath}`;
}

/**
 * Build and validate `topics=...&sessions=...` query string for `GET /v1/events`.
 */
export function buildEventsQuery(
  topics: readonly string[],
  sessions: readonly string[],
): string {
  if (topics.length === 0 || topics.length > MAX_EVENT_FILTER_ENTRIES) {
    throw new Error(
      `topics filter must contain 1..=${String(MAX_EVENT_FILTER_ENTRIES)} entries`,
    );
  }
  if (sessions.length === 0 || sessions.length > MAX_EVENT_FILTER_ENTRIES) {
    throw new Error(
      `sessions filter must contain 1..=${String(MAX_EVENT_FILTER_ENTRIES)} entries`,
    );
  }
  for (const t of topics) {
    if (!t || /[,&=#]/.test(t)) {
      throw new Error("Invalid topics filter entry");
    }
  }
  for (const s of sessions) {
    if (!s || /[,&=#]/.test(s)) {
      throw new Error("Invalid sessions filter entry");
    }
  }
  return `topics=${topics.join(",")}&sessions=${sessions.join(",")}`;
}
