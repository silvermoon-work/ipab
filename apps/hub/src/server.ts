import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { blockLength, headerLength } from "@ipld/car/buffer-writer";
import { CarWriter } from "@ipld/car/writer";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { bundleLimits } from "@ipab/bundle";
import { generateKeyPair } from "@ipab/hub-protocol/crypto";
import {
  protectAccountOnly,
  requireAccountOnly,
} from "@ipab/hub-protocol/node/protected-files";
import {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  parseSwarmRootState,
  swarmRootType,
} from "@ipab/bundle/swarm-state";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  DEFAULT_HUB_LIMITS,
  DEFAULT_MAX_HISTORY,
  DEFAULT_MAX_PENDING_REQUESTS,
  DEFAULT_REQUEST_RATE_LIMIT_MAX,
  DEFAULT_REQUEST_RATE_LIMIT_WINDOW_MS,
  DEFAULT_REQUEST_TTL_MS,
  DEFAULT_STAGING_TTL_MS,
  MAX_JOIN_REQUEST_BODY_BYTES,
  NONCE_PRUNE_INTERVAL_MS,
  HubError,
  NonceReplayCache,
  bootstrapAuthScope,
  decodeBlocksFromCar,
  decodeDagCborBlock,
  encodeBlocksToCar,
  encodeDagCborBlock,
  hashFsMutationOps,
  parseHubHttpAuthorizationHeader,
  parseHubPermissions,
  signHubAuthority,
  signHubHeadAttestation,
  verifyHubAuthority,
  verifyHubHttpRequestSignatureFromDigest,
  verifyHubMemberProfile,
  type HubAuthority,
  type HubBlock,
  type HubFsMutationOp,
  type HubHead,
  type HubHeadReceipt,
  type HubInfoResponse,
  type HubLimits,
  type HubMemberProfile,
  type HubMemberSummary,
  type HubMembership,
  type HubPathConflict,
  type HubPendingRequest,
  type HubPermission,
  type HubProfilesMap,
  type HubSnapshot,
  type Identity,
} from "@ipab/hub-protocol";
import {
  DEFAULT_PROTECTED_ROOT_FILES,
  applyUnixfsMutations,
  createJsonBundle,
  extractBundleReferencedCids,
  findNonDirectoryAncestor,
  listUnixfsDirectory,
  normalizeSwarmFsPath,
  resolveUnixfsPath,
  type UnixfsMutation,
} from "@ipab/hub-protocol/unixfs";

const MAX_IDEMPOTENCY_PER_MEMBER = 128;
const MAX_IDEMPOTENCY_GLOBAL = 2048;
const MAX_VERIFIED_CLOSURE_CACHE = 16_384;
const CLOSURE_VERIFY_CONCURRENCY = 16;
const EMPTY_BYTES = new Uint8Array(0);
const EMPTY_SHA256_HEX = createHash("sha256").update(EMPTY_BYTES).digest("hex");

export const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
export const DEFAULT_API_RATE_LIMIT_MAX = 600;
export const DEFAULT_API_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 128;
export const DEFAULT_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface HubRequestLogEntry {
  ts: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  clientIp: string;
  callerKey?: string;
  errorCode?: string;
}

export interface HubHealthStatus {
  ok: boolean;
  status: "ok" | "shutting_down";
  uptimeMs: number;
}

interface HeadSnapshotBundle {
  readonly headCid: string;
  readonly head: HubHead;
  readonly snapshot: HubSnapshot;
  readonly authority: HubAuthority;
  readonly membership: HubMembership;
  readonly profiles: HubProfilesMap;
}

interface VerifiedClosureStats {
  readonly complete: boolean;
  readonly maxSubDepth: number;
  readonly maxSubRefHops: number;
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const failures: unknown[] = [];
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (failures.length === 0) {
        const current = index++;
        if (current >= items.length) return;
        try {
          await fn(items[current]!);
        } catch (error) {
          failures.push(error);
          return;
        }
      }
    }),
  );
  if (failures.length > 0) throw failures[0];
}

function collectDagCborCids(val: unknown, subDepth: number, out: CID[]): void {
  if (subDepth > bundleLimits.depth) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      `DAG-CBOR nesting depth exceeds limit (${bundleLimits.depth}).`,
    );
  }
  const linked = CID.asCID(val);
  if (linked) {
    out.push(linked);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectDagCborCids(item, subDepth + 1, out);
  } else if (val && typeof val === "object" && !(val instanceof Uint8Array)) {
    for (const item of Object.values(val)) {
      collectDagCborCids(item, subDepth + 1, out);
    }
  }
}

interface PersistedIdempotencyEntry extends HubHeadReceipt {
  requestHash?: string;
}

interface PersistedHubState {
  v: 1;
  swarmId: string;
  name: string;
  owner: string;
  hubPublicKey: string;
  seq: number;
  headCid: string;
  maxHistory: number;
  pendingRequests: HubPendingRequest[];
  idempotency: Record<string, PersistedIdempotencyEntry>;
}

export interface InitHubOptions {
  hubDir: string;
  name: string;
  ownerIdentity: Identity;
  hubIdentity?: Identity;
  authorizedHubKeys?: string[];
  swarmId?: string;
  maxHistory?: number;
}

export interface InitHubResult {
  hubDir: string;
  swarmId: string;
  name: string;
  owner: string;
  hubPublicKey: string;
  seq: number;
  headCid: string;
  authorityEpoch: number;
}

export interface HubServerOptions {
  hubDir: string;
  host?: string;
  port?: number;
  publicHost?: string;
  limits?: Partial<HubLimits>;
  trustProxy?: boolean | "cloudflare";
  allowJoinRequests?: boolean;
  joinCode?: string;
  maxPendingRequests?: number;
  requestTtlMs?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  apiRateLimitMax?: number;
  apiRateLimitWindowMs?: number;
  maxConcurrentRequests?: number;
  maxStorageBytes?: number;
  gcIntervalMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  stagingTtlMs?: number;
  now?: () => number;
  hubIdentityOverride?: Identity;
  onBlocksGet?: (cids: string[]) => void;
  onRequestLog?: (entry: HubRequestLogEntry) => void;
  onGcComplete?: (result: {
    removedBlocks: number;
    reclaimedBytes: number;
  }) => void;
}

export interface RunningHubServer {
  url: string;
  host: string;
  port: number;
  engine: HubEngine;
  server: Server;
  close(): Promise<void>;
}

const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_MAX_ATTEMPTS = 8;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function renameReplacingWithRetry(
  src: string,
  dest: string,
  renameFn: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  let delayMs = 10;
  for (let attempt = 1; ; attempt++) {
    try {
      await renameFn(src, dest);
      return;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (
        attempt >= RENAME_MAX_ATTEMPTS ||
        !code ||
        !WINDOWS_RENAME_RETRY_CODES.has(code)
      ) {
        throw cause;
      }
      await sleepMs(delayMs);
      delayMs = Math.min(delayMs * 2, 100);
    }
  }
}

async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let delayMs = 10;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
          "utf8",
        );
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw cause;
      let stale = false;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs >= LOCK_STALE_MS) {
          stale = true;
        } else {
          const text = await readFile(lockPath, "utf8").catch(() => "");
          if (text) {
            try {
              const parsed = JSON.parse(text) as { pid?: unknown };
              if (
                typeof parsed.pid === "number" &&
                !isProcessAlive(parsed.pid)
              ) {
                stale = true;
              }
            } catch {
              // Lock file may still be mid-write; retry shortly.
            }
          }
        }
      } catch (statCause) {
        const statCode = (statCause as NodeJS.ErrnoException | undefined)?.code;
        if (statCode === "ENOENT") continue;
      }
      if (stale) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new HubError(
          503,
          "HUB_UNAVAILABLE",
          `Timed out waiting for Hub state lock ${lockPath}.`,
        );
      }
      await sleepMs(delayMs);
      delayMs = Math.min(delayMs * 2, 100);
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (cause) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw cause;
  }
  await handle.close();
  try {
    await renameReplacingWithRetry(tmp, path);
  } catch (cause) {
    await unlink(tmp).catch(() => {});
    throw cause;
  }
}

