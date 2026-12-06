import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { IpfsStore } from "@ipab/ipfs-store";
import { HostError } from "./errors.js";

const DIRECTORY_DATA = new UnixFS({ type: "directory" }).marshal();

export interface DecodedUnixfsDirectory {
  links: Map<string, dagPb.PBLink>;
}

export function decodeUnixfsDirectory(
  bytes: Uint8Array,
): DecodedUnixfsDirectory {
  let node: dagPb.PBNode;
  try {
    node = dagPb.decode(bytes);
  } catch {
    throw new HostError("Invalid UnixFS directory block.");
  }
  if (!node.Data)
    throw new HostError("UnixFS directory block is missing UnixFS metadata.");
  let unixfs: UnixFS;
  try {
    unixfs = UnixFS.unmarshal(node.Data);
  } catch {
    throw new HostError("Invalid UnixFS metadata in directory block.");
  }
  if (unixfs.type !== "directory")
    throw new HostError("Expected a UnixFS directory node.");
  const links = new Map<string, dagPb.PBLink>();
  for (const link of node.Links) {
    if (link.Name === undefined) continue;
    links.set(link.Name, {
      Name: link.Name,
      Hash: link.Hash.toV1(),
      ...(link.Tsize !== undefined ? { Tsize: link.Tsize } : {}),
    });
  }
  return { links };
}

export async function encodeUnixfsDirectory(
  links: Iterable<dagPb.PBLink>,
): Promise<{ cid: CID; bytes: Uint8Array; tsize: number }> {
  const linkList = [...links].map((link) => ({
    Name: link.Name ?? "",
    Hash: link.Hash.toV1(),
    ...(link.Tsize !== undefined ? { Tsize: link.Tsize } : {}),
  }));
  const bytes = dagPb.encode(
    dagPb.prepare({
      Data: DIRECTORY_DATA,
      Links: linkList,
    }),
  );
  const cid = CID.createV1(dagPb.code, await sha256.digest(bytes));
  const tsize =
    bytes.byteLength +
    linkList.reduce((sum, link) => sum + (link.Tsize ?? 0), 0);
  return { cid, bytes, tsize };
}

async function nodeTsize(store: IpfsStore, cid: CID): Promise<number> {
  const bytes = await store.block.get(cid.toV1().toString());
  if (cid.code === dagPb.code) {
    const decoded = dagPb.decode(bytes);
    return (
      bytes.byteLength +
      decoded.Links.reduce((sum, link) => sum + (link.Tsize ?? 0), 0)
    );
  }
  return bytes.byteLength;
}

function splitPath(path: string): string[] {
  const segments = path.split("/");
  if (
    !path ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  )
    throw new HostError(`Invalid UnixFS path: ${path}`);
  return segments;
}

/**
 * Shallow O(depth) path resolution inside a UnixFS directory tree.
 * Reads only the directory blocks along the path without touching siblings.
 */
export async function resolveUnixfsPath(
  store: IpfsStore,
  rootCid: CID,
  path: string,
): Promise<CID | undefined> {
  const segments = splitPath(path);
  let current = rootCid.toV1();
  for (const segment of segments) {
    if (current.code !== dagPb.code) return undefined;
    const bytes = await store.block.get(current.toString());
    let dir: DecodedUnixfsDirectory;
    try {
      dir = decodeUnixfsDirectory(bytes);
    } catch {
      return undefined;
    }
    const link = dir.links.get(segment);
    if (!link) return undefined;
    current = link.Hash.toV1();
  }
  return current;
}

/**
 * Reads direct entries of a single UnixFS directory block without fetching children.
 */
export async function listUnixfsDirectory(
  store: IpfsStore,
  dirCid: CID,
): Promise<Map<string, CID>> {
  const links = await listUnixfsDirectoryLinks(store, dirCid);
  const result = new Map<string, CID>();
  for (const [name, entry] of links) result.set(name, entry.cid);
  return result;
}

/**
 * Reads direct entries of a single UnixFS directory block (including Tsize) without fetching children.
 */
export async function listUnixfsDirectoryLinks(
  store: IpfsStore,
  dirCid: CID,
): Promise<Map<string, { cid: CID; tsize: number | undefined }>> {
  if (dirCid.code !== dagPb.code)
    throw new HostError("Expected a UnixFS directory CID.");
  const bytes = await store.block.get(dirCid.toV1().toString());
  const dir = decodeUnixfsDirectory(bytes);
  const result = new Map<string, { cid: CID; tsize: number | undefined }>();
  for (const [name, link] of dir.links) {
    result.set(name, {
      cid: link.Hash.toV1(),
      tsize: link.Tsize,
    });
  }
  return result;
}

