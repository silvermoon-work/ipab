import { importer } from "ipfs-unixfs-importer";
import { UnixFS } from "ipfs-unixfs";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { IpfsStore, StagedBlock } from "@ipab/ipfs-store";
import {
  normalizeBundleManifest,
  openBundle,
  safePath,
  type ContentBundle,
  type ShallowContentBundle,
} from "@ipab/bundle";
import { stringify as stringifyYaml } from "yaml";
import { isSwarmRootSchema } from "./swarm-meta.js";
import { HostError, message, object } from "./errors.js";
import { Ownership } from "./history.js";
import { randomUUID } from "node:crypto";
import { ReadableStream as NodeReadableStream } from "node:stream/web";
import { appDescription, appSchemaCid } from "./app-definition.js";
import { readAppSessionDeclaration } from "./app-session.js";
import { readSupportedSchemas } from "./supported-schemas.js";
export { appSchema, appSchemaCid } from "./app-definition.js";
import { CHUNK_BYTES, relativePath } from "./space-path.js";
export {
  CHUNK_BYTES,
  EMPTY_UNIXFS_DIRECTORY_CID,
  relativePath,
  visibleOutputCid,
} from "./space-path.js";
export const MAX_PATHS = 4096;
export const DERIVE_STAGE_BATCH_MAX_BLOCKS = 128;
export const DERIVE_STAGE_BATCH_MAX_BYTES = 4 * 1024 * 1024;

export interface DeriveStageBatchOptions {
  readonly maxBlocks?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export type DeriveStageSink = (
  blocks: readonly StagedBlock[],
  options: { readonly signal?: AbortSignal },
) => Promise<void>;

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Bounded per-derivation block batcher keyed by canonical CID.
 * Snapshots emitted importer blocks, verifies byte identity before coalescing,
 * and flushes via stageBlocks when count or byte budgets are reached.
 */
export class DeriveStageBatcher {
  private readonly pending = new Map<string, StagedBlock>();
  private pendingBytes = 0;
  private failed = false;
  private readonly maxBlocks: number;
  private readonly maxBytes: number;
  private readonly signal: AbortSignal | undefined;

  constructor(
    private readonly stageBlocks: DeriveStageSink,
    options: DeriveStageBatchOptions = {},
  ) {
    this.maxBlocks = options.maxBlocks ?? DERIVE_STAGE_BATCH_MAX_BLOCKS;
    this.maxBytes = options.maxBytes ?? DERIVE_STAGE_BATCH_MAX_BYTES;
    this.signal = options.signal;
  }

  get queuedBlocks(): number {
    return this.pending.size;
  }

  get queuedBytes(): number {
    return this.pendingBytes;
  }

