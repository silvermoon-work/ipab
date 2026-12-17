import { createHash, randomBytes } from "node:crypto";
import {
  blockLength,
  createWriter,
  headerLength,
} from "@ipld/car/buffer-writer";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  importPrivateKeyPkcs8,
  importPublicKeyRaw,
  signEd25519,
  verifyEd25519,
} from "./crypto.js";

export interface Identity {
  publicKey: string;
  privateKey: string;
}

export type HubPermission = "read" | "write";

export interface HubLimits {
  maxBlockBytes: number;
  maxBatchCids: number;
  maxBatchBytes: number;
  maxMutationOps: number;
}

export const DEFAULT_HUB_LIMITS: Readonly<HubLimits> = Object.freeze({
  maxBlockBytes: 2 * 1024 * 1024,
  maxBatchCids: 128,
  maxBatchBytes: 16 * 1024 * 1024,
  maxMutationOps: 64,
});

export const DEFAULT_MAX_HISTORY = 30;
export const DEFAULT_MAX_PENDING_REQUESTS = 64;
export const DEFAULT_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_REQUEST_RATE_LIMIT_MAX = 5;
export const DEFAULT_REQUEST_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const MAX_JOIN_REQUEST_BODY_BYTES = 4 * 1024;
export const AUTH_TIMESTAMP_SKEW_MS = 120 * 1000;
export const MAX_NONCE_LENGTH = 64;
export const NONCE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_NONCE_CACHE_ENTRIES = 16_384;
export const MAX_NONCE_CACHE_ENTRIES_PER_KEY = 2048;
export const NONCE_PRUNE_INTERVAL_MS = 10_000;

export type NonceCheckOutcome = "accepted" | "replayed" | "capacity_exceeded";
export const DEFAULT_STAGING_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CLIENT_BLOCK_BYTES = 16 * 1024 * 1024;
export const MAX_CLIENT_BATCH_CIDS = 4096;
export const MAX_CLIENT_BATCH_BYTES = 64 * 1024 * 1024;
export const MAX_CLIENT_MUTATION_OPS = 1024;

export interface HubAuthority {
  v: 1;
  swarmId: string;
  owner: string;
  authorityEpoch: number;
  authorizedHubKeys: string[];
  updatedAt: string;
  signature: string;
}

export type UnsignedHubAuthority = Omit<HubAuthority, "signature">;

export interface HubMembership {
  v: 1;
  members: Record<string, HubPermission[]>;
}

export interface HubMemberProfile {
  v: 1;
  swarmId: string;
  publicKey: string;
  seq: number;
  name: string;
  description?: string;
  updatedAt: string;
  signature: string;
}

export type UnsignedHubMemberProfile = Omit<HubMemberProfile, "signature">;

export interface HubProfilesMap {
  v: 1;
  profiles: Record<string, CID>;
}

export interface HubSnapshot {
  v: 1;
  seq: number;
  fsRootCid: CID;
  authorityCid: CID;
  membershipCid: CID;
  profilesCid: CID;
  updatedAt: string;
}

export interface HubHead {
  v: 1;
  current: CID;
  history: CID[];
}

export interface HubInfoResponse {
  swarmId: string;
  name: string;
  owner: string;
  seq: number;
  headCid: string;
  hubPublicKey: string;
  signedAt: string;
  headSignature: string;
  limits: HubLimits;
}

export interface HubHeadReceipt {
  seq: number;
  headCid: string;
}

export interface HubPendingRequest {
  requestId: string;
  publicKey: string;
  name: string;
  note?: string;
  createdAt: string;
  expiresAt: string;
}

export interface HubMemberSummary {
  publicKey: string;
  permissions: HubPermission[];
  profile?: {
    name: string;
    description?: string;
  };
}

export type HubFsMutationOp =
  | {
      op: "set";
      path: string;
      expectedCid: string | null;
      targetCid: string;
    }
  | {
      op: "delete";
      path: string;
      expectedCid: string | null;
    };

