import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { openBundle } from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import { HostError, object } from "./errors.js";
import {
  decodeUnixfsDirectory,
  type DecodedUnixfsDirectory,
} from "./unixfs-tree.js";
import type {
  SearchEntryKind,
  SearchFilterKind,
  SearchIndexMatch,
  SearchIndexRow,
  State,
} from "./state.js";

export type {
  SearchEntryKind,
  SearchFilterKind,
  SearchIndexMatch,
} from "./state.js";

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
export const MAX_SEARCH_OFFSET = 1_000_000;

/** Canonical search index key for a Remote Hub Swarm, shared by CLI, MCP, and System Console. */
export function hubSearchIndexKey(entry: {
  readonly url: string;
  readonly owner: string;
  readonly swarmId?: string | null;
}): string {
  return `hub:${entry.url}:${entry.owner}:${entry.swarmId ?? "pending"}`;
}

/** Prefix matching all search index keys belonging to a Hub Swarm (for cascade cleanup on removal). */
export function hubSearchIndexPrefix(entry: {
  readonly url: string;
  readonly owner: string;
}): string {
  return `hub:${entry.url}:${entry.owner}:`;
}

export interface SearchQueryParams {
  q: string;
  prefix?: string;
  kind?: SearchFilterKind;
  schemaCid?: string;
  limit?: number;
  offset?: number;
}

export interface ValidatedSearchParams {
  q: string;
  prefix?: string;
  kind: SearchFilterKind;
  schemaCid?: string;
  limit: number;
  offset: number;
}

export interface SearchApiResponse {
  v: 1;
  headCid: string;
  indexedAt: string;
  query: string;
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
  matches: SearchIndexMatch[];
}

export interface IndexSwarmResult {
  headCid: string;
  indexedAt: string;
  changed: boolean;
  visitedDirs: number;
  skippedSubtrees: number;
  upserted: number;
  deletedSubtrees: number;
}

function hasControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function validateSearchQuery(q: string): string {
  if (!q || q.length > 256 || hasControlChars(q))
    throw new HostError(
      "Search query must be 1..256 characters without controls.",
    );
  return q;
}

export function validateSearchPrefix(prefix: string): string {
  if (!prefix || prefix.length > 1024 || hasControlChars(prefix))
    throw new HostError(
      "Search prefix must be 1..1024 characters without controls.",
    );
  const segments = prefix.split("/");
  if (
    segments.some((segment) => !segment || segment === "." || segment === "..")
  )
    throw new HostError(
      `Invalid search prefix "${prefix}": expected a canonical relative path.`,
    );
  return prefix;
}

export function validateSearchKind(kind: string): SearchFilterKind {
  if (kind !== "all" && kind !== "bundle" && kind !== "dir" && kind !== "file")
    throw new HostError(
      `Invalid search kind "${kind}": expected one of all, bundle, dir, file.`,
    );
  return kind;
}

export function validateSearchSchemaCid(value: string): string {
  try {
    return CID.parse(value).toV1().toString();
  } catch {
    throw new HostError(`Invalid schemaCid "${value}": expected a valid CID.`);
  }
}

function parseIntegerParam(
  name: string,
  value: string | number,
  min: number,
  max: number,
): number {
  const num =
    typeof value === "number"
      ? value
      : /^\d+$/.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(num) || num < min || num > max)
    throw new HostError(
      `Invalid ${name}: expected an integer between ${min} and ${max}.`,
    );
  return num;
}

export function validateSearchParams(raw: {
  q?: string | null;
  prefix?: string | null;
  kind?: string | null;
  schemaCid?: string | null;
  limit?: string | number | null;
  offset?: string | number | null;
}): ValidatedSearchParams {
  if (typeof raw.q !== "string")
    throw new HostError(
      "Search query must be 1..256 characters without controls.",
    );
  const q = validateSearchQuery(raw.q);
  const prefix =
    raw.prefix !== undefined && raw.prefix !== null && raw.prefix !== ""
      ? validateSearchPrefix(raw.prefix)
      : undefined;
  const kind =
    raw.kind !== undefined && raw.kind !== null && raw.kind !== ""
      ? validateSearchKind(raw.kind)
      : "all";
  const schemaCid =
    raw.schemaCid !== undefined &&
    raw.schemaCid !== null &&
    raw.schemaCid !== ""
      ? validateSearchSchemaCid(raw.schemaCid)
      : undefined;
  const limit =
    raw.limit !== undefined && raw.limit !== null && raw.limit !== ""
      ? parseIntegerParam("limit", raw.limit, 1, MAX_SEARCH_LIMIT)
      : DEFAULT_SEARCH_LIMIT;
  const offset =
    raw.offset !== undefined && raw.offset !== null && raw.offset !== ""
      ? parseIntegerParam("offset", raw.offset, 0, MAX_SEARCH_OFFSET)
      : 0;
  return {
    q,
    ...(prefix !== undefined ? { prefix } : {}),
    kind,
    ...(schemaCid !== undefined ? { schemaCid } : {}),
    limit,
    offset,
  };
}

