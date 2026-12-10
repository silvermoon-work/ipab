import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import {
  ScopeApiError,
  type ScopeWriteReceipt,
  type Variable,
} from "@ipab/bundle/pointer/scope";
import { isLocalSwarm } from "./config.js";
import { provideShallowContent } from "./content-provider.js";
import { HostError, message, syntax } from "./errors.js";
import { exactCid } from "./state.js";
import {
  BINARY_SNIFF_BYTES,
  isBinaryBuffer,
  normalizeSwarmFsPath,
  parseFsReadTarget,
  tryExtractBareCidPath,
  type FsReadTarget,
  type NormalizedFsPath,
} from "./swarm-fs-path.js";
import {
  applyUnixfsMutations,
  decodeUnixfsDirectory,
  listUnixfsDirectory,
  listUnixfsDirectoryLinks,
  resolveUnixfsPath,
  walkUnixfsNames,
  walkUnixfsTree,
  type UnixfsMutation,
} from "./unixfs-tree.js";
import type {
  Organization,
  Snapshot,
  SwarmContext,
  SwarmHeader,
} from "./swarm.js";

export {
  BINARY_SNIFF_BYTES,
  isBinaryBuffer,
  normalizeSwarmFsPath,
  parseFsReadTarget,
  tryExtractBareCidPath,
  type FsReadTarget,
  type NormalizedFsPath,
};

export type SwarmReadMode = "active" | "local-first";

export interface BoundHead {
  read(): Promise<Variable & { root: string; etag: string }>;
  write(root: string, cid: string, key: string): Promise<Variable>;
  writeWithReceipt(receipt: ScopeWriteReceipt): Promise<Variable>;
}

export interface SwarmFsTransport {
  pointer(context: SwarmContext, configUrl: string): Promise<BoundHead>;
  writeNamesHead(
    context: SwarmContext,
    url: string,
    head: BoundHead,
    root: string,
    cid: string,
  ): Promise<Variable>;
  readSnapshot(
    store: IpfsStore,
    rootCid: string,
    configUrl: string,
  ): Promise<Snapshot>;
  swarmHeader(
    context: SwarmContext,
    configUrl: string,
    force?: boolean,
    mode?: SwarmReadMode,
  ): Promise<SwarmHeader>;
  localHeader(
    context: SwarmContext,
    url: string,
  ): Promise<{ header: SwarmHeader; account: string } | undefined>;
  lazyPrivateSource(
    context: SwarmContext,
    url: string,
    account: string,
    basis: Organization,
  ): Promise<void>;
  invalidateSwarmHeader(context: SwarmContext, configUrl: string): void;
  prepareNamesPublication(
    context: SwarmContext,
    configUrl: string,
    current: Snapshot,
    names: Record<string, CID>,
    roots: Iterable<string>,
    retainedRoots?: Iterable<string>,
  ): Promise<string>;
  missingContent(cause: unknown): boolean;
}

export function isV7Snapshot(snapshot: Snapshot): boolean {
  return snapshot.stateBundle?.unixfsRoot?.version === 7;
}

export function v7RootSkipFiles(snapshot: Snapshot): Set<string> {
  const root = snapshot.stateBundle?.unixfsRoot;
  if (!root) return new Set();
  return new Set([".bundle.yaml", root.typeFile, root.entryFile]);
}

export async function resolveSnapshotName(
  store: IpfsStore,
  snapshot: Snapshot,
  name: string,
): Promise<CID | undefined> {
  if (isV7Snapshot(snapshot))
    return resolveUnixfsPath(store, CID.parse(snapshot.stateBundle!.cid), name);
  return Object.hasOwn(snapshot.names, name) ? snapshot.names[name] : undefined;
}

