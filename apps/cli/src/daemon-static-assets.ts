import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CID } from "multiformats/cid";
import type { SessionRegistry } from "./daemon-session-registry.js";

export type ParsedHttpRange =
  | { readonly kind: "full" }
  | {
      readonly kind: "partial";
      readonly start: number;
      readonly end: number;
      readonly length: number;
    }
  | { readonly kind: "unsatisfiable" };

/**
 * Parses an HTTP `Range` request header according to RFC 9110 §14.1.2.
 *
 * - Missing header -> `full` (`200 OK`)
 * - Multi-range (comma-separated) -> `full` (`200 OK`, ignored per RFC 9110)
 * - 0-byte representation with any single range -> `unsatisfiable` (`416`)
 * - Single valid byte range -> `partial` (`206 Partial Content`)
 * - Syntactically invalid or out-of-bounds single range -> `unsatisfiable` (`416`)
 */
export function parseHttpRangeHeader(
  header: string | undefined,
  totalSize: number,
): ParsedHttpRange {
  if (header === undefined) {
    return { kind: "full" };
  }
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) {
    return { kind: "unsatisfiable" };
  }
  const spec = trimmed.slice(6).trim();
  if (spec.length === 0) {
    return { kind: "unsatisfiable" };
  }
  const parts = spec.split(",");
  if (parts.length > 1) {
    return { kind: "full" };
  }
  if (totalSize === 0) {
    return { kind: "unsatisfiable" };
  }
  const single = parts[0]!.trim();
  const match = /^(\d*)-(\d*)$/.exec(single);
  if (!match) {
    return { kind: "unsatisfiable" };
  }
  const startRaw = match[1]!;
  const endRaw = match[2]!;
  if (startRaw.length === 0 && endRaw.length === 0) {
    return { kind: "unsatisfiable" };
  }

  let start: number;
  let end: number;
  if (startRaw.length === 0) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { kind: "unsatisfiable" };
    }
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else if (endRaw.length === 0) {
    start = Number(startRaw);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
      return { kind: "unsatisfiable" };
    }
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = Number(endRaw);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return { kind: "unsatisfiable" };
    }
    end = Math.min(end, totalSize - 1);
  }

  return {
    kind: "partial",
    start,
    end,
    length: end - start + 1,
  };
}

export const STATIC_ASSET_ROUTE_PREFIX = "/ui/r/" as const;
const PREVIEW_THUMBNAIL_CSP_PREFIX = "/ui/preview/thumbnail/" as const;
const PREVIEW_SNAPSHOT_CSP_PREFIX = "/ui/preview/snapshot/" as const;
const STATIC_CONTENT_CSP_PREFIX_PATTERN = /^\/ui\/s\/[0-9a-f]{48}\/[ad]\/$/;
export const DEFAULT_APP_ASSET_ROOT = "resources/mcp" as const;
export const DEFAULT_MAX_STATIC_ASSET_BYTES = 64 * 1024 * 1024;

// eslint-disable-next-line no-control-regex -- Intentional validation against ASCII control chars and NUL.
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const FORBIDDEN_RAW_PATH_PATTERN = /\\|%5c|%2f|%00/i;
const SAFE_CID_PATTERN = /^[A-Za-z0-9]+$/;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
});

export interface StaticAssetsHandlerOptions {
  readonly getPort?: (() => number | null) | undefined;
  readonly maxBytes?: number | undefined;
}

export interface StaticAssetCspPolicy {
  readonly allowEmbedFrames: boolean;
  readonly allowPreviewImages: boolean;
  readonly staticAssetsPrefix?: string | undefined;
  readonly staticDocumentPrefix?: string | undefined;
  readonly cacheControl: string;
}

export const DEFAULT_STATIC_ASSET_CSP_POLICY: StaticAssetCspPolicy =
  Object.freeze({
    allowEmbedFrames: false,
    allowPreviewImages: false,
    cacheControl: "private, max-age=31536000, immutable",
  });

export const EMBED_CAPABLE_ASSET_CACHE_CONTROL = "private, no-cache" as const;
export const STATIC_GRANT_ASSET_CACHE_CONTROL = "private, no-store" as const;