export function parseSearchApiResponse(value: unknown): SearchApiResponse {
  const data = object(value, "Pivot search response");
  if ("partial" in data)
    throw new HostError(
      "Invalid Pivot search response: unexpected partial field.",
    );
  if (data.v !== 1)
    throw new HostError("Unsupported Pivot search response version.");
  if (typeof data.headCid !== "string")
    throw new HostError("Invalid Pivot search response: missing headCid.");
  let headCid: string;
  try {
    headCid = CID.parse(data.headCid).toV1().toString();
  } catch {
    throw new HostError("Invalid Pivot search response: malformed headCid.");
  }
  if (typeof data.indexedAt !== "string" || !data.indexedAt)
    throw new HostError("Invalid Pivot search response: missing indexedAt.");
  if (typeof data.query !== "string")
    throw new HostError("Invalid Pivot search response: missing query.");
  if (
    typeof data.offset !== "number" ||
    !Number.isSafeInteger(data.offset) ||
    data.offset < 0
  )
    throw new HostError("Invalid Pivot search response: invalid offset.");
  if (
    typeof data.limit !== "number" ||
    !Number.isSafeInteger(data.limit) ||
    data.limit < 1 ||
    data.limit > MAX_SEARCH_LIMIT
  )
    throw new HostError("Invalid Pivot search response: invalid limit.");
  if (
    typeof data.total !== "number" ||
    !Number.isSafeInteger(data.total) ||
    data.total < 0
  )
    throw new HostError("Invalid Pivot search response: invalid total.");
  if (typeof data.hasMore !== "boolean")
    throw new HostError("Invalid Pivot search response: invalid hasMore.");
  if (
    data.nextOffset !== null &&
    (typeof data.nextOffset !== "number" ||
      !Number.isSafeInteger(data.nextOffset) ||
      data.nextOffset < 0)
  )
    throw new HostError("Invalid Pivot search response: invalid nextOffset.");
  if (!Array.isArray(data.matches) || data.matches.length > MAX_SEARCH_LIMIT)
    throw new HostError("Invalid Pivot search response: invalid matches.");
  const matches: SearchIndexMatch[] = data.matches.map((entry: unknown) => {
    const item = object(entry, "Pivot search match");
    if (
      typeof item.path !== "string" ||
      !item.path ||
      typeof item.cid !== "string"
    )
      throw new HostError("Invalid Pivot search match entry.");
    let cid: string;
    try {
      cid = CID.parse(item.cid).toV1().toString();
    } catch {
      throw new HostError("Invalid Pivot search match CID.");
    }
    if (item.kind !== "bundle" && item.kind !== "dir" && item.kind !== "file")
      throw new HostError("Invalid Pivot search match kind.");
    const kind: SearchEntryKind = item.kind;
    const match: SearchIndexMatch = { path: item.path, cid, kind };
    if (item.bundle !== undefined) {
      if (kind !== "bundle")
        throw new HostError(
          "Invalid Pivot search match: bundle metadata on non-bundle entry.",
        );
      const meta = object(item.bundle, "Pivot search bundle metadata");
      if (
        typeof meta.title !== "string" ||
        typeof meta.description !== "string" ||
        typeof meta.schemaCid !== "string"
      )
        throw new HostError("Invalid Pivot search bundle metadata.");
      let schemaCid: string;
      try {
        schemaCid = CID.parse(meta.schemaCid).toV1().toString();
      } catch {
        throw new HostError("Invalid Pivot search bundle schemaCid.");
      }
      match.bundle = {
        title: meta.title,
        description: meta.description,
        schemaCid,
      };
    }
    return match;
  });
  return {
    v: 1,
    headCid,
    indexedAt: data.indexedAt,
    query: data.query,
    offset: data.offset,
    limit: data.limit,
    total: data.total,
    hasMore: data.hasMore,
    nextOffset: data.nextOffset,
    matches,
  };
}

