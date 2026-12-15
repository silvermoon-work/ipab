import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ContentBundleError,
  isValidSnapshotId,
  readBundleCardPreview,
  readBundleCardPreviews,
  readBundleSnapshot,
  readBundleThumbnail,
  type BundleCardPreview,
  type BundleCardPreviewBatchItem,
  type ReadBundleCardPreviewOptions,
  type ReadBundleCardPreviewsOptions,
  type ReadBundleSnapshotOptions,
  type ReadBundleThumbnailOptions,
} from "@ipab/bundle";
import { CID } from "multiformats/cid";
import { allowedLoopbackHost } from "./daemon-static-assets.js";

export const PREVIEW_THUMBNAIL_ROUTE_PREFIX = "/ui/preview/thumbnail/" as const;
export const PREVIEW_SNAPSHOT_ROUTE_PREFIX = "/ui/preview/snapshot/" as const;
export const DEFAULT_MAX_PREVIEW_CIDS_PER_SCOPE = 2_048;
export const DEFAULT_CARD_PREVIEW_CACHE_ENTRIES = 512;
export const DAEMON_API_PREVIEW_SCOPE_ID = "daemon-api:global" as const;

// eslint-disable-next-line no-control-regex -- Intentional validation against ASCII control chars and NUL.
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const FORBIDDEN_RAW_CID_PATTERN = /[\\/]|%2f|%5c|%00/i;

function canonicalizeCidString(cid: string): string {
  return CID.parse(cid).toV1().toString();
}

function tryCanonicalizeCidString(cid: string): string | null {
  try {
    return CID.parse(cid).toV1().toString();
  } catch {
    return null;
  }
}

export function buildPreviewThumbnailUrl(
  baseOrigin: string | undefined,
  canonicalCid: string,
): string {
  if (!baseOrigin) return "";
  const normalizedOrigin = baseOrigin.endsWith("/")
    ? baseOrigin.slice(0, -1)
    : baseOrigin;
  return `${normalizedOrigin}${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${canonicalCid}`;
}

export function buildPreviewSnapshotUrl(
  canonicalCid: string,
  snapshotId: string,
  baseOrigin?: string,
): string {
  const path = `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${canonicalCid}/${snapshotId}`;
  if (!baseOrigin) return path;
  const normalizedOrigin = baseOrigin.endsWith("/")
    ? baseOrigin.slice(0, -1)
    : baseOrigin;
  return `${normalizedOrigin}${path}`;
}

/**
 * Scope-bound authorization table for `/ui/preview/thumbnail/<bundleCid>`.
 * Prevents unauthenticated local CID probing while allowing sandboxed `<img>` loads
 * without embedding bearer tokens in URLs.
 */
export class PreviewThumbnailRegistry {
  private readonly maxPerScope: number;
  private readonly scopes = new Map<string, Set<string>>();
  private readonly cidRefCounts = new Map<string, number>();

  constructor(maxPerScope = DEFAULT_MAX_PREVIEW_CIDS_PER_SCOPE) {
    if (!Number.isSafeInteger(maxPerScope) || maxPerScope < 1) {
      throw new RangeError(
        "PreviewThumbnailRegistry maxPerScope must be a positive safe integer.",
      );
    }
    this.maxPerScope = maxPerScope;
  }

  authorize(scopeId: string, cid: string): string {
    if (typeof scopeId !== "string" || scopeId.length === 0) {
      throw new TypeError(
        "PreviewThumbnailRegistry scopeId must be a non-empty string.",
      );
    }
    const canonical = canonicalizeCidString(cid);
    let scopeSet = this.scopes.get(scopeId);
    if (!scopeSet) {
      scopeSet = new Set<string>();
      this.scopes.set(scopeId, scopeSet);
    }
    if (scopeSet.has(canonical)) {
      scopeSet.delete(canonical);
      scopeSet.add(canonical);
      return canonical;
    }
    while (scopeSet.size >= this.maxPerScope) {
      const oldest = scopeSet.values().next().value;
      if (oldest === undefined) break;
      scopeSet.delete(oldest);
      this.decrementRef(oldest);
    }
    scopeSet.add(canonical);
    this.cidRefCounts.set(
      canonical,
      (this.cidRefCounts.get(canonical) ?? 0) + 1,
    );
    return canonical;
  }

