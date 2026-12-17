import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { blockLength, headerLength } from "@ipld/car/buffer-writer";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { openBundle } from "@ipab/bundle";
import { IpfsStore, type IpfsClient } from "@ipab/ipfs-store";
import { HostError } from "./errors.js";
import { exportFsTarget, type FsExportResult } from "./fs-export.js";
import {
  AUTH_TIMESTAMP_SKEW_MS,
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
  DEFAULT_PROTECTED_ROOT_FILES,
  extractBundleReferencedCids,
} from "@ipab/hub-protocol/unixfs";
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
import { artifactType, artifactValue, jsonBundle } from "./swarm.js";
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

const ROOT_METADATA_FILES = DEFAULT_PROTECTED_ROOT_FILES;

export const DEFAULT_HUB_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_HUB_MAX_RETRIES = 3;
export const DEFAULT_HUB_RETRY_BASE_DELAY_MS = 250;
export const DEFAULT_HUB_RETRY_MAX_DELAY_MS = 5_000;

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const RETRYABLE_NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_SOCKET_CLOSED",
]);

function isRetryableNetworkError(
  cause: unknown,
  timeoutSignal?: AbortSignal,
): boolean {
  if (timeoutSignal?.aborted) return true;
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && RETRYABLE_NETWORK_ERROR_CODES.has(code)) {
      return true;
    }
    if (current instanceof Error) {
      if (current.name === "TimeoutError") return true;
      for (const retryCode of RETRYABLE_NETWORK_ERROR_CODES) {
        if (current.message.includes(retryCode)) return true;
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function abortReasonToError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" ? reason : "Aborted");
}

async function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return;
  }
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReasonToError(signal!.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReasonToError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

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
  knownSeq?: number;
  knownHeadCid?: string;
  now?: () => number;
  maxInfoClockSkewMs?: number;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onBlocksCached?: (cids: readonly string[]) => void;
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

async function hasStoreBlock(
  store: IpfsStore,
  cidV1: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await store.block.get(cidV1, signal ? { signal } : undefined);
    return true;
  } catch {
    return false;
  }
}

function tryParseCidV1(input: string): string | undefined {
  try {
    return CID.parse(input).toV1().toString();
  } catch {
    return undefined;
  }
}

