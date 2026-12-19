import { randomUUID } from "node:crypto";
import { CID } from "multiformats/cid";
import { unixfs } from "@helia/unixfs";
import type {
  IpfsAccess,
  IpfsEntry,
  IpfsNode,
} from "@silvermoon-work/ipfs-access";
import type { ExportContentOptions, UnixFSEntry } from "ipfs-unixfs-exporter";
import {
  createHintOnlyGatewayClient,
  withGatewayHints,
  type IpfsClient,
} from "./gateway.js";
import {
  GatewayGenerationManager,
  type PreparedGatewayChange,
} from "./gateway-generation.js";
import { contentStore, openContent, prepareContent } from "./content.js";
import {
  ContentBlocks,
  contentLinks,
  defaultContentLimits,
  type ContentLimits,
} from "./dag.js";
import { SharedContent } from "./storage.js";
import { ContentError } from "./errors.js";
import { markVerifiedClient } from "./verified.js";
import { composeSignals, withComposedSignal } from "./signals.js";
import { join } from "node:path";

const LOCAL_CLOSURE_CONCURRENCY = 24;
import {
  Retention,
  type RetentionPort,
  type RetentionCoordinationEvent,
  type RetentionOptions,
  type RetentionSqlEvent,
  type RetentionTelemetry,
} from "./retention.js";
import {
  validateConfiguration,
  type IpfsStoreOptions,
  type StoreConfiguration,
} from "./configuration.js";
export type { IpfsStoreOptions, StoreConfiguration } from "./configuration.js";
export type { PreparedGatewayChange } from "./gateway-generation.js";
export type {
  RetentionCoordinationEvent,
  RetentionOptions,
  RetentionSqlEvent,
  RetentionTelemetry,
};
export interface IpfsReadOptions {
  signal?: AbortSignal;
  hints?: readonly string[];
  allowGateway?: (url: URL) => boolean;
}
export interface PutContentOptions extends IpfsReadOptions {
  stageSession?: string;
}
export interface StagedBlock {
  cid: CID;
  bytes: Uint8Array;
}
export interface ImportBlocksOptions extends IpfsReadOptions {
  onRetained?: () => Promise<void> | void;
}
export interface StoreUsage {
  cachedBytes: number;
  pinnedBytes: number;
}
export interface ObserveRetentionOptions {
  signal?: AbortSignal;
  maxBlocks?: number;
  timeoutMs?: number;
}
export interface StoreRetentionOwnerRow {
  readonly ownerId: string;
  readonly recursiveRoots: readonly string[];
  readonly directRoots: readonly string[];
  readonly uniqueLocalBytes: number;
  readonly complete: boolean;
  readonly missingBlocks: readonly string[];
}
export interface StoreRetentionObservation {
  readonly sampledAt: string;
  readonly cachedBytes: number;
  readonly pinnedBytes: number;
  readonly protectedBytes: number;
  readonly reclaimableBytes: null;
  readonly complete: boolean;
  readonly incompleteReason: string | null;
  readonly truncated: boolean;
  readonly owners: readonly StoreRetentionOwnerRow[];
  readonly tempProtection: {
    readonly intentRoots: number;
    readonly directIntentRoots: number;
    readonly stagedBlocks: number;
    readonly uniqueLocalBytes: number;
  };
}
export interface StoreGcResult {
  removedBlocks: number;
  reclaimedBytes: number;
}
export type UnixfsNode = Extract<
  UnixFSEntry,
  { type: "file" | "raw" | "directory" }
>;

const HINT_SCOPE_KEY: IpfsClient = {
  block: {
    get: () => Promise.reject(new Error("Missing local content block.")),
  },
};