  revokeScope(scopeId: string): void {
    const scopeSet = this.scopes.get(scopeId);
    if (!scopeSet) return;
    for (const cid of scopeSet) {
      this.decrementRef(cid);
    }
    this.scopes.delete(scopeId);
  }

  isAuthorized(cid: string): boolean {
    const canonical = tryCanonicalizeCidString(cid);
    if (canonical === null) return false;
    return (this.cidRefCounts.get(canonical) ?? 0) > 0;
  }

  scopeSize(scopeId: string): number {
    return this.scopes.get(scopeId)?.size ?? 0;
  }

  clear(): void {
    this.scopes.clear();
    this.cidRefCounts.clear();
  }

  private decrementRef(cid: string): void {
    const current = this.cidRefCounts.get(cid);
    if (current === undefined || current <= 1) {
      this.cidRefCounts.delete(cid);
    } else {
      this.cidRefCounts.set(cid, current - 1);
    }
  }
}

function isCacheableCardPreview(preview: BundleCardPreview): boolean {
  return (
    preview.degradedReason !== "PREVIEW_UNAVAILABLE" &&
    preview.degradedReason !== "THUMBNAIL_UNAVAILABLE"
  );
}

/**
 * In-memory LRU cache for immutable, deterministic `BundleCardPreview` metadata.
 * Never caches transient offline/unavailable outcomes or thumbnail binary bytes.
 */
export class BundleCardPreviewCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, BundleCardPreview>();

  constructor(maxEntries = DEFAULT_CARD_PREVIEW_CACHE_ENTRIES) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(
        "BundleCardPreviewCache maxEntries must be a positive safe integer.",
      );
    }
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  has(cid: string): boolean {
    const canonical = tryCanonicalizeCidString(cid);
    return canonical !== null && this.entries.has(canonical);
  }

  get(cid: string): BundleCardPreview | undefined {
    const canonical = tryCanonicalizeCidString(cid);
    if (canonical === null) return undefined;
    const hit = this.entries.get(canonical);
    if (!hit) return undefined;
    this.entries.delete(canonical);
    this.entries.set(canonical, hit);
    return hit;
  }

  set(preview: BundleCardPreview): boolean {
    if (!isCacheableCardPreview(preview)) {
      return false;
    }
    const canonical = canonicalizeCidString(preview.cid);
    if (this.entries.has(canonical)) {
      this.entries.delete(canonical);
    } else {
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(canonical, preview);
    return true;
  }

  delete(cid: string): boolean {
    const canonical = tryCanonicalizeCidString(cid);
    return canonical !== null ? this.entries.delete(canonical) : false;
  }

  clear(): void {
    this.entries.clear();
  }

  async getOrRead(
    rootCid: CID,
    options: ReadBundleCardPreviewOptions,
  ): Promise<BundleCardPreview> {
    const mode = options.mode ?? "graceful";
    const canonical = rootCid.toV1();
    const key = canonical.toString();
    if (mode === "graceful") {
      const cached = this.get(key);
      if (cached) return cached;
    }
    const preview = await readBundleCardPreview(canonical, options);
    if (mode === "graceful") {
      this.set(preview);
    }
    return preview;
  }

  async getOrReadBatch(
    rootCids: readonly CID[],
    options: ReadBundleCardPreviewsOptions,
  ): Promise<readonly BundleCardPreviewBatchItem[]> {
    const mode = options.mode ?? "graceful";
    if (mode !== "graceful" || rootCids.length === 0) {
      return readBundleCardPreviews(rootCids, options);
    }

    const inputKeys: string[] = [];
    const resultsByKey = new Map<string, BundleCardPreviewBatchItem>();
    const missedCids: CID[] = [];
    const seenMissed = new Set<string>();

    for (const rootCid of rootCids) {
      const canonical = CID.decode(Uint8Array.from(rootCid.bytes)).toV1();
      const key = canonical.toString();
      inputKeys.push(key);
      if (resultsByKey.has(key)) continue;
      const cached = this.get(key);
      if (cached) {
        resultsByKey.set(
          key,
          Object.freeze({ ok: true, cid: key, preview: cached }),
        );
      } else if (!seenMissed.has(key)) {
        seenMissed.add(key);
        missedCids.push(canonical);
      }
    }

    if (missedCids.length > 0) {
      const fetched = await readBundleCardPreviews(missedCids, options);
      for (const item of fetched) {
        if (item.ok) {
          this.set(item.preview);
        }
        resultsByKey.set(item.cid, item);
      }
    }

    return Object.freeze(inputKeys.map((key) => resultsByKey.get(key)!));
  }
}

