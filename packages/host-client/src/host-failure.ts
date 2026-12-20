import type { IncomingHttpHeaders } from "node:http";

export const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;

export const HOST_ABI_ERROR_CODES = [
  "protocol.invalidRequest",
  "protocol.invalidRange",
  "trust.invalidSignature",
  "trust.untrusted",
  "protocol.unknownRoute",
  "content.notFound",
  "session.notFound",
  "protocol.wrongMethod",
  "protocol.timeout",
  "content.headConflict",
  "content.pathConflict",
  "content.incomplete",
  "session.notRunning",
  "events.invalidCursor",
  "trust.generationConflict",
  "trust.epochConflict",
  "trust.counterConflict",
  "protocol.tooLarge",
  "protocol.unsupportedMedia",
  "content.unsatisfiedRange",
  "content.wrongKind",
  "content.invalidGraph",
  "content.digestMismatch",
  "session.invalidProgram",
  "session.invalidOffset",
  "trust.invalidCredential",
  "protocol.headersTooLarge",
  "kernel.internalError",
  "storage.failure",
  "session.startFailed",
  "session.channelFailed",
  "kernel.busy",
  "trust.unavailable",
  "session.timeout",
  "storage.full",
] as const;

export type HostAbiErrorCode = (typeof HOST_ABI_ERROR_CODES)[number];

const HOST_ABI_ERROR_CODE_SET = new Set<string>(HOST_ABI_ERROR_CODES);

export const HOST_ABI_ERROR_CODE_HTTP_STATUS: Readonly<
  Record<HostAbiErrorCode, number>
> = Object.freeze({
  "protocol.invalidRequest": 400,
  "protocol.invalidRange": 400,
  "trust.invalidSignature": 403,
  "trust.untrusted": 403,
  "protocol.unknownRoute": 404,
  "content.notFound": 404,
  "session.notFound": 404,
  "protocol.wrongMethod": 405,
  "protocol.timeout": 408,
  "content.headConflict": 409,
  "content.pathConflict": 409,
  "content.incomplete": 409,
  "session.notRunning": 409,
  "events.invalidCursor": 409,
  "trust.generationConflict": 409,
  "trust.epochConflict": 409,
  "trust.counterConflict": 409,
  "protocol.tooLarge": 413,
  "protocol.unsupportedMedia": 415,
  "content.unsatisfiedRange": 416,
  "content.wrongKind": 422,
  "content.invalidGraph": 422,
  "content.digestMismatch": 422,
  "session.invalidProgram": 422,
  "session.invalidOffset": 422,
  "trust.invalidCredential": 422,
  "protocol.headersTooLarge": 431,
  "kernel.internalError": 500,
  "storage.failure": 500,
  "session.startFailed": 502,
  "session.channelFailed": 502,
  "kernel.busy": 503,
  "trust.unavailable": 503,
  "session.timeout": 504,
  "storage.full": 507,
});

export type HostAbiDetail =
  | { kind: "field"; pointer: string }
  | { kind: "head"; actual: string }
  | { kind: "path"; index: number; actual: string | null }
  | { kind: "missing"; cids: string[] }
  | { kind: "cursor"; earliest: string; current: string }
  | { kind: "authority"; generation: string; epoch: string };

/**
 * Typed error representing a valid ABI §8 Failure envelope returned over Host IPC.
 * Structurally compatible with `@ipab/kernel-client`'s `KernelApiError` without depending on it.
 */
export class HostFailureError extends Error {
  readonly code: HostAbiErrorCode;
  readonly httpStatus: number;
  readonly detail: HostAbiDetail | null;
  readonly allow: string | undefined;
  readonly contentRange: string | undefined;

  constructor(options: {
    code: HostAbiErrorCode;
    message: string;
    httpStatus: number;
    detail: HostAbiDetail | null;
    allow?: string | undefined;
    contentRange?: string | undefined;
  }) {
    super(
      `${options.code} (HTTP ${String(options.httpStatus)}): ${options.message}`,
    );
    this.name = "HostFailureError";
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.detail = options.detail;
    this.allow = options.allow;
    this.contentRange = options.contentRange;
  }
}

