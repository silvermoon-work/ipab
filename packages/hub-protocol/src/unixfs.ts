import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import type {
  BundleManifest,
  BundleType,
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
} from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import { HubError } from "./protocol.js";

const APP_SCHEMA_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const MAX_BUNDLE_METADATA_BYTES = 256 * 1024;
const MAX_BUNDLE_ENTRY_JSON_BYTES = 1024 * 1024;
const MAX_HAMT_SHARDS = 1024;
const MAX_HAMT_DEPTH = 16;

/** Allowed IPLD codecs in IPAB Swarm UnixFS / Bundle DAGs (raw, dag-pb, dag-cbor). */
export const ALLOWED_SWARM_IPLD_CODECS: ReadonlySet<number> = new Set([
  rawCodec.code, // 0x55
  dagPb.code, // 0x70
  0x71, // dag-cbor
]);

/** UnixFS directory node types readable by Swarm UnixFS read helpers. */
export const SUPPORTED_UNIXFS_DIRECTORY_TYPES: ReadonlySet<string> = new Set([
  "directory",
  "hamt-sharded-directory",
]);

/** UnixFS directory node types supported by single-block flat mutations. */
export const MUTABLE_UNIXFS_DIRECTORY_TYPES: ReadonlySet<string> = new Set([
  "directory",
]);

/** Canonical Swarm root bundle metadata filenames (UnixFS Swarm Root Bundle). */
export const SWARM_ROOT_METADATA_FILES: ReadonlySet<string> = new Set([
  ".bundle.yaml",
  ".bundle-type.yaml",
  "entry.json",
]);

/**
 * Default protected root-level filenames reserved on Swarm UnixFS roots,
 * including legacy `index.json` and `data.json` names for backward-compatible
 * write protection and directory listing filtering across Hub and CLI.
 */
export const DEFAULT_PROTECTED_ROOT_FILES: ReadonlySet<string> = new Set([
  ...SWARM_ROOT_METADATA_FILES,
  "index.json",
  "data.json",
]);

interface BundleHelpers {
  encodeSchema: typeof encodeSchema;
  parseBundleManifest: typeof parseBundleManifest;
  parseBundleType: typeof parseBundleType;
  artifactSchemaCid: string;
}

let bundleHelpersPromise: Promise<BundleHelpers> | undefined;

async function loadBundleHelpers(): Promise<BundleHelpers> {
  bundleHelpersPromise ??= Promise.all([
    import("@ipab/bundle"),
    import("@ipab/bundle/swarm-state/contract"),
  ]).then(async ([bundle, contract]) => ({
    encodeSchema: bundle.encodeSchema,
    parseBundleManifest: bundle.parseBundleManifest,
    parseBundleType: bundle.parseBundleType,
    artifactSchemaCid: (
      await bundle.encodeSchema(contract.artifactType)
    ).cid.toString(),
  }));
  return bundleHelpersPromise;
}

const DIRECTORY_DATA = new UnixFS({ type: "directory" }).marshal();
// eslint-disable-next-line no-control-regex
const FORBIDDEN_PATH_CHARS = /[\\:%*?"<>|#\u0000-\u001f\u007f]/u;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

export const MAX_SAFE_PATH_LENGTH = 1024;

export interface ValidateSafeRelativePathOptions {
  maxLength?: number;
  onError?: (message: string) => never;
}

/**
 * Validates a strict relative `/`-separated path (no leading/trailing slash,
 * no Windows-illegal characters, no `#`/`%`/`:`/control chars/lone surrogates,
 * no empty/`.`/`..` or trailing dot/space segments).
 */
export function validateSafeRelativePath(
  path: string,
  options?: ValidateSafeRelativePathOptions,
): string {
  const maxLength = options?.maxLength ?? MAX_SAFE_PATH_LENGTH;
  const fail: (message: string) => never =
    options?.onError ?? defaultInvalidPath;

  if (!path) fail("Path must not be empty.");
  if (path.length > maxLength)
    fail(`Path exceeds maximum length of ${String(maxLength)} characters.`);
  if (FORBIDDEN_PATH_CHARS.test(path) || LONE_SURROGATE_RE.test(path))
    fail(`Path "${path}" contains forbidden characters.`);
  if (
    path
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || /[. ]$/u.test(part),
      )
  )
    fail(`Path "${path}" contains an invalid segment.`);
  return path;
}

export interface NormalizedFsPath {
  /** Normalized relative path; empty string for root "/". */
  path: string;
  /** Path segments; empty array for root "/". */
  segments: string[];
  /** True when the normalized path is root "/". */
  isRoot: boolean;
}

