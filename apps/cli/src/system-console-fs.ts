import { openBundle } from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import type { CID } from "multiformats/cid";
import { HostError } from "./host-error.js";
import {
  indexV7UnixfsSwarm,
  queryLocalSearchIndex,
  type SearchFilterKind,
  type SearchIndexMatch,
} from "./search-index.js";
import type { State } from "./state.js";
import { inspectBlockMetadata } from "./swarm-fs-core.js";
import {
  consoleError,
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

const BUNDLE_INTERNAL_HIDDEN_FILES = new Set([
  ".bundle.yaml",
  ".bundle-type.yaml",
]);

function pathBasename(path: string): string {
  if (!path) return "";
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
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
    };
  }

  const meta = inspectBlockMetadata(canonical, bytes);
  if (meta.kind === "directory") {
    if (meta.isBundle) {
      try {
        const bundle = await openBundle(canonical, {
          resolveCid: (targetCid, opts) =>
            store.block.get(targetCid.toV1().toString(), opts),
          shallow: true,
          ...(signal ? { signal } : {}),
        });
        const title = bundle.manifest.title.trim() || null;
        const description = bundle.manifest.description.trim() || null;
        const schemaCid = bundle.schemaKey || null;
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
    if (isInsideBundle && BUNDLE_INTERNAL_HIDDEN_FILES.has(name)) continue;
    filteredLinks.push([name, link.Hash.toV1()]);
  }

  const inspected: ConsoleFsEntry[] = [];
  for (const [name, childCid] of filteredLinks) {
    const childPath = path ? `${path}/${name}` : name;
    inspected.push(
      await inspectConsoleFsEntry(store, name, childPath, childCid, signal),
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
}): Promise<ConsoleFsStatPayload> {
  const { store, fsRootCid, path, skipRootFiles, source, signal } = params;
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
  );
  return { entry, source };
}

function searchMatchToConsoleFsEntry(match: SearchIndexMatch): ConsoleFsEntry {
  return {
    name: pathBasename(match.path),
    path: match.path,
    kind: match.kind,
    cid: match.cid,
    contentLink: `ipfs://${match.cid}`,
    title: match.bundle ? match.bundle.title.trim() || null : null,
    description: match.bundle ? match.bundle.description.trim() || null : null,
    schemaCid: match.bundle?.schemaCid || null,
    size: null,
    entryCount: null,
    available: true,
    unavailableReason: null,
  };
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

  return {
    indexedAt: result.indexedAt,
    total: result.total,
    hasMore: result.hasMore,
    nextOffset: result.nextOffset,
    matches: result.matches.map(searchMatchToConsoleFsEntry),
  };
}

export async function listLegacyConsoleFs(params: {
  readonly store: IpfsStore;
  readonly rootCid: string;
  readonly names: Readonly<Record<string, CID>>;
  readonly path: string;
  readonly limit: number;
  readonly cursor?: string;
  readonly source: ConsoleFsSource;
  readonly signal?: AbortSignal;
}): Promise<ConsoleFsListPayload> {
  const { store, rootCid, names, path, limit, cursor, source, signal } = params;
  const offset = decodeFsLsCursor(cursor);
  const prefix = path ? `${path}/` : "";
  const directLeaves = new Map<string, CID>();
  const virtualDirCounts = new Map<string, number>();

  for (const [name, cid] of Object.entries(names)) {
    if (path && !name.startsWith(prefix)) continue;
    const rest = path ? name.slice(prefix.length) : name;
    if (!rest) continue;
    const slash = rest.indexOf("/");
    if (slash === -1) {
      directLeaves.set(rest, cid);
    } else {
      const seg = rest.slice(0, slash);
      virtualDirCounts.set(seg, (virtualDirCounts.get(seg) ?? 0) + 1);
    }
  }

  if (path && directLeaves.size === 0 && virtualDirCounts.size === 0) {
    if (Object.hasOwn(names, path)) {
      throw consoleError(
        "CONSOLE_INVALID_ARGUMENT",
        `Path "${path}" is not a directory.`,
      );
    }
    throw pathNotFound(path);
  }

  const entries: ConsoleFsEntry[] = [];
  for (const [seg, count] of virtualDirCounts) {
    if (directLeaves.has(seg)) continue;
    entries.push({
      name: seg,
      path: path ? `${path}/${seg}` : seg,
      kind: "dir",
      cid: null,
      contentLink: null,
      title: null,
      description: null,
      schemaCid: null,
      size: null,
      entryCount: count,
      available: true,
      unavailableReason: null,
    });
  }
  for (const [seg, cid] of directLeaves) {
    const childPath = path ? `${path}/${seg}` : seg;
    entries.push(
      await inspectConsoleFsEntry(store, seg, childPath, cid, signal),
    );
  }
  entries.sort(compareConsoleFsEntries);

  const total = entries.length;
  const page = entries.slice(offset, offset + limit);
  const truncated = offset + limit < total;
  const nextCursor = truncated ? encodeFsLsCursor(offset + limit) : null;

  return {
    path,
    cid: path ? null : rootCid,
    parentPath: parentPathOf(path),
    isInsideBundle: false,
    entries: page,
    total,
    truncated,
    nextCursor,
    source,
  };
}

export async function statLegacyConsoleFs(params: {
  readonly store: IpfsStore;
  readonly rootCid: string;
  readonly names: Readonly<Record<string, CID>>;
  readonly path: string;
  readonly source: ConsoleFsSource;
  readonly signal?: AbortSignal;
}): Promise<ConsoleFsStatPayload> {
  const { store, rootCid, names, path, source, signal } = params;
  if (!path) {
    return {
      entry: {
        name: "",
        path: "",
        kind: "dir",
        cid: rootCid,
        contentLink: rootCid ? `ipfs://${rootCid}` : null,
        title: null,
        description: null,
        schemaCid: null,
        size: null,
        entryCount: Object.keys(names).length,
        available: true,
        unavailableReason: null,
      },
      source,
    };
  }

  if (Object.hasOwn(names, path)) {
    const entry = await inspectConsoleFsEntry(
      store,
      pathBasename(path),
      path,
      names[path]!,
      signal,
    );
    return { entry, source };
  }

  const prefix = `${path}/`;
  let childCount = 0;
  for (const name of Object.keys(names)) {
    if (name.startsWith(prefix)) childCount++;
  }
  if (childCount > 0) {
    return {
      entry: {
        name: pathBasename(path),
        path,
        kind: "dir",
        cid: null,
        contentLink: null,
        title: null,
        description: null,
        schemaCid: null,
        size: null,
        entryCount: childCount,
        available: true,
        unavailableReason: null,
      },
      source,
    };
  }

  throw pathNotFound(path);
}

export async function searchLegacyConsoleFs(params: {
  readonly store: IpfsStore;
  readonly names: Readonly<Record<string, CID>>;
  readonly verifiedAt: string | null;
  readonly q: string;
  readonly kind: SearchFilterKind;
  readonly limit: number;
  readonly offset: number;
  readonly signal?: AbortSignal;
}): Promise<ConsoleFsSearchPayload> {
  const { store, names, verifiedAt, q, kind, limit, offset, signal } = params;
  const qLower = q.toLowerCase();
  const candidates = Object.entries(names)
    .filter(([name]) => name.toLowerCase().includes(qLower))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const inspected: ConsoleFsEntry[] = [];
  for (const [name, cid] of candidates) {
    const entry = await inspectConsoleFsEntry(
      store,
      pathBasename(name),
      name,
      cid,
      signal,
    );
    if (kind !== "all" && entry.kind !== kind) continue;
    inspected.push(entry);
  }

  const total = inspected.length;
  const page = inspected.slice(offset, offset + limit);
  const hasMore = offset + page.length < total;
  return {
    indexedAt: verifiedAt,
    total,
    hasMore,
    nextOffset: hasMore ? offset + page.length : null,
    matches: page,
  };
}