/** Verified IPFS/UnixFS content only. Configuration and source ownership belong to the host. */
export class IpfsStore implements IpfsClient, IpfsAccess {
  private baseConfiguration: StoreConfiguration;
  readonly limits: Readonly<ContentLimits>;
  private readonly lifetime = new AbortController();
  private readonly retainedBlocks = new Map<string, Uint8Array>();
  private readonly retentionBudget: { bytes: number; limit: number };
  private gatewayManager: GatewayGenerationManager | undefined;
  private ownsGatewayManager = true;
  private customSource = false;
  private backend: SharedContent | ContentBlocks;
  private retention?: Retention;
  private retentionStore?: IpfsStore;
  private coordinated = true;
  private source: IpfsClient | undefined;
  private closing?: Promise<void>;
  private ownsBackend = true;
  private upstream?: AbortSignal;
  private upstreamDispose: () => void = () => {};
  constructor(options: IpfsStoreOptions) {
    this.baseConfiguration = validateConfiguration(options);
    const config = this.baseConfiguration;
    this.limits = Object.freeze({ ...defaultContentLimits, ...config.limits });
    for (const [key, value] of Object.entries(this.limits))
      if (
        !Object.hasOwn(defaultContentLimits, key) ||
        (!(value === Infinity && ["bytes", "blocks"].includes(key)) &&
          (!Number.isSafeInteger(value) || value <= 0))
      )
        throw new Error("Invalid IPFS content capacity.");
    this.retentionBudget = { bytes: 0, limit: this.limits.bytes };
    this.gatewayManager = new GatewayGenerationManager(config.gateway);
    this.backend = new SharedContent(
      config.dataDir,
      undefined,
      this.limits.blockBytes,
      this.gatewayManager,
    );
  }
  get configuration(): StoreConfiguration {
    const base: StoreConfiguration = { ...this.baseConfiguration };
    delete base.gateway;
    const gateway = this.gatewayManager?.gateway;
    if (gateway !== undefined) {
      base.gateway =
        typeof gateway === "string" ? gateway : Object.freeze([...gateway]);
    }
    return base;
  }
  /** Adapt a caller-owned CAR or block port without reading configuration or owning its close. */
  static fromClient(
    client: IpfsClient,
    limits: Partial<ContentLimits> = {},
    dataDir?: string,
  ): IpfsStore {
    const value: unknown = client;
    if (
      !value ||
      typeof value !== "object" ||
      !("block" in value) ||
      !value.block ||
      typeof value.block !== "object" ||
      !("get" in value.block) ||
      typeof value.block.get !== "function"
    )
      throw new Error("An IPFS block port is required.");
    const effective = dataDir
      ? limits
      : { bytes: 256 * 1024 * 1024, blocks: 16_384, ...limits };
    const store = new IpfsStore({ dataDir: dataDir ?? ".", limits: effective });
    store.source = client;
    store.customSource = true;
    store.coordinated = false;
    store.gatewayManager = undefined;
    store.ownsGatewayManager = false;
    store.backend = dataDir
      ? new SharedContent(dataDir, client, store.limits.blockBytes)
      : new ContentBlocks(client, store.limits);
    return store;
  }
  get retainedBytes(): number {
    return this.retentionBudget.bytes;
  }
  get supportsRetention(): boolean {
    return this.coordinated;
  }
  /**
   * Prepare a live upstream Gateway change on an owning coordinated local Store.
   * Validates and allocates any lazy GatewayClient without network I/O; commit()
   * publishes synchronously for the next miss while in-flight reads drain cleanly.
   */
  prepareGatewayChange(
    next: StoreConfiguration["gateway"],
  ): PreparedGatewayChange {
    this.throwIfAborted();
    if (
      !this.coordinated ||
      !this.ownsBackend ||
      this.customSource ||
      !this.ownsGatewayManager ||
      !this.gatewayManager ||
      !(this.backend instanceof SharedContent)
    ) {
      throw new ContentError(
        "read_only",
        "Only an owning coordinated local Store can reconfigure its content gateway.",
      );
    }
    return this.gatewayManager.prepareChange(next);
  }
  /** Explicit host read-through port; publication and retention always stay local. */
  withLocalSource(source: IpfsClient): IpfsStore {
    if (!this.supportsRetention)
      throw new ContentError(
        "read_only",
        "Only coordinated local stores accept a local source.",
      );
    const store = new IpfsStore({
      dataDir: this.baseConfiguration.dataDir,
      ...(this.baseConfiguration.coordinationDir !== undefined
        ? { coordinationDir: this.baseConfiguration.coordinationDir }
        : {}),
      ...(this.baseConfiguration.singleProcessCoordination !== undefined
        ? {
            singleProcessCoordination:
              this.baseConfiguration.singleProcessCoordination,
          }
        : {}),
      ...(this.baseConfiguration.onCoordinationEvent
        ? { onCoordinationEvent: this.baseConfiguration.onCoordinationEvent }
        : {}),
      ...(this.baseConfiguration.onSqlEvent
        ? { onSqlEvent: this.baseConfiguration.onSqlEvent }
        : {}),
      limits: this.limits,
    });
    store.customSource = true;
    store.source = source;
    store.gatewayManager = this.gatewayManager;
    store.ownsGatewayManager = false;
    store.backend = new SharedContent(
      this.baseConfiguration.dataDir,
      source,
      this.limits.blockBytes,
      this.gatewayManager,
    );
    store.retentionStore = this.retentionStore ?? this;
    return store;
  }
  /** Independent reader budget/lifetime; closing it never closes the shared backing store. */
  scope(limits: Partial<ContentLimits> = {}): IpfsStore {
    const effective = { ...this.limits, ...limits };
    for (const key of Object.keys(this.limits) as (keyof ContentLimits)[])
      effective[key] = Math.min(effective[key], this.limits[key]);
    const reader = new IpfsStore({ dataDir: ".", limits: effective });
    reader.backend = this.backend;
    reader.source = this.source;
    reader.customSource = this.customSource;
    reader.gatewayManager = this.gatewayManager;
    reader.ownsGatewayManager = false;
    reader.ownsBackend = false;
    const upstreamComposed = this.composeSignal({});
    reader.upstream = upstreamComposed.signal;
    reader.upstreamDispose = upstreamComposed.dispose;
    reader.coordinated = this.coordinated;
    reader.baseConfiguration = this.baseConfiguration;
    reader.retentionStore = this;
    return reader;
  }
  private throwIfAborted(): void {
    this.lifetime.signal.throwIfAborted();
    this.upstream?.throwIfAborted();
  }
  private composeSignal(options: IpfsReadOptions) {
    return composeSignals(this.lifetime.signal, this.upstream, options.signal);
  }
  private withSignal<T>(
    options: IpfsReadOptions,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    return withComposedSignal(
      [this.lifetime.signal, this.upstream, options.signal],
      fn,
    );
  }
  private client(options: IpfsReadOptions): IpfsClient {
    if (!options.hints?.length || !options.allowGateway) return this.backend;
    const hints = options.hints;
    const allowGateway = options.allowGateway;
    if (
      this.backend instanceof SharedContent &&
      this.gatewayManager &&
      !this.customSource
    ) {
      const backend = this.backend;
      const manager = this.gatewayManager;
      const hintScopeKey: IpfsClient = {
        block: {
          get: () => HINT_SCOPE_KEY.block.get(""),
        },
      };
      return markVerifiedClient({
        block: {
          get: (cid, request) =>
            backend.readBlock(cid, request, hintScopeKey, {
              generation: manager.generation,
              acquire: () => {
                const lease = manager.acquireLease();
                const hinted = lease.client
                  ? withGatewayHints(lease.client, hints, allowGateway)
                  : createHintOnlyGatewayClient(hints, allowGateway);
                return {
                  generation: lease.generation,
                  client: hinted,
                  release: () => {
                    lease.release();
                  },
                };
              },
            }),
        },
      });
    }
    const source = this.source
      ? withGatewayHints(this.source, hints, allowGateway)
      : createHintOnlyGatewayClient(hints, allowGateway);
    return markVerifiedClient({
      block: {
        get: async (cid, request) => {
          return this.backend.readBlock(cid, request, source);
        },
      },
    });
  }
  private access(signal: AbortSignal) {
    return {
      signal,
      ...(this.limits.bytes === Infinity && this.limits.blocks === Infinity
        ? { cacheBytes: 16 * 1024 * 1024 }
        : {}),
      retainedBlocks: this.retainedBlocks,
      retentionBudget: this.retentionBudget,
      maxBlockBytes: this.limits.blockBytes,
      maxDagBlocks: this.limits.blocks,
      depth: this.limits.depth,
    };
  }
  readonly block = {
    get: async (
      cid: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<Uint8Array> => {
      return this.withSignal(options, async (signal) => {
        const access = this.access(signal);
        access.signal.throwIfAborted();
        const key = CID.parse(cid).toV1().toString();
        const retained = this.retainedBlocks.get(key);
        if (retained) return Uint8Array.from(retained);
        // Low-level reads retain and verify through the same bounded content path as UnixFS reads.
        for await (const bytes of contentStore(this.backend, access).get(
          CID.parse(cid),
        ))
          return Uint8Array.from(bytes);
        throw new Error("Missing local content block.");
      });
    },
  };
  async put(
    cid: CID,
    bytes: Uint8Array,
    options: IpfsReadOptions = {},
  ): Promise<void> {
    await this.withSignal(options, async (signal) => {
      await this.backend.put(cid, bytes, { signal });
    });
  }
  private retentionPort(): RetentionPort {
    return {
      prepare: async (root, signal) => {
        await this.withSignal(signal ? { signal } : {}, (effectiveSignal) =>
          prepareContent(this.backend, root, {
            cacheBlocks: false,
            signal: effectiveSignal,
            maxBlockBytes: this.limits.blockBytes,
            maxDagBlocks: this.limits.blocks,
            depth: this.limits.depth,
            retentionBudget: { bytes: 0, limit: this.limits.bytes },
            retainedBlocks: new Map(),
          }),
        );
      },
      prepareDirect: async (root, signal) => {
        await this.withSignal(
          signal ? { signal } : {},
          async (effectiveSignal) => {
            await this.backend.readBlock(CID.parse(root).toString(), {
              signal: effectiveSignal,
            });
          },
        );
      },
    };
  }
  private coordinator(): Retention {
    this.throwIfAborted();
    if (!this.supportsRetention)
      throw new ContentError(
        "read_only",
        "Source adapters do not support coordinated retention.",
      );
    if (this.retentionStore) return this.retentionStore.coordinator();
    if (!this.retention) {
      const config = this.configuration;
      const directory =
        config.coordinationDir ?? join(config.dataDir, "retention");
      this.retention = new Retention(directory, this.retentionPort(), {
        ...(config.singleProcessCoordination !== undefined
          ? { singleProcessCoordination: config.singleProcessCoordination }
          : {}),
        ...(config.onCoordinationEvent
          ? { onCoordinationEvent: config.onCoordinationEvent }
          : {}),
        ...(config.onSqlEvent ? { onSqlEvent: config.onSqlEvent } : {}),
      });
    }
    return this.retention;
  }
  registerOwner(owner: string, roots: readonly string[]): void {
    this.throwIfAborted();
    this.coordinator().register(owner, roots);
  }
  registerDirectOwner(owner: string, roots: readonly string[]): void {
    this.throwIfAborted();
    this.coordinator().registerDirect(owner, roots);
  }
  async registerOwnerAsync(
    owner: string,
    roots: readonly string[],
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().registerAsync(owner, roots, signal),
    );
  }
  async registerDirectOwnerAsync(
    owner: string,
    roots: readonly string[],
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().registerDirectAsync(owner, roots, signal),
    );
  }
  async retain(
    owner: string,
    roots: readonly string[],
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().retain(owner, roots, signal, this.retentionPort()),
    );
  }
  async retainDirect(
    owner: string,
    roots: readonly string[],
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().retainDirect(
        owner,
        roots,
        signal,
        this.retentionPort(),
      ),
    );
  }
  async confirmRetained(
    owner: string,
    roots: readonly string[],
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().confirm(owner, roots, signal),
    );
  }
  async confirmDirectRetained(
    owner: string,
    roots: readonly string[],
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().confirmDirect(owner, roots, signal),
    );
  }
  async recoverOwner(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    options: IpfsReadOptions & { isIdle?: () => boolean } = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().recover(owner, roots, signal, options.isIdle),
    );
  }
  async reconcile(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    options: IpfsReadOptions = {},
  ): Promise<number> {
    return this.withSignal(options, (signal) =>
      this.coordinator().reconcile(owner, roots, signal, this.retentionPort()),
    );
  }
  async reconcileDirect(
    owner: string,
    roots: readonly string[] | (() => readonly string[]),
    options: IpfsReadOptions = {},
  ): Promise<number> {
    return this.withSignal(options, (signal) =>
      this.coordinator().reconcileDirect(
        owner,
        roots,
        signal,
        this.retentionPort(),
      ),
    );
  }
  async pin(root: CID | string, options: IpfsReadOptions = {}): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().pin(root.toString(), signal, this.retentionPort()),
    );
  }
  async pinDirect(
    root: CID | string,
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().pinDirect(
        root.toString(),
        signal,
        this.retentionPort(),
      ),
    );
  }
  async unpin(
    root: CID | string,
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().unpin(root.toString(), signal),
    );
  }
  async unpinDirect(
    root: CID | string,
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().unpinDirect(root.toString(), signal),
    );
  }
  pins(): readonly string[] {
    return this.coordinator().pins();
  }
  directPins(): readonly string[] {
    return this.coordinator().directPins();
  }
  private localMaintenance(): SharedContent {
    this.throwIfAborted();
    if (!this.supportsRetention || !(this.backend instanceof SharedContent))
      throw new ContentError(
        "unsupported_content",
        "Space queries and garbage collection require a coordinated local Store.",
      );
    return this.backend;
  }
  private async localClosure(
    backend: SharedContent,
    roots: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, number>> {
    const maxDepth = this.limits.depth;
    const blocks = new Map<string, number>();
    const decoded = new Map<
      string,
      { size: number; links: readonly string[] }
    >();
    const visited = new Set<string>();
    const rootKeys: string[] = [];
    let frontier: CID[] = [];
    for (const root of roots) {
      const cid = CID.parse(root);
      const key = cid.toV1().toString();
      rootKeys.push(key);
      if (!visited.has(key)) {
        visited.add(key);
        frontier.push(cid);
      }
    }
    let depth = 0;
    while (frontier.length > 0) {
      signal.throwIfAborted();
      if (depth > maxDepth)
        throw new Error("IPFS DAG depth capacity exceeded.");
      const current = frontier;
      const nextFrontier: CID[] = [];
      let nextIndex = 0;
      const errors: unknown[] = [];
      const worker = async (): Promise<void> => {
        while (errors.length === 0 && nextIndex < current.length) {
          const cid = current[nextIndex++]!;
          const key = cid.toV1().toString();
          try {
            signal.throwIfAborted();
            const bytes = await backend.readLocalBlock(cid, signal);
            const links = contentLinks(cid, bytes);
            blocks.set(key, bytes.byteLength);
            const linkKeys: string[] = [];
            for (const link of links) {
              const linkKey = link.toV1().toString();
              linkKeys.push(linkKey);
              if (!visited.has(linkKey)) {
                visited.add(linkKey);
                nextFrontier.push(link);
              }
            }
            decoded.set(key, { size: bytes.byteLength, links: linkKeys });
          } catch (error) {
            errors.push(error);
            return;
          }
        }
      };
      const concurrency = Math.min(LOCAL_CLOSURE_CONCURRENCY, current.length);
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (errors.length > 0) throw errors[0];
      frontier = nextFrontier;
      depth++;
    }
    const heights = new Map<string, number>();
    const computeHeight = (key: string): number => {
      const cached = heights.get(key);
      if (cached !== undefined) return cached;
      const entry = decoded.get(key)!;
      let height = 0;
      for (const link of entry.links) {
        height = Math.max(height, 1 + computeHeight(link));
      }
      heights.set(key, height);
      return height;
    };
    const checkPerRootLimits =
      this.limits.blocks < Infinity || this.limits.bytes < Infinity;
    for (const rootKey of rootKeys) {
      if (computeHeight(rootKey) > maxDepth)
        throw new Error("IPFS DAG depth capacity exceeded.");
      if (checkPerRootLimits) {
        const seen = new Set<string>();
        let total = 0;
        const stack = [rootKey];
        while (stack.length > 0) {
          const key = stack.pop()!;
          if (seen.has(key)) continue;
          seen.add(key);
          if (seen.size > this.limits.blocks)
            throw new Error("IPFS block capacity exceeded.");
          const entry = decoded.get(key)!;
          total += entry.size;
          if (total > this.limits.bytes)
            throw new ContentError(
              "capacity_exceeded",
              "IPFS DAG byte capacity exceeded.",
            );
          for (const link of entry.links) {
            if (!seen.has(link)) stack.push(link);
          }
        }
      }
    }
    return blocks;
  }
  async usage(options: IpfsReadOptions = {}): Promise<StoreUsage> {
    const backend = this.localMaintenance();
    return this.withSignal(options, (signal) =>
      this.coordinator().maintain(async ({ pinned, directPinned }) => {
        const inventory = await backend.inventory(signal);
        const blocks = await this.localClosure(backend, pinned, signal);
        for (const key of directPinned) {
          const cid = CID.parse(key);
          const canonical = cid.toV1().toString();
          if (blocks.has(canonical)) continue;
          const bytes = await backend.readLocalBlock(cid, signal);
          blocks.set(canonical, bytes.byteLength);
        }
        return {
          cachedBytes: [...inventory.values()].reduce(
            (sum, size) => sum + size,
            0,
          ),
          pinnedBytes: [...blocks.values()].reduce(
            (sum, size) => sum + size,
            0,
          ),
        };
      }, signal),
    );
  }
  async observeRetention(
    options: ObserveRetentionOptions = {},
  ): Promise<StoreRetentionObservation> {
    const backend = this.localMaintenance();
    return this.withSignal(options, (signal) => {
      const maxBlocks = options.maxBlocks ?? 100_000;
      const timeoutMs = options.timeoutMs ?? 5_000;
      if (
        !Number.isSafeInteger(maxBlocks) ||
        maxBlocks < 1 ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1
      ) {
        throw new ContentError(
          "capacity_exceeded",
          "Invalid retention observation limits.",
        );
      }
      const deadline = performance.now() + timeoutMs;
      return this.coordinator().observe(async (snapshot) => {
        const sampledAt = new Date().toISOString();
        const inventory = await backend.inventory(signal);
        const cachedBytes = [...inventory.values()].reduce(
          (sum, size) => sum + size,
          0,
        );
        const budget: { truncated: boolean; reason: string | null } = {
          truncated: false,
          reason: null,
        };
        const decodedLinks = new Map<string, readonly string[]>();
        const globalVisited = new Set<string>();

        const checkBudget = (): boolean => {
          signal.throwIfAborted();
          if (budget.truncated) return false;
          if (performance.now() >= deadline) {
            budget.truncated = true;
            budget.reason ??= "timeout";
            return false;
          }
          if (globalVisited.size >= maxBlocks) {
            budget.truncated = true;
            budget.reason ??= "block_limit_exceeded";
            return false;
          }
          return true;
        };

        const readLocalLinks = async (
          key: string,
        ): Promise<{ size: number; links: readonly string[] } | null> => {
          const size = inventory.get(key);
          if (size === undefined) return null;
          const cached = decodedLinks.get(key);
          if (cached) return { size, links: cached };
          try {
            const cid = CID.parse(key);
            const bytes = await backend.readLocalBlock(cid, signal);
            const links = contentLinks(cid, bytes).map((link) =>
              link.toV1().toString(),
            );
            decodedLinks.set(key, links);
            return { size: bytes.byteLength, links };
          } catch (error) {
            if (
              error instanceof ContentError &&
              error.code === "missing_block"
            ) {
              return null;
            }
            throw error;
          }
        };

        const collectClosure = async (
          recursiveRoots: readonly string[],
          directRoots: readonly string[],
        ): Promise<{
          blocks: Map<string, number>;
          missingBlocks: string[];
          complete: boolean;
        }> => {
          const blocks = new Map<string, number>();
          const missing = new Set<string>();
          const queue: string[] = [];
          const seen = new Set<string>();
          for (const root of recursiveRoots) {
            const key = CID.parse(root).toV1().toString();
            if (!seen.has(key)) {
              seen.add(key);
              queue.push(key);
            }
          }
          for (let idx = 0; idx < queue.length; idx++) {
            if (!checkBudget()) {
              return {
                blocks,
                missingBlocks: [...missing].sort(),
                complete: false,
              };
            }
            const key = queue[idx]!;
            globalVisited.add(key);
            const entry = await readLocalLinks(key);
            if (!entry) {
              missing.add(key);
              continue;
            }
            blocks.set(key, entry.size);
            for (const link of entry.links) {
              if (!seen.has(link)) {
                seen.add(link);
                queue.push(link);
              }
            }
          }
          for (const root of directRoots) {
            if (!checkBudget()) {
              return {
                blocks,
                missingBlocks: [...missing].sort(),
                complete: false,
              };
            }
            const key = CID.parse(root).toV1().toString();
            globalVisited.add(key);
            const size = inventory.get(key);
            if (size === undefined) {
              missing.add(key);
            } else {
              blocks.set(key, size);
            }
          }
          return {
            blocks,
            missingBlocks: [...missing].sort(),
            complete: missing.size === 0 && !budget.truncated,
          };
        };

        const protectedBlocks = new Map<string, number>();
        const mergeInto = (
          target: Map<string, number>,
          source: Map<string, number>,
        ) => {
          for (const [k, v] of source) target.set(k, v);
        };

        const pinClosure = await collectClosure(
          snapshot.pinned,
          snapshot.directPinned,
        );
        mergeInto(protectedBlocks, pinClosure.blocks);
        const pinnedBytes = [...pinClosure.blocks.values()].reduce(
          (sum, size) => sum + size,
          0,
        );
        if (!pinClosure.complete) {
          budget.reason ??= "missing_blocks";
        }

        const ownerMap = new Map<
          string,
          { recursiveRoots: string[]; directRoots: string[] }
        >();
        for (const entry of snapshot.owners) {
          ownerMap.set(entry.id, {
            recursiveRoots: [...entry.roots],
            directRoots: [],
          });
        }
        for (const entry of snapshot.directOwners) {
          const existing = ownerMap.get(entry.id);
          if (existing) existing.directRoots.push(...entry.roots);
          else
            ownerMap.set(entry.id, {
              recursiveRoots: [],
              directRoots: [...entry.roots],
            });
        }

        const owners: StoreRetentionOwnerRow[] = [];
        for (const ownerId of [...ownerMap.keys()].sort()) {
          const entry = ownerMap.get(ownerId)!;
          const result = await collectClosure(
            entry.recursiveRoots,
            entry.directRoots,
          );
          mergeInto(protectedBlocks, result.blocks);
          if (!result.complete) {
            budget.reason ??= "missing_blocks";
          }
          owners.push({
            ownerId,
            recursiveRoots: entry.recursiveRoots,
            directRoots: entry.directRoots,
            uniqueLocalBytes: [...result.blocks.values()].reduce(
              (sum, size) => sum + size,
              0,
            ),
            complete: result.complete,
            missingBlocks: result.missingBlocks,
          });
        }

        const tempClosure = await collectClosure(snapshot.intents, [
          ...snapshot.directIntents,
          ...snapshot.staged,
        ]);
        mergeInto(protectedBlocks, tempClosure.blocks);
        if (!tempClosure.complete) {
          budget.reason ??= "missing_blocks";
        }

        const protectedBytes = [...protectedBlocks.values()].reduce(
          (sum, size) => sum + size,
          0,
        );
        const complete =
          !budget.truncated &&
          pinClosure.complete &&
          tempClosure.complete &&
          owners.every((row) => row.complete);

        return {
          sampledAt,
          cachedBytes,
          pinnedBytes,
          protectedBytes,
          reclaimableBytes: null,
          complete,
          incompleteReason: complete ? null : (budget.reason ?? "incomplete"),
          truncated: budget.truncated,
          owners,
          tempProtection: {
            intentRoots: snapshot.intents.length,
            directIntentRoots: snapshot.directIntents.length,
            stagedBlocks: snapshot.staged.length,
            uniqueLocalBytes: [...tempClosure.blocks.values()].reduce(
              (sum, size) => sum + size,
              0,
            ),
          },
        };
      }, signal);
    });
  }
  async gc(options: IpfsReadOptions = {}): Promise<StoreGcResult> {
    const backend = this.localMaintenance();
    return this.withSignal(options, (signal) =>
      this.coordinator().maintain(async ({ roots, directRoots, staged }) => {
        const inventory = await backend.inventory(signal);
        const marked = await this.localClosure(backend, roots, signal);
        for (const key of directRoots) {
          const cid = CID.parse(key);
          const canonical = cid.toV1().toString();
          if (marked.has(canonical)) continue;
          const bytes = await backend.readLocalBlock(cid, signal);
          marked.set(canonical, bytes.byteLength);
        }
        for (const key of staged) marked.set(key, 0);
        let removedBlocks = 0;
        let reclaimedBytes = 0;
        // Complete verification before any deletion. New publications outside this snapshot survive.
        for (const key of inventory.keys()) {
          signal.throwIfAborted();
          if (marked.has(key)) continue;
          reclaimedBytes += await backend.removeBlock(key, signal);
          removedBlocks++;
        }
        await backend.cleanupTempFiles(signal);
        return { removedBlocks, reclaimedBytes };
      }, signal),
    );
  }
  async stageBlock(
    session: string,
    cid: CID,
    bytes: Uint8Array,
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().stage(
        session,
        cid.toString(),
        () => this.backend.put(cid, bytes, { signal }),
        signal,
      ),
    );
  }
  async stageBlocks(
    session: string,
    blocks: readonly StagedBlock[],
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().stageBatch(
        session,
        blocks.map(({ cid, bytes }) => ({
          cid: cid.toString(),
          write: () => this.backend.put(cid, bytes, { signal }),
        })),
        signal,
      ),
    );
  }
  async finishImport(
    session: string,
    root: CID | string,
    owner?: string,
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().finish(
        session,
        root.toString(),
        owner,
        signal,
        this.retentionPort(),
      ),
    );
  }
  async importBlocks(
    session: string,
    blocks: readonly StagedBlock[],
    root: CID | string,
    owner?: string,
    options: ImportBlocksOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().importBatch(
        session,
        blocks.map(({ cid, bytes }) => ({
          cid: cid.toString(),
          write: () => this.backend.put(cid, bytes, { signal }),
        })),
        root.toString(),
        owner,
        signal,
        options.onRetained,
        this.retentionPort(),
      ),
    );
  }
  async discardImport(
    session: string,
    options: IpfsReadOptions = {},
  ): Promise<void> {
    return this.withSignal(options, (signal) =>
      this.coordinator().discard(session, signal),
    );
  }
  async read(
    path: CID | string,
    options: IpfsReadOptions = {},
  ): Promise<UnixfsNode> {
    const root = CID.parse(path.toString().split("/")[0]!);
    if (root.code !== 0x55 && root.code !== 0x70)
      throw new ContentError(
        "unsupported_content",
        "Only regular UnixFS files and directories are supported.",
      );
    const composed = this.composeSignal(options);
    let node: UnixFSEntry;
    try {
      node = await openContent(
        this.client(options),
        path.toString(),
        this.access(composed.signal),
      );
    } finally {
      composed.dispose();
    }
    if (node.type === "directory") {
      const baseLifetime = this.lifetime.signal;
      const baseUpstream = this.upstream;
      return {
        ...node,
        entries: async function* (entryOptions: ExportContentOptions = {}) {
          const { signal, dispose } = composeSignals(
            baseLifetime,
            baseUpstream,
            options.signal,
            entryOptions.signal,
          );
          try {
            signal.throwIfAborted();
            for await (const entry of node.entries({
              ...entryOptions,
              signal,
            })) {
              signal.throwIfAborted();
              yield entry;
            }
            signal.throwIfAborted();
          } finally {
            dispose();
          }
        },
      };
    }
    if (
      node.type !== "raw" &&
      !(node.type === "file" && ["file", "raw"].includes(node.unixfs.type))
    )
      throw new ContentError(
        "unsupported_content",
        "Only regular UnixFS files and directories are supported.",
      );
    const baseLifetime = this.lifetime.signal;
    const baseUpstream = this.upstream;
    return {
      ...node,
      content: async function* (contentOptions: ExportContentOptions = {}) {
        const { signal, dispose } = composeSignals(
          baseLifetime,
          baseUpstream,
          options.signal,
          contentOptions.signal,
        );
        try {
          signal.throwIfAborted();
          for await (const chunk of node.content({
            ...contentOptions,
            signal,
          })) {
            signal.throwIfAborted();
            yield chunk;
          }
          signal.throwIfAborted();
        } finally {
          dispose();
        }
      },
    };
  }
  async readContent(
    cid: CID,
    options: IpfsReadOptions = {},
  ): Promise<IpfsNode> {
    const lifetime = new AbortController();
    const { signal, dispose } = composeSignals(lifetime.signal, options.signal);
    let node: UnixfsNode;
    try {
      node = await this.read(cid, { ...options, signal });
    } catch (error) {
      dispose();
      throw error;
    }
    if (node.type === "directory") {
      const read = this.read.bind(this);
      const entries = async function* (): AsyncIterable<IpfsEntry> {
        try {
          for await (const entry of node.entries()) {
            const target = await read(entry.cid, { ...options, signal });
            yield {
              name: entry.name,
              kind: target.type === "directory" ? "directory" : "file",
              cid: entry.cid,
            };
          }
        } finally {
          dispose();
        }
      };
      return { kind: "directory", entries: entries() };
    }
    const iterator = node.content()[Symbol.asyncIterator]();
    return {
      kind: "file",
      content: new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const result = await iterator.next();
              if (result.done) {
                dispose();
                controller.close();
              } else {
                controller.enqueue(result.value);
              }
            } catch (error) {
              dispose();
              controller.error(error);
            }
          },
          async cancel() {
            lifetime.abort(new Error("IPFS file stream canceled."));
            try {
              await iterator.return();
            } finally {
              dispose();
            }
          },
        },
        { highWaterMark: 0 },
      ),
    };
  }
  async putContent(
    content: ReadableStream<Uint8Array>,
    options: PutContentOptions = {},
  ): Promise<CID> {
    return this.withSignal(options, async (signal) => {
      signal.throwIfAborted();
      if (!(content instanceof ReadableStream))
        throw new ContentError(
          "unsupported_content",
          "putContent requires a byte stream.",
        );
      const reader = content.getReader();
      let imported = 0;
      const manageStage = this.supportsRetention && !options.stageSession;
      const stageSession = this.supportsRetention
        ? (options.stageSession ?? `put-content:${randomUUID()}`)
        : undefined;
      const stageState = { staged: false };
      const getBlock = this.block.get;
      const putBlock = this.put.bind(this);
      const stageBlock = this.stageBlock.bind(this);
      const limits = this.limits;
      const blockstore = {
        get: async function* (cid: CID) {
          yield await getBlock(cid.toString(), { signal });
        },
        put: async (cid: CID, bytes: Uint8Array) => {
          signal.throwIfAborted();
          if (!(bytes instanceof Uint8Array))
            throw new ContentError(
              "unsupported_content",
              "putContent requires bytes.",
            );
          if (bytes.byteLength > limits.blockBytes)
            throw new ContentError(
              "capacity_exceeded",
              "IPFS block byte capacity exceeded.",
            );
          if (stageSession !== undefined) {
            stageState.staged = true;
            await stageBlock(stageSession, cid, bytes, options);
          } else {
            await putBlock(cid, bytes, options);
          }
          return cid;
        },
        has: async (cid: CID) => {
          try {
            await getBlock(cid.toString(), { signal });
            return true;
          } catch {
            return false;
          }
        },
      };
      async function* input() {
        for (;;) {
          signal.throwIfAborted();
          const item = await reader.read();
          if (item.done) return;
          if (!(item.value instanceof Uint8Array))
            throw new ContentError(
              "unsupported_content",
              "putContent requires bytes.",
            );
          imported += item.value.byteLength;
          if (imported > limits.bytes)
            throw new ContentError(
              "capacity_exceeded",
              "IPFS import byte capacity exceeded.",
            );
          for (let offset = 0; offset < item.value.length; offset += 262_144)
            yield item.value.subarray(offset, offset + 262_144);
        }
      }
      try {
        const cid = await unixfs({ blockstore }).addByteStream(input(), {
          signal,
          cidVersion: 1,
          rawLeaves: true,
          blockWriteConcurrency: 1,
        });
        await this.read(cid, options);
        return cid;
      } finally {
        try {
          try {
            await reader.cancel();
          } finally {
            reader.releaseLock();
          }
        } finally {
          if (manageStage && stageState.staged && stageSession) {
            await this.discardImport(stageSession).catch(() => {});
          }
        }
      }
    });
  }
  async resolveContent(
    cid: CID,
    path: string,
    options: IpfsReadOptions = {},
  ): Promise<CID> {
    if (
      typeof path !== "string" ||
      path.includes("\0") ||
      path.includes("\\") ||
      (path !== "" &&
        path.split("/").some((part) => !part || part === "." || part === ".."))
    )
      throw new ContentError(
        "unsupported_content",
        "Expected a directory-relative content path.",
      );
    if (path === "") return (await this.read(cid, options)).cid;
    let target = cid;
    for (const part of path.split("/")) {
      const directory = await this.read(target, options);
      if (directory.type !== "directory")
        throw new ContentError(
          "unsupported_content",
          "Cannot resolve a path through a file.",
        );
      target = (await this.read(`${target.toString()}/${part}`, options)).cid;
    }
    return target;
  }
  async prepare(
    root: CID | string,
    options: IpfsReadOptions = {},
  ): Promise<void> {
    const composed = this.composeSignal(options);
    try {
      await prepareContent(
        this.client(options),
        root.toString(),
        this.access(composed.signal),
      );
    } finally {
      composed.dispose();
    }
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.upstreamDispose();
      this.lifetime.abort(new Error("IPFS store is closed."));
      let closeError: unknown;
      if (this.ownsBackend) {
        try {
          await this.backend.close();
        } catch (error) {
          closeError ??= error;
        }
      }
      if (this.ownsBackend) {
        try {
          await this.retention?.close();
        } catch (error) {
          closeError ??= error;
        }
      }
      if (this.ownsGatewayManager) {
        try {
          await this.gatewayManager?.close();
        } catch (error) {
          closeError ??= error;
        }
      }
      this.retainedBlocks.clear();
      this.retentionBudget.bytes = 0;
      if (closeError !== undefined) {
        throw closeError instanceof Error
          ? closeError
          : new Error("IPFS store cleanup failed.", { cause: closeError });
      }
    })();
    return this.closing;
  }
}