export interface PreviewThumbnailHandlerOptions {
  readonly registry: PreviewThumbnailRegistry;
  readonly resolveCid: ReadBundleThumbnailOptions["resolveCid"];
  readonly getPort?: (() => number | null) | undefined;
  readonly limits?: ReadBundleThumbnailOptions["limits"];
}

export interface PreviewSnapshotHandlerOptions {
  readonly registry: PreviewThumbnailRegistry;
  readonly resolveCid: ReadBundleSnapshotOptions["resolveCid"];
  readonly getPort?: (() => number | null) | undefined;
  readonly limits?: ReadBundleSnapshotOptions["limits"];
}

function writePreviewError(
  response: ServerResponse,
  statusCode: number,
  code: string,
  errorMessage: string,
  extraHeaders: Record<string, string> = {},
): void {
  response
    .writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
      ...extraHeaders,
    })
    .end(JSON.stringify({ code, message: errorMessage }));
}

function etagMatches(
  ifNoneMatchHeader: string | string[] | undefined,
  etag: string,
): boolean {
  if (ifNoneMatchHeader === undefined) return false;
  const raw = Array.isArray(ifNoneMatchHeader)
    ? ifNoneMatchHeader.join(",")
    : ifNoneMatchHeader;
  for (const part of raw.split(",")) {
    const candidate = part.trim();
    if (candidate === "*") return true;
    const normalized = candidate.startsWith("W/")
      ? candidate.slice(2).trim()
      : candidate;
    if (normalized === etag) return true;
  }
  return false;
}

function mapThumbnailErrorStatus(error: unknown): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
} {
  if (error instanceof ContentBundleError) {
    switch (error.code) {
      case "LIMIT_EXCEEDED":
        return { status: 413, code: error.code, message: error.message };
      case "CONTENT_INVALID": {
        const isUnsupportedMedia =
          error.message.includes("Unsupported thumbnail MIME") ||
          error.message.includes("does not match");
        return {
          status: isUnsupportedMedia ? 415 : 404,
          code: error.code,
          message: error.message,
        };
      }
      case "REFERENCE_INVALID":
      case "MANIFEST_INVALID":
      case "PATH_INVALID":
        return { status: 404, code: error.code, message: error.message };
      case "CONTENT_UNAVAILABLE":
      case "ABORTED":
        return { status: 503, code: error.code, message: error.message };
      default:
        return { status: 400, code: error.code, message: error.message };
    }
  }
  return {
    status: 503,
    code: "CONTENT_UNAVAILABLE",
    message:
      error instanceof Error
        ? error.message
        : "Cannot read bundle preview thumbnail.",
  };
}