export interface NormalizeSwarmFsPathOptions {
  allowRoot?: boolean;
  allowTrailingSlash?: boolean;
  onError?: (message: string) => never;
}

function defaultInvalidPath(message: string): never {
  throw new HubError(400, "INVALID_PATH", message);
}

/**
 * Normalizes a Swarm UnixFS path and rejects unsafe or invalid syntax.
 */
export function normalizeSwarmFsPath(
  input: string | undefined,
  options?: NormalizeSwarmFsPathOptions,
): NormalizedFsPath {
  const allowRoot = options?.allowRoot ?? false;
  const allowTrailingSlash = options?.allowTrailingSlash ?? false;
  const fail: (message: string) => never =
    options?.onError ?? defaultInvalidPath;

  if (input === undefined || input === "") {
    if (allowRoot) return { path: "", segments: [], isRoot: true };
    fail("Path must not be empty.");
  }

  if (input.length > MAX_SAFE_PATH_LENGTH)
    fail(
      `Path exceeds maximum length of ${String(MAX_SAFE_PATH_LENGTH)} characters.`,
    );

  if (FORBIDDEN_PATH_CHARS.test(input) || LONE_SURROGATE_RE.test(input))
    fail(`Path "${input}" contains forbidden characters.`);

  if (input.includes("//"))
    fail(`Path "${input}" must not contain consecutive slashes.`);

  if (input === "/" || input === ".") {
    if (allowRoot) return { path: "", segments: [], isRoot: true };
    fail("Root path is not allowed for this operation.");
  }

  let normalized = input.startsWith("/") ? input.slice(1) : input;

  if (normalized.endsWith("/")) {
    if (!allowTrailingSlash)
      fail(`Trailing slash is not allowed in path "${input}".`);
    normalized = normalized.slice(0, -1);
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..")
      fail(`Path "${input}" contains an invalid segment "${segment}".`);
    if (segment.endsWith(".") || segment.endsWith(" "))
      fail(
        `Path "${input}" segment "${segment}" must not end with a dot or space.`,
      );
  }

  return {
    path: segments.join("/"),
    segments,
    isRoot: false,
  };
}

export interface DecodedUnixfsDirectory {
  links: Map<string, dagPb.PBLink>;
}

type DecodedDirectoryBlock =
  | { kind: "directory"; links: Map<string, dagPb.PBLink> }
  | {
      kind: "hamt-sharded-directory";
      prefixLength: number;
      links: readonly dagPb.PBLink[];
    };

function hamtBucketPrefixLength(fanout: bigint | number | undefined): number {
  const value = fanout === undefined ? 256 : Number(fanout);
  if (!Number.isSafeInteger(value) || value < 2 || value > 65536) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Invalid HAMT fanout in UnixFS directory block.",
    );
  }
  return (value - 1).toString(16).length;
}

function decodeUnixfsDirectoryBlock(bytes: Uint8Array): DecodedDirectoryBlock {
  let node: dagPb.PBNode;
  try {
    node = dagPb.decode(bytes);
  } catch {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Invalid UnixFS directory block.",
    );
  }
  if (!node.Data) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "UnixFS directory block is missing UnixFS metadata.",
    );
  }
  let unixfs: UnixFS;
  try {
    unixfs = UnixFS.unmarshal(node.Data);
  } catch {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Invalid UnixFS metadata in directory block.",
    );
  }
  if (unixfs.type === "hamt-sharded-directory") {
    return {
      kind: "hamt-sharded-directory",
      prefixLength: hamtBucketPrefixLength(unixfs.fanout),
      links: node.Links,
    };
  }
  if (unixfs.type !== "directory") {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Expected a UnixFS directory node.",
    );
  }
  const links = new Map<string, dagPb.PBLink>();
  for (const link of node.Links) {
    if (link.Name === undefined) continue;
    links.set(link.Name, {
      Name: link.Name,
      Hash: link.Hash.toV1(),
      ...(link.Tsize !== undefined ? { Tsize: link.Tsize } : {}),
    });
  }
  return { kind: "directory", links };
}

function isUnsupportedHamtError(error: unknown): boolean {
  return (
    error instanceof HubError && error.code === "UNSUPPORTED_HAMT_DIRECTORY"
  );
}

export function decodeUnixfsDirectory(
  bytes: Uint8Array,
): DecodedUnixfsDirectory {
  const decoded = decodeUnixfsDirectoryBlock(bytes);
  if (decoded.kind === "hamt-sharded-directory") {
    throw new HubError(
      400,
      "UNSUPPORTED_HAMT_DIRECTORY",
      "HAMT-sharded UnixFS directory blocks are read-only and cannot be decoded or mutated as flat single-block directories.",
    );
  }
  return { links: decoded.links };
}

