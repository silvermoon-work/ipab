import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import type {
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "@ipab/app-protocol/protocol";
import type { UnixfsNode } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import { parse as parseYaml } from "yaml";
import {
  allowedLoopbackHost,
  normalizeRelativeAssetPath,
} from "./daemon-static-assets.js";
import {
  DEFAULT_MAX_GLOBAL_STATIC_MOUNTS,
  DEFAULT_MAX_STATIC_EXCLUDE_PATHS,
  DEFAULT_MAX_STATIC_MOUNTS_PER_SESSION,
  IPAB_STATIC_CHANNEL_NAME,
  STATIC_CONTENT_ROUTE_PREFIX,
  type StaticContentListResult,
  type StaticContentMode,
  type StaticContentMountInfo,
  type StaticContentRegisterParams,
  type StaticContentSessionGrantInfo,
  type StaticContentUnregisterResult,
} from "./daemon-static-content-constants.js";
import { HostError } from "./host-error.js";

export {
  DEFAULT_MAX_GLOBAL_STATIC_MOUNTS,
  DEFAULT_MAX_STATIC_EXCLUDE_PATHS,
  DEFAULT_MAX_STATIC_MOUNTS_PER_SESSION,
  IPAB_STATIC_CHANNEL_NAME,
  STATIC_CONTENT_ROUTE_PREFIX,
  type StaticContentListResult,
  type StaticContentMode,
  type StaticContentMountInfo,
  type StaticContentRegisterParams,
  type StaticContentSessionGrantInfo,
  type StaticContentUnregisterResult,
};

const MAX_MANIFEST_READ_BYTES = 64 * 1024;
const SESSION_TOKEN_PATTERN = /^[0-9a-f]{48}$/;
const MOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;
// eslint-disable-next-line no-control-regex -- Intentional validation against ASCII control chars and NUL.
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const FORBIDDEN_RAW_PATH_PATTERN = /\\|%5c|%2f|%00/i;

export const STATIC_CONTENT_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()" as const;

export const STATIC_CONTENT_ASSETS_CSP = "default-src 'none'; sandbox" as const;

const ASSETS_MIME_BY_EXTENSION: Readonly<Record<string, string>> =
  Object.freeze({
    // Images
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".avif": "image/avif",
    // Video
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".ogv": "video/ogg",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
    // Audio
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".opus": "audio/opus",
    // Subtitles
    ".vtt": "text/vtt; charset=utf-8",
    // Fonts
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    // Documents / data
    ".pdf": "application/pdf",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".wasm": "application/wasm",
  });

const DOCUMENT_MIME_BY_EXTENSION: Readonly<Record<string, string>> =
  Object.freeze({
    ...ASSETS_MIME_BY_EXTENSION,
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
  });

export type StaticContentErrorCode =
  | "STATIC_INVALID_PARAMS"
  | "STATIC_MODE_NOT_ENABLED"
  | "STATIC_CONTENT_NOT_FOUND"
  | "STATIC_MOUNT_LIMIT_EXCEEDED"
  | "STATIC_HOST_UNAVAILABLE";

export class StaticContentError extends HostError {
  constructor(
    code: StaticContentErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message, 1, code, "execution", details);
    this.name = "StaticContentError";
  }
}

export interface StaticContentMountRecord {
  readonly sessionId: string;
  readonly runId: string | null;
  readonly sessionToken: string;
  readonly mountId: string;
  readonly mode: StaticContentMode;
  readonly targetKind: "file" | "directory";
  readonly cid: string;
  readonly rootPath: string;
  readonly subpath?: string;
  readonly entry?: string;
  readonly fileName?: string;
  readonly excludedPaths: readonly string[];
}

interface SessionStaticScope {
  readonly sessionId: string;
  readonly runId: string | null;
  readonly sessionToken: string;
  readonly enabledModes: Set<StaticContentMode>;
  readonly mounts: Map<string, StaticContentMountRecord>;
  channelActive: boolean;
}

export interface SessionStaticContentRegistryOptions {
  readonly maxMountsPerSession?: number;
  readonly maxGlobalMounts?: number;
  readonly onSessionGrantChanged?: (sessionId: string) => void;
}