export async function handlePreviewThumbnailRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: PreviewThumbnailHandlerOptions,
): Promise<boolean> {
  const rawUrl = request.url ?? "/";
  const rawPathname = rawUrl.split(/[?#]/, 1)[0] ?? "/";
  if (!rawPathname.startsWith(PREVIEW_THUMBNAIL_ROUTE_PREFIX)) {
    return false;
  }

  const port = options.getPort?.() ?? request.socket.localPort;
  if (!allowedLoopbackHost(request.headers.host, port)) {
    writePreviewError(
      response,
      403,
      "FORBIDDEN",
      "Forbidden: invalid Host header.",
    );
    return true;
  }

  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    writePreviewError(
      response,
      405,
      "METHOD_NOT_ALLOWED",
      "Method Not Allowed",
      {
        allow: "GET, HEAD, OPTIONS",
      },
    );
    return true;
  }

  if (method === "OPTIONS") {
    response
      .writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      })
      .end();
    return true;
  }

  const rest = rawPathname.slice(PREVIEW_THUMBNAIL_ROUTE_PREFIX.length);
  if (rest.length === 0 || FORBIDDEN_RAW_CID_PATTERN.test(rest)) {
    writePreviewError(
      response,
      400,
      "INVALID_CID",
      "Invalid preview thumbnail CID.",
    );
    return true;
  }

  let decodedCid: string;
  try {
    decodedCid = decodeURIComponent(rest);
  } catch {
    writePreviewError(
      response,
      400,
      "INVALID_CID",
      "Malformed preview thumbnail CID.",
    );
    return true;
  }

  if (
    decodedCid.length === 0 ||
    decodedCid.includes("/") ||
    decodedCid.includes("\\") ||
    CONTROL_CHAR_PATTERN.test(decodedCid)
  ) {
    writePreviewError(
      response,
      400,
      "INVALID_CID",
      "Invalid preview thumbnail CID.",
    );
    return true;
  }

  let parsedCid: CID;
  let canonicalCid: string;
  try {
    parsedCid = CID.parse(decodedCid).toV1();
    canonicalCid = parsedCid.toString();
  } catch {
    writePreviewError(
      response,
      400,
      "INVALID_CID",
      "Invalid preview thumbnail CID.",
    );
    return true;
  }

  if (!options.registry.isAuthorized(canonicalCid)) {
    writePreviewError(
      response,
      403,
      "FORBIDDEN",
      "Preview thumbnail CID is not authorized in any active scope.",
    );
    return true;
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) {
      controller.abort(new Error("Client disconnected."));
    }
  };
  request.once("close", onClose);
  try {
    const thumbnail = await readBundleThumbnail(parsedCid, {
      resolveCid: options.resolveCid,
      signal: controller.signal,
      ...(options.limits ? { limits: options.limits } : {}),
    });

    const etag = `"${canonicalCid}"`;
    const commonSuccessHeaders: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, max-age=31536000, immutable",
      etag,
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "cross-origin",
      "access-control-allow-origin": "*",
    };

    if (etagMatches(request.headers["if-none-match"], etag)) {
      response.writeHead(304, commonSuccessHeaders).end();
      return true;
    }

    response.writeHead(200, {
      "content-type": thumbnail.mimeType,
      "content-length": String(thumbnail.bytes.byteLength),
      ...commonSuccessHeaders,
    });
    response.end(method === "HEAD" ? undefined : thumbnail.bytes);
    return true;
  } catch (error) {
    if (!response.headersSent) {
      const mapped = mapThumbnailErrorStatus(error);
      writePreviewError(response, mapped.status, mapped.code, mapped.message);
    } else if (!response.writableEnded) {
      response.end();
    }
    return true;
  } finally {
    request.off("close", onClose);
  }
}

function mapSnapshotErrorStatus(error: unknown): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
} {
  if (error instanceof ContentBundleError) {
    switch (error.code) {
      case "SNAPSHOT_NOT_FOUND":
      case "REFERENCE_INVALID":
        return { status: 404, code: error.code, message: error.message };
      case "LIMIT_EXCEEDED":
        return { status: 413, code: error.code, message: error.message };
      case "CONTENT_INVALID":
      case "MANIFEST_INVALID":
      case "PATH_INVALID":
        return { status: 422, code: error.code, message: error.message };
      case "CONTENT_UNAVAILABLE":
      case "ABORTED":
        return { status: 503, code: error.code, message: error.message };
      default:
        return { status: 400, code: error.code, message: error.message };
    }
  }
  return {
    status: 503,
    code: "CONTENT_UNAVAILABLE",
    message:
      error instanceof Error
        ? error.message
        : "Cannot read bundle preview snapshot.",
  };
}

