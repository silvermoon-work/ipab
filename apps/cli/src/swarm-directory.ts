import { CID } from "multiformats/cid";
import { decodeSchema, openBundle, type BundleType } from "@ipab/bundle";
import { appDescription, appSchemaCid } from "./app-definition.js";
import {
  readDiscoveryDeclaration,
  type AppStaticDiscovery,
} from "./app-discovery.js";
import { HostError } from "./errors.js";
import { inspectSkillBundle } from "./skill-definition.js";
import { bytes as readStreamBytes } from "./space.js";
import { createAssociation, exactCid, type Association } from "./state.js";
import {
  readSupportedSchemaBlocks,
  supportedSchemasPath,
} from "./supported-schemas.js";
import {
  DEFAULT_SWARM_SKILL_PATH,
  type ResolvedSwarmRootPaths,
} from "./swarm-meta.js";
import {
  listSubtreeNames,
  swarmMeta,
  swarmFsTransport,
  validateAppName,
  type SwarmContext,
} from "./swarm.js";
import { createSwarmFs } from "./swarm-fs-core.js";
import type { DaemonHubManager } from "./daemon-hub.js";
import { decodeUnixfsDirectory } from "./unixfs-tree.js";

export type {
  AppDiscoveryCapability,
  AppDiscoveryMode,
  AppStaticDiscovery,
} from "./app-discovery.js";

const MAX_LIST_DESCRIPTION_LENGTH = 240;
const MAX_QUERY_TOKENS = 16;
const TIER1_MAX_ENTRIES = 256;
const TIER1_APP_MAX_BYTES = 8 * 1024 * 1024;
const TIER1_SKILL_MAX_BYTES = 1 * 1024 * 1024;
const TIER2_MAX_ENTRIES = 32;
export const DEFAULT_HUB_DIRECTORY_HEAD_TTL_MS = 2_000;

export interface SchemaSummary {
  readonly schemaCid: string;
  readonly contentType: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly metadataAvailable: boolean;
}

export interface TypeSkillSummary {
  readonly cid: string;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly metadataAvailable: boolean;
}

export interface AppCompactSummary {
  readonly cid: string;
  readonly name: string;
  readonly appName: string | null;
  readonly appNames: readonly string[];
  readonly title: string | null;
  readonly description: string | null;
  readonly version: string | null;
  readonly source: "apps" | "registry-only" | "both";
  readonly discovery: AppStaticDiscovery | null;
  readonly discoveryStatus: "declared" | "missing" | "invalid";
  readonly discoveryError?: string | null;
  readonly isDefault?: boolean;
  readonly declaredSupport?: boolean;
  readonly metadataAvailable: boolean;
  readonly degradedReason?: string | null;
}

export interface AppSupportedTypeSummary extends SchemaSummary {
  readonly isDefault: boolean;
  readonly skill: TypeSkillSummary | null;
}

export interface AppDirectoryEntry extends AppCompactSummary {
  /** Backward-compatible with existing app_list: deduped supported + bound schemaCids. */
  readonly supportedSchemas: readonly string[];
  /** Backward-compatible with existing app_list: default bindings pointing to this App. */
  readonly associations: readonly Association[];
  readonly defaultForSchemas: readonly string[];
  readonly supportedTypes: readonly AppSupportedTypeSummary[];
}

export interface BindingDirectoryEntry {
  readonly schemaCid: string;
  /** Backward-compatible with existing binding list: default App CID or null if unbound. */
  readonly appCid: string | null;
  readonly contentType: string | null;
  readonly schemaTitle: string | null;
  readonly schemaDescription: string | null;
  readonly schema: SchemaSummary;
  readonly defaultApp: AppCompactSummary | null;
  readonly candidateApps: readonly AppCompactSummary[];
  readonly skill: TypeSkillSummary | null;
  readonly metadataAvailable: boolean;
  readonly degradedReason?: string | null;
}

export interface AppInspectResult {
  readonly swarm: string;
  readonly alias: string | null;
  readonly app: AppDirectoryEntry & {
    readonly path: string | null;
    readonly author: { readonly name: string; readonly email?: string } | null;
    readonly license: string | null;
    readonly icon: string | null;
    readonly i18n: Record<
      string,
      { readonly name?: string; readonly description?: string }
    > | null;
    readonly sourceCid: string | null;
  };
}

export interface BindingInspectResult {
  readonly swarm: string;
  readonly alias: string | null;
  readonly target: string | null;
  readonly schemaCid: string;
  readonly contentType: string | null;
  readonly schemaTitle: string | null;
  readonly schemaDescription: string | null;
  /** Progressive disclosure: full decoded BundleType including JSON Schema. */
  readonly bundleType: BundleType | null;
  readonly defaultApp: AppCompactSummary | null;
  readonly candidateApps: readonly AppCompactSummary[];
  readonly skill: (TypeSkillSummary & { readonly getHint: string }) | null;
  readonly builtinDefault: boolean;
  readonly metadataAvailable: boolean;
  readonly degradedReason?: string | null;
}

export interface AppsDirectoryListResult {
  readonly swarm: string;
  readonly alias: string | null;
  readonly appPath: string;
  readonly bindingPath: string;
  readonly apps: readonly AppDirectoryEntry[];
}

export interface BindingsDirectoryListResult {
  readonly swarm: string;
  readonly alias: string | null;
  readonly bindingPath: string;
  readonly appPath: string;
  readonly items: readonly BindingDirectoryEntry[];
}

export interface SwarmDirectoryHeadInfo {
  readonly swarm: string;
  readonly alias: string | null;
  readonly snapshotKey: string;
}

