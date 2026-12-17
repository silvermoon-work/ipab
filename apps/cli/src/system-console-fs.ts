import {
  encodeSchema,
  readBundleCardPreview,
  type BundleCardPreview,
} from "@ipab/bundle";
import { artifactType } from "@ipab/bundle/swarm-state/contract";
import type { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import {
  buildPreviewSnapshotUrl,
  buildPreviewThumbnailUrl,
  type BundleCardPreviewCache,
  type PreviewThumbnailRegistry,
} from "./daemon-preview-assets.js";
import { HostError } from "./host-error.js";
import {
  indexV7UnixfsSwarm,
  queryLocalSearchIndex,
  type SearchFilterKind,
  type SearchIndexMatch,
} from "./search-index.js";
import type { State } from "./state.js";
import { inspectBlockMetadata } from "./swarm-fs-core.js";
import { artifactValue } from "./swarm.js";
import {
  consoleError,
  type ConsoleCardPreview,
  type ConsoleFsEntry,
  type ConsoleFsListPayload,
  type ConsoleFsSearchPayload,
  type ConsoleFsSource,
  type ConsoleFsStatPayload,
} from "./system-console.js";
import {
  decodeUnixfsDirectory,
  resolveUnixfsPath,
  type DecodedUnixfsDirectory,
} from "./unixfs-tree.js";

export interface ConsoleFsPreviewContext {
  readonly previewCache?: BundleCardPreviewCache;
  readonly previewRegistry?: PreviewThumbnailRegistry;
  readonly scopeId?: string;
  readonly baseOrigin?: string;
}

function formatConsoleCardPreview(
  preview: BundleCardPreview,
  previewContext?: ConsoleFsPreviewContext,
): ConsoleCardPreview {
  if (
    (preview.thumbnail !== null || preview.snapshots.length > 0) &&
    previewContext?.previewRegistry &&
    previewContext.scopeId
  ) {
    previewContext.previewRegistry.authorize(
      previewContext.scopeId,
      preview.cid,
    );
  }
  let thumbnail: ConsoleCardPreview["thumbnail"] = null;
  if (preview.thumbnail !== null) {
    thumbnail = {
      mimeType: preview.thumbnail.mimeType,
      bytes: preview.thumbnail.bytes,
      alt: preview.thumbnail.alt,
      width: preview.thumbnail.width,
      height: preview.thumbnail.height,
      url: buildPreviewThumbnailUrl(previewContext?.baseOrigin, preview.cid),
    };
  }
  const snapshots = preview.snapshots.map((snapshot) => ({
    id: snapshot.id,
    title: snapshot.title,
    alt: snapshot.alt,
    width: snapshot.width,
    height: snapshot.height,
    mimeType: snapshot.mimeType,
    url: buildPreviewSnapshotUrl(
      preview.cid,
      snapshot.id,
      previewContext?.baseOrigin,
    ),
  }));
  return {
    title: preview.title,
    description: preview.description,
    layout: preview.layout,
    thumbnail,
    snapshots,
    source: preview.source,
    degradedReason: preview.degradedReason,
  };
}

async function readCardPreviewWithContext(
  store: IpfsStore,
  canonicalCid: CID,
  signal: AbortSignal | undefined,
  previewContext?: ConsoleFsPreviewContext,
): Promise<BundleCardPreview> {
  const options = {
    resolveCid: (targetCid: CID, opts: { signal?: AbortSignal }) =>
      store.block.get(targetCid.toV1().toString(), opts),
    ...(signal ? { signal } : {}),
  };
  if (previewContext?.previewCache) {
    return previewContext.previewCache.getOrRead(canonicalCid, options);
  }
  return readBundleCardPreview(canonicalCid, options);
}

function pathBasename(path: string): string {
  if (!path) return "";
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

async function readConsoleBundlePreview(
  store: IpfsStore,
  cid: CID,
  name: string,
  signal: AbortSignal | undefined,
  previewContext?: ConsoleFsPreviewContext,
): Promise<BundleCardPreview> {
  const preview = await readCardPreviewWithContext(
    store,
    cid,
    signal,
    previewContext,
  );
  if (preview.schemaCid !== (await encodeSchema(artifactType)).cid.toString())
    return preview;

  const valueCid = await artifactValue(store, cid.toString());
  signal?.throwIfAborted();
  const contentPreview = await readCardPreviewWithContext(
    store,
    CID.parse(valueCid),
    signal,
    previewContext,
  );
  return {
    ...contentPreview,
    title: contentPreview.title.trim() || name,
  };
}

function parentPathOf(path: string): string | null {
  if (!path) return null;
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function compareConsoleFsEntries(a: ConsoleFsEntry, b: ConsoleFsEntry): number {
  const rank = (kind: ConsoleFsEntry["kind"]) =>
    kind === "dir" || kind === "bundle" ? 0 : 1;
  const diff = rank(a.kind) - rank(b.kind);
  if (diff !== 0) return diff;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function encodeFsLsCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

function decodeFsLsCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).offset === "number"
    ) {
      const offset = (parsed as Record<string, unknown>).offset as number;
      if (Number.isSafeInteger(offset) && offset >= 0) {
        return offset;
      }
    }
  } catch {
    // Fall through to invalid argument error.
  }
  throw consoleError(
    "CONSOLE_INVALID_ARGUMENT",
    "Malformed fsLs pagination cursor.",
  );
}