function sanitizeStaticContentCspPrefix(
  prefix: string | undefined,
  expectedBucket: "a" | "d",
): string | undefined {
  if (typeof prefix !== "string") return undefined;
  if (!STATIC_CONTENT_CSP_PREFIX_PATTERN.test(prefix)) return undefined;
  return prefix.endsWith(`/${expectedBucket}/`) ? prefix : undefined;
}

export function resolveStaticAssetCspPolicy(
  input?: Partial<StaticAssetCspPolicy>,
): StaticAssetCspPolicy {
  const allowEmbedFrames = input?.allowEmbedFrames === true;
  const allowPreviewImages = input?.allowPreviewImages === true;
  const staticAssetsPrefix = sanitizeStaticContentCspPrefix(
    input?.staticAssetsPrefix,
    "a",
  );
  const staticDocumentPrefix = sanitizeStaticContentCspPrefix(
    input?.staticDocumentPrefix,
    "d",
  );
  const hasStaticGrant =
    staticAssetsPrefix !== undefined || staticDocumentPrefix !== undefined;
  const defaultCacheControl = hasStaticGrant
    ? STATIC_GRANT_ASSET_CACHE_CONTROL
    : allowEmbedFrames || allowPreviewImages
      ? EMBED_CAPABLE_ASSET_CACHE_CONTROL
      : DEFAULT_STATIC_ASSET_CSP_POLICY.cacheControl;
  const cacheControl =
    typeof input?.cacheControl === "string" &&
    input.cacheControl.trim().length > 0
      ? input.cacheControl.trim()
      : defaultCacheControl;
  return {
    allowEmbedFrames,
    allowPreviewImages,
    ...(staticAssetsPrefix !== undefined ? { staticAssetsPrefix } : {}),
    ...(staticDocumentPrefix !== undefined ? { staticDocumentPrefix } : {}),
    cacheControl,
  };
}

export function normalizeRelativeAssetPath(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return null;
  }
  if (value.includes("\\") || value.startsWith("/")) {
    return null;
  }
  const segments: string[] = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      return null;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join("/") : null;
}

export function normalizeAssetRootPath(value: unknown): string | null {
  const normalized = normalizeRelativeAssetPath(value);
  if (normalized === null) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.length < 2 || segments[0] !== "resources") {
    return null;
  }
  if (segments.some((segment) => segment.startsWith("."))) {
    return null;
  }
  return normalized;
}

export function mimeTypeForAssetPath(relPath: string): string {
  const slashIdx = relPath.lastIndexOf("/");
  const fileName = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx <= 0) {
    return "application/octet-stream";
  }
  const ext = fileName.slice(dotIdx).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function parseSafeCanonicalCid(value: string | undefined): string | null {
  if (!value || !SAFE_CID_PATTERN.test(value)) {
    return null;
  }
  try {
    return CID.parse(value).toV1().toString();
  } catch {
    return null;
  }
}

function formatLoopbackPrefixSources(
  prefix: string,
  port: number,
  isLocalhost: boolean,
): string {
  const loopback = `http://127.0.0.1:${String(port)}${prefix}`;
  return isLocalhost
    ? `http://localhost:${String(port)}${prefix} ${loopback}`
    : loopback;
}