export interface StaticContentChannelHost {
  readonly sessionId: string;
  readonly runId: string | null;
  readonly getPort: () => number | null;
  readonly readNode: (
    path: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<UnixfsNode | null>;
  readonly retainCid?: (cid: string, signal?: AbortSignal) => Promise<void>;
}

export interface StaticContentHttpHandlerOptions {
  readonly registry: SessionStaticContentRegistry;
  readonly readNode: (
    path: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<UnixfsNode | null>;
  readonly getPort?: (() => number | null) | undefined;
}

export type ParsedHttpRange =
  | { readonly kind: "full" }
  | {
      readonly kind: "partial";
      readonly start: number;
      readonly end: number;
      readonly length: number;
    }
  | { readonly kind: "unsatisfiable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSingleFileName(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  if (
    CONTROL_CHAR_PATTERN.test(value) ||
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".."
  ) {
    return null;
  }
  return value;
}

function encodeRelativePath(relPath: string): string {
  return relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function mimeTypeForStaticContent(
  relPath: string,
  mode: StaticContentMode,
): string | null {
  const slashIdx = relPath.lastIndexOf("/");
  const fileName = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx <= 0) {
    return null;
  }
  const ext = fileName.slice(dotIdx).toLowerCase();
  const table =
    mode === "document" ? DOCUMENT_MIME_BY_EXTENSION : ASSETS_MIME_BY_EXTENSION;
  return table[ext] ?? null;
}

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

export function buildDocumentStaticContentCsp(
  port: number,
  hostHeader: string | undefined,
  sessionToken: string,
  mountId: string,
): string {
  const normalizedHost = hostHeader?.toLowerCase() ?? "";
  const isLocalhost = normalizedHost === `localhost:${String(port)}`;
  const origin = isLocalhost
    ? `http://localhost:${String(port)}`
    : `http://127.0.0.1:${String(port)}`;
  const mountPrefix = `${origin}${STATIC_CONTENT_ROUTE_PREFIX}${sessionToken}/d/${mountId}/`;
  return (
    `sandbox allow-scripts allow-forms; ` +
    `default-src 'none'; ` +
    `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${mountPrefix}; ` +
    `style-src 'unsafe-inline' ${mountPrefix}; ` +
    `img-src data: blob: ${mountPrefix}; ` +
    `media-src data: blob: ${mountPrefix}; ` +
    `font-src data: ${mountPrefix}; ` +
    `connect-src ${mountPrefix}; ` +
    `worker-src 'none'; ` +
    `frame-src 'none'; ` +
    `object-src 'none'; ` +
    `base-uri 'none'; ` +
    `form-action 'none'`
  );
}

function isPathExcluded(
  relPath: string,
  excludedPaths: readonly string[],
): boolean {
  for (const excluded of excludedPaths) {
    if (relPath === excluded || relPath.startsWith(`${excluded}/`)) {
      return true;
    }
  }
  return false;
}

function rebaseExcludedPathForSubpath(
  rootRelPath: string,
  subpath: string | undefined,
): string | null {
  if (!subpath) return rootRelPath;
  const prefix = `${subpath}/`;
  if (rootRelPath.startsWith(prefix)) {
    return rootRelPath.slice(prefix.length);
  }
  return null;
}

async function readBundleControlPaths(
  canonicalCid: string,
  subpath: string | undefined,
  excludeManifestEntry: boolean,
  readNode: StaticContentChannelHost["readNode"],
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const excluded: string[] = [];
  if (!subpath) {
    excluded.push(".bundle.yaml");
  }
  let manifestNode: UnixfsNode | null;
  try {
    manifestNode = await readNode(`${canonicalCid}/.bundle.yaml`, {
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    if (signal?.aborted) throw cause;
    manifestNode = null;
  }
  if (!manifestNode || manifestNode.type === "directory") {
    return excluded;
  }
  if (manifestNode.size > BigInt(MAX_MANIFEST_READ_BYTES)) {
    return excluded;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of manifestNode.content(
      signal ? { signal } : undefined,
    )) {
      signal?.throwIfAborted();
      total += chunk.byteLength;
      if (total > MAX_MANIFEST_READ_BYTES) {
        return excluded;
      }
      chunks.push(chunk);
    }
  } catch (cause) {
    if (signal?.aborted) throw cause;
    return excluded;
  }
  const bytes = Buffer.concat(chunks, total);
  let parsed: unknown;
  try {
    parsed = parseYaml(bytes.toString("utf8"));
  } catch {
    return excluded;
  }
  if (!isRecord(parsed)) {
    return excluded;
  }
  if (typeof parsed.type === "string") {
    const normalizedType = normalizeRelativeAssetPath(parsed.type);
    if (normalizedType) {
      const rebased = rebaseExcludedPathForSubpath(normalizedType, subpath);
      if (rebased) excluded.push(rebased);
    }
  }
  if (excludeManifestEntry && typeof parsed.entry === "string") {
    const normalizedEntry = normalizeRelativeAssetPath(parsed.entry);
    if (normalizedEntry) {
      const rebased = rebaseExcludedPathForSubpath(normalizedEntry, subpath);
      if (rebased) excluded.push(rebased);
    }
  }
  return excluded;
}

function buildMountBaseUrl(
  port: number,
  mount: Pick<
    StaticContentMountRecord,
    "sessionToken" | "mode" | "mountId" | "targetKind"
  >,
): string {
  const bucket = mount.mode === "document" ? "d" : "a";
  const path = `${STATIC_CONTENT_ROUTE_PREFIX}${mount.sessionToken}/${bucket}/${mount.mountId}`;
  const suffix = mount.targetKind === "directory" ? "/" : "";
  return `http://127.0.0.1:${String(port)}${path}${suffix}`;
}

function formatMountInfo(
  port: number,
  mount: StaticContentMountRecord,
): StaticContentMountInfo {
  const baseUrl = buildMountBaseUrl(port, mount);
  const entryUrl =
    mount.mode === "document" && mount.entry
      ? `${baseUrl}${encodeRelativePath(mount.entry)}`
      : mount.targetKind === "file" && mount.fileName
        ? `${baseUrl}/${encodeURIComponent(mount.fileName)}`
        : undefined;
  return {
    mountId: mount.mountId,
    mode: mount.mode,
    targetKind: mount.targetKind,
    cid: mount.cid,
    ...(mount.subpath !== undefined ? { subpath: mount.subpath } : {}),
    ...(mount.entry !== undefined ? { entry: mount.entry } : {}),
    ...(mount.fileName !== undefined ? { fileName: mount.fileName } : {}),
    baseUrl,
    ...(entryUrl !== undefined ? { entryUrl } : {}),
  };
}

export class SessionStaticContentRegistry {
  private readonly maxMountsPerSession: number;
  private readonly maxGlobalMounts: number;
  private readonly onSessionGrantChanged?:
    ((sessionId: string) => void) | undefined;
  private readonly scopesBySession = new Map<string, SessionStaticScope>();
  private readonly scopesByToken = new Map<string, SessionStaticScope>();
  private totalMounts = 0;

  constructor(options: SessionStaticContentRegistryOptions = {}) {
    this.maxMountsPerSession =
      options.maxMountsPerSession ?? DEFAULT_MAX_STATIC_MOUNTS_PER_SESSION;
    this.maxGlobalMounts =
      options.maxGlobalMounts ?? DEFAULT_MAX_GLOBAL_STATIC_MOUNTS;
    this.onSessionGrantChanged = options.onSessionGrantChanged;
  }

  get mountCount(): number {
    return this.totalMounts;
  }

  openSessionScope(
    sessionId: string,
    runId: string | null,
    modes: readonly StaticContentMode[],
  ): StaticContentSessionGrantInfo {
    const normalizedModes = new Set<StaticContentMode>(
      modes.length > 0 ? modes : ["assets"],
    );
    let scope = this.scopesBySession.get(sessionId);
    let changed = false;
    if (!scope) {
      const sessionToken = randomBytes(24).toString("hex");
      scope = {
        sessionId,
        runId,
        sessionToken,
        enabledModes: normalizedModes,
        mounts: new Map(),
        channelActive: true,
      };
      this.scopesBySession.set(sessionId, scope);
      this.scopesByToken.set(sessionToken, scope);
      changed = true;
    } else {
      scope.channelActive = true;
      for (const mode of normalizedModes) {
        if (!scope.enabledModes.has(mode)) {
          scope.enabledModes.add(mode);
          changed = true;
        }
      }
    }
    if (changed) {
      this.onSessionGrantChanged?.(sessionId);
    }
    return this.buildGrantInfo(scope);
  }

  getSessionGrantInfo(sessionId: string): StaticContentSessionGrantInfo | null {
    const scope = this.scopesBySession.get(sessionId);
    if (!scope || (!scope.channelActive && scope.mounts.size === 0)) {
      return null;
    }
    return this.buildGrantInfo(scope);
  }

  hasSessionGrant(sessionId: string): boolean {
    return this.getSessionGrantInfo(sessionId) !== null;
  }

  private buildGrantInfo(
    scope: SessionStaticScope,
  ): StaticContentSessionGrantInfo {
    const hasAssets = scope.enabledModes.has("assets");
    const hasDocument = scope.enabledModes.has("document");
    const modesKey = [
      ...(hasAssets ? ["a"] : []),
      ...(hasDocument ? ["d"] : []),
    ].join(",");
    return {
      sessionToken: scope.sessionToken,
      modesKey,
      ...(hasAssets
        ? {
            assetsPrefix: `${STATIC_CONTENT_ROUTE_PREFIX}${scope.sessionToken}/a/`,
          }
        : {}),
      ...(hasDocument
        ? {
            documentPrefix: `${STATIC_CONTENT_ROUTE_PREFIX}${scope.sessionToken}/d/`,
          }
        : {}),
    };
  }

  async registerMount(
    host: StaticContentChannelHost,
    params: StaticContentRegisterParams,
    signal?: AbortSignal,
  ): Promise<StaticContentMountInfo> {
    signal?.throwIfAborted();
    const port = host.getPort();
    if (!port || port <= 0) {
      throw new StaticContentError(
        "STATIC_HOST_UNAVAILABLE",
        "Daemon HTTP port is not available for static content registration.",
      );
    }
    const scope = this.scopesBySession.get(host.sessionId);
    if (!scope || !scope.channelActive) {
      throw new StaticContentError(
        "STATIC_HOST_UNAVAILABLE",
        "Static content scope is not active for this session.",
      );
    }

    const rawMode: unknown = params.mode ?? "assets";
    if (rawMode !== "assets" && rawMode !== "document") {
      throw new StaticContentError(
        "STATIC_INVALID_PARAMS",
        `Unsupported static content mode: ${String(rawMode)}.`,
      );
    }
    const mode: StaticContentMode = rawMode;
    if (!scope.enabledModes.has(mode)) {
      throw new StaticContentError(
        "STATIC_MODE_NOT_ENABLED",
        `Static content mode "${mode}" was not enabled when opening ${IPAB_STATIC_CHANNEL_NAME}.`,
      );
    }
    if (scope.mounts.size >= this.maxMountsPerSession) {
      throw new StaticContentError(
        "STATIC_MOUNT_LIMIT_EXCEEDED",
        `Session static mount limit (${String(this.maxMountsPerSession)}) exceeded.`,
      );
    }
    if (this.totalMounts >= this.maxGlobalMounts) {
      throw new StaticContentError(
        "STATIC_MOUNT_LIMIT_EXCEEDED",
        `Global static mount limit (${String(this.maxGlobalMounts)}) exceeded.`,
      );
    }

    if (typeof params.cid !== "string" || params.cid.trim().length === 0) {
      throw new StaticContentError(
        "STATIC_INVALID_PARAMS",
        'Field "cid" must be a non-empty CID string.',
      );
    }
    let canonicalCid: string;
    try {
      canonicalCid = CID.parse(params.cid.trim()).toV1().toString();
    } catch {
      throw new StaticContentError(
        "STATIC_INVALID_PARAMS",
        `Invalid CID: ${params.cid}.`,
      );
    }

    let normalizedSubpath: string | undefined;
    if (params.subpath !== undefined) {
      const normalized = normalizeRelativeAssetPath(params.subpath);
      if (!normalized) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          `Invalid subpath: ${String(params.subpath)}.`,
        );
      }
      normalizedSubpath = normalized;
    }

    let normalizedFileName: string | undefined;
    if (params.fileName !== undefined) {
      const normalized = normalizeSingleFileName(params.fileName);
      if (!normalized) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          `Invalid fileName: ${String(params.fileName)}.`,
        );
      }
      if (mimeTypeForStaticContent(normalized, mode) === null) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          `Unsupported file extension for fileName "${normalized}" in mode "${mode}".`,
        );
      }
      normalizedFileName = normalized;
    }

    const extraExcluded: string[] = [];
    if (params.excludePaths !== undefined) {
      if (!Array.isArray(params.excludePaths)) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          'Field "excludePaths" must be an array of relative paths.',
        );
      }
      if (params.excludePaths.length > DEFAULT_MAX_STATIC_EXCLUDE_PATHS) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          `Too many excludePaths (max ${String(DEFAULT_MAX_STATIC_EXCLUDE_PATHS)}).`,
        );
      }
      for (const rawPath of params.excludePaths) {
        const normalized = normalizeRelativeAssetPath(rawPath);
        if (!normalized) {
          throw new StaticContentError(
            "STATIC_INVALID_PARAMS",
            `Invalid excludePaths entry: ${String(rawPath)}.`,
          );
        }
        extraExcluded.push(normalized);
      }
    }

    let rootNode: UnixfsNode | null;
    try {
      rootNode = await host.readNode(canonicalCid, {
        ...(signal ? { signal } : {}),
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      rootNode = null;
    }
    if (!rootNode) {
      throw new StaticContentError(
        "STATIC_CONTENT_NOT_FOUND",
        `CID not found in store: ${canonicalCid}.`,
      );
    }

    let targetKind: "file" | "directory";
    let rootPath: string;
    let normalizedEntry: string | undefined;
    let excludedPaths: readonly string[] = [];

    if (rootNode.type !== "directory") {
      if (normalizedSubpath !== undefined) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          'Field "subpath" is not allowed when registering a single-file CID.',
        );
      }
      if (mode === "document") {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          "Document mode requires a directory CID with an HTML entry.",
        );
      }
      if (params.entry !== undefined) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          'Field "entry" is only supported for directory mounts.',
        );
      }
      targetKind = "file";
      rootPath = canonicalCid;
    } else {
      targetKind = "directory";
      if (normalizedFileName !== undefined) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          'Field "fileName" is only supported when registering a single-file CID.',
        );
      }
      rootPath = normalizedSubpath
        ? `${canonicalCid}/${normalizedSubpath}`
        : canonicalCid;
      if (normalizedSubpath) {
        let subNode: UnixfsNode | null;
        try {
          subNode = await host.readNode(rootPath, {
            ...(signal ? { signal } : {}),
          });
        } catch (cause) {
          if (signal?.aborted) throw cause;
          subNode = null;
        }
        if (!subNode || subNode.type !== "directory") {
          throw new StaticContentError(
            "STATIC_CONTENT_NOT_FOUND",
            `Subpath "${normalizedSubpath}" is not a directory under ${canonicalCid}.`,
          );
        }
      }

      const excludeControlFiles = params.excludeControlFiles ?? true;
      const excludeManifestEntry = params.excludeManifestEntry ?? false;
      const controlPaths = excludeControlFiles
        ? await readBundleControlPaths(
            canonicalCid,
            normalizedSubpath,
            excludeManifestEntry,
            host.readNode,
            signal,
          )
        : [];
      excludedPaths = [...new Set([...controlPaths, ...extraExcluded])];

      if (mode === "document") {
        if (
          typeof params.entry !== "string" ||
          params.entry.trim().length === 0
        ) {
          throw new StaticContentError(
            "STATIC_INVALID_PARAMS",
            'Document mode requires a non-empty HTML "entry" path.',
          );
        }
        const entry = normalizeRelativeAssetPath(params.entry);
        if (!entry || !/\.html?$/i.test(entry)) {
          throw new StaticContentError(
            "STATIC_INVALID_PARAMS",
            `Document entry must be a safe relative .html or .htm path: ${params.entry}.`,
          );
        }
        if (isPathExcluded(entry, excludedPaths)) {
          throw new StaticContentError(
            "STATIC_INVALID_PARAMS",
            `Document entry "${entry}" cannot target a control or excluded path.`,
          );
        }
        let entryNode: UnixfsNode | null;
        try {
          entryNode = await host.readNode(`${rootPath}/${entry}`, {
            ...(signal ? { signal } : {}),
          });
        } catch (cause) {
          if (signal?.aborted) throw cause;
          entryNode = null;
        }
        if (!entryNode || entryNode.type === "directory") {
          throw new StaticContentError(
            "STATIC_CONTENT_NOT_FOUND",
            `Document entry "${entry}" was not found as a file under ${rootPath}.`,
          );
        }
        normalizedEntry = entry;
      } else if (params.entry !== undefined) {
        throw new StaticContentError(
          "STATIC_INVALID_PARAMS",
          'Field "entry" is only supported in document mode.',
        );
      }
    }

    if (host.retainCid) {
      await host.retainCid(canonicalCid, signal);
    }

    // Re-check scope liveness after async validation/retention.
    const currentScope = this.scopesBySession.get(host.sessionId);
    if (!currentScope || !currentScope.channelActive) {
      throw new StaticContentError(
        "STATIC_HOST_UNAVAILABLE",
        "Static content scope closed while registering mount.",
      );
    }
    if (
      currentScope.mounts.size >= this.maxMountsPerSession ||
      this.totalMounts >= this.maxGlobalMounts
    ) {
      throw new StaticContentError(
        "STATIC_MOUNT_LIMIT_EXCEEDED",
        "Static mount limit exceeded.",
      );
    }

    const mountId = randomBytes(16).toString("hex");
    const record: StaticContentMountRecord = {
      sessionId: host.sessionId,
      runId: host.runId,
      sessionToken: currentScope.sessionToken,
      mountId,
      mode,
      targetKind,
      cid: canonicalCid,
      rootPath,
      ...(normalizedSubpath !== undefined
        ? { subpath: normalizedSubpath }
        : {}),
      ...(normalizedEntry !== undefined ? { entry: normalizedEntry } : {}),
      ...(normalizedFileName !== undefined
        ? { fileName: normalizedFileName }
        : {}),
      excludedPaths,
    };
    currentScope.mounts.set(mountId, record);
    this.totalMounts += 1;
    return formatMountInfo(port, record);
  }

  unregisterMount(
    sessionId: string,
    mountId: string,
  ): StaticContentUnregisterResult {
    const scope = this.scopesBySession.get(sessionId);
    if (!scope) return { removed: false };
    const existed = scope.mounts.delete(mountId);
    if (existed) {
      this.totalMounts = Math.max(0, this.totalMounts - 1);
    }
    return { removed: existed };
  }

  listMounts(sessionId: string, port: number): StaticContentListResult {
    const scope = this.scopesBySession.get(sessionId);
    if (!scope) return { mounts: [] };
    return {
      mounts: [...scope.mounts.values()].map((mount) =>
        formatMountInfo(port, mount),
      ),
    };
  }

  lookupMount(
    sessionToken: string,
    mode: StaticContentMode,
    mountId: string,
  ): StaticContentMountRecord | null {
    if (
      !SESSION_TOKEN_PATTERN.test(sessionToken) ||
      !MOUNT_ID_PATTERN.test(mountId)
    ) {
      return null;
    }
    const scope = this.scopesByToken.get(sessionToken);
    if (!scope) return null;
    const mount = scope.mounts.get(mountId);
    if (!mount || mount.mode !== mode) return null;
    return mount;
  }

  revokeSession(sessionId: string): void {
    const scope = this.scopesBySession.get(sessionId);
    if (!scope) return;
    this.totalMounts = Math.max(0, this.totalMounts - scope.mounts.size);
    scope.mounts.clear();
    scope.channelActive = false;
    this.scopesBySession.delete(sessionId);
    this.scopesByToken.delete(scope.sessionToken);
    this.onSessionGrantChanged?.(sessionId);
  }

  clear(): void {
    const sessionIds = [...this.scopesBySession.keys()];
    this.scopesBySession.clear();
    this.scopesByToken.clear();
    this.totalMounts = 0;
    for (const sessionId of sessionIds) {
      this.onSessionGrantChanged?.(sessionId);
    }
  }
}

function parseChannelModesMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): readonly StaticContentMode[] {
  if (!metadata || metadata.modes === undefined) {
    return ["assets"];
  }
  if (!Array.isArray(metadata.modes) || metadata.modes.length === 0) {
    throw new StaticContentError(
      "STATIC_INVALID_PARAMS",
      'Channel metadata "modes" must be a non-empty array of "assets" | "document".',
    );
  }
  const modes: StaticContentMode[] = [];
  for (const item of metadata.modes as readonly unknown[]) {
    if (item !== "assets" && item !== "document") {
      throw new StaticContentError(
        "STATIC_INVALID_PARAMS",
        `Invalid static content mode in channel metadata: ${String(item)}.`,
      );
    }
    if (!modes.includes(item)) {
      modes.push(item);
    }
  }
  return modes;
}

function jsonRpcSuccess(
  id: string | number | null,
  result: unknown,
): JsonRpcMessage {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): JsonRpcMessage {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

export function createStaticContentKernelChannelHandler(
  registry: SessionStaticContentRegistry,
  host: StaticContentChannelHost,
): KernelChannelHandler {
  return {
    onOpen(
      endpoint: KernelChannelEndpoint,
      context: {
        readonly appCid: string;
        readonly metadata?: Readonly<Record<string, unknown>>;
        readonly signal: AbortSignal;
      },
    ): void {
      const modes = parseChannelModesMetadata(context.metadata);
      registry.openSessionScope(host.sessionId, host.runId, modes);

      const cleanup = () => {
        registry.revokeSession(host.sessionId);
      };
      endpoint.onClose(cleanup);
      if (context.signal.aborted) {
        cleanup();
        return;
      }
      context.signal.addEventListener("abort", cleanup, { once: true });

      endpoint.onMessage((message: JsonRpcMessage) => {
        const id =
          typeof message.id === "string" ||
          typeof message.id === "number" ||
          message.id === null
            ? message.id
            : null;
        const method =
          typeof message.method === "string" ? message.method : null;
        if (!method) {
          if (id !== null) {
            void endpoint
              .send(jsonRpcError(id, -32600, "Invalid JSON-RPC request."))
              .catch(() => {});
          }
          return;
        }
        const params = isRecord(message.params) ? message.params : {};

        void (async () => {
          try {
            let result: unknown;
            if (method === "static.register") {
              result = await registry.registerMount(
                host,
                params as unknown as StaticContentRegisterParams,
                context.signal,
              );
            } else if (method === "static.unregister") {
              if (
                typeof params.mountId !== "string" ||
                params.mountId.length === 0
              ) {
                throw new StaticContentError(
                  "STATIC_INVALID_PARAMS",
                  'Field "mountId" must be a non-empty string.',
                );
              }
              result = registry.unregisterMount(host.sessionId, params.mountId);
            } else if (method === "static.list") {
              const port = host.getPort();
              if (!port || port <= 0) {
                throw new StaticContentError(
                  "STATIC_HOST_UNAVAILABLE",
                  "Daemon HTTP port is not available.",
                );
              }
              result = registry.listMounts(host.sessionId, port);
            } else {
              if (id !== null && !endpoint.closed) {
                await endpoint.send(
                  jsonRpcError(id, -32601, `Method not found: ${method}`),
                );
              }
              return;
            }
            if (id !== null && !endpoint.closed) {
              await endpoint.send(jsonRpcSuccess(id, result));
            }
          } catch (cause) {
            if (id === null || endpoint.closed) return;
            if (cause instanceof StaticContentError) {
              await endpoint
                .send(
                  jsonRpcError(id, -32000, cause.message, {
                    code: cause.code,
                  }),
                )
                .catch(() => {});
              return;
            }
            const errMessage =
              cause instanceof Error ? cause.message : String(cause);
            await endpoint
              .send(jsonRpcError(id, -32603, errMessage))
              .catch(() => {});
          }
        })();
      });
    },
  };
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
      "content-security-policy": "default-src 'none'; frame-src 'none';",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "permissions-policy": STATIC_CONTENT_PERMISSIONS_POLICY,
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

export async function handleStaticContentRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: StaticContentHttpHandlerOptions,
): Promise<boolean> {
  const rawUrl = request.url ?? "/";
  const rawPathname = rawUrl.split(/[?#]/, 1)[0] ?? "/";
  if (!rawPathname.startsWith(STATIC_CONTENT_ROUTE_PREFIX)) {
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

  const rest = rawPathname.slice(STATIC_CONTENT_ROUTE_PREFIX.length);
  if (FORBIDDEN_RAW_PATH_PATTERN.test(rest)) {
    writePlain(response, 400, "Bad Request");
    return true;
  }

  const firstSlash = rest.indexOf("/");
  if (firstSlash === -1) {
    writePlain(response, 404, "Not Found");
    return true;
  }
  const sessionToken = rest.slice(0, firstSlash);
  const afterToken = rest.slice(firstSlash + 1);
  const secondSlash = afterToken.indexOf("/");
  if (secondSlash === -1) {
    writePlain(response, 404, "Not Found");
    return true;
  }
  const bucket = afterToken.slice(0, secondSlash);
  if (bucket !== "a" && bucket !== "d") {
    writePlain(response, 404, "Not Found");
    return true;
  }
  const mode: StaticContentMode = bucket === "d" ? "document" : "assets";
  const afterBucket = afterToken.slice(secondSlash + 1);
  const thirdSlash = afterBucket.indexOf("/");
  const mountId =
    thirdSlash === -1 ? afterBucket : afterBucket.slice(0, thirdSlash);
  const rawRel = thirdSlash === -1 ? null : afterBucket.slice(thirdSlash + 1);

  if (method === "OPTIONS") {
    response
      .writeHead(204, {
        "access-control-allow-origin": mode === "document" ? "null" : "*",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
        "access-control-allow-headers": "Range",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "permissions-policy": STATIC_CONTENT_PERMISSIONS_POLICY,
      })
      .end();
    return true;
  }

  const mount = options.registry.lookupMount(sessionToken, mode, mountId);
  if (!mount) {
    writePlain(response, 404, "Not Found");
    return true;
  }

  let unixfsPath: string;
  let mimePath: string;

  if (mount.targetKind === "file") {
    if (rawRel === null || rawRel === "") {
      unixfsPath = mount.rootPath;
      mimePath = mount.fileName ?? "";
    } else {
      if (rawRel.includes("/")) {
        writePlain(response, 404, "Not Found");
        return true;
      }
      const decoded = decodeAndValidateSegments([rawRel]);
      if (decoded === null || decoded.length !== 1) {
        writePlain(response, 400, "Bad Request");
        return true;
      }
      unixfsPath = mount.rootPath;
      mimePath = decoded[0]!;
    }
  } else {
    if (rawRel === null) {
      if (mode === "document" && mount.entry) {
        response
          .writeHead(307, {
            location: `${STATIC_CONTENT_ROUTE_PREFIX}${sessionToken}/d/${mountId}/${encodeRelativePath(mount.entry)}`,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
          })
          .end();
        return true;
      }
      writePlain(response, 404, "Not Found");
      return true;
    }
    let relPath: string;
    if (rawRel === "") {
      if (mode === "document" && mount.entry) {
        relPath = mount.entry;
      } else {
        writePlain(response, 404, "Not Found");
        return true;
      }
    } else {
      if (rawRel.endsWith("/")) {
        const prefixSegments = rawRel.slice(0, -1).split("/");
        if (decodeAndValidateSegments(prefixSegments) === null) {
          writePlain(response, 400, "Bad Request");
          return true;
        }
        writePlain(response, 404, "Not Found");
        return true;
      }
      const decoded = decodeAndValidateSegments(rawRel.split("/"));
      if (decoded === null || decoded.length === 0) {
        writePlain(response, 400, "Bad Request");
        return true;
      }
      relPath = decoded.join("/");
    }
    if (isPathExcluded(relPath, mount.excludedPaths)) {
      writePlain(response, 404, "Not Found");
      return true;
    }
    unixfsPath = `${mount.rootPath}/${relPath}`;
    mimePath = relPath;
  }

  const contentType = mimeTypeForStaticContent(mimePath, mode);
  if (contentType === null) {
    writePlain(response, 415, "Unsupported Media Type");
    return true;
  }

  const abortController = new AbortController();
  const onDisconnect = () => {
    if (!response.writableEnded) {
      abortController.abort(new Error("Client disconnected."));
    }
  };
  request.on("close", onDisconnect);
  response.on("close", onDisconnect);

  try {
    let node: UnixfsNode | null;
    try {
      node = await options.readNode(unixfsPath, {
        signal: abortController.signal,
      });
    } catch (cause) {
      if (abortController.signal.aborted) {
        return true;
      }
      node = null;
      void cause;
    }

    // Re-verify mount is still active after async store lookup.
    if (!options.registry.lookupMount(sessionToken, mode, mountId)) {
      writePlain(response, 404, "Not Found");
      return true;
    }

    if (!node || node.type === "directory") {
      writePlain(response, 404, "Not Found");
      return true;
    }

    if (node.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      writePlain(response, 413, "Payload Too Large");
      return true;
    }
    const totalSize = Number(node.size);
    const rangeHeader =
      typeof request.headers.range === "string"
        ? request.headers.range
        : undefined;
    const parsedRange = parseHttpRangeHeader(rangeHeader, totalSize);

    const securityHeaders: Record<string, string> =
      mode === "document"
        ? {
            "content-security-policy": buildDocumentStaticContentCsp(
              port!,
              request.headers.host,
              sessionToken,
              mountId,
            ),
            "access-control-allow-origin": "null",
            "access-control-allow-methods": "GET, HEAD, OPTIONS",
          }
        : {
            "content-security-policy": STATIC_CONTENT_ASSETS_CSP,
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, HEAD, OPTIONS",
            "cross-origin-resource-policy": "cross-origin",
          };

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

    const headers: Record<string, string> = {
      "content-type": contentType,
      "content-length": String(contentLength),
      "accept-ranges": "bytes",
      ...(parsedRange.kind === "partial"
        ? {
            "content-range": `bytes ${String(parsedRange.start)}-${String(parsedRange.end)}/${String(totalSize)}`,
          }
        : {}),
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "permissions-policy": STATIC_CONTENT_PERMISSIONS_POLICY,
      ...securityHeaders,
    };

    response.writeHead(statusCode, headers);
    if (method === "HEAD" || contentLength === 0) {
      response.end();
      return true;
    }

    const source = Readable.from(
      node.content({
        offset,
        length: contentLength,
        signal: abortController.signal,
      }),
    );
    try {
      await pipeline(source, response);
    } catch {
      if (!response.destroyed) {
        response.destroy();
      }
    }
    return true;
  } finally {
    request.off("close", onDisconnect);
    response.off("close", onDisconnect);
  }
}