export function createHubBlockClient(
  client: HubClient,
  cacheDir?: string,
  options?: {
    readonly cacheStore?: IpfsStore;
    readonly onBlocksCached?: (cids: readonly string[]) => void;
  },
): HubBlockClient {
  const inFlight = new Map<string, Promise<Uint8Array | undefined>>();

  const persistBlocks = async (
    received: ReadonlyMap<string, Uint8Array>,
  ): Promise<void> => {
    if (!cacheDir || received.size === 0) return;
    const ownsStore = !options?.cacheStore;
    const cacheStore =
      options?.cacheStore ?? new IpfsStore({ dataDir: cacheDir });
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
              await cacheStore.put(CID.parse(cidV1), bytes);
            } catch (error) {
              failures.push(error);
              return;
            }
          }
        }),
      );
      if (failures.length > 0) throw failures[0];
      options?.onBlocksCached?.([...received.keys()]);
    } finally {
      if (ownsStore) {
        await cacheStore.close();
      }
    }
  };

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

  const startSingleflightBatch = (
    keys: readonly string[],
    persist: boolean,
  ): Map<string, Promise<Uint8Array | undefined>> => {
    const deferreds = new Map<
      string,
      {
        resolve: (value: Uint8Array | undefined) => void;
        reject: (reason?: unknown) => void;
      }
    >();
    const promises = new Map<string, Promise<Uint8Array | undefined>>();
    for (const key of keys) {
      let resolve!: (value: Uint8Array | undefined) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<Uint8Array | undefined>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // Prevent unhandled rejection when no caller attaches immediately.
      void promise.catch(() => {});
      deferreds.set(key, { resolve, reject });
      promises.set(key, promise);
      inFlight.set(key, promise);
    }

    void (async () => {
      try {
        const received = await fetchMissingViaCar(keys);
        if (persist && received.size > 0) {
          await persistBlocks(received);
        }
        for (const key of keys) {
          deferreds.get(key)!.resolve(received.get(key));
        }
      } catch (error) {
        for (const key of keys) {
          deferreds.get(key)!.reject(error);
        }
      } finally {
        for (const key of keys) {
          if (inFlight.get(key) === promises.get(key)) {
            inFlight.delete(key);
          }
        }
      }
    })();

    return promises;
  };

  return {
    block: {
      async get(
        cidStr: string,
        getOptions?: { signal?: AbortSignal },
      ): Promise<Uint8Array> {
        const key = CID.parse(cidStr).toV1().toString();
        getOptions?.signal?.throwIfAborted();
        let pending = inFlight.get(key);
        if (!pending) {
          // Single-block gets invoked through SharedContent will persist via SharedContent.
          // Notify cache accounting when bytes arrive.
          const batch = startSingleflightBatch([key], false);
          pending = batch.get(key)!;
        }
        const bytes = await raceWithAbort(pending, getOptions?.signal);
        if (!bytes) {
          throw new HubError(
            404,
            "NOT_FOUND",
            `Block ${key} not found on Hub.`,
          );
        }
        options?.onBlocksCached?.([key]);
        return bytes;
      },
    },
    async prefetchBlocks(
      rawCids: readonly (string | CID)[],
      prefetchOptions?: { signal?: AbortSignal },
    ): Promise<{ fetched: number; cached: number; missing: string[] }> {
      prefetchOptions?.signal?.throwIfAborted();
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
      const awaitingInFlight: Array<{
        readonly key: string;
        readonly promise: Promise<Uint8Array | undefined>;
      }> = [];
      let cached = 0;
      const cachedKeys: string[] = [];
      for (const cidV1 of unique) {
        if (cacheDir && (await hasCachedBlock(cacheDir, cidV1))) {
          cached += 1;
          cachedKeys.push(cidV1);
        } else {
          const existing = inFlight.get(cidV1);
          if (existing) {
            awaitingInFlight.push({ key: cidV1, promise: existing });
          } else {
            toFetch.push(cidV1);
          }
        }
      }
      if (cachedKeys.length > 0) {
        options?.onBlocksCached?.(cachedKeys);
      }
      if (toFetch.length === 0 && awaitingInFlight.length === 0) {
        return { fetched: 0, cached, missing: [] };
      }

      const newlyStarted =
        toFetch.length > 0
          ? startSingleflightBatch(toFetch, Boolean(cacheDir))
          : new Map<string, Promise<Uint8Array | undefined>>();

      const allWaiters = [
        ...awaitingInFlight,
        ...[...newlyStarted.entries()].map(([key, promise]) => ({
          key,
          promise,
        })),
      ];

      const settled = await raceWithAbort(
        Promise.all(
          allWaiters.map(async ({ key, promise }) => ({
            key,
            bytes: await promise,
          })),
        ),
        prefetchOptions?.signal,
      );

      let fetchedCount = 0;
      const missing: string[] = [];
      for (const entry of settled) {
        if (entry.bytes) {
          fetchedCount += 1;
        } else {
          missing.push(entry.key);
        }
      }
      return { fetched: fetchedCount, cached, missing };
    },
  };
}

export function createHubStore(
  blockClient: HubBlockClient,
  cacheDir: string,
): IpfsStore {
  return IpfsStore.fromClient(blockClient, {}, cacheDir);
}

function collectDagCborLinks(val: unknown, out: string[]): void {
  const linked = CID.asCID(val);
  if (linked) {
    out.push(linked.toV1().toString());
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectDagCborLinks(item, out);
  } else if (val && typeof val === "object" && !(val instanceof Uint8Array)) {
    for (const item of Object.values(val)) collectDagCborLinks(item, out);
  }
}

