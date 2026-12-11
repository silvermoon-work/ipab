import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CID } from "multiformats/cid";
import { importPublicKeyRaw } from "@ipab/bundle/pointer/crypto";
import { HostError } from "./host-error.js";
import {
  AUTH_TIMESTAMP_SKEW_MS,
  DEFAULT_HUB_LIMITS,
  DEFAULT_MAX_HISTORY,
  DEFAULT_MAX_PENDING_REQUESTS,
  DEFAULT_REQUEST_RATE_LIMIT_MAX,
  DEFAULT_REQUEST_RATE_LIMIT_WINDOW_MS,
  DEFAULT_REQUEST_TTL_MS,
  MAX_CLIENT_BATCH_BYTES,
  MAX_CLIENT_BATCH_CIDS,
  MAX_CLIENT_BLOCK_BYTES,
  MAX_CLIENT_MUTATION_OPS,
  MAX_JOIN_REQUEST_BODY_BYTES,
  HubError,
  decodeBlocksFromCar,
  decodeDagCborBlock,
  normalizeHubUrl,
  parseHubPermissions,
  signHubAuthority,
  signHubHttpRequest,
  verifyHubAuthority,
  verifyHubHeadAttestation,
  type HubAuthority,
  type HubHead,
  type HubHeadReceipt,
  type HubInfoResponse,
  type HubLimits,
  type HubMemberSummary,
  type HubPendingRequest,
  type HubPermission,
  type HubSnapshot,
} from "@ipab/hub-protocol";
import {
  redactHubUiText,
  renderHubOwnerUiHtml,
  type HubOwnerUiMemberRow,
  type HubOwnerUiSnapshot,
  type HubUiAuthorityKeyEntry,
  type HubUiChangeKind,
  type HubUiHistoryEntry,
  type HubUiMode,
  type HubUiPolicyBaseline,
  type HubUiReadOnlyReason,
  type HubUiStorageTelemetry,
  type HubUiTrustStatus,
} from "./hub-ui-html.js";
import type { Identity } from "./identity.js";

export {
  redactHubUiText,
  renderHubOwnerUiHtml,
  type HubOwnerUiMemberRow,
  type HubOwnerUiSnapshot,
  type HubUiAuthorityKeyEntry,
  type HubUiChangeKind,
  type HubUiHistoryEntry,
  type HubUiMode,
  type HubUiPolicyBaseline,
  type HubUiReadOnlyReason,
  type HubUiStorageTelemetry,
  type HubUiTrustStatus,
};

const MAX_BFF_BODY_BYTES = 32 * 1024;
const MAX_HUB_STATE_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
const DEFAULT_BLOCK_CACHE_MAX_ENTRIES = 512;
const DEFAULT_BLOCK_CACHE_MAX_BYTES = 16 * 1024 * 1024;

type HubUiAssetName = "hub-ui.js" | "hub-ui.css";

const HUB_UI_ASSETS: Record<
  string,
  { fileName: HubUiAssetName; contentType: string }
> = {
  "/assets/hub-ui.js": {
    fileName: "hub-ui.js",
    contentType: "text/javascript; charset=utf-8",
  },
  "/assets/hub-ui.css": {
    fileName: "hub-ui.css",
    contentType: "text/css; charset=utf-8",
  },
};