function pathNotFound(path: string): HostError {
  return new HostError(
    `Path "${path}" does not exist.`,
    1,
    "PATH_NOT_FOUND",
    "execution",
  );
}

export async function inspectConsoleFsEntry(
  store: IpfsStore,
  name: string,
  path: string,
  cid: CID,
  signal?: AbortSignal,
  previewContext?: ConsoleFsPreviewContext,
): Promise<ConsoleFsEntry> {
  signal?.throwIfAborted();
  const canonical = cid.toV1();
  const cidStr = canonical.toString();
  const contentLink = `ipfs://${cidStr}`;
  const req = signal ? { signal } : undefined;

  let bytes: Uint8Array;
  try {
    bytes = await store.block.get(cidStr, req);
  } catch {
    signal?.throwIfAborted();
    return {
      name,
      path,
      kind: "unknown",
      cid: cidStr,
      contentLink,
      title: null,
      description: null,
      schemaCid: null,
      size: null,
      entryCount: null,
      available: false,
      unavailableReason: "本地缓存缺少该内容块，当前无法读取详情。",
      cardPreview: null,
    };
  }

  const meta = inspectBlockMetadata(canonical, bytes);
  if (meta.kind === "directory") {
    if (meta.isBundle) {
      try {
        const preview = await readConsoleBundlePreview(
          store,
          canonical,
          name,
          signal,
          previewContext,
        );
        const title = preview.title.trim() || null;
        const description = preview.description.trim() || null;
        const schemaCid = preview.schemaCid || null;
        return {
          name,
          path,
          kind: "bundle",
          cid: cidStr,
          contentLink,
          title,
          description,
          schemaCid,
          size: null,
          entryCount: meta.entryCount ?? null,
          available: true,
          unavailableReason: null,
          cardPreview: formatConsoleCardPreview(preview, previewContext),
        };
      } catch {
        signal?.throwIfAborted();
        return {
          name,
          path,
          kind: "bundle",
          cid: cidStr,
          contentLink,
          title: null,
          description: null,
          schemaCid: null,
          size: null,
          entryCount: meta.entryCount ?? null,
          available: false,
          unavailableReason: "无法读取 Bundle 清单或元数据块，当前内容不可用。",
          cardPreview: null,
        };
      }
    }
    return {
      name,
      path,
      kind: "dir",
      cid: cidStr,
      contentLink,
      title: null,
      description: null,
      schemaCid: null,
      size: null,
      entryCount: meta.entryCount ?? null,
      available: true,
      unavailableReason: null,
      cardPreview: null,
    };
  }

  return {
    name,
    path,
    kind: "file",
    cid: cidStr,
    contentLink,
    title: null,
    description: null,
    schemaCid: null,
    size: meta.fileSize ?? meta.size,
    entryCount: null,
    available: true,
    unavailableReason: null,
    cardPreview: null,
  };
}