async function collectHamtDirectoryLinks(
  store: IpfsStore,
  rootCid: CID,
  rootShard: Extract<DecodedDirectoryBlock, { kind: "hamt-sharded-directory" }>,
): Promise<Map<string, dagPb.PBLink>> {
  const links = new Map<string, dagPb.PBLink>();
  const visited = new Set<string>([rootCid.toV1().toString()]);

  const walk = async (
    shard: Extract<DecodedDirectoryBlock, { kind: "hamt-sharded-directory" }>,
    depth: number,
  ): Promise<void> => {
    for (const link of shard.links) {
      if (link.Name === undefined) continue;
      if (link.Name.length === shard.prefixLength) {
        if (depth + 1 > MAX_HAMT_DEPTH) {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "HAMT-sharded UnixFS directory exceeds maximum shard depth.",
          );
        }
        const subCid = link.Hash.toV1();
        const key = subCid.toString();
        if (visited.has(key)) {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "HAMT-sharded UnixFS directory contains a shard cycle.",
          );
        }
        if (visited.size >= MAX_HAMT_SHARDS) {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "HAMT-sharded UnixFS directory exceeds maximum shard count.",
          );
        }
        if (subCid.code !== dagPb.code) {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "Invalid HAMT sub-shard CID codec.",
          );
        }
        visited.add(key);
        const subBytes = await store.block.get(key);
        const subDecoded = decodeUnixfsDirectoryBlock(subBytes);
        if (subDecoded.kind !== "hamt-sharded-directory") {
          throw new HubError(
            400,
            "INVALID_REQUEST",
            "Expected a HAMT sub-shard block inside HAMT-sharded directory.",
          );
        }
        await walk(subDecoded, depth + 1);
      } else if (link.Name.length > shard.prefixLength) {
        const entryName = link.Name.slice(shard.prefixLength);
        links.set(entryName, {
          Name: entryName,
          Hash: link.Hash.toV1(),
          ...(link.Tsize !== undefined ? { Tsize: link.Tsize } : {}),
        });
      }
    }
  };

  await walk(rootShard, 0);
  return links;
}

async function readUnixfsDirectoryLinks(
  store: IpfsStore,
  dirCid: CID,
): Promise<Map<string, dagPb.PBLink>> {
  const bytes = await store.block.get(dirCid.toV1().toString());
  const decoded = decodeUnixfsDirectoryBlock(bytes);
  if (decoded.kind === "directory") return decoded.links;
  return collectHamtDirectoryLinks(store, dirCid, decoded);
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
  ) {
    throw new HubError(400, "INVALID_PATH", `Invalid UnixFS path: ${path}`);
  }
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
    let decoded: DecodedDirectoryBlock;
    try {
      decoded = decodeUnixfsDirectoryBlock(bytes);
    } catch {
      return undefined;
    }
    const links =
      decoded.kind === "directory"
        ? decoded.links
        : await collectHamtDirectoryLinks(store, current, decoded);
    const link = links.get(segment);
    if (!link) return undefined;
    current = link.Hash.toV1();
  }
  return current;
}

/**
 * Checks whether any strict ancestor prefix of `path` exists as a non-directory
 * block (e.g., a file or raw block) under `rootCid`. Returns the first blocking
 * ancestor path and its CID, or `undefined` when all existing ancestors are directories.
 */
