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
  if (dirCid.code !== dagPb.code)
    throw new HostError("Expected a UnixFS directory CID.");
  const bytes = await store.block.get(dirCid.toV1().toString());
  const dir = decodeUnixfsDirectory(bytes);
  const result = new Map<string, CID>();
  for (const [name, link] of dir.links) result.set(name, link.Hash.toV1());
  return result;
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