export interface HubPathConflict {
  path: string;
  expectedCid: string | null;
  actualCid: string | null;
  baseCid?: string | null;
  oursCid?: string | null;
  theirsCid?: string | null;
}

export interface HubBlock {
  cid: CID;
  bytes: Uint8Array;
}

export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "HubError";
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "Non-finite numbers are not allowed in canonical JSON.",
      );
    }
    return JSON.stringify(value);
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      `Unsupported value type "${typeof value}" in canonical JSON.`,
    );
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const entries = keys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
  );
  return `{${entries.join(",")}}`;
}

export function hashFsMutationOps(ops: readonly HubFsMutationOp[]): string {
  return sha256Hex(new TextEncoder().encode(canonicalJson(ops)));
}

export function normalizeHubUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HubError(400, "INVALID_REQUEST", `Invalid Hub URL: ${raw}`);
  }
  const host = url.hostname.toLowerCase();
  const isLoopback =
    host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  const validProtocol =
    url.protocol === "https:" || (url.protocol === "http:" && isLoopback);
  if (
    !validProtocol ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Hub URL must be an HTTPS origin (HTTP allowed only for loopback) without credentials, query, or fragment.",
    );
  }
  const trimmedPath = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${trimmedPath}`;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function bootstrapAuthScope(owner: string, host: string): string {
  const normalizedHost = host.trim().toLowerCase();
  if (!owner || !normalizedHost) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Bootstrap authentication scope requires owner and host.",
    );
  }
  return `${owner}@${normalizedHost}`;
}

function authSigningMessage(input: {
  method: string;
  pathAndQuery: string;
  scope: string;
  ts: string;
  nonce: string;
  bodySha256: string;
}): string {
  return [
    input.method.toUpperCase(),
    input.pathAndQuery,
    input.scope,
    input.ts,
    input.nonce,
    input.bodySha256,
  ].join("\n");
}

export async function signHubHttpRequest(input: {
  method: string;
  pathAndQuery: string;
  scope?: string;
  swarmId?: string;
  owner?: string;
  host?: string;
  bodyBytes: Uint8Array;
  identity: Identity;
  ts?: number;
  nonce?: string;
}): Promise<string> {
  const scope =
    input.scope ??
    input.swarmId ??
    (input.owner && input.host
      ? bootstrapAuthScope(input.owner, input.host)
      : undefined);
  if (!scope) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "HTTP request signature requires swarmId (or owner + host for bootstrap).",
    );
  }
  const ts = String(input.ts ?? Date.now());
  const nonce = input.nonce ?? randomBytes(16).toString("hex");
  if (!NONCE_PATTERN.test(nonce)) {
    throw new HubError(400, "INVALID_REQUEST", "Invalid request nonce.");
  }
  const bodySha256 = sha256Hex(input.bodyBytes);
  const message = authSigningMessage({
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    scope,
    ts,
    nonce,
    bodySha256,
  });
  const key = await importPrivateKeyPkcs8(input.identity.privateKey);
  const sig = await signEd25519(key, message);
  return `IPAB-Ed25519 key="${input.identity.publicKey}", ts="${ts}", nonce="${nonce}", sig="${sig}"`;
}

export class NonceReplayCache {
  private readonly buckets = new Map<string, Map<string, number>>();
  private totalSize = 0;
  private nextPruneAt = 0;
  private readonly maxEntriesPerKey: number;

  constructor(
    private readonly maxEntries = MAX_NONCE_CACHE_ENTRIES,
    private readonly pruneIntervalMs = NONCE_PRUNE_INTERVAL_MS,
    maxEntriesPerKey?: number,
  ) {
    this.maxEntriesPerKey = Math.min(
      this.maxEntries,
      maxEntriesPerKey ?? MAX_NONCE_CACHE_ENTRIES_PER_KEY,
    );
  }

  get size(): number {
    return this.totalSize;
  }

  private pruneBucket(
    publicKey: string,
    bucket: Map<string, number>,
    nowMs: number,
  ): void {
    for (const [nonce, exp] of bucket) {
      if (exp < nowMs) {
        bucket.delete(nonce);
        this.totalSize -= 1;
      }
    }
    if (bucket.size === 0) {
      this.buckets.delete(publicKey);
    }
  }

  private pruneExpired(nowMs: number): void {
    for (const [publicKey, bucket] of this.buckets) {
      this.pruneBucket(publicKey, bucket, nowMs);
    }
    this.nextPruneAt = nowMs + this.pruneIntervalMs;
  }

  checkAndRecordDetailed(
    publicKey: string,
    nonce: string,
    nowMs: number,
    ttlMs = AUTH_TIMESTAMP_SKEW_MS * 2 + 1000,
  ): NonceCheckOutcome {
    if (nowMs >= this.nextPruneAt || this.totalSize >= this.maxEntries) {
      this.pruneExpired(nowMs);
    }
    let bucket = this.buckets.get(publicKey);
    if (bucket) {
      const existing = bucket.get(nonce);
      if (existing !== undefined) {
        if (existing >= nowMs) {
          return "replayed";
        }
        bucket.delete(nonce);
        this.totalSize -= 1;
      }
      if (bucket.size >= this.maxEntriesPerKey) {
        this.pruneBucket(publicKey, bucket, nowMs);
        bucket = this.buckets.get(publicKey);
        if (bucket && bucket.size >= this.maxEntriesPerKey) {
          return "capacity_exceeded";
        }
      }
    }
    if (this.totalSize >= this.maxEntries) {
      this.pruneExpired(nowMs);
      if (this.totalSize >= this.maxEntries) {
        return "capacity_exceeded";
      }
      bucket = this.buckets.get(publicKey);
    }
    if (!bucket) {
      bucket = new Map<string, number>();
      this.buckets.set(publicKey, bucket);
    }
    bucket.set(nonce, nowMs + ttlMs);
    this.totalSize += 1;
    return "accepted";
  }

  checkAndRecord(
    publicKey: string,
    nonce: string,
    nowMs: number,
    ttlMs = AUTH_TIMESTAMP_SKEW_MS * 2 + 1000,
  ): boolean {
    return (
      this.checkAndRecordDetailed(publicKey, nonce, nowMs, ttlMs) === "accepted"
    );
  }
}

export interface ParsedHubHttpAuthHeader {
  publicKey: string;
  ts: number;
  tsStr: string;
  nonce: string;
  sig: string;
}

export function parseHubHttpAuthorizationHeader(
  authorizationHeader: string | undefined,
  nowMs = Date.now(),
): ParsedHubHttpAuthHeader {
  const raw = authorizationHeader?.trim();
  if (!raw || !raw.startsWith("IPAB-Ed25519 ")) {
    throw new HubError(
      401,
      "UNAUTHORIZED",
      "Missing or invalid Authorization header.",
    );
  }
  const allowedParams = new Set(["key", "ts", "nonce", "sig"]);
  const params: Record<string, string> = {};
  const rest = raw.slice("IPAB-Ed25519 ".length);
  for (const part of rest.split(",")) {
    const match = /^\s*([a-zA-Z]+)="([^"]+)"\s*$/.exec(part);
    if (!match) {
      throw new HubError(
        401,
        "UNAUTHORIZED",
        "Malformed Authorization header parameters.",
      );
    }
    const paramName = match[1]!;
    if (!allowedParams.has(paramName) || Object.hasOwn(params, paramName)) {
      throw new HubError(
        401,
        "UNAUTHORIZED",
        "Duplicate or unknown Authorization header parameter.",
      );
    }
    params[paramName] = match[2]!;
  }
  const { key, ts: tsStr, nonce, sig } = params;
  if (
    !key ||
    !tsStr ||
    !nonce ||
    !sig ||
    !/^\d+$/.test(tsStr) ||
    !NONCE_PATTERN.test(nonce)
  ) {
    throw new HubError(
      401,
      "UNAUTHORIZED",
      "Incomplete or invalid Authorization header parameters.",
    );
  }
  const ts = Number(tsStr);
  if (
    !Number.isSafeInteger(ts) ||
    Math.abs(nowMs - ts) > AUTH_TIMESTAMP_SKEW_MS
  ) {
    throw new HubError(
      401,
      "UNAUTHORIZED",
      "Request timestamp is outside the allowed 120s window.",
    );
  }
  return { publicKey: key, ts, tsStr, nonce, sig };
}

export async function verifyHubHttpRequestSignatureFromDigest(input: {
  parsedAuth: ParsedHubHttpAuthHeader;
  method: string;
  pathAndQuery: string;
  swarmId: string;
  bootstrapScope?: string;
  bodySha256: string;
}): Promise<{
  publicKey: string;
  ts: number;
  nonce: string;
  usedBootstrap: boolean;
}> {
  const { publicKey: key, ts, tsStr, nonce, sig } = input.parsedAuth;
  let valid = false;
  let usedBootstrap = false;
  try {
    const pub = await importPublicKeyRaw(key);
    const primaryMsg = authSigningMessage({
      method: input.method,
      pathAndQuery: input.pathAndQuery,
      scope: input.swarmId,
      ts: tsStr,
      nonce,
      bodySha256: input.bodySha256,
    });
    valid = await verifyEd25519(pub, sig, primaryMsg);
    if (!valid && input.bootstrapScope) {
      const bootstrapMsg = authSigningMessage({
        method: input.method,
        pathAndQuery: input.pathAndQuery,
        scope: input.bootstrapScope,
        ts: tsStr,
        nonce,
        bodySha256: input.bodySha256,
      });
      valid = await verifyEd25519(pub, sig, bootstrapMsg);
      if (valid) usedBootstrap = true;
    }
  } catch {
    // Malformed key or signature leaves valid = false.
  }
  if (!valid) {
    throw new HubError(
      401,
      "UNAUTHORIZED",
      "Invalid Ed25519 request signature.",
    );
  }
  return { publicKey: key, ts, nonce, usedBootstrap };
}

export async function verifyHubHttpRequestSignature(input: {
  authorizationHeader: string | undefined;
  method: string;
  pathAndQuery: string;
  swarmId: string;
  bootstrapScope?: string;
  bodyBytes: Uint8Array;
  nowMs?: number;
}): Promise<{
  publicKey: string;
  ts: number;
  nonce: string;
  usedBootstrap: boolean;
}> {
  const parsedAuth = parseHubHttpAuthorizationHeader(
    input.authorizationHeader,
    input.nowMs,
  );
  return verifyHubHttpRequestSignatureFromDigest({
    parsedAuth,
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    swarmId: input.swarmId,
    ...(input.bootstrapScope !== undefined
      ? { bootstrapScope: input.bootstrapScope }
      : {}),
    bodySha256: sha256Hex(input.bodyBytes),
  });
}

export async function verifyHubHttpRequest(input: {
  authorizationHeader: string | undefined;
  method: string;
  pathAndQuery: string;
  swarmId: string;
  bootstrapScope?: string;
  bodyBytes: Uint8Array;
  nowMs?: number;
  nonceCache: NonceReplayCache;
}): Promise<{ publicKey: string; ts: number; nonce: string }> {
  const verified = await verifyHubHttpRequestSignature(input);
  const nowMs = input.nowMs ?? Date.now();
  const outcome = input.nonceCache.checkAndRecordDetailed(
    verified.publicKey,
    verified.nonce,
    nowMs,
  );
  if (outcome === "replayed") {
    throw new HubError(401, "UNAUTHORIZED", "Replayed request nonce.");
  }
  if (outcome === "capacity_exceeded") {
    throw new HubError(
      429,
      "RATE_LIMITED",
      "Nonce replay cache capacity exceeded. Retry later.",
      undefined,
      1,
    );
  }
  return verified;
}

export async function signHubAuthority(
  unsigned: UnsignedHubAuthority,
  ownerPrivateKey: string,
): Promise<HubAuthority> {
  const key = await importPrivateKeyPkcs8(ownerPrivateKey);
  const signature = await signEd25519(
    key,
    `ipab-hub-authority-v1:${canonicalJson(unsigned)}`,
  );
  return { ...unsigned, signature };
}

export async function verifyHubAuthority(
  authority: HubAuthority,
  expectedSwarmId: string,
  expectedOwner: string,
): Promise<void> {
  if (
    (authority.v as unknown) !== 1 ||
    authority.swarmId !== expectedSwarmId ||
    authority.owner !== expectedOwner ||
    !Number.isSafeInteger(authority.authorityEpoch) ||
    authority.authorityEpoch < 1 ||
    !Array.isArray(authority.authorizedHubKeys) ||
    authority.authorizedHubKeys.some((k) => typeof k !== "string" || !k) ||
    typeof authority.updatedAt !== "string" ||
    typeof authority.signature !== "string"
  ) {
    throw new HubError(400, "INVALID_REQUEST", "Invalid HubAuthority payload.");
  }
  const { signature, ...unsigned } = authority;
  let valid = false;
  try {
    const pub = await importPublicKeyRaw(expectedOwner);
    valid = await verifyEd25519(
      pub,
      signature,
      `ipab-hub-authority-v1:${canonicalJson(unsigned)}`,
    );
  } catch {
    // Malformed key or signature leaves valid = false.
  }
  if (!valid) {
    throw new HubError(
      401,
      "UNAUTHORIZED",
      "Invalid Owner signature on HubAuthority.",
    );
  }
}

export async function signHubMemberProfile(
  unsigned: UnsignedHubMemberProfile,
  memberPrivateKey: string,
): Promise<HubMemberProfile> {
  const key = await importPrivateKeyPkcs8(memberPrivateKey);
  const signature = await signEd25519(
    key,
    `ipab-hub-profile-v1:${canonicalJson(unsigned)}`,
  );
  return { ...unsigned, signature };
}

export async function verifyHubMemberProfile(
  profile: HubMemberProfile,
  expectedSwarmId: string,
): Promise<void> {
  if (
    (profile.v as unknown) !== 1 ||
    profile.swarmId !== expectedSwarmId ||
    typeof profile.publicKey !== "string" ||
    !profile.publicKey ||
    !Number.isSafeInteger(profile.seq) ||
    profile.seq < 1 ||
    typeof profile.name !== "string" ||
    profile.name.trim().length === 0 ||
    profile.name.length > 64 ||
    (profile.description !== undefined &&
      (typeof profile.description !== "string" ||
        profile.description.length > 256)) ||
    typeof profile.updatedAt !== "string" ||
    typeof profile.signature !== "string"
  ) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Invalid MemberProfile payload.",
    );
  }
  const { signature, ...unsigned } = profile;
  let valid = false;
  try {
    const pub = await importPublicKeyRaw(profile.publicKey);
    valid = await verifyEd25519(
      pub,
      signature,
      `ipab-hub-profile-v1:${canonicalJson(unsigned)}`,
    );
  } catch {
    // Malformed key or signature leaves valid = false.
  }
  if (!valid) {
    throw new HubError(
      401,
      "UNAUTHORIZED",
      "Invalid member signature on MemberProfile.",
    );
  }
}

export async function signHubHeadAttestation(
  input: {
    swarmId: string;
    seq: number;
    headCid: string;
    signedAt: string;
  },
  hubPrivateKey: string,
): Promise<string> {
  const key = await importPrivateKeyPkcs8(hubPrivateKey);
  return signEd25519(key, `ipab-hub-head-v1:${canonicalJson(input)}`);
}

export async function verifyHubHeadAttestation(
  input: {
    swarmId: string;
    seq: number;
    headCid: string;
    signedAt: string;
  },
  hubPublicKey: string,
  headSignature: string,
): Promise<boolean> {
  try {
    const pub = await importPublicKeyRaw(hubPublicKey);
    return await verifyEd25519(
      pub,
      headSignature,
      `ipab-hub-head-v1:${canonicalJson(input)}`,
    );
  } catch {
    return false;
  }
}

export async function verifyCidBytes(
  cid: CID,
  bytes: Uint8Array,
): Promise<void> {
  if (cid.multihash.code !== sha256.code) {
    throw new HubError(
      400,
      "BLOCK_HASH_MISMATCH",
      `Unsupported multihash codec for CID ${cid.toString()}.`,
    );
  }
  const digest = await sha256.digest(bytes);
  if (!Buffer.from(digest.digest).equals(Buffer.from(cid.multihash.digest))) {
    throw new HubError(
      400,
      "BLOCK_HASH_MISMATCH",
      `Block bytes do not match CID ${cid.toString()}.`,
    );
  }
}

export async function encodeDagCborBlock(value: unknown): Promise<HubBlock> {
  const bytes = dagCbor.encode(value);
  const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
  return { cid, bytes };
}

export function decodeDagCborBlock<T>(cid: CID, bytes: Uint8Array): T {
  if (cid.code !== dagCbor.code) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      `Expected DAG-CBOR block for ${cid.toString()}.`,
    );
  }
  return dagCbor.decode<T>(bytes);
}

export function encodeBlocksToCar(
  blocks: readonly HubBlock[],
  maxBytes?: number,
): Uint8Array {
  const roots: CID[] = [];
  let size = headerLength({ roots });
  const selected: HubBlock[] = [];
  for (const block of blocks) {
    const entrySize = blockLength({
      cid: block.cid.toV1(),
      bytes: block.bytes,
    });
    if (maxBytes !== undefined && size + entrySize > maxBytes) {
      break;
    }
    size += entrySize;
    selected.push({ cid: block.cid.toV1(), bytes: block.bytes });
  }
  const writer = createWriter(new ArrayBuffer(size), { roots });
  for (const block of selected) {
    writer.write(block);
  }
  return writer.close();
}

export async function decodeBlocksFromCar(
  carBytes: Uint8Array,
  limits: Pick<HubLimits, "maxBlockBytes" | "maxBatchCids">,
): Promise<HubBlock[]> {
  let iterator: CarBlockIterator;
  try {
    iterator = await CarBlockIterator.fromBytes(carBytes);
  } catch {
    throw new HubError(400, "INVALID_REQUEST", "Invalid CARv1 payload.");
  }
  const blocks: HubBlock[] = [];
  try {
    for await (const entry of iterator) {
      if (blocks.length >= limits.maxBatchCids) {
        throw new HubError(
          413,
          "PAYLOAD_TOO_LARGE",
          `CAR batch exceeds maxBatchCids (${limits.maxBatchCids}).`,
        );
      }
      if (entry.bytes.byteLength > limits.maxBlockBytes) {
        throw new HubError(
          413,
          "BLOCK_TOO_LARGE",
          `Block ${entry.cid.toString()} exceeds maxBlockBytes (${limits.maxBlockBytes}).`,
        );
      }
      const cid = entry.cid.toV1();
      await verifyCidBytes(cid, entry.bytes);
      blocks.push({ cid, bytes: Uint8Array.from(entry.bytes) });
    }
  } catch (cause) {
    if (cause instanceof HubError) throw cause;
    throw new HubError(400, "INVALID_REQUEST", "Invalid CARv1 payload.");
  }
  return blocks;
}

export function parseHubPermissions(value: unknown): HubPermission[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "permissions must be a non-empty array of 'read' and/or 'write'.",
    );
  }
  const set = new Set<HubPermission>();
  for (const item of value as unknown[]) {
    if (item !== "read" && item !== "write") {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        `Unknown permission "${String(item)}".`,
      );
    }
    set.add(item);
  }
  // Write implies read so writers can always resolve target paths.
  if (set.has("write")) set.add("read");
  return [...set].sort();
}
