import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { blockLength, headerLength } from "@ipld/car/buffer-writer";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { bundleLimits, openBundle } from "@ipab/bundle";
import { IpfsStore, type IpfsClient } from "@ipab/ipfs-store";
import { nodeError, scaffoldFiles } from "./authoring.js";
import { HostError } from "./errors.js";
import { getBundle } from "./get.js";
import {
  DEFAULT_HUB_LIMITS,
  MAX_CLIENT_BATCH_BYTES,
  MAX_CLIENT_BATCH_CIDS,
  MAX_CLIENT_BLOCK_BYTES,
  MAX_CLIENT_MUTATION_OPS,
  HubError,
  decodeBlocksFromCar,
  decodeDagCborBlock,
  encodeBlocksToCar,
  normalizeHubUrl,
  signHubAuthority,
  signHubHttpRequest,
  signHubMemberProfile,
  verifyHubAuthority,
  verifyHubHeadAttestation,
  type HubAuthority,
  type HubBlock,
  type HubFsMutationOp,
  type HubHead,
  type HubHeadReceipt,
  type HubInfoResponse,
  type HubLimits,
  type HubMemberProfile,
  type HubMemberSummary,
  type HubPendingRequest,
  type HubPermission,
  type HubProfilesMap,
  type HubSnapshot,
} from "@ipab/hub-protocol";
import {
  getDefaultHubSwarmAlias,
  getHubSwarm,
  hubSwarmsPath,
  listHubSwarms,
  removeHubSwarm,
  resolveHubSwarm,
  saveHubSwarm,
  setDefaultHubSwarmAlias,
  type HubSwarmEntry,
} from "./hub-store.js";
import type { Identity } from "./identity.js";
import { publicationSource } from "./publish-source.js";
import { relativePath } from "./space.js";
import { normalizeSwarmFsPath } from "./swarm-fs-path.js";
import {
  decodeUnixfsDirectory,
  listUnixfsDirectoryLinks,
  resolveUnixfsPath,
} from "./unixfs-tree.js";

export {
  getDefaultHubSwarmAlias,
  getHubSwarm,
  hubSwarmsPath,
  listHubSwarms,
  removeHubSwarm,
  resolveHubSwarm,
  saveHubSwarm,
  setDefaultHubSwarmAlias,
  type HubSwarmEntry,
};

const ROOT_METADATA_FILES = new Set([
  ".bundle.yaml",
  ".bundle-type.yaml",
  "entry.json",
  "index.json",
  "data.json",
]);

export interface HubClientObservation {
  readonly operation: string;
  readonly status: "succeeded" | "conflict" | "failed";
  readonly url: string;
  readonly owner: string;
  readonly swarmId: string | null;
  readonly path: string | null;
  readonly expectedCid: string | null;
  readonly actualCid: string | null;
  readonly seq: number | null;
  readonly headCid: string | null;
  readonly code: string | null;
  readonly message: string | null;
  readonly httpStatus: number | null;
}

export interface HubClientOptions {
  url: string;
  owner: string;
  identity: Identity;
  cacheDir: string;
  swarmId?: string;
  knownAuthorityEpoch?: number;
  fetchImpl?: typeof fetch;
  onVerifiedHead?: (state: {
    swarmId: string;
    authorityEpoch: number;
    seq: number;
    headCid: string;
  }) => Promise<void> | void;
  onObservation?: (observation: HubClientObservation) => void;
}

export interface VerifiedHubInfo {
  info: HubInfoResponse;
  head: HubHead;
  snapshot: HubSnapshot;
  authority: HubAuthority;
}

export interface HubFsListEntry {
  name: string;
  path: string;
  cid: string;
  kind: "file" | "directory";
  size: number | null;
}

export interface HubFsListResult {
  path: string;
  kind: "directory";
  entries: HubFsListEntry[];
  recursive: boolean;
  truncated: boolean;
  skippedSubtrees: number;
  seq: number;
  headCid: string;
  fsRootCid: string;
}

export interface HubFsStatResult {
  path: string;
  cid: string;
  kind: "file" | "directory";
  size: number | null;
  isBundle?: boolean;
  entryCount?: number;
  seq: number;
  headCid: string;
  fsRootCid: string;
}

export interface HubFsCatResult {
  bytes: Uint8Array;
  cid: string;
  kind: "file" | "cbor" | "other";
  path: string;
  size: number;
  offset: number;
  truncated: boolean;
  seq: number;
  headCid: string;
  entryPath?: string;
}

export interface HubUploadDagResult {
  rootCid: string;
  totalBlocks: number;
  uploadedBlocks: number;
  alreadyPresent: number;
  batches: number;
}

export interface HubBlockClient extends IpfsClient {
  prefetchBlocks(
    cids: readonly (string | CID)[],
    options?: { signal?: AbortSignal },
  ): Promise<{ fetched: number; cached: number; missing: string[] }>;
}

async function hasCachedBlock(
  cacheDir: string,
  cidV1: string,
): Promise<boolean> {
  try {
    const info = await stat(join(cacheDir, "blocks", cidV1));
    return info.isFile();
  } catch {
    return false;
  }
}