  async enqueue(cid: CID, rawBytes: Uint8Array): Promise<void> {
    this.signal?.throwIfAborted();
    if (this.failed) {
      throw new HostError(
        "Bundle derivation staging batch has already failed.",
        1,
        "OPERATION_FAILED",
        "execution",
      );
    }
    const canonicalCid = cid.toV1();
    const key = canonicalCid.toString();
    const snapshot = Uint8Array.from(rawBytes);

    const existing = this.pending.get(key);
    if (existing !== undefined) {
      if (!bytesEqual(existing.bytes, snapshot)) {
        this.failed = true;
        throw new HostError(
          `Inconsistent bytes detected for staged block "${key}".`,
          1,
          "OPERATION_FAILED",
          "validation",
        );
      }
      return;
    }

    if (snapshot.byteLength > this.maxBytes) {
      if (this.pending.size > 0) {
        await this.flush();
      }
      this.signal?.throwIfAborted();
      try {
        await this.stageBlocks(
          [{ cid: canonicalCid, bytes: snapshot }],
          this.signal ? { signal: this.signal } : {},
        );
        this.signal?.throwIfAborted();
      } catch (error) {
        this.failed = true;
        throw error;
      }
      return;
    }

    if (
      this.pending.size > 0 &&
      (this.pending.size >= this.maxBlocks ||
        this.pendingBytes + snapshot.byteLength > this.maxBytes)
    ) {
      await this.flush();
    }

    this.signal?.throwIfAborted();
    this.pending.set(key, { cid: canonicalCid, bytes: snapshot });
    this.pendingBytes += snapshot.byteLength;

    if (
      this.pending.size >= this.maxBlocks ||
      this.pendingBytes >= this.maxBytes
    ) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    this.signal?.throwIfAborted();
    if (this.failed) {
      throw new HostError(
        "Bundle derivation staging batch has already failed.",
        1,
        "OPERATION_FAILED",
        "execution",
      );
    }
    if (this.pending.size === 0) return;
    const batch = [...this.pending.values()];
    try {
      await this.stageBlocks(batch, this.signal ? { signal: this.signal } : {});
      this.signal?.throwIfAborted();
    } catch (error) {
      this.failed = true;
      throw error;
    }
    this.pending.clear();
    this.pendingBytes = 0;
  }
}

export async function bytes(
  stream: ReadableStream<Uint8Array> | NodeReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit)
        throw new HostError(
          "Resource exceeds its byte limit.",
          1,
          "LIMIT_EXCEEDED",
          "validation",
        );
      parts.push(item.value);
    }
  } catch (error) {
    await reader.cancel(error);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export async function validatedBundle(
  root: string,
  store: IpfsStore,
  owner: Ownership,
  signal?: AbortSignal,
): Promise<ContentBundle | ShallowContentBundle> {
  const cid = CID.parse(root);
  const shallow = await openBundle(cid, {
    ...(signal ? { signal } : {}),
    shallow: true,
    resolveCid: (key, options) => store.block.get(key.toString(), options),
  });
  if (isSwarmRootSchema(shallow.schemaKey)) return shallow;
  await owner.retain([root], signal);
  return openBundle(cid, {
    ...(signal ? { signal } : {}),
    resolveCid: (key, options) => store.block.get(key.toString(), options),
  });
}

export interface LoadedApp {
  readonly path: string;
  readonly source: Uint8Array;
  readonly supportedSchemas: ReadonlySet<string>;
}

export async function loadApp(
  root: string,
  store: IpfsStore,
  owner: Ownership,
  signal?: AbortSignal,
): Promise<LoadedApp> {
  const bundle = await validatedBundle(root, store, owner, signal);
  if (
    bundle.shallow ||
    bundle.schemaKey !== appSchemaCid.toString() ||
    bundle.schema.type.contentType !== "application/json"
  )
    throw new HostError(
      "App must use the documented exact builtin Node App type CID.",
      1,
      "APP_PROFILE_INVALID",
      "validation",
    );
  const description = appDescription(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await bytes(await bundle.readFile(bundle.manifest.entry), 64 * 1024),
      ),
    ) as unknown,
  );
  if (description.icon !== undefined) {
    const icon = relativePath(description.icon);
    if (!icon.startsWith("resources/"))
      throw new HostError(
        "App icon must be a Bundle-root-relative resources/ file.",
      );
    const stream = await bundle.readFile(icon);
    await stream.cancel();
  }
  const path = relativePath(description.entry);
  if (!path.startsWith("resources/") || !path.endsWith(".cjs"))
    throw new HostError(
      "Node App entry must be a resources/*.cjs file.",
      1,
      "APP_PROFILE_INVALID",
      "validation",
    );
  let supportedSchemas: ReadonlySet<string> = new Set();
  if (description.supportedSchemas !== undefined) {
    const schemasPath = relativePath(description.supportedSchemas);
    if (!schemasPath.startsWith("resources/") || schemasPath === path)
      throw new HostError(
        "App supportedSchemas must be a distinct Bundle-root-relative resources/ regular file.",
      );
    supportedSchemas = await readSupportedSchemas(
      await bundle.readFile(schemasPath),
      signal,
    );
  }
  await readAppSessionDeclaration(bundle, signal);
  return {
    path,
    supportedSchemas,
    source: await bytes(await bundle.readFile(path), 8 * 1024 * 1024),
  };
}