export async function handlePreviewSnapshotRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: PreviewSnapshotHandlerOptions,
): Promise<boolean> {
  const rawUrl = request.url ?? "/";
  const rawPathname = rawUrl.split(/[?#]/, 1)[0] ?? "/";
  if (!rawPathname.startsWith(PREVIEW_SNAPSHOT_ROUTE_PREFIX)) {
    return false;
  }

  const port = options.getPort?.() ?? request.socket.localPort;
  if (!allowedLoopbackHost(request.headers.host, port)) {
    writePreviewError(
      response,
      403,
      "FORBIDDEN",
      "Forbidden: invalid Host header.",
    );
    return true;
  }

  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    writePreviewError(
      response,
      405,
      "METHOD_NOT_ALLOWED",
      "Method Not Allowed",
      {
        allow: "GET, HEAD, OPTIONS",
      },
    );
    return true;
  }

  if (method === "OPTIONS") {
    response
      .writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      })
      .end();
    return true;
  }

  const rest = rawPathname.slice(PREVIEW_SNAPSHOT_ROUTE_PREFIX.length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex <= 0) {
    writePreviewError(
      response,
      400,
      "INVALID_SNAPSHOT_ID",
      "Invalid preview snapshot path.",
    );
    return true;
  }

  const rawCid = rest.slice(0, slashIndex);
  const rawSnapshotId = rest.slice(slashIndex + 1);

  if (rawCid.length === 0 || FORBIDDEN_RAW_CID_PATTERN.test(rawCid)) {
    writePreviewError(
      response,
      400,
      "INVALID_CID",
      "Invalid preview snapshot CID.",
    );
    return true;
  }

  let decodedCid: string;
  try {
    decodedCid = decodeURIComponent(rawCid);
  } catch {
    writePreviewError(
      response,
      400,
      "INVALID_CID",
      "Malformed preview snapshot CID.",
    );
    return true;
  }

  if (
    decodedCid.length === 0 ||
    decodedCid.includes("/") ||
    decodedCid.includes("\\") ||
    CONTROL_CHAR_PATTERN.test(decodedCid)
  ) {
    writePreviewError(
      response,
      400,
      "INVALID_CID",
      "Invalid preview snapshot CID.",
    );
    return true;
  }

  let parsedCid: CID;
  let canonicalCid: string;
  try {
    parsedCid = CID.parse(decodedCid).toV1();
    canonicalCid = parsedCid.toString();
  } catch {
    writePreviewError(
      response,
      400,
      "INVALID_CID",
      "Invalid preview snapshot CID.",
    );
    return true;
  }

  if (
    rawSnapshotId.length === 0 ||
    FORBIDDEN_RAW_CID_PATTERN.test(rawSnapshotId)
  ) {
    writePreviewError(
      response,
      400,
      "INVALID_SNAPSHOT_ID",
      "Invalid preview snapshot ID.",
    );
    return true;
  }

  let decodedSnapshotId: string;
  try {
    decodedSnapshotId = decodeURIComponent(rawSnapshotId);
  } catch {
    writePreviewError(
      response,
      400,
      "INVALID_SNAPSHOT_ID",
      "Malformed preview snapshot ID.",
    );
    return true;
  }

  if (
    CONTROL_CHAR_PATTERN.test(decodedSnapshotId) ||
    !isValidSnapshotId(decodedSnapshotId)
  ) {
    writePreviewError(
      response,
      400,
      "INVALID_SNAPSHOT_ID",
      "Invalid preview snapshot ID.",
    );
    return true;
  }

  if (!options.registry.isAuthorized(canonicalCid)) {
    writePreviewError(
      response,
      403,
      "FORBIDDEN",
      "Preview snapshot CID is not authorized in any active scope.",
    );
    return true;
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) {
      controller.abort(new Error("Client disconnected."));
    }
  };
  request.once("close", onClose);
  try {
    const snapshot = await readBundleSnapshot(parsedCid, decodedSnapshotId, {
      resolveCid: options.resolveCid,
      signal: controller.signal,
      ...(options.limits ? { limits: options.limits } : {}),
    });

    const isSvg = snapshot.mimeType === "image/svg+xml";
    const contentType = isSvg
      ? "image/svg+xml; charset=utf-8"
      : snapshot.mimeType;
    const contentSecurityPolicy = isSvg
      ? "default-src 'none'; style-src 'unsafe-inline'; sandbox"
      : "default-src 'none'; sandbox";
    const etag = `"${canonicalCid}:${decodedSnapshotId}"`;
    const commonSuccessHeaders: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "content-security-policy": contentSecurityPolicy,
      "cache-control": "private, max-age=31536000, immutable",
      etag,
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "cross-origin",
      "access-control-allow-origin": "*",
    };

    if (etagMatches(request.headers["if-none-match"], etag)) {
      response.writeHead(304, commonSuccessHeaders).end();
      return true;
    }

    response.writeHead(200, {
      "content-type": contentType,
      "content-length": String(snapshot.bytes.byteLength),
      ...commonSuccessHeaders,
    });
    response.end(method === "HEAD" ? undefined : snapshot.bytes);
    return true;
  } catch (error) {
    if (!response.headersSent) {
      const mapped = mapSnapshotErrorStatus(error);
      writePreviewError(response, mapped.status, mapped.code, mapped.message);
    } else if (!response.writableEnded) {
      response.end();
    }
    return true;
  } finally {
    request.off("close", onClose);
  }
}
