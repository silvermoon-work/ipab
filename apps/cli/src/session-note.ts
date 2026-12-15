import { createHash } from "node:crypto";
import { HostError } from "./host-error.js";

export const MAX_SESSION_NOTE_CODE_POINTS = 4096;
export const MAX_SESSION_NOTE_UTF8_BYTES = 16384;
export const DEFAULT_SESSION_NOTE_HISTORY_LIMIT = 50;
export const MAX_SESSION_NOTE_HISTORY_LIMIT = 200;

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DISALLOWED_CONTROL_CHARS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export interface SessionNoteSnapshot {
  readonly note: string | null;
  readonly noteUpdatedAt: string | null;
  readonly noteVersion: number;
}

export interface SessionNoteEvent {
  readonly seq: number;
  readonly createdAt: string;
  readonly previousNote: string | null;
  readonly nextNote: string | null;
}

export interface SessionNoteResponse extends SessionNoteSnapshot {
  readonly sessionId: string;
}

export interface SetSessionNoteResult extends SessionNoteSnapshot {
  readonly sessionId: string;
  readonly changed: boolean;
  readonly event: SessionNoteEvent | null;
}

export type SessionNoteHistoryOrder = "desc" | "asc";

export interface SessionNoteHistoryParams {
  readonly limit?: number;
  readonly order?: SessionNoteHistoryOrder;
  readonly beforeSeq?: number;
  readonly afterSeq?: number;
}

export interface NormalizedSessionNoteHistoryParams {
  readonly limit: number;
  readonly order: SessionNoteHistoryOrder;
  readonly beforeSeq?: number;
  readonly afterSeq?: number;
}

export interface SessionNoteHistoryResponse extends SessionNoteSnapshot {
  readonly sessionId: string;
  readonly totalEvents: number;
  readonly order: SessionNoteHistoryOrder;
  readonly events: readonly SessionNoteEvent[];
  readonly nextCursorSeq: number | null;
}

export const EMPTY_SESSION_NOTE_SNAPSHOT: SessionNoteSnapshot = Object.freeze({
  note: null,
  noteUpdatedAt: null,
  noteVersion: 0,
});

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Derive a deterministic RFC 4122 v5-bit UUID for legacy v1/v2 session records
 * that lacked a runId.
 */
export function deriveLegacySessionUuid(
  legacySessionId: string,
  openedAt?: string | null,
): string {
  const digest = createHash("sha256")
    .update(
      `ipab:legacy-session:v1:${legacySessionId}:${openedAt ?? ""}`,
      "utf8",
    )
    .digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function normalizeSessionNote(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new HostError(
      'Field "note" must be a string or null.',
      2,
      "VALIDATION_ERROR",
      "session",
    );
  }
  if (DISALLOWED_CONTROL_CHARS.test(raw)) {
    throw new HostError(
      "Session note contains disallowed control characters.",
      2,
      "VALIDATION_ERROR",
      "session",
    );
  }
  const trimmed = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (trimmed.length === 0) return null;

  const codePoints = Array.from(trimmed).length;
  const utf8Bytes = Buffer.byteLength(trimmed, "utf8");
  if (
    codePoints > MAX_SESSION_NOTE_CODE_POINTS ||
    utf8Bytes > MAX_SESSION_NOTE_UTF8_BYTES
  ) {
    throw new HostError(
      `Session note exceeds maximum length (${MAX_SESSION_NOTE_CODE_POINTS} characters / ${MAX_SESSION_NOTE_UTF8_BYTES} UTF-8 bytes).`,
      2,
      "NOTE_TOO_LONG",
      "session",
      {
        maxCodePoints: MAX_SESSION_NOTE_CODE_POINTS,
        maxUtf8Bytes: MAX_SESSION_NOTE_UTF8_BYTES,
        codePoints,
        utf8Bytes,
      },
    );
  }
  return trimmed;
}

export function parseExpectedNoteVersion(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new HostError(
      'Field "expectedNoteVersion" must be a non-negative integer.',
      2,
      "VALIDATION_ERROR",
      "session",
    );
  }
  return raw;
}

export function normalizeSessionNoteHistoryParams(raw: {
  readonly limit?: unknown;
  readonly order?: unknown;
  readonly beforeSeq?: unknown;
  readonly afterSeq?: unknown;
}): NormalizedSessionNoteHistoryParams {
  let order: SessionNoteHistoryOrder = "desc";
  if (raw.order !== undefined) {
    if (raw.order !== "desc" && raw.order !== "asc") {
      throw new HostError(
        'Parameter "order" must be "desc" or "asc".',
        2,
        "VALIDATION_ERROR",
        "session",
      );
    }
    order = raw.order;
  }

  let limit = DEFAULT_SESSION_NOTE_HISTORY_LIMIT;
  if (raw.limit !== undefined) {
    if (
      typeof raw.limit !== "number" ||
      !Number.isSafeInteger(raw.limit) ||
      raw.limit < 1 ||
      raw.limit > MAX_SESSION_NOTE_HISTORY_LIMIT
    ) {
      throw new HostError(
        `Parameter "limit" must be an integer between 1 and ${MAX_SESSION_NOTE_HISTORY_LIMIT}.`,
        2,
        "VALIDATION_ERROR",
        "session",
      );
    }
    limit = raw.limit;
  }

  let beforeSeq: number | undefined;
  if (raw.beforeSeq !== undefined) {
    if (
      typeof raw.beforeSeq !== "number" ||
      !Number.isSafeInteger(raw.beforeSeq) ||
      raw.beforeSeq < 1
    ) {
      throw new HostError(
        'Parameter "beforeSeq" must be a positive integer (>= 1).',
        2,
        "VALIDATION_ERROR",
        "session",
      );
    }
    beforeSeq = raw.beforeSeq;
  }

  let afterSeq: number | undefined;
  if (raw.afterSeq !== undefined) {
    if (
      typeof raw.afterSeq !== "number" ||
      !Number.isSafeInteger(raw.afterSeq) ||
      raw.afterSeq < 0
    ) {
      throw new HostError(
        'Parameter "afterSeq" must be a non-negative integer (>= 0).',
        2,
        "VALIDATION_ERROR",
        "session",
      );
    }
    afterSeq = raw.afterSeq;
  }

  if (beforeSeq !== undefined && afterSeq !== undefined) {
    throw new HostError(
      'Parameters "beforeSeq" and "afterSeq" cannot be used together.',
      2,
      "VALIDATION_ERROR",
      "session",
    );
  }
  if (beforeSeq !== undefined && order !== "desc") {
    throw new HostError(
      'Parameter "beforeSeq" can only be used with order="desc".',
      2,
      "VALIDATION_ERROR",
      "session",
    );
  }
  if (afterSeq !== undefined && order !== "asc") {
    throw new HostError(
      'Parameter "afterSeq" can only be used with order="asc".',
      2,
      "VALIDATION_ERROR",
      "session",
    );
  }

  return {
    limit,
    order,
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    ...(afterSeq !== undefined ? { afterSeq } : {}),
  };
}

export function isSqliteBusyError(cause: unknown): boolean {
  if (cause && typeof cause === "object") {
    const errcode = (cause as { errcode?: unknown }).errcode;
    if (typeof errcode === "number") {
      const primary = errcode & 0xff;
      if (primary === 5 || primary === 6) return true;
    }
    const code = (cause as { code?: unknown }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
    const msg = (cause as { message?: unknown }).message;
    if (
      typeof msg === "string" &&
      /\bSQLITE_BUSY\b|\bSQLITE_LOCKED\b|database is locked/i.test(msg)
    ) {
      return true;
    }
  }
  return false;
}