export function buildStaticAssetCsp(
  port: number | undefined,
  hostHeader?: string,
  canonicalCid?: string,
  policyInput?: Partial<StaticAssetCspPolicy>,
): string {
  const policy = resolveStaticAssetCspPolicy(policyInput);
  const safeCid = parseSafeCanonicalCid(canonicalCid);
  const hasValidPort =
    typeof port === "number" &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535;
  const normalizedHost = hostHeader?.toLowerCase() ?? "";
  const isLocalhost =
    hasValidPort && normalizedHost === `localhost:${String(port)}`;
  const hasMatchingLoopbackHost =
    hasValidPort && allowedLoopbackHost(hostHeader, port);
  const staticAssetsSources =
    hasValidPort && policy.staticAssetsPrefix
      ? ` ${formatLoopbackPrefixSources(policy.staticAssetsPrefix, port, isLocalhost)}`
      : "";
  let scopedSource = "'none'";
  let imgSources = `data: blob: 'none'`;
  let fontSources = `data: 'none'`;
  let mediaSources = `data: blob: 'none'`;
  let connectSources = "'none'";
  if (hasValidPort && safeCid !== null) {
    const origin = isLocalhost
      ? `http://localhost:${String(port)}`
      : `http://127.0.0.1:${String(port)}`;
    scopedSource = `${origin}${STATIC_ASSET_ROUTE_PREFIX}${safeCid}/`;
    const previewSources =
      policy.allowPreviewImages && hasMatchingLoopbackHost
        ? ` ${formatLoopbackPrefixSources(
            PREVIEW_THUMBNAIL_CSP_PREFIX,
            port,
            isLocalhost,
          )} ${formatLoopbackPrefixSources(
            PREVIEW_SNAPSHOT_CSP_PREFIX,
            port,
            isLocalhost,
          )}`
        : "";
    imgSources = `data: blob: ${scopedSource}${previewSources}${staticAssetsSources}`;
    fontSources = `data: ${scopedSource}${staticAssetsSources}`;
    mediaSources = `data: blob: ${scopedSource}${staticAssetsSources}`;
    connectSources = `${scopedSource}${staticAssetsSources}`;
  }
  const frameSrcParts: string[] = [];
  if (policy.allowEmbedFrames && hasValidPort) {
    frameSrcParts.push(
      `http://127.0.0.1:${String(port)}${STATIC_ASSET_ROUTE_PREFIX}`,
      `http://localhost:${String(port)}${STATIC_ASSET_ROUTE_PREFIX}`,
    );
  }
  if (policy.staticDocumentPrefix && hasValidPort) {
    frameSrcParts.push(
      formatLoopbackPrefixSources(
        policy.staticDocumentPrefix,
        port,
        isLocalhost,
      ),
    );
  }
  const frameSrc =
    frameSrcParts.length > 0 ? frameSrcParts.join(" ") : "'none'";
  return (
    `sandbox allow-scripts allow-forms; ` +
    `default-src 'none'; ` +
    `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${scopedSource}; ` +
    `style-src 'unsafe-inline' ${scopedSource}; ` +
    `img-src ${imgSources}; ` +
    `font-src ${fontSources}; ` +
    `media-src ${mediaSources}; ` +
    `worker-src blob: ${scopedSource}; ` +
    `connect-src ${connectSources}; ` +
    `frame-src ${frameSrc}; ` +
    `object-src 'none'; ` +
    `base-uri 'none'; ` +
    `form-action 'none'`
  );
}

export function allowedLoopbackHost(
  host: string | undefined,
  port: number | undefined,
): boolean {
  if (!host || !port || port <= 0) return false;
  const normalized = host.toLowerCase();
  return (
    normalized === `127.0.0.1:${String(port)}` ||
    normalized === `localhost:${String(port)}`
  );
}

function writePlain(
  response: ServerResponse,
  statusCode: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): void {
  response
    .writeHead(statusCode, {
      "content-type": "text/plain; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; frame-src 'none'; frame-ancestors 'none';",
      "x-frame-options": "DENY",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    })
    .end(body);
}

