import { link, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { openBundle } from "@ipab/bundle";
import {
  DEFAULT_HUB_LIMITS,
  HubError,
  decodeDagCborBlock,
  normalizeHubUrl,
  verifyHubAuthority,
  type HubAuthority,
  type HubFsMutationOp,
  type HubHead,
  type HubMemberSummary,
  type HubSnapshot,
} from "@ipab/hub-protocol";
import {
  DEFAULT_PROTECTED_ROOT_FILES,
  extractBundleReferencedCids,
} from "@ipab/hub-protocol/unixfs";
import { IpfsStore } from "@ipab/ipfs-store";
import { appSchemaCid } from "./app-definition.js";
import { LOCAL_SWARM_ALIAS, LOCAL_SWARM_URL } from "./config.js";
import {
  type VerifiedHubCatalogSession,
  type VerifiedHubWriteSession,
} from "./daemon-service/hub-catalog.js";
import {
  listHubHealthObservations,
  recordDiagnosticEvent,
  recordHubHealthObservation,
  type HubHealthObservation,
} from "./diagnostics-journal.js";
import { exportFsTarget, type FsExportResult } from "./fs-export.js";
import { HostError, pathConflictError, syntax } from "./host-error.js";
import {
  HubCacheManager,
  type HubCacheGcResult,
  type HubCacheReclaimResult,
} from "./hub-cache.js";
import {
  HubClient,
  prefetchDagBlocks,
  type HubBlockClient,
  type HubFsCatResult,
  type HubFsListEntry,
  type HubFsListResult,
  type HubFsStatResult,
  type VerifiedHubInfo,
} from "./hub-client.js";
import {
  getDefaultHubSwarmAlias,
  getHubSwarm,
  listHubSwarms,
  normalizeHubRegistrationAlias,
  removeHubSwarm,
  resolveHubSwarm,
  saveHubSwarm,
  setDefaultHubSwarmAlias,
  type HubSwarmEntry,
} from "./hub-store.js";
import { accountIdentity } from "./identity.js";
import { bytes as readStreamBytes } from "./space.js";
import { createAssociation, exactCid, type Association } from "./state.js";
import { normalizeSwarmFsPath } from "./swarm-fs-path.js";
import {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  parseSwarmRootState,
  resolveSwarmRootPaths,
  type ResolvedSwarmRootPaths,
} from "./swarm-meta.js";
import {
  validateAppBundle,
  validateAppName,
  type InProcessKeyedMutex,
  type SwarmAppEntry,
} from "./swarm.js";
import {
  decodeUnixfsDirectory,
  listUnixfsDirectoryLinks,
  resolveUnixfsPath,
} from "./unixfs-tree.js";

export const HUB_ROOT_METADATA_FILES: ReadonlySet<string> =
  DEFAULT_PROTECTED_ROOT_FILES;
const ROOT_METADATA_FILES = HUB_ROOT_METADATA_FILES;

const HUB_REGISTRY_LOCK = "hub-registry";

export function wrapHubError(cause: unknown): never {
  if (cause instanceof HubError) {
    if (cause.status === 409 && cause.code === "PATH_CONFLICT") {
      const details = cause.details ?? {};
      const rawConflicts = Array.isArray(details.conflicts)
        ? (details.conflicts as Array<Record<string, unknown>>)
        : [];
      const conflicts = rawConflicts.map((c) => {
        const path = typeof c.path === "string" ? c.path : "";
        const expectedCid =
          typeof c.expectedCid === "string" ? c.expectedCid : null;
        const actualCid = typeof c.actualCid === "string" ? c.actualCid : null;
        const baseCid =
          c.baseCid !== undefined
            ? typeof c.baseCid === "string"
              ? c.baseCid
              : null
            : expectedCid;
        const oursCid =
          c.oursCid !== undefined
            ? typeof c.oursCid === "string"
              ? c.oursCid
              : null
            : null;
        const theirsCid =
          c.theirsCid !== undefined
            ? typeof c.theirsCid === "string"
              ? c.theirsCid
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
      const summary = conflicts
        .map((c) => {
          const oursPart = c.oursCid !== null ? `, ours=${c.oursCid}` : "";
          return `${c.path} (expected=${c.expectedCid ?? "null"}${oursPart}, actual=${c.actualCid ?? "null"})`;
        })
        .join("; ");
      const seqText =
        typeof details.seq === "number" || typeof details.seq === "string"
          ? String(details.seq)
          : "?";
      const headInfo =
        typeof details.headCid === "string"
          ? ` Latest headCid=${details.headCid} (seq=${seqText}).`
          : "";
      const single = conflicts.length === 1 ? conflicts[0] : undefined;
      const enrichedDetails: Record<string, unknown> = {
        ...details,
        conflicts,
        ...(single
          ? {
              path: single.path,
              expectedCid: single.expectedCid,
              actualCid: single.actualCid,
              baseCid: single.baseCid,
              oursCid: single.oursCid,
              theirsCid: single.theirsCid,
            }
          : {}),
      };
      throw new HostError(
        `PATH_CONFLICT: ${cause.message}${summary ? ` [${summary}]` : ""}${headInfo}`,
        3,
        "PATH_CONFLICT",
        "hub",
        enrichedDetails,
      );
    }
    throw new HostError(
      `${cause.code}: ${cause.message}`,
      1,
      cause.code,
      "hub",
      cause.details,
    );
  }
  throw cause;
}

function deriveDefaultAlias(url: string): string {
  try {
    const parsed = new URL(url);
    const cleaned = parsed.hostname
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return cleaned || "hub";
  } catch {
    return "hub";
  }
}

function isHubUnavailable(cause: unknown): boolean {
  return cause instanceof HubError && cause.code === "HUB_UNAVAILABLE";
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

async function storeHasBlock(
  store: IpfsStore,
  cidStr: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await store.block.get(cidStr, signal ? { signal } : undefined);
    return true;
  } catch {
    return false;
  }
}

const HEALTH_WRITE_THROTTLE_MS = 30_000;
const DEFAULT_HUB_BACKGROUND_SYNC_INTERVAL_MS = 60_000;

async function tryHardlinkBlock(
  sourceDataDir: string,
  targetDataDir: string,
  cidV1: string,
): Promise<boolean> {
  const srcPath = join(sourceDataDir, "blocks", cidV1);
  const dstDir = join(targetDataDir, "blocks");
  const dstPath = join(dstDir, cidV1);
  try {
    const dstInfo = await lstat(dstPath);
    if (dstInfo.isFile() && !dstInfo.isSymbolicLink()) {
      return true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      return false;
    }
  }
  try {
    await mkdir(dstDir, { recursive: true });
    await link(srcPath, dstPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST") {
      return true;
    }
    // EXDEV (cross-volume), EPERM, ENOTSUP, ENOENT -> fall back to targetStore.put().
    return false;
  }
}

export async function copyReachableBlocks(
  sourceStore: IpfsStore,
  targetStore: IpfsStore,
  rootCid: CID,
  signal?: AbortSignal,
  options?: {
    readonly prefetchBlocks?: HubBlockClient["prefetchBlocks"];
    readonly hardlinkFromDir?: string;
    readonly targetDataDir?: string;
    readonly stageSession?: string;
    readonly onReferencedRoot?: (cid: string) => void;
  },
): Promise<number> {
  if (options?.prefetchBlocks) {
    await prefetchDagBlocks(
      sourceStore,
      { prefetchBlocks: options.prefetchBlocks },
      [rootCid],
      {
        includeBundleRefs: true,
        includeDagCbor: true,
        ...(signal ? { signal } : {}),
      },
    );
  }

  const visited = new Set<string>();
  let copied = 0;
  const canHardlink = Boolean(
    !options?.stageSession &&
    options?.hardlinkFromDir &&
    options.targetDataDir &&
    options.hardlinkFromDir !== options.targetDataDir,
  );
  options?.onReferencedRoot?.(rootCid.toV1().toString());

  const visit = async (cidInput: CID): Promise<void> => {
    signal?.throwIfAborted();
    const cid = cidInput.toV1();
    const key = cid.toString();
    if (visited.has(key)) return;
    visited.add(key);

    const bytes = await sourceStore.block.get(
      key,
      signal ? { signal } : undefined,
    );
    if (options?.stageSession) {
      await targetStore.stageBlocks(
        options.stageSession,
        [{ cid, bytes }],
        signal ? { signal } : {},
      );
    } else {
      let linked = false;
      if (canHardlink) {
        linked = await tryHardlinkBlock(
          options!.hardlinkFromDir!,
          options!.targetDataDir!,
          key,
        );
      }
      if (!linked) {
        await targetStore.put(cid, bytes, signal ? { signal } : undefined);
      }
    }
    copied += 1;

    if (cid.code === dagPb.code) {
      const node = dagPb.decode(bytes);
      for (const link of node.Links) {
        await visit(link.Hash);
      }
      for (const refCid of await extractBundleReferencedCids(
        sourceStore,
        cid,
        node,
        signal,
      )) {
        options?.onReferencedRoot?.(refCid.toV1().toString());
        await visit(refCid);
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
  return copied;
}

export interface DaemonHubManagerOptions {
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly mutex: InProcessKeyedMutex;
  readonly fetchImpl?: typeof fetch;
  readonly onDiagnostic?: (text: string) => void;
  readonly maxCacheBytes?: number;
  readonly requestTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly onSwarmRemoved?: (entry: HubSwarmEntry) => void;
}

export interface HubVerifiedDirectorySession {
  readonly swarm: string;
  readonly alias: string;
  readonly snapshotKey: string;
  readonly paths: ResolvedSwarmRootPaths;
  readonly appEntries: ReadonlyArray<{
    readonly name: string;
    readonly cid: string;
  }>;
  readonly bindings: ReadonlyArray<{
    readonly schemaCid: string;
    readonly appCid: string;
  }>;
  readonly typeSkills: ReadonlyArray<{
    readonly schemaCid: string;
    readonly cid: string;
    readonly path: string;
  }>;
  readonly offline: boolean;
  readonly readBlock: (
    cid: string,
    signal?: AbortSignal,
  ) => Promise<Uint8Array>;
  readonly prefetchBlocks?: (
    cids: readonly (string | CID)[],
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface HubJoinResult {
  readonly alias: string;
  readonly url: string;
  readonly owner: string;
  readonly publicKey: string;
  readonly requestId: string;
  readonly expiresAt: string;
}

export interface HubConnectResult {
  readonly alias: string;
  readonly url: string;
  readonly owner: string;
  readonly swarmId: string;
  readonly name: string;
  readonly seq: number;
  readonly headCid: string;
  readonly authorityEpoch: number;
}

export interface HubRemoveResult {
  readonly removed: string;
  readonly url: string;
  readonly hub: true;
}

export interface HubStatusResult {
  readonly mode: "hub";
  readonly alias: string;
  readonly url: string;
  readonly swarmId: string;
  readonly name: string;
  readonly owner: string;
  readonly hubPublicKey: string | null;
  readonly authorityEpoch: number;
  readonly seq: number;
  readonly headCid: string;
  readonly fsRootCid: string;
  readonly limits: typeof DEFAULT_HUB_LIMITS;
  readonly meta?: {
    readonly appPath?: string;
    readonly bindingPath?: string;
    readonly registryPath?: string;
    readonly skillPath?: string;
    readonly templatePath?: string;
  } | null;
  readonly offline?: true;
}

export interface HubMembersResult {
  readonly mode: "hub";
  readonly alias: string;
  readonly url: string;
  readonly members: HubMemberSummary[];
}

export interface HubMetaResult {
  readonly swarm: string;
  readonly alias: string;
  readonly swarmId: string;
  readonly headCid: string;
  readonly seq: number;
  readonly authorityEpoch: number;
  readonly fsRootCid: string;
  readonly meta: {
    readonly name: string;
    readonly title: string;
    readonly description: string;
    readonly owner: string;
    readonly swarmId: string;
    readonly appPath?: string;
    readonly bindingPath?: string;
    readonly registryPath?: string;
    readonly skillPath?: string;
    readonly templatePath?: string;
  };
  readonly offline?: true;
}

export interface HubSyncResult {
  readonly swarm: string;
  readonly alias: string;
  readonly swarmId: string;
  readonly previousHeadCid: string | null;
  readonly headCid: string;
  readonly seq: number;
  readonly authorityEpoch: number;
  readonly updated: boolean;
}

export interface HubProfileUpdateResult {
  readonly mode: "hub";
  readonly alias: string;
  readonly url: string;
  readonly name: string;
  readonly description?: string;
  readonly seq: number;
  readonly headCid: string;
}

interface OfflineVerifiedState {
  readonly store: IpfsStore;
  readonly head: HubHead;
  readonly snapshot: HubSnapshot;
  readonly authority: HubAuthority;
  readonly swarmId: string;
  readonly headCid: string;
  readonly seq: number;
  readonly fsRootCid: CID;
}

export class DaemonHubManager {
  readonly stateDir: string;
  readonly cacheManager: HubCacheManager;
  private readonly env: NodeJS.ProcessEnv;
  private readonly mutex: InProcessKeyedMutex;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly onDiagnostic: ((text: string) => void) | undefined;
  private readonly requestTimeoutMs: number | undefined;
  private readonly maxRetries: number | undefined;
  private readonly retryBaseDelayMs: number | undefined;
  private readonly retryMaxDelayMs: number | undefined;
  private readonly onSwarmRemoved: ((entry: HubSwarmEntry) => void) | undefined;
  private readonly clientPool = new Map<string, HubClient>();
  private readonly inFlightVerifiedInfo = new Map<
    string,
    Promise<VerifiedHubInfo>
  >();
  private readonly lastPersistedHeadByAlias = new Map<
    string,
    {
      readonly swarmId: string;
      readonly authorityEpoch: number;
      readonly seq: number;
      readonly headCid: string;
    }
  >();
  private readonly lastHealthyWriteByKey = new Map<
    string,
    {
      readonly writtenAt: number;
      readonly swarmId: string;
      readonly seq: number;
      readonly headCid: string;
    }
  >();
  private bgSyncTimer: ReturnType<typeof setInterval> | undefined;
  private bgSyncRunning = false;

  constructor(options: DaemonHubManagerOptions) {
    this.stateDir = options.stateDir;
    this.env = options.env;
    this.mutex = options.mutex;
    this.fetchImpl = options.fetchImpl;
    this.onDiagnostic = options.onDiagnostic;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.maxRetries = options.maxRetries;
    this.retryBaseDelayMs = options.retryBaseDelayMs;
    this.retryMaxDelayMs = options.retryMaxDelayMs;
    this.onSwarmRemoved = options.onSwarmRemoved;
    this.cacheManager = new HubCacheManager({
      cacheDir: join(this.stateDir, "hub-cache"),
      ...(options.maxCacheBytes !== undefined
        ? { maxBytes: options.maxCacheBytes }
        : {}),
      env: this.env,
    });
  }

  get cacheDir(): string {
    return join(this.stateDir, "hub-cache");
  }

  private writeLockKey(entry: { url: string; owner: string }): string {
    return `hub-write:${entry.url}\n${entry.owner}`;
  }

  private healthKey(entry: { url: string; owner: string }): string {
    return `${entry.url}\n${entry.owner}`;
  }

  private clientPoolKey(
    entry: { url: string; owner: string; alias: string },
    publicKey: string,
    source: "daemon-hub" | "daemon-probe",
  ): string {
    return `${source}\n${entry.alias}\n${entry.url}\n${entry.owner}\n${publicKey}`;
  }

  private invalidateInMemorySwarm(entry: {
    alias: string;
    url: string;
    owner: string;
  }): void {
    const hKey = this.healthKey(entry);
    this.lastPersistedHeadByAlias.delete(entry.alias);
    this.lastHealthyWriteByKey.delete(hKey);
    for (const [key, client] of this.clientPool) {
      if (key.includes(`\n${entry.url}\n${entry.owner}\n`)) {
        this.clientPool.delete(key);
        void client.close().catch(() => {});
      }
    }
  }

  private fetchVerifiedInfoCoalesced(
    entry: HubSwarmEntry,
    client: HubClient,
    signal?: AbortSignal,
  ): Promise<VerifiedHubInfo> {
    const key = this.healthKey(entry);
    const existing = this.inFlightVerifiedInfo.get(key);
    if (existing) {
      if (!signal) return existing;
      signal.throwIfAborted();
      return new Promise<VerifiedHubInfo>((resolve, reject) => {
        const onAbort = () => {
          const reason: unknown = signal.reason;
          reject(
            reason instanceof Error
              ? reason
              : new Error(typeof reason === "string" ? reason : "Aborted"),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        existing.then(
          (val) => {
            signal.removeEventListener("abort", onAbort);
            resolve(val);
          },
          (err: unknown) => {
            signal.removeEventListener("abort", onAbort);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      });
    }
    const promise = client
      .fetchVerifiedInfo(signal ? { signal } : undefined)
      .finally(() => {
        if (this.inFlightVerifiedInfo.get(key) === promise) {
          this.inFlightVerifiedInfo.delete(key);
        }
      });
    this.inFlightVerifiedInfo.set(key, promise);
    return promise;
  }

  async list(): Promise<HubSwarmEntry[]> {
    return listHubSwarms(this.stateDir);
  }

  async resolve(ref: string): Promise<HubSwarmEntry | undefined> {
    return resolveHubSwarm(this.stateDir, ref);
  }

  async requireEntry(ref: string): Promise<HubSwarmEntry> {
    const entry = await this.resolve(ref);
    if (!entry) {
      throw new HostError(
        `Unknown Hub Swarm "${ref}". Connect first with ipab swarm connect <hub-url> --owner-key <owner-pubkey> --alias <alias>.`,
        1,
        "SWARM_NOT_FOUND",
        "hub",
      );
    }
    return entry;
  }

  private recordMergedHealth(input: {
    readonly key: string;
    readonly url: string;
    readonly owner: string;
    readonly swarmId: string | null;
    readonly observedAt: string;
    readonly reachability: HubHealthObservation["reachability"];
    readonly trust: HubHealthObservation["trust"];
    readonly read: HubHealthObservation["read"];
    /** Omit on read-only / probe / offline-fallback observations to preserve prior write status. */
    readonly write?: HubHealthObservation["write"];
    readonly lastSeq: number | null;
    readonly lastHeadCid: string | null;
    readonly outcome: "success" | "failure";
    readonly errorCode: string | null;
    readonly errorMessage: string | null;
  }): void {
    const prev = listHubHealthObservations(this.stateDir).get(input.key);
    recordHubHealthObservation(
      this.stateDir,
      {
        key: input.key,
        url: input.url,
        owner: input.owner,
        swarmId: input.swarmId ?? prev?.swarmId ?? null,
        observedAt: input.observedAt,
        reachability: input.reachability,
        trust: input.trust,
        read: input.read,
        write: input.write ?? prev?.write ?? "unknown",
        lastSeq: input.lastSeq ?? prev?.lastSeq ?? null,
        lastHeadCid: input.lastHeadCid ?? prev?.lastHeadCid ?? null,
        lastSuccessAt:
          input.outcome === "success"
            ? input.observedAt
            : (prev?.lastSuccessAt ?? null),
        lastFailureAt:
          input.outcome === "failure"
            ? input.observedAt
            : (prev?.lastFailureAt ?? null),
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
      },
      this.onDiagnostic ? { onDiagnostic: this.onDiagnostic } : {},
    );
  }

  private recordOfflineFallbackObservation(
    entry: HubSwarmEntry,
    operation: string,
    verified: OfflineVerifiedState,
    cause: unknown,
  ): void {
    const now = new Date().toISOString();
    const errMsg =
      cause instanceof Error ? cause.message : "Hub unreachable (offline).";
    this.lastHealthyWriteByKey.delete(this.healthKey(entry));
    recordDiagnosticEvent(
      this.stateDir,
      {
        observedAt: now,
        source: "daemon-hub",
        swarm: {
          alias: entry.alias,
          url: entry.url,
          owner: entry.owner,
          swarmId: verified.swarmId,
        },
        operation,
        status: "failed",
        seq: verified.seq,
        headCid: verified.headCid,
        code: "HUB_UNAVAILABLE",
        message: `${errMsg} Serving read-only result from verified offline cache.`,
        mergeEvidence: "unknown",
      },
      this.onDiagnostic ? { onDiagnostic: this.onDiagnostic } : {},
    );
    this.recordMergedHealth({
      key: this.healthKey(entry),
      url: entry.url,
      owner: entry.owner,
      swarmId: verified.swarmId,
      observedAt: now,
      reachability: "error",
      trust: "ok",
      read: "ok",
      lastSeq: verified.seq,
      lastHeadCid: verified.headCid,
      outcome: "failure",
      errorCode: "HUB_UNAVAILABLE",
      errorMessage: "Offline read-only fallback from verified cache.",
    });
  }

  private async openOfflineVerifiedState(
    entry: HubSwarmEntry,
    signal?: AbortSignal,
  ): Promise<OfflineVerifiedState | null> {
    if (!entry.lastHeadCid || !entry.swarmId) return null;
    const store = new IpfsStore({ dataDir: this.cacheDir });
    try {
      const headCid = CID.parse(entry.lastHeadCid).toV1();
      const headBytes = await store.block.get(
        headCid.toString(),
        signal ? { signal } : undefined,
      );
      const head = decodeDagCborBlock<HubHead>(headCid, headBytes);
      if ((head.v as unknown) !== 1 || !CID.asCID(head.current)) {
        await store.close();
        return null;
      }
      const snapshotCid = head.current.toV1();
      const snapshotBytes = await store.block.get(
        snapshotCid.toString(),
        signal ? { signal } : undefined,
      );
      const snapshot = decodeDagCborBlock<HubSnapshot>(
        snapshotCid,
        snapshotBytes,
      );
      if (
        (snapshot.v as unknown) !== 1 ||
        !CID.asCID(snapshot.fsRootCid) ||
        !CID.asCID(snapshot.authorityCid)
      ) {
        await store.close();
        return null;
      }
      const authorityCid = snapshot.authorityCid.toV1();
      const authorityBytes = await store.block.get(
        authorityCid.toString(),
        signal ? { signal } : undefined,
      );
      const authority = decodeDagCborBlock<HubAuthority>(
        authorityCid,
        authorityBytes,
      );
      await verifyHubAuthority(authority, entry.swarmId, entry.owner);
      if (authority.authorityEpoch < entry.knownAuthorityEpoch) {
        await store.close();
        return null;
      }
      return {
        store,
        head,
        snapshot,
        authority,
        swarmId: entry.swarmId,
        headCid: headCid.toString(),
        seq: snapshot.seq,
        fsRootCid: snapshot.fsRootCid.toV1(),
      };
    } catch {
      await store.close().catch(() => {});
      return null;
    }
  }

  private async createClient(
    entry: HubSwarmEntry,
    source: "daemon-hub" | "daemon-probe" = "daemon-hub",
    options?: { createIdentity?: boolean; skipOnVerifiedHead?: boolean },
  ): Promise<HubClient> {
    const identity = await accountIdentity(
      this.env,
      options?.createIdentity ?? false,
    );
    const healthKey = this.healthKey(entry);
    const poolKey = !options?.skipOnVerifiedHead
      ? this.clientPoolKey(entry, identity.publicKey, source)
      : undefined;
    if (poolKey) {
      const existing = this.clientPool.get(poolKey);
      if (existing) {
        if (entry.knownAuthorityEpoch > existing.knownAuthorityEpoch) {
          existing.knownAuthorityEpoch = entry.knownAuthorityEpoch;
        }
        if (
          entry.lastSeq !== undefined &&
          (existing.knownSeq === undefined || entry.lastSeq > existing.knownSeq)
        ) {
          existing.knownSeq = entry.lastSeq;
          existing.knownHeadCid = entry.lastHeadCid;
        }
        return existing;
      }
    }
    const client = new HubClient({
      url: entry.url,
      owner: entry.owner,
      identity,
      cacheDir: this.cacheDir,
      ...(entry.swarmId ? { swarmId: entry.swarmId } : {}),
      knownAuthorityEpoch: entry.knownAuthorityEpoch,
      ...(entry.lastSeq !== undefined ? { knownSeq: entry.lastSeq } : {}),
      ...(entry.lastHeadCid !== undefined
        ? { knownHeadCid: entry.lastHeadCid }
        : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      ...(this.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: this.requestTimeoutMs }
        : {}),
      ...(this.maxRetries !== undefined ? { maxRetries: this.maxRetries } : {}),
      ...(this.retryBaseDelayMs !== undefined
        ? { retryBaseDelayMs: this.retryBaseDelayMs }
        : {}),
      ...(this.retryMaxDelayMs !== undefined
        ? { retryMaxDelayMs: this.retryMaxDelayMs }
        : {}),
      onBlocksCached: (cids) => {
        this.cacheManager.recordAccess(healthKey, cids);
      },
      onObservation: (obs) => {
        const now = new Date().toISOString();
        if (obs.status !== "succeeded") {
          this.lastHealthyWriteByKey.delete(healthKey);
        }
        recordDiagnosticEvent(
          this.stateDir,
          {
            observedAt: now,
            source,
            swarm: {
              alias: entry.alias,
              url: obs.url,
              owner: obs.owner,
              swarmId: obs.swarmId ?? entry.swarmId ?? null,
            },
            operation: obs.operation,
            status: obs.status,
            path: obs.path,
            expectedCid: obs.expectedCid,
            actualCid: obs.actualCid,
            seq: obs.seq,
            headCid: obs.headCid,
            code: obs.code,
            message: obs.message,
            mergeEvidence: "unknown",
          },
          this.onDiagnostic ? { onDiagnostic: this.onDiagnostic } : {},
        );
        const isAuthDenied =
          obs.httpStatus === 401 ||
          obs.httpStatus === 403 ||
          obs.code === "FORBIDDEN" ||
          obs.code === "UNAUTHORIZED";
        const isUnavailable = obs.code === "HUB_UNAVAILABLE";
        this.recordMergedHealth({
          key: healthKey,
          url: obs.url,
          owner: obs.owner,
          swarmId: obs.swarmId ?? entry.swarmId ?? null,
          observedAt: now,
          reachability: isUnavailable ? "error" : "ok",
          trust: isUnavailable ? "unknown" : "ok",
          read: isUnavailable ? "unknown" : "ok",
          ...(isUnavailable
            ? {}
            : {
                write:
                  obs.status === "succeeded"
                    ? "ok"
                    : isAuthDenied
                      ? "denied"
                      : obs.status === "conflict"
                        ? "ok"
                        : "error",
              }),
          lastSeq: obs.seq ?? entry.lastSeq ?? null,
          lastHeadCid: obs.headCid ?? entry.lastHeadCid ?? null,
          outcome: obs.status === "succeeded" ? "success" : "failure",
          errorCode: obs.code,
          errorMessage: obs.message,
        });
      },
      ...(!options?.skipOnVerifiedHead
        ? {
            onVerifiedHead: async (verified) => {
              const nowMs = Date.now();
              const prevHealthy = this.lastHealthyWriteByKey.get(healthKey);
              const healthChanged =
                !prevHealthy ||
                prevHealthy.swarmId !== verified.swarmId ||
                prevHealthy.seq !== verified.seq ||
                prevHealthy.headCid !== verified.headCid ||
                nowMs - prevHealthy.writtenAt >= HEALTH_WRITE_THROTTLE_MS;
              if (healthChanged) {
                const now = new Date(nowMs).toISOString();
                this.recordMergedHealth({
                  key: healthKey,
                  url: entry.url,
                  owner: entry.owner,
                  swarmId: verified.swarmId,
                  observedAt: now,
                  reachability: "ok",
                  trust: "ok",
                  read: "ok",
                  lastSeq: verified.seq,
                  lastHeadCid: verified.headCid,
                  outcome: "success",
                  errorCode: null,
                  errorMessage: null,
                });
                this.lastHealthyWriteByKey.set(healthKey, {
                  writtenAt: nowMs,
                  swarmId: verified.swarmId,
                  seq: verified.seq,
                  headCid: verified.headCid,
                });
              }

              const prevPersisted = this.lastPersistedHeadByAlias.get(
                entry.alias,
              );
              const entryAlreadyMatches =
                entry.swarmId === verified.swarmId &&
                entry.knownAuthorityEpoch >= verified.authorityEpoch &&
                entry.lastSeq !== undefined &&
                entry.lastSeq >= verified.seq &&
                (entry.lastSeq > verified.seq ||
                  entry.lastHeadCid === verified.headCid);
              const cacheAlreadyMatches =
                prevPersisted !== undefined &&
                prevPersisted.swarmId === verified.swarmId &&
                prevPersisted.authorityEpoch >= verified.authorityEpoch &&
                prevPersisted.seq >= verified.seq &&
                (prevPersisted.seq > verified.seq ||
                  prevPersisted.headCid === verified.headCid);
              if (entryAlreadyMatches || cacheAlreadyMatches) {
                if (!prevPersisted) {
                  this.lastPersistedHeadByAlias.set(entry.alias, {
                    swarmId: verified.swarmId,
                    authorityEpoch: Math.max(
                      entry.knownAuthorityEpoch,
                      verified.authorityEpoch,
                    ),
                    seq: entry.lastSeq ?? verified.seq,
                    headCid: entry.lastHeadCid ?? verified.headCid,
                  });
                }
                return;
              }

              await this.mutex.run(HUB_REGISTRY_LOCK, async () => {
                const current =
                  (await getHubSwarm(this.stateDir, entry.alias)) ?? entry;
                const keepExistingHead =
                  current.lastSeq !== undefined &&
                  verified.seq < current.lastSeq;
                const nextSeq = keepExistingHead
                  ? current.lastSeq
                  : verified.seq;
                const nextHeadCid = keepExistingHead
                  ? current.lastHeadCid
                  : verified.headCid;
                const nextEpoch = Math.max(
                  current.knownAuthorityEpoch,
                  verified.authorityEpoch,
                );
                const unchanged =
                  current.swarmId === verified.swarmId &&
                  current.knownAuthorityEpoch === nextEpoch &&
                  current.lastSeq === nextSeq &&
                  current.lastHeadCid === nextHeadCid;
                if (!unchanged) {
                  await saveHubSwarm(this.stateDir, {
                    ...current,
                    swarmId: verified.swarmId,
                    knownAuthorityEpoch: nextEpoch,
                    ...(nextSeq !== undefined ? { lastSeq: nextSeq } : {}),
                    ...(nextHeadCid !== undefined
                      ? { lastHeadCid: nextHeadCid }
                      : {}),
                  });
                }
                if (nextSeq !== undefined && nextHeadCid !== undefined) {
                  this.lastPersistedHeadByAlias.set(entry.alias, {
                    swarmId: verified.swarmId,
                    authorityEpoch: nextEpoch,
                    seq: nextSeq,
                    headCid: nextHeadCid,
                  });
                }
              });
            },
          }
        : {}),
    });
    if (poolKey) {
      this.clientPool.set(poolKey, client);
    }
    return client;
  }

  async join(params: {
    readonly url: string;
    readonly owner: string;
    readonly name?: string;
    readonly note?: string;
    readonly joinCode?: string;
    readonly alias?: string;
    readonly swarmId?: string;
  }): Promise<HubJoinResult> {
    try {
      const url = normalizeHubUrl(params.url);
      const owner = params.owner.trim();
      if (!owner) {
        syntax("swarm join requires a non-empty owner public key.");
      }
      const swarmIdOpt = params.swarmId?.trim();
      if (swarmIdOpt !== undefined && !/^[a-f0-9]{16}$/u.test(swarmIdOpt)) {
        syntax("--swarm-id must be 16 lowercase hexadecimal characters.");
      }
      const alias = normalizeHubRegistrationAlias(
        params.alias?.trim() || deriveDefaultAlias(url),
      );
      const name = params.name?.trim() || "member";

      // Pre-check alias conflict before network I/O.
      const preExisting = await getHubSwarm(this.stateDir, alias);
      if (preExisting && preExisting.owner !== owner) {
        throw new HostError(
          `Hub Swarm alias "${alias}" is already bound to a different Owner (${preExisting.owner}). Remove it first with "ipab swarm rm ${alias}" or choose a different --alias.`,
          3,
          "ALIAS_CONFLICT",
          "hub",
        );
      }

      const identity = await accountIdentity(this.env, true);
      const client = new HubClient({
        url,
        owner,
        identity,
        cacheDir: this.cacheDir,
        ...(swarmIdOpt ? { swarmId: swarmIdOpt } : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
      const receipt = await client.join({
        name,
        ...(params.note !== undefined ? { note: params.note } : {}),
        ...(params.joinCode !== undefined ? { joinCode: params.joinCode } : {}),
      });

      const saved = await this.mutex.run(HUB_REGISTRY_LOCK, async () => {
        const current = await getHubSwarm(this.stateDir, alias);
        if (current && current.owner !== owner) {
          throw new HostError(
            `Hub Swarm alias "${alias}" is already bound to a different Owner (${current.owner}). Remove it first with "ipab swarm rm ${alias}" or choose a different --alias.`,
            3,
            "ALIAS_CONFLICT",
            "hub",
          );
        }
        const mergedSwarmId = swarmIdOpt ?? current?.swarmId;
        return saveHubSwarm(this.stateDir, {
          alias,
          url,
          owner,
          ...(mergedSwarmId !== undefined ? { swarmId: mergedSwarmId } : {}),
          knownAuthorityEpoch: Math.max(current?.knownAuthorityEpoch ?? 1, 1),
          ...(current?.lastSeq !== undefined
            ? { lastSeq: current.lastSeq }
            : {}),
          ...(current?.lastHeadCid !== undefined
            ? { lastHeadCid: current.lastHeadCid }
            : {}),
        });
      });
      return {
        alias: saved.alias,
        url: saved.url,
        owner: saved.owner,
        publicKey: identity.publicKey,
        requestId: receipt.requestId,
        expiresAt: receipt.expiresAt,
      };
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async connect(params: {
    readonly url: string;
    readonly owner: string;
    readonly alias?: string;
    readonly swarmId?: string;
    readonly signal?: AbortSignal;
  }): Promise<HubConnectResult> {
    try {
      const url = normalizeHubUrl(params.url);
      const owner = params.owner.trim();
      if (!owner) {
        syntax("swarm connect requires a non-empty owner public key.");
      }
      const swarmIdOpt = params.swarmId?.trim();
      if (swarmIdOpt !== undefined && !/^[a-f0-9]{16}$/u.test(swarmIdOpt)) {
        syntax("--swarm-id must be 16 lowercase hexadecimal characters.");
      }
      const alias = normalizeHubRegistrationAlias(
        params.alias?.trim() || deriveDefaultAlias(url),
      );

      const preExisting = await getHubSwarm(this.stateDir, alias);
      if (preExisting && preExisting.owner !== owner) {
        throw new HostError(
          `Hub Swarm alias "${alias}" is already bound to a different Owner (${preExisting.owner}). Remove it first with "ipab swarm rm ${alias}" or choose a different --alias.`,
          3,
          "ALIAS_CONFLICT",
          "hub",
        );
      }

      const identity = await accountIdentity(this.env, true);
      const pinnedSwarmId = swarmIdOpt ?? preExisting?.swarmId;
      const healthKey = this.healthKey({ url, owner });
      const client = new HubClient({
        url,
        owner,
        identity,
        cacheDir: this.cacheDir,
        ...(pinnedSwarmId ? { swarmId: pinnedSwarmId } : {}),
        knownAuthorityEpoch: preExisting?.knownAuthorityEpoch ?? 1,
        ...(preExisting?.lastSeq !== undefined
          ? { knownSeq: preExisting.lastSeq }
          : {}),
        ...(preExisting?.lastHeadCid !== undefined
          ? { knownHeadCid: preExisting.lastHeadCid }
          : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        ...(this.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: this.requestTimeoutMs }
          : {}),
        ...(this.maxRetries !== undefined
          ? { maxRetries: this.maxRetries }
          : {}),
        ...(this.retryBaseDelayMs !== undefined
          ? { retryBaseDelayMs: this.retryBaseDelayMs }
          : {}),
        ...(this.retryMaxDelayMs !== undefined
          ? { retryMaxDelayMs: this.retryMaxDelayMs }
          : {}),
        onBlocksCached: (cids) => {
          this.cacheManager.recordAccess(healthKey, cids);
        },
      });

      let verified: VerifiedHubInfo;
      try {
        verified = await this.mutex.run(
          this.writeLockKey({ url, owner }),
          async () => {
            const v = await client.fetchVerifiedInfo(
              params.signal ? { signal: params.signal } : undefined,
            );
            await this.prefetchFsRootForOffline(
              client,
              v.snapshot.fsRootCid.toV1(),
              params.signal,
            ).catch(() => {});
            return v;
          },
        );
      } finally {
        await client.close().catch(() => {});
      }

      const now = new Date().toISOString();
      this.recordMergedHealth({
        key: this.healthKey({ url, owner }),
        url,
        owner,
        swarmId: verified.info.swarmId,
        observedAt: now,
        reachability: "ok",
        trust: "ok",
        read: "ok",
        lastSeq: verified.info.seq,
        lastHeadCid: verified.info.headCid,
        outcome: "success",
        errorCode: null,
        errorMessage: null,
      });

      const saved = await this.mutex.run(HUB_REGISTRY_LOCK, async () => {
        const current = await getHubSwarm(this.stateDir, alias);
        if (current && current.owner !== owner) {
          throw new HostError(
            `Hub Swarm alias "${alias}" is already bound to a different Owner (${current.owner}). Remove it first with "ipab swarm rm ${alias}" or choose a different --alias.`,
            3,
            "ALIAS_CONFLICT",
            "hub",
          );
        }
        return saveHubSwarm(this.stateDir, {
          alias,
          url,
          owner,
          swarmId: verified.info.swarmId,
          knownAuthorityEpoch: Math.max(
            current?.knownAuthorityEpoch ?? 1,
            preExisting?.knownAuthorityEpoch ?? 1,
            verified.authority.authorityEpoch,
          ),
          lastSeq: verified.info.seq,
          lastHeadCid: verified.info.headCid,
        });
      });

      return {
        alias: saved.alias,
        url: saved.url,
        owner: saved.owner,
        swarmId: verified.info.swarmId,
        name: verified.info.name,
        seq: verified.info.seq,
        headCid: verified.info.headCid,
        authorityEpoch: verified.authority.authorityEpoch,
      };
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async clearLegacyDefaultAlias(): Promise<void> {
    await this.mutex.run(HUB_REGISTRY_LOCK, async () => {
      if ((await getDefaultHubSwarmAlias(this.stateDir)) !== null) {
        await setDefaultHubSwarmAlias(this.stateDir, null);
      }
    });
  }

  async remove(ref: string): Promise<HubRemoveResult | undefined> {
    const trimmed = ref.trim();
    if (trimmed === LOCAL_SWARM_ALIAS || trimmed === LOCAL_SWARM_URL) {
      throw new HostError(
        'Cannot remove the built-in "local" Swarm.',
        2,
        "INVALID_ARGUMENT",
        "hub",
      );
    }
    const removed = await this.mutex.run(HUB_REGISTRY_LOCK, () =>
      removeHubSwarm(this.stateDir, trimmed),
    );
    if (!removed) return undefined;
    this.invalidateInMemorySwarm(removed);
    await this.cacheManager
      .reclaimSwarm(this.healthKey(removed))
      .catch(() => {});
    this.onSwarmRemoved?.(removed);
    return {
      removed: removed.alias,
      url: removed.url,
      hub: true,
    };
  }

  async updateProfile(
    ref: string,
    params: { readonly name: string; readonly description?: string },
  ): Promise<HubProfileUpdateResult> {
    const entry = await this.requireEntry(ref);
    const name = params.name.trim();
    if (!name) {
      syntax("Hub Swarm profile update requires a non-empty name.");
    }
    try {
      return await this.mutex.run(this.writeLockKey(entry), async () => {
        const client = await this.createClient(entry, "daemon-hub");
        const receipt = await client.updateProfile({
          name,
          ...(params.description !== undefined
            ? { description: params.description }
            : {}),
        });
        const now = new Date().toISOString();
        recordDiagnosticEvent(
          this.stateDir,
          {
            observedAt: now,
            source: "daemon-hub",
            swarm: {
              alias: entry.alias,
              url: entry.url,
              owner: entry.owner,
              swarmId: client.swarmId ?? entry.swarmId ?? null,
            },
            operation: "profile.update",
            status: "succeeded",
            seq: receipt.seq,
            headCid: receipt.headCid,
            mergeEvidence: "unknown",
          },
          this.onDiagnostic ? { onDiagnostic: this.onDiagnostic } : {},
        );
        this.recordMergedHealth({
          key: this.healthKey(entry),
          url: entry.url,
          owner: entry.owner,
          swarmId: client.swarmId ?? entry.swarmId ?? null,
          observedAt: now,
          reachability: "ok",
          trust: "ok",
          read: "ok",
          write: "ok",
          lastSeq: receipt.seq,
          lastHeadCid: receipt.headCid,
          outcome: "success",
          errorCode: null,
          errorMessage: null,
        });
        return {
          mode: "hub" as const,
          alias: entry.alias,
          url: entry.url,
          name,
          ...(params.description !== undefined
            ? { description: params.description }
            : {}),
          seq: receipt.seq,
          headCid: receipt.headCid,
        };
      });
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  private parseLegacyDotIpabMeta(
    rawBytes: Uint8Array,
  ): NonNullable<HubStatusResult["meta"]> | null {
    try {
      const parsedMeta: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(rawBytes),
      );
      if (
        typeof parsedMeta !== "object" ||
        parsedMeta === null ||
        Array.isArray(parsedMeta)
      ) {
        return null;
      }
      const record = parsedMeta as Record<string, unknown>;
      const bindingPath =
        typeof record.bindingPath === "string"
          ? record.bindingPath
          : typeof record.registryPath === "string"
            ? record.registryPath
            : undefined;
      return {
        appPath:
          typeof record.appPath === "string"
            ? record.appPath
            : DEFAULT_SWARM_APP_PATH,
        ...(bindingPath !== undefined
          ? { bindingPath, registryPath: bindingPath }
          : {}),
        ...(typeof record.templatePath === "string"
          ? { templatePath: record.templatePath }
          : {}),
        ...(typeof record.skillPath === "string"
          ? { skillPath: record.skillPath }
          : {}),
      };
    } catch {
      return null;
    }
  }

  private async readUnixfsFileFromStore(
    store: IpfsStore,
    fsRootCid: CID,
    path: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array | null> {
    const fileCid = await resolveUnixfsPath(store, fsRootCid, path);
    if (!fileCid) return null;
    const node = await store.read(fileCid, signal ? { signal } : undefined);
    if (node.type === "directory") return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of node.content()) {
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const chunk of chunks) {
      merged.set(chunk, pos);
      pos += chunk.byteLength;
    }
    return merged;
  }

  private async readHubSwarmMetaFromStore(
    store: IpfsStore,
    fsRootCid: CID,
    signal?: AbortSignal,
  ): Promise<NonNullable<HubStatusResult["meta"]> | null> {
    try {
      const entryBytes = await this.readUnixfsFileFromStore(
        store,
        fsRootCid,
        "entry.json",
        signal,
      );
      if (entryBytes) {
        const parsedEntry: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(entryBytes),
        );
        const rootState = parseSwarmRootState(parsedEntry);
        return resolveSwarmRootPaths(rootState);
      }
    } catch {
      // Fall through to legacy .ipab/meta fallback.
    }
    try {
      const metaBytes = await this.readUnixfsFileFromStore(
        store,
        fsRootCid,
        ".ipab/meta",
        signal,
      );
      return metaBytes ? this.parseLegacyDotIpabMeta(metaBytes) : null;
    } catch {
      return null;
    }
  }

  /** Prefetch fsRootCid directory block and root metadata files so offline fallback remains usable after sync(). */
  private async prefetchFsRootForOffline(
    client: HubClient,
    fsRootCid: CID,
    signal?: AbortSignal,
  ): Promise<void> {
    const { store, blockClient } = client.createHubStore();
    try {
      const rootCidV1 = fsRootCid.toV1();
      await blockClient.prefetchBlocks(
        [rootCidV1],
        signal ? { signal } : undefined,
      );
      const rootBytes = await store.block.get(
        rootCidV1.toString(),
        signal ? { signal } : undefined,
      );
      const rootDir = decodeUnixfsDirectory(rootBytes);
      // Prefetch all immediate children of fsRootCid (including entry.json, .bundle.yaml,
      // .bundle-type.yaml, .ipab, and top-level entries) in a single batch so offline
      // status() and root fsLs("") remain usable immediately after sync().
      const immediateChildCids: CID[] = [];
      for (const link of rootDir.links.values()) {
        immediateChildCids.push(link.Hash.toV1());
      }
      if (immediateChildCids.length > 0) {
        await blockClient.prefetchBlocks(
          immediateChildCids,
          signal ? { signal } : undefined,
        );
      }
      const dotIpabLink = rootDir.links.get(".ipab");
      if (dotIpabLink) {
        try {
          const dotIpabBytes = await store.block.get(
            dotIpabLink.Hash.toV1().toString(),
            signal ? { signal } : undefined,
          );
          const dotIpabDir = decodeUnixfsDirectory(dotIpabBytes);
          const metaLink = dotIpabDir.links.get("meta");
          if (metaLink) {
            await blockClient.prefetchBlocks(
              [metaLink.Hash.toV1()],
              signal ? { signal } : undefined,
            );
          }
        } catch {
          // Best-effort legacy .ipab/meta prefetch.
        }
      }
      // Best-effort prefetch of catalog directory nodes (templates, skills/global, skills/types)
      // so offline catalog reads remain consistent immediately after swarm sync.
      try {
        const meta = await this.readHubSwarmMetaFromStore(
          store,
          rootCidV1,
          signal,
        );
        if (meta) {
          const catalogDirs = [
            meta.templatePath,
            meta.skillPath,
            meta.skillPath ? `${meta.skillPath}/global` : undefined,
            meta.skillPath ? `${meta.skillPath}/types` : undefined,
          ].filter((p): p is string => Boolean(p));
          for (const dirPath of catalogDirs) {
            const dirCid = await resolveUnixfsPath(store, rootCidV1, dirPath);
            if (dirCid) {
              await blockClient.prefetchBlocks(
                [dirCid.toV1()],
                signal ? { signal } : undefined,
              );
            }
          }
        }
      } catch {
        // Best-effort catalog directory prefetch.
      }
    } finally {
      await store.close();
    }
  }

  private async readOfflineUnixfsFile(
    offline: OfflineVerifiedState,
    path: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array | null> {
    return this.readUnixfsFileFromStore(
      offline.store,
      offline.fsRootCid,
      path,
      signal,
    );
  }

  private async readHubSwarmMetaOffline(
    offline: OfflineVerifiedState,
    signal?: AbortSignal,
  ): Promise<NonNullable<HubStatusResult["meta"]> | null> {
    try {
      const bundle = await openBundle(offline.fsRootCid, {
        shallow: true,
        resolveCid: (cid, req) =>
          offline.store.block.get(
            cid.toString(),
            req.signal ? { signal: req.signal } : undefined,
          ),
        ...(signal ? { signal } : {}),
      });
      const entryBytes = await readStreamBytes(
        await bundle.readFile(bundle.manifest.entry, signal ? { signal } : {}),
        1024 * 1024,
      );
      const parsedEntry: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(entryBytes),
      );
      const rootState = parseSwarmRootState(parsedEntry);
      return resolveSwarmRootPaths(rootState);
    } catch {
      // Fall through to direct entry.json read (when .bundle.yaml was not cached online).
    }
    try {
      const entryBytes = await this.readOfflineUnixfsFile(
        offline,
        "entry.json",
        signal,
      );
      if (entryBytes) {
        const parsedEntry: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(entryBytes),
        );
        const rootState = parseSwarmRootState(parsedEntry);
        return resolveSwarmRootPaths(rootState);
      }
    } catch {
      // Fall through to legacy .ipab/meta fallback.
    }
    try {
      const metaBytes = await this.readOfflineUnixfsFile(
        offline,
        ".ipab/meta",
        signal,
      );
      return metaBytes ? this.parseLegacyDotIpabMeta(metaBytes) : null;
    } catch {
      return null;
    }
  }

  async status(
    ref: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<HubStatusResult> {
    const entry = await this.requireEntry(ref);
    try {
      const client = await this.createClient(entry, "daemon-hub");
      try {
        const verified = await this.fetchVerifiedInfoCoalesced(
          entry,
          client,
          options?.signal,
        );
        const fsRootCid = verified.snapshot.fsRootCid.toV1();
        const { store } = client.createHubStore();
        let meta: NonNullable<HubStatusResult["meta"]> | null;
        try {
          meta = await this.readHubSwarmMetaFromStore(
            store,
            fsRootCid,
            options?.signal,
          );
        } finally {
          await store.close();
        }
        return {
          mode: "hub" as const,
          alias: entry.alias,
          url: entry.url,
          swarmId: verified.info.swarmId,
          name: verified.info.name,
          owner: verified.info.owner,
          hubPublicKey: verified.info.hubPublicKey,
          authorityEpoch: verified.authority.authorityEpoch,
          seq: verified.info.seq,
          headCid: verified.info.headCid,
          fsRootCid: fsRootCid.toString(),
          limits: verified.info.limits,
          meta,
        };
      } catch (cause) {
        if (!options?.refresh && isHubUnavailable(cause)) {
          const offline = await this.openOfflineVerifiedState(
            entry,
            options?.signal,
          );
          if (offline) {
            try {
              const meta = await this.readHubSwarmMetaOffline(
                offline,
                options?.signal,
              );
              this.recordOfflineFallbackObservation(
                entry,
                "swarm.status",
                offline,
                cause,
              );
              return {
                mode: "hub" as const,
                alias: entry.alias,
                url: entry.url,
                swarmId: offline.swarmId,
                name: entry.alias,
                owner: entry.owner,
                hubPublicKey: null,
                authorityEpoch: offline.authority.authorityEpoch,
                seq: offline.seq,
                headCid: offline.headCid,
                fsRootCid: offline.fsRootCid.toString(),
                limits: { ...DEFAULT_HUB_LIMITS },
                meta,
                offline: true as const,
              };
            } finally {
              await offline.store.close();
            }
          }
        }
        throw cause;
      }
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async members(
    ref: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<HubMembersResult> {
    const entry = await this.requireEntry(ref);
    try {
      const client = await this.createClient(entry, "daemon-hub");
      await this.fetchVerifiedInfoCoalesced(entry, client, options?.signal);
      const result = await client.listMembers();
      return {
        mode: "hub" as const,
        alias: entry.alias,
        url: entry.url,
        members: result.members,
      };
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async meta(
    ref: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<HubMetaResult> {
    const statusResult = await this.status(ref, options);
    const bindingPath =
      statusResult.meta?.bindingPath ?? statusResult.meta?.registryPath;
    return {
      swarm: statusResult.url,
      alias: statusResult.alias,
      swarmId: statusResult.swarmId,
      headCid: statusResult.headCid,
      seq: statusResult.seq,
      authorityEpoch: statusResult.authorityEpoch,
      fsRootCid: statusResult.fsRootCid,
      meta: {
        name: statusResult.name,
        title: statusResult.name,
        description: "",
        owner: statusResult.owner,
        swarmId: statusResult.swarmId,
        ...(statusResult.meta?.appPath !== undefined
          ? { appPath: statusResult.meta.appPath }
          : {}),
        ...(bindingPath !== undefined
          ? { bindingPath, registryPath: bindingPath }
          : {}),
        ...(statusResult.meta?.skillPath !== undefined
          ? { skillPath: statusResult.meta.skillPath }
          : {}),
        ...(statusResult.meta?.templatePath !== undefined
          ? { templatePath: statusResult.meta.templatePath }
          : {}),
      },
      ...(statusResult.offline ? { offline: true as const } : {}),
    };
  }

  async sync(
    ref: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<HubSyncResult> {
    const entry = await this.requireEntry(ref);
    const previousHeadCid = entry.lastHeadCid ?? null;
    try {
      return await this.mutex.run(this.writeLockKey(entry), async () => {
        const client = await this.createClient(entry, "daemon-hub");
        const verified = await client.fetchVerifiedInfo(
          options?.signal ? { signal: options.signal } : undefined,
        );
        await this.prefetchFsRootForOffline(
          client,
          verified.snapshot.fsRootCid.toV1(),
          options?.signal,
        );
        return {
          swarm: entry.url,
          alias: entry.alias,
          swarmId: verified.info.swarmId,
          previousHeadCid,
          headCid: verified.info.headCid,
          seq: verified.info.seq,
          authorityEpoch: verified.authority.authorityEpoch,
          updated: previousHeadCid !== verified.info.headCid,
        };
      });
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async fsLs(
    ref: string,
    params: {
      readonly path?: string;
      readonly all?: boolean;
      readonly recursive?: boolean;
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<
    HubFsListResult & {
      readonly swarm: string;
      readonly alias: string;
      readonly rootCid: string;
      readonly all: boolean;
      readonly offline?: true;
    }
  > {
    const entry = await this.requireEntry(ref);
    try {
      const client = await this.createClient(entry, "daemon-hub");
      try {
        const result = await client.ls(params.path, {
          all: Boolean(params.all),
          recursive: Boolean(params.recursive),
          ...(params.signal ? { signal: params.signal } : {}),
        });
        return {
          ...result,
          swarm: entry.url,
          alias: entry.alias,
          rootCid: result.fsRootCid,
          all: Boolean(params.all),
        };
      } catch (cause) {
        if (!params.refresh && isHubUnavailable(cause)) {
          const offline = await this.openOfflineVerifiedState(
            entry,
            params.signal,
          );
          if (offline) {
            try {
              const normalized = normalizeSwarmFsPath(params.path ?? "", {
                allowRoot: true,
                allowTrailingSlash: true,
              });
              const targetCid = normalized.isRoot
                ? offline.fsRootCid
                : await resolveUnixfsPath(
                    offline.store,
                    offline.fsRootCid,
                    normalized.path,
                  );
              if (!targetCid) {
                throw new HubError(
                  404,
                  "NOT_FOUND",
                  `Path "${normalized.path}" does not exist.`,
                );
              }
              const entries: HubFsListEntry[] = [];
              const walk = async (
                dirCid: CID,
                prefix: string,
              ): Promise<void> => {
                const links = await listUnixfsDirectoryLinks(
                  offline.store,
                  dirCid,
                );
                const childEntries = [...links.entries()]
                  .filter(([name]) => {
                    if (params.all) return true;
                    if (name.startsWith(".")) return false;
                    if (prefix === "" && ROOT_METADATA_FILES.has(name))
                      return false;
                    return true;
                  })
                  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
                for (const [name, link] of childEntries) {
                  const entryPath = prefix ? `${prefix}/${name}` : name;
                  const bytes = await offline.store.block.get(
                    link.cid.toString(),
                    params.signal ? { signal: params.signal } : undefined,
                  );
                  const classified = classifyUnixfsBlock(link.cid, bytes);
                  entries.push({
                    name,
                    path: entryPath,
                    cid: link.cid.toString(),
                    kind: classified.kind,
                    size: classified.size,
                  });
                  if (params.recursive && classified.kind === "directory") {
                    await walk(link.cid, entryPath);
                  }
                }
              };
              await walk(targetCid.toV1(), normalized.path);
              this.recordOfflineFallbackObservation(
                entry,
                "fs.ls",
                offline,
                cause,
              );
              return {
                path: normalized.path,
                kind: "directory" as const,
                entries,
                recursive: Boolean(params.recursive),
                truncated: false,
                skippedSubtrees: 0,
                seq: offline.seq,
                headCid: offline.headCid,
                fsRootCid: offline.fsRootCid.toString(),
                swarm: entry.url,
                alias: entry.alias,
                rootCid: offline.fsRootCid.toString(),
                all: Boolean(params.all),
                offline: true as const,
              };
            } catch (offlineErr) {
              if (
                offlineErr instanceof HubError &&
                offlineErr.code === "NOT_FOUND"
              ) {
                throw offlineErr;
              }
              // Missing cached blocks -> fall through to original HUB_UNAVAILABLE.
            } finally {
              await offline.store.close();
            }
          }
        }
        throw cause;
      }
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async fsStat(
    ref: string,
    params: {
      readonly path: string;
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<
    HubFsStatResult & {
      readonly swarm: string;
      readonly alias: string;
      readonly rootCid: string;
      readonly snapshotVersion: "hub";
      readonly offline?: true;
    }
  > {
    const entry = await this.requireEntry(ref);
    try {
      const client = await this.createClient(entry, "daemon-hub");
      try {
        const result = await client.stat(
          params.path,
          params.signal ? { signal: params.signal } : undefined,
        );
        return {
          ...result,
          swarm: entry.url,
          alias: entry.alias,
          rootCid: result.fsRootCid,
          snapshotVersion: "hub" as const,
        };
      } catch (cause) {
        if (!params.refresh && isHubUnavailable(cause)) {
          const offline = await this.openOfflineVerifiedState(
            entry,
            params.signal,
          );
          if (offline) {
            try {
              const normalized = normalizeSwarmFsPath(params.path, {
                allowRoot: true,
                allowTrailingSlash: true,
              });
              const targetCid = normalized.isRoot
                ? offline.fsRootCid
                : await resolveUnixfsPath(
                    offline.store,
                    offline.fsRootCid,
                    normalized.path,
                  );
              if (!targetCid) {
                throw new HubError(
                  404,
                  "NOT_FOUND",
                  `Path "${normalized.path}" does not exist.`,
                );
              }
              const bytes = await offline.store.block.get(
                targetCid.toString(),
                params.signal ? { signal: params.signal } : undefined,
              );
              const classified = classifyUnixfsBlock(targetCid, bytes);
              this.recordOfflineFallbackObservation(
                entry,
                "fs.stat",
                offline,
                cause,
              );
              if (classified.kind === "directory") {
                const dir = decodeUnixfsDirectory(bytes);
                return {
                  path: normalized.path,
                  cid: targetCid.toString(),
                  kind: "directory" as const,
                  size: null,
                  isBundle: dir.links.has(".bundle.yaml"),
                  entryCount: dir.links.size,
                  seq: offline.seq,
                  headCid: offline.headCid,
                  fsRootCid: offline.fsRootCid.toString(),
                  swarm: entry.url,
                  alias: entry.alias,
                  rootCid: offline.fsRootCid.toString(),
                  snapshotVersion: "hub" as const,
                  offline: true as const,
                };
              }
              return {
                path: normalized.path,
                cid: targetCid.toString(),
                kind: "file" as const,
                size: classified.size,
                seq: offline.seq,
                headCid: offline.headCid,
                fsRootCid: offline.fsRootCid.toString(),
                swarm: entry.url,
                alias: entry.alias,
                rootCid: offline.fsRootCid.toString(),
                snapshotVersion: "hub" as const,
                offline: true as const,
              };
            } catch (offlineErr) {
              if (
                offlineErr instanceof HubError &&
                offlineErr.code === "NOT_FOUND"
              ) {
                throw offlineErr;
              }
            } finally {
              await offline.store.close();
            }
          }
        }
        throw cause;
      }
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async fsCat(
    ref: string,
    params: {
      readonly path?: string;
      readonly cid?: string;
      readonly subpath?: string;
      readonly offset?: number;
      readonly limit?: number;
      readonly raw?: boolean;
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<
    HubFsCatResult & {
      readonly swarm: string;
      readonly alias: string;
      readonly offline?: true;
    }
  > {
    const entry = await this.requireEntry(ref);
    try {
      const client = await this.createClient(entry, "daemon-hub");
      const target = params.cid
        ? {
            cid: params.cid,
            ...(params.subpath ? { subpath: params.subpath } : {}),
          }
        : { path: params.path ?? "" };
      try {
        const result = await client.catTarget(target, {
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.raw !== undefined ? { raw: params.raw } : {}),
          ...(params.signal ? { signal: params.signal } : {}),
        });
        return {
          ...result,
          swarm: entry.url,
          alias: entry.alias,
        };
      } catch (cause) {
        if (!params.refresh && isHubUnavailable(cause)) {
          const offline = await this.openOfflineVerifiedState(
            entry,
            params.signal,
          );
          if (offline) {
            try {
              const offset = params.offset ?? 0;
              const limit = params.limit;
              const raw = Boolean(params.raw);
              let targetCid: CID;
              let displayPath: string;
              if (params.cid) {
                const rootCid = CID.parse(params.cid).toV1();
                if (params.subpath) {
                  const normalizedSub = normalizeSwarmFsPath(params.subpath, {
                    allowRoot: false,
                    allowTrailingSlash: false,
                  });
                  const resolved = await resolveUnixfsPath(
                    offline.store,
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
                const normalized = normalizeSwarmFsPath(params.path ?? "", {
                  allowRoot: true,
                  allowTrailingSlash: false,
                });
                displayPath = normalized.path || "/";
                if (normalized.isRoot) {
                  targetCid = offline.fsRootCid;
                } else {
                  const resolved = await resolveUnixfsPath(
                    offline.store,
                    offline.fsRootCid,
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
              ) => {
                const end = limit !== undefined ? offset + limit : undefined;
                const sliced =
                  offset >= fullBytes.byteLength
                    ? new Uint8Array(0)
                    : fullBytes.subarray(offset, end);
                const truncated =
                  end !== undefined && end < fullBytes.byteLength;
                return {
                  bytes: sliced,
                  cid: cid.toString(),
                  kind,
                  path: displayPath,
                  size: fullBytes.byteLength,
                  offset,
                  truncated,
                  seq: offline.seq,
                  headCid: offline.headCid,
                  ...(entryPath !== undefined ? { entryPath } : {}),
                  swarm: entry.url,
                  alias: entry.alias,
                  offline: true as const,
                };
              };

              const rootBytes = await offline.store.block.get(
                targetCid.toString(),
                params.signal ? { signal: params.signal } : undefined,
              );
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
                this.recordOfflineFallbackObservation(
                  entry,
                  "fs.cat",
                  offline,
                  cause,
                );
                return sliceResult(rootBytes, targetCid, kind);
              }

              let fileCid = targetCid;
              let fileBlockBytes = rootBytes;
              let classified = classifyUnixfsBlock(fileCid, fileBlockBytes);
              let entryPath: string | undefined;

              if (classified.kind === "directory") {
                let resolvedEntryCid: CID | undefined;
                try {
                  const bundleRoot = targetCid;
                  const bundle = await openBundle(bundleRoot, {
                    resolveCid: (cid, req) =>
                      offline.store.block.get(cid.toString(), {
                        ...(req.signal ? { signal: req.signal } : {}),
                      }),
                    ...(params.signal ? { signal: params.signal } : {}),
                  });
                  const contentFiles = bundle.files.filter(
                    (file) =>
                      file !== ".bundle.yaml" && file !== ".bundle-type.yaml",
                  );
                  if (
                    contentFiles.length === 1 &&
                    contentFiles[0] === bundle.manifest.entry
                  ) {
                    const candidate = await resolveUnixfsPath(
                      offline.store,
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
                fileBlockBytes = await offline.store.block.get(
                  fileCid.toString(),
                  params.signal ? { signal: params.signal } : undefined,
                );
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

              const node = await offline.store.read(
                fileCid,
                params.signal ? { signal: params.signal } : undefined,
              );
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
              this.recordOfflineFallbackObservation(
                entry,
                "fs.cat",
                offline,
                cause,
              );
              return sliceResult(fullBytes, fileCid, "file", entryPath);
            } catch (offlineErr) {
              if (
                offlineErr instanceof HostError ||
                (offlineErr instanceof HubError &&
                  offlineErr.code === "NOT_FOUND")
              ) {
                throw offlineErr;
              }
            } finally {
              await offline.store.close();
            }
          }
        }
        throw cause;
      }
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async fsSet(
    ref: string,
    params: {
      readonly path: string;
      readonly cid?: string;
      readonly source?: string;
      readonly expect?: string | null;
      readonly replace?: boolean;
      readonly sourceStore?: IpfsStore;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly path: string;
    readonly cid: string;
    readonly changed: boolean;
    readonly seq: number;
    readonly headCid: string;
    readonly swarm: string;
    readonly alias: string;
  }> {
    const entry = await this.requireEntry(ref);
    try {
      return await this.mutex.run(this.writeLockKey(entry), async () => {
        const client = await this.createClient(entry, "daemon-hub");
        // When writing a CID that exists in Daemon's local IpfsStore (e.g. App Session outputCid
        // or previously imported content), upload its reachable DAG blocks to the Hub first.
        if (params.cid !== undefined && params.sourceStore) {
          const cidV1 = CID.parse(params.cid).toV1().toString();
          if (await storeHasBlock(params.sourceStore, cidV1, params.signal)) {
            await client.fetchVerifiedInfo(
              params.signal ? { signal: params.signal } : undefined,
            );
            await client.uploadDag(
              params.sourceStore,
              cidV1,
              params.signal ? { signal: params.signal } : undefined,
            );
          }
        }
        let sourceAlreadyInStore = false;
        if (params.source !== undefined && params.sourceStore) {
          let parsedSourceCid: string | undefined;
          try {
            parsedSourceCid = CID.parse(params.source).toV1().toString();
          } catch {
            // Local file/directory/CAR source path; blocks will be built into hub-cache.
          }
          if (
            parsedSourceCid !== undefined &&
            (await storeHasBlock(
              params.sourceStore,
              parsedSourceCid,
              params.signal,
            ))
          ) {
            sourceAlreadyInStore = true;
          }
        }
        const target =
          params.source !== undefined
            ? { source: params.source }
            : { cid: params.cid! };
        const result = await client.setPathCid(params.path, target, {
          ...(params.expect !== undefined ? { expect: params.expect } : {}),
          ...(params.replace !== undefined ? { replace: params.replace } : {}),
          ...(params.sourceStore ? { sourceStore: params.sourceStore } : {}),
          ...(params.signal ? { signal: params.signal } : {}),
        });
        if (
          params.source !== undefined &&
          params.sourceStore &&
          !sourceAlreadyInStore
        ) {
          const { store: hubStore, blockClient } = client.createHubStore();
          try {
            await copyReachableBlocks(
              hubStore,
              params.sourceStore,
              CID.parse(result.cid).toV1(),
              params.signal,
              {
                prefetchBlocks: (cids, opts) =>
                  blockClient.prefetchBlocks(cids, opts),
                hardlinkFromDir: this.cacheDir,
                targetDataDir: params.sourceStore.configuration.dataDir,
              },
            );
          } finally {
            await hubStore.close();
          }
        }
        return {
          ...result,
          swarm: entry.url,
          alias: entry.alias,
        };
      });
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async fsRm(
    ref: string,
    params: {
      readonly path: string;
      readonly expect?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly path: string;
    readonly removedCid: string;
    readonly seq: number;
    readonly headCid: string;
    readonly swarm: string;
    readonly alias: string;
  }> {
    const entry = await this.requireEntry(ref);
    try {
      return await this.mutex.run(this.writeLockKey(entry), async () => {
        const client = await this.createClient(entry, "daemon-hub");
        const result = await client.removePath(params.path, {
          ...(params.expect !== undefined ? { expect: params.expect } : {}),
          ...(params.signal ? { signal: params.signal } : {}),
        });
        return {
          ...result,
          swarm: entry.url,
          alias: entry.alias,
        };
      });
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async get(
    ref: string,
    params: {
      readonly path?: string;
      readonly cid?: string;
      readonly destination?: string;
      readonly raw?: boolean;
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<
    FsExportResult & {
      readonly directory: string;
      readonly seq: number;
      readonly headCid: string;
      readonly swarm: string;
      readonly alias: string;
      readonly offline?: true;
    }
  > {
    const entry = await this.requireEntry(ref);
    try {
      const client = await this.createClient(entry, "daemon-hub");
      const target: { path?: string; cid?: string } = {
        ...(params.path !== undefined ? { path: params.path } : {}),
        ...(params.cid !== undefined ? { cid: params.cid } : {}),
      };
      try {
        const result = await client.exportTarget(target, params.destination, {
          ...(params.raw !== undefined ? { raw: params.raw } : {}),
          ...(params.signal ? { signal: params.signal } : {}),
        });
        return {
          ...result,
          destination: result.destination,
          directory: result.directory,
          swarm: entry.url,
          alias: entry.alias,
        };
      } catch (cause) {
        if (!params.refresh && isHubUnavailable(cause)) {
          const offline = await this.openOfflineVerifiedState(
            entry,
            params.signal,
          );
          if (offline) {
            try {
              let targetCid: CID;
              let sourcePath: string | undefined;
              if (params.cid) {
                targetCid = CID.parse(params.cid).toV1();
                sourcePath = params.path;
              } else {
                const normalized = normalizeSwarmFsPath(params.path ?? "", {
                  allowRoot: true,
                  allowTrailingSlash: true,
                });
                sourcePath = normalized.path;
                const resolved = normalized.isRoot
                  ? offline.fsRootCid
                  : await resolveUnixfsPath(
                      offline.store,
                      offline.fsRootCid,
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

              const exported = await exportFsTarget(
                offline.store,
                targetCid.toString(),
                {
                  ...(params.destination !== undefined
                    ? { output: params.destination }
                    : {}),
                  ...(params.raw !== undefined ? { raw: params.raw } : {}),
                  ...(sourcePath !== undefined ? { sourcePath } : {}),
                  ...(params.signal ? { signal: params.signal } : {}),
                },
              );
              this.recordOfflineFallbackObservation(
                entry,
                "get",
                offline,
                cause,
              );
              return {
                ...exported,
                directory: exported.destination,
                seq: offline.seq,
                headCid: offline.headCid,
                swarm: entry.url,
                alias: entry.alias,
                offline: true as const,
              };
            } catch (offlineErr) {
              if (
                offlineErr instanceof HostError ||
                (offlineErr instanceof HubError &&
                  offlineErr.code === "NOT_FOUND")
              ) {
                throw offlineErr;
              }
            } finally {
              await offline.store.close();
            }
          }
        }
        throw cause;
      }
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async resolvePath(
    ref: string,
    path: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<{
    readonly entry: HubSwarmEntry;
    readonly cid: string;
    readonly path: string;
    readonly seq: number;
    readonly headCid: string;
    readonly fsRootCid: string;
    readonly offline?: true;
  }> {
    const entry = await this.requireEntry(ref);
    const statResult = await this.fsStat(entry.alias, {
      path,
      ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return {
      entry,
      cid: statResult.cid,
      path: statResult.path,
      seq: statResult.seq,
      headCid: statResult.headCid,
      fsRootCid: statResult.fsRootCid,
      ...(statResult.offline ? { offline: true as const } : {}),
    };
  }

  async bridgeCidToStore(
    entryOrRef: HubSwarmEntry | string,
    cid: string | CID,
    targetStore: IpfsStore,
    options?: {
      readonly signal?: AbortSignal;
      readonly stageSession?: string;
      readonly owner?: {
        retain(roots: string[], signal?: AbortSignal): Promise<void>;
      };
    },
  ): Promise<{ readonly cid: string; readonly copiedBlocks: number }> {
    const entry =
      typeof entryOrRef === "string"
        ? await this.requireEntry(entryOrRef)
        : entryOrRef;
    const rootCid =
      typeof cid === "string" ? CID.parse(cid).toV1() : cid.toV1();
    const targetDataDir = targetStore.configuration.dataDir;
    const referencedRoots = new Set<string>([rootCid.toString()]);
    const onReferencedRoot = (refCid: string) => {
      referencedRoots.add(refCid);
    };
    try {
      const client = await this.createClient(entry, "daemon-hub");
      const { store: hubStore, blockClient } = client.createHubStore();
      let copiedBlocks: number;
      try {
        copiedBlocks = await copyReachableBlocks(
          hubStore,
          targetStore,
          rootCid,
          options?.signal,
          {
            prefetchBlocks: (cids, opts) =>
              blockClient.prefetchBlocks(cids, opts),
            hardlinkFromDir: this.cacheDir,
            targetDataDir,
            ...(options?.stageSession
              ? { stageSession: options.stageSession }
              : {}),
            onReferencedRoot,
          },
        );
      } catch (cause) {
        if (isHubUnavailable(cause)) {
          const offlineStore = new IpfsStore({ dataDir: this.cacheDir });
          try {
            copiedBlocks = await copyReachableBlocks(
              offlineStore,
              targetStore,
              rootCid,
              options?.signal,
              {
                hardlinkFromDir: this.cacheDir,
                targetDataDir,
                ...(options?.stageSession
                  ? { stageSession: options.stageSession }
                  : {}),
                onReferencedRoot,
              },
            );
          } catch {
            // Fall through to original HUB_UNAVAILABLE.
            throw cause;
          } finally {
            await offlineStore.close();
          }
        } else {
          throw cause;
        }
      } finally {
        await hubStore.close();
      }
      if (options?.owner) {
        await options.owner.retain([...referencedRoots], options.signal);
      }
      return { cid: rootCid.toString(), copiedBlocks };
    } catch (cause) {
      wrapHubError(cause);
    }
  }

  async resolveSwarmPaths(
    ref: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<{
    readonly entry: HubSwarmEntry;
    readonly paths: ResolvedSwarmRootPaths;
    readonly fsRootCid: string;
    readonly offline: boolean;
  }> {
    const entry = await this.requireEntry(ref);
    const statusResult = await this.status(entry.alias, options);
    const bindingPath =
      statusResult.meta?.bindingPath ??
      statusResult.meta?.registryPath ??
      DEFAULT_SWARM_BINDING_PATH;
    const paths: ResolvedSwarmRootPaths = {
      appPath: statusResult.meta?.appPath ?? DEFAULT_SWARM_APP_PATH,
      bindingPath,
      skillPath: statusResult.meta?.skillPath ?? DEFAULT_SWARM_SKILL_PATH,
      templatePath:
        statusResult.meta?.templatePath ?? DEFAULT_SWARM_TEMPLATE_PATH,
    };
    return {
      entry,
      paths,
      fsRootCid: statusResult.fsRootCid,
      offline: Boolean(statusResult.offline),
    };
  }

  async listBindings(
    ref: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<{ readonly items: Association[]; readonly alias: string }> {
    const { entry, paths } = await this.resolveSwarmPaths(ref, options);
    try {
      const listed = await this.fsLs(entry.alias, {
        path: paths.bindingPath,
        ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const items: Association[] = [];
      for (const item of listed.entries) {
        let canonicalSchema: string;
        try {
          canonicalSchema = exactCid(item.name, true);
        } catch {
          continue;
        }
        if (canonicalSchema !== item.name) continue;
        items.push(createAssociation(canonicalSchema, item.cid, ["%"]));
      }
      items.sort((left, right) =>
        left.schemaCid.localeCompare(right.schemaCid),
      );
      return { items, alias: entry.alias };
    } catch (cause) {
      if (cause instanceof HostError && cause.code === "NOT_FOUND") {
        return { items: [], alias: entry.alias };
      }
      throw cause;
    }
  }

  async resolveBinding(
    ref: string,
    schemaCid: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<Association | undefined> {
    const canonicalSchema = exactCid(schemaCid, true);
    const { entry, paths } = await this.resolveSwarmPaths(ref, options);
    const bindingPath = `${paths.bindingPath}/${canonicalSchema}`;
    try {
      const resolved = await this.resolvePath(
        entry.alias,
        bindingPath,
        options,
      );
      return createAssociation(canonicalSchema, resolved.cid, ["%"]);
    } catch (cause) {
      if (cause instanceof HostError && cause.code === "NOT_FOUND") {
        return undefined;
      }
      throw cause;
    }
  }

  async setBinding(
    ref: string,
    params: {
      readonly schemaCid: string;
      readonly appCid: string;
      readonly argv?: readonly string[];
      readonly replace?: boolean;
      readonly sourceStore?: IpfsStore;
      readonly signal?: AbortSignal;
    },
  ): Promise<Association> {
    const canonicalSchema = exactCid(params.schemaCid, true);
    const canonicalApp = exactCid(params.appCid);
    const association = createAssociation(canonicalSchema, canonicalApp, [
      ...(params.argv ?? ["%"]),
    ]);
    const { entry, paths } = await this.resolveSwarmPaths(ref, {
      refresh: true,
      ...(params.signal ? { signal: params.signal } : {}),
    });

    // Validate that appCid points to an App Bundle (using local store if available, else Hub).
    let validated = false;
    if (
      params.sourceStore &&
      (await storeHasBlock(params.sourceStore, canonicalApp, params.signal))
    ) {
      const app = await openBundle(CID.parse(canonicalApp), {
        resolveCid: (cid, req) =>
          params.sourceStore!.block.get(
            cid.toString(),
            req.signal ? { signal: req.signal } : undefined,
          ),
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (app.schemaKey !== appSchemaCid.toString()) {
        throw new HostError(
          "Registry Names must directly reference an App Bundle CID, not an Artifact or another content type.",
        );
      }
      validated = true;
    }
    if (!validated) {
      const client = await this.createClient(entry, "daemon-hub");
      const { store: hubStore } = client.createHubStore();
      try {
        const app = await openBundle(CID.parse(canonicalApp), {
          resolveCid: (cid, req) =>
            hubStore.block.get(
              cid.toString(),
              req.signal ? { signal: req.signal } : undefined,
            ),
          ...(params.signal ? { signal: params.signal } : {}),
        });
        if (app.schemaKey !== appSchemaCid.toString()) {
          throw new HostError(
            "Registry Names must directly reference an App Bundle CID, not an Artifact or another content type.",
          );
        }
      } catch (cause) {
        if (cause instanceof HostError) throw cause;
        wrapHubError(cause);
      } finally {
        await hubStore.close();
      }
    }

    const bindingPath = `${paths.bindingPath}/${canonicalSchema}`;
    let existingCid: string | null = null;
    try {
      const existing = await this.resolvePath(entry.alias, bindingPath, {
        refresh: true,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      existingCid = existing.cid;
    } catch (cause) {
      if (!(cause instanceof HostError && cause.code === "NOT_FOUND")) {
        throw cause;
      }
    }
    if (existingCid === canonicalApp) {
      return association;
    }
    if (existingCid && !params.replace) {
      throw new HostError("Schema has another association; use --replace.");
    }

    await this.fsSet(entry.alias, {
      path: bindingPath,
      cid: canonicalApp,
      expect: existingCid,
      ...(params.sourceStore ? { sourceStore: params.sourceStore } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    return association;
  }

  async removeBinding(
    ref: string,
    params: {
      readonly schemaCid: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly removed: string }> {
    const canonicalSchema = exactCid(params.schemaCid, true);
    const { entry, paths } = await this.resolveSwarmPaths(ref, {
      refresh: true,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const bindingPath = `${paths.bindingPath}/${canonicalSchema}`;
    let existingCid: string;
    try {
      const existing = await this.resolvePath(entry.alias, bindingPath, {
        refresh: true,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      existingCid = existing.cid;
    } catch (cause) {
      if (cause instanceof HostError && cause.code === "NOT_FOUND") {
        throw new HostError(
          "No association exists for this Schema. Run ipab binding list --swarm URL_OR_ALIAS.",
        );
      }
      throw cause;
    }
    await this.fsRm(entry.alias, {
      path: bindingPath,
      expect: existingCid,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    return { removed: canonicalSchema };
  }

  async listApps(
    ref: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<{
    readonly items: SwarmAppEntry[];
    readonly alias: string;
    readonly appPath: string;
  }> {
    const { entry, paths } = await this.resolveSwarmPaths(ref, options);
    try {
      const listed = await this.fsLs(entry.alias, {
        path: paths.appPath,
        ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const items: SwarmAppEntry[] = [];
      for (const item of listed.entries) {
        try {
          validateAppName(item.name);
        } catch {
          continue;
        }
        items.push({
          name: item.name,
          path: `${paths.appPath}/${item.name}`,
          cid: item.cid,
        });
      }
      items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return { items, alias: entry.alias, appPath: paths.appPath };
    } catch (cause) {
      if (cause instanceof HostError && cause.code === "NOT_FOUND") {
        return { items: [], alias: entry.alias, appPath: paths.appPath };
      }
      throw cause;
    }
  }

  async resolveAppByName(
    ref: string,
    name: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<SwarmAppEntry | undefined> {
    const validName = validateAppName(name);
    const { entry, paths } = await this.resolveSwarmPaths(ref, options);
    const appEntryPath = `${paths.appPath}/${validName}`;
    try {
      const resolved = await this.resolvePath(
        entry.alias,
        appEntryPath,
        options,
      );
      return { name: validName, path: appEntryPath, cid: resolved.cid };
    } catch (cause) {
      if (cause instanceof HostError && cause.code === "NOT_FOUND") {
        return undefined;
      }
      throw cause;
    }
  }

  async setApp(
    ref: string,
    params: {
      readonly name: string;
      readonly cid: string;
      readonly replace?: boolean;
      readonly expect?: string | null;
      readonly sourceStore?: IpfsStore;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly swarm: string;
    readonly alias: string;
    readonly name: string;
    readonly path: string;
    readonly cid: string;
    readonly updated: boolean;
  }> {
    const name = validateAppName(params.name);
    if (params.replace && params.expect !== undefined) {
      throw new HostError(
        "Cannot specify both --replace and --expect.",
        2,
        "VALIDATION_ERROR",
        "validation",
      );
    }
    const expectedCid =
      params.expect === undefined || params.expect === null
        ? params.expect
        : exactCid(params.expect);
    const { entry, paths } = await this.resolveSwarmPaths(ref, {
      ...(params.signal ? { signal: params.signal } : {}),
    });

    let canonicalApp: string | undefined;
    if (params.sourceStore) {
      let parsedCid: string | undefined;
      try {
        parsedCid = exactCid(params.cid);
      } catch {
        parsedCid = undefined;
      }
      if (
        parsedCid &&
        (await storeHasBlock(params.sourceStore, parsedCid, params.signal))
      ) {
        canonicalApp = await validateAppBundle(
          params.sourceStore,
          parsedCid,
          params.signal,
        );
      }
    }
    if (!canonicalApp) {
      const client = await this.createClient(entry, "daemon-hub");
      const { store: hubStore } = client.createHubStore();
      try {
        canonicalApp = await validateAppBundle(
          hubStore,
          params.cid,
          params.signal,
        );
      } finally {
        await hubStore.close();
      }
    }

    const appEntryPath = `${paths.appPath}/${name}`;
    let existingCid: string | null = null;
    try {
      const existing = await this.resolvePath(entry.alias, appEntryPath, {
        ...(params.signal ? { signal: params.signal } : {}),
      });
      existingCid = existing.cid;
    } catch (cause) {
      if (!(cause instanceof HostError && cause.code === "NOT_FOUND")) {
        throw cause;
      }
    }

    if (expectedCid !== undefined) {
      if (existingCid !== expectedCid) {
        throw pathConflictError(
          `App "${name}" has changed (expected ${expectedCid ?? "absent"}, found ${existingCid ?? "absent"}).`,
          {
            path: appEntryPath,
            expectedCid,
            actualCid: existingCid,
            oursCid: canonicalApp,
          },
        );
      }
      if (existingCid === canonicalApp) {
        return {
          swarm: entry.url,
          alias: entry.alias,
          name,
          path: appEntryPath,
          cid: canonicalApp,
          updated: false,
        };
      }
    } else {
      if (existingCid === canonicalApp) {
        return {
          swarm: entry.url,
          alias: entry.alias,
          name,
          path: appEntryPath,
          cid: canonicalApp,
          updated: false,
        };
      }
      if (existingCid !== null && !params.replace) {
        throw pathConflictError(
          `App "${name}" already exists with a different CID; pass --replace to overwrite.`,
          {
            path: appEntryPath,
            expectedCid: null,
            actualCid: existingCid,
            oursCid: canonicalApp,
          },
        );
      }
    }

    await this.fsSet(entry.alias, {
      path: appEntryPath,
      cid: canonicalApp,
      expect: existingCid,
      ...(params.sourceStore ? { sourceStore: params.sourceStore } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    return {
      swarm: entry.url,
      alias: entry.alias,
      name,
      path: appEntryPath,
      cid: canonicalApp,
      updated: true,
    };
  }

  async removeApp(
    ref: string,
    params: {
      readonly name: string;
      readonly expect?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly swarm: string;
    readonly alias: string;
    readonly name: string;
    readonly path: string;
    readonly removedCid: string;
    readonly referencedByBindings: string[];
    readonly warning: string | null;
  }> {
    const name = validateAppName(params.name);
    const expectedCid =
      params.expect !== undefined ? exactCid(params.expect) : undefined;
    const { entry, paths } = await this.resolveSwarmPaths(ref, {
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const appEntryPath = `${paths.appPath}/${name}`;
    let existingCid: string;
    try {
      const existing = await this.resolvePath(entry.alias, appEntryPath, {
        ...(params.signal ? { signal: params.signal } : {}),
      });
      existingCid = existing.cid;
    } catch (cause) {
      if (cause instanceof HostError && cause.code === "NOT_FOUND") {
        throw new HostError(
          `App "${name}" does not exist.`,
          1,
          "NOT_FOUND",
          "validation",
        );
      }
      throw cause;
    }
    if (expectedCid !== undefined && existingCid !== expectedCid) {
      throw pathConflictError(
        `App "${name}" has changed (expected ${expectedCid}, found ${existingCid}).`,
        {
          path: appEntryPath,
          expectedCid,
          actualCid: existingCid,
          oursCid: null,
        },
      );
    }

    const { items: bindings } = await this.listBindings(entry.alias, {
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const refSet = new Set<string>();
    for (const binding of bindings) {
      if (binding.appCid === existingCid) {
        refSet.add(binding.schemaCid);
      }
    }
    const referencedByBindings = [...refSet].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const warning =
      referencedByBindings.length > 0
        ? `App CID ${existingCid} is still referenced by ${String(referencedByBindings.length)} default binding(s): ${referencedByBindings.join(", ")}. Update or remove them explicitly with "ipab binding set" / "ipab binding rm".`
        : null;

    await this.fsRm(entry.alias, {
      path: appEntryPath,
      expect: existingCid,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    return {
      swarm: entry.url,
      alias: entry.alias,
      name,
      path: appEntryPath,
      removedCid: existingCid,
      referencedByBindings,
      warning,
    };
  }

  async listTypeSkills(
    ref: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<{
    readonly items: ReadonlyArray<{
      readonly schemaCid: string;
      readonly cid: string;
      readonly path: string;
    }>;
    readonly alias: string;
  }> {
    const { entry, paths } = await this.resolveSwarmPaths(ref, options);
    const typesPath = `${paths.skillPath}/types`;
    try {
      const listed = await this.fsLs(entry.alias, {
        path: typesPath,
        ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const items: Array<{
        readonly schemaCid: string;
        readonly cid: string;
        readonly path: string;
      }> = [];
      for (const item of listed.entries) {
        let canonicalSchema: string;
        try {
          canonicalSchema = exactCid(item.name, true);
        } catch {
          continue;
        }
        if (canonicalSchema !== item.name) continue;
        items.push({
          schemaCid: canonicalSchema,
          cid: item.cid,
          path: `${typesPath}/${canonicalSchema}`,
        });
      }
      items.sort((a, b) =>
        a.schemaCid < b.schemaCid ? -1 : a.schemaCid > b.schemaCid ? 1 : 0,
      );
      return { items, alias: entry.alias };
    } catch (cause) {
      if (cause instanceof HostError && cause.code === "NOT_FOUND") {
        return { items: [], alias: entry.alias };
      }
      throw cause;
    }
  }

  async probe(
    entry: HubSwarmEntry,
    signal: AbortSignal,
  ): Promise<{
    readonly swarmId: string;
    readonly seq: number;
    readonly headCid: string;
    readonly authorityEpoch: number;
  }> {
    const client = await this.createClient(entry, "daemon-probe");
    const verified = await this.fetchVerifiedInfoCoalesced(
      entry,
      client,
      signal,
    );
    return {
      swarmId: verified.info.swarmId,
      seq: verified.snapshot.seq,
      headCid: verified.info.headCid,
      authorityEpoch: verified.authority.authorityEpoch,
    };
  }

  async openVerifiedDirectorySession(
    ref: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<HubVerifiedDirectorySession> {
    const entry = await this.requireEntry(ref);
    const signal = options?.signal;
    try {
      const client = await this.createClient(entry, "daemon-hub");
      let sessionStore: IpfsStore;
      let fsRootCid: CID;
      let offline = false;
      let blockClient: HubBlockClient | undefined;
      let meta: NonNullable<HubStatusResult["meta"]> | null;

      try {
        const verified = await this.fetchVerifiedInfoCoalesced(
          entry,
          client,
          signal,
        );
        fsRootCid = verified.snapshot.fsRootCid.toV1();
        const hubStore = client.createHubStore();
        sessionStore = hubStore.store;
        blockClient = hubStore.blockClient;
        meta = await this.readHubSwarmMetaFromStore(
          sessionStore,
          fsRootCid,
          signal,
        );
      } catch (cause) {
        if (!options?.refresh && isHubUnavailable(cause)) {
          const offlineState = await this.openOfflineVerifiedState(
            entry,
            signal,
          );
          if (offlineState) {
            offline = true;
            sessionStore = offlineState.store;
            fsRootCid = offlineState.fsRootCid;
            this.recordOfflineFallbackObservation(
              entry,
              "swarm.directory",
              offlineState,
              cause,
            );
            meta = await this.readHubSwarmMetaOffline(offlineState, signal);
          } else {
            throw cause;
          }
        } else {
          throw cause;
        }
      }

      try {
        const bindingPath =
          meta?.bindingPath ?? meta?.registryPath ?? DEFAULT_SWARM_BINDING_PATH;
        const paths: ResolvedSwarmRootPaths = {
          appPath: meta?.appPath ?? DEFAULT_SWARM_APP_PATH,
          bindingPath,
          skillPath: meta?.skillPath ?? DEFAULT_SWARM_SKILL_PATH,
          templatePath: meta?.templatePath ?? DEFAULT_SWARM_TEMPLATE_PATH,
        };
        const typesPath = `${paths.skillPath}/types`;

        const listDirectoryLinksSafe = async (
          dirPath: string,
        ): Promise<Map<string, { cid: CID; tsize: number | undefined }>> => {
          try {
            const targetCid = await resolveUnixfsPath(
              sessionStore,
              fsRootCid,
              dirPath,
            );
            if (!targetCid) return new Map();
            return await listUnixfsDirectoryLinks(sessionStore, targetCid);
          } catch {
            signal?.throwIfAborted();
            return new Map();
          }
        };

        const [appLinks, bindingLinks, typeSkillLinks] = await Promise.all([
          listDirectoryLinksSafe(paths.appPath),
          listDirectoryLinksSafe(paths.bindingPath),
          listDirectoryLinksSafe(typesPath),
        ]);

        const appEntries: Array<{ name: string; cid: string }> = [];
        for (const [name, link] of appLinks) {
          try {
            validateAppName(name);
          } catch {
            continue;
          }
          appEntries.push({ name, cid: link.cid.toV1().toString() });
        }
        appEntries.sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );

        const bindings: Array<{ schemaCid: string; appCid: string }> = [];
        for (const [name, link] of bindingLinks) {
          let canonicalSchema: string;
          try {
            canonicalSchema = exactCid(name, true);
          } catch {
            continue;
          }
          if (canonicalSchema !== name) continue;
          bindings.push({
            schemaCid: canonicalSchema,
            appCid: link.cid.toV1().toString(),
          });
        }
        bindings.sort((a, b) => a.schemaCid.localeCompare(b.schemaCid));

        const typeSkills: Array<{
          schemaCid: string;
          cid: string;
          path: string;
        }> = [];
        for (const [name, link] of typeSkillLinks) {
          let canonicalSchema: string;
          try {
            canonicalSchema = exactCid(name, true);
          } catch {
            continue;
          }
          if (canonicalSchema !== name) continue;
          typeSkills.push({
            schemaCid: canonicalSchema,
            cid: link.cid.toV1().toString(),
            path: `${typesPath}/${canonicalSchema}`,
          });
        }
        typeSkills.sort((a, b) =>
          a.schemaCid < b.schemaCid ? -1 : a.schemaCid > b.schemaCid ? 1 : 0,
        );

        let closed = false;
        return {
          swarm: entry.url,
          alias: entry.alias,
          snapshotKey: fsRootCid.toString(),
          paths,
          appEntries,
          bindings,
          typeSkills,
          offline,
          readBlock: (cid, blockSignal) => {
            const effectiveSignal = blockSignal ?? signal;
            return sessionStore.block.get(
              cid,
              effectiveSignal ? { signal: effectiveSignal } : undefined,
            );
          },
          ...(blockClient
            ? {
                prefetchBlocks: async (
                  cids: readonly (string | CID)[],
                  prefetchSignal?: AbortSignal,
                ) => {
                  const effectiveSignal = prefetchSignal ?? signal;
                  await blockClient.prefetchBlocks(
                    cids,
                    effectiveSignal ? { signal: effectiveSignal } : undefined,
                  );
                },
              }
            : {}),
          close: async () => {
            if (closed) return;
            closed = true;
            await sessionStore.close().catch(() => {});
          },
        };
      } catch (error) {
        await sessionStore.close().catch(() => {});
        throw error;
      }
    } catch (cause) {
      if (cause instanceof HostError) throw cause;
      wrapHubError(cause);
    }
  }

  private async readVerifiedCatalogPathsFromStore(
    store: IpfsStore,
    fsRootCid: CID,
    signal?: AbortSignal,
  ): Promise<ResolvedSwarmRootPaths> {
    const entryBytes = await this.readUnixfsFileFromStore(
      store,
      fsRootCid,
      "entry.json",
      signal,
    );
    if (entryBytes) {
      let parsedEntry: unknown;
      try {
        parsedEntry = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(entryBytes),
        );
      } catch (cause) {
        throw new HostError(
          `Hub Swarm root metadata (entry.json) is malformed: ${cause instanceof Error ? cause.message : String(cause)}`,
          1,
          "INVALID_SWARM_META",
          "hub",
        );
      }
      try {
        return resolveSwarmRootPaths(parseSwarmRootState(parsedEntry));
      } catch (cause) {
        throw new HostError(
          `Hub Swarm root metadata (entry.json) is invalid: ${cause instanceof Error ? cause.message : String(cause)}`,
          1,
          "INVALID_SWARM_META",
          "hub",
        );
      }
    }
    const metaBytes = await this.readUnixfsFileFromStore(
      store,
      fsRootCid,
      ".ipab/meta",
      signal,
    );
    if (metaBytes) {
      const parsed = this.parseLegacyDotIpabMeta(metaBytes);
      if (parsed) {
        return {
          appPath: parsed.appPath ?? DEFAULT_SWARM_APP_PATH,
          bindingPath:
            parsed.bindingPath ??
            parsed.registryPath ??
            DEFAULT_SWARM_BINDING_PATH,
          skillPath: parsed.skillPath ?? DEFAULT_SWARM_SKILL_PATH,
          templatePath: parsed.templatePath ?? DEFAULT_SWARM_TEMPLATE_PATH,
        };
      }
      throw new HostError(
        "Hub Swarm legacy metadata (.ipab/meta) is malformed.",
        1,
        "INVALID_SWARM_META",
        "hub",
      );
    }
    throw new HostError(
      "Hub Swarm root metadata is missing from verified fsRoot.",
      1,
      "INVALID_SWARM_META",
      "hub",
    );
  }

  async withVerifiedCatalogSession<T>(
    ref: string,
    options: { readonly refresh?: boolean; readonly signal?: AbortSignal },
    action: (session: VerifiedHubCatalogSession) => Promise<T>,
  ): Promise<T> {
    const entry = await this.requireEntry(ref);
    const { refresh, signal } = options;
    try {
      // --no-refresh: use primed verified offline snapshot without advancing HEAD.
      // Only bootstrap via network when no primed snapshot exists yet (cold).
      if (refresh === false) {
        const offline = await this.openOfflineVerifiedState(entry, signal);
        if (offline) {
          try {
            const paths = await this.readVerifiedCatalogPathsFromStore(
              offline.store,
              offline.fsRootCid,
              signal,
            );
            return await action({
              entry,
              store: offline.store,
              fsRootCid: offline.fsRootCid,
              paths,
              headCid: offline.headCid,
              seq: offline.seq,
              source: "offline-cache",
            });
          } finally {
            await offline.store.close();
          }
        }
      }

      const client = await this.createClient(entry, "daemon-hub");
      try {
        const verified =
          refresh === true
            ? await client.fetchVerifiedInfo(signal ? { signal } : undefined)
            : await this.fetchVerifiedInfoCoalesced(entry, client, signal);
        const fsRootCid = verified.snapshot.fsRootCid.toV1();
        const { store, blockClient } = client.createHubStore();
        try {
          const paths = await this.readVerifiedCatalogPathsFromStore(
            store,
            fsRootCid,
            signal,
          );
          return await action({
            entry,
            store,
            fsRootCid,
            paths,
            headCid: verified.info.headCid,
            seq: verified.info.seq,
            source: "network",
            prefetchBlocks: (cids, opts) =>
              blockClient.prefetchBlocks(cids, opts),
          });
        } finally {
          await store.close();
        }
      } catch (cause) {
        if (refresh !== true && isHubUnavailable(cause)) {
          const offline = await this.openOfflineVerifiedState(entry, signal);
          if (offline) {
            try {
              this.recordOfflineFallbackObservation(
                entry,
                "catalog.read",
                offline,
                cause,
              );
              const paths = await this.readVerifiedCatalogPathsFromStore(
                offline.store,
                offline.fsRootCid,
                signal,
              );
              return await action({
                entry,
                store: offline.store,
                fsRootCid: offline.fsRootCid,
                paths,
                headCid: offline.headCid,
                seq: offline.seq,
                source: "offline-cache",
              });
            } finally {
              await offline.store.close();
            }
          }
        }
        throw cause;
      }
    } catch (cause) {
      if (cause instanceof HostError) throw cause;
      wrapHubError(cause);
    }
  }

  async withVerifiedHubWriteSession<T>(
    ref: string,
    signal: AbortSignal | undefined,
    action: (session: VerifiedHubWriteSession) => Promise<T>,
  ): Promise<T> {
    const entry = await this.requireEntry(ref);
    try {
      return await this.mutex.run(this.writeLockKey(entry), async () => {
        const client = await this.createClient(entry, "daemon-hub");
        const verified = await client.fetchVerifiedInfo(
          signal ? { signal } : undefined,
        );
        const fsRootCid = verified.snapshot.fsRootCid.toV1();
        const { store, blockClient } = client.createHubStore();
        try {
          const paths = await this.readVerifiedCatalogPathsFromStore(
            store,
            fsRootCid,
            signal,
          );
          return await action({
            entry,
            store,
            fsRootCid,
            paths,
            headCid: verified.info.headCid,
            seq: verified.info.seq,
            source: "network",
            prefetchBlocks: (cids, opts) =>
              blockClient.prefetchBlocks(cids, opts),
            uploadDag: async (sourceStore, rootCid, uploadSignal) => {
              await client.uploadDag(
                sourceStore,
                rootCid,
                uploadSignal ? { signal: uploadSignal } : undefined,
              );
            },
            mutateFs: (ops: readonly HubFsMutationOp[], idempotencyKey) =>
              client.mutateFs(ops, idempotencyKey),
            refreshAfterMutation: async (refreshSignal) => {
              const latest = await client.fetchVerifiedInfo(
                refreshSignal ? { signal: refreshSignal } : undefined,
              );
              await this.prefetchFsRootForOffline(
                client,
                latest.snapshot.fsRootCid.toV1(),
                refreshSignal,
              );
            },
          });
        } finally {
          await store.close();
        }
      });
    } catch (cause) {
      if (cause instanceof HostError) throw cause;
      wrapHubError(cause);
    }
  }

  async withVerifiedFsStore<T>(
    entry: HubSwarmEntry,
    signal: AbortSignal | undefined,
    action: (ctx: {
      readonly store: IpfsStore;
      readonly fsRootCid: CID;
      readonly source: "network" | "offline-cache";
      readonly prefetchBlocks?: HubBlockClient["prefetchBlocks"];
    }) => Promise<T>,
    options?: { readonly refresh?: boolean },
  ): Promise<T> {
    try {
      const client = await this.createClient(entry, "daemon-hub");
      try {
        const verified = options?.refresh
          ? await client.fetchVerifiedInfo(signal ? { signal } : undefined)
          : await this.fetchVerifiedInfoCoalesced(entry, client, signal);
        const fsRootCid = verified.snapshot.fsRootCid.toV1();
        const { store, blockClient } = client.createHubStore();
        try {
          return await action({
            store,
            fsRootCid,
            source: "network",
            prefetchBlocks: (cids, opts) =>
              blockClient.prefetchBlocks(cids, opts),
          });
        } finally {
          await store.close();
        }
      } catch (cause) {
        if (!options?.refresh && isHubUnavailable(cause)) {
          const offline = await this.openOfflineVerifiedState(entry, signal);
          if (offline) {
            try {
              this.recordOfflineFallbackObservation(
                entry,
                "console.fs",
                offline,
                cause,
              );
              return await action({
                store: offline.store,
                fsRootCid: offline.fsRootCid,
                source: "offline-cache",
              });
            } finally {
              await offline.store.close();
            }
          }
        }
        throw cause;
      }
    } catch (cause) {
      if (cause instanceof HostError) throw cause;
      wrapHubError(cause);
    }
  }

  async gcCache(options?: {
    readonly maxBytes?: number;
  }): Promise<HubCacheGcResult> {
    const entries = await this.list();
    const activeSwarmKeys = new Set<string>();
    const protectedCids = new Set<string>();

    const offlineStore = new IpfsStore({ dataDir: this.cacheDir });
    try {
      for (const entry of entries) {
        activeSwarmKeys.add(this.healthKey(entry));
        if (!entry.lastHeadCid) continue;
        try {
          const headCid = CID.parse(entry.lastHeadCid).toV1();
          protectedCids.add(headCid.toString());
          const headBytes = await offlineStore.block.get(headCid.toString());
          const head = decodeDagCborBlock<HubHead>(headCid, headBytes);
          if (CID.asCID(head.current)) {
            const snapshotCid = head.current.toV1();
            protectedCids.add(snapshotCid.toString());
            const snapshotBytes = await offlineStore.block.get(
              snapshotCid.toString(),
            );
            const snapshot = decodeDagCborBlock<HubSnapshot>(
              snapshotCid,
              snapshotBytes,
            );
            if (CID.asCID(snapshot.authorityCid)) {
              protectedCids.add(snapshot.authorityCid.toV1().toString());
            }
            if (CID.asCID(snapshot.fsRootCid)) {
              protectedCids.add(snapshot.fsRootCid.toV1().toString());
            }
          }
        } catch {
          // Skip incomplete or uncached head pointers.
        }
      }
    } finally {
      await offlineStore.close().catch(() => {});
    }

    return this.cacheManager.gc({
      activeSwarmKeys,
      protectedCids,
      ...(options?.maxBytes !== undefined
        ? { maxBytes: options.maxBytes }
        : {}),
    });
  }

  async reclaimSwarmCache(entry: {
    url: string;
    owner: string;
  }): Promise<HubCacheReclaimResult> {
    return this.cacheManager.reclaimSwarm(this.healthKey(entry));
  }

  startBackgroundSync(options?: {
    readonly intervalMs?: number;
    readonly onHeadChanged?: (result: HubSyncResult) => void;
  }): void {
    this.stopBackgroundSync();
    const intervalMs =
      options?.intervalMs ?? DEFAULT_HUB_BACKGROUND_SYNC_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.bgSyncTimer = setInterval(() => {
      if (this.bgSyncRunning) return;
      this.bgSyncRunning = true;
      void (async () => {
        try {
          const entries = await this.list();
          for (const entry of entries) {
            try {
              const res = await this.sync(entry.alias);
              if (res.updated) {
                options?.onHeadChanged?.(res);
              }
            } catch {
              // Background sync is best-effort; errors are already recorded in diagnostics/health.
            }
          }
        } catch {
          // Ignore registry read failures during background tick.
        } finally {
          this.bgSyncRunning = false;
        }
      })();
    }, intervalMs);
    this.bgSyncTimer.unref();
  }

  stopBackgroundSync(): void {
    if (this.bgSyncTimer) {
      clearInterval(this.bgSyncTimer);
      this.bgSyncTimer = undefined;
    }
  }

  async close(): Promise<void> {
    this.stopBackgroundSync();
    const clients = [...this.clientPool.values()];
    this.clientPool.clear();
    await Promise.allSettled(clients.map((client) => client.close()));
    await this.cacheManager.close();
  }
}