export type UnixfsMutation =
  { op: "set"; path: string; targetCid: CID } | { op: "delete"; path: string };

export interface ApplyUnixfsMutationsResult {
  newRootCid: CID;
  changed: boolean;
  createdDirCids: string[];
  removedCids: Map<string, CID>;
}

function compareSegments(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return a.length - b.length;
}

interface MutableDirNode {
  originalCid: CID | undefined;
  links: Map<string, dagPb.PBLink>;
  children: Map<string, MutableDirNode>;
  dirty: boolean;
  encodedCid?: CID;
  newlyWritten?: boolean;
}

/**
 * Batch O(affected depth) atomic UnixFS tree mutation: applies all set/delete
 * operations and empty parent pruning on an in-memory overlay tree, then encodes
 * and writes each modified directory block at most once.
 */
export async function applyUnixfsMutations(
  store: IpfsStore,
  rootCid: CID,
  mutations: readonly UnixfsMutation[],
  writeBlock?: (cid: CID, bytes: Uint8Array) => Promise<void>,
): Promise<ApplyUnixfsMutationsResult> {
  const canonicalRoot = rootCid.toV1();
  if (mutations.length === 0) {
    return {
      newRootCid: canonicalRoot,
      changed: false,
      createdDirCids: [],
      removedCids: new Map(),
    };
  }

  // 1. Validate all paths and check for duplicates or ancestor/descendant conflicts.
  const parsed = mutations.map((mutation) => ({
    mutation,
    segments: splitPath(mutation.path),
  }));
  const sorted = [...parsed].sort((a, b) =>
    compareSegments(a.segments, b.segments),
  );
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (
      a.segments.length === b.segments.length &&
      a.segments.every((seg, idx) => seg === b.segments[idx])
    ) {
      throw new HostError(`Duplicate UnixFS mutation path: ${a.mutation.path}`);
    }
    if (
      a.segments.length < b.segments.length &&
      a.segments.every((seg, idx) => seg === b.segments[idx])
    ) {
      throw new HostError(
        `Conflicting ancestor/descendant UnixFS mutation paths: ${a.mutation.path} and ${b.mutation.path}`,
      );
    }
  }

  // 2. Pre-resolve all set target blocks before modifying any directory blocks.
  const resolvedTargets = new Map<string, { cid: CID; tsize: number }>();
  for (const { mutation } of parsed) {
    if (mutation.op !== "set") continue;
    const canonicalTarget = mutation.targetCid.toV1();
    const tsize = await nodeTsize(store, canonicalTarget);
    resolvedTargets.set(mutation.path, { cid: canonicalTarget, tsize });
  }

  // 3. Load root directory block on demand.
  let rootDir: DecodedUnixfsDirectory;
  if (canonicalRoot.code !== dagPb.code) {
    const first = parsed[0]!.mutation;
    throw new HostError(
      first.op === "delete"
        ? `Path does not exist: ${first.path}`
        : `Cannot write path '${first.path}': ancestor '' is not a directory.`,
    );
  }
  const rootBytes = await store.block.get(canonicalRoot.toString());
  try {
    rootDir = decodeUnixfsDirectory(rootBytes);
  } catch {
    const first = parsed[0]!.mutation;
    throw new HostError(
      first.op === "delete"
        ? `Path does not exist: ${first.path}`
        : `Cannot write path '${first.path}': ancestor '' is not a directory.`,
    );
  }

  const rootNode: MutableDirNode = {
    originalCid: canonicalRoot,
    links: rootDir.links,
    children: new Map(),
    dirty: false,
  };

  // 4. Apply all mutations onto the in-memory overlay tree.
  const removedCids = new Map<string, CID>();
  for (const { mutation, segments } of parsed) {
    const trail: MutableDirNode[] = [rootNode];
    let current = rootNode;

    if (mutation.op === "set") {
      for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i]!;
        let child = current.children.get(seg);
        if (!child) {
          const existingLink = current.links.get(seg);
          if (existingLink) {
            const childCid = existingLink.Hash.toV1();
            if (childCid.code !== dagPb.code) {
              throw new HostError(
                `Cannot write path '${mutation.path}': ancestor '${segments.slice(0, i + 1).join("/")}' is not a directory.`,
              );
            }
            const childBytes = await store.block.get(childCid.toString());
            let decoded: DecodedUnixfsDirectory;
            try {
              decoded = decodeUnixfsDirectory(childBytes);
            } catch {
              throw new HostError(
                `Cannot write path '${mutation.path}': ancestor '${segments.slice(0, i + 1).join("/")}' is not a directory.`,
              );
            }
            child = {
              originalCid: childCid,
              links: decoded.links,
              children: new Map(),
              dirty: false,
            };
          } else {
            child = {
              originalCid: undefined,
              links: new Map(),
              children: new Map(),
              dirty: true,
            };
          }
          current.children.set(seg, child);
        }
        current = child;
        trail.push(current);
      }

      const leaf = segments[segments.length - 1]!;
      const target = resolvedTargets.get(mutation.path)!;
      current.links.set(leaf, {
        Name: leaf,
        Hash: target.cid,
        Tsize: target.tsize,
      });
      for (const node of trail) node.dirty = true;
    } else {
      for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i]!;
        let child = current.children.get(seg);
        if (!child) {
          const existingLink = current.links.get(seg);
          if (!existingLink)
            throw new HostError(`Path does not exist: ${mutation.path}`);
          const childCid = existingLink.Hash.toV1();
          if (childCid.code !== dagPb.code)
            throw new HostError(`Path does not exist: ${mutation.path}`);
          const childBytes = await store.block.get(childCid.toString());
          let decoded: DecodedUnixfsDirectory;
          try {
            decoded = decodeUnixfsDirectory(childBytes);
          } catch {
            throw new HostError(`Path does not exist: ${mutation.path}`);
          }
          child = {
            originalCid: childCid,
            links: decoded.links,
            children: new Map(),
            dirty: false,
          };
          current.children.set(seg, child);
        }
        current = child;
        trail.push(current);
      }

      const leaf = segments[segments.length - 1]!;
      const existing = current.links.get(leaf);
      if (!existing)
        throw new HostError(`Path does not exist: ${mutation.path}`);
      removedCids.set(mutation.path, existing.Hash.toV1());
      current.links.delete(leaf);
      for (const node of trail) node.dirty = true;
    }
  }

  // 5. Single bottom-up pass: prune empty non-root directories and encode dirty blocks once.
  const finalize = async (
    node: MutableDirNode,
    isRoot: boolean,
  ): Promise<{ pruned: true } | { pruned: false; cid: CID; tsize: number }> => {
    const childNames = [...node.children.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const childName of childNames) {
      const child = node.children.get(childName)!;
      if (!child.dirty) continue;
      const result = await finalize(child, false);
      if (result.pruned) {
        node.links.delete(childName);
        node.children.delete(childName);
      } else {
        node.links.set(childName, {
          Name: childName,
          Hash: result.cid,
          Tsize: result.tsize,
        });
      }
    }

    if (!isRoot && node.links.size === 0) {
      return { pruned: true };
    }

    const encoded = await encodeUnixfsDirectory(node.links.values());
    if (!node.originalCid || !encoded.cid.equals(node.originalCid)) {
      if (writeBlock) await writeBlock(encoded.cid, encoded.bytes);
      else await store.put(encoded.cid, encoded.bytes);
      node.newlyWritten = true;
      node.encodedCid = encoded.cid;
    } else {
      node.newlyWritten = false;
      node.encodedCid = node.originalCid;
    }
    return { pruned: false, cid: node.encodedCid, tsize: encoded.tsize };
  };

  const rootResult = await finalize(rootNode, true);
  const finalRootCid = rootResult.pruned ? canonicalRoot : rootResult.cid;
  const changed = !finalRootCid.equals(canonicalRoot);

  // 6. Collect newly written directory CIDs in deterministic pre-order (root first, deduplicated).
  const createdDirCids: string[] = [];
  const seen = new Set<string>();
  const collect = (node: MutableDirNode): void => {
    if (node.newlyWritten && node.encodedCid) {
      const key = node.encodedCid.toString();
      if (!seen.has(key)) {
        seen.add(key);
        createdDirCids.push(key);
      }
    }
    const childNames = [...node.children.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const name of childNames) {
      collect(node.children.get(name)!);
    }
  };
  if (changed) collect(rootNode);

  return {
    newRootCid: finalRootCid,
    changed,
    createdDirCids,
    removedCids,
  };
}