export async function findNonDirectoryAncestor(
  store: IpfsStore,
  rootCid: CID,
  path: string,
): Promise<{ ancestorPath: string; cid: CID } | undefined> {
  const segments = splitPath(path);
  if (segments.length <= 1) return undefined;
  let current = rootCid.toV1();
  for (let i = 0; i < segments.length - 1; i++) {
    if (current.code !== dagPb.code) {
      return { ancestorPath: segments.slice(0, i).join("/"), cid: current };
    }
    const bytes = await store.block.get(current.toString());
    let decoded: DecodedDirectoryBlock;
    try {
      decoded = decodeUnixfsDirectoryBlock(bytes);
    } catch {
      return { ancestorPath: segments.slice(0, i).join("/"), cid: current };
    }
    const links =
      decoded.kind === "directory"
        ? decoded.links
        : await collectHamtDirectoryLinks(store, current, decoded);
    const link = links.get(segments[i]!);
    if (!link) return undefined;
    const childCid = link.Hash.toV1();
    if (childCid.code !== dagPb.code) {
      return {
        ancestorPath: segments.slice(0, i + 1).join("/"),
        cid: childCid,
      };
    }
    const childBytes = await store.block.get(childCid.toString());
    try {
      decodeUnixfsDirectoryBlock(childBytes);
    } catch {
      return {
        ancestorPath: segments.slice(0, i + 1).join("/"),
        cid: childCid,
      };
    }
    current = childCid;
  }
  return undefined;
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
 * Reads direct entries of a UnixFS directory (flat or HAMT-sharded, including Tsize)
 * without fetching child content blocks.
 */
export async function listUnixfsDirectoryLinks(
  store: IpfsStore,
  dirCid: CID,
): Promise<Map<string, { cid: CID; tsize: number | undefined }>> {
  if (dirCid.code !== dagPb.code) {
    throw new HubError(
      400,
      "INVALID_REQUEST",
      "Expected a UnixFS directory CID.",
    );
  }
  const links = await readUnixfsDirectoryLinks(store, dirCid);
  const result = new Map<string, { cid: CID; tsize: number | undefined }>();
  for (const [name, link] of links) {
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
      throw new HubError(
        400,
        "INVALID_REQUEST",
        `Duplicate UnixFS mutation path: ${a.mutation.path}`,
      );
    }
    if (
      a.segments.length < b.segments.length &&
      a.segments.every((seg, idx) => seg === b.segments[idx])
    ) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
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
    throw new HubError(
      first.op === "delete" ? 404 : 400,
      first.op === "delete" ? "NOT_FOUND" : "INVALID_REQUEST",
      first.op === "delete"
        ? `Path does not exist: ${first.path}`
        : `Cannot write path '${first.path}': ancestor '' is not a directory.`,
    );
  }
  const rootBytes = await store.block.get(canonicalRoot.toString());
  try {
    rootDir = decodeUnixfsDirectory(rootBytes);
  } catch (error) {
    if (isUnsupportedHamtError(error)) throw error;
    const first = parsed[0]!.mutation;
    throw new HubError(
      first.op === "delete" ? 404 : 400,
      first.op === "delete" ? "NOT_FOUND" : "INVALID_REQUEST",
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
              throw new HubError(
                400,
                "INVALID_REQUEST",
                `Cannot write path '${mutation.path}': ancestor '${segments.slice(0, i + 1).join("/")}' is not a directory.`,
              );
            }
            const childBytes = await store.block.get(childCid.toString());
            let decoded: DecodedUnixfsDirectory;
            try {
              decoded = decodeUnixfsDirectory(childBytes);
            } catch (error) {
              if (isUnsupportedHamtError(error)) throw error;
              throw new HubError(
                400,
                "INVALID_REQUEST",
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
          if (!existingLink) {
            throw new HubError(
              404,
              "NOT_FOUND",
              `Path does not exist: ${mutation.path}`,
            );
          }
          const childCid = existingLink.Hash.toV1();
          if (childCid.code !== dagPb.code) {
            throw new HubError(
              404,
              "NOT_FOUND",
              `Path does not exist: ${mutation.path}`,
            );
          }
          const childBytes = await store.block.get(childCid.toString());
          let decoded: DecodedUnixfsDirectory;
          try {
            decoded = decodeUnixfsDirectory(childBytes);
          } catch (error) {
            if (isUnsupportedHamtError(error)) throw error;
            throw new HubError(
              404,
              "NOT_FOUND",
              `Path does not exist: ${mutation.path}`,
            );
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
      if (!existing) {
        throw new HubError(
          404,
          "NOT_FOUND",
          `Path does not exist: ${mutation.path}`,
        );
      }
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
 * Creates a lightweight UnixFS Content Bundle containing `.bundle.yaml`,
 * `.bundle-type.yaml`, and `entry.json` stored directly into `store`.
 */
export async function createJsonBundle(
  store: IpfsStore,
  type: BundleType,
  data: unknown,
): Promise<string> {
  const encoder = new TextEncoder();
  const entries: Array<[string, Uint8Array]> = [
    [
      ".bundle.yaml",
      encoder.encode(
        `${JSON.stringify({
          title: "IPAB Data",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        })}\n`,
      ),
    ],
    [".bundle-type.yaml", encoder.encode(`${JSON.stringify(type)}\n`)],
    ["entry.json", encoder.encode(`${JSON.stringify(data)}\n`)],
  ];

  const links: dagPb.PBLink[] = [];
  for (const [name, bytes] of entries) {
    const cid = CID.createV1(rawCodec.code, await sha256.digest(bytes));
    await store.put(cid, bytes);
    links.push({
      Name: name,
      Hash: cid,
      Tsize: bytes.byteLength,
    });
  }

  const root = await encodeUnixfsDirectory(links);
  await store.put(root.cid, root.bytes);
  return root.cid.toString();
}

async function readUnixfsFileBounded(
  store: IpfsStore,
  fileCid: CID,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const node = await store.read(
    fileCid.toV1(),
    signal ? { signal } : undefined,
  );
  if (node.type === "directory") {
    throw new HubError(400, "INVALID_REQUEST", "Expected a regular file node.");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of node.content()) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        `Bundle metadata file exceeds ${maxBytes} bytes.`,
      );
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Extracts additional CID references stored as JSON string fields inside known
 * IPAB Content Bundles:
 * - Artifact Version Bundles (`entry.json`: `value`, optional `previous`)
 * - App Bundles (`app` entry JSON: `source.cid`)
 *
 * Returns an empty array for non-directory nodes, non-bundle directories,
 * other bundle schemas, or bundles whose metadata blocks are unavailable.
 */
export async function extractBundleReferencedCids(
  store: IpfsStore,
  dirCid: CID,
  node: dagPb.PBNode,
  signal?: AbortSignal,
): Promise<CID[]> {
  if (!node.Data) return [];
  let unixfs: UnixFS;
  try {
    unixfs = UnixFS.unmarshal(node.Data);
  } catch {
    return [];
  }
  if (unixfs.type !== "directory" && unixfs.type !== "hamt-sharded-directory")
    return [];

  const manifestCid =
    unixfs.type === "directory"
      ? node.Links.find((link) => link.Name === ".bundle.yaml")?.Hash
      : await resolveUnixfsPath(store, dirCid, ".bundle.yaml");
  if (!manifestCid) return [];

  const {
    encodeSchema,
    parseBundleManifest,
    parseBundleType,
    artifactSchemaCid,
  } = await loadBundleHelpers();

  let manifest: BundleManifest;
  try {
    const manifestBytes = await readUnixfsFileBounded(
      store,
      manifestCid,
      MAX_BUNDLE_METADATA_BYTES,
      signal,
    );
    manifest = parseBundleManifest(manifestBytes, MAX_BUNDLE_METADATA_BYTES);
  } catch {
    return [];
  }

  let schemaKey: string;
  try {
    const typeCid = await resolveUnixfsPath(store, dirCid, manifest.type);
    if (!typeCid) return [];
    const typeBytes = await readUnixfsFileBounded(
      store,
      typeCid,
      MAX_BUNDLE_METADATA_BYTES,
      signal,
    );
    const bundleType = parseBundleType(typeBytes, MAX_BUNDLE_METADATA_BYTES);
    schemaKey = (await encodeSchema(bundleType)).cid.toString();
  } catch {
    return [];
  }

  const isArtifact = schemaKey === artifactSchemaCid;
  const isApp = schemaKey === APP_SCHEMA_CID;
  if (!isArtifact && !isApp) return [];

  let entryData: unknown;
  try {
    const entryCid = await resolveUnixfsPath(store, dirCid, manifest.entry);
    if (!entryCid) return [];
    const entryBytes = await readUnixfsFileBounded(
      store,
      entryCid,
      MAX_BUNDLE_ENTRY_JSON_BYTES,
      signal,
    );
    entryData = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(entryBytes),
    );
  } catch {
    return [];
  }

  if (!entryData || typeof entryData !== "object" || Array.isArray(entryData)) {
    return [];
  }
  const record = entryData as Record<string, unknown>;
  const rawCids: string[] = [];
  if (isArtifact) {
    if (typeof record.value === "string") rawCids.push(record.value);
    if (typeof record.previous === "string") rawCids.push(record.previous);
  } else if (isApp) {
    const source = record.source;
    if (
      source &&
      typeof source === "object" &&
      !Array.isArray(source) &&
      typeof (source as Record<string, unknown>).cid === "string"
    ) {
      rawCids.push((source as { cid: string }).cid);
    }
  }

  const refs: CID[] = [];
  const seen = new Set<string>();
  for (const rawCid of rawCids) {
    let parsed: CID;
    try {
      parsed = CID.parse(rawCid).toV1();
    } catch {
      throw new HubError(
        400,
        "INVALID_REQUEST",
        `Invalid CID "${rawCid}" referenced by bundle ${dirCid.toV1().toString()}.`,
      );
    }
    const key = parsed.toString();
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(parsed);
    }
  }
  return refs;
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
 * Does NOT stop descending at `.bundle.yaml` unless `stopAtBundle` is set so nested Bundles are discovered.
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
    if (depth > maxDepth || visitedNodes >= maxNodes) {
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

      if (childCid.code === rawCodec.code) {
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