export async function prefetchDagBlocks(
  store: IpfsStore,
  blockClient: Pick<HubBlockClient, "prefetchBlocks">,
  rootCids: readonly (string | CID)[],
  options?: {
    readonly includeBundleRefs?: boolean;
    readonly includeDagCbor?: boolean;
    readonly maxDepth?: number;
    readonly maxBlocks?: number;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly visited: number; readonly fetched: number }> {
  const signal = options?.signal;
  const maxDepth = options?.maxDepth ?? 64;
  const maxBlocks = options?.maxBlocks ?? 65_536;
  const includeBundleRefs = Boolean(options?.includeBundleRefs);
  const includeDagCbor = Boolean(options?.includeDagCbor);

  const visited = new Set<string>();
  let frontier: string[] = [];
  for (const item of rootCids) {
    const key =
      typeof item === "string"
        ? CID.parse(item).toV1().toString()
        : item.toV1().toString();
    if (!visited.has(key)) {
      visited.add(key);
      frontier.push(key);
    }
  }

  let totalFetched = 0;
  let depth = 0;
  while (frontier.length > 0 && depth <= maxDepth) {
    signal?.throwIfAborted();
    const res = await blockClient.prefetchBlocks(
      frontier,
      signal ? { signal } : undefined,
    );
    totalFetched += res.fetched;
    if (depth >= maxDepth) break;

    const nextFrontierSet = new Set<string>();
    const currentLevel = frontier;
    let index = 0;
    const workerCount = Math.min(16, currentLevel.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          signal?.throwIfAborted();
          const current = index++;
          if (current >= currentLevel.length) return;
          const key = currentLevel[current]!;
          const cid = CID.parse(key).toV1();
          if (
            cid.code !== dagPb.code &&
            !(includeDagCbor && cid.code === dagCbor.code)
          ) {
            continue;
          }
          let bytes: Uint8Array;
          try {
            bytes = await store.block.get(key, signal ? { signal } : undefined);
          } catch {
            signal?.throwIfAborted();
            continue;
          }
          const childKeys: string[] = [];
          if (cid.code === dagPb.code) {
            try {
              const node = dagPb.decode(bytes);
              for (const link of node.Links) {
                childKeys.push(link.Hash.toV1().toString());
              }
              if (includeBundleRefs) {
                const refs = await extractBundleReferencedCids(
                  store,
                  cid,
                  node,
                  signal,
                ).catch(() => [] as CID[]);
                for (const refCid of refs) {
                  childKeys.push(refCid.toV1().toString());
                }
              }
            } catch {
              // Ignore non-dag-pb malformed blocks during best-effort prefetch.
            }
          } else {
            try {
              collectDagCborLinks(dagCbor.decode(bytes), childKeys);
            } catch {
              // Ignore malformed dag-cbor blocks during best-effort prefetch.
            }
          }
          for (const childKey of childKeys) {
            if (!visited.has(childKey) && visited.size < maxBlocks) {
              visited.add(childKey);
              nextFrontierSet.add(childKey);
            }
          }
        }
      }),
    );

    frontier = [...nextFrontierSet];
    depth += 1;
  }

  return { visited: visited.size, fetched: totalFetched };
}