export function createHubBlockClient(
  client: HubClient,
  cacheDir?: string,
): HubBlockClient {
  const fetchMissingViaCar = async (
    cids: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, Uint8Array>> => {
    const fetched = new Map<string, Uint8Array>();
    const pending = [
      ...new Set(cids.map((c) => CID.parse(c).toV1().toString())),
    ];
    const maxBatchCids = client.limits.maxBatchCids;

    for (let i = 0; i < pending.length; i += maxBatchCids) {
      let remaining = pending.slice(i, i + maxBatchCids);
      while (remaining.length > 0) {
        const carBytes = await client.fetchBlocksCar(remaining, signal);
        const blocks = await decodeBlocksFromCar(carBytes, client.limits);
        let progressed = 0;
        const returnedKeys = new Set<string>();
        for (const block of blocks) {
          const key = block.cid.toV1().toString();
          returnedKeys.add(key);
          if (!fetched.has(key)) {
            fetched.set(key, block.bytes);
            progressed += 1;
          }
        }
        const nextRemaining = remaining.filter((key) => !returnedKeys.has(key));
        if (progressed === 0 || nextRemaining.length === remaining.length) {
          break;
        }
        remaining = nextRemaining;
      }
    }
    return fetched;
  };

  return {
    block: {
      async get(
        cidStr: string,
        options?: { signal?: AbortSignal },
      ): Promise<Uint8Array> {
        const key = CID.parse(cidStr).toV1().toString();
        const blocks = await fetchMissingViaCar([key], options?.signal);
        const bytes = blocks.get(key);
        if (!bytes) {
          throw new HubError(
            404,
            "NOT_FOUND",
            `Block ${key} not found on Hub.`,
          );
        }
        return bytes;
      },
    },
    async prefetchBlocks(
      rawCids: readonly (string | CID)[],
      options?: { signal?: AbortSignal },
    ): Promise<{ fetched: number; cached: number; missing: string[] }> {
      const unique = [
        ...new Set(
          rawCids.map((item) =>
            typeof item === "string"
              ? CID.parse(item).toV1().toString()
              : item.toV1().toString(),
          ),
        ),
      ];
      const toFetch: string[] = [];
      let cached = 0;
      for (const cidV1 of unique) {
        if (cacheDir && (await hasCachedBlock(cacheDir, cidV1))) {
          cached += 1;
        } else {
          toFetch.push(cidV1);
        }
      }
      if (toFetch.length === 0) {
        return { fetched: 0, cached, missing: [] };
      }
      const received = await fetchMissingViaCar(toFetch, options?.signal);
      if (cacheDir && received.size > 0) {
        const cacheStore = new IpfsStore({ dataDir: cacheDir });
        try {
          const entries = [...received.entries()];
          let index = 0;
          const workerCount = Math.min(16, entries.length);
          const failures: unknown[] = [];
          await Promise.all(
            Array.from({ length: workerCount }, async () => {
              while (failures.length === 0) {
                const current = index++;
                if (current >= entries.length) return;
                const [cidV1, bytes] = entries[current]!;
                try {
                  await cacheStore.put(CID.parse(cidV1), bytes, options);
                } catch (error) {
                  failures.push(error);
                  return;
                }
              }
            }),
          );
          if (failures.length > 0) throw failures[0];
        } finally {
          await cacheStore.close();
        }
      }
      const missing = toFetch.filter((cidV1) => !received.has(cidV1));
      return { fetched: received.size, cached, missing };
    },
  };
}

export function createHubStore(
  blockClient: HubBlockClient,
  cacheDir: string,
): IpfsStore {
  return IpfsStore.fromClient(blockClient, {}, cacheDir);
}

async function collectReachableBlocks(
  store: IpfsStore,
  rootCid: CID,
): Promise<HubBlock[]> {
  const visited = new Set<string>();
  const collected: HubBlock[] = [];
  const visit = async (cidInput: CID): Promise<void> => {
    const cid = cidInput.toV1();
    const key = cid.toString();
    if (visited.has(key)) return;
    visited.add(key);
    const bytes = await store.block.get(key);
    collected.push({ cid, bytes: Uint8Array.from(bytes) });
    if (cid.code === dagPb.code) {
      for (const link of dagPb.decode(bytes).Links) {
        await visit(link.Hash);
      }
    } else if (cid.code === dagCbor.code) {
      const scan = async (val: unknown): Promise<void> => {
        const linked = CID.asCID(val);
        if (linked) {
          await visit(linked);
        } else if (Array.isArray(val)) {
          for (const item of val) await scan(item);
        } else if (
          val &&
          typeof val === "object" &&
          !(val instanceof Uint8Array)
        ) {
          for (const item of Object.values(val)) await scan(item);
        }
      };
      await scan(dagCbor.decode(bytes));
    }
  };
  await visit(rootCid);
  return collected;
}

function classifyUnixfsBlock(
  cid: CID,
  bytes: Uint8Array,
): { kind: "file" | "directory"; size: number | null; links: dagPb.PBLink[] } {
  if (cid.code === 0x55) {
    return { kind: "file", size: bytes.byteLength, links: [] };
  }
  if (cid.code === dagPb.code) {
    const node = dagPb.decode(bytes);
    if (node.Data) {
      const meta = UnixFS.unmarshal(node.Data);
      if (meta.type === "directory" || meta.type === "hamt-sharded-directory") {
        return { kind: "directory", size: null, links: node.Links };
      }
      return {
        kind: "file",
        size: Number(meta.fileSize()),
        links: node.Links,
      };
    }
    return { kind: "file", size: bytes.byteLength, links: node.Links };
  }
  return { kind: "file", size: bytes.byteLength, links: [] };
}

function validateHubLimits(raw: unknown): HubLimits {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HubError(400, "INVALID_REQUEST", "Invalid Hub limits object.");
  }
  const rec = raw as Record<string, unknown>;
  const check = (name: keyof HubLimits, maxCeiling: number): number => {
    const val = rec[name];
    if (
      typeof val !== "number" ||
      !Number.isSafeInteger(val) ||
      val < 1 ||
      val > maxCeiling
    ) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        `Invalid Hub limit "${name}": expected integer in 1..${maxCeiling}.`,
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

function assertSafeChildSegment(name: string): void {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes(":") ||
    name.includes("\u0000")
  ) {
    throw new HostError(
      `Unsafe export path segment "${name}" rejected to prevent path traversal.`,
    );
  }
}

function assertPathInsideRoot(rootDir: string, relativeTarget: string): void {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(resolvedRoot, relativeTarget);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)
  ) {
    throw new HostError(
      `Export target "${relativeTarget}" escapes output directory.`,
    );
  }
}

export class HubClient {
  readonly url: string;
  readonly owner: string;
  readonly identity: Identity;
  readonly cacheDir: string;
  limits: HubLimits = { ...DEFAULT_HUB_LIMITS };
  private pinnedSwarmId: string | undefined;
  private sessionSwarmId: string | undefined;
  knownAuthorityEpoch: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onVerifiedHead:
    | ((state: {
        swarmId: string;
        authorityEpoch: number;
        seq: number;
        headCid: string;
      }) => Promise<void> | void)
    | undefined;
  private readonly onObservation:
    ((observation: HubClientObservation) => void) | undefined;