export function queryLocalSearchIndex(
  state: State,
  configUrl: string,
  params: SearchQueryParams,
): SearchApiResponse | null {
  const validated = validateSearchParams(params);
  const result = state.querySearchIndex(configUrl, validated);
  if (!result) return null;
  const hasMore = validated.offset + result.matches.length < result.total;
  return {
    v: 1,
    headCid: result.headCid,
    indexedAt: result.indexedAt,
    query: validated.q,
    offset: validated.offset,
    limit: validated.limit,
    total: result.total,
    hasMore,
    nextOffset: hasMore ? validated.offset + result.matches.length : null,
    matches: result.matches,
  };
}

export async function indexV7UnixfsSwarm(
  state: State,
  store: IpfsStore,
  configUrl: string,
  headCid: string,
  options: {
    skipRootFiles?: ReadonlySet<string>;
    maxDepth?: number;
    signal?: AbortSignal;
    now?: () => string;
    prefetchBlocks?: (
      cids: readonly (string | CID)[],
      options?: { signal?: AbortSignal },
    ) => Promise<unknown>;
  } = {},
): Promise<IndexSwarmResult> {
  const newRoot = CID.parse(headCid).toV1();
  if (newRoot.code !== dagPb.code)
    throw new HostError(
      "Expected a UnixFS dag-pb Swarm root CID for indexing.",
    );
  const canonicalHead = newRoot.toString();
  const previous = state.searchIndexState(configUrl);
  if (previous?.headCid === canonicalHead) {
    return {
      headCid: canonicalHead,
      indexedAt: previous.indexedAt,
      changed: false,
      visitedDirs: 0,
      skippedSubtrees: 0,
      upserted: 0,
      deletedSubtrees: 0,
    };
  }

  const skipRoot = options.skipRootFiles ?? new Set<string>();
  const maxDepth = options.maxDepth ?? 64;
  const signal = options.signal;
  const request = signal ? { signal } : {};

  let oldRoot: CID | null = null;
  let fullReset = false;
  if (previous) {
    try {
      const parsedOld = CID.parse(previous.headCid).toV1();
      if (parsedOld.code === dagPb.code) {
        const oldBytes = await store.block.get(parsedOld.toString(), request);
        decodeUnixfsDirectory(oldBytes);
        oldRoot = parsedOld;
      } else {
        fullReset = true;
      }
    } catch {
      signal?.throwIfAborted();
      fullReset = true;
    }
  } else {
    fullReset = true;
  }

  const upserts: SearchIndexRow[] = [];
  const deleteSubtrees: string[] = [];
  const deleteChildrenOnly: string[] = [];
  let visitedDirs = 0;
  let skippedSubtrees = 0;

  const filterLinks = (
    dir: DecodedUnixfsDirectory,
    isRoot: boolean,
    isBundleDir: boolean,
  ): Map<string, dagPb.PBLink> => {
    const out = new Map<string, dagPb.PBLink>();
    for (const [name, link] of dir.links) {
      if (isRoot && skipRoot.has(name)) continue;
      if (
        isBundleDir &&
        (name === ".bundle.yaml" || name === ".bundle-type.yaml")
      )
        continue;
      out.set(name, link);
    }
    return out;
  };

  const diffDirectory = async (
    oldDirCid: CID | null,
    newDirCid: CID,
    currentPath: string,
    depth: number,
    prefetchedNewBytes?: Uint8Array,
  ): Promise<void> => {
    signal?.throwIfAborted();
    if (depth > maxDepth)
      throw new HostError(
        `UnixFS tree exceeded maximum indexing depth (${maxDepth}) at "${currentPath}".`,
      );
    if (oldDirCid && oldDirCid.equals(newDirCid)) {
      skippedSubtrees++;
      return;
    }
    visitedDirs++;
    const newBytes =
      prefetchedNewBytes ??
      (await store.block.get(newDirCid.toString(), request));
    const newDir = decodeUnixfsDirectory(newBytes);

    let oldDir: DecodedUnixfsDirectory | null = null;
    if (oldDirCid && oldDirCid.code === dagPb.code) {
      try {
        const oldBytes = await store.block.get(oldDirCid.toString(), request);
        oldDir = decodeUnixfsDirectory(oldBytes);
      } catch {
        signal?.throwIfAborted();
        oldDir = null;
        if (currentPath) deleteSubtrees.push(currentPath);
      }
    } else if (oldDirCid && currentPath) {
      // Previously a file or non-directory; clean any stale rows under currentPath.
      deleteSubtrees.push(currentPath);
    }

    const isRoot = currentPath === "";
    let isBundleDir = false;
    if (!isRoot) {
      if (newDir.links.has(".bundle.yaml")) {
        if (options.prefetchBlocks) {
          const metaCids: CID[] = [];
          const manifestLink = newDir.links.get(".bundle.yaml");
          if (manifestLink) metaCids.push(manifestLink.Hash.toV1());
          const typeLink = newDir.links.get(".bundle-type.yaml");
          if (typeLink) metaCids.push(typeLink.Hash.toV1());
          if (metaCids.length > 0) {
            await options.prefetchBlocks(metaCids, request).catch(() => {});
          }
        }
        try {
          const bundle = await openBundle(newDirCid, {
            resolveCid: (cid, opts) =>
              store.block.get(cid.toV1().toString(), opts),
            shallow: true,
            ...(signal ? { signal } : {}),
          });
          isBundleDir = true;
          upserts.push({
            path: currentPath,
            cid: newDirCid.toString(),
            kind: "bundle",
            title: bundle.manifest.title,
            description: bundle.manifest.description,
            schemaCid: bundle.schemaKey,
          });
        } catch {
          signal?.throwIfAborted();
          upserts.push({
            path: currentPath,
            cid: newDirCid.toString(),
            kind: "dir",
            title: null,
            description: null,
            schemaCid: null,
          });
        }
      } else {
        upserts.push({
          path: currentPath,
          cid: newDirCid.toString(),
          kind: "dir",
          title: null,
          description: null,
          schemaCid: null,
        });
      }
    }

    const newLinks = filterLinks(newDir, isRoot, isBundleDir);
    const oldLinks = oldDir
      ? filterLinks(oldDir, isRoot, !isRoot && oldDir.links.has(".bundle.yaml"))
      : null;

    if (oldLinks) {
      for (const name of oldLinks.keys()) {
        if (!newLinks.has(name)) {
          const removedPath = currentPath ? `${currentPath}/${name}` : name;
          deleteSubtrees.push(removedPath);
        }
      }
    }

    const sortedNames = [...newLinks.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    if (options.prefetchBlocks) {
      const childPrefetchCids: CID[] = [];
      for (const name of sortedNames) {
        const newChildCid = newLinks.get(name)!.Hash.toV1();
        const oldChildCid = oldLinks?.get(name)?.Hash.toV1() ?? null;
        if (oldChildCid && oldChildCid.equals(newChildCid)) continue;
        if (newChildCid.code === dagPb.code) {
          childPrefetchCids.push(newChildCid);
        }
      }
      if (childPrefetchCids.length > 0) {
        await options
          .prefetchBlocks(childPrefetchCids, request)
          .catch(() => {});
      }
    }

    for (const name of sortedNames) {
      signal?.throwIfAborted();
      const newChildCid = newLinks.get(name)!.Hash.toV1();
      const oldChildCid = oldLinks?.get(name)?.Hash.toV1() ?? null;
      const childPath = currentPath ? `${currentPath}/${name}` : name;

      if (oldChildCid && oldChildCid.equals(newChildCid)) {
        skippedSubtrees++;
        continue;
      }

      if (newChildCid.code !== dagPb.code) {
        if (oldChildCid) deleteChildrenOnly.push(childPath);
        upserts.push({
          path: childPath,
          cid: newChildCid.toString(),
          kind: "file",
          title: null,
          description: null,
          schemaCid: null,
        });
        continue;
      }

      const childBytes = await store.block.get(newChildCid.toString(), request);
      let isChildDir: boolean;
      try {
        decodeUnixfsDirectory(childBytes);
        isChildDir = true;
      } catch {
        isChildDir = false;
      }
      if (isChildDir) {
        await diffDirectory(
          oldChildCid,
          newChildCid,
          childPath,
          depth + 1,
          childBytes,
        );
      } else {
        if (oldChildCid) deleteChildrenOnly.push(childPath);
        upserts.push({
          path: childPath,
          cid: newChildCid.toString(),
          kind: "file",
          title: null,
          description: null,
          schemaCid: null,
        });
      }
    }
  };

  await diffDirectory(oldRoot, newRoot, "", 0);
  options.signal?.throwIfAborted();
  const indexedAt = (options.now ?? (() => new Date().toISOString()))();
  state.applySearchIndexDelta(configUrl, {
    headCid: canonicalHead,
    indexedAt,
    fullReset,
    deleteSubtrees,
    deleteChildrenOnly,
    upserts,
  });

  return {
    headCid: canonicalHead,
    indexedAt,
    changed: true,
    visitedDirs,
    skippedSubtrees,
    upserted: upserts.length,
    deletedSubtrees: deleteSubtrees.length,
  };
}