async function collectReachableCids(
  store: IpfsStore,
  rootCid: CID,
  maxBlockBytes: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const visited = new Set<string>();
  const ordered: string[] = [];
  const visit = async (cidInput: CID): Promise<void> => {
    signal?.throwIfAborted();
    const cid = cidInput.toV1();
    const key = cid.toString();
    if (visited.has(key)) return;
    visited.add(key);
    const bytes = await store.block.get(key, signal ? { signal } : undefined);
    if (bytes.byteLength > maxBlockBytes) {
      throw new HubError(
        413,
        "BLOCK_TOO_LARGE",
        `Block ${key} exceeds maxBlockBytes (${maxBlockBytes}).`,
      );
    }
    ordered.push(key);
    if (cid.code === dagPb.code) {
      const node = dagPb.decode(bytes);
      const childLinks = node.Links.map((link) => link.Hash);
      const refCids = await extractBundleReferencedCids(
        store,
        cid,
        node,
        signal,
      );
      for (const child of childLinks) {
        await visit(child);
      }
      for (const refCid of refCids) {
        await visit(refCid);
      }
    } else if (cid.code === dagCbor.code) {
      const cborLinks: string[] = [];
      collectDagCborLinks(dagCbor.decode(bytes), cborLinks);
      for (const childKey of cborLinks) {
        await visit(CID.parse(childKey));
      }
    }
  };
  await visit(rootCid);
  return ordered;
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

export class HubClient {
  readonly url: string;
  readonly owner: string;
  readonly identity: Identity;
  readonly cacheDir: string;
  limits: HubLimits = { ...DEFAULT_HUB_LIMITS };
  private pinnedSwarmId: string | undefined;
  private sessionSwarmId: string | undefined;
  knownAuthorityEpoch: number;
  knownSeq: number | undefined;
  knownHeadCid: string | undefined;
  private readonly now: () => number;
  private readonly maxInfoClockSkewMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onBlocksCached:
    ((cids: readonly string[]) => void) | undefined;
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
  private sharedBlockClient: HubBlockClient | undefined;
  private sharedCacheStore: IpfsStore | undefined;

  constructor(options: HubClientOptions) {
    this.url = normalizeHubUrl(options.url);
    this.owner = options.owner;
    this.identity = options.identity;
    this.cacheDir = options.cacheDir;
    this.pinnedSwarmId = options.swarmId;
    this.knownAuthorityEpoch = options.knownAuthorityEpoch ?? 1;
    this.knownSeq = options.knownSeq;
    this.knownHeadCid = options.knownHeadCid;
    this.now = options.now ?? (() => Date.now());
    this.maxInfoClockSkewMs =
      options.maxInfoClockSkewMs ?? AUTH_TIMESTAMP_SKEW_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_HUB_REQUEST_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_HUB_MAX_RETRIES;
    this.retryBaseDelayMs =
      options.retryBaseDelayMs ?? DEFAULT_HUB_RETRY_BASE_DELAY_MS;
    this.retryMaxDelayMs =
      options.retryMaxDelayMs ?? DEFAULT_HUB_RETRY_MAX_DELAY_MS;
    this.random = options.random ?? (() => Math.random());
    this.sleep = options.sleep ?? sleepWithSignal;
    this.onBlocksCached = options.onBlocksCached;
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
    this.sharedBlockClient ??= createHubBlockClient(this, this.cacheDir, {
      ...(this.onBlocksCached ? { onBlocksCached: this.onBlocksCached } : {}),
    });
    return this.sharedBlockClient;
  }

  createHubStore(): { store: IpfsStore; blockClient: HubBlockClient } {
    const blockClient = this.createBlockClient();
    this.sharedCacheStore ??= createHubStore(blockClient, this.cacheDir);
    return { store: this.sharedCacheStore.scope(), blockClient };
  }

  async close(): Promise<void> {
    const store = this.sharedCacheStore;
    this.sharedCacheStore = undefined;
    this.sharedBlockClient = undefined;
    if (store) {
      await store.close();
    }
  }

  private computeRetryDelayMs(
    attempt: number,
    retryAfterSeconds?: number,
  ): number {
    if (
      retryAfterSeconds !== undefined &&
      Number.isFinite(retryAfterSeconds) &&
      retryAfterSeconds >= 0
    ) {
      return Math.min(retryAfterSeconds * 1000, this.retryMaxDelayMs);
    }
    const exp = this.retryBaseDelayMs * 2 ** attempt;
    const capped = Math.min(exp, this.retryMaxDelayMs);
    const jitter = 0.5 + 0.5 * this.random();
    return Math.max(0, Math.round(capped * jitter));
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
    const isNetworkRetrySafe =
      endpointPath !== "/v1/membership/requests/create";
    let scopeSwarmId = this.pinnedSwarmId ?? this.sessionSwarmId;
    if (!scopeSwarmId && !isBootstrap) {
      const info = await this.getInfo(signal);
      scopeSwarmId = info.swarmId;
    }

    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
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
      const timeoutSignal =
        this.requestTimeoutMs > 0
          ? AbortSignal.timeout(this.requestTimeoutMs)
          : undefined;
      const attemptSignal =
        signal && timeoutSignal
          ? AbortSignal.any([signal, timeoutSignal])
          : (signal ?? timeoutSignal);
      const init: RequestInit = {
        method,
        headers,
        ...(method === "POST" ? { body: Buffer.from(bodyBytes) } : {}),
        ...(attemptSignal ? { signal: attemptSignal } : {}),
      };
      let response: Response;
      try {
        response = await this.fetchImpl(fullUrl, init);
      } catch (cause) {
        if (signal?.aborted) {
          throw new HubError(
            503,
            "HUB_UNAVAILABLE",
            `Hub request aborted at ${this.url}: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
        const canRetryNetwork =
          isNetworkRetrySafe &&
          attempt < this.maxRetries &&
          isRetryableNetworkError(cause, timeoutSignal);
        if (canRetryNetwork) {
          await this.sleep(this.computeRetryDelayMs(attempt), signal);
          continue;
        }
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
        if (
          RETRYABLE_HTTP_STATUSES.has(response.status) &&
          attempt < this.maxRetries
        ) {
          await this.sleep(
            this.computeRetryDelayMs(attempt, retryAfterSeconds),
            signal,
          );
          continue;
        }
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
    knownSeq?: number;
    knownHeadCid?: string;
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
    if (!Number.isSafeInteger(info.seq) || info.seq < 1) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        "Hub /v1/info seq must be a positive safe integer.",
      );
    }
    const signedAtMs =
      typeof info.signedAt === "string"
        ? Date.parse(info.signedAt)
        : Number.NaN;
    if (
      !Number.isFinite(signedAtMs) ||
      Math.abs(this.now() - signedAtMs) > this.maxInfoClockSkewMs
    ) {
      throw new HubError(
        401,
        "UNAUTHORIZED",
        "Hub /v1/info signedAt timestamp is invalid or outside the allowed freshness window.",
      );
    }
    const minSeq = options?.knownSeq ?? this.knownSeq;
    const expectedHeadCid =
      options?.knownHeadCid ??
      (options?.knownSeq !== undefined ? undefined : this.knownHeadCid);
    if (minSeq !== undefined) {
      if (info.seq < minSeq) {
        throw new HubError(
          409,
          "HEAD_ROLLBACK",
          `Hub HEAD rollback detected: received seq ${info.seq}, known >= ${minSeq}.`,
          { seq: info.seq, knownSeq: minSeq },
        );
      }
      if (
        info.seq === minSeq &&
        expectedHeadCid !== undefined &&
        info.headCid !== expectedHeadCid
      ) {
        throw new HubError(
          409,
          "HEAD_ROLLBACK",
          `Hub HEAD conflict detected at seq ${info.seq}: expected ${expectedHeadCid}, got ${info.headCid}.`,
          {
            seq: info.seq,
            expectedHeadCid,
            actualHeadCid: info.headCid,
          },
        );
      }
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
      if (this.knownSeq === undefined || info.seq >= this.knownSeq) {
        this.knownSeq = info.seq;
        this.knownHeadCid = info.headCid;
      }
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
    const allKeys = await collectReachableCids(
      store,
      root,
      this.limits.maxBlockBytes,
      options?.signal,
    );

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
      options?.signal?.throwIfAborted();
      const cid = CID.parse(key).toV1();
      const bytes = await store.block.get(
        key,
        options?.signal ? { signal: options.signal } : undefined,
      );
      if (bytes.byteLength > this.limits.maxBlockBytes) {
        throw new HubError(
          413,
          "BLOCK_TOO_LARGE",
          `Block ${key} exceeds maxBlockBytes (${this.limits.maxBlockBytes}).`,
        );
      }
      const block: HubBlock = { cid, bytes: Uint8Array.from(bytes) };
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
      totalBlocks: allKeys.length,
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
    try {
      return await this.observeMutation("fs.mutate", firstPath, () =>
        this.requestJson<HubHeadReceipt>("POST", "/v1/fs/mutate", {
          idempotencyKey,
          ops,
        }),
      );
    } catch (cause) {
      if (
        cause instanceof HubError &&
        cause.status === 409 &&
        cause.code === "PATH_CONFLICT"
      ) {
        const details = cause.details ?? {};
        const opsByPath = new Map<string, HubFsMutationOp>();
        for (const op of ops) {
          opsByPath.set(op.path, op);
        }
        const rawConflicts = Array.isArray(details.conflicts)
          ? (details.conflicts as Array<Record<string, unknown>>)
          : [];
        const enrichedConflicts = rawConflicts.map((entry) => {
          const path = typeof entry.path === "string" ? entry.path : "";
          const matchingOp = opsByPath.get(path);
          const expectedCid =
            typeof entry.expectedCid === "string" ? entry.expectedCid : null;
          const actualCid =
            typeof entry.actualCid === "string" ? entry.actualCid : null;
          const baseCid =
            entry.baseCid !== undefined
              ? typeof entry.baseCid === "string"
                ? entry.baseCid
                : null
              : expectedCid;
          const oursCid =
            entry.oursCid !== undefined
              ? typeof entry.oursCid === "string"
                ? entry.oursCid
                : null
              : matchingOp?.op === "set"
                ? matchingOp.targetCid
                : null;
          const theirsCid =
            entry.theirsCid !== undefined
              ? typeof entry.theirsCid === "string"
                ? entry.theirsCid
                : null
              : actualCid;
          return {
            path,
            expectedCid,
            actualCid,
            baseCid,
            oursCid,
            theirsCid,
          };
        });
        throw new HubError(
          cause.status,
          cause.code,
          cause.message,
          {
            ...details,
            conflicts: enrichedConflicts,
          },
          cause.retryAfterSeconds,
        );
      }
      throw cause;
    }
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
        await prefetchDagBlocks(store, blockClient, [targetCid], {
          ...(options?.signal ? { signal: options.signal } : {}),
        });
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
          let bundleRoot = targetCid;
          if (!raw) {
            try {
              const unwrapped = await artifactValue(
                store,
                targetCid.toString(),
              );
              const unwrappedCid = CID.parse(unwrapped).toV1();
              if (!unwrappedCid.equals(targetCid)) {
                bundleRoot = unwrappedCid;
              }
            } catch {
              // Not an Artifact bundle; inspect targetCid directly.
            }
          }
          const bundle = await openBundle(bundleRoot, {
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
              bundleRoot,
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
        await prefetchDagBlocks(store, blockClient, [fileCid], {
          ...(options?.signal ? { signal: options.signal } : {}),
        });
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
    options?: { raw?: boolean; signal?: AbortSignal },
  ): Promise<
    FsExportResult & {
      directory: string;
      seq: number;
      headCid: string;
    }
  > {
    const { info, snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const { store, blockClient } = this.createHubStore();
    try {
      let targetCid: CID;
      let sourcePath: string | undefined;
      if (target.cid) {
        targetCid = CID.parse(target.cid).toV1();
        sourcePath = target.path;
      } else {
        const normalized = normalizeSwarmFsPath(target.path ?? "", {
          allowRoot: true,
          allowTrailingSlash: true,
        });
        sourcePath = normalized.path;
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

      // Level-order BFS batch prefetch of the full target subtree (and unwrapped artifact payload)
      // to eliminate N+1 serial RTTs during exportFsTarget.
      const prefetchRoots: CID[] = [targetCid];
      if (!options?.raw) {
        try {
          const unwrapped = await artifactValue(store, targetCid.toString());
          const unwrappedCid = CID.parse(unwrapped).toV1();
          if (!unwrappedCid.equals(targetCid)) {
            prefetchRoots.push(unwrappedCid);
          }
        } catch {
          // Not an artifact bundle; prefetch targetCid directly.
        }
      }
      await prefetchDagBlocks(store, blockClient, prefetchRoots, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });

      const exported = await exportFsTarget(store, targetCid.toString(), {
        ...(outputDir !== undefined ? { output: outputDir } : {}),
        ...(options?.raw !== undefined ? { raw: options.raw } : {}),
        ...(sourcePath !== undefined ? { sourcePath } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      return {
        ...exported,
        directory: exported.destination,
        seq: info.seq,
        headCid: info.headCid,
      };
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
      sourceStore?: IpfsStore;
      signal?: AbortSignal;
    },
  ): Promise<{
    path: string;
    cid: string;
    contentCid: string;
    expectedCid: string | null;
    seq: number;
    headCid: string;
    upload: HubUploadDagResult;
  }> {
    const normalized = normalizeSwarmFsPath(rawPath, {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    const expectedCid =
      options?.expect === undefined || options.expect === null
        ? null
        : CID.parse(options.expect).toV1().toString();
    const { info, snapshot } = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    const { store } = this.createHubStore();
    let contentCid: string;
    let artifactCid: string;
    let upload: HubUploadDagResult;
    try {
      const current = await resolveUnixfsPath(
        store,
        snapshot.fsRootCid.toV1(),
        normalized.path,
      );
      const currentCid = current ? current.toV1().toString() : null;
      if (currentCid !== expectedCid) {
        const parsedCid = tryParseCidV1(sourcePath);
        const oursCid =
          parsedCid ??
          (await publicationSource(sourcePath, store)
            .then((c) => CID.parse(c).toV1().toString())
            .catch(() => null));
        throw new HubError(
          409,
          "PATH_CONFLICT",
          `Path "${normalized.path}" conflict: expected ${expectedCid ?? "absent"}, found ${currentCid ?? "absent"}. Occupied paths require --expect EXACT_OLD_CID.`,
          {
            seq: info.seq,
            headCid: info.headCid,
            path: normalized.path,
            expectedCid,
            actualCid: currentCid,
            baseCid: expectedCid,
            oursCid,
            theirsCid: currentCid,
            conflicts: [
              {
                path: normalized.path,
                expectedCid,
                actualCid: currentCid,
                baseCid: expectedCid,
                oursCid,
                theirsCid: currentCid,
              },
            ],
          },
        );
      }

      const parsedCid = tryParseCidV1(sourcePath);
      let contentUpload: HubUploadDagResult;
      if (
        parsedCid &&
        options?.sourceStore &&
        (await hasStoreBlock(options.sourceStore, parsedCid, options.signal))
      ) {
        contentCid = parsedCid;
        await openBundle(CID.parse(contentCid), {
          resolveCid: (cid, req) =>
            options.sourceStore!.block.get(cid.toString(), {
              ...(req.signal ? { signal: req.signal } : {}),
            }),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        contentUpload = await this.uploadDag(options.sourceStore, contentCid, {
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } else {
        contentCid = CID.parse(await publicationSource(sourcePath, store))
          .toV1()
          .toString();
        await openBundle(CID.parse(contentCid), {
          resolveCid: (cid, req) =>
            store.block.get(cid.toString(), {
              ...(req.signal ? { signal: req.signal } : {}),
            }),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        contentUpload = await this.uploadDag(store, contentCid, {
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      }

      artifactCid = CID.parse(
        await jsonBundle(store, artifactType, {
          value: contentCid,
          ...(expectedCid ? { previous: expectedCid } : {}),
          timestamp: new Date().toISOString(),
        }),
      )
        .toV1()
        .toString();
      const artifactUpload = await this.uploadDag(store, artifactCid, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      upload = {
        rootCid: artifactCid,
        totalBlocks: contentUpload.totalBlocks + artifactUpload.totalBlocks,
        uploadedBlocks:
          contentUpload.uploadedBlocks + artifactUpload.uploadedBlocks,
        alreadyPresent:
          contentUpload.alreadyPresent + artifactUpload.alreadyPresent,
        batches: contentUpload.batches + artifactUpload.batches,
      };
    } finally {
      await store.close();
    }

    const receipt = await this.mutateFs(
      [
        {
          op: "set",
          path: normalized.path,
          expectedCid,
          targetCid: artifactCid,
        },
      ],
      options?.idempotencyKey,
    );

    return {
      path: normalized.path,
      cid: artifactCid,
      contentCid,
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
      sourceStore?: IpfsStore;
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
    const retryOnConflict =
      Boolean(options?.replace) && options?.expect === undefined;
    const maxAttempts = retryOnConflict ? 8 : 1;

    let verified = await this.fetchVerifiedInfo({
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    let targetCid!: string;
    {
      const { store } = this.createHubStore();
      try {
        if (rawCidOrSource.source !== undefined) {
          const parsedCid = tryParseCidV1(rawCidOrSource.source);
          if (
            parsedCid &&
            options?.sourceStore &&
            (await hasStoreBlock(
              options.sourceStore,
              parsedCid,
              options.signal,
            ))
          ) {
            targetCid = parsedCid;
            await this.uploadDag(options.sourceStore, targetCid, {
              ...(options.signal ? { signal: options.signal } : {}),
            });
          } else {
            const built = await publicationSource(rawCidOrSource.source, store);
            targetCid = CID.parse(built).toV1().toString();
            await this.uploadDag(store, targetCid, {
              ...(options?.signal ? { signal: options.signal } : {}),
            });
          }
        } else {
          targetCid = CID.parse(rawCidOrSource.cid!).toV1().toString();
          if (await hasCachedBlock(this.cacheDir, targetCid)) {
            await this.uploadDag(store, targetCid, {
              ...(options?.signal ? { signal: options.signal } : {}),
            });
          }
        }
      } finally {
        await store.close();
      }
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        options?.signal?.throwIfAborted();
        verified = await this.fetchVerifiedInfo({
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      }
      const { info, snapshot } = verified;
      const { store } = this.createHubStore();
      let expectedCid: string | null;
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

      try {
        const receipt = await this.mutateFs(
          [
            {
              op: "set",
              path: normalized.path,
              expectedCid,
              targetCid,
            },
          ],
          retryOnConflict ? undefined : options?.idempotencyKey,
        );
        return {
          path: normalized.path,
          cid: targetCid,
          changed: true,
          seq: receipt.seq,
          headCid: receipt.headCid,
        };
      } catch (cause) {
        if (
          retryOnConflict &&
          attempt + 1 < maxAttempts &&
          cause instanceof HubError &&
          cause.status === 409 &&
          cause.code === "PATH_CONFLICT"
        ) {
          continue;
        }
        throw cause;
      }
    }

    throw new HubError(
      409,
      "PATH_CONFLICT",
      `Failed to replace "${normalized.path}" after ${String(maxAttempts)} attempts due to concurrent modifications.`,
      { path: normalized.path, expectedCid: null, actualCid: null },
    );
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