async function atomicWriteProtectedJson(
  path: string,
  value: unknown,
): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (cause) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw cause;
  }
  await handle.close();
  try {
    await protectAccountOnly(tmp);
    await renameReplacingWithRetry(tmp, path);
  } catch (cause) {
    await unlink(tmp).catch(() => {});
    throw cause;
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

function normalizePublicHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("@") ||
    /\s/.test(trimmed)
  ) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      `Invalid publicHost "${raw}". Expected host or host:port.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      `Invalid publicHost "${raw}". Expected host or host:port.`,
    );
  }
  if (
    parsed.pathname !== "/" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname
  ) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      `Invalid publicHost "${raw}". Expected host or host:port.`,
    );
  }
  return trimmed;
}

async function generateEd25519Identity(): Promise<Identity> {
  const pair = await generateKeyPair();
  return { publicKey: pair.publicRaw, privateKey: pair.privatePkcs8 };
}

export async function initHub(options: InitHubOptions): Promise<InitHubResult> {
  const name = options.name.trim();
  if (!name || name.length > 120) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Hub name must be 1..120 chars.",
    );
  }
  const maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
  if (!Number.isSafeInteger(maxHistory) || maxHistory < 1) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "maxHistory must be a positive integer.",
    );
  }
  const swarmId = options.swarmId ?? randomBytes(8).toString("hex");
  if (!/^[a-f0-9]{16}$/u.test(swarmId)) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "swarmId must be 16 lowercase hexadecimal characters.",
    );
  }
  const hubIdentity = options.hubIdentity ?? (await generateEd25519Identity());

  await mkdir(options.hubDir, { recursive: true, mode: 0o700 });
  await protectAccountOnly(options.hubDir);
  const identityPath = join(options.hubDir, "hub-identity.json");
  await atomicWriteProtectedJson(identityPath, hubIdentity);
  await requireAccountOnly(identityPath);

  const store = new IpfsStore({ dataDir: join(options.hubDir, "blocks") });
  try {
    const fsRootStr = await createJsonBundle(
      store,
      swarmRootType,
      parseSwarmRootState({
        appPath: DEFAULT_SWARM_APP_PATH,
        bindingPath: DEFAULT_SWARM_BINDING_PATH,
        skillPath: DEFAULT_SWARM_SKILL_PATH,
        templatePath: DEFAULT_SWARM_TEMPLATE_PATH,
      }),
    );
    const fsRootCid = CID.parse(fsRootStr).toV1();

    const authorizedHubKeys = options.authorizedHubKeys?.length
      ? [...new Set(options.authorizedHubKeys)]
      : [hubIdentity.publicKey];
    const nowIso = new Date().toISOString();
    const authority = await signHubAuthority(
      {
        v: 1,
        swarmId,
        owner: options.ownerIdentity.publicKey,
        authorityEpoch: 1,
        authorizedHubKeys,
        updatedAt: nowIso,
      },
      options.ownerIdentity.privateKey,
    );
    const authorityBlock = await encodeDagCborBlock(authority);
    const membership: HubMembership = { v: 1, members: {} };
    const membershipBlock = await encodeDagCborBlock(membership);
    const profiles: HubProfilesMap = { v: 1, profiles: {} };
    const profilesBlock = await encodeDagCborBlock(profiles);

    const snapshot: HubSnapshot = {
      v: 1,
      seq: 1,
      fsRootCid,
      authorityCid: authorityBlock.cid,
      membershipCid: membershipBlock.cid,
      profilesCid: profilesBlock.cid,
      updatedAt: nowIso,
    };
    const snapshotBlock = await encodeDagCborBlock(snapshot);

    const head: HubHead = {
      v: 1,
      current: snapshotBlock.cid,
      history: [],
    };
    const headBlock = await encodeDagCborBlock(head);
    await Promise.all([
      store.put(authorityBlock.cid, authorityBlock.bytes),
      store.put(membershipBlock.cid, membershipBlock.bytes),
      store.put(profilesBlock.cid, profilesBlock.bytes),
      store.put(snapshotBlock.cid, snapshotBlock.bytes),
      store.put(headBlock.cid, headBlock.bytes),
    ]);

    const state: PersistedHubState = {
      v: 1,
      swarmId,
      name,
      owner: options.ownerIdentity.publicKey,
      hubPublicKey: hubIdentity.publicKey,
      seq: 1,
      headCid: headBlock.cid.toString(),
      maxHistory,
      pendingRequests: [],
      idempotency: {},
    };
    await atomicWriteJson(join(options.hubDir, "hub-state.json"), state);

    return {
      hubDir: options.hubDir,
      swarmId,
      name,
      owner: state.owner,
      hubPublicKey: state.hubPublicKey,
      seq: state.seq,
      headCid: state.headCid,
      authorityEpoch: 1,
    };
  } finally {
    await store.close();
  }
}

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly maxKeys = 4096,
  ) {}

  consume(
    key: string,
    nowMs: number,
  ): { allowed: boolean; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    const existing = this.hits.get(key);
    if (existing === undefined && this.hits.size >= this.maxKeys) {
      for (const [k, entries] of this.hits) {
        if (!entries.some((t) => t > cutoff)) this.hits.delete(k);
      }
      if (this.hits.size >= this.maxKeys) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(this.windowMs / 1000)),
        };
      }
    }
    const list = (existing ?? []).filter((t) => t > cutoff);
    if (list.length >= this.maxRequests) {
      const oldest = list[0]!;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + this.windowMs - nowMs) / 1000),
      );
      this.hits.set(key, list);
      return { allowed: false, retryAfterSeconds };
    }
    list.push(nowMs);
    this.hits.set(key, list);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export class HubEngine {
  readonly limits: HubLimits;
  readonly store: IpfsStore;
  private state: PersistedHubState;
  private readonly hubIdentity: Identity;
  private readonly statePath: string;
  private readonly stagingPath: string;
  private readonly nonceCache = new NonceReplayCache();
  private readonly joinNonceCache = new NonceReplayCache(
    4096,
    NONCE_PRUNE_INTERVAL_MS,
    64,
  );
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private readonly apiRateLimiter: SlidingWindowRateLimiter | undefined;
  private readonly maxConcurrentRequests: number;
  private readonly maxStorageBytes: number | undefined;
  private readonly trustProxy: boolean | "cloudflare";
  private readonly publicHost: string | undefined;
  private boundBootstrapHosts: ReadonlySet<string> | undefined;
  private readonly allowJoinRequests: boolean;
  private readonly joinCode: string | undefined;
  private readonly maxPendingRequests: number;
  private readonly requestTtlMs: number;
  private readonly stagingTtlMs: number;
  private readonly stagedBlocks = new Map<string, number>();
  private readonly verifiedClosures = new Map<
    string,
    { maxSubDepth: number; maxSubRefHops: number }
  >();
  private gcEpoch = 0;
  private headSnapshotCache: HeadSnapshotBundle | null = null;
  private headSnapshotInFlight: {
    headCid: string;
    promise: Promise<HeadSnapshotBundle>;
  } | null = null;
  private metadataDiskLoadCount = 0;
  private cachedStorageBytes: number | undefined;
  private shuttingDown = false;
  private activeRequests = 0;
  private readonly startedAtMs: number;
  private readonly now: () => number;
  private readonly onBlocksGet: ((cids: string[]) => void) | undefined;
  private readonly onRequestLog:
    ((entry: HubRequestLogEntry) => void) | undefined;
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(
    readonly hubDir: string,
    state: PersistedHubState,
    hubIdentity: Identity,
    store: IpfsStore,
    options: HubServerOptions,
  ) {
    this.state = state;
    this.hubIdentity = options.hubIdentityOverride ?? hubIdentity;
    this.store = store;
    this.statePath = join(hubDir, "hub-state.json");
    this.stagingPath = join(hubDir, "hub-staging.json");
    this.limits = { ...DEFAULT_HUB_LIMITS, ...(options.limits ?? {}) };
    this.trustProxy = options.trustProxy ?? false;
    this.publicHost =
      options.publicHost !== undefined
        ? normalizePublicHost(options.publicHost)
        : undefined;
    this.allowJoinRequests = options.allowJoinRequests ?? true;
    this.joinCode = options.joinCode;
    this.maxPendingRequests =
      options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS;
    this.requestTtlMs = options.requestTtlMs ?? DEFAULT_REQUEST_TTL_MS;
    this.stagingTtlMs = options.stagingTtlMs ?? DEFAULT_STAGING_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.startedAtMs = this.now();
    this.onBlocksGet = options.onBlocksGet;
    this.onRequestLog = options.onRequestLog;
    this.rateLimiter = new SlidingWindowRateLimiter(
      options.rateLimitMax ?? DEFAULT_REQUEST_RATE_LIMIT_MAX,
      options.rateLimitWindowMs ?? DEFAULT_REQUEST_RATE_LIMIT_WINDOW_MS,
    );
    const apiRateLimitMax =
      options.apiRateLimitMax ?? DEFAULT_API_RATE_LIMIT_MAX;
    if (apiRateLimitMax > 0) {
      this.apiRateLimiter = new SlidingWindowRateLimiter(
        apiRateLimitMax,
        options.apiRateLimitWindowMs ?? DEFAULT_API_RATE_LIMIT_WINDOW_MS,
      );
    }
    this.maxConcurrentRequests =
      options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
    if (
      options.maxStorageBytes !== undefined &&
      (!Number.isSafeInteger(options.maxStorageBytes) ||
        options.maxStorageBytes < 1)
    ) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "maxStorageBytes must be a positive integer.",
      );
    }
    this.maxStorageBytes = options.maxStorageBytes;
  }

  static async open(options: HubServerOptions): Promise<HubEngine> {
    const stateText = await readFile(
      join(options.hubDir, "hub-state.json"),
      "utf8",
    );
    const state = JSON.parse(stateText) as PersistedHubState;
    const identityPath = join(options.hubDir, "hub-identity.json");
    await requireAccountOnly(identityPath);
    const identityText = await readFile(identityPath, "utf8");
    const hubIdentity = JSON.parse(identityText) as Identity;
    const store = new IpfsStore({ dataDir: join(options.hubDir, "blocks") });
    const engine = new HubEngine(
      options.hubDir,
      state,
      hubIdentity,
      store,
      options,
    );
    await engine.loadStaging();
    return engine;
  }

  get swarmId(): string {
    return this.state.swarmId;
  }

  get owner(): string {
    return this.state.owner;
  }

  get headCid(): string {
    return this.state.headCid;
  }

  get seq(): number {
    return this.state.seq;
  }

  get nonceCacheSize(): number {
    return this.nonceCache.size;
  }

  get joinNonceCacheSize(): number {
    return this.joinNonceCache.size;
  }

  get verifiedClosureCacheSize(): number {
    return this.verifiedClosures.size;
  }

  get metadataLoadCount(): number {
    return this.metadataDiskLoadCount;
  }

  get stagedBlockCount(): number {
    return this.stagedBlocks.size;
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  getHealth(): HubHealthStatus {
    return {
      ok: !this.shuttingDown,
      status: this.shuttingDown ? "shutting_down" : "ok",
      uptimeMs: Math.max(0, this.now() - this.startedAtMs),
    };
  }

  /** Capture a point-in-time consistent state snapshot aligned with the current immutable headCid. */
  async getConsistentBackupPoint(): Promise<{
    swarmId: string;
    seq: number;
    headCid: string;
    state: PersistedHubState;
    stagedBlocks: Record<string, number>;
  }> {
    return this.withWriteLock(() =>
      Promise.resolve({
        swarmId: this.state.swarmId,
        seq: this.state.seq,
        headCid: this.state.headCid,
        state: structuredClone(this.state),
        stagedBlocks: Object.fromEntries(this.stagedBlocks.entries()),
      }),
    );
  }

  private getCachedClosure(
    key: string,
  ): { maxSubDepth: number; maxSubRefHops: number } | undefined {
    const entry = this.verifiedClosures.get(key);
    if (!entry) return undefined;
    this.verifiedClosures.delete(key);
    this.verifiedClosures.set(key, entry);
    return entry;
  }

  private setCachedClosure(
    key: string,
    stats: { maxSubDepth: number; maxSubRefHops: number },
  ): void {
    this.verifiedClosures.delete(key);
    if (this.verifiedClosures.size >= MAX_VERIFIED_CLOSURE_CACHE) {
      const oldestKey = this.verifiedClosures.keys().next().value!;
      this.verifiedClosures.delete(oldestKey);
    }
    this.verifiedClosures.set(key, stats);
  }

  setBoundListenAddress(host: string, port: number): void {
    if (this.publicHost !== undefined || this.trustProxy) {
      return;
    }
    const normalized = host.trim().toLowerCase();
    if (normalized === "0.0.0.0" || normalized === "::" || normalized === "") {
      return;
    }
    const allowed = new Set<string>();
    if (normalized === "127.0.0.1") {
      allowed.add(`127.0.0.1:${port}`);
      allowed.add(`localhost:${port}`);
    } else if (normalized === "localhost") {
      allowed.add(`localhost:${port}`);
      allowed.add(`127.0.0.1:${port}`);
      allowed.add(`[::1]:${port}`);
    } else if (normalized === "::1" || normalized === "[::1]") {
      allowed.add(`[::1]:${port}`);
      allowed.add(`localhost:${port}`);
    } else if (normalized.includes(":") && !normalized.startsWith("[")) {
      allowed.add(`[${normalized}]:${port}`);
    } else {
      allowed.add(`${normalized}:${port}`);
    }
    this.boundBootstrapHosts = allowed;
  }

  async close(): Promise<void> {
    await this.writeChain.catch(() => {});
    await this.store.close();
  }

  private async withReadStore<T>(
    fn: (store: IpfsStore) => Promise<T>,
  ): Promise<T> {
    const scoped = this.store.scope();
    try {
      return await fn(scoped);
    } finally {
      await scoped.close();
    }
  }

  private recordNonce(
    publicKey: string,
    nonce: string,
    cache: NonceReplayCache = this.nonceCache,
  ): void {
    const outcome = cache.checkAndRecordDetailed(publicKey, nonce, this.now());
    if (outcome === "replayed") {
      throw new HubError(401, "UNAUTHORIZED", "Replayed request nonce.");
    }
    if (outcome === "capacity_exceeded") {
      throw new HubError(
        429,
        "RATE_LIMITED",
        "Too many requests in the replay window. Retry later.",
        undefined,
        1,
      );
    }
  }

  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.writeChain;
    this.writeChain = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async saveState(): Promise<void> {
    await withFileLock(`${this.statePath}.lock`, () =>
      atomicWriteJson(this.statePath, this.state),
    );
  }

  private async loadStaging(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.stagingPath, "utf8");
    } catch (cause) {
      if (
        typeof cause === "object" &&
        cause !== null &&
        "code" in cause &&
        (cause as { code?: unknown }).code === "ENOENT"
      ) {
        return;
      }
      throw cause;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    for (const [cidKey, uploadedAt] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof uploadedAt === "number" && Number.isFinite(uploadedAt)) {
        this.stagedBlocks.set(cidKey, uploadedAt);
      }
    }
  }

  private async saveStaging(): Promise<void> {
    await withFileLock(`${this.stagingPath}.lock`, () =>
      atomicWriteJson(
        this.stagingPath,
        Object.fromEntries(this.stagedBlocks.entries()),
      ),
    );
  }

  private pruneExpiredStaging(nowMs: number): boolean {
    let pruned = false;
    for (const [cidKey, uploadedAt] of this.stagedBlocks) {
      if (nowMs - uploadedAt >= this.stagingTtlMs) {
        this.stagedBlocks.delete(cidKey);
        pruned = true;
      }
    }
    return pruned;
  }

  private async getStorageBytes(): Promise<number> {
    if (this.cachedStorageBytes !== undefined) {
      return this.cachedStorageBytes;
    }
    const blocksDir = join(this.hubDir, "blocks", "blocks");
    let entries: string[];
    try {
      entries = await readdir(blocksDir);
    } catch {
      this.cachedStorageBytes = 0;
      return 0;
    }
    let total = 0;
    for (const name of entries) {
      try {
        const info = await stat(join(blocksDir, name));
        if (info.isFile()) total += info.size;
      } catch {
        // Ignore concurrent removals during initial scan.
      }
    }
    this.cachedStorageBytes = total;
    return total;
  }

  private recordIdempotencyEntry(
    callerPublicKey: string,
    scopedKey: string,
    receipt: HubHeadReceipt,
    requestHash: string,
  ): void {
    this.state.idempotency[scopedKey] = {
      seq: receipt.seq,
      headCid: receipt.headCid,
      requestHash,
    };
    const memberPrefix = `${callerPublicKey}:`;
    const memberKeys = Object.keys(this.state.idempotency).filter((key) =>
      key.startsWith(memberPrefix),
    );
    if (memberKeys.length > MAX_IDEMPOTENCY_PER_MEMBER) {
      for (const old of memberKeys.slice(
        0,
        memberKeys.length - MAX_IDEMPOTENCY_PER_MEMBER,
      )) {
        delete this.state.idempotency[old];
      }
    }
    const allKeys = Object.keys(this.state.idempotency);
    if (allKeys.length > MAX_IDEMPOTENCY_GLOBAL) {
      const byMember = new Map<string, string[]>();
      for (const key of allKeys) {
        const sep = key.indexOf(":");
        const member = sep === -1 ? key : key.slice(0, sep);
        let list = byMember.get(member);
        if (!list) {
          list = [];
          byMember.set(member, list);
        }
        list.push(key);
      }
      let excess = allKeys.length - MAX_IDEMPOTENCY_GLOBAL;
      while (excess > 0) {
        let largestList: string[] | undefined;
        for (const list of byMember.values()) {
          if (!largestList || list.length > largestList.length) {
            largestList = list;
          }
        }
        if (!largestList || largestList.length === 0) break;
        const oldest = largestList.shift()!;
        delete this.state.idempotency[oldest];
        excess -= 1;
      }
    }
  }

  private async loadHeadAndSnapshot(): Promise<HeadSnapshotBundle> {
    const targetHeadCid = this.state.headCid;
    if (this.headSnapshotCache?.headCid === targetHeadCid) {
      return this.headSnapshotCache;
    }
    if (this.headSnapshotInFlight?.headCid === targetHeadCid) {
      return this.headSnapshotInFlight.promise;
    }
    const promise = this.withReadStore(async (reader) => {
      this.metadataDiskLoadCount += 1;
      const headCid = CID.parse(targetHeadCid).toV1();
      const head = decodeDagCborBlock<HubHead>(
        headCid,
        await reader.block.get(headCid.toString()),
      );
      const snapshotCid = head.current.toV1();
      const snapshot = decodeDagCborBlock<HubSnapshot>(
        snapshotCid,
        await reader.block.get(snapshotCid.toString()),
      );
      const authorityCid = snapshot.authorityCid.toV1();
      const membershipCid = snapshot.membershipCid.toV1();
      const profilesCid = snapshot.profilesCid.toV1();
      const [authorityBytes, membershipBytes, profilesBytes] =
        await Promise.all([
          reader.block.get(authorityCid.toString()),
          reader.block.get(membershipCid.toString()),
          reader.block.get(profilesCid.toString()),
        ]);
      const authority = decodeDagCborBlock<HubAuthority>(
        authorityCid,
        authorityBytes,
      );
      const membership = decodeDagCborBlock<HubMembership>(
        membershipCid,
        membershipBytes,
      );
      const profiles = decodeDagCborBlock<HubProfilesMap>(
        profilesCid,
        profilesBytes,
      );
      const bundle: HeadSnapshotBundle = {
        headCid: targetHeadCid,
        head,
        snapshot,
        authority,
        membership,
        profiles,
      };
      if (this.state.headCid === targetHeadCid) {
        this.headSnapshotCache = bundle;
      }
      return bundle;
    }).finally(() => {
      if (this.headSnapshotInFlight?.promise === promise) {
        this.headSnapshotInFlight = null;
      }
    });
    this.headSnapshotInFlight = { headCid: targetHeadCid, promise };
    return promise;
  }

  private async advanceSnapshot(
    patch: {
      fsRootCid?: CID;
      authorityCid?: CID;
      authority?: HubAuthority;
      membershipCid?: CID;
      membership?: HubMembership;
      profilesCid?: CID;
      profiles?: HubProfilesMap;
    },
    onBeforeSave?: (receipt: HubHeadReceipt) => void,
  ): Promise<HubHeadReceipt> {
    const current = await this.loadHeadAndSnapshot();
    const { head, snapshot } = current;
    const nextSeq = this.state.seq + 1;
    const nowIso = new Date(this.now()).toISOString();
    const nextSnapshot: HubSnapshot = {
      v: 1,
      seq: nextSeq,
      fsRootCid: (patch.fsRootCid ?? snapshot.fsRootCid).toV1(),
      authorityCid: (patch.authorityCid ?? snapshot.authorityCid).toV1(),
      membershipCid: (patch.membershipCid ?? snapshot.membershipCid).toV1(),
      profilesCid: (patch.profilesCid ?? snapshot.profilesCid).toV1(),
      updatedAt: nowIso,
    };
    const snapshotBlock = await encodeDagCborBlock(nextSnapshot);
    const maxHistoryEntries = Math.max(0, this.state.maxHistory - 1);
    const nextHistory = [
      head.current.toV1(),
      ...head.history.map((c) => c.toV1()),
    ].slice(0, maxHistoryEntries);
    const nextHead: HubHead = {
      v: 1,
      current: snapshotBlock.cid,
      history: nextHistory,
    };
    const headBlock = await encodeDagCborBlock(nextHead);
    await Promise.all([
      this.store.put(snapshotBlock.cid, snapshotBlock.bytes),
      this.store.put(headBlock.cid, headBlock.bytes),
    ]);

    const prevSeq = this.state.seq;
    const prevHeadCid = this.state.headCid;
    const prevIdempotency = { ...this.state.idempotency };
    const receipt: HubHeadReceipt = {
      seq: nextSeq,
      headCid: headBlock.cid.toString(),
    };
    try {
      this.state.seq = receipt.seq;
      this.state.headCid = receipt.headCid;
      onBeforeSave?.(receipt);
      await this.saveState();
      this.headSnapshotCache = {
        headCid: receipt.headCid,
        head: nextHead,
        snapshot: nextSnapshot,
        authority: patch.authority ?? current.authority,
        membership: patch.membership ?? current.membership,
        profiles: patch.profiles ?? current.profiles,
      };
      return receipt;
    } catch (error) {
      this.state.seq = prevSeq;
      this.state.headCid = prevHeadCid;
      this.state.idempotency = prevIdempotency;
      throw error;
    }
  }

  private async hasLocalBlock(cid: CID): Promise<boolean> {
    const path = join(this.hubDir, "blocks", "blocks", cid.toV1().toString());
    try {
      const info = await stat(path);
      return info.isFile();
    } catch {
      return false;
    }
  }

  private async requireMember(
    publicKey: string,
    permission: HubPermission | "owner",
  ): Promise<void> {
    if (permission === "owner") {
      if (publicKey !== this.state.owner) {
        throw new HubError(403, "FORBIDDEN", "Owner authorization required.");
      }
      return;
    }
    if (publicKey === this.state.owner) return;
    const { membership } = await this.loadHeadAndSnapshot();
    const perms = membership.members[publicKey];
    if (!perms) {
      throw new HubError(
        403,
        "MEMBER_EXCLUDED",
        "Caller is not an approved Swarm member.",
      );
    }
    if (!perms.includes(permission)) {
      throw new HubError(
        403,
        "FORBIDDEN",
        `Member lacks "${permission}" permission.`,
      );
    }
  }

  private pruneExpiredRequests(nowMs: number): void {
    this.state.pendingRequests = this.state.pendingRequests.filter(
      (req) => Date.parse(req.expiresAt) > nowMs,
    );
  }

  async getInfo(callerPublicKey: string): Promise<HubInfoResponse> {
    await this.requireMember(callerPublicKey, "read");
    const { swarmId, name, owner, seq, headCid } = this.state;
    const signedAt = new Date(this.now()).toISOString();
    const headSignature = await signHubHeadAttestation(
      {
        swarmId,
        seq,
        headCid,
        signedAt,
      },
      this.hubIdentity.privateKey,
    );
    return {
      swarmId,
      name,
      owner,
      seq,
      headCid,
      hubPublicKey: this.hubIdentity.publicKey,
      signedAt,
      headSignature,
      limits: { ...this.limits },
    };
  }

  async updateAuthority(
    callerPublicKey: string,
    body: unknown,
  ): Promise<HubHeadReceipt> {
    await this.requireMember(callerPublicKey, "owner");
    return this.withWriteLock(async () => {
      await this.requireMember(callerPublicKey, "owner");
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          "Expected HubAuthority JSON.",
        );
      }
      const candidate = body as HubAuthority;
      await verifyHubAuthority(candidate, this.state.swarmId, this.state.owner);
      const { authority } = await this.loadHeadAndSnapshot();
      if (candidate.authorityEpoch !== authority.authorityEpoch + 1) {
        throw new HubError(
          409,
          "INVALID_AUTHORITY_EPOCH",
          `Expected authorityEpoch ${authority.authorityEpoch + 1}, got ${candidate.authorityEpoch}.`,
          { expectedAuthorityEpoch: authority.authorityEpoch + 1 },
        );
      }
      const block = await encodeDagCborBlock(candidate);
      await this.store.put(block.cid, block.bytes);
      return this.advanceSnapshot({
        authorityCid: block.cid,
        authority: candidate,
      });
    });
  }

  async createJoinRequest(
    applicantPublicKey: string,
    clientIp: string,
    body: unknown,
    onRateLimitPassed?: () => void,
  ): Promise<{ requestId: string; expiresAt: string }> {
    const nowMs = this.now();
    if (!this.allowJoinRequests) {
      throw new HubError(
        403,
        "FORBIDDEN",
        "Join requests are disabled on this Hub.",
      );
    }
    const rate = this.rateLimiter.consume(clientIp, nowMs);
    if (!rate.allowed) {
      throw new HubError(
        429,
        "RATE_LIMITED",
        "Too many join requests from this IP. Try again later.",
        undefined,
        rate.retryAfterSeconds,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HubError(400, "INVALID_REQUEST", "Expected JSON object body.");
    }
    const input = body as Record<string, unknown>;
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 64) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "name must be a non-empty string of at most 64 characters.",
      );
    }
    const note =
      input.note === undefined
        ? undefined
        : typeof input.note === "string"
          ? input.note.trim()
          : null;
    if (note === null || (note !== undefined && note.length > 256)) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "note must be a string of at most 256 characters.",
      );
    }
    if (this.joinCode !== undefined) {
      if (
        typeof input.joinCode !== "string" ||
        !constantTimeEqual(input.joinCode, this.joinCode)
      ) {
        throw new HubError(
          403,
          "INVALID_JOIN_CODE",
          "Invalid or missing joinCode.",
        );
      }
    }
    onRateLimitPassed?.();

    return this.withWriteLock(async () => {
      const { membership } = await this.loadHeadAndSnapshot();
      if (
        applicantPublicKey === this.state.owner ||
        Object.hasOwn(membership.members, applicantPublicKey)
      ) {
        throw new HubError(
          409,
          "ALREADY_MEMBER",
          "Caller is already an approved Swarm member.",
        );
      }
      this.pruneExpiredRequests(nowMs);
      const existingIdx = this.state.pendingRequests.findIndex(
        (req) => req.publicKey === applicantPublicKey,
      );
      if (
        existingIdx === -1 &&
        this.state.pendingRequests.length >= this.maxPendingRequests
      ) {
        throw new HubError(
          429,
          "REQUEST_QUEUE_FULL",
          "Pending join request queue is full.",
        );
      }
      const createdAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + this.requestTtlMs).toISOString();
      const requestId =
        existingIdx >= 0
          ? this.state.pendingRequests[existingIdx]!.requestId
          : randomUUID();
      const entry: HubPendingRequest = {
        requestId,
        publicKey: applicantPublicKey,
        name,
        ...(note ? { note } : {}),
        createdAt,
        expiresAt,
      };
      if (existingIdx >= 0) {
        this.state.pendingRequests[existingIdx] = entry;
      } else {
        this.state.pendingRequests.push(entry);
      }
      await this.saveState();
      return { requestId, expiresAt };
    });
  }

  async listJoinRequests(
    callerPublicKey: string,
  ): Promise<{ requests: HubPendingRequest[] }> {
    await this.requireMember(callerPublicKey, "owner");
    const nowMs = this.now();
    const hasExpired = this.state.pendingRequests.some(
      (req) => Date.parse(req.expiresAt) <= nowMs,
    );
    if (!hasExpired) {
      return { requests: [...this.state.pendingRequests] };
    }
    return this.withWriteLock(async () => {
      const before = this.state.pendingRequests.length;
      this.pruneExpiredRequests(this.now());
      if (this.state.pendingRequests.length !== before) {
        await this.saveState();
      }
      return { requests: [...this.state.pendingRequests] };
    });
  }

  async reviewJoinRequest(
    callerPublicKey: string,
    body: unknown,
  ): Promise<HubHeadReceipt | { ok: true }> {
    await this.requireMember(callerPublicKey, "owner");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HubError(400, "INVALID_REQUEST", "Expected JSON object body.");
    }
    const input = body as Record<string, unknown>;
    const requestId =
      typeof input.requestId === "string" ? input.requestId.trim() : "";
    const decision = input.decision;
    if (!requestId || (decision !== "approve" && decision !== "reject")) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        'Expected requestId and decision ("approve" | "reject").',
      );
    }
    const permissions =
      decision === "approve"
        ? input.permissions === undefined
          ? (["read", "write"] as HubPermission[])
          : parseHubPermissions(input.permissions)
        : undefined;

    return this.withWriteLock(async () => {
      await this.requireMember(callerPublicKey, "owner");
      this.pruneExpiredRequests(this.now());
      const idx = this.state.pendingRequests.findIndex(
        (req) => req.requestId === requestId,
      );
      if (idx === -1) {
        throw new HubError(
          404,
          "REQUEST_NOT_FOUND",
          `Join request "${requestId}" not found.`,
        );
      }
      const [req] = this.state.pendingRequests.splice(idx, 1);
      if (decision === "reject") {
        await this.saveState();
        return { ok: true };
      }
      const { membership } = await this.loadHeadAndSnapshot();
      const nextMembership: HubMembership = {
        v: 1,
        members: {
          ...membership.members,
          [req!.publicKey]: permissions!,
        },
      };
      const block = await encodeDagCborBlock(nextMembership);
      await this.store.put(block.cid, block.bytes);
      return this.advanceSnapshot({
        membershipCid: block.cid,
        membership: nextMembership,
      });
    });
  }

  async listMembers(
    callerPublicKey: string,
  ): Promise<{ members: HubMemberSummary[] }> {
    await this.requireMember(callerPublicKey, "read");
    const { membership, profiles } = await this.loadHeadAndSnapshot();
    const keys = [
      this.state.owner,
      ...Object.keys(membership.members)
        .filter((k) => k !== this.state.owner)
        .sort(),
    ];
    return this.withReadStore(async (reader) => {
      const members: HubMemberSummary[] = [];
      for (const publicKey of keys) {
        const permissions: HubPermission[] =
          publicKey === this.state.owner
            ? ["read", "write"]
            : membership.members[publicKey]!;
        const profileCid = profiles.profiles[publicKey];
        let profile: { name: string; description?: string } | undefined;
        if (profileCid) {
          const cid = profileCid.toV1();
          const decoded = decodeDagCborBlock<HubMemberProfile>(
            cid,
            await reader.block.get(cid.toString()),
          );
          profile = {
            name: decoded.name,
            ...(decoded.description !== undefined
              ? { description: decoded.description }
              : {}),
          };
        }
        members.push({
          publicKey,
          permissions,
          ...(profile ? { profile } : {}),
        });
      }
      return { members };
    });
  }

  async mutateMember(
    callerPublicKey: string,
    body: unknown,
  ): Promise<HubHeadReceipt> {
    await this.requireMember(callerPublicKey, "owner");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HubError(400, "INVALID_REQUEST", "Expected JSON object body.");
    }
    const input = body as Record<string, unknown>;
    const op = input.op;
    const publicKey =
      typeof input.publicKey === "string" ? input.publicKey.trim() : "";
    if (!publicKey || (op !== "set" && op !== "remove")) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        'Expected op ("set" | "remove") and publicKey.',
      );
    }
    if (publicKey === this.state.owner) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "Owner membership cannot be modified or removed via members/mutate.",
      );
    }
    const permissions =
      op === "set" ? parseHubPermissions(input.permissions) : undefined;

    return this.withWriteLock(async () => {
      await this.requireMember(callerPublicKey, "owner");
      const { membership } = await this.loadHeadAndSnapshot();
      const nextMembers = { ...membership.members };
      if (op === "set") {
        nextMembers[publicKey] = permissions!;
        this.state.pendingRequests = this.state.pendingRequests.filter(
          (req) => req.publicKey !== publicKey,
        );
      } else {
        delete nextMembers[publicKey];
      }
      const nextMembership: HubMembership = {
        v: 1,
        members: nextMembers,
      };
      const block = await encodeDagCborBlock(nextMembership);
      await this.store.put(block.cid, block.bytes);
      return this.advanceSnapshot({
        membershipCid: block.cid,
        membership: nextMembership,
      });
    });
  }

  async updateProfile(
    callerPublicKey: string,
    body: unknown,
  ): Promise<HubHeadReceipt> {
    await this.requireMember(callerPublicKey, "read");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "Expected MemberProfile JSON.",
      );
    }
    const profile = body as HubMemberProfile;
    if (profile.publicKey !== callerPublicKey) {
      throw new HubError(
        403,
        "FORBIDDEN",
        "Members can only update their own profile.",
      );
    }
    await verifyHubMemberProfile(profile, this.state.swarmId);

    return this.withWriteLock(async () => {
      await this.requireMember(callerPublicKey, "read");
      const { profiles } = await this.loadHeadAndSnapshot();
      const existingCid = profiles.profiles[callerPublicKey];
      if (existingCid) {
        const cid = existingCid.toV1();
        const prev = await this.withReadStore(async (reader) =>
          decodeDagCborBlock<HubMemberProfile>(
            cid,
            await reader.block.get(cid.toString()),
          ),
        );
        if (profile.seq <= prev.seq) {
          throw new HubError(
            409,
            "INVALID_PROFILE_SEQ",
            `Profile seq must be greater than ${prev.seq}.`,
            { currentSeq: prev.seq },
          );
        }
      }
      const profileBlock = await encodeDagCborBlock(profile);
      const nextProfiles: HubProfilesMap = {
        v: 1,
        profiles: {
          ...profiles.profiles,
          [callerPublicKey]: profileBlock.cid,
        },
      };
      const mapBlock = await encodeDagCborBlock(nextProfiles);
      await Promise.all([
        this.store.put(profileBlock.cid, profileBlock.bytes),
        this.store.put(mapBlock.cid, mapBlock.bytes),
      ]);
      return this.advanceSnapshot({
        profilesCid: mapBlock.cid,
        profiles: nextProfiles,
      });
    });
  }

  async hasBlocks(
    callerPublicKey: string,
    body: unknown,
  ): Promise<{ present: string[]; missing: string[] }> {
    await this.requireMember(callerPublicKey, "write");
    const cids = this.parseCidBatch(body);
    const present: string[] = [];
    const missing: string[] = [];
    for (const cid of cids) {
      const key = cid.toV1().toString();
      if (await this.hasLocalBlock(cid)) present.push(key);
      else missing.push(key);
    }
    return { present, missing };
  }

  private async *iterBoundedBlocks(
    reader: IpfsStore,
    cids: readonly CID[],
  ): AsyncGenerator<HubBlock> {
    let totalBytes = headerLength({ roots: [] });
    for (const cid of cids) {
      const v1 = cid.toV1();
      const key = v1.toString();
      const blockPath = join(this.hubDir, "blocks", "blocks", key);
      let fileSize: number;
      try {
        const info = await stat(blockPath);
        if (!info.isFile()) continue;
        fileSize = info.size;
      } catch {
        continue;
      }
      const estimatedEntryBytes = blockLength({
        cid: v1,
        bytes: { byteLength: fileSize } as Uint8Array,
      });
      if (totalBytes + estimatedEntryBytes > this.limits.maxBatchBytes) {
        break;
      }
      const bytes = await reader.block.get(key);
      const actualEntryBytes = blockLength({ cid: v1, bytes });
      if (totalBytes + actualEntryBytes > this.limits.maxBatchBytes) {
        break;
      }
      totalBytes += actualEntryBytes;
      yield { cid: v1, bytes };
    }
  }

  async getBlocksCar(
    callerPublicKey: string,
    body: unknown,
  ): Promise<Uint8Array> {
    await this.requireMember(callerPublicKey, "read");
    const cids = this.parseCidBatch(body);
    this.onBlocksGet?.(cids.map((cid) => cid.toV1().toString()));
    return this.withReadStore(async (reader) => {
      const blocks: HubBlock[] = [];
      for await (const block of this.iterBoundedBlocks(reader, cids)) {
        blocks.push(block);
      }
      return encodeBlocksToCar(blocks, this.limits.maxBatchBytes);
    });
  }

  private async streamBlocksCar(
    body: unknown,
    res: ServerResponse,
  ): Promise<number> {
    const cids = this.parseCidBatch(body);
    this.onBlocksGet?.(cids.map((cid) => cid.toV1().toString()));
    const { writer, out } = CarWriter.create([]);
    res.writeHead(200, {
      "content-type": "application/vnd.ipld.car; version=1",
      "cache-control": "no-store",
    });

    let writtenBytes = 0;
    const drain = (async () => {
      for await (const chunk of out) {
        if (res.destroyed) continue;
        writtenBytes += chunk.byteLength;
        if (!res.write(chunk)) {
          await once(res, "drain");
        }
      }
    })();

    const produce = this.withReadStore(async (reader) => {
      try {
        for await (const block of this.iterBoundedBlocks(reader, cids)) {
          if (res.destroyed) break;
          await writer.put(block);
        }
      } finally {
        await writer.close();
      }
    });

    await Promise.all([produce, drain]);
    if (!res.destroyed) {
      res.end();
    }
    return writtenBytes;
  }

  async putBlocksCar(
    callerPublicKey: string,
    carBytes: Uint8Array,
  ): Promise<{ stored: number; alreadyPresent: number }> {
    await this.requireMember(callerPublicKey, "write");
    if (carBytes.byteLength > this.limits.maxBatchBytes) {
      throw new HubError(
        413,
        "PAYLOAD_TOO_LARGE",
        `CAR payload exceeds maxBatchBytes (${this.limits.maxBatchBytes}).`,
      );
    }
    const blocks = await decodeBlocksFromCar(carBytes, this.limits);
    return this.withWriteLock(async () => {
      await this.requireMember(callerPublicKey, "write");
      const nowMs = this.now();
      let stored = 0;
      let alreadyPresent = 0;
      const toStore: Array<{ key: string; cid: CID; bytes: Uint8Array }> = [];
      const seen = new Set<string>();
      const batchKeys: string[] = [];
      for (const block of blocks) {
        const key = block.cid.toV1().toString();
        batchKeys.push(key);
        if (seen.has(key) || (await this.hasLocalBlock(block.cid))) {
          alreadyPresent += 1;
        } else {
          seen.add(key);
          toStore.push({ key, cid: block.cid, bytes: block.bytes });
        }
      }
      // Enforce storage quota before persisting new blocks.
      if (this.maxStorageBytes !== undefined && toStore.length > 0) {
        const usedBytes = await this.getStorageBytes();
        const incomingBytes = toStore.reduce(
          (sum, item) => sum + item.bytes.byteLength,
          0,
        );
        if (usedBytes + incomingBytes > this.maxStorageBytes) {
          throw new HubError(
            507,
            "STORAGE_QUOTA_EXCEEDED",
            `Storage quota exceeded (${usedBytes + incomingBytes} > ${this.maxStorageBytes} bytes).`,
            {
              usedBytes,
              incomingBytes,
              maxStorageBytes: this.maxStorageBytes,
            },
          );
        }
      }
      // Lazily prune expired staging entries alongside new staging registrations.
      const stagingPruned = this.pruneExpiredStaging(nowMs);
      // Register ALL blocks (including already-present renewals) in staging
      // and persist before writing any block to disk so concurrent or post-restart
      // GC can never delete freshly uploaded blocks.
      if (batchKeys.length > 0 || stagingPruned) {
        for (const key of batchKeys) {
          this.stagedBlocks.set(key, nowMs);
        }
        await this.saveStaging();
      }
      if (toStore.length > 0) {
        const failures: unknown[] = [];
        let index = 0;
        const workerCount = Math.min(16, toStore.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (failures.length === 0) {
              const current = index++;
              if (current >= toStore.length) return;
              const item = toStore[current]!;
              try {
                await this.store.put(item.cid, item.bytes);
                stored += 1;
                if (this.cachedStorageBytes !== undefined) {
                  this.cachedStorageBytes += item.bytes.byteLength;
                }
              } catch (error) {
                failures.push(error);
                return;
              }
            }
          }),
        );
        if (failures.length > 0) throw failures[0];
      }
      return { stored, alreadyPresent };
    });
  }

  private async verifyBlockClosurePresent(
    reader: IpfsStore,
    rootCid: CID,
    missing: Set<string>,
    visited: Set<string>,
    options: {
      useCache: boolean;
      cacheEpoch?: number;
      inFlight?: Map<string, Promise<VerifiedClosureStats>>;
      depth?: number;
      refHops?: number;
    } = { useCache: false },
  ): Promise<VerifiedClosureStats> {
    const depth = options.depth ?? 0;
    const refHops = options.refHops ?? 0;
    if (depth > bundleLimits.depth) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        `DAG depth exceeds limit (${bundleLimits.depth}).`,
      );
    }
    if (refHops > 256) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "Bundle CID reference chain depth exceeds limit (256).",
      );
    }
    const cid = rootCid.toV1();
    const key = cid.toString();
    visited.add(key);

    const checkStatsLimits = (stats: {
      maxSubDepth: number;
      maxSubRefHops: number;
    }): void => {
      if (depth + stats.maxSubDepth > bundleLimits.depth) {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          `DAG depth exceeds limit (${bundleLimits.depth}).`,
        );
      }
      if (refHops + stats.maxSubRefHops > 256) {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          "Bundle CID reference chain depth exceeds limit (256).",
        );
      }
    };

    if (options.useCache) {
      const cached = this.getCachedClosure(key);
      if (cached) {
        checkStatsLimits(cached);
        return {
          complete: true,
          maxSubDepth: cached.maxSubDepth,
          maxSubRefHops: cached.maxSubRefHops,
        };
      }
    }

    const inFlight =
      options.inFlight ?? new Map<string, Promise<VerifiedClosureStats>>();
    const existingWork = inFlight.get(key);
    if (existingWork) {
      const stats = await existingWork;
      checkStatsLimits(stats);
      return stats;
    }

    const work = (async (): Promise<VerifiedClosureStats> => {
      if (!(await this.hasLocalBlock(cid))) {
        missing.add(key);
        return { complete: false, maxSubDepth: 0, maxSubRefHops: 0 };
      }
      const bytes = await reader.block.get(key);
      const result = { complete: true, maxSubDepth: 0, maxSubRefHops: 0 };
      const cacheEpoch = options.cacheEpoch ?? this.gcEpoch;

      if (cid.code === dagPb.code) {
        let node: dagPb.PBNode;
        try {
          node = dagPb.decode(bytes);
        } catch {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            `Invalid DAG-PB block ${key}.`,
          );
        }
        await runBounded(
          node.Links,
          CLOSURE_VERIFY_CONCURRENCY,
          async (link) => {
            const child = await this.verifyBlockClosurePresent(
              reader,
              link.Hash,
              missing,
              visited,
              {
                useCache: options.useCache,
                cacheEpoch,
                inFlight,
                depth: depth + 1,
                refHops,
              },
            );
            if (!child.complete) result.complete = false;
            result.maxSubDepth = Math.max(
              result.maxSubDepth,
              child.maxSubDepth + 1,
            );
            result.maxSubRefHops = Math.max(
              result.maxSubRefHops,
              child.maxSubRefHops,
            );
          },
        );
        const referencedCids = await extractBundleReferencedCids(
          reader,
          cid,
          node,
        );
        await runBounded(
          referencedCids,
          CLOSURE_VERIFY_CONCURRENCY,
          async (refCid) => {
            const child = await this.verifyBlockClosurePresent(
              reader,
              refCid,
              missing,
              visited,
              {
                useCache: options.useCache,
                cacheEpoch,
                inFlight,
                depth: 0,
                refHops: refHops + 1,
              },
            );
            if (!child.complete) result.complete = false;
            result.maxSubRefHops = Math.max(
              result.maxSubRefHops,
              child.maxSubRefHops + 1,
            );
          },
        );
      } else if (cid.code === dagCbor.code) {
        let decoded: unknown;
        try {
          decoded = dagCbor.decode(bytes);
        } catch {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            `Invalid DAG-CBOR block ${key}.`,
          );
        }
        const linkedCids: CID[] = [];
        collectDagCborCids(decoded, 0, linkedCids);
        await runBounded(
          linkedCids,
          CLOSURE_VERIFY_CONCURRENCY,
          async (linked) => {
            const child = await this.verifyBlockClosurePresent(
              reader,
              linked,
              missing,
              visited,
              {
                useCache: options.useCache,
                cacheEpoch,
                inFlight,
                depth: depth + 1,
                refHops,
              },
            );
            if (!child.complete) result.complete = false;
            result.maxSubDepth = Math.max(
              result.maxSubDepth,
              child.maxSubDepth + 1,
            );
            result.maxSubRefHops = Math.max(
              result.maxSubRefHops,
              child.maxSubRefHops,
            );
          },
        );
      }

      if (options.useCache && result.complete && this.gcEpoch === cacheEpoch) {
        this.setCachedClosure(key, {
          maxSubDepth: result.maxSubDepth,
          maxSubRefHops: result.maxSubRefHops,
        });
      }
      return result;
    })();

    inFlight.set(key, work);
    return work;
  }

  async mutateFs(
    callerPublicKey: string,
    body: unknown,
  ): Promise<HubHeadReceipt> {
    await this.requireMember(callerPublicKey, "write");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HubError(400, "INVALID_REQUEST", "Expected JSON object body.");
    }
    const input = body as Record<string, unknown>;
    const idempotencyKey =
      typeof input.idempotencyKey === "string"
        ? input.idempotencyKey.trim()
        : "";
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "idempotencyKey must be a non-empty string (<= 128 chars).",
      );
    }
    if (!Array.isArray(input.ops) || input.ops.length === 0) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "ops must be a non-empty array.",
      );
    }
    if (input.ops.length > this.limits.maxMutationOps) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        `ops exceeds maxMutationOps (${this.limits.maxMutationOps}).`,
      );
    }

    const parsedOps: Array<{
      op: HubFsMutationOp;
      normalizedPath: string;
    }> = [];
    for (const rawOp of input.ops) {
      if (!rawOp || typeof rawOp !== "object" || Array.isArray(rawOp)) {
        throw new HubError(400, "INVALID_REQUEST", "Invalid mutation op.");
      }
      const rec = rawOp as Record<string, unknown>;
      if (rec.op !== "set" && rec.op !== "delete") {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          'Each op must have op "set" or "delete".',
        );
      }
      if (typeof rec.path !== "string") {
        throw new HubError(400, "INVALID_REQUEST", "op.path must be a string.");
      }
      let normalizedPath: string;
      try {
        normalizedPath = normalizeSwarmFsPath(rec.path, {
          allowRoot: false,
          allowTrailingSlash: false,
        }).path;
      } catch (cause) {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          cause instanceof Error ? cause.message : String(cause),
        );
      }
      const firstSegment = normalizedPath.split("/")[0]!;
      if (DEFAULT_PROTECTED_ROOT_FILES.has(firstSegment)) {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          `Protected root metadata path "${normalizedPath}" cannot be mutated.`,
        );
      }
      let expectedCid: string | null;
      if (rec.expectedCid === null) {
        expectedCid = null;
      } else if (typeof rec.expectedCid === "string") {
        try {
          expectedCid = CID.parse(rec.expectedCid).toV1().toString();
        } catch {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            `Invalid expectedCid "${rec.expectedCid}".`,
          );
        }
      } else {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          "op.expectedCid must be a CID string or null.",
        );
      }

      if (rec.op === "set") {
        if (typeof rec.targetCid !== "string") {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "set op requires targetCid.",
          );
        }
        let targetCid: string;
        try {
          targetCid = CID.parse(rec.targetCid).toV1().toString();
        } catch {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            `Invalid targetCid "${rec.targetCid}".`,
          );
        }
        parsedOps.push({
          op: { op: "set", path: normalizedPath, expectedCid, targetCid },
          normalizedPath,
        });
      } else {
        parsedOps.push({
          op: { op: "delete", path: normalizedPath, expectedCid },
          normalizedPath,
        });
      }
    }

    const requestHash = hashFsMutationOps(parsedOps.map(({ op }) => op));
    const scopedKey = `${callerPublicKey}:${idempotencyKey}`;

    const checkIdempotency = (): HubHeadReceipt | undefined => {
      const existingReceipt = this.state.idempotency[scopedKey];
      if (!existingReceipt) return undefined;
      if (
        existingReceipt.requestHash !== undefined &&
        existingReceipt.requestHash !== requestHash
      ) {
        throw new HubError(
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "Idempotency key was already used with a different mutation payload.",
          { idempotencyKey },
        );
      }
      return {
        seq: existingReceipt.seq,
        headCid: existingReceipt.headCid,
      };
    };

    const fastReceipt = checkIdempotency();
    if (fastReceipt) return fastReceipt;

    const targetCids: CID[] = [];
    for (const { op } of parsedOps) {
      if (op.op === "set") targetCids.push(CID.parse(op.targetCid));
    }

    const verifyTargets = async (): Promise<Set<string>> => {
      const missing = new Set<string>();
      const visited = new Set<string>();
      if (targetCids.length > 0) {
        const cacheEpoch = this.gcEpoch;
        const inFlight = new Map<string, Promise<VerifiedClosureStats>>();
        await this.withReadStore(async (reader) => {
          await runBounded(
            targetCids,
            CLOSURE_VERIFY_CONCURRENCY,
            async (cid) => {
              await this.verifyBlockClosurePresent(
                reader,
                cid,
                missing,
                visited,
                { useCache: true, cacheEpoch, inFlight },
              );
            },
          );
        });
      }
      if (missing.size > 0) {
        throw new HubError(
          422,
          "MISSING_BLOCKS",
          `Missing ${missing.size} referenced block(s) on Hub.`,
          { missingCids: [...missing] },
        );
      }
      return visited;
    };

    // Verify immutable DAG closure OUTSIDE the write lock so large publishes never starve other writers.
    const preLockGcEpoch = this.gcEpoch;
    let visited = await verifyTargets();

    return this.withWriteLock(async () => {
      await this.requireMember(callerPublicKey, "write");
      const existingReceipt = checkIdempotency();
      if (existingReceipt) return existingReceipt;

      if (this.gcEpoch !== preLockGcEpoch) {
        visited = await verifyTargets();
      }

      return this.withReadStore(async (reader) => {
        const { snapshot } = await this.loadHeadAndSnapshot();
        const currentFsRoot = snapshot.fsRootCid.toV1();

        // Check per-path expectedCid optimistic locks and Dir-vs-File ancestor conflicts atomically.
        const conflicts: HubPathConflict[] = [];
        const missingDeletes: string[] = [];
        for (const { op, normalizedPath } of parsedOps) {
          if (op.op === "set") {
            const blockingAncestor = await findNonDirectoryAncestor(
              reader,
              currentFsRoot,
              normalizedPath,
            );
            if (blockingAncestor) {
              const ancestorCid = blockingAncestor.cid.toV1().toString();
              conflicts.push({
                path: normalizedPath,
                expectedCid: op.expectedCid,
                actualCid: ancestorCid,
                baseCid: op.expectedCid,
                oursCid: op.targetCid,
                theirsCid: ancestorCid,
              });
              continue;
            }
          }
          const actual = await resolveUnixfsPath(
            reader,
            currentFsRoot,
            normalizedPath,
          );
          const actualCid = actual ? actual.toV1().toString() : null;
          if (actualCid !== op.expectedCid) {
            conflicts.push({
              path: normalizedPath,
              expectedCid: op.expectedCid,
              actualCid,
              baseCid: op.expectedCid,
              oursCid: op.op === "set" ? op.targetCid : null,
              theirsCid: actualCid,
            });
          } else if (op.op === "delete" && actualCid === null) {
            missingDeletes.push(normalizedPath);
          }
        }
        if (conflicts.length > 0) {
          throw new HubError(
            409,
            "PATH_CONFLICT",
            "One or more target paths changed since expectedCid.",
            {
              seq: this.state.seq,
              headCid: this.state.headCid,
              conflicts,
            },
          );
        }
        if (missingDeletes.length > 0) {
          throw new HubError(
            404,
            "NOT_FOUND",
            `Path "${missingDeletes[0]!}" does not exist.`,
          );
        }

        const unixfsOps: UnixfsMutation[] = parsedOps.map(({ op }) =>
          op.op === "set"
            ? { op: "set", path: op.path, targetCid: CID.parse(op.targetCid) }
            : { op: "delete", path: op.path },
        );
        const applied = await applyUnixfsMutations(
          reader,
          currentFsRoot,
          unixfsOps,
        );
        let receipt: HubHeadReceipt;
        if (!applied.changed) {
          receipt = { seq: this.state.seq, headCid: this.state.headCid };
          const prevIdempotency = { ...this.state.idempotency };
          try {
            this.recordIdempotencyEntry(
              callerPublicKey,
              scopedKey,
              receipt,
              requestHash,
            );
            await this.saveState();
          } catch (error) {
            this.state.idempotency = prevIdempotency;
            throw error;
          }
        } else {
          receipt = await this.advanceSnapshot(
            {
              fsRootCid: applied.newRootCid.toV1(),
            },
            (nextReceipt) => {
              this.recordIdempotencyEntry(
                callerPublicKey,
                scopedKey,
                nextReceipt,
                requestHash,
              );
            },
          );
        }
        let stagingChanged = false;
        for (const committedCid of visited) {
          if (this.stagedBlocks.delete(committedCid)) {
            stagingChanged = true;
          }
        }
        if (stagingChanged) {
          await this.saveStaging();
        }
        return receipt;
      });
    });
  }

  /** Collect all blocks unreachable from the current headCid (current + bounded history) and not in active staging window. */
  async gc(): Promise<{ removedBlocks: number; reclaimedBytes: number }> {
    return this.withWriteLock(async () => {
      const nowMs = this.now();
      if (this.pruneExpiredStaging(nowMs)) {
        await this.saveStaging();
      }
      const reachable = new Set<string>();
      const missing = new Set<string>();
      await this.withReadStore(async (reader) => {
        await this.verifyBlockClosurePresent(
          reader,
          CID.parse(this.state.headCid),
          missing,
          reachable,
          { useCache: false },
        );
      });
      if (missing.size > 0) {
        throw new HubError(
          500,
          "INCOMPLETE_CLOSURE",
          `Aborting GC: ${missing.size} reachable block(s) are missing from Hub storage.`,
          { missingCids: [...missing] },
        );
      }
      const blocksDir = join(this.hubDir, "blocks", "blocks");
      let entries: string[];
      try {
        entries = await readdir(blocksDir);
      } catch {
        return { removedBlocks: 0, reclaimedBytes: 0 };
      }
      let removedBlocks = 0;
      let reclaimedBytes = 0;
      for (const name of entries) {
        if (reachable.has(name) || this.stagedBlocks.has(name)) continue;
        let parsed: CID;
        try {
          parsed = CID.parse(name);
        } catch {
          continue;
        }
        if (parsed.toV1().toString() !== name) continue;
        const full = join(blocksDir, name);
        const info = await stat(full);
        if (!info.isFile()) continue;
        if (removedBlocks === 0) {
          this.gcEpoch += 1;
          this.verifiedClosures.clear();
        }
        await unlink(full);
        removedBlocks += 1;
        reclaimedBytes += info.size;
      }
      if (removedBlocks > 0) {
        this.gcEpoch += 1;
        this.verifiedClosures.clear();
        if (this.cachedStorageBytes !== undefined) {
          this.cachedStorageBytes = Math.max(
            0,
            this.cachedStorageBytes - reclaimedBytes,
          );
        }
      }
      return { removedBlocks, reclaimedBytes };
    });
  }

  /** Helper for inspecting a directory on the current Hub fsRoot (useful in diagnostics/tests). */
  async listFsRootNames(): Promise<Map<string, CID>> {
    const { snapshot } = await this.loadHeadAndSnapshot();
    return this.withReadStore((reader) =>
      listUnixfsDirectory(reader, snapshot.fsRootCid.toV1()),
    );
  }

  private parseCidBatch(body: unknown): CID[] {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HubError(400, "INVALID_REQUEST", "Expected JSON object body.");
    }
    const rawCids = (body as Record<string, unknown>).cids;
    if (!Array.isArray(rawCids)) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "cids must be an array of CID strings.",
      );
    }
    if (rawCids.length > this.limits.maxBatchCids) {
      throw new HubError(
        413,
        "PAYLOAD_TOO_LARGE",
        `cids batch exceeds maxBatchCids (${this.limits.maxBatchCids}).`,
      );
    }
    const cids: CID[] = [];
    for (const item of rawCids) {
      if (typeof item !== "string") {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          "Each CID must be a string.",
        );
      }
      try {
        cids.push(CID.parse(item).toV1());
      } catch {
        throw new HubError(400, "INVALID_REQUEST", `Invalid CID "${item}".`);
      }
    }
    return cids;
  }

  private extractClientIp(req: IncomingMessage): string {
    if (this.trustProxy === "cloudflare") {
      const cfIp = req.headers["cf-connecting-ip"];
      if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim();
    }
    if (this.trustProxy === true || this.trustProxy === "cloudflare") {
      const xff = req.headers["x-forwarded-for"];
      if (typeof xff === "string" && xff.trim()) {
        const parts = xff
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean);
        if (parts.length > 0) {
          return parts[parts.length - 1]!;
        }
      }
    }
    return req.socket.remoteAddress ?? "unknown";
  }

  private resolveRoute(
    method: string,
    pathname: string,
  ):
    | {
        kind: "join";
        maxBodyBytes: number;
        allowsBootstrap: true;
      }
    | {
        kind: "member";
        permission: HubPermission | "owner";
        maxBodyBytes: number;
        allowsBootstrap?: boolean;
        routeKey:
          | "info"
          | "authority_update"
          | "requests_list"
          | "requests_review"
          | "members_list"
          | "members_mutate"
          | "profile_update"
          | "blocks_has"
          | "blocks_get"
          | "blocks_put"
          | "fs_mutate";
      }
    | undefined {
    const jsonMaxBytes = 1024 * 1024;
    if (method === "GET") {
      if (pathname === "/v1/info") {
        return {
          kind: "member",
          permission: "read",
          maxBodyBytes: jsonMaxBytes,
          allowsBootstrap: true,
          routeKey: "info",
        };
      }
      if (pathname === "/v1/membership/requests") {
        return {
          kind: "member",
          permission: "owner",
          maxBodyBytes: jsonMaxBytes,
          routeKey: "requests_list",
        };
      }
      if (pathname === "/v1/membership/members") {
        return {
          kind: "member",
          permission: "read",
          maxBodyBytes: jsonMaxBytes,
          routeKey: "members_list",
        };
      }
      return undefined;
    }
    if (method === "POST") {
      switch (pathname) {
        case "/v1/membership/requests/create":
          return {
            kind: "join",
            maxBodyBytes: MAX_JOIN_REQUEST_BODY_BYTES,
            allowsBootstrap: true,
          };
        case "/v1/authority/update":
          return {
            kind: "member",
            permission: "owner",
            maxBodyBytes: jsonMaxBytes,
            routeKey: "authority_update",
          };
        case "/v1/membership/requests/review":
          return {
            kind: "member",
            permission: "owner",
            maxBodyBytes: jsonMaxBytes,
            routeKey: "requests_review",
          };
        case "/v1/membership/members/mutate":
          return {
            kind: "member",
            permission: "owner",
            maxBodyBytes: jsonMaxBytes,
            routeKey: "members_mutate",
          };
        case "/v1/profile/update":
          return {
            kind: "member",
            permission: "read",
            maxBodyBytes: jsonMaxBytes,
            routeKey: "profile_update",
          };
        case "/v1/blocks/has":
          return {
            kind: "member",
            permission: "write",
            maxBodyBytes: jsonMaxBytes,
            routeKey: "blocks_has",
          };
        case "/v1/blocks/get":
          return {
            kind: "member",
            permission: "read",
            maxBodyBytes: jsonMaxBytes,
            routeKey: "blocks_get",
          };
        case "/v1/blocks/put":
          return {
            kind: "member",
            permission: "write",
            maxBodyBytes: this.limits.maxBatchBytes,
            routeKey: "blocks_put",
          };
        case "/v1/fs/mutate":
          return {
            kind: "member",
            permission: "write",
            maxBodyBytes: jsonMaxBytes,
            routeKey: "fs_mutate",
          };
        default:
          return undefined;
      }
    }
    return undefined;
  }

  async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const startedAtMs = this.now();
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    let pathname = rawUrl;
    const clientIp = this.extractClientIp(req);
    let status = 200;
    let callerKey: string | undefined;
    let errorCode: string | undefined;
    let enteredConcurrencySlot = false;

    try {
      const parsed = new URL(rawUrl, "http://127.0.0.1");
      pathname = parsed.pathname;

      if (pathname === "/healthz" && (method === "GET" || method === "HEAD")) {
        const health = this.getHealth();
        status = health.ok ? 200 : 503;
        const extraHeaders: Record<string, string> = health.ok
          ? {}
          : { connection: "close" };
        if (method === "HEAD") {
          res.writeHead(status, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            ...extraHeaders,
          });
          res.end();
        } else {
          sendJson(res, status, health, extraHeaders);
        }
        return;
      }

      if (this.shuttingDown) {
        throw new HubError(
          503,
          "SERVICE_UNAVAILABLE",
          "Hub server is shutting down.",
          undefined,
          1,
        );
      }

      if (
        this.maxConcurrentRequests > 0 &&
        this.activeRequests >= this.maxConcurrentRequests
      ) {
        throw new HubError(
          503,
          "SERVICE_UNAVAILABLE",
          "Too many concurrent requests. Retry later.",
          undefined,
          1,
        );
      }
      this.activeRequests += 1;
      enteredConcurrencySlot = true;

      const nowMs = this.now();

      // Pre-body auth header + timestamp validation before buffering any bytes.
      const parsedAuth = parseHubHttpAuthorizationHeader(
        typeof req.headers.authorization === "string"
          ? req.headers.authorization
          : undefined,
        nowMs,
      );
      callerKey = parsedAuth.publicKey;

      const route = this.resolveRoute(method, pathname);
      if (!route) {
        throw new HubError(
          404,
          "NOT_FOUND",
          `Unknown endpoint ${method} ${pathname}.`,
        );
      }

      // Apply all-endpoint API rate limiting on member routes before buffering body.
      if (route.kind === "member" && this.apiRateLimiter) {
        const rate = this.apiRateLimiter.consume(clientIp, nowMs);
        if (!rate.allowed) {
          throw new HubError(
            429,
            "RATE_LIMITED",
            "Too many requests from this IP. Try again later.",
            undefined,
            rate.retryAfterSeconds,
          );
        }
      }

      // Pre-body eligibility check so unauthorized or read-only callers cannot trigger 16 MiB body buffering.
      if (route.kind === "join") {
        if (!this.allowJoinRequests) {
          throw new HubError(
            403,
            "FORBIDDEN",
            "Join requests are disabled on this Hub.",
          );
        }
      } else {
        await this.requireMember(parsedAuth.publicKey, route.permission);
      }

      const { bytes: bodyBytes, sha256Hex } = await readBoundedBytesWithSha256(
        req,
        route.maxBodyBytes,
      );

      const hostHeader =
        typeof req.headers.host === "string" && req.headers.host.trim()
          ? req.headers.host.trim()
          : undefined;
      let bootstrapScope: string | undefined;
      if (route.allowsBootstrap) {
        if (this.publicHost !== undefined) {
          bootstrapScope = bootstrapAuthScope(
            this.state.owner,
            this.publicHost,
          );
        } else if (hostHeader) {
          const normalizedHost = hostHeader.toLowerCase();
          if (
            !this.boundBootstrapHosts ||
            this.boundBootstrapHosts.has(normalizedHost)
          ) {
            bootstrapScope = bootstrapAuthScope(
              this.state.owner,
              normalizedHost,
            );
          }
        }
      }

      const auth = await verifyHubHttpRequestSignatureFromDigest({
        parsedAuth,
        method,
        pathAndQuery: rawUrl,
        swarmId: this.state.swarmId,
        ...(bootstrapScope !== undefined ? { bootstrapScope } : {}),
        bodySha256: sha256Hex,
      });

      const parseJsonBody = (): unknown => {
        if (bodyBytes.byteLength === 0) return {};
        try {
          return JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes),
          );
        } catch {
          throw new HubError(400, "INVALID_REQUEST", "Invalid JSON body.");
        }
      };

      if (route.kind === "join") {
        const result = await this.createJoinRequest(
          auth.publicKey,
          clientIp,
          parseJsonBody(),
          () => {
            this.recordNonce(auth.publicKey, auth.nonce, this.joinNonceCache);
          },
        );
        status = 202;
        sendJson(res, 202, result);
        return;
      }

      this.recordNonce(auth.publicKey, auth.nonce);

      switch (route.routeKey) {
        case "info":
          sendJson(res, 200, await this.getInfo(auth.publicKey));
          return;
        case "authority_update":
          sendJson(
            res,
            200,
            await this.updateAuthority(auth.publicKey, parseJsonBody()),
          );
          return;
        case "requests_list":
          sendJson(res, 200, await this.listJoinRequests(auth.publicKey));
          return;
        case "requests_review":
          sendJson(
            res,
            200,
            await this.reviewJoinRequest(auth.publicKey, parseJsonBody()),
          );
          return;
        case "members_list":
          sendJson(res, 200, await this.listMembers(auth.publicKey));
          return;
        case "members_mutate":
          sendJson(
            res,
            200,
            await this.mutateMember(auth.publicKey, parseJsonBody()),
          );
          return;
        case "profile_update":
          sendJson(
            res,
            200,
            await this.updateProfile(auth.publicKey, parseJsonBody()),
          );
          return;
        case "blocks_has":
          sendJson(
            res,
            200,
            await this.hasBlocks(auth.publicKey, parseJsonBody()),
          );
          return;
        case "blocks_get":
          await this.streamBlocksCar(parseJsonBody(), res);
          return;
        case "blocks_put":
          sendJson(
            res,
            200,
            await this.putBlocksCar(auth.publicKey, bodyBytes),
          );
          return;
        case "fs_mutate":
          sendJson(
            res,
            200,
            await this.mutateFs(auth.publicKey, parseJsonBody()),
          );
          return;
      }
    } catch (cause) {
      if (res.headersSent) {
        status = 500;
        errorCode = "HUB_UNAVAILABLE";
        res.destroy();
        return;
      }
      if (cause instanceof HubError) {
        status = cause.status;
        errorCode = cause.code;
        const headers: Record<string, string> = {};
        if (cause.retryAfterSeconds !== undefined) {
          headers["retry-after"] = String(cause.retryAfterSeconds);
        }
        if (this.shuttingDown) {
          headers.connection = "close";
        }
        sendJson(
          res,
          cause.status,
          {
            error: {
              code: cause.code,
              message: cause.message,
              ...(cause.details ? { details: cause.details } : {}),
            },
          },
          headers,
        );
        return;
      }
      status = 500;
      errorCode = "HUB_UNAVAILABLE";
      sendJson(res, 500, {
        error: {
          code: "HUB_UNAVAILABLE",
          message: cause instanceof Error ? cause.message : String(cause),
        },
      });
    } finally {
      if (enteredConcurrencySlot) {
        this.activeRequests -= 1;
      }
      if (this.onRequestLog) {
        const finishedAtMs = this.now();
        this.onRequestLog({
          ts: new Date(finishedAtMs).toISOString(),
          method,
          path: pathname,
          status,
          durationMs: Math.max(0, finishedAtMs - startedAtMs),
          clientIp,
          ...(callerKey !== undefined ? { callerKey } : {}),
          ...(errorCode !== undefined ? { errorCode } : {}),
        });
      }
    }
  }
}

async function readBoundedBytesWithSha256(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; sha256Hex: string }> {
  const rawContentLength = req.headers["content-length"];
  if (typeof rawContentLength === "string" && rawContentLength.trim() !== "") {
    const declared = Number(rawContentLength.trim());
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
  let hash: ReturnType<typeof createHash> | undefined;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HubError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds ${maxBytes} bytes.`,
      );
    }
    hash ??= createHash("sha256");
    hash.update(buf);
    chunks.push(buf);
  }
  if (total === 0) {
    return { bytes: EMPTY_BYTES, sha256Hex: EMPTY_SHA256_HEX };
  }
  const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  return { bytes, sha256Hex: hash!.digest("hex") };
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