export const DEFAULT_VALIDATED_APP_CACHE_MAX_ENTRIES = 16;
export const DEFAULT_VALIDATED_APP_CACHE_MAX_BYTES = 32 * 1024 * 1024;

interface CachedValidatedApp {
  readonly path: string;
  readonly source: Uint8Array;
  readonly supportedSchemas: readonly string[];
}

export class ValidatedAppCache {
  private readonly entries = new Map<string, CachedValidatedApp>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = DEFAULT_VALIDATED_APP_CACHE_MAX_ENTRIES,
    private readonly maxBytes = DEFAULT_VALIDATED_APP_CACHE_MAX_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  private cloneResult(entry: CachedValidatedApp): LoadedApp {
    return {
      path: entry.path,
      source: Uint8Array.from(entry.source),
      supportedSchemas: new Set(entry.supportedSchemas),
    };
  }

  private put(canonicalCid: string, loaded: LoadedApp): void {
    const byteLength = loaded.source.byteLength;
    if (this.maxEntries <= 0 || byteLength > this.maxBytes) return;
    const existing = this.entries.get(canonicalCid);
    if (existing) {
      this.totalBytes -= existing.source.byteLength;
      this.entries.delete(canonicalCid);
    }
    const stored: CachedValidatedApp = {
      path: loaded.path,
      source: Uint8Array.from(loaded.source),
      supportedSchemas: [...loaded.supportedSchemas],
    };
    while (
      this.entries.size >= this.maxEntries ||
      this.totalBytes + byteLength > this.maxBytes
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.totalBytes -= oldest.source.byteLength;
      this.entries.delete(oldestKey);
    }
    this.entries.set(canonicalCid, stored);
    this.totalBytes += byteLength;
  }

  async load(
    root: string,
    store: IpfsStore,
    owner: Ownership,
    signal?: AbortSignal,
    loader: typeof loadApp = loadApp,
  ): Promise<LoadedApp> {
    signal?.throwIfAborted();
    const canonical = CID.parse(root).toV1().toString();
    const cached = this.entries.get(canonical);
    if (cached) {
      await owner.retain([canonical], signal);
      signal?.throwIfAborted();
      this.entries.delete(canonical);
      this.entries.set(canonical, cached);
      return this.cloneResult(cached);
    }
    const loaded = await loader(canonical, store, owner, signal);
    signal?.throwIfAborted();
    this.put(canonical, loaded);
    return {
      path: loaded.path,
      source: Uint8Array.from(loaded.source),
      supportedSchemas: new Set(loaded.supportedSchemas),
    };
  }
}

export interface DeriveBundleOptions {
  readonly signal?: AbortSignal;
  readonly previewPath?: string;
  readonly removals?: readonly string[];
}