/**
 * Shallow O(depth) insert/replace of a target CID at `path` under `rootCid`.
 * Preserves all sibling links and their Tsize values without fetching sibling blocks.
 * Returns the new root CID and all newly written directory block CIDs (root first).
 */
export async function setUnixfsPath(
  store: IpfsStore,
  rootCid: CID,
  path: string,
  targetCid: CID,
): Promise<{ newRootCid: CID; createdDirCids: string[] }> {
  const segments = splitPath(path);
  const canonicalTarget = targetCid.toV1();
  const targetTsize = await nodeTsize(store, canonicalTarget);

  // Walk down existing ancestor directory blocks along segments[0..k-2].
  const chain: Array<{ links: Map<string, dagPb.PBLink> }> = [];
  let current: CID | undefined = rootCid.toV1();
  for (let i = 0; i < segments.length; i++) {
    if (current) {
      if (current.code !== dagPb.code)
        throw new HostError(
          `Cannot write path '${path}': ancestor '${segments.slice(0, i).join("/")}' is not a directory.`,
        );
      const bytes = await store.block.get(current.toString());
      let dir: DecodedUnixfsDirectory;
      try {
        dir = decodeUnixfsDirectory(bytes);
      } catch {
        throw new HostError(
          `Cannot write path '${path}': ancestor '${segments.slice(0, i).join("/")}' is not a directory.`,
        );
      }
      chain.push(dir);
      if (i < segments.length - 1) {
        const nextLink = dir.links.get(segments[i]!);
        current = nextLink ? nextLink.Hash.toV1() : undefined;
      }
    } else {
      chain.push({ links: new Map() });
    }
  }

  // Rebuild bottom-up from leaf parent to root.
  const createdReversed: string[] = [];
  let childCid: CID = canonicalTarget;
  let childTsize = targetTsize;
  for (let i = segments.length - 1; i >= 0; i--) {
    const level = chain[i]!;
    const name = segments[i]!;
    level.links.set(name, {
      Name: name,
      Hash: childCid,
      Tsize: childTsize,
    });
    const encoded = await encodeUnixfsDirectory(level.links.values());
    await store.put(encoded.cid, encoded.bytes);
    createdReversed.push(encoded.cid.toString());
    childCid = encoded.cid;
    childTsize = encoded.tsize;
  }

  return {
    newRootCid: childCid,
    createdDirCids: createdReversed.reverse(),
  };
}