  constructor(options: HubClientOptions) {
    this.url = normalizeHubUrl(options.url);
    this.owner = options.owner;
    this.identity = options.identity;
    this.cacheDir = options.cacheDir;
    this.pinnedSwarmId = options.swarmId;
    this.knownAuthorityEpoch = options.knownAuthorityEpoch ?? 1;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.onVerifiedHead = options.onVerifiedHead;
    this.onObservation = options.onObservation;
  }

  private emitObservation(observation: HubClientObservation): void {
    try {
      this.onObservation?.(observation);
    } catch {
      // Observation callbacks must never alter business outcomes or trigger retries.
    }
  }

  private async observeMutation<T>(
    operation: string,
    defaultPath: string | null,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await action();
      const receipt =
        result && typeof result === "object"
          ? (result as Partial<HubHeadReceipt>)
          : undefined;
      this.emitObservation({
        operation,
        status: "succeeded",
        url: this.url,
        owner: this.owner,
        swarmId: this.swarmId ?? null,
        path: defaultPath,
        expectedCid: null,
        actualCid: null,
        seq: typeof receipt?.seq === "number" ? receipt.seq : null,
        headCid: typeof receipt?.headCid === "string" ? receipt.headCid : null,
        code: null,
        message: null,
        httpStatus: 200,
      });
      return result;
    } catch (error) {
      const hubError = error instanceof HubError ? error : undefined;
      const details = hubError?.details;
      const detailString = (key: string): string | null =>
        typeof details?.[key] === "string" ? details[key] : null;
      const detailNumber = (key: string): number | null =>
        typeof details?.[key] === "number" && Number.isSafeInteger(details[key])
          ? details[key]
          : null;
      this.emitObservation({
        operation,
        status: hubError?.code === "PATH_CONFLICT" ? "conflict" : "failed",
        url: this.url,
        owner: this.owner,
        swarmId: this.swarmId ?? null,
        path: detailString("path") ?? defaultPath,
        expectedCid: detailString("expectedCid"),
        actualCid: detailString("actualCid"),
        seq: detailNumber("seq") ?? detailNumber("currentSeq"),
        headCid: detailString("headCid") ?? detailString("currentHeadCid"),
        code: hubError?.code ?? "UNKNOWN_ERROR",
        message: error instanceof Error ? error.message : String(error),
        httpStatus: hubError?.status ?? null,
      });
      throw error;
    }
  }

  get swarmId(): string | undefined {
    return this.pinnedSwarmId ?? this.sessionSwarmId;
  }

  createBlockClient(): HubBlockClient {
    return createHubBlockClient(this, this.cacheDir);
  }

  createHubStore(): { store: IpfsStore; blockClient: HubBlockClient } {
    const blockClient = this.createBlockClient();
    const store = createHubStore(blockClient, this.cacheDir);
    return { store, blockClient };
  }

  private async signedFetch(
    method: "GET" | "POST",
    endpointPath: string,
    bodyBytes: Uint8Array,
    contentType?: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const fullUrl = `${this.url}${endpointPath}`;
    const parsed = new URL(fullUrl);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    const isBootstrap =
      (method === "GET" && endpointPath === "/v1/info") ||
      (method === "POST" && endpointPath === "/v1/membership/requests/create");
    let scopeSwarmId = this.pinnedSwarmId ?? this.sessionSwarmId;
    if (!scopeSwarmId && !isBootstrap) {
      const info = await this.getInfo(signal);
      scopeSwarmId = info.swarmId;
    }
    const authorization = await signHubHttpRequest({
      method,
      pathAndQuery,
      ...(scopeSwarmId
        ? { swarmId: scopeSwarmId }
        : { owner: this.owner, host: parsed.host }),
      bodyBytes,
      identity: this.identity,
    });
    const headers: Record<string, string> = {
      authorization,
      ...(contentType ? { "content-type": contentType } : {}),
    };
    const init: RequestInit = {
      method,
      headers,
      ...(method === "POST" ? { body: Buffer.from(bodyBytes) } : {}),
      ...(signal ? { signal } : {}),
    };
    let response: Response;
    try {
      response = await this.fetchImpl(fullUrl, init);
    } catch (cause) {
      throw new HubError(
        503,
        "HUB_UNAVAILABLE",
        `Hub unreachable at ${this.url}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (!response.ok) {
      let code = "HUB_UNAVAILABLE";
      let msg = `Hub HTTP ${response.status} ${response.statusText}`;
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
        if (parsedErr?.error?.message) msg = parsedErr.error.message;
        if (parsedErr?.error?.details) details = parsedErr.error.details;
      } catch {
        // Non-JSON error response; keep status summary.
      }
      const retryAfterRaw = response.headers.get("retry-after");
      const retryAfterSeconds =
        retryAfterRaw && /^\d+$/.test(retryAfterRaw)
          ? Number(retryAfterRaw)
          : undefined;
      throw new HubError(
        response.status,
        code,
        msg,
        details,
        retryAfterSeconds,
      );
    }
    return response;
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    endpointPath: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const bodyBytes =
      method === "POST"
        ? new TextEncoder().encode(JSON.stringify(body ?? {}))
        : new Uint8Array(0);
    const res = await this.signedFetch(
      method,
      endpointPath,
      bodyBytes,
      method === "POST" ? "application/json; charset=utf-8" : undefined,
      signal,
    );
    return (await res.json()) as T;
  }

  async getInfo(signal?: AbortSignal): Promise<HubInfoResponse> {
    const info = await this.requestJson<HubInfoResponse>(
      "GET",
      "/v1/info",
      undefined,
      signal,
    );
    if (
      info.owner === this.owner &&
      typeof info.swarmId === "string" &&
      /^[a-f0-9]{16}$/u.test(info.swarmId)
    ) {
      if (this.pinnedSwarmId && info.swarmId !== this.pinnedSwarmId) {
        throw new HubError(
          403,
          "UNAUTHORIZED",
          `Hub swarmId mismatch: expected ${this.pinnedSwarmId}, got ${info.swarmId}.`,
        );
      }
      this.sessionSwarmId = info.swarmId;
    }
    return info;
  }

  async fetchBlocksCar(
    cids: readonly string[],
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const bodyBytes = new TextEncoder().encode(JSON.stringify({ cids }));
    const res = await this.signedFetch(
      "POST",
      "/v1/blocks/get",
      bodyBytes,
      "application/json; charset=utf-8",
      signal,
    );
    return new Uint8Array(await res.arrayBuffer());
  }

  async hasBlocks(
    cids: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ present: string[]; missing: string[] }> {
    return this.requestJson<{ present: string[]; missing: string[] }>(
      "POST",
      "/v1/blocks/has",
      { cids },
      signal,
    );
  }

  async putBlocksCar(
    carBytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ stored: number; alreadyPresent: number }> {
    const res = await this.signedFetch(
      "POST",
      "/v1/blocks/put",
      carBytes,
      "application/vnd.ipld.car; version=1",
      signal,
    );
    return (await res.json()) as { stored: number; alreadyPresent: number };
  }

  async fetchVerifiedInfo(options?: {
    knownAuthorityEpoch?: number;
    signal?: AbortSignal;
  }): Promise<VerifiedHubInfo> {
    const info = await this.getInfo(options?.signal);
    if (info.owner !== this.owner) {
      throw new HubError(
        403,
        "UNAUTHORIZED",
        `Hub owner mismatch: expected ${this.owner}, got ${info.owner}.`,
      );
    }
    if (
      this.pinnedSwarmId !== undefined &&
      info.swarmId !== this.pinnedSwarmId
    ) {
      throw new HubError(
        403,
        "UNAUTHORIZED",
        `Hub swarmId mismatch: expected ${this.pinnedSwarmId}, got ${info.swarmId}.`,
      );
    }

    const { store } = this.createHubStore();
    try {
      const headCid = CID.parse(info.headCid).toV1();
      const headBytes = await store.block.get(headCid.toString(), {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const head = decodeDagCborBlock<HubHead>(headCid, headBytes);
      if ((head.v as unknown) !== 1 || !CID.asCID(head.current)) {
        throw new HubError(400, "INVALID_REQUEST", "Malformed HubHead block.");
      }

      const snapshotCid = head.current.toV1();
      const snapshotBytes = await store.block.get(snapshotCid.toString(), {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const snapshot = decodeDagCborBlock<HubSnapshot>(
        snapshotCid,
        snapshotBytes,
      );
      if (
        (snapshot.v as unknown) !== 1 ||
        snapshot.seq !== info.seq ||
        !CID.asCID(snapshot.fsRootCid) ||
        !CID.asCID(snapshot.authorityCid) ||
        !CID.asCID(snapshot.membershipCid) ||
        !CID.asCID(snapshot.profilesCid)
      ) {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          "HubSnapshot metadata does not match /v1/info.",
        );
      }

      const authorityCid = snapshot.authorityCid.toV1();
      const authorityBytes = await store.block.get(authorityCid.toString(), {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const authority = decodeDagCborBlock<HubAuthority>(
        authorityCid,
        authorityBytes,
      );

      // Hop 1: Verify Owner-signed HubAuthority against pinned owner anchor.
      await verifyHubAuthority(authority, info.swarmId, this.owner);

      const minEpoch = options?.knownAuthorityEpoch ?? this.knownAuthorityEpoch;
      if (authority.authorityEpoch < minEpoch) {
        throw new HubError(
          409,
          "INVALID_AUTHORITY_EPOCH",
          `HubAuthority rollback detected: received epoch ${authority.authorityEpoch}, known >= ${minEpoch}.`,
        );
      }

      // Hop 2: Verify current Hub host key is authorized and headSignature is valid.
      const hubAuthorized =
        info.hubPublicKey === this.owner ||
        authority.authorizedHubKeys.includes(info.hubPublicKey);
      if (!hubAuthorized) {
        throw new HubError(
          403,
          "FORBIDDEN",
          `Hub public key ${info.hubPublicKey} is not authorized by Owner HubAuthority (epoch ${authority.authorityEpoch}).`,
        );
      }

      const validHeadSig = await verifyHubHeadAttestation(
        {
          swarmId: info.swarmId,
          seq: info.seq,
          headCid: info.headCid,
          signedAt: info.signedAt,
        },
        info.hubPublicKey,
        info.headSignature,
      );
      if (!validHeadSig) {
        throw new HubError(
          401,
          "UNAUTHORIZED",
          "Invalid Hub headSignature attestation on /v1/info.",
        );
      }

      this.limits = validateHubLimits(info.limits);
      this.pinnedSwarmId = info.swarmId;
      this.sessionSwarmId = info.swarmId;
      this.knownAuthorityEpoch = Math.max(
        this.knownAuthorityEpoch,
        authority.authorityEpoch,
      );
      await this.onVerifiedHead?.({
        swarmId: info.swarmId,
        authorityEpoch: authority.authorityEpoch,
        seq: info.seq,
        headCid: info.headCid,
      });

      return { info, head, snapshot, authority };
    } finally {
      await store.close();
    }
  }

  async uploadDag(
    store: IpfsStore,
    rootCid: string | CID,
    options?: { signal?: AbortSignal },
  ): Promise<HubUploadDagResult> {
    const root =
      typeof rootCid === "string" ? CID.parse(rootCid).toV1() : rootCid.toV1();
    const blocks = await collectReachableBlocks(store, root);
    const byKey = new Map<string, HubBlock>();
    for (const block of blocks) {
      if (block.bytes.byteLength > this.limits.maxBlockBytes) {
        throw new HubError(
          413,
          "BLOCK_TOO_LARGE",
          `Block ${block.cid.toString()} exceeds maxBlockBytes (${this.limits.maxBlockBytes}).`,
        );
      }
      byKey.set(block.cid.toV1().toString(), block);
    }

    const allKeys = [...byKey.keys()];
    const missingKeys: string[] = [];
    for (let i = 0; i < allKeys.length; i += this.limits.maxBatchCids) {
      const batch = allKeys.slice(i, i + this.limits.maxBatchCids);
      const result = await this.hasBlocks(batch, options?.signal);
      missingKeys.push(...result.missing);
    }

    let uploadedBlocks = 0;
    let alreadyPresent = allKeys.length - missingKeys.length;
    let batches = 0;

    const baseHeaderBytes = headerLength({ roots: [] });
    let currentBatch: HubBlock[] = [];
    let currentBytes = baseHeaderBytes;

    const flush = async (): Promise<void> => {
      if (currentBatch.length === 0) return;
      const car = encodeBlocksToCar(currentBatch, this.limits.maxBatchBytes);
      const receipt = await this.putBlocksCar(car, options?.signal);
      uploadedBlocks += receipt.stored;
      alreadyPresent += receipt.alreadyPresent;
      batches += 1;
      currentBatch = [];
      currentBytes = baseHeaderBytes;
    };

    for (const key of missingKeys) {
      const block = byKey.get(key)!;
      const entryBytes = blockLength({ cid: block.cid, bytes: block.bytes });
      if (baseHeaderBytes + entryBytes > this.limits.maxBatchBytes) {
        throw new HubError(
          413,
          "PAYLOAD_TOO_LARGE",
          `Single block ${key} exceeds maxBatchBytes (${this.limits.maxBatchBytes}).`,
        );
      }
      if (
        currentBatch.length >= this.limits.maxBatchCids ||
        currentBytes + entryBytes > this.limits.maxBatchBytes
      ) {
        await flush();
      }
      currentBatch.push(block);
      currentBytes += entryBytes;
    }
    await flush();

    return {
      rootCid: root.toString(),
      totalBlocks: blocks.length,
      uploadedBlocks,
      alreadyPresent,
      batches,
    };
  }

  async join(input: {
    name: string;
    note?: string;
    joinCode?: string;
  }): Promise<{ requestId: string; expiresAt: string }> {
    return this.requestJson<{ requestId: string; expiresAt: string }>(
      "POST",
      "/v1/membership/requests/create",
      {
        name: input.name,
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.joinCode !== undefined ? { joinCode: input.joinCode } : {}),
      },
    );
  }

  async listRequests(): Promise<{ requests: HubPendingRequest[] }> {
    return this.requestJson<{ requests: HubPendingRequest[] }>(
      "GET",
      "/v1/membership/requests",
    );
  }

  async reviewRequest(
    requestId: string,
    decision: "approve" | "reject",
    permissions?: HubPermission[],
  ): Promise<HubHeadReceipt | { ok: true }> {
    return this.requestJson<HubHeadReceipt | { ok: true }>(
      "POST",
      "/v1/membership/requests/review",
      {
        requestId,
        decision,
        ...(permissions !== undefined ? { permissions } : {}),
      },
    );
  }

  async listMembers(): Promise<{ members: HubMemberSummary[] }> {
    return this.requestJson<{ members: HubMemberSummary[] }>(
      "GET",
      "/v1/membership/members",
    );
  }

  async mutateMember(
    op:
      | { op: "set"; publicKey: string; permissions: HubPermission[] }
      | { op: "remove"; publicKey: string },
  ): Promise<HubHeadReceipt> {
    return this.requestJson<HubHeadReceipt>(
      "POST",
      "/v1/membership/members/mutate",
      op,
    );
  }

  async updateAuthority(
    newAuthorizedHubKeys: string[],
    options?: { ownerIdentity?: Identity },
  ): Promise<HubHeadReceipt> {
    const ownerId = options?.ownerIdentity ?? this.identity;
    const { info, authority } = await this.fetchVerifiedInfo();
    const signed = await signHubAuthority(
      {
        v: 1,
        swarmId: info.swarmId,
        owner: this.owner,
        authorityEpoch: authority.authorityEpoch + 1,
        authorizedHubKeys: [...new Set(newAuthorizedHubKeys)],
        updatedAt: new Date().toISOString(),
      },
      ownerId.privateKey,
    );
    const receipt = await this.requestJson<HubHeadReceipt>(
      "POST",
      "/v1/authority/update",
      signed,
    );
    this.knownAuthorityEpoch = signed.authorityEpoch;
    return receipt;
  }

  async updateProfile(input: {
    name: string;
    description?: string;
  }): Promise<HubHeadReceipt> {
    const { info, snapshot } = await this.fetchVerifiedInfo();
    const { store } = this.createHubStore();
    let prevSeq = 0;
    try {
      const profilesCid = snapshot.profilesCid.toV1();
      const profiles = decodeDagCborBlock<HubProfilesMap>(
        profilesCid,
        await store.block.get(profilesCid.toString()),
      );
      const existingCid = profiles.profiles[this.identity.publicKey];
      if (existingCid) {
        const cid = existingCid.toV1();
        const prev = decodeDagCborBlock<HubMemberProfile>(
          cid,
          await store.block.get(cid.toString()),
        );
        prevSeq = prev.seq;
      }
    } finally {
      await store.close();
    }

    const signed = await signHubMemberProfile(
      {
        v: 1,
        swarmId: info.swarmId,
        publicKey: this.identity.publicKey,
        seq: prevSeq + 1,
        name: input.name,
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        updatedAt: new Date().toISOString(),
      },
      this.identity.privateKey,
    );
    return this.requestJson<HubHeadReceipt>(
      "POST",
      "/v1/profile/update",
      signed,
    );
  }

  async mutateFs(
    ops: readonly HubFsMutationOp[],
    idempotencyKey: string = randomUUID(),
  ): Promise<HubHeadReceipt> {
    const firstPath =
      ops.length > 0 && typeof ops[0]?.path === "string" ? ops[0].path : null;
    return this.observeMutation("fs.mutate", firstPath, () =>
      this.requestJson<HubHeadReceipt>("POST", "/v1/fs/mutate", {
        idempotencyKey,
        ops,
      }),
    );
  }

  async ls(
    rawPath?: string,
    options?: { all?: boolean; recursive?: boolean; signal?: AbortSignal },
  ): Promise<HubFsListResult> {
    const normalized = normalizeSwarmFsPath(rawPath ?? "", {
      allowRoot: true,
      allowTrailingSlash: true,
    });
    const { info, snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const fsRootCid = snapshot.fsRootCid.toV1();
    const { store, blockClient } = this.createHubStore();
    try {
      const targetCid = normalized.isRoot
        ? fsRootCid
        : await resolveUnixfsPath(store, fsRootCid, normalized.path);
      if (!targetCid) {
        throw new HubError(
          404,
          "NOT_FOUND",
          `Path "${normalized.path}" does not exist.`,
        );
      }

      const entries: HubFsListEntry[] = [];
      const walk = async (dirCid: CID, prefix: string): Promise<void> => {
        const links = await listUnixfsDirectoryLinks(store, dirCid);
        const childEntries = [...links.entries()]
          .filter(
            ([name]) =>
              prefix !== "" ||
              Boolean(options?.all) ||
              !ROOT_METADATA_FILES.has(name),
          )
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

        // Batch-prefetch child blocks so listing doesn't do N serial RTTs.
        if (childEntries.length > 0) {
          await blockClient.prefetchBlocks(
            childEntries.map(([, entry]) => entry.cid),
            ...(options?.signal ? [{ signal: options.signal }] : []),
          );
        }

        for (const [name, link] of childEntries) {
          const entryPath = prefix ? `${prefix}/${name}` : name;
          const bytes = await store.block.get(link.cid.toString(), {
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          const classified = classifyUnixfsBlock(link.cid, bytes);
          entries.push({
            name,
            path: entryPath,
            cid: link.cid.toString(),
            kind: classified.kind,
            size: classified.size,
          });
          if (options?.recursive && classified.kind === "directory") {
            await walk(link.cid, entryPath);
          }
        }
      };

      await walk(targetCid.toV1(), normalized.path);
      return {
        path: normalized.path,
        kind: "directory",
        entries,
        recursive: Boolean(options?.recursive),
        truncated: false,
        skippedSubtrees: 0,
        seq: info.seq,
        headCid: info.headCid,
        fsRootCid: fsRootCid.toString(),
      };
    } finally {
      await store.close();
    }
  }

  async stat(
    rawPath: string,
    options?: { signal?: AbortSignal },
  ): Promise<HubFsStatResult> {
    const normalized = normalizeSwarmFsPath(rawPath, {
      allowRoot: true,
      allowTrailingSlash: true,
    });
    const { info, snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const fsRootCid = snapshot.fsRootCid.toV1();
    const { store } = this.createHubStore();
    try {
      const targetCid = normalized.isRoot
        ? fsRootCid
        : await resolveUnixfsPath(store, fsRootCid, normalized.path);
      if (!targetCid) {
        throw new HubError(
          404,
          "NOT_FOUND",
          `Path "${normalized.path}" does not exist.`,
        );
      }
      const bytes = await store.block.get(targetCid.toString(), {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const classified = classifyUnixfsBlock(targetCid, bytes);
      if (classified.kind === "directory") {
        const dir = decodeUnixfsDirectory(bytes);
        return {
          path: normalized.path,
          cid: targetCid.toString(),
          kind: "directory",
          size: null,
          isBundle: dir.links.has(".bundle.yaml"),
          entryCount: dir.links.size,
          seq: info.seq,
          headCid: info.headCid,
          fsRootCid: fsRootCid.toString(),
        };
      }
      return {
        path: normalized.path,
        cid: targetCid.toString(),
        kind: "file",
        size: classified.size,
        seq: info.seq,
        headCid: info.headCid,
        fsRootCid: fsRootCid.toString(),
      };
    } finally {
      await store.close();
    }
  }

  async readFileBytes(
    rawPath: string,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array> {
    const normalized = normalizeSwarmFsPath(rawPath, {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    const { snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const fsRootCid = snapshot.fsRootCid.toV1();
    const { store, blockClient } = this.createHubStore();
    try {
      const targetCid = await resolveUnixfsPath(
        store,
        fsRootCid,
        normalized.path,
      );
      if (!targetCid) {
        throw new HubError(
          404,
          "NOT_FOUND",
          `Path "${normalized.path}" does not exist.`,
        );
      }
      const rootBytes = await store.block.get(targetCid.toString(), {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const classified = classifyUnixfsBlock(targetCid, rootBytes);
      if (classified.kind === "directory") {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          `Path "${normalized.path}" is a directory, not a file.`,
        );
      }
      if (classified.links.length > 0) {
        await blockClient.prefetchBlocks(
          classified.links.map((link) => link.Hash),
          ...(options?.signal ? [{ signal: options.signal }] : []),
        );
      }
      const node = await store.read(targetCid, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (node.type === "directory") {
        throw new HubError(
          400,
          "INVALID_REQUEST",
          `Path "${normalized.path}" is a directory, not a file.`,
        );
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of node.content()) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    } finally {
      await store.close();
    }
  }

  async catTarget(
    target: { path?: string; cid?: string; subpath?: string },
    options?: {
      offset?: number;
      limit?: number;
      raw?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<HubFsCatResult> {
    const offset = options?.offset ?? 0;
    const limit = options?.limit;
    const raw = Boolean(options?.raw);
    const { info, snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const fsRootCid = snapshot.fsRootCid.toV1();
    const { store, blockClient } = this.createHubStore();
    try {
      let targetCid: CID;
      let displayPath: string;
      if (target.cid) {
        const rootCid = CID.parse(target.cid).toV1();
        if (target.subpath) {
          const normalizedSub = normalizeSwarmFsPath(target.subpath, {
            allowRoot: false,
            allowTrailingSlash: false,
          });
          const resolved = await resolveUnixfsPath(
            store,
            rootCid,
            normalizedSub.path,
          );
          if (!resolved) {
            throw new HubError(
              404,
              "NOT_FOUND",
              `Path "${normalizedSub.path}" does not exist under ${rootCid.toString()}.`,
            );
          }
          targetCid = resolved.toV1();
          displayPath = `ipfs://${rootCid.toString()}/${normalizedSub.path}`;
        } else {
          targetCid = rootCid;
          displayPath = `ipfs://${rootCid.toString()}`;
        }
      } else {
        const normalized = normalizeSwarmFsPath(target.path ?? "", {
          allowRoot: true,
          allowTrailingSlash: false,
        });
        displayPath = normalized.path || "/";
        if (normalized.isRoot) {
          targetCid = fsRootCid;
        } else {
          const resolved = await resolveUnixfsPath(
            store,
            fsRootCid,
            normalized.path,
          );
          if (!resolved) {
            throw new HubError(
              404,
              "NOT_FOUND",
              `Path "${normalized.path}" does not exist.`,
            );
          }
          targetCid = resolved.toV1();
        }
      }

      const sliceResult = (
        fullBytes: Uint8Array,
        cid: CID,
        kind: "file" | "cbor" | "other",
        entryPath?: string,
      ): HubFsCatResult => {
        const end = limit !== undefined ? offset + limit : undefined;
        const sliced =
          offset >= fullBytes.byteLength
            ? new Uint8Array(0)
            : fullBytes.subarray(offset, end);
        const truncated = end !== undefined && end < fullBytes.byteLength;
        return {
          bytes: sliced,
          cid: cid.toString(),
          kind,
          path: displayPath,
          size: fullBytes.byteLength,
          offset,
          truncated,
          seq: info.seq,
          headCid: info.headCid,
          ...(entryPath !== undefined ? { entryPath } : {}),
        };
      };

      const rootBytes = await store.block.get(targetCid.toString(), {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (targetCid.code !== 0x55 && targetCid.code !== dagPb.code) {
        const kind = targetCid.code === dagCbor.code ? "cbor" : "other";
        if (!raw) {
          throw new HostError(
            `Target is a ${kind} IPLD block, not a UnixFS file. Pass --raw to output raw block bytes.`,
            1,
            "NOT_A_FILE",
            "state",
          );
        }
        return sliceResult(rootBytes, targetCid, kind);
      }

      let fileCid = targetCid;
      let fileBlockBytes = rootBytes;
      let classified = classifyUnixfsBlock(fileCid, fileBlockBytes);
      let entryPath: string | undefined;

      if (classified.kind === "directory") {
        let resolvedEntryCid: CID | undefined;
        try {
          const bundle = await openBundle(targetCid, {
            resolveCid: (cid, req) =>
              store.block.get(cid.toString(), {
                ...(req.signal ? { signal: req.signal } : {}),
              }),
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          const contentFiles = bundle.files.filter(
            (file) => file !== ".bundle.yaml" && file !== ".bundle-type.yaml",
          );
          if (
            contentFiles.length === 1 &&
            contentFiles[0] === bundle.manifest.entry
          ) {
            const candidate = await resolveUnixfsPath(
              store,
              targetCid,
              bundle.manifest.entry,
            );
            if (candidate) {
              resolvedEntryCid = candidate.toV1();
              entryPath = bundle.manifest.entry;
            }
          }
        } catch {
          resolvedEntryCid = undefined;
        }

        if (!resolvedEntryCid) {
          throw new HostError(
            `Target is a directory. Use "ipab fs ls ${displayPath}" to list entries.`,
            1,
            "IS_DIRECTORY",
            "state",
          );
        }
        fileCid = resolvedEntryCid;
        fileBlockBytes = await store.block.get(fileCid.toString(), {
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        classified = classifyUnixfsBlock(fileCid, fileBlockBytes);
        if (classified.kind === "directory") {
          throw new HostError(
            `Target is a directory. Use "ipab fs ls ${displayPath}" to list entries.`,
            1,
            "IS_DIRECTORY",
            "state",
          );
        }
      }

      if (classified.links.length > 0) {
        await blockClient.prefetchBlocks(
          classified.links.map((link) => link.Hash),
          ...(options?.signal ? [{ signal: options.signal }] : []),
        );
      }
      const node = await store.read(fileCid, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (node.type === "directory") {
        throw new HostError(
          `Target is a directory. Use "ipab fs ls ${displayPath}" to list entries.`,
          1,
          "IS_DIRECTORY",
          "state",
        );
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of node.content()) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      const fullBytes = new Uint8Array(total);
      let pos = 0;
      for (const chunk of chunks) {
        fullBytes.set(chunk, pos);
        pos += chunk.byteLength;
      }
      return sliceResult(fullBytes, fileCid, "file", entryPath);
    } finally {
      await store.close();
    }
  }

  async exportTarget(
    target: { path?: string; cid?: string },
    outputDir?: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ cid: string; directory: string; seq: number; headCid: string }> {
    const { info, snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const { store } = this.createHubStore();
    try {
      let targetCid: CID;
      if (target.cid) {
        targetCid = CID.parse(target.cid).toV1();
      } else {
        const normalized = normalizeSwarmFsPath(target.path ?? "", {
          allowRoot: true,
          allowTrailingSlash: true,
        });
        const resolved = normalized.isRoot
          ? snapshot.fsRootCid.toV1()
          : await resolveUnixfsPath(
              store,
              snapshot.fsRootCid.toV1(),
              normalized.path,
            );
        if (!resolved) {
          throw new HubError(
            404,
            "NOT_FOUND",
            `Path "${normalized.path}" does not exist.`,
          );
        }
        targetCid = resolved.toV1();
      }

      // Check if target is a valid IPAB Content Bundle first.
      let isBundle = false;
      try {
        await openBundle(targetCid, {
          resolveCid: (cid) => store.block.get(cid.toString()),
        });
        isBundle = true;
      } catch {
        isBundle = false;
      }

      if (isBundle) {
        const directory = await getBundle(
          store,
          targetCid.toString(),
          outputDir,
        );
        return {
          cid: targetCid.toString(),
          directory,
          seq: info.seq,
          headCid: info.headCid,
        };
      }

      // Plain UnixFS file or directory fallback with strict traversal/symlink/budget enforcement.
      const files = new Map<string, Uint8Array>();
      let totalBytes = 0;
      const node = await store.read(targetCid, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (node.type === "directory") {
        const collectDir = async (
          root: CID,
          rel: string,
          depth: number,
        ): Promise<void> => {
          if (depth > bundleLimits.depth || files.size > bundleLimits.files) {
            throw new HostError("Download tree exceeds Bundle limits.");
          }
          const entry = await store.read(root, {
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          if (entry.type === "directory") {
            for await (const child of entry.entries()) {
              assertSafeChildSegment(child.name);
              const nextRel = rel ? `${rel}/${child.name}` : child.name;
              relativePath(nextRel);
              await collectDir(child.cid, nextRel, depth + 1);
            }
          } else {
            if (files.size >= bundleLimits.files) {
              throw new HostError("Download tree exceeds file count limit.");
            }
            const chunks: Uint8Array[] = [];
            let size = 0;
            for await (const chunk of entry.content()) {
              totalBytes += chunk.byteLength;
              size += chunk.byteLength;
              if (totalBytes > bundleLimits.bytes) {
                throw new HostError("Download exceeds byte budget.");
              }
              chunks.push(chunk);
            }
            const buf = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
              buf.set(chunk, offset);
              offset += chunk.byteLength;
            }
            files.set(rel, buf);
          }
        };
        await collectDir(targetCid, "", 0);
      } else {
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of node.content()) {
          totalBytes += chunk.byteLength;
          size += chunk.byteLength;
          if (totalBytes > bundleLimits.bytes) {
            throw new HostError("Download exceeds byte budget.");
          }
          chunks.push(chunk);
        }
        const buf = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          buf.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const candidateName =
          target.path?.split("/").filter(Boolean).at(-1) ??
          targetCid.toString();
        assertSafeChildSegment(candidateName);
        relativePath(candidateName);
        files.set(candidateName, buf);
      }

      const directory =
        outputDir === undefined
          ? await mkdtemp(join(await realpath(tmpdir()), "ipab-hub-get-"))
          : resolve(outputDir);
      try {
        for (let current = directory; ; current = dirname(current)) {
          try {
            const infoStat = await lstat(current);
            if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) {
              throw new HostError(
                "Download destination must not cross a symlink or file.",
              );
            }
          } catch (cause) {
            if (!nodeError(cause, "ENOENT") && !nodeError(cause, "ENOTDIR")) {
              throw cause;
            }
          }
          if (dirname(current) === current) break;
        }
        for (const relTarget of files.keys()) {
          assertPathInsideRoot(directory, relTarget);
        }
        const writtenDir = await scaffoldFiles(directory, files);
        return {
          cid: targetCid.toString(),
          directory: writtenDir,
          seq: info.seq,
          headCid: info.headCid,
        };
      } catch (cause) {
        if (outputDir === undefined) {
          await rmdir(directory).catch(() => {});
        }
        throw cause;
      }
    } finally {
      await store.close();
    }
  }

  async publishSource(
    rawPath: string,
    sourcePath: string,
    options?: {
      expect?: string | null;
      idempotencyKey?: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    path: string;
    cid: string;
    expectedCid: string | null;
    seq: number;
    headCid: string;
    upload: HubUploadDagResult;
  }> {
    const normalized = normalizeSwarmFsPath(rawPath, {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    const { snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    const { store } = this.createHubStore();
    let expectedCid: string | null;
    let targetCid: string;
    let upload: HubUploadDagResult;
    try {
      if (options?.expect !== undefined) {
        expectedCid =
          options.expect === null
            ? null
            : CID.parse(options.expect).toV1().toString();
      } else {
        const current = await resolveUnixfsPath(
          store,
          snapshot.fsRootCid.toV1(),
          normalized.path,
        );
        expectedCid = current ? current.toV1().toString() : null;
      }

      targetCid = await publicationSource(sourcePath, store);
      upload = await this.uploadDag(store, targetCid, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } finally {
      await store.close();
    }

    const receipt = await this.mutateFs(
      [
        {
          op: "set",
          path: normalized.path,
          expectedCid,
          targetCid: CID.parse(targetCid).toV1().toString(),
        },
      ],
      options?.idempotencyKey,
    );

    return {
      path: normalized.path,
      cid: CID.parse(targetCid).toV1().toString(),
      expectedCid,
      seq: receipt.seq,
      headCid: receipt.headCid,
      upload,
    };
  }

  async setPathCid(
    rawPath: string,
    rawCidOrSource: { cid?: string; source?: string },
    options?: {
      expect?: string | null;
      replace?: boolean;
      idempotencyKey?: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    path: string;
    cid: string;
    changed: boolean;
    seq: number;
    headCid: string;
  }> {
    const normalized = normalizeSwarmFsPath(rawPath, {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    const { info, snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const { store } = this.createHubStore();
    let expectedCid: string | null;
    let targetCid: string;
    try {
      const current = await resolveUnixfsPath(
        store,
        snapshot.fsRootCid.toV1(),
        normalized.path,
      );
      const currentCid = current ? current.toV1().toString() : null;
      if (options?.expect !== undefined) {
        expectedCid =
          options.expect === null
            ? null
            : CID.parse(options.expect).toV1().toString();
      } else if (options?.replace) {
        expectedCid = currentCid;
      } else {
        expectedCid = null;
      }
      if (rawCidOrSource.source !== undefined) {
        const built = await publicationSource(rawCidOrSource.source, store);
        targetCid = CID.parse(built).toV1().toString();
        await this.uploadDag(store, targetCid, {
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      } else {
        targetCid = CID.parse(rawCidOrSource.cid!).toV1().toString();
        if (await hasCachedBlock(this.cacheDir, targetCid)) {
          await this.uploadDag(store, targetCid, {
            ...(options?.signal ? { signal: options.signal } : {}),
          });
        }
      }
      if (currentCid === targetCid && expectedCid === currentCid) {
        return {
          path: normalized.path,
          cid: targetCid,
          changed: false,
          seq: info.seq,
          headCid: info.headCid,
        };
      }
    } finally {
      await store.close();
    }

    const receipt = await this.mutateFs(
      [
        {
          op: "set",
          path: normalized.path,
          expectedCid,
          targetCid,
        },
      ],
      options?.idempotencyKey,
    );
    return {
      path: normalized.path,
      cid: targetCid,
      changed: true,
      seq: receipt.seq,
      headCid: receipt.headCid,
    };
  }

  async removePath(
    rawPath: string,
    options?: {
      expect?: string;
      idempotencyKey?: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    path: string;
    removedCid: string;
    seq: number;
    headCid: string;
  }> {
    const normalized = normalizeSwarmFsPath(rawPath, {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    const { snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    let expectedCid: string;
    if (options?.expect !== undefined) {
      expectedCid = CID.parse(options.expect).toV1().toString();
    } else {
      const { store } = this.createHubStore();
      try {
        const current = await resolveUnixfsPath(
          store,
          snapshot.fsRootCid.toV1(),
          normalized.path,
        );
        if (!current) {
          throw new HubError(
            404,
            "NOT_FOUND",
            `Path "${normalized.path}" does not exist.`,
          );
        }
        expectedCid = current.toV1().toString();
      } finally {
        await store.close();
      }
    }

    const receipt = await this.mutateFs(
      [
        {
          op: "delete",
          path: normalized.path,
          expectedCid,
        },
      ],
      options?.idempotencyKey,
    );
    return {
      path: normalized.path,
      removedCid: expectedCid,
      seq: receipt.seq,
      headCid: receipt.headCid,
    };
  }
}
