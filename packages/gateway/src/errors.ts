import type { ServerResponse } from "node:http";
import {
  HostApiError,
  HostError,
  isHostFailureError,
  L1IpcError,
  MAX_ERROR_RESPONSE_BYTES,
  MEDIA_TYPE_JSON,
  RemoteError,
} from "@ipab/host-client";

export class GatewayHttpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "GatewayHttpError";
  }
}

const SAFE_ERROR_CODES = new Set([
  "REMOTE_FORBIDDEN",
  "UNAUTHORIZED",
  "MEMBERSHIP_REVOKED",
  "MEMBERSHIP_UNAVAILABLE",
  "INVALID_INPUT",
  "INVALID_TARGET",
  "PAYLOAD_TOO_LARGE",
  "HEADERS_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "EXPECTATION_FAILED",
  "UPGRADE_REQUIRED",
  "METHOD_NOT_ALLOWED",
  "NOT_FOUND",
  "TOO_MANY_REQUESTS",
  "SERVICE_UNAVAILABLE",
  "BAD_GATEWAY",
  "HOST_STOPPING",
  "CONFLICT",
  "ABORTED",
]);

function sanitizeErrorMessage(code: string, rawMessage: string): string {
  // Never leak local filesystem paths, PEM/DER blocks, stack traces, or socket addresses.
  if (
    rawMessage.includes("-----BEGIN") ||
    rawMessage.includes("\n    at ") ||
    /[A-Za-z]:\\/.test(rawMessage) ||
    /\/(?:home|Users|tmp|var|etc|run)\//.test(rawMessage)
  ) {
    return `Gateway request failed (${code}).`;
  }
  const trimmed = rawMessage.replace(/[\r\n\t]+/g, " ").trim();
  if (!trimmed) return `Gateway request failed (${code}).`;
  return trimmed.length > 512 ? `${trimmed.slice(0, 509)}...` : trimmed;
}

export function sendGatewayError(res: ServerResponse, cause: unknown): void {
  if (res.writableEnded || res.destroyed) return;

  let statusCode: number;
  let payload: Record<string, unknown>;

  if (isHostFailureError(cause)) {
    statusCode = cause.httpStatus;
    const detail = (cause as { detail?: unknown }).detail;
    const prefix = `${cause.code} (HTTP ${String(cause.httpStatus)}): `;
    const rawMessage = cause.message.startsWith(prefix)
      ? cause.message.slice(prefix.length)
      : cause.message;
    payload = {
      error: {
        code: cause.code,
        message: sanitizeErrorMessage(cause.code, rawMessage),
        detail: detail ?? null,
      },
    };
  } else if (cause instanceof HostApiError) {
    statusCode = cause.statusCode;
    payload = {
      error: {
        code: cause.code,
        message: sanitizeErrorMessage(cause.code, cause.message),
        ...(cause.details ? { details: cause.details } : {}),
      },
    };
  } else if (cause instanceof GatewayHttpError) {
    statusCode = cause.statusCode;
    payload = {
      error: {
        code: cause.code,
        message: sanitizeErrorMessage(cause.code, cause.message),
        ...(cause.details ? { details: cause.details } : {}),
      },
    };
  } else if (cause instanceof L1IpcError) {
    statusCode = cause.statusCode;
    payload = {
      error: {
        code: cause.code,
        message: sanitizeErrorMessage(cause.code, cause.message),
      },
    };
  } else if (cause instanceof RemoteError || cause instanceof HostError) {
    statusCode =
      cause.code === "REMOTE_FORBIDDEN"
        ? 403
        : cause.code === "INVALID_ARGUMENT"
          ? 400
          : 500;
    payload = {
      error: {
        code: SAFE_ERROR_CODES.has(cause.code) ? cause.code : "INTERNAL_ERROR",
        message: sanitizeErrorMessage(cause.code, cause.message),
      },
    };
  } else {
    statusCode = 500;
    payload = {
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal gateway error.",
      },
    };
  }

  let body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.length > MAX_ERROR_RESPONSE_BYTES) {
    body = Buffer.from(
      JSON.stringify({
        error: {
          code: "INTERNAL_ERROR",
          message: "Error response exceeded maximum size.",
        },
      }),
      "utf8",
    );
  }

  if (!res.headersSent) {
    res.writeHead(statusCode, {
      "Content-Type": MEDIA_TYPE_JSON,
      "Content-Length": String(body.length),
      "Cache-Control": "no-store",
    });
  }
  res.end(body);
}