export async function startHubServer(
  options: HubServerOptions,
): Promise<RunningHubServer> {
  const engine = await HubEngine.open(options);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const server: Server = createServer((req, res) => {
    void engine.handleHttpRequest(req, res);
  });
  server.keepAliveTimeout =
    options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout =
    options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  engine.setBoundListenAddress(host, actualPort);
  const url = `http://${host}:${actualPort}`;

  const gcIntervalMs = options.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS;
  let gcTimer: NodeJS.Timeout | undefined;
  let gcRunning = false;
  if (gcIntervalMs > 0) {
    gcTimer = setInterval(() => {
      if (gcRunning) return;
      gcRunning = true;
      void engine
        .gc()
        .then((result) => {
          options.onGcComplete?.(result);
        })
        .catch(() => {
          // Suppress background GC rejections; callers inspect via onGcComplete or manual gc.
        })
        .finally(() => {
          gcRunning = false;
        });
    }, gcIntervalMs);
    gcTimer.unref();
  }

  let closePromise: Promise<void> | undefined;
  return {
    url,
    host,
    port: actualPort,
    engine,
    server,
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        if (gcTimer) {
          clearInterval(gcTimer);
          gcTimer = undefined;
        }
        engine.beginShutdown();
        await new Promise<void>((resolve, reject) => {
          let forceTimer: NodeJS.Timeout | undefined;
          if (shutdownTimeoutMs > 0) {
            forceTimer = setTimeout(() => {
              server.closeAllConnections();
            }, shutdownTimeoutMs);
            forceTimer.unref();
          }
          server.close((err) => {
            if (forceTimer) clearTimeout(forceTimer);
            if (err) reject(err);
            else resolve();
          });
          server.closeIdleConnections();
        });
        await engine.close();
      })();
      return closePromise;
    },
  };
}
