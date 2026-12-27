import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MAX_IPC_BODY_BYTES,
  MEDIA_TYPE_CAR_V1,
  MEDIA_TYPE_JSON,
  MEDIA_TYPE_OCTET_STREAM,
  parseStrictJson,
  type OpenBytes,
} from "@ipab/host-client";
import { GatewayHttpError } from "./errors.js";

export const MAX_REQUEST_TARGET_BYTES = 8 * 1024;
export const MAX_HEADERS_COUNT = 64;
export const MAX_HEADERS_BYTES = 16 * 1024;
export const MAX_GATEWAY_JSON_BYTES = MAX_IPC_BODY_BYTES; // 2 MiB

export interface ParsedOriginTarget {
  readonly rawPath: string;
  readonly rawSearch: string;
}

/**
 * Strictly validate raw HTTP/1.1 origin-form request-target:
 * - Must begin with `/` (no absolute-form `https://...`, no authority-form)
 * - Length <= 8 KiB
 * - No `#` fragment, no `..` dot segments, no encoded slash/backslash/null (`%2f`, `%5c`, `%00`), no control chars
 */
export function parseRawOriginTarget(
  rawUrl: string | undefined,
  method?: string,
): ParsedOriginTarget {
  if (!rawUrl || !rawUrl.startsWith("/")) {
    throw new GatewayHttpError(
      "INVALID_TARGET",
      "Request target must be in origin-form.",
      400,
    );
  }
  if (Buffer.byteLength(rawUrl, "utf8") > MAX_REQUEST_TARGET_BYTES) {
    throw new GatewayHttpError(
      "INVALID_TARGET",
      "Request target exceeded maximum length.",
      414,
    );
  }
  const hasControlChar = Array.from(rawUrl).some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
  const qIdx = rawUrl.indexOf("?");
  const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const rawSearch = qIdx === -1 ? "" : rawUrl.slice(qIdx);
  const isContentDownload =
    method === "GET" &&
    (rawPath === "/v1/content/file" || rawPath === "/v1/content/car");
  // The shared content query parser rejects literal fragments as INVALID_INPUT.
  if (
    rawPath.includes("#") ||
    (!isContentDownload && rawSearch.includes("#")) ||
    hasControlChar
  ) {
    throw new GatewayHttpError(
      "INVALID_TARGET",
      "Request target contains forbidden characters.",
      400,
    );
  }

  if (
    rawPath.includes("\\") ||
    rawPath.includes("//") ||
    /%2f|%5c|%00/i.test(rawPath)
  ) {
    throw new GatewayHttpError(
      "INVALID_TARGET",
      "Request path contains forbidden traversal or encoded separator.",
      400,
    );
  }

  for (const segment of rawPath.split("/")) {
    if (segment === "." || segment === "..") {
      throw new GatewayHttpError(
        "INVALID_TARGET",
        "Request path must not contain dot segments.",
        400,
      );
    }
  }

  return { rawPath, rawSearch };
}

/**
 * Validate HTTP/1.1 framing rules on an authenticated request:
 * - Header count <= 64, total raw header bytes <= 16 KiB (431)
 * - No `Expect` header (417)
 * - No `Upgrade` header (426)
 * - No non-identity `Content-Encoding` (415)
 */
export function validateGatewayRequestHeaders(req: IncomingMessage): void {
  const rawHeaders = req.rawHeaders;
  const headerCount = rawHeaders.length / 2;
  if (headerCount > MAX_HEADERS_COUNT) {
    throw new GatewayHttpError(
      "HEADERS_TOO_LARGE",
      "Request header count exceeded maximum.",
      431,
    );
  }
  let totalHeaderBytes = 0;
  for (const h of rawHeaders) {
    totalHeaderBytes += Buffer.byteLength(h, "utf8") + 2;
    if (totalHeaderBytes > MAX_HEADERS_BYTES) {
      throw new GatewayHttpError(
        "HEADERS_TOO_LARGE",
        "Request headers exceeded maximum size.",
        431,
      );
    }
  }

  if (req.headers.expect !== undefined) {
    throw new GatewayHttpError(
      "EXPECTATION_FAILED",
      "Expect header is not supported.",
      417,
    );
  }

  if (req.headers.upgrade !== undefined) {
    throw new GatewayHttpError(
      "UPGRADE_REQUIRED",
      "Protocol upgrade is not supported on Gateway.",
      426,
    );
  }

  const ce = req.headers["content-encoding"];
  if (ce !== undefined) {
    const val = (Array.isArray(ce) ? ce.join(",") : ce).trim().toLowerCase();
    if (val !== "" && val !== "identity") {
      throw new GatewayHttpError(
        "UNSUPPORTED_MEDIA_TYPE",
        "Non-identity Content-Encoding is not supported.",
        415,
      );
    }
  }
}