export async function listV7ConsoleFs(params: {
  readonly store: IpfsStore;
  readonly fsRootCid: CID;
  readonly path: string;
  readonly limit: number;
  readonly cursor?: string;
  readonly skipRootFiles: ReadonlySet<string>;
  readonly source: ConsoleFsSource;
  readonly signal?: AbortSignal;
  readonly previewContext?: ConsoleFsPreviewContext;
}): Promise<ConsoleFsListPayload> {
  const {
    store,
    fsRootCid,
    path,
    limit,
    cursor,
    skipRootFiles,
    source,
    signal,
    previewContext,
  } = params;
  const offset = decodeFsLsCursor(cursor);
  const req = signal ? { signal } : undefined;

  let currentCid = fsRootCid.toV1();
  let currentBytes: Uint8Array;
  try {
    currentBytes = await store.block.get(currentCid.toString(), req);
  } catch (error) {
    signal?.throwIfAborted();
    throw consoleError(
      "CONSOLE_UNAVAILABLE",
      `Failed to read Swarm root directory: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let currentDir: DecodedUnixfsDirectory;
  try {
    currentDir = decodeUnixfsDirectory(currentBytes);
  } catch {
    throw consoleError(
      "CONSOLE_UNAVAILABLE",
      "Swarm root CID is not a valid UnixFS directory.",
    );
  }

  let isInsideBundle = false;
  if (path) {
    const segments = path.split("/");
    for (let i = 0; i < segments.length; i++) {
      signal?.throwIfAborted();
      const seg = segments[i]!;
      const link = currentDir.links.get(seg);
      if (!link) {
        throw pathNotFound(path);
      }
      currentCid = link.Hash.toV1();
      let segBytes: Uint8Array;
      try {
        segBytes = await store.block.get(currentCid.toString(), req);
      } catch (error) {
        signal?.throwIfAborted();
        throw consoleError(
          "CONSOLE_UNAVAILABLE",
          `Failed to read directory block at "${segments.slice(0, i + 1).join("/")}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        currentDir = decodeUnixfsDirectory(segBytes);
      } catch {
        if (i === segments.length - 1) {
          throw consoleError(
            "CONSOLE_INVALID_ARGUMENT",
            `Path "${path}" is not a directory.`,
          );
        }
        throw pathNotFound(path);
      }
      if (currentDir.links.has(".bundle.yaml")) {
        isInsideBundle = true;
      }
    }
  }

  const isRoot = path === "";
  const filteredLinks: Array<[string, CID]> = [];
  for (const [name, link] of currentDir.links) {
    if (isRoot && skipRootFiles.has(name)) continue;
    filteredLinks.push([name, link.Hash.toV1()]);
  }

  const inspected: ConsoleFsEntry[] = [];
  for (const [name, childCid] of filteredLinks) {
    const childPath = path ? `${path}/${name}` : name;
    inspected.push(
      await inspectConsoleFsEntry(
        store,
        name,
        childPath,
        childCid,
        signal,
        previewContext,
      ),
    );
  }
  inspected.sort(compareConsoleFsEntries);

  const total = inspected.length;
  const page = inspected.slice(offset, offset + limit);
  const truncated = offset + limit < total;
  const nextCursor = truncated ? encodeFsLsCursor(offset + limit) : null;

  return {
    path,
    cid: currentCid.toString(),
    parentPath: parentPathOf(path),
    isInsideBundle,
    entries: page,
    total,
    truncated,
    nextCursor,
    source,
  };
}