export async function listSubtreeNames(
  store: IpfsStore,
  snapshot: Snapshot,
  prefix: string,
  flatOnly = false,
): Promise<Array<{ name: string; cid: CID }>> {
  if (isV7Snapshot(snapshot)) {
    const dirCid = await resolveUnixfsPath(
      store,
      CID.parse(snapshot.stateBundle!.cid),
      prefix,
    );
    if (!dirCid) return [];
    if (flatOnly) {
      const entries = await listUnixfsDirectory(store, dirCid);
      return [...entries.entries()]
        .map(([child, cid]) => ({ name: `${prefix}/${child}`, cid }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    const walked = await walkUnixfsNames(store, dirCid, {
      prefix,
      stopAtBundle: true,
    });
    return walked.entries.map((entry) => ({
      name: entry.name,
      cid: CID.parse(entry.targetCid),
    }));
  }
  const needle = `${prefix}/`;
  return Object.entries(snapshot.names)
    .filter(([name]) => name.startsWith(needle))
    .map(([name, cid]) => ({ name, cid }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Returns protected root metadata path prefixes for a v7 snapshot: the first
 * segment of `.bundle.yaml`, `root.typeFile`, and `root.entryFile`. Returns an empty set
 * for legacy (v2-v6) snapshots.
 */
export function protectedRootNames(snapshot: Snapshot): ReadonlySet<string> {
  if (!isV7Snapshot(snapshot)) return new Set();
  return new Set(
    [...v7RootSkipFiles(snapshot)].map((path) => path.split("/")[0]!),
  );
}

/**
 * Guards v7 Swarm Root Bundle metadata files from being written, overwritten,
 * deleted, or used as a top-level directory prefix.
 */
export function assertWritableSwarmFsPath(
  snapshot: Snapshot,
  normalized: NormalizedFsPath,
): void {
  if (!isV7Snapshot(snapshot)) return;
  if (normalized.isRoot) {
    throw new HostError(
      "Cannot modify the Swarm root directory directly.",
      1,
      "PROTECTED_PATH",
      "state",
    );
  }
  const firstSegment = normalized.segments[0]!;
  const protectedNames = protectedRootNames(snapshot);
  if (protectedNames.has(firstSegment)) {
    throw new HostError(
      `Path "${normalized.path}" targets protected Swarm root metadata "${firstSegment}".`,
      1,
      "PROTECTED_PATH",
      "state",
    );
  }
}

export interface SwarmFsSnapshotContext {
  configUrl: string;
  header: SwarmHeader;
  snapshot: Snapshot;
  /** Canonical snapshot root CID (v7 UnixFS root CID, or legacy header.stateCid). */
  rootCid: string;
  isV7: boolean;
  isLocal: boolean;
  source: "cache" | "network";
  verifiedAt: string;
  /** Lazily attaches the private Kubo source on cache-hit missing-block errors. */
  ensureLocalSource(): Promise<void>;
}

export interface ReadSwarmSnapshotOptions {
  mode?: SwarmReadMode;
  forceRefresh?: boolean;
  /**
   * When true (defaulting to `mode === "local-first"` when omitted) and
   * `forceRefresh !== true`, consults `localHeader` first and warms
   * `lazyPrivateSource` on cache hit; cache miss falls back to `swarmHeader`
   * using the requested `mode`.
   */
  preferLocalCache?: boolean;
  /**
   * When reading from cache on a non-local Swarm and `forceRefresh !== false`,
   * returning true triggers one forced network refresh.
   */
  shouldRefresh?: (ctx: SwarmFsSnapshotContext) => Promise<boolean> | boolean;
}

export type SwarmFsNodeKind = "directory" | "file" | "raw" | "cbor" | "other";

export interface SwarmFsStatResult {
  swarm: string | null;
  headCid: string | null;
  rootCid: string;
  path: string;
  cid: string | null;
  kind: SwarmFsNodeKind;
  size: number | null;
  entryCount?: number;
  isBundle?: boolean;
  virtual: boolean;
  readOnly: boolean;
  snapshotVersion: "v7" | "legacy" | "cid";
  source: "cache" | "network";
  verifiedAt: string;
}

export interface SwarmFsListEntry {
  name: string;
  path: string;
  cid: string | null;
  size: number | null;
  kind: SwarmFsNodeKind | "link" | "unknown";
  protected?: boolean;
}

export interface SwarmFsListResult {
  swarm: string | null;
  headCid: string | null;
  rootCid: string;
  path: string;
  cid: string | null;
  recursive: boolean;
  all: boolean;
  entries: SwarmFsListEntry[];
  truncated: boolean;
  skippedSubtrees: number;
  virtual: boolean;
  readOnly: boolean;
  snapshotVersion: "v7" | "legacy" | "cid";
  source: "cache" | "network";
  verifiedAt: string;
}

export interface SwarmFsMutationPlan<TResult = void> {
  kind: "commit";
  operations: readonly UnixfsMutation[];
  recursiveRoots?: Iterable<string>;
  retainedRecursive?: Iterable<string>;
  legacyNames?: Record<string, CID>;
  result: TResult;
}

export interface SwarmFsNoopPlan<TResult = void> {
  kind: "noop";
  result: TResult;
}

export type SwarmFsPlan<TResult = void> =
  SwarmFsMutationPlan<TResult> | SwarmFsNoopPlan<TResult>;

export interface SwarmFsPlanContext {
  attempt: number;
  configUrl: string;
  head: Variable & { root: string; etag: string };
  snapshot: Snapshot;
  isV7: boolean;
  isLocal: boolean;
  resolve(path: string): Promise<CID | undefined>;
}

export interface CommitSwarmPathsOptions<TResult> {
  signal?: AbortSignal;
  writeBlock?: (cid: CID, bytes: Uint8Array) => Promise<void>;
  maxAttempts?: number;
  allowLegacyNames?: boolean;
  refreshAfterCommit?: boolean;
  plan: (ctx: SwarmFsPlanContext) => Promise<SwarmFsPlan<TResult>>;
  messages?: {
    unconfirmed?: (cause: unknown, configUrl: string) => string;
    pinStale?: (cause: unknown, configUrl: string) => string;
    headBusy?: (configUrl: string) => string;
  };
}

export interface CommitSwarmPathsResult<TResult> {
  swarm: string;
  previousHeadCid: string;
  previousRootCid: string;
  headCid: string;
  rootCid: string;
  changed: boolean;
  attempts: number;
  createdDirCids: string[];
  removedCids: Map<string, CID>;
  result: TResult;
}

export interface SetSwarmFsPathOptions {
  signal?: AbortSignal;
  writeBlock?: (cid: CID, bytes: Uint8Array) => Promise<void>;
  recursiveRoots?: readonly string[];
  /** Expected current CIDv1 at path; mutually exclusive with replace. */
  expect?: string;
  /** Allow replacing an existing different CID; mutually exclusive with expect. */
  replace?: boolean;
}

export interface SetSwarmFsPathResult {
  swarm: string;
  path: string;
  cid: string;
  previousCid: string | null;
  headCid: string;
  previousHeadCid: string;
  rootCid: string;
  previousRootCid: string;
  changed: boolean;
}

export interface RemoveSwarmFsPathOptions {
  expect?: string;
}

export interface RemoveSwarmFsPathResult {
  swarm: string;
  path: string;
  removedCid: string;
  headCid: string;
  previousHeadCid: string;
  rootCid: string;
  previousRootCid: string;
  changed: boolean;
}

export interface SwarmFs {
  readSwarmFsSnapshot(
    context: SwarmContext,
    configUrl: string,
    options?: ReadSwarmSnapshotOptions,
  ): Promise<SwarmFsSnapshotContext>;
  statSwarmFsPath(
    context: SwarmContext,
    configUrl: string,
    path: string,
    options?: { mode?: SwarmReadMode; forceRefresh?: boolean },
  ): Promise<SwarmFsStatResult>;
  listSwarmFsPath(
    context: SwarmContext,
    configUrl: string,
    path?: string,
    options?: {
      all?: boolean;
      recursive?: boolean;
      maxDepth?: number;
      maxNodes?: number;
      mode?: SwarmReadMode;
      forceRefresh?: boolean;
    },
  ): Promise<SwarmFsListResult>;
  statDirectCidPath(
    context: SwarmContext,
    rootCid: string,
    subpath?: string,
    options?: { swarmHint?: string },
  ): Promise<SwarmFsStatResult>;
  listDirectCidPath(
    context: SwarmContext,
    rootCid: string,
    subpath?: string,
    options?: {
      all?: boolean;
      recursive?: boolean;
      maxDepth?: number;
      maxNodes?: number;
      swarmHint?: string;
    },
  ): Promise<SwarmFsListResult>;
  commitSwarmPaths<TResult = void>(
    context: SwarmContext,
    configUrl: string,
    options: CommitSwarmPathsOptions<TResult>,
  ): Promise<CommitSwarmPathsResult<TResult>>;
  setSwarmFsPath(
    context: SwarmContext,
    configUrl: string,
    path: string,
    targetCid: string,
    options?: SetSwarmFsPathOptions,
  ): Promise<SetSwarmFsPathResult>;
  removeSwarmFsPath(
    context: SwarmContext,
    configUrl: string,
    path: string,
    options?: RemoveSwarmFsPathOptions,
  ): Promise<RemoveSwarmFsPathResult>;
}

export function inspectBlockMetadata(
  cid: CID,
  bytes: Uint8Array,
): {
  kind: SwarmFsNodeKind;
  size: number;
  fileSize?: number;
  entryCount?: number;
  isBundle?: boolean;
} {
  if (cid.code === 0x55) {
    return { kind: "raw", size: bytes.byteLength, fileSize: bytes.byteLength };
  }
  if (cid.code === dagCbor.code) {
    return { kind: "cbor", size: bytes.byteLength, fileSize: bytes.byteLength };
  }
  if (cid.code === dagPb.code) {
    let pbNode: dagPb.PBNode;
    try {
      pbNode = dagPb.decode(bytes);
    } catch {
      return {
        kind: "other",
        size: bytes.byteLength,
        fileSize: bytes.byteLength,
      };
    }
    const totalSize =
      bytes.byteLength +
      pbNode.Links.reduce((sum, link) => sum + (link.Tsize ?? 0), 0);
    try {
      const dir = decodeUnixfsDirectory(bytes);
      return {
        kind: "directory",
        size: totalSize,
        entryCount: dir.links.size,
        isBundle: dir.links.has(".bundle.yaml"),
      };
    } catch {
      if (pbNode.Data) {
        try {
          const unixfs = UnixFS.unmarshal(pbNode.Data);
          if (unixfs.type === "file" || unixfs.type === "raw")
            return {
              kind: "file",
              size: totalSize,
              fileSize: Number(unixfs.fileSize()),
            };
        } catch {
          // fall through to other
        }
      }
      return { kind: "other", size: totalSize, fileSize: bytes.byteLength };
    }
  }
  return { kind: "other", size: bytes.byteLength, fileSize: bytes.byteLength };
}

export async function* readCatStream(
  store: IpfsStore,
  cid: string,
  kind: SwarmFsNodeKind,
  options?: { offset?: number; limit?: number; signal?: AbortSignal },
): AsyncGenerator<Uint8Array> {
  const offset = options?.offset ?? 0;
  const limit = options?.limit;
  const readOpts = options?.signal ? { signal: options.signal } : {};

  if (kind === "file") {
    const node = await store.read(cid, readOpts);
    if (node.type === "directory") {
      throw new HostError(
        `Target is a directory. Use "ipab fs ls" to list entries.`,
        1,
        "IS_DIRECTORY",
        "state",
      );
    }
    let skipped = 0;
    let emitted = 0;
    for await (const chunk of node.content()) {
      options?.signal?.throwIfAborted();
      if (limit !== undefined && emitted >= limit) break;
      let slice: Uint8Array = chunk;
      if (skipped < offset) {
        const remainingSkip = offset - skipped;
        if (slice.byteLength <= remainingSkip) {
          skipped += slice.byteLength;
          continue;
        }
        slice = slice.subarray(remainingSkip);
        skipped = offset;
      }
      if (limit !== undefined) {
        const remainingLimit = limit - emitted;
        if (slice.byteLength > remainingLimit) {
          slice = slice.subarray(0, remainingLimit);
        }
      }
      if (slice.byteLength > 0) {
        emitted += slice.byteLength;
        yield slice;
      }
      if (limit !== undefined && emitted >= limit) break;
    }
    return;
  }

  const bytes = await store.block.get(cid, readOpts);
  options?.signal?.throwIfAborted();
  if (offset >= bytes.byteLength) return;
  const end =
    limit !== undefined
      ? Math.min(bytes.byteLength, offset + limit)
      : bytes.byteLength;
  const slice = bytes.subarray(offset, end);
  if (slice.byteLength > 0) yield slice;
}

function legacyDirectEntries(
  names: Record<string, CID>,
  normalized: NormalizedFsPath,
): SwarmFsListEntry[] | undefined {
  const allEntries = Object.entries(names).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (normalized.isRoot) {
    const dirs = new Map<string, SwarmFsListEntry>();
    const leaves = new Map<string, SwarmFsListEntry>();
    for (const [name, cid] of allEntries) {
      const slash = name.indexOf("/");
      if (slash < 0) {
        leaves.set(name, {
          name,
          path: name,
          cid: cid.toV1().toString(),
          size: null,
          kind: "link",
        });
      } else {
        const seg = name.slice(0, slash);
        if (!dirs.has(seg)) {
          dirs.set(seg, {
            name: seg,
            path: seg,
            cid: null,
            size: null,
            kind: "directory",
          });
        }
      }
    }
    const combined = [...dirs.values(), ...leaves.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    return combined;
  }

  const needle = `${normalized.path}/`;
  const matching = allEntries.filter(([name]) => name.startsWith(needle));
  if (matching.length === 0) return undefined;

  const dirs = new Map<string, SwarmFsListEntry>();
  const leaves = new Map<string, SwarmFsListEntry>();
  for (const [name, cid] of matching) {
    const rest = name.slice(needle.length);
    const slash = rest.indexOf("/");
    if (slash < 0) {
      leaves.set(rest, {
        name: rest,
        path: name,
        cid: cid.toV1().toString(),
        size: null,
        kind: "link",
      });
    } else {
      const seg = rest.slice(0, slash);
      if (!dirs.has(seg)) {
        dirs.set(seg, {
          name: seg,
          path: `${normalized.path}/${seg}`,
          cid: null,
          size: null,
          kind: "directory",
        });
      }
    }
  }
  return [...dirs.values(), ...leaves.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

export function createSwarmFs(transport: SwarmFsTransport): SwarmFs {
  function buildSnapshotContext(
    context: SwarmContext,
    configUrl: string,
    header: SwarmHeader,
    warm: { header: SwarmHeader; account: string } | undefined,
  ): SwarmFsSnapshotContext {
    const isV7 = isV7Snapshot(header.snapshot);
    const isLocal = isLocalSwarm(configUrl);
    const rootCid = isV7
      ? CID.parse(header.snapshot.stateBundle!.cid).toV1().toString()
      : header.stateCid;
    return {
      configUrl,
      header,
      snapshot: header.snapshot,
      rootCid,
      isV7,
      isLocal,
      source: header.source,
      verifiedAt: header.verifiedAt,
      ensureLocalSource: async () => {
        if (
          warm &&
          header === warm.header &&
          !header.localSourceReady &&
          !isLocal
        ) {
          await transport.lazyPrivateSource(
            context,
            configUrl,
            warm.account,
            header.config,
          );
          header.localSourceReady = true;
        }
      },
    };
  }

  async function readSwarmFsSnapshot(
    context: SwarmContext,
    configUrl: string,
    options?: ReadSwarmSnapshotOptions,
  ): Promise<SwarmFsSnapshotContext> {
    const mode: SwarmReadMode = options?.mode ?? "active";
    const preferLocalCache =
      options?.preferLocalCache ?? mode === "local-first";
    const isLocal = isLocalSwarm(configUrl);

    const prevForceRefresh = context.forceRefresh;
    const hasExplicitRefresh = options?.forceRefresh !== undefined;
    if (options?.forceRefresh !== undefined)
      context.forceRefresh = options.forceRefresh;

    let warm: { header: SwarmHeader; account: string } | undefined;
    let header: SwarmHeader;
    try {
      if (options?.forceRefresh === true) {
        header = await transport.swarmHeader(context, configUrl, true, mode);
      } else if (preferLocalCache) {
        warm = await transport.localHeader(context, configUrl);
        header =
          warm?.header ??
          (await transport.swarmHeader(
            context,
            configUrl,
            options?.forceRefresh ?? prevForceRefresh ?? false,
            mode,
          ));
      } else {
        header = await transport.swarmHeader(
          context,
          configUrl,
          options?.forceRefresh ?? prevForceRefresh ?? false,
          mode,
        );
      }
    } finally {
      if (hasExplicitRefresh) {
        if (prevForceRefresh === undefined) delete context.forceRefresh;
        else context.forceRefresh = prevForceRefresh;
      }
    }

    let ctx = buildSnapshotContext(context, configUrl, header, warm);
    if (
      options?.shouldRefresh &&
      ctx.source === "cache" &&
      !isLocal &&
      options.forceRefresh !== false &&
      (await options.shouldRefresh(ctx))
    ) {
      header = await transport.swarmHeader(context, configUrl, true, mode);
      ctx = buildSnapshotContext(context, configUrl, header, undefined);
    } else if (
      options?.preferLocalCache === true &&
      ctx.source === "cache" &&
      !isLocal
    ) {
      await ctx.ensureLocalSource();
    }
    return ctx;
  }

  async function getBlockWithRetry(
    context: SwarmContext,
    ctx: SwarmFsSnapshotContext,
    cid: CID,
  ): Promise<Uint8Array> {
    const key = cid.toV1().toString();
    try {
      return await context.store.block.get(key);
    } catch (cause) {
      if (
        transport.missingContent(cause) &&
        !ctx.isLocal &&
        !ctx.header.localSourceReady
      ) {
        await ctx.ensureLocalSource();
        return context.store.block.get(key);
      }
      throw cause;
    }
  }

  async function resolveV7PathWithRetry(
    context: SwarmContext,
    ctx: SwarmFsSnapshotContext,
    normalized: NormalizedFsPath,
  ): Promise<CID | undefined> {
    const rootCid = CID.parse(ctx.rootCid);
    if (normalized.isRoot) return rootCid;
    try {
      return await resolveUnixfsPath(context.store, rootCid, normalized.path);
    } catch (cause) {
      if (
        transport.missingContent(cause) &&
        !ctx.isLocal &&
        !ctx.header.localSourceReady
      ) {
        await ctx.ensureLocalSource();
        return resolveUnixfsPath(context.store, rootCid, normalized.path);
      }
      throw cause;
    }
  }

  async function statSwarmFsPath(
    context: SwarmContext,
    configUrl: string,
    path: string,
    options?: { mode?: SwarmReadMode; forceRefresh?: boolean },
  ): Promise<SwarmFsStatResult> {
    const normalized = normalizeSwarmFsPath(path, {
      allowRoot: true,
      allowTrailingSlash: true,
    });
    const mode = options?.mode ?? "local-first";
    let ctx = await readSwarmFsSnapshot(context, configUrl, {
      mode,
      ...(options?.forceRefresh !== undefined
        ? { forceRefresh: options.forceRefresh }
        : {}),
    });

    const statFromContext = async (
      currentCtx: SwarmFsSnapshotContext,
    ): Promise<SwarmFsStatResult | undefined> => {
      if (currentCtx.isV7) {
        const targetCid = await resolveV7PathWithRetry(
          context,
          currentCtx,
          normalized,
        );
        if (!targetCid) return undefined;
        const canonical = targetCid.toV1();
        const bytes = await getBlockWithRetry(context, currentCtx, canonical);
        const info = inspectBlockMetadata(canonical, bytes);
        return {
          swarm: configUrl,
          headCid: currentCtx.header.head.cid,
          rootCid: currentCtx.rootCid,
          path: normalized.path,
          cid: canonical.toString(),
          kind: info.kind,
          size: info.size,
          ...(info.entryCount !== undefined
            ? { entryCount: info.entryCount }
            : {}),
          ...(info.isBundle !== undefined ? { isBundle: info.isBundle } : {}),
          virtual: false,
          readOnly: false,
          snapshotVersion: "v7",
          source: currentCtx.source,
          verifiedAt: currentCtx.verifiedAt,
        };
      }

      // Legacy v2-v6 read-only virtual projection.
      if (normalized.isRoot) {
        const direct = legacyDirectEntries(
          currentCtx.snapshot.names,
          normalized,
        )!;
        return {
          swarm: configUrl,
          headCid: currentCtx.header.head.cid,
          rootCid: currentCtx.rootCid,
          path: "",
          cid: currentCtx.rootCid,
          kind: "directory",
          size: null,
          entryCount: direct.length,
          virtual: true,
          readOnly: true,
          snapshotVersion: "legacy",
          source: currentCtx.source,
          verifiedAt: currentCtx.verifiedAt,
        };
      }

      const exact = await resolveSnapshotName(
        context.store,
        currentCtx.snapshot,
        normalized.path,
      );
      if (exact) {
        const canonical = exact.toV1();
        const bytes = await getBlockWithRetry(context, currentCtx, canonical);
        const info = inspectBlockMetadata(canonical, bytes);
        return {
          swarm: configUrl,
          headCid: currentCtx.header.head.cid,
          rootCid: currentCtx.rootCid,
          path: normalized.path,
          cid: canonical.toString(),
          kind: info.kind,
          size: info.size,
          ...(info.entryCount !== undefined
            ? { entryCount: info.entryCount }
            : {}),
          ...(info.isBundle !== undefined ? { isBundle: info.isBundle } : {}),
          virtual: true,
          readOnly: true,
          snapshotVersion: "legacy",
          source: currentCtx.source,
          verifiedAt: currentCtx.verifiedAt,
        };
      }

      const direct = legacyDirectEntries(currentCtx.snapshot.names, normalized);
      if (direct) {
        return {
          swarm: configUrl,
          headCid: currentCtx.header.head.cid,
          rootCid: currentCtx.rootCid,
          path: normalized.path,
          cid: null,
          kind: "directory",
          size: null,
          entryCount: direct.length,
          virtual: true,
          readOnly: true,
          snapshotVersion: "legacy",
          source: currentCtx.source,
          verifiedAt: currentCtx.verifiedAt,
        };
      }

      return undefined;
    };

    let result = await statFromContext(ctx);
    if (
      !result &&
      ctx.source === "cache" &&
      !ctx.isLocal &&
      options?.forceRefresh !== false
    ) {
      ctx = await readSwarmFsSnapshot(context, configUrl, {
        mode,
        forceRefresh: true,
      });
      result = await statFromContext(ctx);
    }
    if (!result) {
      const bare = tryExtractBareCidPath(normalized.path);
      if (bare) {
        const uri = `ipfs://${bare.cid}${bare.subpath ? `/${bare.subpath}` : ""}`;
        throw new HostError(
          `Path "${normalized.path}" not found in Swarm. To read a CID directly, use ${uri}.`,
          1,
          "PATH_NOT_FOUND",
          "state",
        );
      }
      throw new HostError(
        `Path "${normalized.path}" does not exist.`,
        1,
        "PATH_NOT_FOUND",
        "state",
      );
    }
    return result;
  }

  async function resolveDirectCidBlock(
    context: SwarmContext,
    rootCid: string,
    subpath: string | undefined,
    swarmHint?: string,
  ): Promise<{
    rootCid: string;
    normalized: NormalizedFsPath;
    targetCid: CID;
    bytes: Uint8Array;
  }> {
    const canonicalRoot = CID.parse(rootCid).toV1().toString();
    const normalized = normalizeSwarmFsPath(subpath, {
      allowRoot: true,
      allowTrailingSlash: true,
    });

    let hintAttached = false;
    const attachHintSource = async (): Promise<boolean> => {
      if (hintAttached || !swarmHint || isLocalSwarm(swarmHint)) return false;
      hintAttached = true;
      try {
        const warm = await transport.localHeader(context, swarmHint);
        if (warm && !warm.header.localSourceReady) {
          await transport.lazyPrivateSource(
            context,
            swarmHint,
            warm.account,
            warm.header.config,
          );
          warm.header.localSourceReady = true;
          return true;
        }
      } catch {
        // Best-effort private source attachment; never query Swarm HEAD.
      }
      return false;
    };

    const getBlock = async (cidStr: string): Promise<Uint8Array> => {
      try {
        return await context.store.block.get(cidStr);
      } catch (cause) {
        if (transport.missingContent(cause) && (await attachHintSource())) {
          return context.store.block.get(cidStr);
        }
        throw cause;
      }
    };

    let rootBytes: Uint8Array;
    try {
      rootBytes = await getBlock(canonicalRoot);
    } catch (cause) {
      if (transport.missingContent(cause)) {
        throw new HostError(
          `Content ${canonicalRoot} not found in local Store.`,
          1,
          "NOT_FOUND",
          "state",
        );
      }
      throw cause;
    }

    if (normalized.isRoot) {
      return {
        rootCid: canonicalRoot,
        normalized,
        targetCid: CID.parse(canonicalRoot),
        bytes: rootBytes,
      };
    }

    let resolved: CID | undefined;
    try {
      resolved = await resolveUnixfsPath(
        context.store,
        CID.parse(canonicalRoot),
        normalized.path,
      );
    } catch (cause) {
      if (transport.missingContent(cause)) {
        if (await attachHintSource()) {
          try {
            resolved = await resolveUnixfsPath(
              context.store,
              CID.parse(canonicalRoot),
              normalized.path,
            );
          } catch (retryCause) {
            if (transport.missingContent(retryCause)) {
              throw new HostError(
                `Path "${normalized.path}" not found under ipfs://${canonicalRoot}.`,
                1,
                "NOT_FOUND",
                "state",
              );
            }
            throw retryCause;
          }
        } else {
          throw new HostError(
            `Path "${normalized.path}" not found under ipfs://${canonicalRoot}.`,
            1,
            "NOT_FOUND",
            "state",
          );
        }
      } else {
        throw cause;
      }
    }

    if (!resolved) {
      throw new HostError(
        `Path "${normalized.path}" not found under ipfs://${canonicalRoot}.`,
        1,
        "NOT_FOUND",
        "state",
      );
    }

    const canonicalTarget = resolved.toV1();
    let targetBytes: Uint8Array;
    try {
      targetBytes = await getBlock(canonicalTarget.toString());
    } catch (cause) {
      if (transport.missingContent(cause)) {
        throw new HostError(
          `Path "${normalized.path}" not found under ipfs://${canonicalRoot}.`,
          1,
          "NOT_FOUND",
          "state",
        );
      }
      throw cause;
    }

    return {
      rootCid: canonicalRoot,
      normalized,
      targetCid: canonicalTarget,
      bytes: targetBytes,
    };
  }

  async function statDirectCidPath(
    context: SwarmContext,
    rootCid: string,
    subpath?: string,
    options?: { swarmHint?: string },
  ): Promise<SwarmFsStatResult> {
    const {
      rootCid: canonicalRoot,
      normalized,
      targetCid,
      bytes,
    } = await resolveDirectCidBlock(
      context,
      rootCid,
      subpath,
      options?.swarmHint,
    );
    const info = inspectBlockMetadata(targetCid, bytes);
    return {
      swarm: null,
      headCid: null,
      rootCid: canonicalRoot,
      path: normalized.path,
      cid: targetCid.toString(),
      kind: info.kind,
      size: info.size,
      ...(info.entryCount !== undefined ? { entryCount: info.entryCount } : {}),
      ...(info.isBundle !== undefined ? { isBundle: info.isBundle } : {}),
      virtual: false,
      readOnly: true,
      snapshotVersion: "cid",
      source: "cache",
      verifiedAt: new Date().toISOString(),
    };
  }

  async function listDirectCidPath(
    context: SwarmContext,
    rootCid: string,
    subpath?: string,
    options?: {
      all?: boolean;
      recursive?: boolean;
      maxDepth?: number;
      maxNodes?: number;
      swarmHint?: string;
    },
  ): Promise<SwarmFsListResult> {
    const all = Boolean(options?.all);
    const recursive = Boolean(options?.recursive);
    const {
      rootCid: canonicalRoot,
      normalized,
      targetCid,
      bytes,
    } = await resolveDirectCidBlock(
      context,
      rootCid,
      subpath,
      options?.swarmHint,
    );

    const displayTarget = normalized.isRoot
      ? `ipfs://${canonicalRoot}`
      : `ipfs://${canonicalRoot}/${normalized.path}`;

    if (targetCid.code !== dagPb.code) {
      throw new HostError(
        `Target "${displayTarget}" is not a directory. Use ipab fs stat to inspect it.`,
        1,
        "NOT_A_DIRECTORY",
        "state",
      );
    }
    try {
      decodeUnixfsDirectory(bytes);
    } catch {
      throw new HostError(
        `Target "${displayTarget}" is not a directory. Use ipab fs stat to inspect it.`,
        1,
        "NOT_A_DIRECTORY",
        "state",
      );
    }

    if (!recursive) {
      const links = await listUnixfsDirectoryLinks(context.store, targetCid);
      const sortedNames = [...links.keys()].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const entries: SwarmFsListEntry[] = sortedNames.map((name) => {
        const link = links.get(name)!;
        return {
          name,
          path: normalized.isRoot ? name : `${normalized.path}/${name}`,
          cid: link.cid.toString(),
          size: link.tsize ?? null,
          kind: "unknown",
        };
      });
      return {
        swarm: null,
        headCid: null,
        rootCid: canonicalRoot,
        path: normalized.path,
        cid: targetCid.toString(),
        recursive: false,
        all,
        entries,
        truncated: false,
        skippedSubtrees: 0,
        virtual: false,
        readOnly: true,
        snapshotVersion: "cid",
        source: "cache",
        verifiedAt: new Date().toISOString(),
      };
    }

    const walked = await walkUnixfsTree(context.store, targetCid, {
      ...(normalized.isRoot ? {} : { prefix: normalized.path }),
      ...(options?.maxDepth !== undefined
        ? { maxDepth: options.maxDepth }
        : {}),
      ...(options?.maxNodes !== undefined
        ? { maxNodes: options.maxNodes }
        : {}),
    });
    const entries: SwarmFsListEntry[] = walked.entries.map((entry) => ({
      name: entry.name,
      path: entry.path,
      cid: entry.cid,
      size: entry.size ?? null,
      kind: entry.kind,
    }));
    return {
      swarm: null,
      headCid: null,
      rootCid: canonicalRoot,
      path: normalized.path,
      cid: targetCid.toString(),
      recursive: true,
      all,
      entries,
      truncated: walked.truncated,
      skippedSubtrees: walked.skippedSubtrees,
      virtual: false,
      readOnly: true,
      snapshotVersion: "cid",
      source: "cache",
      verifiedAt: new Date().toISOString(),
    };
  }

  async function listSwarmFsPath(
    context: SwarmContext,
    configUrl: string,
    path?: string,
    options?: {
      all?: boolean;
      recursive?: boolean;
      maxDepth?: number;
      maxNodes?: number;
      mode?: SwarmReadMode;
      forceRefresh?: boolean;
    },
  ): Promise<SwarmFsListResult> {
    const normalized = normalizeSwarmFsPath(path, {
      allowRoot: true,
      allowTrailingSlash: true,
    });
    const all = Boolean(options?.all);
    const recursive = Boolean(options?.recursive);
    const mode = options?.mode ?? "local-first";

    let ctx = await readSwarmFsSnapshot(context, configUrl, {
      mode,
      ...(options?.forceRefresh !== undefined
        ? { forceRefresh: options.forceRefresh }
        : {}),
    });

    const listFromContext = async (
      currentCtx: SwarmFsSnapshotContext,
    ): Promise<SwarmFsListResult | undefined> => {
      if (currentCtx.isV7) {
        const targetCid = await resolveV7PathWithRetry(
          context,
          currentCtx,
          normalized,
        );
        if (!targetCid) return undefined;
        const canonical = targetCid.toV1();

        // Verify target is a UnixFS directory without touching child blocks.
        if (canonical.code !== dagPb.code) {
          throw new HostError(
            `Path "${normalized.path}" is not a directory. Use ipab fs stat to inspect it.`,
            1,
            "NOT_A_DIRECTORY",
            "state",
          );
        }
        const dirBytes = await getBlockWithRetry(
          context,
          currentCtx,
          canonical,
        );
        try {
          decodeUnixfsDirectory(dirBytes);
        } catch {
          throw new HostError(
            `Path "${normalized.path}" is not a directory. Use ipab fs stat to inspect it.`,
            1,
            "NOT_A_DIRECTORY",
            "state",
          );
        }

        const protectedNames = normalized.isRoot
          ? protectedRootNames(currentCtx.snapshot)
          : new Set<string>();

        if (!recursive) {
          const links = await listUnixfsDirectoryLinks(
            context.store,
            canonical,
          );
          const sortedNames = [...links.keys()].sort((a, b) =>
            a < b ? -1 : a > b ? 1 : 0,
          );
          const entries: SwarmFsListEntry[] = [];
          for (const name of sortedNames) {
            const isProtected = normalized.isRoot && protectedNames.has(name);
            if (isProtected && !all) continue;
            const link = links.get(name)!;
            entries.push({
              name,
              path: normalized.isRoot ? name : `${normalized.path}/${name}`,
              cid: link.cid.toString(),
              size: link.tsize ?? null,
              kind: "unknown",
              ...(isProtected ? { protected: true } : {}),
            });
          }
          return {
            swarm: configUrl,
            headCid: currentCtx.header.head.cid,
            rootCid: currentCtx.rootCid,
            path: normalized.path,
            cid: canonical.toString(),
            recursive: false,
            all,
            entries,
            truncated: false,
            skippedSubtrees: 0,
            virtual: false,
            readOnly: false,
            snapshotVersion: "v7",
            source: currentCtx.source,
            verifiedAt: currentCtx.verifiedAt,
          };
        }

        const walked = await walkUnixfsTree(context.store, canonical, {
          skipRootFiles:
            normalized.isRoot && !all ? protectedNames : new Set<string>(),
          ...(normalized.isRoot ? {} : { prefix: normalized.path }),
          ...(options?.maxDepth !== undefined
            ? { maxDepth: options.maxDepth }
            : {}),
          ...(options?.maxNodes !== undefined
            ? { maxNodes: options.maxNodes }
            : {}),
        });
        const entries: SwarmFsListEntry[] = walked.entries.map((entry) => {
          const isProtected =
            normalized.isRoot &&
            !entry.path.includes("/") &&
            protectedNames.has(entry.name);
          return {
            name: entry.name,
            path: entry.path,
            cid: entry.cid,
            size: entry.size ?? null,
            kind: entry.kind,
            ...(isProtected ? { protected: true } : {}),
          };
        });
        return {
          swarm: configUrl,
          headCid: currentCtx.header.head.cid,
          rootCid: currentCtx.rootCid,
          path: normalized.path,
          cid: canonical.toString(),
          recursive: true,
          all,
          entries,
          truncated: walked.truncated,
          skippedSubtrees: walked.skippedSubtrees,
          virtual: false,
          readOnly: false,
          snapshotVersion: "v7",
          source: currentCtx.source,
          verifiedAt: currentCtx.verifiedAt,
        };
      }

      // Legacy v2-v6 read-only virtual view.
      if (normalized.isRoot) {
        const entries: SwarmFsListEntry[] = recursive
          ? Object.entries(currentCtx.snapshot.names)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([name, cid]) => ({
                name: name.split("/").pop()!,
                path: name,
                cid: cid.toV1().toString(),
                size: null,
                kind: "link" as const,
              }))
          : legacyDirectEntries(currentCtx.snapshot.names, normalized)!;
        return {
          swarm: configUrl,
          headCid: currentCtx.header.head.cid,
          rootCid: currentCtx.rootCid,
          path: "",
          cid: currentCtx.rootCid,
          recursive,
          all,
          entries,
          truncated: false,
          skippedSubtrees: 0,
          virtual: true,
          readOnly: true,
          snapshotVersion: "legacy",
          source: currentCtx.source,
          verifiedAt: currentCtx.verifiedAt,
        };
      }

      const needle = `${normalized.path}/`;
      const matching = Object.entries(currentCtx.snapshot.names)
        .filter(([name]) => name.startsWith(needle))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      if (matching.length === 0) {
        if (Object.hasOwn(currentCtx.snapshot.names, normalized.path)) {
          throw new HostError(
            `Path "${normalized.path}" is not a directory. Use ipab fs stat to inspect it.`,
            1,
            "NOT_A_DIRECTORY",
            "state",
          );
        }
        return undefined;
      }

      const entries: SwarmFsListEntry[] = recursive
        ? matching.map(([name, cid]) => ({
            name: name.split("/").pop()!,
            path: name,
            cid: cid.toV1().toString(),
            size: null,
            kind: "link" as const,
          }))
        : legacyDirectEntries(currentCtx.snapshot.names, normalized)!;

      return {
        swarm: configUrl,
        headCid: currentCtx.header.head.cid,
        rootCid: currentCtx.rootCid,
        path: normalized.path,
        cid: null,
        recursive,
        all,
        entries,
        truncated: false,
        skippedSubtrees: 0,
        virtual: true,
        readOnly: true,
        snapshotVersion: "legacy",
        source: currentCtx.source,
        verifiedAt: currentCtx.verifiedAt,
      };
    };

    let result = await listFromContext(ctx);
    if (
      !result &&
      ctx.source === "cache" &&
      !ctx.isLocal &&
      options?.forceRefresh !== false
    ) {
      ctx = await readSwarmFsSnapshot(context, configUrl, {
        mode,
        forceRefresh: true,
      });
      result = await listFromContext(ctx);
    }
    if (!result) {
      const bare = tryExtractBareCidPath(normalized.path);
      if (bare) {
        const uri = `ipfs://${bare.cid}${bare.subpath ? `/${bare.subpath}` : ""}`;
        throw new HostError(
          `Path "${normalized.path}" not found in Swarm. To read a CID directly, use ${uri}.`,
          1,
          "PATH_NOT_FOUND",
          "state",
        );
      }
      throw new HostError(
        `Path "${normalized.path}" does not exist.`,
        1,
        "PATH_NOT_FOUND",
        "state",
      );
    }
    return result;
  }

  async function commitSwarmPaths<TResult = void>(
    context: SwarmContext,
    configUrl: string,
    options: CommitSwarmPathsOptions<TResult>,
  ): Promise<CommitSwarmPathsResult<TResult>> {
    const maxAttempts = options.maxAttempts ?? 8;
    const isLocal = isLocalSwarm(configUrl);
    const head = await transport.pointer(context, configUrl);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      options.signal?.throwIfAborted();
      const currentHead = await head.read();
      const snapshot = await transport.readSnapshot(
        context.store,
        currentHead.root,
        configUrl,
      );
      const isV7 = isV7Snapshot(snapshot);
      if (!isV7 && !options.allowLegacyNames) {
        throw new HostError(
          "Swarm uses legacy state format; ipab fs write/delete operations require a State v7 UnixFS root.",
          1,
          "UNSUPPORTED_SWARM_VERSION",
          "state",
        );
      }

      const planCtx: SwarmFsPlanContext = {
        attempt,
        configUrl,
        head: currentHead,
        snapshot,
        isV7,
        isLocal,
        resolve: (targetPath: string) =>
          resolveSnapshotName(context.store, snapshot, targetPath),
      };

      const planned = await options.plan(planCtx);
      options.signal?.throwIfAborted();
      if (planned.kind === "noop") {
        return {
          swarm: configUrl,
          previousHeadCid: currentHead.cid,
          previousRootCid: currentHead.root,
          headCid: currentHead.cid,
          rootCid: currentHead.root,
          changed: false,
          attempts: attempt + 1,
          createdDirCids: [],
          removedCids: new Map(),
          result: planned.result,
        };
      }

      const defaultSetRoots = [
        ...new Set(
          planned.operations
            .filter(
              (op): op is { op: "set"; path: string; targetCid: CID } =>
                op.op === "set",
            )
            .map((op) => op.targetCid.toV1().toString()),
        ),
      ];

      let nextRoot: string;
      let createdDirCids: string[] = [];
      let removedCids = new Map<string, CID>();

      if (isV7) {
        for (const op of planned.operations) {
          const normalized = normalizeSwarmFsPath(op.path, {
            allowRoot: false,
            allowTrailingSlash: false,
          });
          assertWritableSwarmFsPath(snapshot, normalized);
        }
        const applied = await applyUnixfsMutations(
          context.store,
          CID.parse(snapshot.stateBundle!.cid),
          planned.operations,
          options.writeBlock,
        );
        if (!applied.changed) {
          return {
            swarm: configUrl,
            previousHeadCid: currentHead.cid,
            previousRootCid: currentHead.root,
            headCid: currentHead.cid,
            rootCid: currentHead.root,
            changed: false,
            attempts: attempt + 1,
            createdDirCids: [],
            removedCids: new Map(),
            result: planned.result,
          };
        }
        createdDirCids = applied.createdDirCids;
        removedCids = applied.removedCids;
        nextRoot = applied.newRootCid.toString();

        if (
          isLocal &&
          planned.retainedRecursive !== undefined &&
          context.store.supportsRetention
        ) {
          const retained = [...new Set(planned.retainedRecursive)];
          const owner = `publication:${nextRoot}`;
          if (retained.length) {
            await context.store.retain(
              owner,
              retained,
              options.signal ? { signal: options.signal } : {},
            );
          }
          await context.store.confirmRetained(
            owner,
            retained,
            options.signal ? { signal: options.signal } : {},
          );
        }
        if (!isLocal) {
          const recursiveRoots = [
            ...new Set(planned.recursiveRoots ?? defaultSetRoots),
          ];
          const retainedRecursive = [
            ...new Set(planned.retainedRecursive ?? recursiveRoots),
          ];
          await provideShallowContent(context.store, {
            directBlocks: applied.createdDirCids,
            recursiveRoots,
            retainedDirect: applied.createdDirCids,
            retainedRecursive,
            endpoint: context.node!.api,
            ...(context.fetch ? { fetcher: context.fetch } : {}),
            ...(context.node!.auth
              ? { authorizationToken: context.node!.auth }
              : {}),
            owner: `publication:${nextRoot}`,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          transport.invalidateSwarmHeader(context, configUrl);
        }
      } else {
        let names: Record<string, CID>;
        if (planned.legacyNames) {
          names = planned.legacyNames;
        } else {
          names = { ...snapshot.names };
          for (const op of planned.operations) {
            if (op.op === "set") {
              names[op.path] = op.targetCid.toV1();
            } else {
              if (!Object.hasOwn(names, op.path))
                throw new HostError(`Path does not exist: ${op.path}`);
              removedCids.set(op.path, names[op.path]!.toV1());
              delete names[op.path];
            }
          }
        }
        const recursiveRoots = [
          ...new Set(planned.recursiveRoots ?? defaultSetRoots),
        ];
        const retainedRecursive = [
          ...new Set(planned.retainedRecursive ?? recursiveRoots),
        ];
        nextRoot = await transport.prepareNamesPublication(
          context,
          configUrl,
          snapshot,
          names,
          recursiveRoots,
          retainedRecursive,
        );
      }

      let written: Variable;
      options.signal?.throwIfAborted();
      try {
        written = await transport.writeNamesHead(
          context,
          configUrl,
          head,
          nextRoot,
          currentHead.cid,
        );
      } catch (cause) {
        if (cause instanceof HostError && cause.code === "PIVOT_PIN_FAILED")
          throw cause;
        if (cause instanceof ScopeApiError && cause.status === 412) continue;
        throw new HostError(
          options.messages?.unconfirmed?.(cause, configUrl) ??
            `HEAD update could not be confirmed for ${configUrl}: ${message(cause)}. Inspect HEAD before retrying.`,
          1,
          "HEAD_UNCONFIRMED",
          "publication",
        );
      }

      if (options.refreshAfterCommit !== false) {
        try {
          options.signal?.throwIfAborted();
          await transport.swarmHeader(context, configUrl, true);
          options.signal?.throwIfAborted();
        } catch (cause) {
          throw new HostError(
            options.messages?.pinStale?.(cause, configUrl) ??
              `HEAD updated for ${configUrl}, but local refresh failed: ${message(cause)}.`,
            1,
            "PIN_STALE",
            "publication",
          );
        }
      }

      return {
        swarm: configUrl,
        previousHeadCid: currentHead.cid,
        previousRootCid: currentHead.root,
        headCid: written.cid,
        rootCid: nextRoot,
        changed: true,
        attempts: attempt + 1,
        createdDirCids,
        removedCids,
        result: planned.result,
      };
    }

    throw new HostError(
      options.messages?.headBusy?.(configUrl) ??
        `HEAD is busy for ${configUrl}; retry the operation.`,
      1,
      "OPERATION_FAILED",
      "publication",
    );
  }

  async function setSwarmFsPath(
    context: SwarmContext,
    configUrl: string,
    path: string,
    targetCid: string,
    options?: SetSwarmFsPathOptions,
  ): Promise<SetSwarmFsPathResult> {
    const normalized = normalizeSwarmFsPath(path, {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    const canonicalTarget = exactCid(targetCid);
    const expected =
      options?.expect !== undefined ? exactCid(options.expect) : undefined;
    const replace = Boolean(options?.replace);

    if (expected !== undefined && replace)
      syntax("--expect and --replace are mutually exclusive.");

    try {
      await context.store.block.get(canonicalTarget);
    } catch (cause) {
      if (transport.missingContent(cause)) {
        throw new HostError(
          `Target CID ${canonicalTarget} is not available in the local store. Import or build the content first.`,
          1,
          "CONTENT_NOT_FOUND",
          "state",
        );
      }
      throw cause;
    }

    const committed = await commitSwarmPaths<{ previousCid: string | null }>(
      context,
      configUrl,
      {
        allowLegacyNames: false,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.writeBlock ? { writeBlock: options.writeBlock } : {}),
        refreshAfterCommit: true,
        plan: async (planCtx) => {
          assertWritableSwarmFsPath(planCtx.snapshot, normalized);
          const existing = (await planCtx.resolve(normalized.path))
            ?.toV1()
            .toString();

          if (expected !== undefined) {
            if (existing !== expected) {
              throw new HostError(
                existing
                  ? `Edit conflict for "${normalized.path}": expected ${expected}, found ${existing}.`
                  : `Edit conflict for "${normalized.path}": expected ${expected}, but path does not exist.`,
                3,
                "EDIT_CONFLICT",
                "publication",
              );
            }
            if (existing === canonicalTarget) {
              return { kind: "noop", result: { previousCid: existing } };
            }
          } else if (replace) {
            if (existing === canonicalTarget) {
              return { kind: "noop", result: { previousCid: existing } };
            }
          } else if (existing !== undefined) {
            if (existing === canonicalTarget) {
              return { kind: "noop", result: { previousCid: existing } };
            }
            throw new HostError(
              `Path "${normalized.path}" already exists with CID ${existing}; use --expect ${existing} or --replace.`,
              3,
              "EDIT_CONFLICT",
              "publication",
            );
          }

          return {
            kind: "commit",
            operations: [
              {
                op: "set",
                path: normalized.path,
                targetCid: CID.parse(canonicalTarget),
              },
            ],
            ...(options?.recursiveRoots
              ? {
                  recursiveRoots: [
                    ...new Set([canonicalTarget, ...options.recursiveRoots]),
                  ],
                  retainedRecursive: planCtx.isLocal ? [] : [canonicalTarget],
                }
              : {}),
            result: { previousCid: existing ?? null },
          };
        },
      },
    );

    return {
      swarm: committed.swarm,
      path: normalized.path,
      cid: canonicalTarget,
      previousCid: committed.result.previousCid,
      headCid: committed.headCid,
      previousHeadCid: committed.previousHeadCid,
      rootCid: committed.rootCid,
      previousRootCid: committed.previousRootCid,
      changed: committed.changed,
    };
  }

  async function removeSwarmFsPath(
    context: SwarmContext,
    configUrl: string,
    path: string,
    options?: RemoveSwarmFsPathOptions,
  ): Promise<RemoveSwarmFsPathResult> {
    const normalized = normalizeSwarmFsPath(path, {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    const expected =
      options?.expect !== undefined ? exactCid(options.expect) : undefined;

    const committed = await commitSwarmPaths<{ removedCid: string }>(
      context,
      configUrl,
      {
        allowLegacyNames: false,
        refreshAfterCommit: true,
        plan: async (planCtx) => {
          assertWritableSwarmFsPath(planCtx.snapshot, normalized);
          const existing = (await planCtx.resolve(normalized.path))
            ?.toV1()
            .toString();

          if (!existing) {
            if (expected !== undefined) {
              throw new HostError(
                `Edit conflict for "${normalized.path}": path does not exist.`,
                3,
                "EDIT_CONFLICT",
                "publication",
              );
            }
            throw new HostError(
              `Path "${normalized.path}" does not exist.`,
              1,
              "PATH_NOT_FOUND",
              "state",
            );
          }

          if (expected !== undefined && existing !== expected) {
            throw new HostError(
              `Edit conflict for "${normalized.path}": expected ${expected}, found ${existing}.`,
              3,
              "EDIT_CONFLICT",
              "publication",
            );
          }

          return {
            kind: "commit",
            operations: [{ op: "delete", path: normalized.path }],
            recursiveRoots: [],
            result: { removedCid: existing },
          };
        },
      },
    );

    return {
      swarm: committed.swarm,
      path: normalized.path,
      removedCid: committed.result.removedCid,
      headCid: committed.headCid,
      previousHeadCid: committed.previousHeadCid,
      rootCid: committed.rootCid,
      previousRootCid: committed.previousRootCid,
      changed: committed.changed,
    };
  }

  return {
    readSwarmFsSnapshot,
    statSwarmFsPath,
    listSwarmFsPath,
    statDirectCidPath,
    listDirectCidPath,
    commitSwarmPaths,
    setSwarmFsPath,
    removeSwarmFsPath,
  };
}
