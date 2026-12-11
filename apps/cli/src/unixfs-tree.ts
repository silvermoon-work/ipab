import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import type { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import {
  applyUnixfsMutations,
  decodeUnixfsDirectory,
  encodeUnixfsDirectory,
  listUnixfsDirectory,
  listUnixfsDirectoryLinks,
  resolveUnixfsPath,
  type ApplyUnixfsMutationsResult,
  type DecodedUnixfsDirectory,
  type UnixfsMutation,
} from "@ipab/hub-protocol/unixfs";
import { HostError } from "./errors.js";

export {
  applyUnixfsMutations,
  decodeUnixfsDirectory,
  encodeUnixfsDirectory,
  listUnixfsDirectory,
  listUnixfsDirectoryLinks,
  resolveUnixfsPath,
  type ApplyUnixfsMutationsResult,
  type DecodedUnixfsDirectory,
  type UnixfsMutation,
};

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