function pathsConflict(left: string, right: string): boolean {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function encodeDerivedManifestYaml(manifest: {
  readonly title: string;
  readonly description: string;
  readonly entry: string;
  readonly type: string;
  readonly preview: string;
}): Uint8Array {
  const serialized = stringifyYaml({
    title: manifest.title,
    ...(manifest.description.length > 0
      ? { description: manifest.description }
      : {}),
    entry: manifest.entry,
    type: manifest.type,
    preview: manifest.preview,
  });
  return new TextEncoder().encode(
    serialized.endsWith("\n") ? serialized : `${serialized}\n`,
  );
}

export interface DerivedBundleResult {
  readonly cid: string;
  readonly schemaKey: string;
}

/** Checkpoints are owned by the execution, not pins; only the final result is handed to history. */
export async function deriveBundle(
  inputCid: string,
  replacements: unknown,
  store: IpfsStore,
  owner: Ownership,
  signalOrOptions?: AbortSignal | DeriveBundleOptions,
): Promise<string> {
  const derived = await deriveBundleWithSchema(
    inputCid,
    replacements,
    store,
    owner,
    signalOrOptions,
  );
  return derived.cid;
}

export async function deriveBundleWithSchema(
  inputCid: string,
  replacements: unknown,
  store: IpfsStore,
  owner: Ownership,
  signalOrOptions?: AbortSignal | DeriveBundleOptions,
): Promise<DerivedBundleResult> {
  const signal =
    signalOrOptions instanceof AbortSignal
      ? signalOrOptions
      : signalOrOptions?.signal;
  const rawPreviewPath =
    signalOrOptions instanceof AbortSignal
      ? undefined
      : signalOrOptions?.previewPath;
  const rawRemovals =
    signalOrOptions instanceof AbortSignal
      ? undefined
      : signalOrOptions?.removals;
  signal?.throwIfAborted();
  const replacementRecord = object(replacements, "Bundle replacements");
  const changes = Object.entries(replacementRecord);
  const removed = new Set<string>();
  const removalList: string[] = [];
  if (rawRemovals !== undefined) {
    if (!Array.isArray(rawRemovals))
      throw new HostError(
        "Bundle derivation removals must be an array of strings.",
      );
    if (changes.length + rawRemovals.length > MAX_PATHS)
      throw new HostError("Bundle derivation path limit exceeded.");
    for (let i = 0; i < rawRemovals.length; i += 1) {
      const rawPath: unknown = rawRemovals[i];
      if (typeof rawPath !== "string")
        throw new HostError(
          "Bundle derivation removals must be an array of strings.",
        );
      relativePath(rawPath);
      safePath(rawPath);
      if (removed.has(rawPath))
        throw new HostError(`Duplicate Bundle removal path "${rawPath}".`);
      removed.add(rawPath);
      removalList.push(rawPath);
    }
  } else if (changes.length > MAX_PATHS) {
    throw new HostError("Bundle replacement path limit exceeded.");
  }
  const replacementLower = new Map<string, string>();
  const replacementAncestors = new Map<string, string>();
  for (const [path, value] of changes) {
    relativePath(path);
    safePath(path);
    if (!(value instanceof Uint8Array))
      throw new HostError("Bundle replacements must contain byte arrays.");
    const lower = path.toLowerCase();
    replacementLower.set(lower, path);
    const parts = lower.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join("/");
      if (!replacementAncestors.has(ancestor)) {
        replacementAncestors.set(ancestor, path);
      }
    }
  }
  for (const removalPath of removalList) {
    const lower = removalPath.toLowerCase();
    const directConflict =
      replacementLower.get(lower) ?? replacementAncestors.get(lower);
    if (directConflict !== undefined) {
      throw new HostError(
        `Bundle removal path "${removalPath}" conflicts with replacement path "${directConflict}".`,
      );
    }
    const parts = lower.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const ancestorConflict = replacementLower.get(
        parts.slice(0, i).join("/"),
      );
      if (ancestorConflict !== undefined) {
        throw new HostError(
          `Bundle removal path "${removalPath}" conflicts with replacement path "${ancestorConflict}".`,
        );
      }
    }
  }
  const input = CID.parse(inputCid).toV1().toString();
  let original: ContentBundle | ShallowContentBundle;
  try {
    original = await validatedBundle(input, store, owner, signal);
    signal?.throwIfAborted();
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    throw error;
  }
  if (original.shallow)
    throw new HostError("Cannot derive from a shallow Swarm root bundle.");
  for (const [path] of changes) {
    if (
      pathsConflict(path, ".bundle.yaml") ||
      pathsConflict(path, original.manifest.type)
    ) {
      throw new HostError(
        "Bundle replacements cannot modify .bundle.yaml or the type definition (must preserve the input's exact type CID).",
      );
    }
  }
  if (removalList.length > 0) {
    const originalFiles = new Set(original.files);
    for (const path of removalList) {
      for (const reserved of [
        ".bundle.yaml",
        original.manifest.type,
        original.manifest.entry,
      ]) {
        if (pathsConflict(path, reserved)) {
          throw new HostError(
            `Bundle removals cannot delete protected path "${reserved}".`,
          );
        }
      }
      if (!originalFiles.has(path)) {
        throw new HostError(
          `Bundle removal path "${path}" does not exist as a file in the input Bundle.`,
        );
      }
    }
  }

  let updatedManifestBytes: Uint8Array | undefined;
  if (rawPreviewPath !== undefined) {
    if (typeof rawPreviewPath !== "string" || !rawPreviewPath.trim()) {
      throw new HostError(
        "Bundle derivation previewPath must be a non-empty string.",
      );
    }
    const normalizedPreviewPath = safePath(rawPreviewPath);
    relativePath(normalizedPreviewPath);
    for (const reserved of [
      ".bundle.yaml",
      ".bundle-ignore",
      original.manifest.entry,
      original.manifest.type,
    ]) {
      if (pathsConflict(normalizedPreviewPath, reserved)) {
        throw new HostError(
          `Bundle derivation previewPath "${normalizedPreviewPath}" conflicts with "${reserved}".`,
        );
      }
    }
    if (
      !Object.prototype.hasOwnProperty.call(
        replacementRecord,
        normalizedPreviewPath,
      )
    ) {
      throw new HostError(
        `Bundle derivation previewPath "${normalizedPreviewPath}" must be provided in replacements.`,
      );
    }
    const updatedManifest = normalizeBundleManifest({
      title: original.manifest.title,
      description: original.manifest.description,
      entry: original.manifest.entry,
      type: original.manifest.type,
      preview: normalizedPreviewPath,
    });
    updatedManifestBytes = encodeDerivedManifestYaml({
      ...updatedManifest,
      preview: normalizedPreviewPath,
    });
  }

  signal?.throwIfAborted();
  const id = randomUUID();
  const session = `ipab-derive:${owner.state.identity}:${id}`;
  const temporary = await Ownership.create(
    owner.state,
    store,
    `derive:${id}`,
    session,
  );
  try {
    signal?.throwIfAborted();
    const output = new OutputSpace(store, temporary, session, signal);
    const replaced = new Set(changes.map(([path]) => path));
    if (updatedManifestBytes !== undefined) {
      replaced.add(".bundle.yaml");
    }
    for (const path of original.files) {
      signal?.throwIfAborted();
      if (replaced.has(path) || removed.has(path)) continue;
      const file = await store.read(
        `${input}/${path}`,
        signal ? { signal } : {},
      );
      await output.link(path, file.cid.toString(), signal);
    }
    const writes: Array<readonly [string, Uint8Array]> = changes.map(
      ([path, value]) => [path, value as Uint8Array] as const,
    );
    if (updatedManifestBytes !== undefined) {
      writes.push([".bundle.yaml", updatedManifestBytes]);
    }
    await output.writeDerived(writes, signal);
    signal?.throwIfAborted();
    const result = await output.finalize();
    signal?.throwIfAborted();
    const derived = await validatedBundle(result, store, temporary, signal);
    signal?.throwIfAborted();
    if (derived.schemaKey !== original.schemaKey)
      throw new HostError(
        "Derived Bundle must preserve the input's exact type CID.",
      );
    await owner.retain([result], signal);
    signal?.throwIfAborted();
    return { cid: result, schemaKey: derived.schemaKey };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    throw error;
  } finally {
    await temporary.release();
  }
}