function resolveHubUiAssetPath(fileName: HubUiAssetName): string {
  const candidates = [
    fileURLToPath(new URL(`./hub-ui/${fileName}`, import.meta.url)),
    fileURLToPath(new URL(`../dist/hub-ui/${fileName}`, import.meta.url)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new HubError(
    503,
    "UI_ASSETS_MISSING",
    `Hub Owner UI static asset "${fileName}" is missing. Run pnpm --filter @ipab/cli build first.`,
  );
}

export interface HubResolvedTarget {
  hubUrl: string;
  expectedOwner: string;
  source: "static" | "swarm-config" | "variable-service";
  alias?: string;
  swarmId?: string;
  knownAuthorityEpoch?: number;
}

export interface HubTargetResolver {
  resolve(): Promise<HubResolvedTarget>;
}

export interface StartHubOwnerUiServerOptions {
  identity: Identity;
  targetResolver?: HubTargetResolver;
  hubUrl?: string;
  expectedOwner?: string;
  targetSource?: "static" | "swarm-config" | "variable-service";
  alias?: string;
  swarmId?: string;
  knownAuthorityEpoch?: number;
  hubDir?: string;
  host?: string;
  port?: number;
  readOnly?: boolean;
  upstreamTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface RunningHubOwnerUiServer {
  url: string;
  host: "127.0.0.1";
  port: number;
  mode: HubUiMode;
  close(): Promise<void>;
}

export interface LocalHubDirMetadata {
  swarmId: string;
  name: string;
  owner: string;
  maxHistory: number;
}

class BlockLruCache {
  private readonly entries = new Map<string, Uint8Array>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = DEFAULT_BLOCK_CACHE_MAX_ENTRIES,
    private readonly maxBytes = DEFAULT_BLOCK_CACHE_MAX_BYTES,
  ) {}

  get(cidV1: string): Uint8Array | undefined {
    const existing = this.entries.get(cidV1);
    if (!existing) return undefined;
    this.entries.delete(cidV1);
    this.entries.set(cidV1, existing);
    return existing;
  }

  set(cidV1: string, bytes: Uint8Array): void {
    if (bytes.byteLength > this.maxBytes) return;
    const prev = this.entries.get(cidV1);
    if (prev) {
      this.totalBytes -= prev.byteLength;
      this.entries.delete(cidV1);
    }
    this.entries.set(cidV1, bytes);
    this.totalBytes += bytes.byteLength;
    while (
      this.entries.size > this.maxEntries ||
      this.totalBytes > this.maxBytes
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.byteLength;
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

function isNodeErrorCode(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { code?: unknown }).code === code
  );
}

function validateUpstreamHubLimits(raw: unknown): HubLimits {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HubError(502, "INVALID_LIMITS", "Invalid Hub limits object.");
  }
  const rec = raw as Record<string, unknown>;
  const check = (name: keyof HubLimits, ceiling: number): number => {
    const val = rec[name];
    if (
      typeof val !== "number" ||
      !Number.isSafeInteger(val) ||
      val < 1 ||
      val > ceiling
    ) {
      throw new HubError(
        502,
        "INVALID_LIMITS",
        `Invalid Hub limit "${name}": expected safe integer in 1..${ceiling}.`,
      );
    }
    return val;
  };
  return {
    maxBlockBytes: check("maxBlockBytes", MAX_CLIENT_BLOCK_BYTES),
    maxBatchCids: check("maxBatchCids", MAX_CLIENT_BATCH_CIDS),
    maxBatchBytes: check("maxBatchBytes", MAX_CLIENT_BATCH_BYTES),
    maxMutationOps: check("maxMutationOps", MAX_CLIENT_MUTATION_OPS),
  };
}

export async function readLocalHubDirMetadata(
  hubDir: string,
): Promise<LocalHubDirMetadata> {
  const resolvedDir = resolve(hubDir);
  let dirInfo;
  try {
    dirInfo = await lstat(resolvedDir);
  } catch (cause) {
    throw new HostError(
      `Unable to inspect Hub directory ${resolvedDir}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new HostError(
      `Refusing to read Hub directory ${resolvedDir}: must be a regular directory (symlinks are rejected).`,
    );
  }

  const statePath = join(resolvedDir, "hub-state.json");
  let stateInfo;
  try {
    stateInfo = await lstat(statePath);
  } catch (cause) {
    throw new HostError(
      `Unable to read Hub state at ${statePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (stateInfo.isSymbolicLink() || !stateInfo.isFile()) {
    throw new HostError(
      `Refusing to read Hub state at ${statePath}: must be a regular file (symlinks are rejected).`,
    );
  }
  if (stateInfo.size > MAX_HUB_STATE_FILE_BYTES) {
    throw new HostError(
      `Refusing to read Hub state at ${statePath}: exceeds ${MAX_HUB_STATE_FILE_BYTES} bytes.`,
    );
  }

  let rawText: string;
  try {
    rawText = await readFile(statePath, "utf8");
  } catch (cause) {
    throw new HostError(
      `Unable to read Hub state at ${statePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new HostError(`Corrupted Hub state JSON at ${statePath}.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HostError(`Invalid Hub state object at ${statePath}.`);
  }
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec.swarmId !== "string" ||
    typeof rec.owner !== "string" ||
    typeof rec.name !== "string"
  ) {
    throw new HostError(`Incomplete Hub state metadata at ${statePath}.`);
  }
  const maxHistory =
    typeof rec.maxHistory === "number" &&
    Number.isSafeInteger(rec.maxHistory) &&
    rec.maxHistory >= 1
      ? rec.maxHistory
      : DEFAULT_MAX_HISTORY;
  return {
    swarmId: rec.swarmId,
    name: rec.name,
    owner: rec.owner,
    maxHistory,
  };
}

async function collectLocalStorageTelemetry(
  hubDir: string | undefined,
): Promise<HubUiStorageTelemetry> {
  if (!hubDir) {
    return {
      available: false,
      scope: "remote-only",
      note: "Unavailable over remote Hub v1. Run ipab hub ui --hub-dir <dir> on the Hub host for local read-only block storage stats.",
    };
  }
  const resolvedDir = resolve(hubDir);
  try {
    const meta = await readLocalHubDirMetadata(resolvedDir);
    const blocksRoot = join(resolvedDir, "blocks");
    const blocksDir = join(blocksRoot, "blocks");
    let blockCount = 0;
    let totalBytes = 0;

    let rootInfo = null;
    try {
      rootInfo = await lstat(blocksRoot);
    } catch (cause) {
      if (!isNodeErrorCode(cause, "ENOENT")) throw cause;
    }
    if (rootInfo !== null) {
      if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
        throw new HostError(
          `Refusing to scan ${blocksRoot}: symlinks and non-directories are rejected.`,
        );
      }
      let dirInfo = null;
      try {
        dirInfo = await lstat(blocksDir);
      } catch (cause) {
        if (!isNodeErrorCode(cause, "ENOENT")) throw cause;
      }
      if (dirInfo !== null) {
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
          throw new HostError(
            `Refusing to scan ${blocksDir}: symlinks and non-directories are rejected.`,
          );
        }
        const entries = await readdir(blocksDir);
        for (const name of entries) {
          const info = await lstat(join(blocksDir, name)).catch(() => null);
          if (info && !info.isSymbolicLink() && info.isFile()) {
            blockCount += 1;
            totalBytes += info.size;
          }
        }
      }
    }
    return {
      available: true,
      scope: "same-host-local",
      hubDir: resolvedDir,
      blockCount,
      totalBytes,
      maxHistory: meta.maxHistory,
      note: "Read-only scan of <hubDir>/blocks/blocks and hub-state.json (hub-identity.json and non-persisted runtime serve flags are never read or fabricated).",
    };
  } catch (cause) {
    return {
      available: false,
      scope: "same-host-local",
      hubDir: resolvedDir,
      note: `Local Hub directory telemetry unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

function defaultPolicyBaseline(): HubUiPolicyBaseline {
  return {
    source: "default-baseline",
    maxPendingRequests: DEFAULT_MAX_PENDING_REQUESTS,
    requestTtlMs: DEFAULT_REQUEST_TTL_MS,
    rateLimitMax: DEFAULT_REQUEST_RATE_LIMIT_MAX,
    rateLimitWindowMs: DEFAULT_REQUEST_RATE_LIMIT_WINDOW_MS,
    maxJoinRequestBodyBytes: MAX_JOIN_REQUEST_BODY_BYTES,
    note: "Hub v1 default baseline (5 join requests / 10 min per IP, <= 4 KiB body, 7-day TTL, idempotent per publicKey). Runtime hub serve flags (joinCode, trustProxy, allowJoinRequests) are not persisted and not fabricated.",
  };
}

function allowedLoopbackHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const normalized = host.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`
  );
}

function allowedLoopbackOrigin(
  origin: string | undefined,
  port: number,
  required: boolean,
): boolean {
  if (origin === undefined) return !required;
  const normalized = origin.trim().toLowerCase();
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}`
  );
}

function allowedSecFetchSite(value: string | undefined): boolean {
  if (value === undefined) return true;
  const normalized = value.trim().toLowerCase();
  return normalized === "same-origin" || normalized === "none";
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function timingSafeStringEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function baseSecurityHeaders(): Record<string, string> {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    ...baseSecurityHeaders(),
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  secrets: readonly (string | undefined)[],
  details?: Record<string, unknown>,
): void {
  const safeMessage = redactHubUiText(message, secrets);
  sendJson(res, status, {
    error: {
      code,
      message: safeMessage,
      ...(details ? { details } : {}),
    },
  });
}

async function readBoundedJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const contentLengthRaw = req.headers["content-length"];
  if (contentLengthRaw !== undefined) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HubError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds ${maxBytes} bytes.`,
      );
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HubError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds ${maxBytes} bytes.`,
      );
    }
    chunks.push(buf);
  }
  if (total === 0) {
    throw new HubError(400, "INVALID_REQUEST", "Expected JSON request body.");
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HubError(400, "INVALID_REQUEST", "Invalid JSON body.");
  }
}

async function assertValidEd25519PublicKey(key: string): Promise<void> {
  const trimmed = key.trim();
  if (!trimmed) {
    throw new HubError(400, "INVALID_REQUEST", "Public key must be non-empty.");
  }
  try {
    await importPublicKeyRaw(trimmed);
  } catch {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      `Invalid Ed25519 public key "${trimmed}".`,
    );
  }
}

function deriveSnapshotChanges(
  newer: HubSnapshot,
  older: HubSnapshot,
): HubUiChangeKind[] {
  const changes: HubUiChangeKind[] = [];
  if (newer.fsRootCid.toV1().toString() !== older.fsRootCid.toV1().toString()) {
    changes.push("fs");
  }
  if (
    newer.membershipCid.toV1().toString() !==
    older.membershipCid.toV1().toString()
  ) {
    changes.push("membership");
  }
  if (
    newer.profilesCid.toV1().toString() !== older.profilesCid.toV1().toString()
  ) {
    changes.push("profiles");
  }
  if (
    newer.authorityCid.toV1().toString() !==
    older.authorityCid.toV1().toString()
  ) {
    changes.push("authority");
  }
  return changes;
}

export async function startHubOwnerUiServer(
  options: StartHubOwnerUiServerOptions,
): Promise<RunningHubOwnerUiServer> {
  const requestedHost = options.host ?? "127.0.0.1";
  if (requestedHost !== "127.0.0.1") {
    throw new HostError(
      `Refusing to bind Hub Owner UI to non-loopback host "${requestedHost}". Only 127.0.0.1 is allowed.`,
      2,
      "INVALID_ARGUMENT",
    );
  }
  const requestedPort = options.port ?? 0;
  if (
    !Number.isSafeInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  ) {
    throw new HostError(
      `Invalid Hub Owner UI port ${String(requestedPort)}. Expected integer 0..65535.`,
      2,
      "INVALID_ARGUMENT",
    );
  }

  let targetResolver: HubTargetResolver;
  if (options.targetResolver) {
    targetResolver = options.targetResolver;
  } else {
    if (!options.hubUrl || !options.expectedOwner) {
      throw new HostError(
        "startHubOwnerUiServer requires either targetResolver or both hubUrl and expectedOwner.",
        2,
        "INVALID_ARGUMENT",
      );
    }
    const fixedTarget: HubResolvedTarget = {
      hubUrl: normalizeHubUrl(options.hubUrl),
      expectedOwner: options.expectedOwner.trim(),
      source: options.targetSource ?? "static",
      ...(options.alias ? { alias: options.alias } : {}),
      ...(options.swarmId ? { swarmId: options.swarmId } : {}),
      ...(options.knownAuthorityEpoch !== undefined
        ? { knownAuthorityEpoch: options.knownAuthorityEpoch }
        : {}),
    };
    targetResolver = {
      resolve: () => Promise.resolve(fixedTarget),
    };
  }

  const identity = options.identity;
  const readOnlyFlag = Boolean(options.readOnly);
  const mode: HubUiMode = options.hubDir ? "same-host-local" : "remote-proxy";
  const upstreamTimeoutMs =
    options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());

  let uiSessionToken = randomBytes(32).toString("hex");
  const blockCache = new BlockLruCache();
  let sessionSwarmId: string | undefined = options.swarmId;
  let knownAuthorityEpoch = options.knownAuthorityEpoch ?? 1;
  let currentLimits: HubLimits = { ...DEFAULT_HUB_LIMITS };

  const activeSecrets = (): readonly (string | undefined)[] => [
    identity.privateKey,
    uiSessionToken,
  ];

  async function upstreamFetch(
    target: HubResolvedTarget,
    method: "GET" | "POST",
    endpointPath: string,
    bodyBytes: Uint8Array,
    contentType?: string,
    swarmIdOverride?: string,
  ): Promise<Response> {
    const fullUrl = `${target.hubUrl}${endpointPath}`;
    const parsed = new URL(fullUrl);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    const scopeSwarmId = swarmIdOverride ?? target.swarmId ?? sessionSwarmId;
    const authorization = await signHubHttpRequest({
      method,
      pathAndQuery,
      ...(scopeSwarmId
        ? { swarmId: scopeSwarmId }
        : { owner: target.expectedOwner, host: parsed.host }),
      bodyBytes,
      identity,
      ts: now(),
    });
    const headers: Record<string, string> = {
      authorization,
      ...(contentType ? { "content-type": contentType } : {}),
    };
    const signal = AbortSignal.timeout(upstreamTimeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(fullUrl, {
        method,
        headers,
        ...(method === "POST" ? { body: Buffer.from(bodyBytes) } : {}),
        signal,
      });
    } catch (cause) {
      throw new HubError(
        503,
        "HUB_UNAVAILABLE",
        `Hub unreachable at ${target.hubUrl}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (!response.ok) {
      let code = "HUB_UNAVAILABLE";
      let message = `Hub HTTP ${response.status} ${response.statusText}`;
      let details: Record<string, unknown> | undefined;
      try {
        const parsedErr = (await response.json()) as
          | {
              error?: {
                code?: string;
                message?: string;
                details?: Record<string, unknown>;
              };
            }
          | null
          | undefined;
        if (parsedErr?.error?.code) code = parsedErr.error.code;
        if (parsedErr?.error?.message) message = parsedErr.error.message;
        if (parsedErr?.error?.details) details = parsedErr.error.details;
      } catch {
        // Non-JSON upstream error.
      }
      throw new HubError(
        response.status,
        code,
        redactHubUiText(message, activeSecrets()),
        details,
      );
    }
    return response;
  }

  async function upstreamJson<T>(
    target: HubResolvedTarget,
    method: "GET" | "POST",
    endpointPath: string,
    body?: unknown,
    swarmIdOverride?: string,
  ): Promise<T> {
    const bodyBytes =
      method === "POST"
        ? new TextEncoder().encode(JSON.stringify(body ?? {}))
        : new Uint8Array(0);
    const res = await upstreamFetch(
      target,
      method,
      endpointPath,
      bodyBytes,
      method === "POST" ? "application/json; charset=utf-8" : undefined,
      swarmIdOverride,
    );
    return (await res.json()) as T;
  }

  async function fetchBlocksWithCache(
    target: HubResolvedTarget,
    rawCids: readonly (string | CID)[],
    swarmId: string,
    limits: HubLimits,
  ): Promise<Map<string, Uint8Array>> {
    const unique = [
      ...new Set(
        rawCids.map((item) =>
          typeof item === "string"
            ? CID.parse(item).toV1().toString()
            : item.toV1().toString(),
        ),
      ),
    ];
    const result = new Map<string, Uint8Array>();
    const missing: string[] = [];
    for (const key of unique) {
      const hit = blockCache.get(key);
      if (hit) result.set(key, hit);
      else missing.push(key);
    }
    if (missing.length === 0) {
      return result;
    }

    const batchSize = Math.max(1, limits.maxBatchCids);
    for (let i = 0; i < missing.length; i += batchSize) {
      let pending = missing.slice(i, i + batchSize);
      while (pending.length > 0) {
        const bodyBytes = new TextEncoder().encode(
          JSON.stringify({ cids: pending }),
        );
        const res = await upstreamFetch(
          target,
          "POST",
          "/v1/blocks/get",
          bodyBytes,
          "application/json; charset=utf-8",
          swarmId,
        );
        const carBytes = new Uint8Array(await res.arrayBuffer());
        const blocks = await decodeBlocksFromCar(carBytes, limits);
        const returned = new Set<string>();
        let progressed = 0;
        for (const block of blocks) {
          const key = block.cid.toV1().toString();
          returned.add(key);
          blockCache.set(key, block.bytes);
          if (!result.has(key)) {
            result.set(key, block.bytes);
            progressed += 1;
          }
        }
        const nextPending = pending.filter((k) => !returned.has(k));
        if (progressed === 0 || nextPending.length === pending.length) {
          break;
        }
        pending = nextPending;
      }
    }
    return result;
  }

  interface VerifiedStateResult {
    target: HubResolvedTarget;
    info: HubInfoResponse & { capabilities?: Record<string, unknown> };
    head: HubHead;
    snapshot: HubSnapshot;
    snapshotCid: string;
    authority: HubAuthority;
    authorityKeys: string[];
    authorityCid: string;
    history: HubUiHistoryEntry[];
    trust: HubUiTrustStatus;
  }

  async function inspectVerifiedHubState(
    target: HubResolvedTarget,
  ): Promise<VerifiedStateResult> {
    const verifiedAt = new Date(now()).toISOString();
    const info = await upstreamJson<
      HubInfoResponse & { capabilities?: Record<string, unknown> }
    >(target, "GET", "/v1/info");

    // Fail fast BEFORE issuing any swarmId-scoped signed requests if owner/swarmId do not match.
    if (
      typeof info.swarmId !== "string" ||
      !/^[a-f0-9]{16}$/u.test(info.swarmId)
    ) {
      throw new HubError(
        502,
        "INVALID_REQUEST",
        "Hub /v1/info returned an invalid swarmId.",
      );
    }
    if (info.owner !== target.expectedOwner) {
      throw new HubError(
        403,
        "OWNER_MISMATCH",
        `Hub owner mismatch: expected ${target.expectedOwner}, got ${String(info.owner)}.`,
      );
    }
    if (target.swarmId !== undefined && info.swarmId !== target.swarmId) {
      throw new HubError(
        403,
        "SWARM_ID_MISMATCH",
        `Hub swarmId mismatch: expected ${target.swarmId}, got ${info.swarmId}.`,
      );
    }

    const activeSwarmId = info.swarmId;
    // Keep safe default limits during 2-hop verification; do not trust info.limits or persist sessionSwarmId yet.
    const verificationLimits: HubLimits = { ...DEFAULT_HUB_LIMITS };

    let headCid: CID;
    try {
      headCid = CID.parse(info.headCid).toV1();
    } catch {
      throw new HubError(
        502,
        "INVALID_REQUEST",
        "Hub /v1/info returned an invalid headCid.",
      );
    }

    // Fetch ONLY headCid, current snapshotCid, and authorityCid for 2-hop verification.
    const headMap = await fetchBlocksWithCache(
      target,
      [headCid],
      activeSwarmId,
      verificationLimits,
    );
    const headBytes = headMap.get(headCid.toString());
    if (!headBytes) {
      throw new HubError(
        502,
        "MISSING_BLOCKS",
        `Hub did not return HEAD block ${headCid.toString()}.`,
      );
    }
    const head = decodeDagCborBlock<HubHead>(headCid, headBytes);
    if ((head.v as unknown) !== 1 || !CID.asCID(head.current)) {
      throw new HubError(502, "INVALID_REQUEST", "Malformed HubHead block.");
    }

    const currentSnapshotCid = head.current.toV1();
    const currentSnapshotMap = await fetchBlocksWithCache(
      target,
      [currentSnapshotCid],
      activeSwarmId,
      verificationLimits,
    );
    const currentSnapshotBytes = currentSnapshotMap.get(
      currentSnapshotCid.toString(),
    );
    if (!currentSnapshotBytes) {
      throw new HubError(
        502,
        "MISSING_BLOCKS",
        `Hub did not return current snapshot ${currentSnapshotCid.toString()}.`,
      );
    }
    const snapshot = decodeDagCborBlock<HubSnapshot>(
      currentSnapshotCid,
      currentSnapshotBytes,
    );
    if (
      (snapshot.v as unknown) !== 1 ||
      snapshot.seq !== info.seq ||
      !CID.asCID(snapshot.fsRootCid) ||
      !CID.asCID(snapshot.authorityCid) ||
      !CID.asCID(snapshot.membershipCid) ||
      !CID.asCID(snapshot.profilesCid) ||
      typeof snapshot.updatedAt !== "string"
    ) {
      throw new HubError(
        502,
        "INVALID_REQUEST",
        "HubSnapshot metadata does not match /v1/info.",
      );
    }

    const authorityCid = snapshot.authorityCid.toV1();
    const authorityMap = await fetchBlocksWithCache(
      target,
      [authorityCid],
      activeSwarmId,
      verificationLimits,
    );
    const authorityBytes = authorityMap.get(authorityCid.toString());
    if (!authorityBytes) {
      throw new HubError(
        502,
        "MISSING_BLOCKS",
        `Hub did not return HubAuthority block ${authorityCid.toString()}.`,
      );
    }
    const authority = decodeDagCborBlock<HubAuthority>(
      authorityCid,
      authorityBytes,
    );

    const safeAuthorizedKeys = Array.isArray(authority.authorizedHubKeys)
      ? authority.authorizedHubKeys.filter(
          (k): k is string => typeof k === "string" && k.length > 0,
        )
      : [];

    // 2-hop trust chain verification
    let authoritySignatureValid = false;
    let trustErrorCode: string | undefined;
    let trustReason: string | undefined;

    try {
      await verifyHubAuthority(authority, info.swarmId, target.expectedOwner);
      authoritySignatureValid = true;
    } catch (cause) {
      trustErrorCode = "INVALID_AUTHORITY_SIGNATURE";
      trustReason = cause instanceof Error ? cause.message : String(cause);
    }

    const minEpoch = Math.max(
      knownAuthorityEpoch,
      target.knownAuthorityEpoch ?? 1,
    );
    const epochNotRolledBack =
      typeof authority.authorityEpoch === "number" &&
      Number.isSafeInteger(authority.authorityEpoch) &&
      authority.authorityEpoch >= minEpoch;
    if (!epochNotRolledBack && !trustReason) {
      trustErrorCode = "INVALID_AUTHORITY_EPOCH";
      trustReason = `HubAuthority rollback detected: received epoch ${String(authority.authorityEpoch)}, known >= ${minEpoch}.`;
    }

    const hubKeyAuthorized =
      info.hubPublicKey === target.expectedOwner ||
      safeAuthorizedKeys.includes(info.hubPublicKey);
    if (!hubKeyAuthorized && !trustReason) {
      trustErrorCode = "HUB_KEY_UNAUTHORIZED";
      trustReason = `Hub public key ${info.hubPublicKey} is not authorized by Owner HubAuthority (epoch ${String(authority.authorityEpoch)}).`;
    }

    const headSignatureValid = await verifyHubHeadAttestation(
      {
        swarmId: info.swarmId,
        seq: info.seq,
        headCid: info.headCid,
        signedAt: info.signedAt,
      },
      info.hubPublicKey,
      info.headSignature,
    );
    if (!headSignatureValid && !trustReason) {
      trustErrorCode = "INVALID_HEAD_SIGNATURE";
      trustReason = "Invalid Hub headSignature attestation on /v1/info.";
    }

    const signedAtMs = Date.parse(info.signedAt);
    const signedAtFresh =
      Number.isFinite(signedAtMs) &&
      Math.abs(now() - signedAtMs) <= AUTH_TIMESTAMP_SKEW_MS;
    if (!signedAtFresh && !trustReason) {
      trustErrorCode = "STALE_HEAD_SIGNATURE";
      trustReason =
        "Hub headSignature signedAt is outside the allowed 120s window.";
    }

    let validatedLimits: HubLimits | undefined;
    try {
      validatedLimits = validateUpstreamHubLimits(info.limits);
    } catch (cause) {
      if (!trustReason) {
        trustErrorCode = "INVALID_LIMITS";
        trustReason = cause instanceof Error ? cause.message : String(cause);
      }
    }

    const verified =
      authoritySignatureValid &&
      epochNotRolledBack &&
      hubKeyAuthorized &&
      headSignatureValid &&
      signedAtFresh &&
      validatedLimits !== undefined;

    const decodedSnapshots: Array<{ cid: string; snap: HubSnapshot }> = [
      { cid: currentSnapshotCid.toString(), snap: snapshot },
    ];

    // ONLY AFTER 2-hop verification succeeds: persist sessionSwarmId/limits/epoch and fetch head.history.
    if (verified && validatedLimits !== undefined) {
      currentLimits = validatedLimits;
      sessionSwarmId = activeSwarmId;
      knownAuthorityEpoch = Math.max(
        knownAuthorityEpoch,
        authority.authorityEpoch,
      );

      const validHistoryCids: CID[] = [];
      if (Array.isArray(head.history)) {
        for (const item of head.history) {
          const parsedCid = CID.asCID(item);
          if (parsedCid) validHistoryCids.push(parsedCid.toV1());
        }
      }
      if (validHistoryCids.length > 0) {
        const historyMap = await fetchBlocksWithCache(
          target,
          validHistoryCids,
          activeSwarmId,
          currentLimits,
        );
        const seenSnapCids = new Set<string>([currentSnapshotCid.toString()]);
        for (const snapCid of validHistoryCids) {
          const key = snapCid.toString();
          if (seenSnapCids.has(key)) continue;
          seenSnapCids.add(key);
          const raw = historyMap.get(key);
          if (!raw) continue;
          try {
            const decoded = decodeDagCborBlock<HubSnapshot>(snapCid, raw);
            if (
              (decoded.v as unknown) === 1 &&
              typeof decoded.seq === "number" &&
              typeof decoded.updatedAt === "string" &&
              CID.asCID(decoded.fsRootCid) &&
              CID.asCID(decoded.authorityCid) &&
              CID.asCID(decoded.membershipCid) &&
              CID.asCID(decoded.profilesCid)
            ) {
              decodedSnapshots.push({ cid: key, snap: decoded });
            }
          } catch {
            // Ignore malformed historical block while keeping current snapshot.
          }
        }
      }
    }

    decodedSnapshots.sort((a, b) => b.snap.seq - a.snap.seq);
    const history: HubUiHistoryEntry[] = decodedSnapshots.map((entry, idx) => {
      const older = decodedSnapshots[idx + 1];
      return {
        seq: entry.snap.seq,
        snapshotCid: entry.cid,
        updatedAt: entry.snap.updatedAt,
        fsRootCid: entry.snap.fsRootCid.toV1().toString(),
        membershipCid: entry.snap.membershipCid.toV1().toString(),
        profilesCid: entry.snap.profilesCid.toV1().toString(),
        authorityCid: entry.snap.authorityCid.toV1().toString(),
        changes: older ? deriveSnapshotChanges(entry.snap, older.snap) : [],
        current: entry.cid === currentSnapshotCid.toString(),
      };
    });

    return {
      target,
      info,
      head,
      snapshot,
      snapshotCid: currentSnapshotCid.toString(),
      authority,
      authorityKeys: safeAuthorizedKeys,
      authorityCid: authorityCid.toString(),
      history,
      trust: {
        verified,
        ...(trustErrorCode ? { errorCode: trustErrorCode } : {}),
        ...(trustReason
          ? { reason: redactHubUiText(trustReason, activeSecrets()) }
          : {}),
        headSignatureValid,
        authoritySignatureValid,
        hubKeyAuthorized,
        signedAtFresh,
        verifiedAt,
      },
    };
  }

  function computeSessionAccess(
    expectedOwner: string,
    infoOwner: string | undefined,
    trustVerified: boolean,
    trustReason: string | undefined,
  ): HubOwnerUiSnapshot["session"] {
    const isOwner =
      identity.publicKey === expectedOwner &&
      (infoOwner === undefined || infoOwner === identity.publicKey);
    if (readOnlyFlag) {
      return {
        localPublicKey: identity.publicKey,
        isOwner,
        readOnlyFlag: true,
        writable: false,
        readOnlyReason: "read-only-flag",
        readOnlyMessage:
          "Started with --read-only; all Hub write actions are disabled.",
      };
    }
    if (!isOwner) {
      return {
        localPublicKey: identity.publicKey,
        isOwner: false,
        readOnlyFlag: false,
        writable: false,
        readOnlyReason: "not-owner",
        readOnlyMessage: `Local identity (${identity.publicKey}) does not match Swarm Owner (${expectedOwner}). Read-only observation only.`,
      };
    }
    if (!trustVerified) {
      return {
        localPublicKey: identity.publicKey,
        isOwner: true,
        readOnlyFlag: false,
        writable: false,
        readOnlyReason: "trust-verification-failed",
        readOnlyMessage:
          trustReason ??
          "Hub trust verification failed; write actions are blocked.",
      };
    }
    return {
      localPublicKey: identity.publicKey,
      isOwner: true,
      readOnlyFlag: false,
      writable: true,
      readOnlyReason: null,
    };
  }

  async function buildSnapshot(): Promise<HubOwnerUiSnapshot> {
    const fetchedAt = new Date(now()).toISOString();
    const target = await targetResolver.resolve();
    const storage = await collectLocalStorageTelemetry(options.hubDir);
    const policy = defaultPolicyBaseline();
    const invites = {
      joinCommand: `ipab swarm join ${target.hubUrl} --owner ${target.expectedOwner}`,
      connectCommand: `ipab swarm connect ${target.hubUrl} --owner ${target.expectedOwner}`,
    };
    const configuredMaxHistory =
      storage.available && storage.maxHistory !== undefined
        ? storage.maxHistory
        : null;

    let state: VerifiedStateResult;
    try {
      state = await inspectVerifiedHubState(target);
    } catch (cause) {
      const errStatus = cause instanceof HubError ? cause.status : 503;
      const errCode =
        cause instanceof HubError ? cause.code : "HUB_UNAVAILABLE";
      const errMsg = redactHubUiText(
        cause instanceof Error ? cause.message : String(cause),
        activeSecrets(),
      );
      const session = computeSessionAccess(
        target.expectedOwner,
        undefined,
        false,
        errMsg,
      );
      return {
        v: 1,
        fetchedAt,
        mode,
        target: {
          hubUrl: target.hubUrl,
          expectedOwner: target.expectedOwner,
          source: target.source,
          ...(target.alias ? { alias: target.alias } : {}),
        },
        session,
        trust: {
          verified: false,
          errorCode: errCode,
          reason: errMsg,
          headSignatureValid: false,
          authoritySignatureValid: false,
          hubKeyAuthorized: false,
          signedAtFresh: false,
          verifiedAt: fetchedAt,
        },
        history: [],
        historyWindow: {
          observedCount: 0,
          configuredMax: configuredMaxHistory,
          defaultMax: DEFAULT_MAX_HISTORY,
          source:
            configuredMaxHistory !== null
              ? "same-host-local"
              : "default-baseline",
        },
        requests: {
          available: false,
          reason: errMsg,
          items: [],
          pendingCount: 0,
          maxPendingRequests: policy.maxPendingRequests,
        },
        members: {
          available: false,
          reason: errMsg,
          items: [],
          totalCount: 0,
          rwCount: 0,
          roCount: 0,
        },
        storage,
        policy,
        invites,
        upstreamError: {
          status: errStatus,
          code: errCode,
          message: errMsg,
        },
      };
    }

    const session = computeSessionAccess(
      target.expectedOwner,
      state.info.owner,
      state.trust.verified,
      state.trust.reason,
    );

    // Fetch members & pending join requests ONLY after 2-hop trust verification succeeds.
    let membersAvailable = false;
    let membersReason: string | undefined;
    let memberItems: HubOwnerUiMemberRow[] = [];
    let requestsAvailable = false;
    let requestsReason: string | undefined;
    let requestItems: HubPendingRequest[] = [];

    if (!state.trust.verified) {
      const untrustedReason =
        state.trust.reason ??
        "Hub 2-hop trust verification failed; skipping authenticated Hub queries.";
      membersReason = untrustedReason;
      requestsReason = untrustedReason;
    } else {
      try {
        const memberRes = await upstreamJson<{ members: HubMemberSummary[] }>(
          target,
          "GET",
          "/v1/membership/members",
          undefined,
          state.info.swarmId,
        );
        const mapped: HubOwnerUiMemberRow[] = memberRes.members.map((m) => ({
          ...m,
          isOwner: m.publicKey === state.info.owner,
          immutable: m.publicKey === state.info.owner,
        }));
        mapped.sort((a, b) => {
          if (a.isOwner && !b.isOwner) return -1;
          if (!a.isOwner && b.isOwner) return 1;
          return a.publicKey.localeCompare(b.publicKey);
        });
        memberItems = mapped;
        membersAvailable = true;
      } catch (cause) {
        membersReason = redactHubUiText(
          cause instanceof Error ? cause.message : String(cause),
          activeSecrets(),
        );
      }

      if (session.isOwner) {
        try {
          const reqRes = await upstreamJson<{ requests: HubPendingRequest[] }>(
            target,
            "GET",
            "/v1/membership/requests",
            undefined,
            state.info.swarmId,
          );
          requestItems = reqRes.requests;
          requestsAvailable = true;
        } catch (cause) {
          requestsReason = redactHubUiText(
            cause instanceof Error ? cause.message : String(cause),
            activeSecrets(),
          );
        }
      } else {
        requestsReason =
          "Pending join requests require Swarm Owner identity (GET /v1/membership/requests is Owner-only).";
      }
    }

    const rwCount = memberItems.filter((m) =>
      m.permissions.includes("write"),
    ).length;
    const roCount = memberItems.length - rwCount;

    const authorityKeys: HubUiAuthorityKeyEntry[] = state.authorityKeys.map(
      (publicKey) => ({
        publicKey,
        active: publicKey === state.info.hubPublicKey,
      }),
    );

    return {
      v: 1,
      fetchedAt,
      mode,
      target: {
        hubUrl: target.hubUrl,
        expectedOwner: target.expectedOwner,
        source: target.source,
        ...(target.alias ? { alias: target.alias } : {}),
      },
      session,
      trust: state.trust,
      info: state.info,
      pointers: {
        headCid: state.info.headCid,
        snapshotCid: state.snapshotCid,
        fsRootCid: state.snapshot.fsRootCid.toV1().toString(),
        membershipCid: state.snapshot.membershipCid.toV1().toString(),
        profilesCid: state.snapshot.profilesCid.toV1().toString(),
        authorityCid: state.authorityCid,
        updatedAt: state.snapshot.updatedAt,
      },
      authority: {
        authorityEpoch:
          typeof state.authority.authorityEpoch === "number" &&
          Number.isSafeInteger(state.authority.authorityEpoch)
            ? state.authority.authorityEpoch
            : 0,
        updatedAt:
          typeof state.authority.updatedAt === "string"
            ? state.authority.updatedAt
            : "",
        authorityCid: state.authorityCid,
        authorizedHubKeys: [...state.authorityKeys],
        keys: authorityKeys,
      },
      history: state.history,
      historyWindow: {
        observedCount: state.history.length,
        configuredMax: configuredMaxHistory,
        defaultMax: DEFAULT_MAX_HISTORY,
        source:
          configuredMaxHistory !== null
            ? "same-host-local"
            : "default-baseline",
      },
      requests: {
        available: requestsAvailable,
        ...(requestsReason ? { reason: requestsReason } : {}),
        items: requestItems,
        pendingCount: requestItems.length,
        maxPendingRequests: policy.maxPendingRequests,
      },
      members: {
        available: membersAvailable,
        ...(membersReason ? { reason: membersReason } : {}),
        items: memberItems,
        totalCount: memberItems.length,
        rwCount,
        roCount,
      },
      storage,
      policy,
      invites,
    };
  }

  async function requireWritableVerifiedState(): Promise<VerifiedStateResult> {
    if (readOnlyFlag) {
      throw new HubError(
        403,
        "READ_ONLY_MODE",
        "Hub Owner UI was started with --read-only; write actions are disabled.",
      );
    }
    const target = await targetResolver.resolve();
    if (identity.publicKey !== target.expectedOwner) {
      throw new HubError(
        403,
        "OWNER_REQUIRED",
        `Local identity (${identity.publicKey}) is not the Swarm Owner (${target.expectedOwner}).`,
      );
    }
    const state = await inspectVerifiedHubState(target);
    if (state.info.owner !== identity.publicKey) {
      throw new HubError(
        403,
        "OWNER_REQUIRED",
        `Local identity does not match Hub Owner (${state.info.owner}).`,
      );
    }
    if (!state.trust.verified) {
      throw new HubError(
        403,
        "HUB_UNTRUSTED",
        state.trust.reason ??
          "Refusing write action: Hub 2-hop trust chain verification failed.",
      );
    }
    return state;
  }

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    boundPort: number,
  ): Promise<void> {
    const secrets = activeSecrets();
    try {
      // Layer 1 & 2: Strict loopback Host, Sec-Fetch-Site, and Origin validation.
      if (!allowedLoopbackHost(req.headers.host, boundPort)) {
        sendError(
          res,
          403,
          "FORBIDDEN_HOST",
          "Invalid Host header; only local loopback host is permitted.",
          secrets,
        );
        return;
      }

      const secFetchSite =
        typeof req.headers["sec-fetch-site"] === "string"
          ? req.headers["sec-fetch-site"]
          : undefined;
      if (!allowedSecFetchSite(secFetchSite)) {
        sendError(
          res,
          403,
          "FORBIDDEN_FETCH_SITE",
          "Cross-site or cross-port requests are rejected.",
          secrets,
        );
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const origin =
        typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      const isMutating = method !== "GET" && method !== "HEAD";
      if (!allowedLoopbackOrigin(origin, boundPort, isMutating)) {
        sendError(
          res,
          403,
          "FORBIDDEN_ORIGIN",
          "Missing or disallowed Origin header.",
          secrets,
        );
        return;
      }

      const parsedUrl = new URL(
        req.url ?? "/",
        `http://127.0.0.1:${boundPort}`,
      );
      const pathname = parsedUrl.pathname;

      if (pathname === "/" || pathname === "/index.html") {
        if (method !== "GET" && method !== "HEAD") {
          sendError(
            res,
            405,
            "METHOD_NOT_ALLOWED",
            "Only GET and HEAD are allowed on /.",
            secrets,
          );
          return;
        }
        const target = await targetResolver.resolve();
        const initialWritable =
          !readOnlyFlag && identity.publicKey === target.expectedOwner;
        const scriptNonce = randomBytes(16).toString("hex");
        const html = renderHubOwnerUiHtml({
          csrfToken: uiSessionToken,
          scriptNonce,
          mode,
          writable: initialWritable,
        });
        const body = Buffer.from(html, "utf8");
        res.writeHead(200, {
          ...baseSecurityHeaders(),
          "content-type": "text/html; charset=utf-8",
          "content-length": String(body.byteLength),
          "content-security-policy": `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        });
        if (method === "HEAD") res.end();
        else res.end(body);
        return;
      }

      const assetSpec = HUB_UI_ASSETS[pathname];
      if (assetSpec !== undefined) {
        if (method !== "GET" && method !== "HEAD") {
          sendError(
            res,
            405,
            "METHOD_NOT_ALLOWED",
            `Only GET and HEAD are allowed on ${pathname}.`,
            secrets,
          );
          return;
        }
        const assetPath = resolveHubUiAssetPath(assetSpec.fileName);
        const assetBytes = await readFile(assetPath);
        res.writeHead(200, {
          ...baseSecurityHeaders(),
          "content-type": assetSpec.contentType,
          "content-length": String(assetBytes.byteLength),
        });
        if (method === "HEAD") res.end();
        else res.end(assetBytes);
        return;
      }

      if (pathname === "/api/snapshot") {
        if (method !== "GET") {
          sendError(
            res,
            405,
            "METHOD_NOT_ALLOWED",
            "Only GET is allowed on /api/snapshot.",
            secrets,
          );
          return;
        }
        const snap = await buildSnapshot();
        sendJson(res, 200, snap);
        return;
      }

      const isKnownWriteRoute =
        pathname === "/api/requests/review" ||
        pathname === "/api/members/mutate" ||
        pathname === "/api/authority/update";

      if (!isKnownWriteRoute) {
        sendError(
          res,
          404,
          "NOT_FOUND",
          `Unknown route ${method} ${pathname}.`,
          secrets,
        );
        return;
      }

      if (method !== "POST") {
        sendError(
          res,
          405,
          "METHOD_NOT_ALLOWED",
          `Only POST is allowed on ${pathname}.`,
          secrets,
        );
        return;
      }

      // Layer 3: Strict Content-Type + per-process CSRF token (timingSafeEqual) + 32 KiB body limit.
      const contentType =
        typeof req.headers["content-type"] === "string"
          ? req.headers["content-type"]
          : undefined;
      if (!isJsonContentType(contentType)) {
        sendError(
          res,
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Content-Type must be application/json.",
          secrets,
        );
        return;
      }

      const providedCsrf =
        typeof req.headers["x-ipab-csrf-token"] === "string"
          ? req.headers["x-ipab-csrf-token"]
          : "";
      if (
        !providedCsrf ||
        !uiSessionToken ||
        !timingSafeStringEqual(providedCsrf, uiSessionToken)
      ) {
        sendError(
          res,
          403,
          "INVALID_CSRF_TOKEN",
          "Missing or invalid X-IPAB-CSRF-Token header.",
          secrets,
        );
        return;
      }

      const rawBody = await readBoundedJsonBody(req, MAX_BFF_BODY_BYTES);
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        sendError(
          res,
          400,
          "INVALID_REQUEST",
          "Expected JSON object request body.",
          secrets,
        );
        return;
      }
      const body = rawBody as Record<string, unknown>;

      // Write authorization guards: --read-only -> Owner identity -> 2-hop verified Hub.
      const state = await requireWritableVerifiedState();

      if (pathname === "/api/requests/review") {
        const requestId =
          typeof body.requestId === "string" ? body.requestId.trim() : "";
        const decision = body.decision;
        if (!requestId || (decision !== "approve" && decision !== "reject")) {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            'Expected requestId and decision ("approve" | "reject").',
          );
        }
        const permissions =
          decision === "approve"
            ? body.permissions === undefined
              ? (["read", "write"] as HubPermission[])
              : parseHubPermissions(body.permissions)
            : undefined;
        const receipt = await upstreamJson<HubHeadReceipt | { ok: true }>(
          state.target,
          "POST",
          "/v1/membership/requests/review",
          {
            requestId,
            decision,
            ...(permissions !== undefined ? { permissions } : {}),
          },
          state.info.swarmId,
        );
        sendJson(res, 200, receipt);
        return;
      }

      if (pathname === "/api/members/mutate") {
        const op = body.op;
        const publicKey =
          typeof body.publicKey === "string" ? body.publicKey.trim() : "";
        if (!publicKey || (op !== "set" && op !== "remove")) {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            'Expected op ("set" | "remove") and publicKey.',
          );
        }
        if (publicKey === state.info.owner) {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "Owner membership is immutable and cannot be modified or removed.",
          );
        }
        if (op === "set") {
          await assertValidEd25519PublicKey(publicKey);
        }
        const permissions =
          op === "set" ? parseHubPermissions(body.permissions) : undefined;
        const receipt = await upstreamJson<HubHeadReceipt>(
          state.target,
          "POST",
          "/v1/membership/members/mutate",
          op === "set"
            ? { op: "set", publicKey, permissions: permissions! }
            : { op: "remove", publicKey },
          state.info.swarmId,
        );
        sendJson(res, 200, receipt);
        return;
      }

      // Remaining known write route: POST /api/authority/update
      if (!Array.isArray(body.authorizedHubKeys)) {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          "Expected authorizedHubKeys array.",
        );
      }
      const dedupedKeys: string[] = [];
      const seen = new Set<string>();
      for (const item of body.authorizedHubKeys) {
        if (typeof item !== "string") {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "Every entry in authorizedHubKeys must be a string.",
          );
        }
        const trimmed = item.trim();
        await assertValidEd25519PublicKey(trimmed);
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          dedupedKeys.push(trimmed);
        }
      }
      if (dedupedKeys.length === 0) {
        throw new HubError(
          400,
          "EMPTY_AUTHORIZED_HUB_KEYS",
          "Refusing to clear authorizedHubKeys to 0 keys (self-lockout protection). Use atomic Replace Key to rotate in one authorityEpoch step.",
        );
      }

      const nextEpoch = state.authority.authorityEpoch + 1;
      if (body.expectedAuthorityEpoch !== undefined) {
        if (
          typeof body.expectedAuthorityEpoch !== "number" ||
          !Number.isSafeInteger(body.expectedAuthorityEpoch) ||
          body.expectedAuthorityEpoch < 1
        ) {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "expectedAuthorityEpoch must be a positive integer.",
          );
        }
        if (body.expectedAuthorityEpoch !== nextEpoch) {
          throw new HubError(
            409,
            "INVALID_AUTHORITY_EPOCH",
            `Expected authorityEpoch ${nextEpoch}, got ${body.expectedAuthorityEpoch}.`,
            { expectedAuthorityEpoch: nextEpoch },
          );
        }
      }

      const signed = await signHubAuthority(
        {
          v: 1,
          swarmId: state.info.swarmId,
          owner: state.target.expectedOwner,
          authorityEpoch: nextEpoch,
          authorizedHubKeys: dedupedKeys,
          updatedAt: new Date(now()).toISOString(),
        },
        identity.privateKey,
      );

      const receipt = await upstreamJson<HubHeadReceipt>(
        state.target,
        "POST",
        "/v1/authority/update",
        signed,
        state.info.swarmId,
      );
      knownAuthorityEpoch = Math.max(
        knownAuthorityEpoch,
        signed.authorityEpoch,
      );
      sendJson(res, 200, {
        ...receipt,
        authorityEpoch: signed.authorityEpoch,
      });
      return;
    } catch (cause) {
      if (cause instanceof HubError) {
        sendError(
          res,
          cause.status,
          cause.code,
          cause.message,
          secrets,
          cause.details,
        );
        return;
      }
      sendError(
        res,
        500,
        "INTERNAL_ERROR",
        cause instanceof Error ? cause.message : String(cause),
        secrets,
      );
    }
  }

  let boundPort = requestedPort;
  const server: Server = createServer((req, res) => {
    void handleRequest(req, res, boundPort);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  boundPort = addr.port;
  const url = `http://127.0.0.1:${boundPort}/`;

  return {
    url,
    host: "127.0.0.1",
    port: boundPort,
    mode,
    async close(): Promise<void> {
      uiSessionToken = "";
      blockCache.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
        server.closeAllConnections();
      });
    },
  };
}