/**
 * Shallow O(depth) deletion of `path` under `rootCid`.
 * Automatically prunes empty intermediate parent directories up to (never removing) the root.
 * Preserves all sibling links untouched without fetching sibling blocks.
 */
export async function deleteUnixfsPath(
  store: IpfsStore,
  rootCid: CID,
  path: string,
): Promise<{ newRootCid: CID; createdDirCids: string[]; removedCid: CID }> {
  const segments = splitPath(path);
  const chain: Array<{ links: Map<string, dagPb.PBLink> }> = [];
  let current = rootCid.toV1();

  for (let i = 0; i < segments.length; i++) {
    if (current.code !== dagPb.code)
      throw new HostError(`Path does not exist: ${path}`);
    const bytes = await store.block.get(current.toString());
    let dir: DecodedUnixfsDirectory;
    try {
      dir = decodeUnixfsDirectory(bytes);
    } catch {
      throw new HostError(`Path does not exist: ${path}`);
    }
    chain.push(dir);
    const link = dir.links.get(segments[i]!);
    if (!link) throw new HostError(`Path does not exist: ${path}`);
    if (i < segments.length - 1) current = link.Hash.toV1();
  }

  const leafParent = chain[segments.length - 1]!;
  const leafName = segments[segments.length - 1]!;
  const removedCid = leafParent.links.get(leafName)!.Hash.toV1();
  leafParent.links.delete(leafName);

  const createdReversed: string[] = [];
  let childUpdate: { cid: CID; tsize: number } | undefined;

  for (let i = segments.length - 1; i >= 0; i--) {
    const level = chain[i]!;
    if (i < segments.length - 1) {
      const seg = segments[i]!;
      if (childUpdate) {
        level.links.set(seg, {
          Name: seg,
          Hash: childUpdate.cid,
          Tsize: childUpdate.tsize,
        });
      } else {
        level.links.delete(seg);
      }
    }
    if (i > 0 && level.links.size === 0) {
      // Prune empty intermediate directory.
      childUpdate = undefined;
      continue;
    }
    const encoded = await encodeUnixfsDirectory(level.links.values());
    await store.put(encoded.cid, encoded.bytes);
    createdReversed.push(encoded.cid.toString());
    childUpdate = { cid: encoded.cid, tsize: encoded.tsize };
  }

  return {
    newRootCid: childUpdate!.cid,
    createdDirCids: createdReversed.reverse(),
    removedCid,
  };
}