export function assertGatewayMediaType(
  req: IncomingMessage,
  kind: "json" | "octet-stream" | "car",
): void {
  const raw = req.headers["content-type"];
  if (typeof raw !== "string") {
    throw new GatewayHttpError(
      "UNSUPPORTED_MEDIA_TYPE",
      "Missing Content-Type header.",
      415,
    );
  }
  if (kind === "car") {
    if (!/^application\/vnd\.ipld\.car\s*;\s*version=1$/i.test(raw.trim())) {
      throw new GatewayHttpError(
        "UNSUPPORTED_MEDIA_TYPE",
        `Expected Content-Type "${MEDIA_TYPE_CAR_V1}".`,
        415,
      );
    }
    return;
  }
  const base = raw.split(";", 1)[0]!.trim().toLowerCase();
  const expected = kind === "json" ? MEDIA_TYPE_JSON : MEDIA_TYPE_OCTET_STREAM;
  if (base !== expected) {
    throw new GatewayHttpError(
      "UNSUPPORTED_MEDIA_TYPE",
      `Expected Content-Type "${expected}".`,
      415,
    );
  }
}

export async function readGatewayJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const clRaw = req.headers["content-length"];
  if (typeof clRaw === "string") {
    const cl = Number(clRaw);
    if (!Number.isSafeInteger(cl) || cl < 0) {
      throw new GatewayHttpError(
        "INVALID_INPUT",
        "Invalid Content-Length.",
        400,
      );
    }
    if (cl > MAX_GATEWAY_JSON_BYTES) {
      throw new GatewayHttpError(
        "PAYLOAD_TOO_LARGE",
        `Request body exceeded ${String(MAX_GATEWAY_JSON_BYTES)} bytes.`,
        413,
      );
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_GATEWAY_JSON_BYTES) {
      throw new GatewayHttpError(
        "PAYLOAD_TOO_LARGE",
        `Request body exceeded ${String(MAX_GATEWAY_JSON_BYTES)} bytes.`,
        413,
      );
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks, total);
  if (raw.byteLength === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = parseStrictJson(raw, MAX_GATEWAY_JSON_BYTES);
  } catch (err) {
    throw new GatewayHttpError(
      "INVALID_INPUT",
      `Malformed JSON body: ${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new GatewayHttpError(
      "INVALID_INPUT",
      "JSON request body must be an object.",
      400,
    );
  }
  return parsed as Record<string, unknown>;
}

export function sendGatewayJson(
  res: ServerResponse,
  statusCode: number,
  data: unknown,
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(data), "utf8");
  if (body.byteLength > MAX_GATEWAY_JSON_BYTES) {
    throw new GatewayHttpError(
      "BAD_GATEWAY",
      "Gateway JSON response exceeded maximum size.",
      502,
    );
  }
  res.writeHead(statusCode, {
    "Content-Type": MEDIA_TYPE_JSON,
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export async function* gateUploadStream(
  req: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
  gate?: () => Promise<boolean>,
): AsyncIterable<Uint8Array> {
  const iter = req[Symbol.asyncIterator]();
  const isAborted = (): boolean => signal.aborted;
  try {
    for (;;) {
      if (isAborted()) {
        throw new GatewayHttpError(
          "MEMBERSHIP_REVOKED",
          "Upload aborted by Gateway membership fence.",
          403,
        );
      }
      if (gate && !(await gate())) {
        throw new GatewayHttpError(
          "MEMBERSHIP_REVOKED",
          "Upload rejected by Gateway membership fence before chunk read.",
          403,
        );
      }
      const next = await iter.next();
      if (isAborted()) {
        throw new GatewayHttpError(
          "MEMBERSHIP_REVOKED",
          "Upload aborted by Gateway membership fence.",
          403,
        );
      }
      if (gate && !(await gate())) {
        throw new GatewayHttpError(
          "MEMBERSHIP_REVOKED",
          "Upload rejected by Gateway membership fence after chunk read.",
          403,
        );
      }
      if (next.done) break;
      yield next.value;
    }
  } finally {
    await iter.return?.().catch(() => {});
  }
}

export async function pumpGatewayStream(
  source: OpenBytes,
  res: ServerResponse,
  signal: AbortSignal,
  gate?: () => Promise<boolean>,
): Promise<void> {
  const onAbort = () => {
    source.cancel();
    if (!res.destroyed) {
      res.destroy();
    }
  };
  if (signal.aborted) {
    onAbort();
    return;
  }
  const isClosed = (): boolean =>
    signal.aborted || res.destroyed || res.writableEnded;
  signal.addEventListener("abort", onAbort, { once: true });
  const onClose = () => {
    source.cancel();
  };
  res.once("close", onClose);
  const iter = source.bytes[Symbol.asyncIterator]();
  try {
    for (;;) {
      if (isClosed()) {
        source.cancel();
        break;
      }
      if (gate && !(await gate())) {
        onAbort();
        break;
      }
      const next = await iter.next();
      if (next.done) break;
      if (isClosed()) {
        source.cancel();
        break;
      }
      if (gate && !(await gate())) {
        onAbort();
        break;
      }
      if (!res.write(next.value)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off("drain", done);
            res.off("close", done);
            res.off("error", done);
            resolve();
          };
          res.once("drain", done);
          res.once("close", done);
          res.once("error", done);
        });
        if (gate && !(await gate())) {
          onAbort();
          break;
        }
      }
    }
    if (!isClosed()) {
      res.end();
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    res.off("close", onClose);
    await iter.return?.().catch(() => {});
  }
}