export interface SwarmDirectoryRawSnapshot {
  readonly swarm: string;
  readonly alias: string | null;
  readonly snapshotKey: string;
  readonly paths: {
    readonly appPath: string;
    readonly bindingPath: string;
    readonly skillPath: string;
    readonly templatePath: string;
  };
  readonly appEntries: ReadonlyArray<{
    readonly name: string;
    readonly cid: string;
  }>;
  readonly bindings: ReadonlyArray<{
    readonly schemaCid: string;
    readonly appCid: string;
  }>;
  readonly typeSkills: ReadonlyArray<{
    readonly schemaCid: string;
    readonly cid: string;
    readonly path: string;
  }>;
  readonly readBlock: (
    cid: string,
    signal?: AbortSignal,
  ) => Promise<Uint8Array>;
  readonly prefetchBlocks?: (
    cids: readonly (string | CID)[],
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly close?: () => Promise<void>;
}

export interface SwarmDirectorySource {
  readonly swarmUrl: string;
  /** Optional short-TTL freshness window (ms) for hot-cache hits to skip remote readHead(). */
  readonly headTtlMs?: number;
  readHead(options?: {
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<SwarmDirectoryHeadInfo>;
  readSnapshot(options?: {
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<SwarmDirectoryRawSnapshot>;
}

export interface SwarmDirectoryAggregatorOptions {
  readonly appCacheMaxBytes?: number;
  readonly skillCacheMaxBytes?: number;
  readonly now?: () => number;
}

interface DecodedAppStaticInfo {
  readonly cid: string;
  readonly title: string | null;
  readonly fullDescription: string | null;
  readonly version: string | null;
  readonly author: { readonly name: string; readonly email?: string } | null;
  readonly license: string | null;
  readonly icon: string | null;
  readonly i18n: Record<
    string,
    { readonly name?: string; readonly description?: string }
  > | null;
  readonly sourceCid: string | null;
  readonly discovery: AppStaticDiscovery | null;
  readonly discoveryStatus: "declared" | "missing" | "invalid";
  readonly discoveryError: string | null;
  readonly supportedSchemaBlocks: ReadonlyMap<string, BundleType>;
  readonly metadataAvailable: boolean;
  readonly degradedReason: string | null;
}

interface CachedSkillStaticInfo {
  readonly cid: string;
  readonly name: string;
  readonly description: string;
  readonly metadataAvailable: true;
}

interface BuiltSwarmDirectorySnapshot {
  readonly swarm: string;
  readonly alias: string | null;
  readonly snapshotKey: string;
  readonly appPath: string;
  readonly bindingPath: string;
  readonly apps: readonly AppDirectoryEntry[];
  readonly bindings: readonly BindingDirectoryEntry[];
  readonly appDetailsByCid: ReadonlyMap<string, AppInspectResult["app"]>;
  readonly appCidByName: ReadonlyMap<string, string>;
  readonly bundleTypesBySchemaCid: ReadonlyMap<string, BundleType>;
  readonly bindingEntriesBySchemaCid: ReadonlyMap<
    string,
    BindingDirectoryEntry
  >;
}

class LruCache<K, V> {
  private readonly map = new Map<K, { value: V; bytes: number }>();
  private readonly maxEntries: number;
  private readonly maxBytes: number | undefined;
  private readonly estimateBytes: ((value: V) => number) | undefined;
  private totalBytes = 0;

  constructor(
    maxEntries: number,
    options?: {
      readonly maxBytes?: number;
      readonly estimateBytes?: (value: V) => number;
    },
  ) {
    this.maxEntries = maxEntries;
    this.maxBytes = options?.maxBytes;
    this.estimateBytes = options?.estimateBytes;
  }

  get size(): number {
    return this.map.size;
  }

  get currentBytes(): number {
    return this.totalBytes;
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (entry === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  set(key: K, value: V): void {
    const prev = this.map.get(key);
    if (prev !== undefined) {
      this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
      this.map.delete(key);
    }
    const bytes = this.estimateBytes
      ? Math.max(1, this.estimateBytes(value))
      : 0;
    if (this.maxBytes !== undefined && bytes > this.maxBytes) {
      return;
    }
    this.map.set(key, { value, bytes });
    this.totalBytes += bytes;
    while (
      this.map.size > this.maxEntries ||
      (this.maxBytes !== undefined &&
        this.totalBytes > this.maxBytes &&
        this.map.size > 0)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
      }
    }
  }

  deletePrefix(prefix: string): void {
    for (const key of [...this.map.keys()]) {
      if (typeof key === "string" && key.startsWith(prefix)) {
        const entry = this.map.get(key);
        this.map.delete(key);
        if (entry) {
          this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
        }
      }
    }
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}

function estimateAppDecodeBytes(info: DecodedAppStaticInfo): number {
  let bytes =
    256 +
    info.cid.length * 2 +
    (info.title?.length ?? 0) * 2 +
    (info.fullDescription?.length ?? 0) * 2 +
    (info.version?.length ?? 0) * 2 +
    (info.license?.length ?? 0) * 2 +
    (info.icon?.length ?? 0) * 2 +
    (info.sourceCid?.length ?? 0) * 2 +
    (info.discoveryError?.length ?? 0) * 2;
  if (info.discovery) {
    bytes += JSON.stringify(info.discovery).length * 2;
  }
  if (info.i18n) {
    bytes += JSON.stringify(info.i18n).length * 2;
  }
  for (const [schemaCid, bundleType] of info.supportedSchemaBlocks) {
    bytes += schemaCid.length * 2 + JSON.stringify(bundleType).length * 2;
  }
  return bytes;
}

function estimateSkillDecodeBytes(info: CachedSkillStaticInfo): number {
  return (
    128 +
    info.cid.length * 2 +
    info.name.length * 2 +
    info.description.length * 2
  );
}

async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const reason: unknown = signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new Error(typeof reason === "string" ? reason : "Aborted"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function codePointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function truncateDescription(text: string | null): string | null {
  if (text === null) return null;
  if (text.length <= MAX_LIST_DESCRIPTION_LENGTH) return text;
  return `${text.slice(0, MAX_LIST_DESCRIPTION_LENGTH)}…`;
}

function extractSchemaMetadata(
  schemaCid: string,
  bundleType: BundleType | undefined,
): SchemaSummary {
  if (!bundleType) {
    return {
      schemaCid,
      contentType: null,
      title: null,
      description: null,
      metadataAvailable: false,
    };
  }
  const schemaObj =
    bundleType.schema &&
    typeof bundleType.schema === "object" &&
    !Array.isArray(bundleType.schema)
      ? (bundleType.schema as Record<string, unknown>)
      : null;
  const title =
    schemaObj && typeof schemaObj.title === "string" && schemaObj.title.trim()
      ? schemaObj.title
      : null;
  const description =
    schemaObj &&
    typeof schemaObj.description === "string" &&
    schemaObj.description.trim()
      ? truncateDescription(schemaObj.description)
      : null;
  return {
    schemaCid,
    contentType:
      typeof bundleType.contentType === "string"
        ? bundleType.contentType
        : null,
    title,
    description,
    metadataAvailable: true,
  };
}

function tokenizeQuery(query: string | undefined): string[] {
  const normalized = query?.trim().toLowerCase() ?? "";
  if (!normalized) return [];
  return normalized.split(/\s+/u).filter(Boolean).slice(0, MAX_QUERY_TOKENS);
}

function matchesTokens(
  tokens: readonly string[],
  fields: ReadonlyArray<string | null | undefined>,
): boolean {
  if (tokens.length === 0) return true;
  const haystack: string[] = [];
  for (const field of fields) {
    if (field && field.length > 0) {
      haystack.push(field.toLowerCase());
    }
  }
  return tokens.every((token) =>
    haystack.some((entry) => entry.includes(token)),
  );
}

function sourceRank(source: "both" | "apps" | "registry-only"): number {
  if (source === "both") return 0;
  if (source === "apps") return 1;
  return 2;
}

function appSortKey(app: {
  readonly appName: string | null;
  readonly title: string | null;
  readonly cid: string;
}): string {
  return (app.appName ?? app.title ?? app.cid).toLowerCase();
}

function bindingSortKey(entry: {
  readonly schemaTitle: string | null;
  readonly contentType: string | null;
  readonly schemaCid: string;
}): string {
  return (
    entry.schemaTitle ??
    entry.contentType ??
    entry.schemaCid
  ).toLowerCase();
}

function isBlockUnavailableError(cause: unknown): boolean {
  if (cause instanceof HostError) {
    return (
      cause.code === "NOT_FOUND" ||
      cause.code === "HUB_UNAVAILABLE" ||
      cause.code === "BLOCK_NOT_FOUND"
    );
  }
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    if (
      code === "NOT_FOUND" ||
      code === "HUB_UNAVAILABLE" ||
      code === "BLOCK_NOT_FOUND" ||
      code === "ENOENT"
    ) {
      return true;
    }
    const msg = cause.message.toLowerCase();
    if (
      msg.includes("not found") ||
      msg.includes("missing") ||
      msg.includes("unavailable") ||
      msg.includes("offline")
    ) {
      return true;
    }
  }
  return false;
}

async function decodeAppStatic(
  appCid: string,
  readBlock: (cid: string, signal?: AbortSignal) => Promise<Uint8Array>,
  signal?: AbortSignal,
): Promise<DecodedAppStaticInfo> {
  const unavailable = (reason: string): DecodedAppStaticInfo => ({
    cid: appCid,
    title: null,
    fullDescription: null,
    version: null,
    author: null,
    license: null,
    icon: null,
    i18n: null,
    sourceCid: null,
    discovery: null,
    discoveryStatus: "missing",
    discoveryError: null,
    supportedSchemaBlocks: new Map(),
    metadataAvailable: false,
    degradedReason: reason,
  });

  let parsedCid: CID;
  try {
    parsedCid = CID.parse(appCid).toV1();
  } catch {
    return unavailable("INVALID_APP_BUNDLE");
  }

  let bundle: Awaited<ReturnType<typeof openBundle>>;
  try {
    // Verify root block availability first so missing blocks map cleanly to BLOCKS_UNAVAILABLE.
    const rootBytes = await readBlock(parsedCid.toString(), signal);
    bundle = await openBundle(parsedCid, {
      resolveCid: (cid, req) => {
        const key = cid.toV1().toString();
        return key === parsedCid.toString()
          ? Promise.resolve(rootBytes)
          : readBlock(key, req.signal ?? signal);
      },
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    return unavailable(
      isBlockUnavailableError(cause)
        ? "BLOCKS_UNAVAILABLE"
        : "INVALID_APP_BUNDLE",
    );
  }

  if (
    bundle.schemaKey !== appSchemaCid.toString() ||
    bundle.validation.status !== "validated"
  ) {
    return unavailable("INVALID_APP_BUNDLE");
  }

  let desc: ReturnType<typeof appDescription>;
  try {
    const entryBytes = await readStreamBytes(
      await bundle.readFile(bundle.manifest.entry, signal ? { signal } : {}),
      1024 * 1024,
    );
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(entryBytes),
    );
    desc = appDescription(parsed);
  } catch (cause) {
    return unavailable(
      isBlockUnavailableError(cause)
        ? "BLOCKS_UNAVAILABLE"
        : "INVALID_APP_BUNDLE",
    );
  }

  const title = desc.name || bundle.manifest.title || null;
  const fullDescription =
    desc.description.length > 0
      ? desc.description
      : bundle.manifest.description && bundle.manifest.description.length > 0
        ? bundle.manifest.description
        : null;

  const discoveryResult = await readDiscoveryDeclaration(bundle, signal);
  const discoveryError =
    discoveryResult.status === "invalid" ? discoveryResult.error : null;

  let supportedSchemaBlocks: ReadonlyMap<string, BundleType> = new Map();
  let metadataAvailable = true;
  let degradedReason: string | null =
    discoveryError !== null ? `DISCOVERY_INVALID: ${discoveryError}` : null;

  const schemasFilePath = desc.supportedSchemas ?? supportedSchemasPath;
  const hasSchemasFile =
    desc.supportedSchemas !== undefined ||
    bundle.files.includes(supportedSchemasPath);

  if (hasSchemasFile) {
    try {
      const stream = await bundle.readFile(
        schemasFilePath,
        signal ? { signal } : {},
      );
      supportedSchemaBlocks = await readSupportedSchemaBlocks(stream, signal);
    } catch {
      metadataAvailable = false;
      degradedReason = "SUPPORTED_SCHEMAS_UNREADABLE";
      supportedSchemaBlocks = new Map();
    }
  }

  return {
    cid: appCid,
    title,
    fullDescription,
    version: desc.version,
    author: desc.author ?? null,
    license: desc.license ?? null,
    icon: desc.icon ?? null,
    i18n: desc.i18n ?? null,
    sourceCid: desc.source?.cid ?? null,
    discovery: discoveryResult.discovery,
    discoveryStatus: discoveryResult.status,
    discoveryError,
    supportedSchemaBlocks,
    metadataAvailable,
    degradedReason,
  };
}

async function decodeTypeSkillStatic(
  skillCid: string,
  path: string,
  readBlock: (cid: string, signal?: AbortSignal) => Promise<Uint8Array>,
  signal?: AbortSignal,
): Promise<TypeSkillSummary> {
  try {
    const parsedCid = CID.parse(skillCid).toV1();
    const rootBytes = await readBlock(parsedCid.toString(), signal);
    const bundle = await openBundle(parsedCid, {
      resolveCid: (cid, req) => {
        const key = cid.toV1().toString();
        return key === parsedCid.toString()
          ? Promise.resolve(rootBytes)
          : readBlock(key, req.signal ?? signal);
      },
      ...(signal ? { signal } : {}),
    });
    const metadata = await inspectSkillBundle(bundle);
    return {
      cid: skillCid,
      name: metadata.name,
      description: truncateDescription(metadata.description) ?? "",
      path,
      metadataAvailable: true,
    };
  } catch {
    return {
      cid: skillCid,
      name: skillCid,
      description: "",
      path,
      metadataAvailable: false,
    };
  }
}

export class SwarmDirectoryAggregator {
  private readonly appDecodeCache: LruCache<string, DecodedAppStaticInfo>;
  private readonly skillDecodeCache: LruCache<string, CachedSkillStaticInfo>;
  private readonly snapshotCache = new LruCache<
    string,
    BuiltSwarmDirectorySnapshot
  >(TIER2_MAX_ENTRIES);
  private readonly headFreshness = new Map<
    string,
    { readonly snapshotKey: string; readonly expiresAt: number }
  >();
  private readonly inFlightHead = new Map<
    string,
    Promise<SwarmDirectoryHeadInfo>
  >();
  private readonly inFlightSnapshots = new Map<
    string,
    Promise<BuiltSwarmDirectorySnapshot>
  >();
  private readonly now: () => number;

  constructor(options?: SwarmDirectoryAggregatorOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.appDecodeCache = new LruCache<string, DecodedAppStaticInfo>(
      TIER1_MAX_ENTRIES,
      {
        maxBytes: options?.appCacheMaxBytes ?? TIER1_APP_MAX_BYTES,
        estimateBytes: estimateAppDecodeBytes,
      },
    );
    this.skillDecodeCache = new LruCache<string, CachedSkillStaticInfo>(
      TIER1_MAX_ENTRIES,
      {
        maxBytes: options?.skillCacheMaxBytes ?? TIER1_SKILL_MAX_BYTES,
        estimateBytes: estimateSkillDecodeBytes,
      },
    );
  }

  get appCacheEntries(): number {
    return this.appDecodeCache.size;
  }

  get appCacheBytes(): number {
    return this.appDecodeCache.currentBytes;
  }

  invalidateSwarm(swarmUrl: string): void {
    this.snapshotCache.deletePrefix(`${swarmUrl}@`);
    this.headFreshness.delete(swarmUrl);
  }

  clearAll(): void {
    this.appDecodeCache.clear();
    this.skillDecodeCache.clear();
    this.snapshotCache.clear();
    this.headFreshness.clear();
  }

  private async getOrDecodeApp(
    appCid: string,
    readBlock: (cid: string, signal?: AbortSignal) => Promise<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<DecodedAppStaticInfo> {
    const cached = this.appDecodeCache.get(appCid);
    if (cached) return cached;
    const decoded = await decodeAppStatic(appCid, readBlock, signal);
    if (decoded.metadataAvailable) {
      this.appDecodeCache.set(appCid, decoded);
    }
    return decoded;
  }

  private async getOrDecodeSkill(
    skillCid: string,
    path: string,
    readBlock: (cid: string, signal?: AbortSignal) => Promise<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<TypeSkillSummary> {
    const cached = this.skillDecodeCache.get(skillCid);
    if (cached) {
      return {
        cid: cached.cid,
        name: cached.name,
        description: cached.description,
        path,
        metadataAvailable: true,
      };
    }
    const decoded = await decodeTypeSkillStatic(
      skillCid,
      path,
      readBlock,
      signal,
    );
    if (decoded.metadataAvailable) {
      this.skillDecodeCache.set(skillCid, {
        cid: decoded.cid,
        name: decoded.name,
        description: decoded.description,
        metadataAvailable: true,
      });
    }
    return decoded;
  }

  private async readHeadSingleflight(
    source: SwarmDirectorySource,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<SwarmDirectoryHeadInfo> {
    const key = `${source.swarmUrl}:${refresh ? "refresh" : "normal"}`;
    const existing = this.inFlightHead.get(key);
    if (existing) {
      return raceWithAbortSignal(existing, signal);
    }
    const promise = source
      .readHead({
        refresh,
        ...(signal ? { signal } : {}),
      })
      .finally(() => {
        if (this.inFlightHead.get(key) === promise) {
          this.inFlightHead.delete(key);
        }
      });
    this.inFlightHead.set(key, promise);
    return raceWithAbortSignal(promise, signal);
  }

  private async getOrBuildSnapshot(
    source: SwarmDirectorySource,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<BuiltSwarmDirectorySnapshot> {
    const refresh = Boolean(options?.refresh);
    const signal = options?.signal;
    signal?.throwIfAborted();

    const ttlMs = source.headTtlMs ?? 0;
    if (!refresh && ttlMs > 0) {
      const fresh = this.headFreshness.get(source.swarmUrl);
      if (fresh && this.now() < fresh.expiresAt) {
        const hotKey = `${source.swarmUrl}@${fresh.snapshotKey}`;
        const hotCached = this.snapshotCache.get(hotKey);
        if (hotCached) return hotCached;
      }
    }

    const head = await this.readHeadSingleflight(source, refresh, signal);
    const cacheKey = `${source.swarmUrl}@${head.snapshotKey}`;
    if (!refresh) {
      const cached = this.snapshotCache.get(cacheKey);
      if (cached) {
        if (ttlMs > 0) {
          this.headFreshness.set(source.swarmUrl, {
            snapshotKey: head.snapshotKey,
            expiresAt: this.now() + ttlMs,
          });
        }
        return cached;
      }
    }

    const flightKey = refresh ? `${cacheKey}:refresh` : cacheKey;
    const existingFlight = this.inFlightSnapshots.get(flightKey);
    if (existingFlight) {
      return raceWithAbortSignal(existingFlight, signal);
    }

    const buildPromise = (async () => {
      const raw = await source.readSnapshot({
        refresh,
        ...(signal ? { signal } : {}),
      });
      try {
        const built = await this.buildSnapshot(raw, signal);
        this.snapshotCache.set(`${source.swarmUrl}@${raw.snapshotKey}`, built);
        if (ttlMs > 0) {
          this.headFreshness.set(source.swarmUrl, {
            snapshotKey: raw.snapshotKey,
            expiresAt: this.now() + ttlMs,
          });
        }
        return built;
      } finally {
        await raw.close?.();
      }
    })().finally(() => {
      if (this.inFlightSnapshots.get(flightKey) === buildPromise) {
        this.inFlightSnapshots.delete(flightKey);
      }
    });

    this.inFlightSnapshots.set(flightKey, buildPromise);
    return raceWithAbortSignal(buildPromise, signal);
  }

  private async prefetchDirectoryMetadataBlocks(
    raw: SwarmDirectoryRawSnapshot,
    appCids: readonly string[],
    skillCids: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (!raw.prefetchBlocks) return;
    const uncachedApps = appCids.filter((cid) => !this.appDecodeCache.has(cid));
    const uncachedSkills = skillCids.filter(
      (cid) => !this.skillDecodeCache.has(cid),
    );
    const rootCids = [...new Set([...uncachedApps, ...uncachedSkills])];
    if (rootCids.length === 0) return;

    await raw.prefetchBlocks(rootCids, signal).catch(() => {});

    // Collect immediate bundle metadata children from each fetched root directory
    // (.bundle.yaml, .bundle-type.yaml, app.json, SKILL.md, resources/) in a single batch.
    const level1Children = new Set<string>();
    const resourceDirCids: string[] = [];
    const interestingRootFiles = new Set([
      ".bundle.yaml",
      ".bundle-type.yaml",
      "app.json",
      "SKILL.md",
      "resources",
    ]);

    await Promise.all(
      rootCids.map(async (rootCid) => {
        try {
          const bytes = await raw.readBlock(rootCid, signal);
          const dir = decodeUnixfsDirectory(bytes);
          for (const [name, link] of dir.links) {
            if (interestingRootFiles.has(name)) {
              const childCid = link.Hash.toV1().toString();
              level1Children.add(childCid);
              if (name === "resources") {
                resourceDirCids.push(childCid);
              }
            }
          }
        } catch {
          // Ignore unavailable/non-directory roots; decodeAppStatic handles degradation.
        }
      }),
    );

    if (level1Children.size > 0) {
      await raw.prefetchBlocks([...level1Children], signal).catch(() => {});
    }

    if (resourceDirCids.length > 0) {
      const resourceChildren = new Set<string>();
      const interestingResourceFiles = new Set([
        "ipab-discovery.v1.json",
        "supported-schemas.car",
      ]);
      await Promise.all(
        resourceDirCids.map(async (resCid) => {
          try {
            const bytes = await raw.readBlock(resCid, signal);
            const dir = decodeUnixfsDirectory(bytes);
            for (const [name, link] of dir.links) {
              if (interestingResourceFiles.has(name)) {
                resourceChildren.add(link.Hash.toV1().toString());
              }
            }
          } catch {
            // Ignore non-directory resources entries.
          }
        }),
      );
      if (resourceChildren.size > 0) {
        await raw.prefetchBlocks([...resourceChildren], signal).catch(() => {});
      }
    }
  }

  private async buildSnapshot(
    raw: SwarmDirectoryRawSnapshot,
    signal?: AbortSignal,
  ): Promise<BuiltSwarmDirectorySnapshot> {
    // Group app names by canonical appCid.
    const appNamesByCid = new Map<string, Set<string>>();
    const appCidByName = new Map<string, string>();
    for (const entry of raw.appEntries) {
      let canonicalCid: string;
      try {
        canonicalCid = CID.parse(entry.cid).toV1().toString();
      } catch {
        continue;
      }
      appCidByName.set(entry.name, canonicalCid);
      let names = appNamesByCid.get(canonicalCid);
      if (!names) {
        names = new Set<string>();
        appNamesByCid.set(canonicalCid, names);
      }
      names.add(entry.name);
    }

    // Group bindings by canonical schemaCid.
    const bindingBySchema = new Map<string, string>();
    const boundSchemasByAppCid = new Map<string, Set<string>>();
    for (const binding of raw.bindings) {
      let canonicalSchema: string;
      let canonicalApp: string;
      try {
        canonicalSchema = exactCid(binding.schemaCid, true);
        canonicalApp = CID.parse(binding.appCid).toV1().toString();
      } catch {
        continue;
      }
      bindingBySchema.set(canonicalSchema, canonicalApp);
      let schemas = boundSchemasByAppCid.get(canonicalApp);
      if (!schemas) {
        schemas = new Set<string>();
        boundSchemasByAppCid.set(canonicalApp, schemas);
      }
      schemas.add(canonicalSchema);
    }

    // Collect all unique appCids across appPath/* and bindingPath/*.
    const allAppCids = new Set<string>([
      ...appNamesByCid.keys(),
      ...boundSchemasByAppCid.keys(),
    ]);

    // Batch-prefetch all uncached App & Type Skill root/metadata blocks before parallel decode.
    await this.prefetchDirectoryMetadataBlocks(
      raw,
      [...allAppCids],
      raw.typeSkills.map((entry) => entry.cid),
      signal,
    );

    // Decode Type Skills in parallel.
    const typeSkillBySchema = new Map<string, TypeSkillSummary>();
    await Promise.all(
      raw.typeSkills.map(async (entry) => {
        let canonicalSchema: string;
        try {
          canonicalSchema = exactCid(entry.schemaCid, true);
        } catch {
          return;
        }
        const summary = await this.getOrDecodeSkill(
          entry.cid,
          entry.path,
          raw.readBlock,
          signal,
        );
        typeSkillBySchema.set(canonicalSchema, summary);
      }),
    );

    // Decode all unique App Bundles statically.
    const decodedApps = new Map<string, DecodedAppStaticInfo>();
    await Promise.all(
      [...allAppCids].map(async (appCid) => {
        const decoded = await this.getOrDecodeApp(
          appCid,
          raw.readBlock,
          signal,
        );
        decodedApps.set(appCid, decoded);
      }),
    );

    // Collect universe of all schemaCids (bindings U all app supported-schemas).
    const allSchemaCids = new Set<string>(bindingBySchema.keys());
    for (const decoded of decodedApps.values()) {
      for (const schemaCid of decoded.supportedSchemaBlocks.keys()) {
        allSchemaCids.add(schemaCid);
      }
    }

    // Resolve BundleType per schemaCid with priority:
    // 1. defaultApp's supported-schemas.car
    // 2. first candidate App (by appCid ascending) declaring that schemaCid
    // 3. direct decodeSchema from readBlock(schemaCid)
    const sortedAppCids = [...allAppCids].sort(codePointCompare);
    const bundleTypesBySchemaCid = new Map<string, BundleType>();
    const schemaSummariesByCid = new Map<string, SchemaSummary>();

    await Promise.all(
      [...allSchemaCids].map(async (schemaCid) => {
        let resolved: BundleType | undefined;
        const defaultAppCid = bindingBySchema.get(schemaCid);
        if (defaultAppCid) {
          resolved = decodedApps
            .get(defaultAppCid)
            ?.supportedSchemaBlocks.get(schemaCid);
        }
        if (!resolved) {
          for (const candidateCid of sortedAppCids) {
            const candidate = decodedApps.get(candidateCid);
            const block = candidate?.supportedSchemaBlocks.get(schemaCid);
            if (block) {
              resolved = block;
              break;
            }
          }
        }
        if (!resolved) {
          try {
            const parsedSchemaCid = CID.parse(schemaCid).toV1();
            const blockBytes = await raw.readBlock(
              parsedSchemaCid.toString(),
              signal,
            );
            resolved = (await decodeSchema(parsedSchemaCid, blockBytes)).type;
          } catch {
            resolved = undefined;
          }
        }
        if (resolved) {
          bundleTypesBySchemaCid.set(schemaCid, resolved);
        }
        schemaSummariesByCid.set(
          schemaCid,
          extractSchemaMetadata(schemaCid, resolved),
        );
      }),
    );

    // Helper to build AppCompactSummary for a given appCid.
    const buildCompactApp = (
      appCid: string,
      extra?: {
        readonly isDefault?: boolean;
        readonly declaredSupport?: boolean;
      },
    ): AppCompactSummary => {
      const decoded = decodedApps.get(appCid)!;
      const appNames = [...(appNamesByCid.get(appCid) ?? [])].sort(
        codePointCompare,
      );
      const appName = appNames[0] ?? null;
      const hasAppsEntry = appNames.length > 0;
      const hasBinding = (boundSchemasByAppCid.get(appCid)?.size ?? 0) > 0;
      const source: "both" | "apps" | "registry-only" =
        hasAppsEntry && hasBinding
          ? "both"
          : hasAppsEntry
            ? "apps"
            : "registry-only";
      const displayName = decoded.title ?? appName ?? appCid;
      return {
        cid: appCid,
        name: displayName,
        appName,
        appNames,
        title: decoded.title,
        description: truncateDescription(decoded.fullDescription),
        version: decoded.version,
        source,
        discovery: decoded.discovery,
        discoveryStatus: decoded.discoveryStatus,
        ...(decoded.discoveryError
          ? { discoveryError: decoded.discoveryError }
          : {}),
        ...(extra?.isDefault !== undefined
          ? { isDefault: extra.isDefault }
          : {}),
        ...(extra?.declaredSupport !== undefined
          ? { declaredSupport: extra.declaredSupport }
          : {}),
        metadataAvailable: decoded.metadataAvailable,
        degradedReason: decoded.degradedReason,
      };
    };

    // Build App view entries and inspect detail map.
    const apps: AppDirectoryEntry[] = [];
    const appDetailsByCid = new Map<string, AppInspectResult["app"]>();

    for (const appCid of allAppCids) {
      const decoded = decodedApps.get(appCid)!;
      const compact = buildCompactApp(appCid);
      const defaultForSchemas = [
        ...(boundSchemasByAppCid.get(appCid) ?? []),
      ].sort(codePointCompare);
      const defaultSet = new Set(defaultForSchemas);

      const supportedSchemaSet = new Set<string>([
        ...decoded.supportedSchemaBlocks.keys(),
        ...defaultForSchemas,
      ]);
      const supportedSchemas = [...supportedSchemaSet].sort(codePointCompare);
      const associations = defaultForSchemas.map((schemaCid) =>
        createAssociation(schemaCid, appCid, ["%"]),
      );
      const supportedTypes: AppSupportedTypeSummary[] = supportedSchemas.map(
        (schemaCid) => {
          const summary = schemaSummariesByCid.get(schemaCid) ?? {
            schemaCid,
            contentType: null,
            title: null,
            description: null,
            metadataAvailable: false,
          };
          return {
            ...summary,
            isDefault: defaultSet.has(schemaCid),
            skill: typeSkillBySchema.get(schemaCid) ?? null,
          };
        },
      );

      const entry: AppDirectoryEntry = {
        ...compact,
        supportedSchemas,
        associations,
        defaultForSchemas,
        supportedTypes,
      };
      apps.push(entry);

      appDetailsByCid.set(appCid, {
        ...entry,
        description: decoded.fullDescription,
        path: compact.appName
          ? `${raw.paths.appPath}/${compact.appName}`
          : null,
        author: decoded.author,
        license: decoded.license,
        icon: decoded.icon,
        i18n: decoded.i18n,
        sourceCid: decoded.sourceCid,
      });
    }

    // Sort apps deterministically (Q8.2).
    apps.sort((a, b) => {
      const rankDiff = sourceRank(a.source) - sourceRank(b.source);
      if (rankDiff !== 0) return rankDiff;
      const nameDiff = codePointCompare(appSortKey(a), appSortKey(b));
      if (nameDiff !== 0) return nameDiff;
      return codePointCompare(a.cid, b.cid);
    });

    // Build Binding view entries.
    const bindings: BindingDirectoryEntry[] = [];
    const bindingEntriesBySchemaCid = new Map<string, BindingDirectoryEntry>();

    for (const schemaCid of allSchemaCids) {
      const defaultAppCid = bindingBySchema.get(schemaCid) ?? null;
      const schemaSummary = schemaSummariesByCid.get(schemaCid) ?? {
        schemaCid,
        contentType: null,
        title: null,
        description: null,
        metadataAvailable: false,
      };
      const defaultApp = defaultAppCid
        ? buildCompactApp(defaultAppCid, {
            isDefault: true,
            declaredSupport: Boolean(
              decodedApps
                .get(defaultAppCid)
                ?.supportedSchemaBlocks.has(schemaCid),
            ),
          })
        : null;

      // Candidate apps: all known apps (including registry-only apps) that declare support for schemaCid,
      // plus defaultApp if present and not already included.
      const candidateCids = new Set<string>();
      for (const appCid of allAppCids) {
        if (decodedApps.get(appCid)?.supportedSchemaBlocks.has(schemaCid)) {
          candidateCids.add(appCid);
        }
      }
      if (defaultAppCid) {
        candidateCids.add(defaultAppCid);
      }

      const candidateApps: AppCompactSummary[] = [...candidateCids].map(
        (candidateCid) =>
          buildCompactApp(candidateCid, {
            isDefault: candidateCid === defaultAppCid,
            declaredSupport: Boolean(
              decodedApps
                .get(candidateCid)
                ?.supportedSchemaBlocks.has(schemaCid),
            ),
          }),
      );

      // Sort candidateApps deterministically (Q8.2).
      candidateApps.sort((a, b) => {
        const defDiff = (a.isDefault ? 0 : 1) - (b.isDefault ? 0 : 1);
        if (defDiff !== 0) return defDiff;
        const supDiff =
          (a.declaredSupport ? 0 : 1) - (b.declaredSupport ? 0 : 1);
        if (supDiff !== 0) return supDiff;
        const nameDiff = codePointCompare(appSortKey(a), appSortKey(b));
        if (nameDiff !== 0) return nameDiff;
        return codePointCompare(a.cid, b.cid);
      });

      const skill = typeSkillBySchema.get(schemaCid) ?? null;
      const entry: BindingDirectoryEntry = {
        schemaCid,
        appCid: defaultAppCid,
        contentType: schemaSummary.contentType,
        schemaTitle: schemaSummary.title,
        schemaDescription: schemaSummary.description,
        schema: schemaSummary,
        defaultApp,
        candidateApps,
        skill,
        metadataAvailable: schemaSummary.metadataAvailable,
        degradedReason: schemaSummary.metadataAvailable
          ? null
          : "BLOCKS_UNAVAILABLE",
      };
      bindings.push(entry);
      bindingEntriesBySchemaCid.set(schemaCid, entry);
    }

    // Sort bindings deterministically (Q8.2).
    bindings.sort((a, b) => {
      const boundDiff =
        (a.defaultApp !== null ? 0 : 1) - (b.defaultApp !== null ? 0 : 1);
      if (boundDiff !== 0) return boundDiff;
      const nameDiff = codePointCompare(bindingSortKey(a), bindingSortKey(b));
      if (nameDiff !== 0) return nameDiff;
      return codePointCompare(a.schemaCid, b.schemaCid);
    });

    return {
      swarm: raw.swarm,
      alias: raw.alias,
      snapshotKey: raw.snapshotKey,
      appPath: raw.paths.appPath,
      bindingPath: raw.paths.bindingPath,
      apps,
      bindings,
      appDetailsByCid,
      appCidByName,
      bundleTypesBySchemaCid,
      bindingEntriesBySchemaCid,
    };
  }

  async listApps(
    source: SwarmDirectorySource,
    options?: {
      readonly query?: string;
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<AppsDirectoryListResult> {
    const snapshot = await this.getOrBuildSnapshot(source, options);
    const tokens = tokenizeQuery(options?.query);
    const filtered =
      tokens.length === 0
        ? snapshot.apps
        : snapshot.apps.filter((app) => {
            const fields: Array<string | null | undefined> = [
              app.appName,
              ...app.appNames,
              app.name,
              app.title,
              app.description,
              app.cid,
              app.discovery?.mode,
              ...(app.discovery?.capabilities ?? []),
              ...(app.discovery?.tags ?? []),
              app.discovery?.summary,
            ];
            for (const type of app.supportedTypes) {
              fields.push(
                type.schemaCid,
                type.contentType,
                type.title,
                type.description,
                type.skill?.name,
                type.skill?.description,
              );
            }
            return matchesTokens(tokens, fields);
          });
    return {
      swarm: snapshot.swarm,
      alias: snapshot.alias,
      appPath: snapshot.appPath,
      bindingPath: snapshot.bindingPath,
      apps: filtered,
    };
  }

  async listBindings(
    source: SwarmDirectorySource,
    options?: {
      readonly query?: string;
      readonly onlyBound?: boolean;
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<BindingsDirectoryListResult> {
    const snapshot = await this.getOrBuildSnapshot(source, options);
    const tokens = tokenizeQuery(options?.query);
    const onlyBound = Boolean(options?.onlyBound);
    const filtered = snapshot.bindings.filter((item) => {
      if (onlyBound && item.defaultApp === null) return false;
      if (tokens.length === 0) return true;
      const fields: Array<string | null | undefined> = [
        item.schemaCid,
        item.contentType,
        item.schemaTitle,
        item.schemaDescription,
        item.skill?.name,
        item.skill?.description,
      ];
      const relatedApps = [
        ...(item.defaultApp ? [item.defaultApp] : []),
        ...item.candidateApps,
      ];
      for (const app of relatedApps) {
        fields.push(
          app.appName,
          ...app.appNames,
          app.name,
          app.title,
          app.description,
          app.cid,
          app.discovery?.mode,
          ...(app.discovery?.capabilities ?? []),
          ...(app.discovery?.tags ?? []),
          app.discovery?.summary,
        );
      }
      return matchesTokens(tokens, fields);
    });
    return {
      swarm: snapshot.swarm,
      alias: snapshot.alias,
      bindingPath: snapshot.bindingPath,
      appPath: snapshot.appPath,
      items: filtered,
    };
  }

  async inspectApp(
    source: SwarmDirectorySource,
    appRef: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<AppInspectResult> {
    const snapshot = await this.getOrBuildSnapshot(source, options);
    let targetCid: string | undefined;
    try {
      const parsed = CID.parse(appRef);
      if (parsed.version === 1) {
        targetCid = parsed.toString();
      }
    } catch {
      targetCid = undefined;
    }
    if (!targetCid) {
      targetCid = snapshot.appCidByName.get(appRef);
    }
    if (!targetCid) {
      throw new HostError(
        `App "${appRef}" was not found in Swarm "${snapshot.alias ?? snapshot.swarm}".`,
        1,
        "NOT_FOUND",
        "validation",
      );
    }
    const detail = snapshot.appDetailsByCid.get(targetCid);
    if (!detail) {
      throw new HostError(
        `App "${appRef}" was not found in Swarm "${snapshot.alias ?? snapshot.swarm}".`,
        1,
        "NOT_FOUND",
        "validation",
      );
    }
    return {
      swarm: snapshot.swarm,
      alias: snapshot.alias,
      app: detail,
    };
  }

  async inspectBinding(
    source: SwarmDirectorySource,
    schemaCid: string,
    options?: {
      readonly target?: string | null;
      readonly builtinDefault?: boolean;
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<BindingInspectResult> {
    const canonicalSchema = exactCid(schemaCid, true);
    const snapshot = await this.getOrBuildSnapshot(source, options);
    const existing = snapshot.bindingEntriesBySchemaCid.get(canonicalSchema);
    const bundleType =
      snapshot.bundleTypesBySchemaCid.get(canonicalSchema) ?? null;

    const schemaObj =
      bundleType?.schema &&
      typeof bundleType.schema === "object" &&
      !Array.isArray(bundleType.schema)
        ? (bundleType.schema as Record<string, unknown>)
        : null;
    const fullDescription =
      schemaObj &&
      typeof schemaObj.description === "string" &&
      schemaObj.description.trim()
        ? schemaObj.description
        : (existing?.schemaDescription ?? null);

    const skill = existing?.skill
      ? {
          ...existing.skill,
          getHint: `Call skill_get with type="${canonicalSchema}" or run "ipab skill show --type ${canonicalSchema}" to read the full SKILL.md guidance.`,
        }
      : null;

    return {
      swarm: snapshot.swarm,
      alias: snapshot.alias,
      target: options?.target ?? null,
      schemaCid: canonicalSchema,
      contentType: existing?.contentType ?? bundleType?.contentType ?? null,
      schemaTitle: existing?.schemaTitle ?? null,
      schemaDescription: fullDescription,
      bundleType,
      defaultApp: existing?.defaultApp ?? null,
      candidateApps: existing?.candidateApps ?? [],
      skill,
      builtinDefault: Boolean(options?.builtinDefault),
      metadataAvailable: existing?.metadataAvailable ?? bundleType !== null,
      degradedReason:
        existing?.degradedReason ??
        (bundleType !== null ? null : "BLOCKS_UNAVAILABLE"),
    };
  }
}

export const defaultSwarmDirectoryAggregator = new SwarmDirectoryAggregator();

export function invalidateSwarmDirectoryCache(swarmUrl: string): void {
  defaultSwarmDirectoryAggregator.invalidateSwarm(swarmUrl);
}

export function listAppsDirectory(
  source: SwarmDirectorySource,
  options?: {
    readonly query?: string;
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<AppsDirectoryListResult> {
  return defaultSwarmDirectoryAggregator.listApps(source, options);
}

export function listBindingsDirectory(
  source: SwarmDirectorySource,
  options?: {
    readonly query?: string;
    readonly onlyBound?: boolean;
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<BindingsDirectoryListResult> {
  return defaultSwarmDirectoryAggregator.listBindings(source, options);
}

export function inspectAppDirectory(
  source: SwarmDirectorySource,
  appRef: string,
  options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
): Promise<AppInspectResult> {
  return defaultSwarmDirectoryAggregator.inspectApp(source, appRef, options);
}

export function inspectBindingDirectory(
  source: SwarmDirectorySource,
  schemaCid: string,
  options?: {
    readonly target?: string | null;
    readonly builtinDefault?: boolean;
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<BindingInspectResult> {
  return defaultSwarmDirectoryAggregator.inspectBinding(
    source,
    schemaCid,
    options,
  );
}

const localSwarmFs = createSwarmFs(swarmFsTransport);

export function createLocalDirectorySource(
  context: SwarmContext,
  configUrl: string,
  alias: string | null = null,
): SwarmDirectorySource {
  const readLocalCtx = (refresh?: boolean) =>
    localSwarmFs.readSwarmFsSnapshot(context, configUrl, {
      mode: "active",
      ...(refresh ? { forceRefresh: true } : {}),
    });

  return {
    swarmUrl: configUrl,
    async readHead(options) {
      const ctx = await readLocalCtx(options?.refresh);
      return {
        swarm: configUrl,
        alias,
        snapshotKey: ctx.rootCid,
      };
    },
    async readSnapshot(options) {
      const ctx = await readLocalCtx(options?.refresh);
      const meta = await swarmMeta(context, ctx.header);
      const skillPath = meta.skillPath ?? DEFAULT_SWARM_SKILL_PATH;

      const [rawAppEntries, rawBindingEntries, rawTypeSkillEntries] =
        await Promise.all([
          listSubtreeNames(context.store, ctx.snapshot, meta.appPath, true),
          listSubtreeNames(context.store, ctx.snapshot, meta.bindingPath, true),
          listSubtreeNames(
            context.store,
            ctx.snapshot,
            `${skillPath}/types`,
            true,
          ),
        ]);

      const appPrefix = `${meta.appPath}/`;
      const appEntries: Array<{ name: string; cid: string }> = [];
      for (const entry of rawAppEntries) {
        if (!entry.name.startsWith(appPrefix)) continue;
        const shortName = entry.name.slice(appPrefix.length);
        try {
          validateAppName(shortName);
        } catch {
          continue;
        }
        appEntries.push({ name: shortName, cid: entry.cid.toString() });
      }

      const bindingPrefix = `${meta.bindingPath}/`;
      const bindings: Array<{ schemaCid: string; appCid: string }> = [];
      for (const entry of rawBindingEntries) {
        if (!entry.name.startsWith(bindingPrefix)) continue;
        const schemaCid = entry.name.slice(bindingPrefix.length);
        try {
          if (exactCid(schemaCid, true) === schemaCid) {
            bindings.push({ schemaCid, appCid: entry.cid.toString() });
          }
        } catch {
          continue;
        }
      }

      const skillPrefix = `${skillPath}/types/`;
      const typeSkills: Array<{
        schemaCid: string;
        cid: string;
        path: string;
      }> = [];
      for (const entry of rawTypeSkillEntries) {
        if (!entry.name.startsWith(skillPrefix)) continue;
        const schemaCid = entry.name.slice(skillPrefix.length);
        try {
          if (exactCid(schemaCid, true) === schemaCid) {
            typeSkills.push({
              schemaCid,
              cid: entry.cid.toString(),
              path: entry.name,
            });
          }
        } catch {
          continue;
        }
      }

      return {
        swarm: configUrl,
        alias,
        snapshotKey: ctx.rootCid,
        paths: {
          appPath: meta.appPath,
          bindingPath: meta.bindingPath,
          skillPath,
          templatePath: meta.templatePath,
        },
        appEntries,
        bindings,
        typeSkills,
        readBlock: (cid, signal) =>
          context.store.block.get(cid, signal ? { signal } : undefined),
      };
    },
  };
}

export function createHubDirectorySource(
  hubManager: DaemonHubManager,
  ref: string,
  swarmUrl: string,
  alias: string | null = null,
  options?: { readonly headTtlMs?: number },
): SwarmDirectorySource {
  return {
    swarmUrl,
    headTtlMs: options?.headTtlMs ?? DEFAULT_HUB_DIRECTORY_HEAD_TTL_MS,
    async readHead(readOptions) {
      const status = await hubManager.status(ref, readOptions);
      return {
        swarm: status.url,
        alias: alias ?? status.alias,
        snapshotKey: status.fsRootCid,
      };
    },
    async readSnapshot(readOptions) {
      if (typeof hubManager.openVerifiedDirectorySession === "function") {
        const session = await hubManager.openVerifiedDirectorySession(
          ref,
          readOptions,
        );
        return {
          swarm: session.swarm,
          alias: alias ?? session.alias,
          snapshotKey: session.snapshotKey,
          paths: session.paths,
          appEntries: session.appEntries,
          bindings: session.bindings,
          typeSkills: session.typeSkills,
          readBlock: session.readBlock,
          ...(session.prefetchBlocks
            ? { prefetchBlocks: session.prefetchBlocks }
            : {}),
          close: session.close,
        };
      }

      const resolved: {
        readonly entry: { readonly alias: string; readonly url: string };
        readonly paths: ResolvedSwarmRootPaths;
        readonly fsRootCid: string;
      } = await hubManager.resolveSwarmPaths(ref, readOptions);

      const [appsResult, bindingsResult, typeSkillsResult] = await Promise.all([
        hubManager.listApps(resolved.entry.alias, readOptions),
        hubManager.listBindings(resolved.entry.alias, readOptions),
        hubManager.listTypeSkills(resolved.entry.alias, readOptions),
      ]);

      return {
        swarm: resolved.entry.url,
        alias: alias ?? resolved.entry.alias,
        snapshotKey: resolved.fsRootCid,
        paths: resolved.paths,
        appEntries: appsResult.items.map((item) => ({
          name: item.name,
          cid: item.cid,
        })),
        bindings: bindingsResult.items.map((item) => ({
          schemaCid: item.schemaCid,
          appCid: item.appCid,
        })),
        typeSkills: typeSkillsResult.items,
        readBlock: async (cid, signal) => {
          const entry = await hubManager.requireEntry(resolved.entry.alias);
          return hubManager.withVerifiedFsStore(
            entry,
            signal ?? readOptions?.signal,
            ({ store }) =>
              store.block.get(cid, signal ? { signal } : undefined),
          );
        },
      };
    },
  };
}