export async function statV7ConsoleFs(params: {
  readonly store: IpfsStore;
  readonly fsRootCid: CID;
  readonly path: string;
  readonly skipRootFiles: ReadonlySet<string>;
  readonly source: ConsoleFsSource;
  readonly signal?: AbortSignal;
  readonly previewContext?: ConsoleFsPreviewContext;
}): Promise<ConsoleFsStatPayload> {
  const {
    store,
    fsRootCid,
    path,
    skipRootFiles,
    source,
    signal,
    previewContext,
  } = params;
  signal?.throwIfAborted();
  const rootCanonical = fsRootCid.toV1();

  if (!path) {
    const cidStr = rootCanonical.toString();
    const contentLink = `ipfs://${cidStr}`;
    try {
      const bytes = await store.block.get(
        cidStr,
        signal ? { signal } : undefined,
      );
      const dir = decodeUnixfsDirectory(bytes);
      let visibleCount = 0;
      for (const name of dir.links.keys()) {
        if (!skipRootFiles.has(name)) visibleCount++;
      }
      return {
        entry: {
          name: "",
          path: "",
          kind: "dir",
          cid: cidStr,
          contentLink,
          title: null,
          description: null,
          schemaCid: null,
          size: null,
          entryCount: visibleCount,
          available: true,
          unavailableReason: null,
          cardPreview: null,
        },
        source,
      };
    } catch {
      signal?.throwIfAborted();
      return {
        entry: {
          name: "",
          path: "",
          kind: "dir",
          cid: cidStr,
          contentLink,
          title: null,
          description: null,
          schemaCid: null,
          size: null,
          entryCount: null,
          available: false,
          unavailableReason: "本地缓存缺少根目录内容块，当前无法读取详情。",
          cardPreview: null,
        },
        source,
      };
    }
  }

  let targetCid: CID | undefined;
  try {
    targetCid = await resolveUnixfsPath(store, rootCanonical, path);
  } catch (error) {
    signal?.throwIfAborted();
    throw consoleError(
      "CONSOLE_UNAVAILABLE",
      `Failed to resolve path "${path}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!targetCid) {
    throw pathNotFound(path);
  }

  const entry = await inspectConsoleFsEntry(
    store,
    pathBasename(path),
    path,
    targetCid,
    signal,
    previewContext,
  );
  return { entry, source };
}

async function searchMatchToConsoleFsEntry(
  store: IpfsStore,
  match: SearchIndexMatch,
  signal: AbortSignal | undefined,
  previewContext?: ConsoleFsPreviewContext,
): Promise<ConsoleFsEntry> {
  const title = match.bundle ? match.bundle.title.trim() || null : null;
  const description = match.bundle
    ? match.bundle.description.trim() || null
    : null;
  const schemaCid = match.bundle?.schemaCid || null;

  if (match.kind === "bundle" && match.cid) {
    return inspectConsoleFsEntry(
      store,
      pathBasename(match.path),
      match.path,
      CID.parse(match.cid),
      signal,
      previewContext,
    );
  }

  return {
    name: pathBasename(match.path),
    path: match.path,
    kind: match.kind,
    cid: match.cid,
    contentLink: `ipfs://${match.cid}`,
    title,
    description,
    schemaCid,
    size: null,
    entryCount: null,
    available: true,
    unavailableReason: null,
    cardPreview: null,
  };
}

const SEARCH_PREVIEW_CONCURRENCY = 6;

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const current = nextIndex++;
        if (current >= items.length) return;
        results[current] = await fn(items[current]!, current);
      }
    }),
  );
  return results;
}

export async function searchV7ConsoleFs(params: {
  readonly state: State;
  readonly store: IpfsStore;
  readonly indexKey: string;
  readonly fsRootCid: CID;
  readonly skipRootFiles: ReadonlySet<string>;
  readonly q: string;
  readonly kind: SearchFilterKind;
  readonly limit: number;
  readonly offset: number;
  readonly signal?: AbortSignal;
  readonly previewContext?: ConsoleFsPreviewContext;
  readonly prefetchBlocks?: (
    cids: readonly (string | CID)[],
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
}): Promise<ConsoleFsSearchPayload> {
  const {
    state,
    store,
    indexKey,
    fsRootCid,
    skipRootFiles,
    q,
    kind,
    limit,
    offset,
    signal,
    previewContext,
    prefetchBlocks,
  } = params;
  try {
    await indexV7UnixfsSwarm(
      state,
      store,
      indexKey,
      fsRootCid.toV1().toString(),
      {
        skipRootFiles,
        ...(signal ? { signal } : {}),
        ...(prefetchBlocks ? { prefetchBlocks } : {}),
      },
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw consoleError(
      "CONSOLE_UNAVAILABLE",
      `Failed to build search index: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result = queryLocalSearchIndex(state, indexKey, {
    q,
    kind,
    limit,
    offset,
  });
  if (!result) {
    throw consoleError("CONSOLE_UNAVAILABLE", "Search index is unavailable.");
  }

  if (prefetchBlocks) {
    const bundleCids = result.matches
      .filter((m) => m.kind === "bundle" && m.cid)
      .map((m) => m.cid);
    if (bundleCids.length > 0) {
      await prefetchBlocks(bundleCids, signal ? { signal } : undefined).catch(
        () => {},
      );
    }
  }

  const matches = await mapBounded(
    result.matches,
    SEARCH_PREVIEW_CONCURRENCY,
    (match) =>
      searchMatchToConsoleFsEntry(store, match, signal, previewContext),
  );

  return {
    indexedAt: result.indexedAt,
    total: result.total,
    hasMore: result.hasMore,
    nextOffset: result.nextOffset,
    matches,
  };
}