export interface WalkUnixfsNamesOptions {
  /** Root-level metadata files to skip (e.g. .bundle.yaml, .bundle-type.yaml, entry.json). */
  skipRootFiles?: ReadonlySet<string>;
  /** Prefix prepended to discovered paths when walking a subtree. */
  prefix?: string;
  /** Maximum directory traversal depth (default: 16). */
  maxDepth?: number;
  /** Maximum directory blocks visited (default: 2048). */
  maxNodes?: number;
  /** When true, stop descending once a directory containing `.bundle.yaml` is reached. */
  stopAtBundle?: boolean;
}

export interface WalkUnixfsNamesResult {
  entries: Array<{ name: string; targetCid: string }>;
  truncated: boolean;
  skippedSubtrees: number;
}

/**
 * Bounded best-effort traversal over reachable UnixFS directory blocks.
 * Does NOT stop descending at `.bundle.yaml` so nested Bundles are discovered.
 * Skips unreachable subtrees gracefully rather than failing the whole traversal.
 */
export async function walkUnixfsNames(
  store: IpfsStore,
  rootCid: CID,
  options: WalkUnixfsNamesOptions = {},
): Promise<WalkUnixfsNamesResult> {
  const skipRoot = options.skipRootFiles ?? new Set<string>();
  const prefix = options.prefix ?? "";
  const maxDepth = options.maxDepth ?? 16;
  const maxNodes = options.maxNodes ?? 2048;

  const entries: Array<{ name: string; targetCid: string }> = [];
  let visitedNodes = 0;
  let truncated = false;
  let skippedSubtrees = 0;

  const visit = async (
    dirCid: CID,
    currentPath: string,
    depth: number,
    insideBundle: boolean,
  ): Promise<void> => {
    if (depth > maxDepth) {
      truncated = true;
      return;
    }
    if (visitedNodes >= maxNodes) {
      truncated = true;
      return;
    }
    visitedNodes++;
    let bytes: Uint8Array;
    try {
      bytes = await store.block.get(dirCid.toV1().toString());
    } catch {
      skippedSubtrees++;
      return;
    }
    let dir: DecodedUnixfsDirectory;
    try {
      dir = decodeUnixfsDirectory(bytes);
    } catch {
      return;
    }

    const isRoot = currentPath === "";
    const hasBundleManifest = !isRoot && dir.links.has(".bundle.yaml");
    if (hasBundleManifest) {
      entries.push({
        name: prefix ? `${prefix}/${currentPath}` : currentPath,
        targetCid: dirCid.toV1().toString(),
      });
      if (options.stopAtBundle) return;
    }
    const nextInsideBundle = insideBundle || hasBundleManifest;

    const sortedNames = [...dir.links.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const name of sortedNames) {
      if (isRoot && skipRoot.has(name)) continue;
      if (
        hasBundleManifest &&
        (name === ".bundle.yaml" || name === ".bundle-type.yaml")
      )
        continue;
      const link = dir.links.get(name)!;
      const childCid = link.Hash.toV1();
      const childPath = currentPath ? `${currentPath}/${name}` : name;

      if (childCid.code !== dagPb.code) {
        if (!nextInsideBundle) {
          entries.push({
            name: prefix ? `${prefix}/${childPath}` : childPath,
            targetCid: childCid.toString(),
          });
        }
        continue;
      }

      // Check if child dag-pb is a directory or a chunked UnixFS file.
      let childBytes: Uint8Array;
      try {
        childBytes = await store.block.get(childCid.toString());
      } catch {
        skippedSubtrees++;
        continue;
      }
      let isDir: boolean;
      try {
        decodeUnixfsDirectory(childBytes);
        isDir = true;
      } catch {
        isDir = false;
      }
      if (isDir) {
        await visit(childCid, childPath, depth + 1, nextInsideBundle);
      } else if (!nextInsideBundle) {
        entries.push({
          name: prefix ? `${prefix}/${childPath}` : childPath,
          targetCid: childCid.toString(),
        });
      }
    }
  };

  await visit(rootCid.toV1(), "", 0, false);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, truncated, skippedSubtrees };
}

