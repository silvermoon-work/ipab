import type { IncomingHttpHeaders } from "node:http";

export const MAX_ERROR_RESPONSE_BYTES = 16 * 1024;

/**
 * Protocol/transport framing error distinct from a valid typed `HostFailureError`.
 * Structurally compatible with `@ipab/kernel-client`'s `KernelProtocolError`.
 */
export class HostProtocolError extends Error {
  readonly httpStatus: number | undefined;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "HostProtocolError";
    this.httpStatus = httpStatus;
  }
}

function assertNoDuplicateKeys(text: string): void {
  const len = text.length;
  let i = 0;

  function skipWs(): void {
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  }

  function readString(): string {
    const start = i;
    i += 1; // opening '"'
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x5c) {
        i += 2;
      } else if (c === 0x22) {
        i += 1;
        const value = JSON.parse(text.slice(start, i)) as string;
        if (/[\uD800-\uDFFF]/u.test(value)) {
          throw new HostProtocolError(
            "Invalid Unicode surrogate in JSON string",
          );
        }
        return value;
      } else {
        i += 1;
      }
    }
    throw new HostProtocolError("Unterminated JSON string");
  }

  function scanValue(): void {
    skipWs();
    if (i >= len) {
      throw new HostProtocolError("Unexpected end of JSON input");
    }
    const c = text.charCodeAt(i);
    if (c === 0x7b) {
      i += 1;
      skipWs();
      const keys = new Set<string>();
      if (i < len && text.charCodeAt(i) === 0x7d) {
        i += 1;
        return;
      }
      while (i < len) {
        skipWs();
        if (text.charCodeAt(i) !== 0x22) {
          throw new HostProtocolError("Expected string key in JSON object");
        }
        const key = readString();
        if (keys.has(key)) {
          throw new HostProtocolError(`Duplicate JSON object key: "${key}"`);
        }
        keys.add(key);
        skipWs();
        if (text.charCodeAt(i) !== 0x3a) {
          throw new HostProtocolError("Expected ':' after JSON object key");
        }
        i += 1;
        scanValue();
        skipWs();
        const sep = text.charCodeAt(i);
        if (sep === 0x2c) {
          i += 1;
        } else if (sep === 0x7d) {
          i += 1;
          return;
        } else {
          throw new HostProtocolError("Expected ',' or '}' in JSON object");
        }
      }
      throw new HostProtocolError("Unterminated JSON object");
    }
    if (c === 0x5b) {
      i += 1;
      skipWs();
      if (i < len && text.charCodeAt(i) === 0x5d) {
        i += 1;
        return;
      }
      while (i < len) {
        scanValue();
        skipWs();
        const sep = text.charCodeAt(i);
        if (sep === 0x2c) {
          i += 1;
        } else if (sep === 0x5d) {
          i += 1;
          return;
        } else {
          throw new HostProtocolError("Expected ',' or ']' in JSON array");
        }
      }
      throw new HostProtocolError("Unterminated JSON array");
    }
    if (c === 0x22) {
      readString();
      return;
    }
    const start = i;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (
        ch === 0x20 ||
        ch === 0x09 ||
        ch === 0x0a ||
        ch === 0x0d ||
        ch === 0x2c ||
        ch === 0x5d ||
        ch === 0x7d
      ) {
        break;
      }
      i += 1;
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      const num = Number(text.slice(start, i));
      if (
        !Number.isFinite(num) ||
        (Number.isInteger(num) && !Number.isSafeInteger(num))
      ) {
        throw new HostProtocolError("Non-finite or unsafe JSON number");
      }
    }
  }

  scanValue();
  skipWs();
  if (i !== len) {
    throw new HostProtocolError("Trailing characters after JSON value");
  }
}

/**
 * Strict JSON parser for ABI wire envelopes: rejects oversized payloads,
 * UTF-8 BOM, invalid UTF-8, duplicate object keys, lone surrogates, unsafe integers,
 * and malformed JSON.
 */
export function parseStrictJson(
  raw: Buffer | Uint8Array | string,
  maxBytes = MAX_ERROR_RESPONSE_BYTES,
): unknown {
  const buf =
    typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw);
  if (buf.byteLength > maxBytes) {
    throw new HostProtocolError(
      `JSON payload exceeds limit (${String(buf.byteLength)} > ${String(maxBytes)} bytes)`,
    );
  }
  if (
    buf.byteLength >= 3 &&
    buf[0] === 0xef &&
    buf[1] === 0xbb &&
    buf[2] === 0xbf
  ) {
    throw new HostProtocolError("UTF-8 BOM is forbidden in ABI JSON payloads");
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    assertNoDuplicateKeys(text);
    return JSON.parse(text) as unknown;
  } catch (err) {
    if (err instanceof HostProtocolError) throw err;
    throw new HostProtocolError(
      `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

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
  "temporaryRoot.forbidden",
  "temporaryRoot.gone",
  "temporaryRoot.limit",
  "temporaryRoot.protectionUnavailable",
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
  "temporaryRoot.forbidden": 403,
  "temporaryRoot.gone": 410,
  "temporaryRoot.limit": 429,
  "temporaryRoot.protectionUnavailable": 503,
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
  let parsed: unknown;
  try {
    parsed = parseStrictJson(raw, MAX_ERROR_RESPONSE_BYTES);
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