export interface HostFailureErrorLike extends Error {
  readonly code: HostAbiErrorCode;
  readonly httpStatus: number;
  readonly detail: HostAbiDetail | null;
  readonly allow?: string | undefined;
  readonly contentRange?: string | undefined;
}

export function isHostFailureError(err: unknown): err is HostFailureErrorLike {
  if (err instanceof HostFailureError) return true;
  if (!(err instanceof Error)) return false;
  const candidate = err as Partial<HostFailureErrorLike>;
  return (
    typeof candidate.code === "string" &&
    HOST_ABI_ERROR_CODE_SET.has(candidate.code) &&
    typeof candidate.httpStatus === "number" &&
    "detail" in candidate
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateDetail(value: unknown): HostAbiDetail | null {
  if (!isPlainObject(value) || typeof value.kind !== "string") {
    return null;
  }
  const keyCount = Object.keys(value).length;
  switch (value.kind) {
    case "field":
      return keyCount === 2 && typeof value.pointer === "string"
        ? { kind: "field", pointer: value.pointer }
        : null;
    case "head":
      return keyCount === 2 && typeof value.actual === "string"
        ? { kind: "head", actual: value.actual }
        : null;
    case "path":
      return keyCount === 3 &&
        typeof value.index === "number" &&
        Number.isInteger(value.index) &&
        value.index >= 0 &&
        value.index <= 0xffffffff &&
        "actual" in value &&
        (value.actual === null || typeof value.actual === "string")
        ? { kind: "path", index: value.index, actual: value.actual }
        : null;
    case "missing":
      return keyCount === 2 &&
        Array.isArray(value.cids) &&
        value.cids.length <= 64 &&
        value.cids.every((c): c is string => typeof c === "string")
        ? { kind: "missing", cids: value.cids }
        : null;
    case "cursor":
      return keyCount === 3 &&
        typeof value.earliest === "string" &&
        typeof value.current === "string"
        ? { kind: "cursor", earliest: value.earliest, current: value.current }
        : null;
    case "authority":
      return keyCount === 3 &&
        typeof value.generation === "string" &&
        typeof value.epoch === "string"
        ? {
            kind: "authority",
            generation: value.generation,
            epoch: value.epoch,
          }
        : null;
    default:
      return null;
  }
}

function headerToString(v: string | string[] | undefined): string | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.join(", ");
  return undefined;
}

/**
 * Parse and strictly validate an ABI §8 Failure HTTP response body.
 * Returns `null` if the envelope is malformed or not a valid ABI failure.
 */
export function parseHostFailureEnvelope(
  raw: Buffer | Uint8Array,
  httpStatus: number,
  headers: IncomingHttpHeaders,
): HostFailureError | null {
  if (raw.byteLength > MAX_ERROR_RESPONSE_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (
    !isPlainObject(parsed) ||
    Object.keys(parsed).length !== 1 ||
    !isPlainObject(parsed.error)
  ) {
    return null;
  }
  const errObj = parsed.error;
  if (
    Object.keys(errObj).length !== 3 ||
    typeof errObj.code !== "string" ||
    typeof errObj.message !== "string" ||
    !("detail" in errObj)
  ) {
    return null;
  }
  if (!HOST_ABI_ERROR_CODE_SET.has(errObj.code)) {
    return null;
  }
  const code = errObj.code as HostAbiErrorCode;
  if (HOST_ABI_ERROR_CODE_HTTP_STATUS[code] !== httpStatus) {
    return null;
  }
  let detail: HostAbiDetail | null;
  if (errObj.detail === null) {
    detail = null;
  } else {
    detail = validateDetail(errObj.detail);
    if (detail === null) {
      return null;
    }
  }
  return new HostFailureError({
    code,
    message: errObj.message,
    httpStatus,
    detail,
    allow: headerToString(headers.allow),
    contentRange: headerToString(headers["content-range"]),
  });
}