function decodeAndValidateSegments(
  rawSegments: readonly string[],
): string[] | null {
  const decodedSegments: string[] = [];
  for (const rawSegment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (
      decoded.length === 0 ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      CONTROL_CHAR_PATTERN.test(decoded)
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return decodedSegments;
}

export async function handleStaticAssetRequest(
  request: IncomingMessage,
  response: ServerResponse,
  registry: SessionRegistry,
  options: StaticAssetsHandlerOptions = {},
): Promise<boolean> {
  const rawUrl = request.url ?? "/";
  const rawPathname = rawUrl.split(/[?#]/, 1)[0] ?? "/";
  if (!rawPathname.startsWith(STATIC_ASSET_ROUTE_PREFIX)) {
    return false;
  }

  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    writePlain(response, 405, "Method Not Allowed", {
      allow: "GET, HEAD, OPTIONS",
    });
    return true;
  }

  const port = options.getPort?.() ?? request.socket.localPort;
  if (!allowedLoopbackHost(request.headers.host, port)) {
    writePlain(response, 403, "Forbidden: invalid Host header.");
    return true;
  }

  if (method === "OPTIONS") {
    response
      .writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
        "access-control-allow-headers": "*",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      })
      .end();
    return true;
  }

  const grants = new URLSearchParams(rawUrl.slice(rawPathname.length)).getAll(
    "viewGrant",
  );
  const hasGrantParam = grants.length > 0;
  const resolveGrant = () => {
    if (grants.length !== 1) return null;
    if (typeof registry.resolveViewGrant === "function") {
      return registry.resolveViewGrant(grants[0]!, rawPathname);
    }
    return registry.verifyViewGrant(grants[0]!, rawPathname)
      ? { allowEmbedFrames: true, allowPreviewImages: false }
      : null;
  };
  if (hasGrantParam && resolveGrant() === null) {
    writePlain(response, 404, "Not Found");
    return true;
  }
  const rest = rawPathname.slice(STATIC_ASSET_ROUTE_PREFIX.length);
  if (rest.length === 0) {
    writePlain(response, 404, "Not Found");
    return true;
  }

  const slashIdx = rest.indexOf("/");
  const rawCid = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const rawRel = slashIdx === -1 ? null : rest.slice(slashIdx + 1);

  if (rawCid.length === 0) {
    writePlain(response, 404, "Not Found");
    return true;
  }

  let decodedCid: string;
  try {
    decodedCid = decodeURIComponent(rawCid);
  } catch {
    writePlain(response, 404, "Not Found");
    return true;
  }

  let canonicalCid: string;
  try {
    canonicalCid = CID.parse(decodedCid).toV1().toString();
  } catch {
    writePlain(response, 404, "Not Found");
    return true;
  }

  if (!registry.hasActiveAssetBundleCid(canonicalCid)) {
    writePlain(response, 404, "Not Found");
    return true;
  }

  if (rawRel === null) {
    response
      .writeHead(307, {
        location: `${STATIC_ASSET_ROUTE_PREFIX}${encodeURIComponent(canonicalCid)}/`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      })
      .end();
    return true;
  }

  let relPath: string;
  if (rawRel === "") {
    relPath = "index.html";
  } else {
    if (FORBIDDEN_RAW_PATH_PATTERN.test(rawRel)) {
      writePlain(response, 400, "Bad Request");
      return true;
    }
    if (rawRel.endsWith("/")) {
      const prefixSegments = rawRel.slice(0, -1).split("/");
      if (decodeAndValidateSegments(prefixSegments) === null) {
        writePlain(response, 400, "Bad Request");
        return true;
      }
      writePlain(response, 404, "Not Found");
      return true;
    }
    const decodedSegments = decodeAndValidateSegments(rawRel.split("/"));
    if (decodedSegments === null || decodedSegments.length === 0) {
      writePlain(response, 400, "Bad Request");
      return true;
    }
    relPath = decodedSegments.join("/");
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_STATIC_ASSET_BYTES;
  const abortController = new AbortController();
  const onDisconnect = () => {
    if (!response.writableEnded) {
      abortController.abort(new Error("Client disconnected."));
    }
  };
  if (typeof request.on === "function") {
    request.on("close", onDisconnect);
  }
  if (typeof response.on === "function") {
    response.on("close", onDisconnect);
  }

  try {
    let result: Awaited<
      ReturnType<SessionRegistry["readActiveAssetBundleFile"]>
    >;
    try {
      result = await registry.readActiveAssetBundleFile(canonicalCid, relPath, {
        maxBytes,
        signal: abortController.signal,
      });
    } catch (cause) {
      if (abortController.signal.aborted) {
        return true;
      }
      throw cause;
    }

    if (abortController.signal.aborted) {
      return true;
    }

    if (result.kind === "not-found" || result.kind === "directory") {
      writePlain(response, 404, "Not Found");
      return true;
    }
    if (result.kind === "too-large") {
      writePlain(response, 413, "Payload Too Large");
      return true;
    }

    const totalSize =
      result.kind === "file" ? result.bytes.byteLength : result.size;
    if (totalSize > maxBytes) {
      writePlain(response, 413, "Payload Too Large");
      return true;
    }

    let cspPolicyInput: Partial<StaticAssetCspPolicy> = {
      allowEmbedFrames: false,
      allowPreviewImages: false,
    };
    if (hasGrantParam) {
      const resolvedGrant = resolveGrant();
      if (resolvedGrant === null) {
        writePlain(response, 404, "Not Found");
        return true;
      }
      cspPolicyInput = {
        allowEmbedFrames: resolvedGrant.allowEmbedFrames === true,
        allowPreviewImages: resolvedGrant.allowPreviewImages === true,
        staticAssetsPrefix: resolvedGrant.staticAssetsPrefix,
        staticDocumentPrefix: resolvedGrant.staticDocumentPrefix,
      };
    }
    const cspPolicy = resolveStaticAssetCspPolicy(cspPolicyInput);

    const rangeHeader =
      typeof request.headers.range === "string"
        ? request.headers.range
        : undefined;
    const parsedRange = parseHttpRangeHeader(rangeHeader, totalSize);
    if (parsedRange.kind === "unsatisfiable") {
      writePlain(response, 416, "Range Not Satisfiable", {
        "accept-ranges": "bytes",
        "content-range": `bytes */${String(totalSize)}`,
      });
      return true;
    }

    const statusCode = parsedRange.kind === "partial" ? 206 : 200;
    const offset = parsedRange.kind === "partial" ? parsedRange.start : 0;
    const contentLength =
      parsedRange.kind === "partial" ? parsedRange.length : totalSize;

    // 200/206 /ui/r/<cid>/ responses intentionally omit X-Frame-Options and
    // frame-ancestors so MCP Agent Hosts (VS Code / Claude Desktop) and
    // ipab.embed child frames inside opaque-origin sandboxed parents can mount
    // them, while HTTP CSP `sandbox allow-scripts allow-forms` (without
    // allow-same-origin) enforces opaque-origin isolation on top-level and
    // unsandboxed-iframe loads alike.
    const headers: Record<string, string> = {
      "content-type": mimeTypeForAssetPath(relPath),
      "content-length": String(contentLength),
      "accept-ranges": "bytes",
      ...(parsedRange.kind === "partial"
        ? {
            "content-range": `bytes ${String(parsedRange.start)}-${String(parsedRange.end)}/${String(totalSize)}`,
          }
        : {}),
      "cache-control": cspPolicy.cacheControl,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "content-security-policy": buildStaticAssetCsp(
        port,
        request.headers.host,
        canonicalCid,
        cspPolicy,
      ),
    };

    response.writeHead(statusCode, headers);
    if (method === "HEAD" || contentLength === 0) {
      response.end();
      return true;
    }

    if (result.kind === "file") {
      const slice =
        parsedRange.kind === "partial"
          ? result.bytes.subarray(offset, offset + contentLength)
          : result.bytes;
      response.end(slice);
      return true;
    }

    const boundedStream = (async function* (): AsyncIterable<Uint8Array> {
      let emitted = 0;
      for await (const chunk of result.openStream({
        offset,
        length: contentLength,
        signal: abortController.signal,
      })) {
        abortController.signal.throwIfAborted();
        emitted += chunk.byteLength;
        if (emitted > contentLength || emitted > maxBytes) {
          throw new Error("Static asset stream exceeded declared byte bound.");
        }
        yield chunk;
      }
    })();

    const source = Readable.from(boundedStream);
    try {
      await pipeline(source, response);
    } catch {
      if (!response.destroyed) {
        response.destroy();
      }
    }
    return true;
  } finally {
    if (typeof request.off === "function") {
      request.off("close", onDisconnect);
    }
    if (typeof response.off === "function") {
      response.off("close", onDisconnect);
    }
  }
}
