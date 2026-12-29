import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join, parse, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { assertNotPrivateSource } from "./private-source.js";
import {
  blockLength,
  createWriter,
  headerLength,
} from "@ipld/car/buffer-writer";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as dagPb from "@ipld/dag-pb";
import { openBundle, type EntryValidation } from "@ipab/bundle";
import { encodeBundleCar, streamChunks } from "@ipab/bundle-builder";
import { UnixFS } from "ipfs-unixfs";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  nodeError,
  readCar,
  scaffoldFiles,
  selectedTree,
  type ImportResult,
  type InspectResult,
} from "./authoring.js";
import {
  readDiscoveryDeclaration,
  type AppStaticDiscovery,
} from "./app-discovery.js";
import {
  HostError,
  contentPathError,
  hasInvalidPathCharacters,
  isHostFailureError,
  syntax,
  type Availability,
  type ByteRange,
  type Condition,
  type ContentCommitRequest,
  type ContentCommitResponse,
  type ContentInspectRequest,
  type ContentListRequest,
  type ContentProbeRequest,
  type DownloadCarOptions,
  type DownloadCarResult,
  type DownloadFileOptions,
  type DownloadFileResult,
  type Entry,
  type Inspection,
  type Manifest,
  type NodeKind,
  type Page,
  type Receipt,
  type Target,
} from "@ipab/host-client";
import {
  CaseCollisionTracker,
  exactCid,
  isWindowsReservedDeviceName,
  relativePath,
} from "./path-tools.js";

export const KERNEL_APPS_PATH = "/ipab/apps";
export const KERNEL_BINDINGS_PATH = "/ipab/bindings";
export const KERNEL_OPEN_PATH = "/ipab/open";
export const KERNEL_OPEN_FALLBACK_PATH = "/ipab/open/fallback";

export type RouteKey =
  | { readonly kind: "schema"; readonly schemaCid: string }
  | { readonly kind: "fallback" };

export function routeKeyToPath(key: RouteKey): string {
  return key.kind === "schema"
    ? `${KERNEL_BINDINGS_PATH}/${key.schemaCid}`
    : KERNEL_OPEN_FALLBACK_PATH;
}

export function formatRouteKey(key: RouteKey): string {
  return key.kind === "schema" ? `schema(${key.schemaCid})` : "fallback";
}

const PROBE_BATCH_LIMIT = 4096;
const LIST_PAGE_LIMIT = 1024;
const RAW_CODEC = 0x55;

export interface KernelContentOptions {
  readonly signal?: AbortSignal;
}

/**
 * Narrow content-plane client interface satisfied by both `WorkbenchClient` and `KernelClient`.
 */
export interface ContentClient {
  readonly content: {
    readonly inspect: (
      req: ContentInspectRequest,
      options?: KernelContentOptions,
    ) => Promise<Inspection>;
    readonly list: (
      req: ContentListRequest,
      options?: KernelContentOptions,
    ) => Promise<Page>;
    readonly probe: (
      req: ContentProbeRequest,
      options?: KernelContentOptions,
    ) => Promise<Availability>;
    readonly commit: (
      req: ContentCommitRequest,
      options?: KernelContentOptions,
    ) => Promise<ContentCommitResponse>;
  };
  uploadFile(
    source: Readable | Buffer | Uint8Array,
    options?: KernelContentOptions,
  ): Promise<Receipt>;
  uploadCar(
    source: Readable | Buffer | Uint8Array,
    options?: KernelContentOptions,
  ): Promise<Receipt>;
  downloadFile(options: DownloadFileOptions): Promise<DownloadFileResult>;
  downloadCar(options: DownloadCarOptions): Promise<DownloadCarResult>;
}

export interface ProbeUploadResult {
  readonly cid: string;
  readonly protectedUntil: string;
  readonly uploadedBlocks: number;
  readonly skippedComplete: number;
  readonly totalBlocks: number;
}

export interface KernelFsListEntry {
  readonly name: string;
  readonly path: string;
  readonly cid: string;
  readonly kind: NodeKind;
}

export interface KernelFsListResult {
  readonly rootCid: string;
  readonly cid: string;
  readonly path: string;
  readonly recursive: boolean;
  readonly entries: readonly KernelFsListEntry[];
}

export interface KernelFsStatResult {
  readonly rootCid: string;
  readonly cid: string;
  readonly path: string;
  readonly kind: NodeKind;
  readonly size: number | null;
  readonly entries: number | null;
  readonly isBundle: boolean;
  readonly invalidManifest: boolean;
  readonly tid: string | null;
  readonly manifestCid: string | null;
  readonly manifest: Manifest | null;
}

export interface KernelFsCatResult {
  readonly rootCid: string;
  readonly nodeCid: string;
  readonly path: string;
  readonly status: 200 | 206;
  readonly contentLength: number;
  readonly contentRange: string | null;
  readonly bytes: Uint8Array;
}

export interface KernelFsGetResult {
  readonly rootCid: string;
  readonly cid: string;
  readonly kind: NodeKind;
  readonly destination: string;
  readonly filesWritten: number;
  readonly bytesWritten: number;
}

export interface KernelFsSetResult {
  readonly path: string;
  readonly cid: string;
  readonly headCid: string;
  readonly previousHead: string;
  readonly cursor: string;
  readonly upload: ProbeUploadResult | null;
}

export interface KernelFsRmResult {
  readonly path: string;
  readonly headCid: string;
  readonly previousHead: string;
  readonly cursor: string;
}

export interface KernelAppRmResult extends KernelFsRmResult {
  readonly removedCid: string | null;
  readonly bindingCheckStatus: "checked" | "unknown";
  readonly bindingCheckError: string | null;
  readonly referencedByBindings: readonly string[] | null;
  readonly referencedByFallback: boolean | null;
  readonly referencedByRoutes: readonly RouteKey[] | null;
  readonly warning: string | null;
}

export interface KernelFallbackBinding {
  readonly routeKey: { readonly kind: "fallback" };
  readonly path: typeof KERNEL_OPEN_FALLBACK_PATH;
  readonly appCid: string;
  readonly kind: NodeKind;
}

export interface KernelOpenResolution {
  readonly route: "explicit" | "schema" | "fallback";
  readonly routeKey: RouteKey | null;
  readonly appCid: string;
  readonly readOnly: boolean;
}

export interface KernelAppSummary {
  readonly name: string;
  readonly path: string;
  readonly cid: string;
  readonly kind: NodeKind;
  readonly title: string | null;
  readonly description: string | null;
  readonly tid: string | null;
}

export interface KernelAppDetail extends KernelAppSummary {
  readonly manifest: Manifest | null;
  readonly discovery: AppStaticDiscovery | null;
  readonly discoveryStatus: "declared" | "missing" | "invalid";
  readonly discoveryError: string | null;
}

export interface KernelBindingSummary {
  readonly schemaCid: string;
  readonly path: string;
  readonly appCid: string;
  readonly kind: NodeKind;
}

export interface KernelBindingResolution {
  readonly target: string | null;
  readonly schemaCid: string;
  readonly appCid: string | null;
  readonly bindingPath: string;
}

export function mapKernelError(cause: unknown, context?: string): never {
  if (cause instanceof HostError) throw cause;
  if (isHostFailureError(cause)) {
    const prefix = context ? `${context}: ` : "";
    const meta: Record<string, unknown> = {
      status: cause.httpStatus,
      kernelCode: cause.code,
      detail: cause.detail,
    };
    if (
      cause.code === "content.headConflict" ||
      cause.code === "content.pathConflict"
    ) {
      const detailText =
        cause.detail?.kind === "head"
          ? ` (actual HEAD: ${cause.detail.actual})`
          : cause.detail?.kind === "path"
            ? ` (actual CID at path: ${cause.detail.actual ?? "<absent>"})`
            : "";
      throw new HostError(
        `${prefix}CAS conflict (${cause.code}): ${cause.message}${detailText}`,
        3,
        "CONFLICT",
        "state",
        meta,
      );
    }
    if (cause.code === "content.notFound") {
      throw new HostError(
        `${prefix}Not found: ${cause.message}`,
        1,
        "NOT_FOUND",
        "state",
        meta,
      );
    }
    if (cause.code === "content.wrongKind") {
      throw new HostError(
        `${prefix}Wrong node kind: ${cause.message}`,
        1,
        "WRONG_KIND",
        "state",
        meta,
      );
    }
    throw new HostError(
      `${prefix}${cause.code}: ${cause.message}`,
      1,
      cause.code,
      "state",
      meta,
    );
  }
  throw cause;
}