export interface WalkUnixfsTreeOptions {
  /** Root-level metadata files to skip (e.g. .bundle.yaml, .bundle-type.yaml, entry.json). */
  skipRootFiles?: ReadonlySet<string>;
  /** Prefix prepended to discovered paths when walking a subtree. */
  prefix?: string;
  /** Maximum directory traversal depth (default: 16). */
  maxDepth?: number;
  /** Maximum directory blocks visited (default: 2048). */
  maxNodes?: number;
}

export interface WalkUnixfsTreeEntry {
  path: string;
  name: string;
  cid: string;
  size: number | undefined;
  kind: "directory" | "file" | "raw" | "other";
}

export interface WalkUnixfsTreeResult {
  entries: WalkUnixfsTreeEntry[];
  truncated: boolean;
  skippedSubtrees: number;
}

function classifyDagPbBlock(bytes: Uint8Array): "directory" | "file" | "other" {
  let node: dagPb.PBNode;
  try {
    node = dagPb.decode(bytes);
  } catch {
    return "other";
  }
  if (!node.Data) return "other";
  try {
    const unixfs = UnixFS.unmarshal(node.Data);
    if (unixfs.type === "directory") return "directory";
    if (unixfs.type === "file" || unixfs.type === "raw") return "file";
    return "other";
  } catch {
    return "other";
  }
}

/**
 * Pure UnixFS bounded recursive traversal: does not fold or skip files inside
 * directories containing `.bundle.yaml`. Unreachable children are counted in
 * `skippedSubtrees` rather than failing or fabricating a node kind.
 */
export async function walkUnixfsTree(
  store: IpfsStore,
  rootCid: CID,
  options: WalkUnixfsTreeOptions = {},
): Promise<WalkUnixfsTreeResult> {
  const skipRoot = options.skipRootFiles ?? new Set<string>();
  const prefix = options.prefix ?? "";
  const maxDepth = options.maxDepth ?? 16;
  const maxNodes = options.maxNodes ?? 2048;

  const entries: WalkUnixfsTreeEntry[] = [];
  let visitedNodes = 0;
  let truncated = false;
  let skippedSubtrees = 0;

  const visit = async (
    dirCid: CID,
    currentPath: string,
    depth: number,
  ): Promise<void> => {
    if (depth > maxDepth || visitedNodes >= maxNodes) {
      truncated = true;
      skippedSubtrees++;
      return;
    }
    visitedNodes++;
    let bytes: Uint8Array;
    try {
      bytes = await store.block.get(dirCid.toV1().toString());
    } catch {
      skippedSubtrees++;
      return;
    }
    let dir: DecodedUnixfsDirectory;
    try {
      dir = decodeUnixfsDirectory(bytes);
    } catch {
      return;
    }

    const isRoot = currentPath === "";
    const sortedNames = [...dir.links.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const name of sortedNames) {
      if (isRoot && skipRoot.has(name)) continue;
      const link = dir.links.get(name)!;
      const childCid = link.Hash.toV1();
      const childPath = currentPath ? `${currentPath}/${name}` : name;
      const fullPath = prefix ? `${prefix}/${childPath}` : childPath;

      if (childCid.code === 0x55) {
        entries.push({
          path: fullPath,
          name,
          cid: childCid.toString(),
          size: link.Tsize,
          kind: "raw",
        });
        continue;
      }
      if (childCid.code !== dagPb.code) {
        entries.push({
          path: fullPath,
          name,
          cid: childCid.toString(),
          size: link.Tsize,
          kind: "other",
        });
        continue;
      }

      let childBytes: Uint8Array;
      try {
        childBytes = await store.block.get(childCid.toString());
      } catch {
        skippedSubtrees++;
        continue;
      }
      const kind = classifyDagPbBlock(childBytes);
      entries.push({
        path: fullPath,
        name,
        cid: childCid.toString(),
        size: link.Tsize,
        kind,
      });
      if (kind === "directory") {
        await visit(childCid, childPath, depth + 1);
      }
    }
  };

  await visit(rootCid.toV1(), "", 0);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, truncated, skippedSubtrees };
}