interface Entry {
  cid: CID;
  size: bigint;
}
interface Directory {
  entries: Map<string, Entry | Directory>;
}
function isDirectory(entry: Entry | Directory): entry is Directory {
  return "entries" in entry;
}

export class OutputSpace {
  readonly session: string;
  private readonly entries = new Map<string, Entry>();
  private readonly claimed = new Set<string>();
  private readonly claimedAncestors = new Set<string>();
  private readonly pending = new Set<string>();
  private readonly openCancellation = new AbortController();
  private fault: Error | undefined;
  private bundleMode = false;
  private bundleSchema: string | undefined;
  private submittedBundle: string | undefined;
  private selectingBundle = false;
  private sessionStarted = false;
  constructor(
    readonly store: IpfsStore,
    readonly owner: Ownership,
    session: string,
    readonly signal?: AbortSignal,
  ) {
    this.session = session;
  }
  get openCancellationSignal(): AbortSignal {
    return this.openCancellation.signal;
  }
  deriveSignal(signal?: AbortSignal): AbortSignal {
    return signal
      ? AbortSignal.any([this.openCancellation.signal, signal])
      : this.openCancellation.signal;
  }
  private claim(path: string): void {
    if (this.bundleMode)
      throw new HostError(
        "Explicit Bundle results cannot be mixed with output Space writes.",
      );
    relativePath(path);
    if (this.claimed.has(path) || this.claimedAncestors.has(path))
      throw new HostError("Output paths must be unique and cannot overlap.");
    const parts = path.split("/");
    const ancestors: string[] = [];
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join("/");
      if (this.claimed.has(ancestor))
        throw new HostError("Output paths must be unique and cannot overlap.");
      ancestors.push(ancestor);
    }
    this.claimed.add(path);
    for (const ancestor of ancestors) {
      this.claimedAncestors.add(ancestor);
    }
    this.pending.add(path);
  }
  fail(error: unknown): void {
    this.fault ??=
      error instanceof HostError ? error : new HostError(message(error));
  }
  private selectBundleMode(): void {
    if (this.fault) throw this.fault;
    if (this.claimed.size)
      throw new HostError(
        "Explicit Bundle results cannot be mixed with output Space writes.",
      );
    if (this.selectingBundle)
      throw new HostError(
        "Concurrent Bundle result selection is not supported.",
      );
    this.bundleMode = true;
  }
  async beginOpenSession(
    inputCid: string,
    signal?: AbortSignal,
    supportedTypes?: ReadonlySet<string>,
    expectedTypes?: unknown,
  ): Promise<void> {
    try {
      this.selectBundleMode();
      if (this.sessionStarted || this.submittedBundle)
        throw new HostError(
          "Open session has already started or submitted a result.",
        );
      this.sessionStarted = true;
      this.selectingBundle = true;
      if (expectedTypes !== undefined) {
        if (
          !Array.isArray(expectedTypes) ||
          expectedTypes.length > MAX_PATHS ||
          !expectedTypes.every(
            (cid: unknown) =>
              typeof cid === "string" &&
              CID.parse(cid).toV1().toString() === cid,
          )
        )
          throw new HostError(
            "Open supportedTypes must be exact canonical CID strings.",
          );
        const expected = new Set<string>(expectedTypes as string[]);
        if (expected.size !== expectedTypes.length)
          throw new HostError(
            "Open supportedTypes must not contain duplicate CIDs.",
          );
        if (
          !supportedTypes ||
          expected.size !== supportedTypes.size ||
          [...expected].some((cid) => !supportedTypes.has(cid))
        )
          throw new HostError(
            "Open supportedTypes must exactly match the App supportedSchemas declaration.",
          );
      }
      const bundle = await validatedBundle(
        inputCid,
        this.store,
        this.owner,
        signal,
      );
      signal?.throwIfAborted();
      if (supportedTypes && !supportedTypes.has(bundle.schemaKey))
        throw new HostError(
          "App does not declare support for the Open input's exact type CID.",
        );
      this.bundleSchema = bundle.schemaKey;
    } catch (error) {
      this.fail(error);
      throw error;
    } finally {
      this.selectingBundle = false;
    }
  }
  cancelOpenSession(): void {
    this.bundleMode = true;
    this.fail(
      new HostError(
        "Open session cancelled without a committed Bundle result.",
        130,
        "CANCELLED",
        "execution",
      ),
    );
    if (!this.openCancellation.signal.aborted) {
      this.openCancellation.abort(
        new HostError(
          "Open session cancelled; bundle derivation is no longer permitted.",
          1,
          "OPERATION_ABORTED",
          "execution",
        ),
      );
    }
  }
  discardBundleResult(): void {
    this.submittedBundle = undefined;
  }
  async submitBundleResult(root: string, signal?: AbortSignal): Promise<void> {
    try {
      this.selectBundleMode();
    } catch (error) {
      this.fail(error);
      throw error;
    }
    this.selectingBundle = true;
    try {
      const cid = CID.parse(root).toV1().toString();
      if (this.submittedBundle && this.submittedBundle !== cid) {
        const error = new HostError(
          "A different Bundle result has already been submitted.",
        );
        this.fail(error);
        throw error;
      }
      signal?.throwIfAborted();
      if (this.submittedBundle === cid) return;
      const bundle = await validatedBundle(cid, this.store, this.owner, signal);
      signal?.throwIfAborted();
      if (this.bundleSchema && bundle.schemaKey !== this.bundleSchema)
        throw new HostError(
          "Bundle result must preserve the Open session's exact type CID.",
        );
      this.submittedBundle = cid;
    } finally {
      // Validation/storage failures leave the explicit session open for retry, never a Space result.
      this.selectingBundle = false;
    }
  }
  private async importCheckedFile(
    path: string,
    content: AsyncIterable<Uint8Array>,
    putBlock: (cid: CID, block: Uint8Array) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<Entry> {
    signal?.throwIfAborted();
    this.claim(path);
    const checked = async function* () {
      for await (const part of content) {
        signal?.throwIfAborted();
        if (!(part instanceof Uint8Array) || part.length > CHUNK_BYTES)
          throw new HostError(
            "Output chunks must be byte arrays of at most 65536 bytes.",
          );
        yield part;
      }
    };
    let result: Entry | undefined;
    for await (const item of importer(
      [{ path: "file", content: checked() }],
      {
        put: async (cid, block) => {
          signal?.throwIfAborted();
          const content =
            block instanceof Uint8Array
              ? block
              : await bytes(
                  NodeReadableStream.from(block),
                  this.store.limits.blockBytes,
                );
          await putBlock(cid, content);
          return cid;
        },
      },
      { cidVersion: 1, rawLeaves: true, wrapWithDirectory: false },
    )) {
      result = { cid: item.cid, size: item.size };
    }
    if (!result) throw new HostError("Output file import produced no root.");
    this.entries.set(path, result);
    this.pending.delete(path);
    return result;
  }
  async write(
    path: string,
    content: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<string> {
    signal = this.signal
      ? AbortSignal.any([this.signal, ...(signal ? [signal] : [])])
      : signal;
    try {
      const result = await this.importCheckedFile(
        path,
        content,
        (cid, block) =>
          this.store.stageBlock(
            this.session,
            cid,
            block,
            signal ? { signal } : {},
          ),
        signal,
      );
      return result.cid.toString();
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }
  /** Internal derive-only multi-write using bounded deduplicated batch staging. */
  async writeDerived(
    writes: readonly (readonly [string, Uint8Array])[],
    signal?: AbortSignal,
    batchOptions?: Pick<DeriveStageBatchOptions, "maxBlocks" | "maxBytes">,
  ): Promise<void> {
    const effectiveSignal = this.signal
      ? AbortSignal.any([this.signal, ...(signal ? [signal] : [])])
      : signal;
    const batcher = new DeriveStageBatcher(
      (blocks, options) =>
        this.store.stageBlocks(this.session, blocks, options),
      {
        ...(batchOptions?.maxBlocks !== undefined
          ? { maxBlocks: batchOptions.maxBlocks }
          : {}),
        ...(batchOptions?.maxBytes !== undefined
          ? { maxBytes: batchOptions.maxBytes }
          : {}),
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      },
    );
    try {
      for (const [path, content] of writes) {
        effectiveSignal?.throwIfAborted();
        const chunks = async function* () {
          for (let offset = 0; offset < content.length; offset += CHUNK_BYTES) {
            effectiveSignal?.throwIfAborted();
            yield await Promise.resolve(
              content.subarray(offset, offset + CHUNK_BYTES),
            );
          }
        };
        await this.importCheckedFile(
          path,
          chunks(),
          (cid, block) => batcher.enqueue(cid, block),
          effectiveSignal,
        );
      }
      await batcher.flush();
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }
  async link(path: string, root: string, signal?: AbortSignal): Promise<void> {
    signal = this.signal
      ? AbortSignal.any([this.signal, ...(signal ? [signal] : [])])
      : signal;
    try {
      signal?.throwIfAborted();
      this.claim(path);
      const cid = CID.parse(root).toV1();
      const options = signal ? { signal } : {};
      await this.store.read(cid, options);
      signal?.throwIfAborted();
      // Validate/protect the entire UnixFS target, not arbitrary DAG-CBOR, before publishing a link.
      await this.owner.retain([cid.toString()], signal);
      signal?.throwIfAborted();
      const seen = new Map<string, bigint>();
      const size = async (cid: CID, depth: number): Promise<bigint> => {
        signal?.throwIfAborted();
        if (
          depth > this.store.limits.depth ||
          seen.size >= this.store.limits.blocks
        )
          throw new HostError("Linked DAG exceeds resource limits.");
        const key = cid.toString();
        const previous = seen.get(key);
        if (previous !== undefined) return previous;
        await this.store.read(cid, options);
        signal?.throwIfAborted();
        const block = await this.store.block.get(key, options);
        signal?.throwIfAborted();
        await this.store.stageBlock(this.session, cid, block, options);
        signal?.throwIfAborted();
        let total = BigInt(block.length);
        if (cid.code === dagPb.code) {
          for (const link of dagPb.decode(block).Links)
            total += await size(link.Hash, depth + 1);
        } else if (cid.code !== 0x55)
          throw new HostError(
            "Linked content must be a UnixFS file or directory.",
          );
        seen.set(key, total);
        return total;
      };
      const total = await size(cid, 0);
      signal?.throwIfAborted();
      this.entries.set(path, { cid, size: total });
      this.pending.delete(path);
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }
  async finalize(): Promise<string> {
    this.signal?.throwIfAborted();
    if (this.fault) throw this.fault;
    if (this.bundleMode) {
      if (this.selectingBundle || !this.submittedBundle)
        throw new HostError(
          "Open session ended without submitting a Bundle result.",
          130,
          "CANCELLED",
          "commit",
        );
      return this.submittedBundle;
    }
    if (this.pending.size)
      throw new HostError(
        "Output has unfinished stream writes.",
        1,
        "OUTPUT_PENDING",
        "commit",
      );
    const root: Directory = { entries: new Map() };
    for (const [path, entry] of this.entries) {
      const parts = path.split("/");
      let directory = root;
      for (const name of parts.slice(0, -1)) {
        let child = directory.entries.get(name);
        if (!child) {
          child = { entries: new Map() };
          directory.entries.set(name, child);
        }
        if (!isDirectory(child))
          throw new HostError("Output file/directory collision.");
        directory = child;
      }
      directory.entries.set(parts.at(-1)!, entry);
    }
    const build = async (directory: Directory): Promise<Entry> => {
      const links: dagPb.PBLink[] = [];
      let descendants = 0n;
      for (const [name, child] of [...directory.entries].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        const entry = isDirectory(child) ? await build(child) : child;
        if (entry.size > BigInt(Number.MAX_SAFE_INTEGER))
          throw new HostError("UnixFS DAG size exceeds safe limits.");
        descendants += entry.size;
        links.push({ Name: name, Hash: entry.cid, Tsize: Number(entry.size) });
      }
      const block = dagPb.encode(
        dagPb.prepare({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: links,
        }),
      );
      const cid = CID.createV1(dagPb.code, await sha256.digest(block));
      await this.store.stageBlock(
        this.session,
        cid,
        block,
        this.signal ? { signal: this.signal } : {},
      );
      return { cid, size: descendants + BigInt(block.length) };
    };
    const directory = await build(root);
    await this.store.finishImport(
      this.session,
      directory.cid,
      this.owner.owner,
      this.signal ? { signal: this.signal } : {},
    );
    await this.owner.retain([directory.cid.toString()], this.signal);
    return directory.cid.toString();
  }
}