export function normalizeKernelPath(
  raw: string,
  options: { allowRoot?: boolean } = {},
): string {
  const path = raw.startsWith("/") ? raw : `/${raw.replace(/\/$/, "")}`;
  return validateKernelPath(path, options.allowRoot ?? true);
}

function validateKernelPath(path: string, allowRoot: boolean): string {
  if (!allowRoot && path === "/") syntax("Path must not be the root '/'.");
  const error = contentPathError(path);
  if (error) syntax(error);
  return path;
}

function decodeIpfsSubpath(rawPath: string): string {
  if (rawPath === "/") return "/";
  return rawPath
    .split("/")
    .map((segment) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return syntax("Invalid percent-encoding in ipfs:// subpath.");
      }
      if (decoded.includes("/"))
        syntax("Encoded slash in ipfs:// path segment.");
      return decoded;
    })
    .join("/");
}

export function parseKernelTarget(
  raw?: string,
  options: { allowRoot?: boolean; allowEmpty?: boolean } = {},
): Target {
  const allowRoot = options.allowRoot ?? true;
  const allowEmpty = options.allowEmpty ?? true;
  if (raw === undefined || raw === "") {
    if (!allowEmpty) {
      syntax("Target path or CID is required.");
    }
    return { root: null, path: normalizeKernelPath("/", { allowRoot }) };
  }
  if (raw.startsWith("ipfs://")) {
    if (hasInvalidPathCharacters(raw) || /[ #?]/u.test(raw)) {
      syntax("Invalid unescaped character in ipfs:// target.");
    }
    const rest = raw.slice("ipfs://".length);
    const slash = rest.indexOf("/");
    const cidPart = slash === -1 ? rest : rest.slice(0, slash);
    const pathPart = slash === -1 ? "/" : rest.slice(slash);
    const root = exactCid(cidPart, true);
    return {
      root,
      path: validateKernelPath(decodeIpfsSubpath(pathPart), allowRoot),
    };
  }
  if (/^\s*[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    syntax(
      `Unsupported URI scheme in "${raw}". Use a tree path (/path) or ipfs://<cid>[/<subpath>].`,
    );
  }
  if (!raw.includes("/")) {
    try {
      const parsedCid = CID.parse(raw);
      return { root: parsedCid.toV1().toString(), path: "/" };
    } catch {
      // Not a bare CID; treat as a root-relative tree path segment.
    }
  }
  return { root: null, path: normalizeKernelPath(raw, { allowRoot }) };
}

function encodeCarBytes(
  rootCid: CID,
  blocks: ReadonlyMap<string, Uint8Array>,
  orderedKeys: readonly string[],
): Uint8Array {
  const root = rootCid.toV1();
  const entries: { cid: CID; bytes: Uint8Array }[] = [];
  let totalBytes = headerLength({ roots: [root] });
  for (const key of orderedKeys) {
    const bytes = blocks.get(key);
    if (!bytes) {
      throw new HostError(`Missing block ${key} while building CAR.`);
    }
    const block = { cid: CID.parse(key).toV1(), bytes };
    totalBytes += blockLength(block);
    entries.push(block);
  }
  const writer = createWriter(new ArrayBuffer(totalBytes), { roots: [root] });
  for (const block of entries) {
    writer.write(block);
  }
  return writer.close();
}

function dagPbChildren(cid: CID, bytes: Uint8Array): CID[] {
  if (cid.code !== dagPb.code) return [];
  const node = dagPb.decode(bytes);
  return node.Links.map((link) => link.Hash.toV1());
}

/**
 * Incrementally uploads a DAG rooted at `rootCid` to `ipab-kernel` using
 * ABI §4.3 `content.probe` pruning:
 * - `complete`: skips the node and its entire reachable closure
 * - `partial`: skips uploading this block but probes its `dag-pb` links
 * - `missing`: includes this block in the delta CAR and probes its links
 *
 * Only `raw` (0x55) and `dag-pb` (0x70) blocks reachable from `rootCid` are
 * uploaded; unlinked standalone blocks (such as `dag-cbor` schema blocks in
 * local Bundle CARs) are automatically excluded.
 */
export async function uploadCarWithProbe(
  client: ContentClient,
  rootCidInput: CID,
  blocks: ReadonlyMap<string, Uint8Array>,
  options: KernelContentOptions = {},
): Promise<ProbeUploadResult> {
  const rootCid = rootCidInput.toV1();
  const rootKey = rootCid.toString();
  if (!blocks.has(rootKey)) {
    throw new HostError(`CAR is missing root block ${rootKey}.`);
  }

  const callOpts = options.signal ? { signal: options.signal } : undefined;
  const visited = new Set<string>([rootKey]);
  const missingKeys: string[] = [];
  let skippedComplete = 0;
  let rootComplete = false;
  let lastProtectedUntil = "";
  let frontier: CID[] = [rootCid];

  while (frontier.length > 0) {
    options.signal?.throwIfAborted();
    const nextFrontier: CID[] = [];
    for (
      let offset = 0;
      offset < frontier.length;
      offset += PROBE_BATCH_LIMIT
    ) {
      const batch = frontier.slice(offset, offset + PROBE_BATCH_LIMIT);
      const batchKeys = batch.map((cid) => cid.toString());
      const availability = await client.content.probe(
        { cids: batchKeys },
        callOpts,
      );
      lastProtectedUntil = availability.protectedUntil;

      for (let i = 0; i < batch.length; i++) {
        const cid = batch[i]!;
        const key = batchKeys[i]!;
        const state = availability.states[i];

        if (state === "complete") {
          skippedComplete += 1;
          if (key === rootKey) {
            rootComplete = true;
          }
          continue;
        }

        const bytes = blocks.get(key);
        if (!bytes) {
          throw new HostError(`Missing block ${key} in local DAG closure.`);
        }
        if (cid.code !== dagPb.code && cid.code !== RAW_CODEC) {
          throw new HostError(
            `Unsupported block codec 0x${cid.code.toString(16)} for ${key}; kernel content tree accepts only raw and dag-pb.`,
          );
        }

        if (state === "missing") {
          missingKeys.push(key);
        }

        for (const child of dagPbChildren(cid, bytes)) {
          const childKey = child.toString();
          if (!visited.has(childKey)) {
            visited.add(childKey);
            nextFrontier.push(child);
          }
        }
      }
    }
    frontier = nextFrontier;
  }

  if (rootComplete) {
    return {
      cid: rootKey,
      protectedUntil: lastProtectedUntil,
      uploadedBlocks: 0,
      skippedComplete,
      totalBlocks: visited.size,
    };
  }

  if (missingKeys.length === 0) {
    const reprobe = await client.content.probe({ cids: [rootKey] }, callOpts);
    if (reprobe.states[0] === "complete") {
      return {
        cid: rootKey,
        protectedUntil: reprobe.protectedUntil,
        uploadedBlocks: 0,
        skippedComplete: skippedComplete + 1,
        totalBlocks: visited.size,
      };
    }
    const fallbackKeys = [...visited];
    const fallbackCar = encodeCarBytes(rootCid, blocks, fallbackKeys);
    const receipt = await client.uploadCar(fallbackCar, callOpts);
    return {
      cid: receipt.cid,
      protectedUntil: receipt.protectedUntil,
      uploadedBlocks: fallbackKeys.length,
      skippedComplete,
      totalBlocks: visited.size,
    };
  }

  const deltaCar = encodeCarBytes(rootCid, blocks, missingKeys);
  const receipt = await client.uploadCar(deltaCar, callOpts);
  return {
    cid: receipt.cid,
    protectedUntil: receipt.protectedUntil,
    uploadedBlocks: missingKeys.length,
    skippedComplete,
    totalBlocks: visited.size,
  };
}

async function readStreamToBuffer(
  stream: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  return Buffer.concat(chunks, total);
}

async function decodeCarStreamToBlocks(
  stream: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<{ root: CID; blocks: Map<string, Uint8Array> }> {
  const iterator = await CarBlockIterator.fromIterable(stream);
  const roots = await iterator.getRoots();
  if (roots.length !== 1) {
    throw new HostError("Kernel CAR response must contain exactly one root.");
  }
  const blocks = new Map<string, Uint8Array>();
  for await (const block of iterator) {
    signal?.throwIfAborted();
    const hash = await sha256.digest(block.bytes);
    if (
      block.cid.multihash.code !== sha256.code ||
      hash.digest.length !== block.cid.multihash.digest.length ||
      !hash.digest.every((b, idx) => b === block.cid.multihash.digest[idx])
    ) {
      throw new HostError(
        `Corrupt block digest in CAR for ${block.cid.toString()}.`,
      );
    }
    blocks.set(block.cid.toV1().toString(), block.bytes);
  }
  return { root: roots[0]!.toV1(), blocks };
}

async function buildPlainDirectoryBlocks(
  dirPath: string,
  options: KernelContentOptions = {},
): Promise<{ root: CID; blocks: Map<string, Uint8Array> }> {
  const candidates: {
    path: string;
    content?: AsyncIterable<Uint8Array>;
  }[] = [];

  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    options.signal?.throwIfAborted();
    const entries = (await readdir(absDir, { withFileTypes: true })).map(
      ({ name }) => ({ disk: name, logical: name.normalize("NFC") }),
    );
    entries.sort((a, b) =>
      a.logical < b.logical ? -1 : a.logical > b.logical ? 1 : 0,
    );
    for (const [index, entry] of entries.entries()) {
      if (entry.logical === entries[index + 1]?.logical) {
        throw new HostError(
          `Directory contains NFC-colliding names: ${entry.logical}`,
          2,
          "PATH_INVALID",
        );
      }
      const absChild = join(absDir, entry.disk);
      const relChild = relPrefix
        ? `${relPrefix}/${entry.logical}`
        : entry.logical;
      const pathError = contentPathError(`/${relChild}`);
      if (pathError) throw new HostError(pathError, 2, "PATH_INVALID");
      const stat = await lstat(absChild);
      if (stat.isSymbolicLink()) {
        throw new HostError(
          `Directory upload does not allow symbolic links: ${relChild}`,
        );
      }
      if (stat.isDirectory()) {
        candidates.push({ path: relChild });
        await walk(absChild, relChild);
      } else if (stat.isFile()) {
        candidates.push({
          path: relChild,
          content: (async function* () {
            yield* createReadStream(absChild);
          })(),
        });
      }
    }
  };

  await walk(dirPath, "");
  if (candidates.length === 0) {
    const emptyBytes = dagPb.encode(
      dagPb.prepare({
        Data: new UnixFS({ type: "directory" }).marshal(),
        Links: [],
      }),
    );
    const root = CID.createV1(dagPb.code, await sha256.digest(emptyBytes));
    return { root, blocks: new Map([[root.toString(), emptyBytes]]) };
  }

  candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const blocks = new Map<string, Uint8Array>();
  const put = async (
    cid: CID,
    value: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<CID> => {
    options.signal?.throwIfAborted();
    const parts: Uint8Array[] = [];
    let len = 0;
    for await (const part of value instanceof Uint8Array ? [value] : value) {
      parts.push(part);
      len += part.byteLength;
    }
    const merged = new Uint8Array(len);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    blocks.set(cid.toV1().toString(), merged);
    return cid;
  };

  let root: CID | undefined;
  for await (const entry of importer(
    candidates,
    { put },
    {
      cidVersion: 1,
      rawLeaves: true,
      wrapWithDirectory: true,
      reduceSingleLeafToSelf: false,
      shardSplitThresholdBytes: 262_144,
      shardSplitStrategy: "block-bytes",
      shardFanoutBits: 8,
      fileImportConcurrency: 1,
      blockWriteConcurrency: 1,
      chunker: fixedSize({ chunkSize: 262_144 }),
      layout: balanced({ maxChildrenPerNode: 174 }),
    },
  )) {
    root = entry.cid.toV1();
  }
  if (!root) {
    throw new HostError("Failed to encode UnixFS directory.");
  }
  return { root, blocks };
}

async function buildDirectoryBlocks(
  dirPath: string,
  options: KernelContentOptions = {},
): Promise<{
  root: CID;
  blocks: Map<string, Uint8Array>;
  schemaCid: string | null;
  validation: EntryValidation | null;
}> {
  let hasManifest = false;
  try {
    const manifestStat = await lstat(join(dirPath, ".bundle.yaml"));
    hasManifest = manifestStat.isFile();
  } catch (cause) {
    if (!nodeError(cause, "ENOENT")) throw cause;
  }

  if (hasManifest) {
    const encoded = await encodeBundleCar(
      await selectedTree(dirPath, undefined, undefined, options),
      options,
    );
    try {
      const decoded = await decodeCarStreamToBlocks(
        streamChunks(encoded.stream, options),
        options.signal,
      );
      return {
        root: encoded.cid.toV1(),
        blocks: decoded.blocks,
        schemaCid: encoded.schema.cid.toString(),
        validation: encoded.validation,
      };
    } finally {
      await encoded.close();
    }
  }

  const plain = await buildPlainDirectoryBlocks(dirPath, options);
  return {
    root: plain.root,
    blocks: plain.blocks,
    schemaCid: null,
    validation: null,
  };
}

// ── fs ls / stat / cat / get / set / rm ───────────────────────────────────────

export async function fsLs(
  client: ContentClient,
  target: Target,
  options: KernelContentOptions & {
    readonly all?: boolean;
    readonly recursive?: boolean;
  } = {},
): Promise<KernelFsListResult> {
  const callOpts = options.signal ? { signal: options.signal } : undefined;
  const includeHidden = Boolean(options.all);
  const recursive = Boolean(options.recursive);

  const listAllPages = async (
    pageTarget: Target,
  ): Promise<{ rootCid: string; cid: string; entries: Entry[] }> => {
    let after: string | null = null;
    let currentTarget: Target = pageTarget;
    let capturedRootCid = "";
    let capturedCid = "";
    const collected: Entry[] = [];

    for (;;) {
      options.signal?.throwIfAborted();
      const page = await client.content.list(
        { target: currentTarget, after, limit: LIST_PAGE_LIMIT },
        callOpts,
      );
      if (!capturedRootCid) {
        capturedRootCid = page.rootCid;
        capturedCid = page.cid;
      }
      collected.push(...page.entries);
      if (page.next === null) break;
      after = page.next;
      // ABI §4.2 continuation: pin to the directory CID returned on the page.
      currentTarget = { root: page.cid, path: "/" };
    }
    return { rootCid: capturedRootCid, cid: capturedCid, entries: collected };
  };

  try {
    const top = await listAllPages(target);
    const results: KernelFsListEntry[] = [];

    const appendEntries = async (
      entries: readonly Entry[],
      prefix: string,
    ): Promise<void> => {
      for (const entry of entries) {
        if (!includeHidden && entry.name.startsWith(".")) continue;
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        results.push({
          name: entry.name,
          path: relPath,
          cid: entry.cid,
          kind: entry.kind,
        });
        if (
          recursive &&
          (entry.kind === "directory" || entry.kind === "bundle")
        ) {
          const childPage = await listAllPages({ root: entry.cid, path: "/" });
          await appendEntries(childPage.entries, relPath);
        }
      }
    };

    await appendEntries(top.entries, "");
    return {
      rootCid: top.rootCid,
      cid: top.cid,
      path: target.path,
      recursive,
      entries: results,
    };
  } catch (cause) {
    mapKernelError(cause, "fs ls");
  }
}

function inspectionToStat(
  inspection: Inspection,
  path: string,
): KernelFsStatResult {
  const { node } = inspection;
  switch (node.kind) {
    case "file":
    case "block":
      return {
        rootCid: inspection.rootCid,
        cid: inspection.cid,
        path,
        kind: node.kind,
        size: Number(node.size),
        entries: null,
        isBundle: false,
        invalidManifest: false,
        tid: null,
        manifestCid: null,
        manifest: null,
      };
    case "directory":
      return {
        rootCid: inspection.rootCid,
        cid: inspection.cid,
        path,
        kind: "directory",
        size: null,
        entries: Number(node.entries),
        isBundle: false,
        invalidManifest: node.invalidManifest,
        tid: null,
        manifestCid: null,
        manifest: null,
      };
    case "bundle":
      return {
        rootCid: inspection.rootCid,
        cid: inspection.cid,
        path,
        kind: "bundle",
        size: null,
        entries: Number(node.entries),
        isBundle: true,
        invalidManifest: false,
        tid: node.tid,
        manifestCid: node.manifestCid,
        manifest: node.manifest,
      };
  }
}

export async function fsStat(
  client: ContentClient,
  target: Target,
  options: KernelContentOptions = {},
): Promise<KernelFsStatResult> {
  const callOpts = options.signal ? { signal: options.signal } : undefined;
  try {
    const inspection = await client.content.inspect({ target }, callOpts);
    return inspectionToStat(inspection, target.path);
  } catch (cause) {
    mapKernelError(cause, "fs stat");
  }
}

export async function fsCat(
  client: ContentClient,
  target: Target,
  options: KernelContentOptions & {
    readonly entry?: boolean;
    readonly offset?: number;
    readonly bytes?: number;
  } = {},
): Promise<KernelFsCatResult> {
  const callOpts = options.signal ? { signal: options.signal } : undefined;
  try {
    const inspection = await client.content.inspect({ target }, callOpts);
    let downloadTarget: Target = { root: inspection.cid, path: "/" };
    let effectivePath = target.path;

    if (inspection.node.kind === "bundle" && options.entry) {
      const entryPath = normalizeKernelPath(inspection.node.manifest.entry);
      downloadTarget = { root: inspection.cid, path: entryPath };
      effectivePath =
        target.path === "/" ? entryPath : `${target.path}${entryPath}`;
    } else if (
      inspection.node.kind === "directory" ||
      inspection.node.kind === "bundle"
    ) {
      throw new HostError(
        inspection.node.kind === "bundle"
          ? "Target is a Bundle directory. Pass --entry to read its manifest entry file."
          : "Target is a directory; fs cat requires a file.",
        1,
        "WRONG_KIND",
      );
    }

    let range: ByteRange | undefined;
    if (options.offset !== undefined || options.bytes !== undefined) {
      const start = options.offset ?? 0;
      if (options.bytes !== undefined) {
        if (options.bytes === 0) {
          return {
            rootCid: inspection.rootCid,
            nodeCid: inspection.cid,
            path: effectivePath,
            status: 200,
            contentLength: 0,
            contentRange: null,
            bytes: new Uint8Array(),
          };
        }
        range = { start, end: start + options.bytes - 1 };
      } else {
        range = { start };
      }
    }

    const download = await client.downloadFile({
      target: downloadTarget,
      ...(range !== undefined ? { range } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const bytes = await readStreamToBuffer(download.stream, options.signal);
    return {
      rootCid: inspection.rootCid,
      nodeCid: download.nodeCid,
      path: effectivePath,
      status: download.status,
      contentLength: download.contentLength,
      contentRange: download.contentRange,
      bytes,
    };
  } catch (cause) {
    mapKernelError(cause, "fs cat");
  }
}

function assertSafeChildSegment(name: string): void {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    isWindowsReservedDeviceName(name)
  ) {
    throw new HostError(
      `Unsafe export path segment "${name}".`,
      2,
      "PATH_INVALID",
    );
  }
}

async function assertNoSymlinkAncestors(
  targetPath: string,
  allowLeafFile = false,
): Promise<void> {
  for (let current = targetPath; ; current = dirname(current)) {
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        throw new HostError(
          "Download destination must not cross a symbolic link.",
          1,
          "DESTINATION_UNSAFE",
        );
      }
      if (!stat.isDirectory() && !(allowLeafFile && current === targetPath)) {
        throw new HostError(
          "Download destination must not cross a file.",
          1,
          "DESTINATION_EXISTS",
        );
      }
    } catch (cause) {
      if (!nodeError(cause, "ENOENT") && !nodeError(cause, "ENOTDIR")) {
        throw cause;
      }
    }
    if (dirname(current) === current) break;
  }
}

function deriveSingleFileName(
  sourcePath: string | undefined,
  cid: string,
): string {
  const rawName = sourcePath?.split("/").filter(Boolean).at(-1);
  if (rawName) {
    assertSafeChildSegment(rawName);
    return relativePath(rawName);
  }
  return `${cid}.bin`;
}

function resolveDownloadDestination(output: string): string {
  const destination = resolve(output);
  if (process.platform === "win32") {
    for (const segment of destination
      .slice(parse(destination).root.length)
      .split(sep)) {
      if (segment) relativePath(segment);
    }
  }
  return destination;
}

function readUnixfsFileBytes(
  cid: CID,
  blocks: ReadonlyMap<string, Uint8Array>,
  depth = 0,
): Uint8Array {
  if (depth > 1024) {
    throw new HostError("UnixFS file DAG exceeds maximum depth.");
  }
  const key = cid.toV1().toString();
  const blockBytes = blocks.get(key);
  if (!blockBytes) {
    throw new HostError(`Missing block ${key} while extracting file.`);
  }
  if (cid.code === RAW_CODEC) {
    return blockBytes;
  }
  if (cid.code !== dagPb.code) {
    throw new HostError(`Unexpected codec 0x${cid.code.toString(16)} in file.`);
  }
  const node = dagPb.decode(blockBytes);
  const unixfs = node.Data ? UnixFS.unmarshal(node.Data) : undefined;
  const parts: Uint8Array[] = [];
  if (unixfs?.data && unixfs.data.byteLength > 0) {
    parts.push(unixfs.data);
  }
  for (const link of node.Links) {
    parts.push(readUnixfsFileBytes(link.Hash, blocks, depth + 1));
  }
  return Buffer.concat(parts);
}

function extractUnixfsDirectory(
  rootCid: CID,
  blocks: ReadonlyMap<string, Uint8Array>,
): { directories: string[]; files: Map<string, Uint8Array> } {
  const directories: string[] = [];
  const files = new Map<string, Uint8Array>();
  const tracker = new CaseCollisionTracker("export path");

  const walk = (cid: CID, prefix: string, depth: number): void => {
    if (depth > 1024) {
      throw new HostError("UnixFS directory DAG exceeds maximum depth.");
    }
    const key = cid.toV1().toString();
    const blockBytes = blocks.get(key);
    if (!blockBytes) {
      throw new HostError(`Missing block ${key} while extracting directory.`);
    }
    if (cid.code !== dagPb.code) {
      throw new HostError(`Expected dag-pb directory block for ${key}.`);
    }
    const node = dagPb.decode(blockBytes);
    const unixfs = node.Data ? UnixFS.unmarshal(node.Data) : undefined;
    const isHamt = unixfs?.type === "hamt-sharded-directory";

    for (const link of node.Links) {
      const rawName = link.Name ?? "";
      if (isHamt && rawName.length === 2) {
        // HAMT sub-shard bucket: stay at same logical directory prefix.
        walk(link.Hash, prefix, depth + 1);
        continue;
      }
      const name = isHamt ? rawName.slice(2) : rawName;
      assertSafeChildSegment(name);
      const childRel = prefix ? `${prefix}/${name}` : name;
      relativePath(childRel);
      const childCid = link.Hash.toV1();
      const childBytes = blocks.get(childCid.toString());
      if (!childBytes) {
        throw new HostError(
          `Missing block ${childCid.toString()} for ${childRel}.`,
        );
      }
      let isSubdir = false;
      if (childCid.code === dagPb.code) {
        const childNode = dagPb.decode(childBytes);
        const childUnixfs = childNode.Data
          ? UnixFS.unmarshal(childNode.Data)
          : undefined;
        isSubdir =
          childUnixfs?.type === "directory" ||
          childUnixfs?.type === "hamt-sharded-directory";
      }
      if (isSubdir) {
        tracker.add(childRel, "directory");
        directories.push(childRel);
        walk(childCid, childRel, depth + 1);
      } else {
        tracker.add(childRel, "file");
        files.set(childRel, readUnixfsFileBytes(childCid, blocks, depth + 1));
      }
    }
  };

  walk(rootCid, "", 0);
  return { directories, files };
}

async function commitExclusiveTempFile(
  tempPath: string,
  destination: string,
): Promise<void> {
  try {
    // Hard-link fails with EEXIST atomically if destination already exists on both POSIX and Windows.
    await link(tempPath, destination);
    await unlink(tempPath).catch(() => {});
  } catch (cause) {
    if (nodeError(cause, "EEXIST")) {
      throw new HostError(
        `Download destination already exists: ${destination}`,
        1,
        "DESTINATION_EXISTS",
      );
    }
    // Fallback if filesystem doesn't support hard links (EXDEV/EPERM/ENOTSUP): verify absence then rename.
    if (
      nodeError(cause, "EPERM") ||
      nodeError(cause, "ENOTSUP") ||
      nodeError(cause, "EXDEV")
    ) {
      let exists = false;
      try {
        await lstat(destination);
        exists = true;
      } catch (statErr) {
        if (!nodeError(statErr, "ENOENT")) throw statErr;
      }
      if (exists) {
        throw new HostError(
          `Download destination already exists: ${destination}`,
          1,
          "DESTINATION_EXISTS",
        );
      }
      await rename(tempPath, destination);
      return;
    }
    throw cause;
  }
}

export async function fsGet(
  client: ContentClient,
  target: Target,
  options: KernelContentOptions & {
    readonly output?: string;
    readonly car?: boolean;
  } = {},
): Promise<KernelFsGetResult> {
  const callOpts = options.signal ? { signal: options.signal } : undefined;
  try {
    const inspection = await client.content.inspect({ target }, callOpts);
    const kind = inspection.node.kind;

    if (options.car || kind === "file" || kind === "block") {
      const destination = resolveDownloadDestination(
        options.output ?? deriveSingleFileName(target.path, inspection.cid),
      );
      await assertNoSymlinkAncestors(destination, true);
      // Fast-fail before streaming if destination already exists.
      try {
        await lstat(destination);
        throw new HostError(
          `Download destination already exists: ${destination}`,
          1,
          "DESTINATION_EXISTS",
        );
      } catch (statErr) {
        if (!nodeError(statErr, "ENOENT")) throw statErr;
      }

      const parentDir = dirname(destination);
      await mkdir(parentDir, { recursive: true });
      const tempPath = join(
        parentDir,
        `.ipab-get-${String(process.pid)}-${randomBytes(6).toString("hex")}.part`,
      );

      const request = {
        target: { root: inspection.cid, path: "/" },
        ...(options.signal ? { signal: options.signal } : {}),
      };
      const download = options.car
        ? await client.downloadCar(request)
        : await client.downloadFile(request);

      let bytesWritten = 0;
      const writer = createWriteStream(tempPath, { flags: "wx" });
      try {
        await pipeline(
          async function* () {
            for await (const chunk of download.stream) {
              options.signal?.throwIfAborted();
              const buf =
                chunk instanceof Uint8Array
                  ? chunk
                  : Buffer.from(chunk as string);
              bytesWritten += buf.byteLength;
              yield buf;
            }
          },
          writer,
          ...(options.signal ? [{ signal: options.signal }] : []),
        );
        if (
          "contentLength" in download &&
          bytesWritten !== download.contentLength
        ) {
          throw new HostError(
            `Incomplete file download: expected ${String(download.contentLength)} bytes, received ${String(bytesWritten)}.`,
            1,
            "INCOMPLETE_DOWNLOAD",
          );
        }
        await commitExclusiveTempFile(tempPath, destination);
      } catch (err) {
        download.stream.destroy();
        writer.destroy();
        await unlink(tempPath).catch(() => {});
        throw err;
      }
      return {
        rootCid: inspection.rootCid,
        cid: inspection.cid,
        kind,
        destination,
        filesWritten: 1,
        bytesWritten,
      };
    }

    const defaultDirName = () => {
      const name = target.path.split("/").at(-1);
      if (!name) return inspection.cid;
      assertSafeChildSegment(name);
      return relativePath(name);
    };
    const destination = resolveDownloadDestination(
      options.output ?? defaultDirName(),
    );
    await assertNoSymlinkAncestors(destination, false);

    const download = await client.downloadCar({
      target: { root: inspection.cid, path: "/" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const decoded = await decodeCarStreamToBlocks(
      download.stream,
      options.signal,
    );
    const { directories, files } = extractUnixfsDirectory(
      decoded.root,
      decoded.blocks,
    );
    let bytesWritten = 0;
    for (const content of files.values()) {
      bytesWritten += content.byteLength;
    }

    await scaffoldFiles(destination, files, {
      directories,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    return {
      rootCid: inspection.rootCid,
      cid: inspection.cid,
      kind,
      destination,
      filesWritten: files.size,
      bytesWritten,
    };
  } catch (cause) {
    mapKernelError(cause, "fs get");
  }
}

async function resolveAndUploadSource(
  client: ContentClient,
  source: string,
  options: KernelContentOptions = {},
): Promise<{ cid: string; upload: ProbeUploadResult | null }> {
  const callOpts = options.signal ? { signal: options.signal } : undefined;

  // 1. Check if `source` is a bare CID already in the kernel.
  if (!source.includes("/") && !source.includes("\\")) {
    try {
      const parsed = CID.parse(source);
      return { cid: parsed.toV1().toString(), upload: null };
    } catch {
      // Not a CID; treat as local filesystem path.
    }
  }

  const absPath = resolve(source);
  let stat;
  try {
    stat = await lstat(absPath);
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) {
      throw new HostError(
        `Source does not exist: ${absPath}. Pass a local file, directory, .car file, or CID.`,
        1,
        "NOT_FOUND",
      );
    }
    throw cause;
  }

  if (stat.isSymbolicLink()) {
    throw new HostError(
      `Source must not be a symbolic link: ${absPath}`,
      1,
      "PATH_INVALID",
    );
  }

  await assertNotPrivateSource(absPath, stat.isDirectory(), options.signal);

  if (stat.isDirectory()) {
    const built = await buildDirectoryBlocks(absPath, options);
    const upload = await uploadCarWithProbe(
      client,
      built.root,
      built.blocks,
      options,
    );
    return { cid: upload.cid, upload };
  }

  if (stat.isFile() && absPath.toLowerCase().endsWith(".car")) {
    const car = await readCar(absPath, options);
    const upload = await uploadCarWithProbe(
      client,
      car.root,
      car.blocks,
      options,
    );
    return { cid: upload.cid, upload };
  }

  if (stat.isFile()) {
    const receipt = await client.uploadFile(
      createReadStream(absPath),
      callOpts,
    );
    return {
      cid: receipt.cid,
      upload: {
        cid: receipt.cid,
        protectedUntil: receipt.protectedUntil,
        uploadedBlocks: 1,
        skippedComplete: 0,
        totalBlocks: 1,
      },
    };
  }

  throw new HostError(
    `Unsupported source type at ${absPath}.`,
    1,
    "PATH_INVALID",
  );
}

export async function fsSet(
  client: ContentClient,
  rawPath: string,
  source: string,
  options: KernelContentOptions & {
    readonly replace?: boolean;
    readonly expect?: string;
    readonly expectedHead?: string | null;
  } = {},
): Promise<KernelFsSetResult> {
  const path = normalizeKernelPath(rawPath, { allowRoot: false });
  const callOpts = options.signal ? { signal: options.signal } : undefined;
  const expect: Condition =
    options.expect !== undefined
      ? { kind: "equal", cid: exactCid(options.expect, true) }
      : options.replace
        ? { kind: "any" }
        : { kind: "absent" };

  try {
    const { cid, upload } = await resolveAndUploadSource(
      client,
      source,
      options,
    );
    const commit = await client.content.commit(
      {
        expectedHead:
          options.expectedHead !== undefined && options.expectedHead !== null
            ? exactCid(options.expectedHead, true)
            : null,
        changes: [{ kind: "bind", path, cid, expect }],
      },
      callOpts,
    );
    return {
      path,
      cid,
      headCid: commit.headCid,
      previousHead: commit.previousHead,
      cursor: commit.cursor,
      upload,
    };
  } catch (cause) {
    mapKernelError(cause, "fs set");
  }
}

export async function fsRm(
  client: ContentClient,
  rawPath: string,
  options: KernelContentOptions & {
    readonly expect?: string;
    readonly expectedHead?: string | null;
  } = {},
): Promise<KernelFsRmResult> {
  const path = normalizeKernelPath(rawPath, { allowRoot: false });
  const callOpts = options.signal ? { signal: options.signal } : undefined;
  const expect: Condition =
    options.expect !== undefined
      ? { kind: "equal", cid: exactCid(options.expect, true) }
      : { kind: "any" };

  try {
    const commit = await client.content.commit(
      {
        expectedHead:
          options.expectedHead !== undefined && options.expectedHead !== null
            ? exactCid(options.expectedHead, true)
            : null,
        changes: [{ kind: "remove", path, expect }],
      },
      callOpts,
    );
    return {
      path,
      headCid: commit.headCid,
      previousHead: commit.previousHead,
      cursor: commit.cursor,
    };
  } catch (cause) {
    mapKernelError(cause, "fs rm");
  }
}

// ── bundle inspect / import on kernel ─────────────────────────────────────────

export async function bundleInspectKernel(
  client: ContentClient,
  target: Target,
  options: KernelContentOptions = {},
): Promise<InspectResult> {
  const callOpts = options.signal ? { signal: options.signal } : undefined;
  try {
    const inspection = await client.content.inspect({ target }, callOpts);
    const download = await client.downloadCar({
      target: { root: inspection.cid, path: "/" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const decoded = await decodeCarStreamToBlocks(
      download.stream,
      options.signal,
    );
    const bundle = await openBundle(decoded.root, {
      resolveCid: (cid) => {
        const bytes = decoded.blocks.get(cid.toV1().toString());
        if (!bytes) {
          return Promise.reject(
            new HostError(`Missing block ${cid.toString()} in kernel CAR.`),
          );
        }
        return Promise.resolve(bytes);
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return {
      kind: "content-bundle",
      sourceKind: "cid",
      cid: inspection.cid,
      schemaCid: bundle.schema.cid.toString(),
      manifest: bundle.manifest,
      type: bundle.schema.type,
      validation: {
        definition: "valid",
        storage: "verified",
        entry: bundle.validation,
      },
    };
  } catch (cause) {
    mapKernelError(cause, "bundle inspect");
  }
}

export async function bundleImportKernel(
  client: ContentClient,
  source: string,
  options: KernelContentOptions = {},
): Promise<ImportResult> {
  const absPath = resolve(source);
  const stat = await lstat(absPath);
  if (stat.isSymbolicLink()) {
    throw new HostError(
      "Import requires a regular .car file or Bundle directory, not a symbolic link.",
    );
  }
  try {
    if (stat.isDirectory()) {
      const encoded = await encodeBundleCar(
        await selectedTree(absPath, undefined, undefined, options),
        options,
      );
      try {
        const decoded = await decodeCarStreamToBlocks(
          streamChunks(encoded.stream, options),
          options.signal,
        );
        const upload = await uploadCarWithProbe(
          client,
          encoded.cid,
          decoded.blocks,
          options,
        );
        return {
          kind: "bundle-import",
          cid: upload.cid,
          schemaCid: encoded.schema.cid.toString(),
          source: absPath,
          uploadedBlocks: upload.uploadedBlocks,
          skippedComplete: upload.skippedComplete,
          totalBlocks: upload.totalBlocks,
          protectedUntil: upload.protectedUntil,
          validation: encoded.validation,
        };
      } finally {
        await encoded.close();
      }
    }

    if (!stat.isFile() || !absPath.toLowerCase().endsWith(".car")) {
      throw new HostError(
        "Import requires a regular .car file or Bundle directory.",
      );
    }

    await assertNotPrivateSource(absPath, false, options.signal);
    const car = await readCar(absPath, options);
    const bundle = await openBundle(car.root, {
      resolveCid: car.resolveCid,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const upload = await uploadCarWithProbe(
      client,
      car.root,
      car.blocks,
      options,
    );
    return {
      kind: "bundle-import",
      cid: upload.cid,
      schemaCid: bundle.schema.cid.toString(),
      source: absPath,
      uploadedBlocks: upload.uploadedBlocks,
      skippedComplete: upload.skippedComplete,
      totalBlocks: upload.totalBlocks,
      protectedUntil: upload.protectedUntil,
      validation: bundle.validation,
    };
  } catch (cause) {
    mapKernelError(cause, "bundle import");
  }
}

// ── App & Binding catalog on single tree (/ipab/apps, /ipab/bindings) ─────────

function assertCatalogSegment(name: string, label: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    syntax(`Invalid ${label} "${name}".`);
  }
  return trimmed;
}

export async function appList(
  client: ContentClient,
  options: KernelContentOptions = {},
): Promise<readonly KernelAppSummary[]> {
  let listing: KernelFsListResult;
  try {
    listing = await fsLs(
      client,
      { root: null, path: KERNEL_APPS_PATH },
      options,
    );
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "NOT_FOUND") {
      return [];
    }
    throw cause;
  }

  const apps: KernelAppSummary[] = [];
  for (const entry of listing.entries) {
    const stat = await fsStat(client, { root: entry.cid, path: "/" }, options);
    apps.push({
      name: entry.name,
      path: `${KERNEL_APPS_PATH}/${entry.name}`,
      cid: entry.cid,
      kind: entry.kind,
      title: stat.manifest?.title ?? null,
      description: stat.manifest?.description ?? null,
      tid: stat.tid,
    });
  }
  return apps;
}

export async function appInspect(
  client: ContentClient,
  ref: string,
  options: KernelContentOptions = {},
): Promise<KernelAppDetail> {
  let target: Target;
  let appName = "";
  let appPath = "";
  try {
    const cid = CID.parse(ref.trim()).toV1().toString();
    target = { root: cid, path: "/" };
  } catch {
    const name = assertCatalogSegment(ref, "App name");
    appName = name;
    appPath = `${KERNEL_APPS_PATH}/${name}`;
    target = { root: null, path: appPath };
  }

  const stat = await fsStat(client, target, options);
  let discovery: AppStaticDiscovery | null = null;
  let discoveryStatus: "declared" | "missing" | "invalid" = "missing";
  let discoveryError: string | null = null;

  if (stat.isBundle) {
    try {
      const download = await client.downloadCar({
        target: { root: stat.cid, path: "/" },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const decoded = await decodeCarStreamToBlocks(
        download.stream,
        options.signal,
      );
      const bundle = await openBundle(decoded.root, {
        resolveCid: (cid) => {
          const bytes = decoded.blocks.get(cid.toV1().toString());
          if (!bytes) {
            return Promise.reject(
              new HostError(`Missing block ${cid.toString()}`),
            );
          }
          return Promise.resolve(bytes);
        },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const readRes = await readDiscoveryDeclaration(bundle, options.signal);
      discoveryStatus = readRes.status;
      if (readRes.status === "declared") {
        discovery = readRes.discovery;
      } else if (readRes.status === "invalid") {
        discoveryError = readRes.error;
      }
    } catch {
      // Non-fatal: still return core App stat metadata.
    }
  }

  return {
    name: appName || stat.manifest?.title || stat.cid,
    path: appPath,
    cid: stat.cid,
    kind: stat.kind,
    title: stat.manifest?.title ?? null,
    description: stat.manifest?.description ?? null,
    tid: stat.tid,
    manifest: stat.manifest,
    discovery,
    discoveryStatus,
    discoveryError,
  };
}

export async function appSet(
  client: ContentClient,
  name: string,
  source: string,
  options: KernelContentOptions & {
    readonly replace?: boolean;
    readonly expect?: string;
    readonly expectedHead?: string | null;
  } = {},
): Promise<KernelFsSetResult> {
  const safeName = assertCatalogSegment(name, "App name");
  return fsSet(client, `${KERNEL_APPS_PATH}/${safeName}`, source, options);
}

export async function appRm(
  client: ContentClient,
  name: string,
  options: KernelContentOptions & {
    readonly expect?: string;
    readonly expectedHead?: string | null;
  } = {},
): Promise<KernelAppRmResult> {
  const safeName = assertCatalogSegment(name, "App name");
  const appPath = `${KERNEL_APPS_PATH}/${safeName}`;
  const rmResult = await fsRm(client, appPath, options);

  // Mutation is committed from this point onward; never discard the receipt if
  // post-commit reference inspection fails.
  let removedCid: string;
  try {
    const removedStat = await fsStat(
      client,
      { root: rmResult.previousHead, path: appPath },
      options,
    );
    removedCid = removedStat.cid;
  } catch (cause) {
    const bindingCheckError =
      cause instanceof Error ? cause.message : String(cause);
    return {
      ...rmResult,
      removedCid: null,
      bindingCheckStatus: "unknown",
      bindingCheckError,
      referencedByBindings: null,
      referencedByFallback: null,
      referencedByRoutes: null,
      warning: `Removed ${rmResult.path} (head: ${rmResult.headCid}), but default binding reference status is unknown because inspecting previous head ${rmResult.previousHead} failed: ${bindingCheckError}. Check bindings manually with "ipab binding list" and "ipab binding fallback inspect".`,
    };
  }

  let bindingEntries: readonly KernelFsListEntry[];
  try {
    const listing = await fsLs(
      client,
      { root: rmResult.headCid, path: KERNEL_BINDINGS_PATH },
      options,
    );
    bindingEntries = listing.entries;
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "NOT_FOUND") {
      bindingEntries = [];
    } else {
      const bindingCheckError =
        cause instanceof Error ? cause.message : String(cause);
      return {
        ...rmResult,
        removedCid,
        bindingCheckStatus: "unknown",
        bindingCheckError,
        referencedByBindings: null,
        referencedByFallback: null,
        referencedByRoutes: null,
        warning: `Removed ${rmResult.path} (CID ${removedCid}, head: ${rmResult.headCid}), but default binding reference status is unknown because listing ${KERNEL_BINDINGS_PATH} failed: ${bindingCheckError}. Check bindings manually with "ipab binding list" and "ipab binding fallback inspect".`,
      };
    }
  }

  let fallbackEntries: readonly KernelFsListEntry[];
  try {
    const openListing = await fsLs(
      client,
      { root: rmResult.headCid, path: KERNEL_OPEN_PATH },
      options,
    );
    fallbackEntries = openListing.entries;
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "NOT_FOUND") {
      fallbackEntries = [];
    } else {
      const bindingCheckError =
        cause instanceof Error ? cause.message : String(cause);
      return {
        ...rmResult,
        removedCid,
        bindingCheckStatus: "unknown",
        bindingCheckError,
        referencedByBindings: null,
        referencedByFallback: null,
        referencedByRoutes: null,
        warning: `Removed ${rmResult.path} (CID ${removedCid}, head: ${rmResult.headCid}), but fallback reference status is unknown because listing ${KERNEL_OPEN_PATH} failed: ${bindingCheckError}. Check bindings manually with "ipab binding list" and "ipab binding fallback inspect".`,
      };
    }
  }

  const referencedByBindings = [
    ...new Set(
      bindingEntries
        .filter((entry) => entry.cid === removedCid)
        .map((entry) => entry.name),
    ),
  ].sort();

  const referencedByFallback = fallbackEntries.some(
    (entry) => entry.name === "fallback" && entry.cid === removedCid,
  );

  const referencedByRoutes: RouteKey[] = [
    ...referencedByBindings.map((schemaCid): RouteKey => ({
      kind: "schema",
      schemaCid,
    })),
    ...(referencedByFallback ? [{ kind: "fallback" as const }] : []),
  ];

  const warningParts: string[] = [];
  if (referencedByBindings.length > 0) {
    warningParts.push(
      `App CID ${removedCid} is still referenced by ${referencedByBindings.length} default binding(s): ${referencedByBindings.join(", ")}. Update or remove them explicitly with "ipab binding set" / "ipab binding rm".`,
    );
  }
  if (referencedByFallback) {
    warningParts.push(
      `App CID ${removedCid} is still referenced by the open fallback route (${KERNEL_OPEN_FALLBACK_PATH}). Update or remove it explicitly with "ipab binding fallback set" / "ipab binding fallback rm".`,
    );
  }
  const warning = warningParts.length > 0 ? warningParts.join(" ") : null;

  return {
    ...rmResult,
    removedCid,
    bindingCheckStatus: "checked",
    bindingCheckError: null,
    referencedByBindings,
    referencedByFallback,
    referencedByRoutes,
    warning,
  };
}

export async function bindingList(
  client: ContentClient,
  options: KernelContentOptions = {},
): Promise<readonly KernelBindingSummary[]> {
  let listing: KernelFsListResult;
  try {
    listing = await fsLs(
      client,
      { root: null, path: KERNEL_BINDINGS_PATH },
      options,
    );
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "NOT_FOUND") {
      return [];
    }
    throw cause;
  }

  return listing.entries.map((entry) => ({
    schemaCid: entry.name,
    path: `${KERNEL_BINDINGS_PATH}/${entry.name}`,
    appCid: entry.cid,
    kind: entry.kind,
  }));
}

export async function bindingInspect(
  client: ContentClient,
  schemaCidInput: string,
  options: KernelContentOptions = {},
): Promise<KernelBindingSummary> {
  const schemaCid = exactCid(schemaCidInput, true);
  const bindingPath = `${KERNEL_BINDINGS_PATH}/${schemaCid}`;
  const stat = await fsStat(client, { root: null, path: bindingPath }, options);
  return {
    schemaCid,
    path: bindingPath,
    appCid: stat.cid,
    kind: stat.kind,
  };
}

async function resolveAppRefToSource(
  client: ContentClient,
  appRef: string,
  options: KernelContentOptions = {},
): Promise<string> {
  let appSource = appRef;
  if (!appRef.includes("/") && !appRef.includes("\\")) {
    let isCid = true;
    try {
      CID.parse(appRef.trim());
    } catch {
      isCid = false;
    }
    if (!isCid) {
      const appStat = await fsStat(
        client,
        { root: null, path: `${KERNEL_APPS_PATH}/${appRef.trim()}` },
        options,
      );
      appSource = appStat.cid;
    }
  }
  return appSource;
}

export async function bindingSet(
  client: ContentClient,
  schemaCidInput: string,
  appRef: string,
  options: KernelContentOptions & {
    readonly replace?: boolean;
    readonly expect?: string;
    readonly expectedHead?: string | null;
  } = {},
): Promise<KernelFsSetResult> {
  const schemaCid = exactCid(schemaCidInput, true);
  const appSource = await resolveAppRefToSource(client, appRef, options);
  return fsSet(
    client,
    `${KERNEL_BINDINGS_PATH}/${schemaCid}`,
    appSource,
    options,
  );
}

export async function bindingRm(
  client: ContentClient,
  schemaCidInput: string,
  options: KernelContentOptions & {
    readonly expect?: string;
    readonly expectedHead?: string | null;
  } = {},
): Promise<KernelFsRmResult> {
  const schemaCid = exactCid(schemaCidInput, true);
  return fsRm(client, `${KERNEL_BINDINGS_PATH}/${schemaCid}`, options);
}

export async function bindingFallbackInspect(
  client: ContentClient,
  options: KernelContentOptions = {},
): Promise<KernelFallbackBinding> {
  const stat = await fsStat(
    client,
    { root: null, path: KERNEL_OPEN_FALLBACK_PATH },
    options,
  );
  return {
    routeKey: { kind: "fallback" },
    path: KERNEL_OPEN_FALLBACK_PATH,
    appCid: stat.cid,
    kind: stat.kind,
  };
}

export async function bindingFallbackSet(
  client: ContentClient,
  appRef: string,
  options: KernelContentOptions & {
    readonly replace?: boolean;
    readonly expect?: string;
    readonly expectedHead?: string | null;
  } = {},
): Promise<KernelFsSetResult> {
  const appSource = await resolveAppRefToSource(client, appRef, options);
  return fsSet(client, KERNEL_OPEN_FALLBACK_PATH, appSource, options);
}

export async function bindingFallbackRm(
  client: ContentClient,
  options: KernelContentOptions & {
    readonly expect?: string;
    readonly expectedHead?: string | null;
  } = {},
): Promise<KernelFsRmResult> {
  return fsRm(client, KERNEL_OPEN_FALLBACK_PATH, options);
}

type CatalogLinkLookup =
  | { readonly status: "absent" }
  | {
      readonly status: "present";
      readonly path: string;
      readonly cid: string;
      readonly kind: NodeKind;
    };

/**
 * Check whether a catalog link exists at `headCid` by walking parent directory
 * entries on that exact HEAD. Absent entries return `{ status: "absent" }`,
 * whereas a non-directory intermediate node or an unreadable/dangling entry
 * throws immediately so callers fail closed without silent fallback.
 */
async function lookupCatalogLinkAtHead(
  client: ContentClient,
  headCid: string,
  parentSegments: readonly string[],
  leafName: string,
  options: KernelContentOptions = {},
): Promise<CatalogLinkLookup> {
  let currentPath = "/";
  for (const segment of parentSegments) {
    const listing = await fsLs(
      client,
      { root: headCid, path: currentPath },
      options,
    );
    const entry = listing.entries.find((e) => e.name === segment);
    if (!entry) {
      return { status: "absent" };
    }
    const nextPath =
      currentPath === "/" ? `/${segment}` : `${currentPath}/${segment}`;
    if (entry.kind !== "directory") {
      throw new HostError(
        `Catalog path "${nextPath}" is a ${entry.kind}, expected a directory.`,
        1,
        "WRONG_KIND",
      );
    }
    currentPath = nextPath;
  }

  const leafListing = await fsLs(
    client,
    { root: headCid, path: currentPath },
    options,
  );
  const leaf = leafListing.entries.find((e) => e.name === leafName);
  if (!leaf) {
    return { status: "absent" };
  }
  const fullPath =
    currentPath === "/" ? `/${leafName}` : `${currentPath}/${leafName}`;
  return {
    status: "present",
    path: fullPath,
    cid: leaf.cid,
    kind: leaf.kind,
  };
}

async function verifyBoundAppAtLink(
  client: ContentClient,
  link: Extract<CatalogLinkLookup, { readonly status: "present" }>,
  options: KernelContentOptions = {},
): Promise<string> {
  let appStat: KernelFsStatResult;
  try {
    appStat = await fsStat(client, { root: link.cid, path: "/" }, options);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new HostError(
      `Binding at "${link.path}" points to unreadable App CID ${link.cid}: ${detail}`,
      cause instanceof HostError ? cause.exitCode : 1,
      cause instanceof HostError ? cause.code : "NOT_FOUND",
    );
  }
  if (!appStat.isBundle || appStat.invalidManifest) {
    throw new HostError(
      `Binding at "${link.path}" points to ${appStat.cid}, which is not a valid App Bundle (kind: ${appStat.kind}).`,
      1,
      "WRONG_KIND",
    );
  }
  return appStat.cid;
}

export async function resolveOpenApp(
  client: ContentClient,
  targetStat: KernelFsStatResult,
  parsedTarget: Target,
  openTarget: string,
  explicitApp?: string,
  options: KernelContentOptions = {},
): Promise<KernelOpenResolution> {
  if (explicitApp !== undefined) {
    const app = await appInspect(client, explicitApp, options);
    return {
      route: "explicit",
      routeKey: null,
      appCid: app.cid,
      readOnly: false,
    };
  }

  // Pin a single tree HEAD for both exact schema binding and fallback lookup.
  const treeHeadCid =
    parsedTarget.root === null
      ? targetStat.rootCid
      : (await fsStat(client, { root: null, path: "/" }, options)).rootCid;

  if (targetStat.isBundle && targetStat.tid) {
    const exact = await lookupCatalogLinkAtHead(
      client,
      treeHeadCid,
      ["ipab", "bindings"],
      targetStat.tid,
      options,
    );
    if (exact.status === "present") {
      const appCid = await verifyBoundAppAtLink(client, exact, options);
      return {
        route: "schema",
        routeKey: { kind: "schema", schemaCid: targetStat.tid },
        appCid,
        readOnly: false,
      };
    }
  }

  const fallback = await lookupCatalogLinkAtHead(
    client,
    treeHeadCid,
    ["ipab", "open"],
    "fallback",
    options,
  );
  if (fallback.status === "present") {
    const appCid = await verifyBoundAppAtLink(client, fallback, options);
    return {
      route: "fallback",
      routeKey: { kind: "fallback" },
      appCid,
      readOnly: true,
    };
  }

  if (!targetStat.isBundle || !targetStat.tid) {
    throw new HostError(
      `Target "${openTarget}" is not a Content Bundle with a Schema TID, and no fallback is configured at ${KERNEL_OPEN_FALLBACK_PATH}. Pass --app APP or configure a fallback with "ipab binding fallback set APP".`,
      1,
      "WRONG_KIND",
    );
  }

  throw new HostError(
    `No App binding found for "${openTarget}" (TID ${targetStat.tid}) and no fallback configured at ${KERNEL_OPEN_FALLBACK_PATH}. Pass --app APP or configure a fallback with "ipab binding fallback set APP".`,
    1,
    "NOT_FOUND",
  );
}

export async function bindingResolveBySchemaCid(
  client: ContentClient,
  schemaCid: string,
  targetLabel: string | null = null,
  options: KernelContentOptions = {},
): Promise<KernelBindingResolution> {
  const bindingPath = `${KERNEL_BINDINGS_PATH}/${schemaCid}`;
  try {
    const bound = await fsStat(
      client,
      { root: null, path: bindingPath },
      options,
    );
    return {
      target: targetLabel,
      schemaCid,
      appCid: bound.cid,
      bindingPath,
    };
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "NOT_FOUND") {
      return {
        target: targetLabel,
        schemaCid,
        appCid: null,
        bindingPath,
      };
    }
    throw cause;
  }
}

export async function bindingResolve(
  client: ContentClient,
  targetOrSchemaCid: string,
  options: KernelContentOptions = {},
): Promise<KernelBindingResolution> {
  let schemaCid: string;
  let targetLabel: string | null = null;

  let parsedCid: CID | undefined;
  try {
    parsedCid = CID.parse(targetOrSchemaCid);
  } catch {
    parsedCid = undefined;
  }

  if (parsedCid?.code === 0x71) {
    schemaCid = parsedCid.toV1().toString();
  } else {
    const target = parseKernelTarget(targetOrSchemaCid, { allowEmpty: false });
    const stat = await fsStat(client, target, options);
    if (!stat.isBundle || !stat.tid) {
      throw new HostError(
        `Target "${targetOrSchemaCid}" is not a Content Bundle with a Schema TID.`,
        1,
        "WRONG_KIND",
      );
    }
    schemaCid = stat.tid;
    targetLabel = targetOrSchemaCid;
  }

  return bindingResolveBySchemaCid(client, schemaCid, targetLabel, options);
}
