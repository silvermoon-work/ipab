import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "./app-reference.js";
import {
  nodeError,
  resolveLocalBundleInput,
  snapshotLocalBundle,
} from "./authoring.js";
import { builtinContent } from "./builtins.js";
import {
  effectiveConfig,
  isLocalSwarm,
  LOCAL_SWARM_ALIAS,
  resolveSessionPolicyConfig,
  storeConfiguration,
  type ConfigKey,
  type ConfigValue,
} from "./config.js";
import { createPlatformProcessMemorySampler } from "./process-memory.js";
import { openBrowserSessionUrl, openWebAppUrl } from "./daemon.js";
import {
  DEFAULT_EMBED_LIMITS_CONFIG,
  IPAB_EMBED_CAPABILITY,
  type EmbedSessionTargetSpec,
} from "./daemon-embed-session.js";
import { DaemonHubManager } from "./daemon-hub.js";
import type { DaemonMcpBackend } from "./daemon-mcp.js";
import {
  BundleCardPreviewCache,
  PreviewThumbnailRegistry,
} from "./daemon-preview-assets.js";
import {
  decodeIpcValue,
  encodeIpcValue,
  type DaemonErrorPayload,
  type DaemonNdjsonFrame,
  type EncodedBytes,
} from "./daemon-protocol.js";
import {
  SessionRegistry,
  type DaemonShutdownResult,
  type ResolvedOpenTarget,
  type SessionDetail,
  type SessionRunHost,
  type SessionStatus,
} from "./daemon-session-registry.js";
import {
  DaemonTelemetry,
  extractRequestId,
  REQUEST_ID_HEADER,
} from "./daemon-telemetry.js";
import { HostError, message } from "./errors.js";
import { listHistory, type Ownership } from "./history.js";
import { readRawDefaultHubSwarmAlias } from "./hub-store.js";
import { formalName } from "./name-reference.js";
import { hubSearchIndexPrefix } from "./search-index.js";
import type {
  SessionNoteHistoryParams,
  SessionNoteHistoryResponse,
  SessionNoteResponse,
  SetSessionNoteResult,
} from "./session-note.js";
import { ValidatedAppCache } from "./space.js";
import { State, type RunRecord } from "./state.js";
import { openStateStorage } from "./state-storage.js";
import { privateDirectory } from "./swarm-files.js";
import {
  resolveReference,
  swarmMeta,
  type InProcessKeyedMutex,
  type SwarmContext,
} from "./swarm.js";
import { SwarmDirectoryAggregator } from "./swarm-directory.js";
import { readSwarmFsSnapshot, statSwarmFsPath } from "./swarm-fs.js";
import { SystemConsoleHost, type ActiveRunSnapshot } from "./system-console.js";
import { DaemonConsoleAdapter } from "./daemon-service/console-adapter.js";
import {
  KeyedMutex,
  LOCAL_SWARM_MUTEX_KEY,
  MAX_CARD_PREVIEW_BATCH_TARGETS,
  swarmFsMutexKey,
  type ActiveRunSession,
  type BuiltinContent,
  type DaemonCardPreview,
  type DaemonCardPreviewBatchItem,
  type DaemonCardPreviewSnapshot,
  type DaemonCardPreviewThumbnail,
  type DaemonServiceOptions,
  type OpenDraftTarget,
} from "./daemon-service/helpers.js";
import { DaemonHttpRouter } from "./daemon-service/http-router.js";
import { DaemonMcpBackendFactory } from "./daemon-service/mcp-backend.js";
import { DaemonRunsCoordinator } from "./daemon-service/runs-coordinator.js";
import { DaemonSessionsManager } from "./daemon-service/sessions-manager.js";
import { DaemonStoreAndCatalog } from "./daemon-service/store-and-catalog.js";
import { DaemonSwarmFsHandlers } from "./daemon-service/swarm-fs-handlers.js";

export {
  decodeIpcValue,
  encodeIpcValue,
  isLocalSwarm,
  KeyedMutex,
  LOCAL_SWARM_MUTEX_KEY,
  MAX_CARD_PREVIEW_BATCH_TARGETS,
  swarmFsMutexKey,
  type DaemonCardPreview,
  type DaemonCardPreviewBatchItem,
  type DaemonCardPreviewSnapshot,
  type DaemonCardPreviewThumbnail,
  type DaemonErrorPayload,
  type DaemonNdjsonFrame,
  type DaemonServiceOptions,
  type EncodedBytes,
};

export class DaemonService {
  private readonly consoleAdapter: DaemonConsoleAdapter;
  private readonly sessionsManager: DaemonSessionsManager;
  private readonly swarmFsHandlers: DaemonSwarmFsHandlers;
  private readonly storeAndCatalog: DaemonStoreAndCatalog;
  private readonly runsCoordinator: DaemonRunsCoordinator;
  private readonly httpRouter: DaemonHttpRouter;
  private readonly mcpBackendFactory: DaemonMcpBackendFactory;

  readonly stateDir: string;

  readonly startedAt: string;

  readonly generation: string;

  readonly env: NodeJS.ProcessEnv;

  readonly state: State;

  readonly telemetry: DaemonTelemetry;

  readonly mutex: InProcessKeyedMutex;

  readonly builtins: BuiltinContent;

  readonly hubManager: DaemonHubManager;

  readonly sessionRegistry: SessionRegistry;

  readonly previewThumbnailRegistry = new PreviewThumbnailRegistry();

  readonly cardPreviewCache = new BundleCardPreviewCache();

  readonly validatedAppCache = new ValidatedAppCache();

  readonly swarmDirectory = new SwarmDirectoryAggregator();

  private daemonPort: number | null = null;

  readonly systemConsole: SystemConsoleHost;

  private storeBase: IpfsStore | undefined;

  private sharedStore: IpfsStore | undefined;

  private storeInit: Promise<IpfsStore> | undefined;

  private builtinBaseStore: IpfsStore | undefined;

  private readonly storeGatewayMutexKey = "daemon:store-gateway";

  private hubCacheStore: IpfsStore | undefined;

  private readonly ownsState: boolean;

  private readonly ownsStore: boolean;

  private readonly allowStoreGatewayReconfiguration: boolean;

  private readonly customFetch: typeof fetch | undefined;

  private readonly diagnostic: ((text: string) => void) | undefined;

  private readonly ensureDaemonFn: (() => Promise<void>) | undefined;

  private readonly onSwarmChange: ((url?: string) => void) | undefined;

  private readonly activeRuns = new Map<string, ActiveRunSession>();

  private readonly runDraftTargets = new Map<string, OpenDraftTarget>();

  private readonly activeRequests = new Map<AbortController, Promise<void>>();

  private readonly sessionNoteDeleteMutex = new KeyedMutex();

  private readonly deletingSessionCounts = new Map<string, number>();

  private readonly runtimeSecrets = new Set<string>();

  private closing = false;

  private closePromise: Promise<void> | undefined;

  static async create(options: DaemonServiceOptions): Promise<DaemonService> {
    const stateDir = resolve(options.stateDir);
    const env = options.env ?? process.env;
    const telemetry =
      options.telemetry ??
      new DaemonTelemetry({
        env,
        logPath: join(stateDir, "swarm-daemon", "telemetry.log"),
      });
    const ownsState = !options.state;
    const builtins = await builtinContent();
    let state: State;
    if (options.state) {
      state = options.state;
    } else {
      openStateStorage(stateDir, env);
      await privateDirectory(stateDir, "swarm-daemon");
      state = new State(stateDir, env, (db) =>
        telemetry.wrapDatabase(db, "state"),
      );
    }
    const ownsStore = !options.store;
    let service: DaemonService | undefined;
    try {
      service = new DaemonService(
        stateDir,
        env,
        state,
        ownsState,
        options.store,
        ownsStore,
        options.allowStoreGatewayReconfiguration ?? false,
        telemetry,
        options.inProcessMutex ?? new KeyedMutex(),
        builtins,
        options.fetch,
        options.diagnostic,
        options.ensureDaemon,
        options.onSwarmChange,
      );
      await service.pruneStaleOpenDrafts().catch(() => {});
      await service.sessionRegistry.init();
      return service;
    } catch (error) {
      try {
        if (service) await service.close();
        else if (ownsState) state.close();
      } catch (cleanupError) {
        try {
          telemetry.recordCoordination({
            op: "daemon.startup.cleanup",
            phase: "prepare",
            durationMs: 0,
            error: message(cleanupError),
          });
          await telemetry.flush();
        } catch (diagnosticError) {
          console.error(
            `Error: Daemon startup cleanup failed: ${message(cleanupError)}. Cleanup diagnostics failed: ${message(diagnosticError)}`,
          );
        }
      }
      throw error;
    }
  }

  rememberRuntimeSecret(value: string | undefined): void {
    if (!value || value.length < 4) return;
    if (this.runtimeSecrets.has(value)) return;
    if (this.runtimeSecrets.size >= 64) {
      const oldest = this.runtimeSecrets.values().next().value;
      if (oldest !== undefined) this.runtimeSecrets.delete(oldest);
    }
    this.runtimeSecrets.add(value);
  }

  collectRuntimeSecrets(): readonly string[] {
    return [...this.runtimeSecrets];
  }

  async pruneStaleOpenDrafts(
    maxAgeMs = 7 * 24 * 60 * 60 * 1000,
    nowMs = Date.now(),
  ): Promise<number> {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return 0;
    const noopDiagnostic = (text: string) => {
      this.diagnostic?.(text);
    };
    let removed = 0;
    for (const draft of this.state.listOpenDrafts()) {
      const updatedMs = Date.parse(draft.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs < maxAgeMs) {
        continue;
      }
      this.state.deleteOpenDraft(draft.targetKey);
      try {
        await this.swarmFsHandlers.handleSwarmFsRm(
          {
            kind: "fs",
            swarm: LOCAL_SWARM_ALIAS,
            path: draft.draftPath,
          },
          noopDiagnostic,
        );
      } catch (cause) {
        if (!(cause instanceof HostError && cause.code === "PATH_NOT_FOUND")) {
          this.diagnostic?.(
            `[draft] Failed to remove stale draft ${draft.draftPath}: ${message(cause)}`,
          );
        }
      }
      removed += 1;
    }
    return removed;
  }

  async getStore(): Promise<IpfsStore> {
    if (this.sharedStore) {
      return this.sharedStore;
    }
    const init = this.mutex.run(this.storeGatewayMutexKey, async () => {
      if (this.sharedStore) {
        return this.sharedStore;
      }
      if (this.storeBase) {
        this.sharedStore = this.storeBase.supportsRetention
          ? this.withBuiltinSource(this.storeBase)
          : this.storeBase;
        return this.sharedStore;
      }
      const items = effectiveConfig(
        this.state.config({ includeSecrets: false }),
        { json: false, stateDir: this.stateDir },
        this.env,
      );
      const gateway = items.find((item) => item.key === "store.gateway")?.value;
      const baseConfig = await storeConfiguration(gateway ?? null, this.env);
      const created = new IpfsStore({
        ...baseConfig,
        onCoordinationEvent: (event) => {
          this.telemetry.recordCoordination(event);
        },
        onSqlEvent: (event) => {
          this.telemetry.recordSql(event);
        },
      });
      this.storeBase = created;
      this.sharedStore = created.supportsRetention
        ? this.withBuiltinSource(created)
        : created;
      return this.sharedStore;
    });
    this.storeInit = init;
    try {
      return await init;
    } finally {
      if (this.storeInit === init) {
        this.storeInit = undefined;
      }
    }
  }

  async applyStoreGatewayConfig(
    change:
      | { readonly action: "set"; readonly value: ConfigValue }
      | { readonly action: "reset" },
  ): Promise<void> {
    await this.mutex.run(this.storeGatewayMutexKey, async () => {
      const saved = { ...this.state.config({ includeSecrets: false }) };
      if (change.action === "set") {
        saved["store.gateway"] = change.value;
      } else {
        delete saved["store.gateway"];
      }
      const prospectiveItems = effectiveConfig(
        saved,
        { json: false, stateDir: this.stateDir },
        this.env,
      );
      const effectiveGateway =
        prospectiveItems.find((item) => item.key === "store.gateway")?.value ??
        null;
      const candidateConfig = await storeConfiguration(
        effectiveGateway,
        this.env,
      );
      const nextGateway = candidateConfig.gateway;

      const persist = () => {
        if (change.action === "set") {
          this.state.setConfig("store.gateway", change.value);
        } else {
          this.state.resetConfig("store.gateway");
        }
      };

      const targetBase = this.storeBase;
      if (!targetBase) {
        persist();
        return;
      }

      const normalizeEndpoints = (
        gateway: typeof nextGateway,
      ): readonly string[] => {
        if (gateway === undefined) return [];
        const list = typeof gateway === "string" ? [gateway] : gateway;
        return list.map((entry) => new URL(entry).href);
      };
      const currentEndpoints = normalizeEndpoints(
        targetBase.configuration.gateway,
      );
      const nextEndpoints = normalizeEndpoints(nextGateway);
      const endpointsUnchanged =
        currentEndpoints.length === nextEndpoints.length &&
        currentEndpoints.every((url, index) => url === nextEndpoints[index]);
      if (endpointsUnchanged) {
        persist();
        return;
      }

      if (!this.ownsStore && !this.allowStoreGatewayReconfiguration) {
        throw new HostError(
          "Injected content store does not permit live gateway reconfiguration.",
          1,
          "OPERATION_FAILED",
          "config",
        );
      }

      const prepared = targetBase.prepareGatewayChange(nextGateway);
      let committed = false;
      try {
        persist();
        prepared.commit();
        committed = true;
      } finally {
        if (!committed) {
          await prepared.discard();
        }
      }
    });
  }

  private withBuiltinSource(base: IpfsStore): IpfsStore {
    const store = base.withLocalSource({
      block: {
        get: (key, options) => {
          options?.signal?.throwIfAborted();
          const bytes = this.builtins.blocks.get(
            CID.parse(key).toV1().toString(),
          );
          return bytes ? Promise.resolve(bytes) : base.block.get(key, options);
        },
      },
    });
    this.builtinBaseStore = base;
    return store;
  }

  abortActiveRequests(reason?: Error): void {
    const error =
      reason ?? new HostError("Request cancelled.", 130, "CANCELLED", "daemon");
    for (const controller of this.activeRequests.keys()) {
      if (!controller.signal.aborted) {
        controller.abort(error);
      }
    }
  }

  hasActiveRuns(): boolean {
    return this.activeRuns.size > 0;
  }

  setDaemonPort(port: number): void {
    this.daemonPort = port;
  }

  resolvePreviewCid(
    cid: CID,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array> {
    return this.resolveCidForPreview(cid, options);
  }

  private async readHubCacheBlock(
    cid: CID,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    options?.signal?.throwIfAborted();
    if (!this.hubCacheStore) {
      try {
        const stat = await lstat(this.hubManager.cacheDir);
        if (!stat.isDirectory()) return null;
      } catch (cause) {
        if (nodeError(cause, "ENOENT")) return null;
        return null;
      }
      this.hubCacheStore = new IpfsStore({ dataDir: this.hubManager.cacheDir });
    }
    try {
      return await this.hubCacheStore.block.get(cid.toV1().toString(), options);
    } catch {
      options?.signal?.throwIfAborted();
      return null;
    }
  }

  private async resolveCidForPreview(
    cid: CID,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array> {
    options?.signal?.throwIfAborted();
    const builtin = this.builtins.blocks.get(cid.toV1().toString());
    if (builtin) return builtin.slice();
    let localError: unknown;
    try {
      const activeStore = await this.getStore();
      return await activeStore.block.get(cid.toString(), options);
    } catch (cause) {
      options?.signal?.throwIfAborted();
      localError = cause;
    }
    const cached = await this.readHubCacheBlock(cid, options);
    if (cached !== null) return cached;
    throw localError;
  }

  private daemonLoopbackOrigin(): string | undefined {
    return this.daemonPort !== null && this.daemonPort > 0
      ? `http://127.0.0.1:${String(this.daemonPort)}`
      : undefined;
  }

  hasActiveWork(): boolean {
    return this.hasActiveRuns() || this.sessionRegistry.hasActiveWork();
  }

  requestShutdown(
    options: { readonly force?: boolean } = {},
  ): Promise<DaemonShutdownResult> {
    return this.sessionRegistry.shutdown(options);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const task = this.closeInternal();
    this.closePromise = task;
    return task;
  }

  private async closeInternal(): Promise<void> {
    this.previewThumbnailRegistry.clear();
    this.sessionRegistry.staticContentRegistry.clear();
    try {
      if (!this.sessionRegistry.isShuttingDown()) {
        await this.sessionRegistry.shutdown({ force: true }).catch(() => {});
      }
    } finally {
      this.sessionRegistry.dispose();
    }
    this.abortActiveRequests(
      new HostError("Daemon shutting down.", 143, "CANCELLED", "daemon"),
    );
    if (this.activeRequests.size > 0) {
      await Promise.allSettled([...this.activeRequests.values()]);
    }
    for (const runId of [...this.activeRuns.keys()]) {
      await this.runsCoordinator
        .cancelRunSession(runId, 143, "Daemon shutting down.")
        .catch(() => {});
    }
    try {
      if (this.hubCacheStore) {
        const hubStore = this.hubCacheStore;
        this.hubCacheStore = undefined;
        await hubStore.close().catch(() => {});
      }
      await this.hubManager.close().catch(() => {});
      if (!this.ownsStore && this.builtinBaseStore)
        await this.sharedStore?.close();
      if (this.ownsStore) {
        if (this.storeInit) {
          await this.storeInit.catch(() => undefined);
        }
        const wrapper =
          this.sharedStore && this.sharedStore !== this.storeBase
            ? this.sharedStore
            : undefined;
        const base =
          this.storeBase ?? this.builtinBaseStore ?? this.sharedStore;
        if (wrapper || base) {
          let closeError: unknown;
          if (wrapper) {
            try {
              await wrapper.close();
            } catch (error) {
              closeError = error;
            }
          }
          if (base) {
            try {
              await base.close();
            } catch (error) {
              closeError ??= error;
            }
          }
          if (closeError !== undefined) {
            throw new HostError(
              `Store cleanup failed: ${message(closeError)}`,
              1,
              "CLEANUP_FAILED",
              "cleanup",
            );
          }
        }
      }
    } finally {
      try {
        if (this.ownsState) this.state.close();
      } finally {
        await this.telemetry.flush();
      }
    }
  }

  private effectiveItems(options: { includeSecrets?: boolean } = {}) {
    return effectiveConfig(
      this.state.config({ includeSecrets: options.includeSecrets ?? true }),
      { json: false, stateDir: this.stateDir },
      this.env,
    );
  }

  private configValue(key: ConfigKey): ConfigValue {
    return this.effectiveItems({ includeSecrets: false }).find(
      (item) => item.key === key,
    )!.value;
  }

  private configuredMaxEmbedsPerParent(): number {
    const value = this.configValue("embed.maxPerParent");
    return typeof value === "number"
      ? value
      : DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedsPerParent;
  }

  private configuredConsoleCid(): string | null {
    const value = this.configValue("console.cid");
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  private isConfiguredConsoleApp(appCid: string): boolean {
    const configured = this.configuredConsoleCid();
    if (!configured) return false;
    const trimmed = appCid.trim();
    if (!trimmed) return false;
    const rawCandidate = /^ipfs:\/\//i.test(trimmed)
      ? trimmed.slice("ipfs://".length)
      : trimmed;
    let normalizedConfigured = configured;
    try {
      normalizedConfigured = CID.parse(configured).toV1().toString();
    } catch {
      // Keep raw configured string as fallback.
    }
    try {
      return CID.parse(rawCandidate).toV1().toString() === normalizedConfigured;
    } catch {
      return rawCandidate === normalizedConfigured;
    }
  }

  private resolveLocalRef(reference: string, schemaOnly = false): string {
    return this.state.resolve(reference, schemaOnly);
  }

  private resolveDefaultLaunchSwarmRef(): string {
    const envSwarm = this.env.IPAB_SWARM;
    if (envSwarm !== undefined) {
      const trimmed = envSwarm.trim();
      if (trimmed.length > 0) {
        return trimmed === "default" ? LOCAL_SWARM_ALIAS : trimmed;
      }
    }
    const saved = this.state.config({ includeSecrets: false })["swarm.default"];
    if (typeof saved === "string" && saved.trim().length > 0) {
      return saved.trim();
    }
    return LOCAL_SWARM_ALIAS;
  }

  private resolveMcpSwarmRef(explicit?: string): string {
    return this.runsCoordinator.resolveMcpSwarmRef(explicit);
  }

  private async resolveMcpCatalogSwarmUrl(explicit?: string): Promise<string> {
    const trimmedExplicit = explicit?.trim();
    if (trimmedExplicit) {
      return (await this.swarmFsHandlers.resolveTargetSwarm(trimmedExplicit))
        .url;
    }
    const defaultItem = this.effectiveItems({ includeSecrets: false }).find(
      (entry) => entry.key === "swarm.default",
    );
    const effectiveRef =
      typeof defaultItem?.value === "string" &&
      defaultItem.value.trim().length > 0
        ? defaultItem.value.trim()
        : LOCAL_SWARM_ALIAS;
    return (await this.swarmFsHandlers.resolveTargetSwarm(effectiveRef)).url;
  }

  private isPathNotFoundError(cause: unknown): boolean {
    return (
      cause instanceof HostError &&
      (cause.code === "NOT_FOUND" || cause.code === "PATH_NOT_FOUND")
    );
  }

  private formatSwarmDisplayLabel(
    target: Awaited<ReturnType<DaemonSwarmFsHandlers["resolveTargetSwarm"]>>,
  ): string {
    if (target.kind === "hub") return target.entry.alias;
    return isLocalSwarm(target.url) ? LOCAL_SWARM_ALIAS : target.url;
  }

  private bareAppNotFoundError(
    name: string,
    searchedSwarms: readonly string[],
    appPath?: string,
  ): HostError {
    const pathLabel = appPath ?? `ipab/apps/${name}`;
    const swarmsLabel = searchedSwarms.join(", ");
    return new HostError(
      `App "${name}" was not found at ${pathLabel} in Swarm(s): ${swarmsLabel}. Run \`ipab app list\` to see installed Apps, \`ipab app set ${name} <source>\` to install it, or pass \`./${name}\` to use a local directory.`,
      1,
      "NOT_FOUND",
      "validation",
    );
  }

  private async lookupBareAppInSwarm(
    target: Awaited<ReturnType<DaemonSwarmFsHandlers["resolveTargetSwarm"]>>,
    name: string,
    options: {
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
      readonly diagnostic?: (text: string, progress?: boolean) => void;
      readonly context?: SwarmContext;
      readonly store?: IpfsStore;
      readonly bridgeToStore?: boolean;
      readonly readMode?: "active" | "local-first";
    } = {},
  ): Promise<{ readonly cid: string; readonly appPath: string } | null> {
    if (target.kind === "hub") {
      const { entry, paths } = await this.hubManager.resolveSwarmPaths(
        target.entry.alias,
        {
          ...(options.refresh !== undefined
            ? { refresh: options.refresh }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
      const appPath = `${paths.appPath}/${name}`;
      let resolvedCid: string;
      try {
        const resolved = await this.hubManager.resolvePath(
          entry.alias,
          appPath,
          {
            ...(options.refresh !== undefined
              ? { refresh: options.refresh }
              : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          },
        );
        resolvedCid = resolved.cid;
      } catch (cause) {
        if (this.isPathNotFoundError(cause)) return null;
        throw cause;
      }
      if (options.bridgeToStore !== false) {
        await this.hubManager.bridgeCidToStore(
          entry,
          resolvedCid,
          options.store ?? (await this.getStore()),
          options.signal ? { signal: options.signal } : {},
        );
      }
      return { cid: resolvedCid, appPath };
    }
    const lookup =
      options.context ??
      (await this.createSwarmContext(options.diagnostic, {
        forceRefresh: options.refresh,
        includeSecrets: false,
      }));
    try {
      const readMode =
        options.readMode ?? (options.refresh ? "active" : "local-first");
      const snap = await readSwarmFsSnapshot(lookup, target.url, {
        mode: readMode,
        ...(options.refresh !== undefined
          ? { forceRefresh: options.refresh }
          : {}),
      });
      const meta = await swarmMeta(lookup, snap.header);
      const appPath = formalName(`${meta.appPath}/${name}`);
      try {
        const stat = await statSwarmFsPath(lookup, target.url, appPath, {
          mode: readMode,
          ...(options.refresh !== undefined
            ? { forceRefresh: options.refresh }
            : {}),
        });
        if (!stat.cid) return null;
        return { cid: stat.cid, appPath };
      } catch (cause) {
        if (this.isPathNotFoundError(cause)) return null;
        throw cause;
      }
    } finally {
      if (!options.context) await this.finishSwarmContext(lookup);
    }
  }

  private async resolveAppReference(params: {
    readonly app: string;
    readonly swarm?: string;
    readonly swarmExplicit?: boolean;
    readonly allowLocalSwarmFallback: boolean;
    readonly appLocalFallbackPath?: string;
    readonly refresh?: boolean;
    readonly raw?: boolean;
    readonly signal?: AbortSignal;
    readonly diagnostic?: (text: string, progress?: boolean) => void;
    readonly context?: SwarmContext;
    readonly store?: IpfsStore;
    readonly owner?: Ownership;
    readonly snapshotSession?: string;
    readonly bridgeToStore?: boolean;
    readonly readMode?: "active" | "local-first";
  }): Promise<{
    readonly cid: string | null;
    readonly localFallbackPath?: string;
    readonly localInputUsed: boolean;
  }> {
    const classified = classifyAppReference(params.app);
    switch (classified.kind) {
      case "builtin":
        return rejectBuiltinAppReference(classified.raw);
      case "invalid":
        throw invalidAppReferenceError(classified.raw);
      case "cid":
      case "ipfs-cid":
        return { cid: classified.cid, localInputUsed: false };
      case "ipab-uri": {
        const swarmRef =
          classified.swarm ??
          params.swarm ??
          this.resolveDefaultLaunchSwarmRef();
        const target = await this.swarmFsHandlers.resolveTargetSwarm(swarmRef);
        if (target.kind === "hub") {
          const resolved = await this.hubManager.resolvePath(
            target.entry.alias,
            classified.name,
            {
              ...(params.refresh !== undefined
                ? { refresh: params.refresh }
                : {}),
              ...(params.signal ? { signal: params.signal } : {}),
            },
          );
          if (params.bridgeToStore !== false) {
            await this.hubManager.bridgeCidToStore(
              target.entry,
              resolved.cid,
              params.store ?? (await this.getStore()),
              params.signal ? { signal: params.signal } : {},
            );
          }
          return { cid: resolved.cid, localInputUsed: false };
        }
        const lookup =
          params.context ??
          (await this.createSwarmContext(params.diagnostic, {
            forceRefresh: params.refresh,
          }));
        try {
          const resolved = await resolveReference(
            lookup,
            classified.raw,
            target.url,
            (localRef) => this.state.resolve(localRef),
            params.raw ?? false,
            "local-first",
          );
          return { cid: resolved.cid, localInputUsed: false };
        } finally {
          if (!params.context) await this.finishSwarmContext(lookup);
        }
      }
      case "explicit-local-path": {
        if (!params.owner || !params.snapshotSession) {
          return {
            cid: null,
            localFallbackPath: classified.raw,
            localInputUsed: false,
          };
        }
        const localApp = await resolveLocalBundleInput(classified.raw);
        if (!localApp) {
          throw new HostError(
            `Local App bundle input "${classified.raw}" is invalid.`,
            2,
            "VALIDATION_ERROR",
            "validation",
          );
        }
        const cid = await snapshotLocalBundle(
          localApp,
          params.owner,
          params.snapshotSession,
          {
            ...(params.signal ? { signal: params.signal } : {}),
            ...(params.diagnostic
              ? {
                  diagnostic: (text) => {
                    params.diagnostic?.(text);
                  },
                }
              : {}),
          },
        );
        return { cid, localInputUsed: true };
      }
      case "bare-app-name": {
        const effectiveSwarmRef =
          params.swarm && params.swarm.trim().length > 0
            ? params.swarm.trim()
            : this.resolveDefaultLaunchSwarmRef();
        const primaryTarget =
          await this.swarmFsHandlers.resolveTargetSwarm(effectiveSwarmRef);
        const primaryLabel = this.formatSwarmDisplayLabel(primaryTarget);
        const searchedSwarms = [primaryLabel];
        const allowImplicitFallback =
          params.allowLocalSwarmFallback && !params.swarmExplicit;
        const shouldFallbackToLocal =
          allowImplicitFallback && !isLocalSwarm(primaryTarget.url);

        let found: { readonly cid: string; readonly appPath: string } | null;
        try {
          found = await this.lookupBareAppInSwarm(
            primaryTarget,
            classified.name,
            {
              ...(params.refresh !== undefined
                ? { refresh: params.refresh }
                : {}),
              ...(params.signal ? { signal: params.signal } : {}),
              ...(params.diagnostic ? { diagnostic: params.diagnostic } : {}),
              ...(params.context ? { context: params.context } : {}),
              ...(params.store ? { store: params.store } : {}),
              ...(params.bridgeToStore !== undefined
                ? { bridgeToStore: params.bridgeToStore }
                : {}),
              ...(params.readMode ? { readMode: params.readMode } : {}),
            },
          );
        } catch (cause) {
          if (params.signal?.aborted) throw cause;
          if (shouldFallbackToLocal) {
            const hint =
              " To run a locally installed App instead, pass --swarm local.";
            if (cause instanceof HostError) {
              const augmented = cause.message.includes("--swarm local")
                ? cause.message
                : `${cause.message}${hint}`;
              throw new HostError(
                augmented,
                cause.exitCode,
                cause.code,
                cause.phase,
                cause.details,
              );
            }
            throw new HostError(
              `${message(cause)}${hint}`,
              1,
              "SWARM_UNAVAILABLE",
              "network",
            );
          }
          throw cause;
        }
        if (found) {
          return { cid: found.cid, localInputUsed: false };
        }

        if (shouldFallbackToLocal) {
          const localTarget =
            await this.swarmFsHandlers.resolveTargetSwarm(LOCAL_SWARM_ALIAS);
          searchedSwarms.push(LOCAL_SWARM_ALIAS);
          const localFound = await this.lookupBareAppInSwarm(
            localTarget,
            classified.name,
            {
              ...(params.refresh !== undefined
                ? { refresh: params.refresh }
                : {}),
              ...(params.signal ? { signal: params.signal } : {}),
              ...(params.diagnostic ? { diagnostic: params.diagnostic } : {}),
              ...(params.context ? { context: params.context } : {}),
              ...(params.store ? { store: params.store } : {}),
              ...(params.bridgeToStore !== undefined
                ? { bridgeToStore: params.bridgeToStore }
                : {}),
              ...(params.readMode ? { readMode: params.readMode } : {}),
            },
          );
          if (localFound) {
            return { cid: localFound.cid, localInputUsed: false };
          }
        }

        if (allowImplicitFallback && params.appLocalFallbackPath) {
          if (!params.owner || !params.snapshotSession) {
            return {
              cid: null,
              localFallbackPath: params.appLocalFallbackPath,
              localInputUsed: false,
            };
          }
          const localApp = await resolveLocalBundleInput(
            params.appLocalFallbackPath,
          );
          if (localApp) {
            const cid = await snapshotLocalBundle(
              localApp,
              params.owner,
              params.snapshotSession,
              {
                ...(params.signal ? { signal: params.signal } : {}),
                ...(params.diagnostic
                  ? {
                      diagnostic: (text) => {
                        params.diagnostic?.(text);
                      },
                    }
                  : {}),
              },
            );
            return { cid, localInputUsed: true };
          }
        }

        throw this.bareAppNotFoundError(classified.name, searchedSwarms);
      }
    }
  }

  private async resolveExecAppReference(
    params: {
      readonly app: string;
      readonly appLocalFallbackPath?: string;
      readonly swarm?: string;
      readonly swarmExplicit?: boolean;
      readonly refresh?: boolean;
      readonly raw?: boolean;
      readonly signal?: AbortSignal;
    },
    context?: SwarmContext,
    store?: IpfsStore,
  ): Promise<string> {
    const resolved = await this.resolveAppReference({
      app: params.app,
      ...(params.appLocalFallbackPath !== undefined
        ? { appLocalFallbackPath: params.appLocalFallbackPath }
        : {}),
      ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
      swarmExplicit: params.swarmExplicit ?? params.swarm !== undefined,
      allowLocalSwarmFallback: true,
      ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
      ...(params.raw !== undefined ? { raw: params.raw } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(context ? { context } : {}),
      ...(store ? { store } : {}),
    });
    return resolved.cid ?? resolved.localFallbackPath ?? params.app;
  }

  private async createSwarmContext(
    diagnostic?: (text: string) => void,
    options: {
      forceRefresh?: boolean | undefined;
      includeSecrets?: boolean;
    } = {},
  ): Promise<SwarmContext> {
    const includeSecrets = options.includeSecrets ?? true;
    const items = this.effectiveItems({ includeSecrets });
    const value = (key: ConfigKey) =>
      items.find((item) => item.key === key)!.value;
    const store = await this.getStore();
    return {
      store: store.scope(),
      state: this.state,
      env: this.env,
      stateDir: this.stateDir,
      cacheTtl: Number(value("swarm.cacheTtl")),
      syncInterval: Number(value("swarm.syncInterval")),
      forceRefresh:
        options.forceRefresh ?? Boolean(value("swarm.forceRefresh")),
      diagnostic: (text) => {
        diagnostic?.(text);
        this.diagnostic?.(text);
      },
      ...(this.customFetch ? { fetch: this.customFetch } : {}),
      ...(this.ensureDaemonFn ? { ensureDaemon: this.ensureDaemonFn } : {}),
    };
  }

  private async finishSwarmContext(ctx: SwarmContext): Promise<void> {
    try {
      await ctx.finishRead?.();
    } finally {
      if (ctx.store !== this.sharedStore) {
        await ctx.store.close();
      }
    }
  }

  private async withSwarmContext<T>(
    fn: (ctx: SwarmContext) => Promise<T>,
    diagnostic?: (text: string) => void,
    options: { forceRefresh?: boolean; includeSecrets?: boolean } = {},
  ): Promise<T> {
    const ctx = await this.createSwarmContext(diagnostic, options);
    try {
      return await fn(ctx);
    } finally {
      await this.finishSwarmContext(ctx);
    }
  }

  private constructor(
    stateDir: string,
    env: NodeJS.ProcessEnv,
    state: State,
    ownsState: boolean,
    store: IpfsStore | undefined,
    ownsStore: boolean,
    allowStoreGatewayReconfiguration: boolean,
    telemetry: DaemonTelemetry,
    mutex: InProcessKeyedMutex,
    builtins: BuiltinContent,
    customFetch?: typeof fetch,
    diagnostic?: (text: string) => void,
    ensureDaemonFn?: () => Promise<void>,
    onSwarmChange?: (url?: string) => void,
  ) {
    this.stateDir = stateDir;
    this.startedAt = new Date().toISOString();
    this.generation = randomUUID();
    this.env = env;
    this.state = state;
    this.ownsState = ownsState;
    this.storeBase = store;
    this.ownsStore = ownsStore;
    this.allowStoreGatewayReconfiguration = allowStoreGatewayReconfiguration;
    this.telemetry = telemetry;
    this.mutex = mutex;
    this.builtins = builtins;
    this.customFetch = customFetch;
    this.diagnostic = diagnostic;
    this.ensureDaemonFn = ensureDaemonFn;
    this.onSwarmChange = onSwarmChange;
    const baseHubFetch = customFetch ?? globalThis.fetch;
    const instrumentedHubFetch: typeof fetch = (input, init) => {
      const method = (
        init?.method ??
        (input instanceof Request ? input.method : undefined) ??
        "GET"
      ).toUpperCase();
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      let swarmOrigin: string | null = null;
      let opPath = rawUrl;
      try {
        const parsed = new URL(rawUrl);
        swarmOrigin = parsed.origin;
        opPath = parsed.pathname;
      } catch {
        // Keep raw URL string when non-URL input is passed by mock fetchers.
      }
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const inheritedRequestId =
        this.telemetry.currentContext()?.requestId ??
        extractRequestId({
          [REQUEST_ID_HEADER]: headers.get(REQUEST_ID_HEADER) ?? undefined,
        }) ??
        randomUUID();
      if (!headers.has(REQUEST_ID_HEADER)) {
        headers.set(REQUEST_ID_HEADER, inheritedRequestId);
      }
      const nextInit: RequestInit = { ...init, headers };
      return this.telemetry.runWithContext(
        {
          source: "hub",
          operation: `${method} ${opPath}`,
          swarm: swarmOrigin,
          requestId: inheritedRequestId,
        },
        () => baseHubFetch(input, nextInit),
      );
    };
    this.hubManager = new DaemonHubManager({
      stateDir,
      env,
      mutex,
      fetchImpl: instrumentedHubFetch,
      ...(diagnostic ? { onDiagnostic: diagnostic } : {}),
      onSwarmRemoved: (removedEntry) => {
        this.storeAndCatalog.invalidateSwarmDirectory(removedEntry.url);
        this.state.deleteSearchIndexByPrefix(
          hubSearchIndexPrefix(removedEntry),
        );
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- host getters preserve live field access across lifecycle
    const self = this;
    this.consoleAdapter = new DaemonConsoleAdapter({
      state: this.state,
      mutex: this.mutex,
      hubManager: this.hubManager,
      get sessionRegistry() {
        return self.sessionRegistry;
      },
      previewThumbnailRegistry: this.previewThumbnailRegistry,
      cardPreviewCache: this.cardPreviewCache,
      diagnostic: this.diagnostic,
      getStore: () => this.getStore(),
      daemonLoopbackOrigin: () => this.daemonLoopbackOrigin(),
      resolveCidForPreview: (cid, opts) => this.resolveCidForPreview(cid, opts),
      createSwarmContext: (diag, opts) => this.createSwarmContext(diag, opts),
      finishSwarmContext: (ctx) => this.finishSwarmContext(ctx),
      withSwarmContext: (fn, diag, opts) =>
        this.withSwarmContext(fn, diag, opts),
      acquireDeleteTombstone: (id) =>
        this.sessionsManager.acquireDeleteTombstone(id),
      releaseDeleteTombstone: (id) =>
        this.sessionsManager.releaseDeleteTombstone(id),
    });
    this.sessionsManager = new DaemonSessionsManager({
      state: this.state,
      get sessionRegistry() {
        return self.sessionRegistry;
      },
      activeRuns: this.activeRuns,
      sessionNoteDeleteMutex: this.sessionNoteDeleteMutex,
      deletingSessionCounts: this.deletingSessionCounts,
      resolveLocalRef: (ref, schemaOnly) =>
        this.resolveLocalRef(ref, schemaOnly),
      handleRunsRemove: (body, diag) =>
        this.runsCoordinator.handleRunsRemove(body, diag),
    });
    this.swarmFsHandlers = new DaemonSwarmFsHandlers({
      state: this.state,
      mutex: this.mutex,
      hubManager: this.hubManager,
      onSwarmChange: this.onSwarmChange,
      getStore: () => this.getStore(),
      resolveLocalRef: (ref, schemaOnly) =>
        this.resolveLocalRef(ref, schemaOnly),
      invalidateSwarmDirectory: (url) => {
        this.storeAndCatalog.invalidateSwarmDirectory(url);
      },
      formatSwarmDisplayLabel: (target) => this.formatSwarmDisplayLabel(target),
      bareAppNotFoundError: (name, searchedSwarms, appPath) =>
        this.bareAppNotFoundError(name, searchedSwarms, appPath),
      lookupBareAppInSwarm: (target, name, opts) =>
        this.lookupBareAppInSwarm(target, name, opts),
      createSwarmContext: (diag, opts) => this.createSwarmContext(diag, opts),
      finishSwarmContext: (ctx) => this.finishSwarmContext(ctx),
      withSwarmContext: (fn, diag, opts) =>
        this.withSwarmContext(fn, diag, opts),
    });
    this.storeAndCatalog = new DaemonStoreAndCatalog({
      state: this.state,
      mutex: this.mutex,
      builtins: this.builtins,
      hubManager: this.hubManager,
      cardPreviewCache: this.cardPreviewCache,
      swarmDirectory: this.swarmDirectory,
      getStore: () => this.getStore(),
      configValue: (key) => this.configValue(key),
      isPathNotFoundError: (cause) => this.isPathNotFoundError(cause),
      formatSwarmDisplayLabel: (target) => this.formatSwarmDisplayLabel(target),
      bareAppNotFoundError: (name, searchedSwarms, appPath) =>
        this.bareAppNotFoundError(name, searchedSwarms, appPath),
      resolveLocalRef: (ref, schemaOnly) =>
        this.resolveLocalRef(ref, schemaOnly),
      resolveCidForPreview: (cid, opts) => this.resolveCidForPreview(cid, opts),
      formatDaemonCardPreview: (preview, scopeId) =>
        this.consoleAdapter.formatDaemonCardPreview(preview, scopeId),
      readDaemonCardPreview: (cid, signal, scopeId, hubEntry) =>
        this.consoleAdapter.readDaemonCardPreview(
          cid,
          signal,
          scopeId,
          hubEntry,
        ),
      createSwarmContext: (diag, opts) => this.createSwarmContext(diag, opts),
      finishSwarmContext: (ctx) => this.finishSwarmContext(ctx),
      withSwarmContext: (fn, diag, opts) =>
        this.withSwarmContext(fn, diag, opts),
      resolveTargetSwarm: (ref) => this.swarmFsHandlers.resolveTargetSwarm(ref),
      resolveFsReadRequest: (body, opts) =>
        this.swarmFsHandlers.resolveFsReadRequest(body, opts),
      handleSwarmFsStat: (body, diag) =>
        this.swarmFsHandlers.handleSwarmFsStat(body, diag),
      resolvePublishSourceUri: (source, defSwarm, diag, signal) =>
        this.swarmFsHandlers.resolvePublishSourceUri(
          source,
          defSwarm,
          diag,
          signal,
        ),
      defaultSwarmForMcpTarget: (target, swarm, allowTrailingSlash) =>
        this.runsCoordinator.defaultSwarmForMcpTarget(
          target,
          swarm,
          allowTrailingSlash,
        ),
    });
    this.runsCoordinator = new DaemonRunsCoordinator({
      generation: this.generation,
      state: this.state,
      mutex: this.mutex,
      builtins: this.builtins,
      hubManager: this.hubManager,
      get sessionRegistry() {
        return self.sessionRegistry;
      },
      previewThumbnailRegistry: this.previewThumbnailRegistry,
      validatedAppCache: this.validatedAppCache,
      get systemConsole() {
        return self.systemConsole;
      },
      activeRuns: this.activeRuns,
      runDraftTargets: this.runDraftTargets,
      get closing() {
        return self.closing;
      },
      diagnostic: this.diagnostic,
      getStore: () => this.getStore(),
      configValue: (key) => this.configValue(key),
      configuredConsoleCid: () => this.configuredConsoleCid(),
      resolveAppReference: (params) => this.resolveAppReference(params),
      resolveExecAppReference: (params, ctx, store) =>
        this.resolveExecAppReference(params, ctx, store),
      createSwarmContext: (diag, opts) => this.createSwarmContext(diag, opts),
      finishSwarmContext: (ctx) => this.finishSwarmContext(ctx),
      acquireDeleteTombstone: (id) =>
        this.sessionsManager.acquireDeleteTombstone(id),
      releaseDeleteTombstone: (id) =>
        this.sessionsManager.releaseDeleteTombstone(id),
      resolveTargetSwarm: (ref) => this.swarmFsHandlers.resolveTargetSwarm(ref),
      handleSwarmFsSet: (body, diag, signal) =>
        this.swarmFsHandlers.handleSwarmFsSet(body, diag, signal),
      handleSwarmFsRm: (body, diag) =>
        this.swarmFsHandlers.handleSwarmFsRm(body, diag),
    });
    this.httpRouter = new DaemonHttpRouter({
      stateDir: this.stateDir,
      startedAt: this.startedAt,
      env: this.env,
      state: this.state,
      telemetry: this.telemetry,
      hubManager: this.hubManager,
      get sessionRegistry() {
        return self.sessionRegistry;
      },
      activeRuns: this.activeRuns,
      activeRequests: this.activeRequests,
      get daemonPort() {
        return self.daemonPort;
      },
      onSwarmChange: this.onSwarmChange,
      rememberRuntimeSecret: (v) => {
        this.rememberRuntimeSecret(v);
      },
      getStore: () => this.getStore(),
      applyStoreGatewayConfig: (change) => this.applyStoreGatewayConfig(change),
      requestShutdown: (opts) => this.requestShutdown(opts),
      effectiveItems: (opts) => this.effectiveItems(opts),
      createSwarmContext: (diag, opts) => this.createSwarmContext(diag, opts),
      finishSwarmContext: (ctx) => this.finishSwarmContext(ctx),
      withSwarmContext: (fn, diag, opts) =>
        this.withSwarmContext(fn, diag, opts),
      handleBundleCardPreviews: (body, signal, diag) =>
        this.storeAndCatalog.handleBundleCardPreviews(body, signal, diag),
      handleStoreInspect: (body, signal, diag) =>
        this.storeAndCatalog.handleStoreInspect(body, signal, diag),
      handleStoreImport: (body, signal, diag) =>
        this.storeAndCatalog.handleStoreImport(body, signal, diag),
      handleStoreExport: (body, signal, diag) =>
        this.storeAndCatalog.handleStoreExport(body, signal, diag),
      handleSwarmAppsList: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmAppsList(body, diag, signal),
      handleSwarmAppsInspect: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmAppsInspect(body, diag, signal),
      handleSwarmAppsSet: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmAppsSet(body, diag, signal),
      handleSwarmAppsRm: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmAppsRm(body, diag, signal),
      handleSwarmBindingsList: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmBindingsList(body, diag, signal),
      handleSwarmBindingsInspect: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmBindingsInspect(body, diag, signal),
      handleBindingResolve: (body, diag, signal) =>
        this.storeAndCatalog.handleBindingResolve(body, diag, signal),
      listUnifiedSessions: (q) => this.listUnifiedSessions(q),
      getSessionNote: (id) => this.getSessionNote(id),
      setSessionNote: (id, note, ver) => this.setSessionNote(id, note, ver),
      getSessionNoteHistory: (id, params) =>
        this.getSessionNoteHistory(id, params),
      inspectUnifiedSession: (id) => this.inspectUnifiedSession(id),
      handleSessionsRemove: (body, diag) =>
        this.sessionsManager.handleSessionsRemove(body, diag),
      resolveTargetSwarm: (ref) => this.swarmFsHandlers.resolveTargetSwarm(ref),
      handleSwarmFsCatStream: (body, res, signal, diag) =>
        this.swarmFsHandlers.handleSwarmFsCatStream(body, res, signal, diag),
      handleSwarmFsLs: (body, diag) =>
        this.swarmFsHandlers.handleSwarmFsLs(body, diag),
      handleSwarmFsStat: (body, diag) =>
        this.swarmFsHandlers.handleSwarmFsStat(body, diag),
      handleSwarmFsSet: (body, diag, signal) =>
        this.swarmFsHandlers.handleSwarmFsSet(body, diag, signal),
      handleSwarmFsRm: (body, diag) =>
        this.swarmFsHandlers.handleSwarmFsRm(body, diag),
      handleSwarmSearch: (body, diag, signal) =>
        this.handleSwarmSearch(body, diag, signal),
      handleSwarmGovernance: (action, body, diag) =>
        this.swarmFsHandlers.handleSwarmGovernance(action, body, diag),
      handleRunPrepare: (body, signal, diag) =>
        this.runsCoordinator.handleRunPrepare(body, signal, diag),
      handleRunIpc: (runId, body, signal) =>
        this.runsCoordinator.handleRunIpc(runId, body, signal),
      handleRunChannelOpen: (runId, body) =>
        this.runsCoordinator.handleRunChannelOpen(runId, body),
      handleRunChannelStream: (runId, chId, res, signal) =>
        this.runsCoordinator.handleRunChannelStream(runId, chId, res, signal),
      handleRunChannelMessage: (runId, chId, body) =>
        this.runsCoordinator.handleRunChannelMessage(runId, chId, body),
      handleRunChannelClose: (runId, chId, body) =>
        this.runsCoordinator.handleRunChannelClose(runId, chId, body),
      handleRunFinish: (runId, body, diag) =>
        this.runsCoordinator.handleRunFinish(runId, body, diag),
      handleRunCancel: (runId, body, diag) =>
        this.runsCoordinator.handleRunCancel(runId, body, diag),
      handleRunsList: (body) => this.runsCoordinator.handleRunsList(body),
      handleRunsRemove: (body, diag) =>
        this.runsCoordinator.handleRunsRemove(body, diag),
    });
    this.mcpBackendFactory = new DaemonMcpBackendFactory({
      stateDir: this.stateDir,
      startedAt: this.startedAt,
      env: this.env,
      state: this.state,
      hubManager: this.hubManager,
      get sessionRegistry() {
        return self.sessionRegistry;
      },
      diagnostic: this.diagnostic,
      onSwarmChange: this.onSwarmChange,
      rememberRuntimeSecret: (v) => {
        this.rememberRuntimeSecret(v);
      },
      getStore: () => this.getStore(),
      finishSwarmContext: (ctx) => this.finishSwarmContext(ctx),
      withSwarmContext: (fn, diag, opts) =>
        this.withSwarmContext(fn, diag, opts),
      readDaemonCardPreview: (cid, signal, scopeId, hubEntry) =>
        this.consoleAdapter.readDaemonCardPreview(
          cid,
          signal,
          scopeId,
          hubEntry,
        ),
      resolveCidWithBuiltins: (cid, opts, store) =>
        this.storeAndCatalog.resolveCidWithBuiltins(cid, opts, store),
      handleStoreInspect: (body, signal, diag) =>
        this.storeAndCatalog.handleStoreInspect(body, signal, diag),
      handleSwarmAppsList: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmAppsList(body, diag, signal),
      handleSwarmAppsInspect: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmAppsInspect(body, diag, signal),
      handleSwarmAppsSet: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmAppsSet(body, diag, signal),
      handleSwarmAppsRm: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmAppsRm(body, diag, signal),
      handleSwarmBindingsList: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmBindingsList(body, diag, signal),
      handleSwarmBindingsInspect: (body, diag, signal) =>
        this.storeAndCatalog.handleSwarmBindingsInspect(body, diag, signal),
      handleBindingResolve: (body, diag, signal) =>
        this.storeAndCatalog.handleBindingResolve(body, diag, signal),
      listUnifiedSessions: (q) => this.listUnifiedSessions(q),
      setSessionNote: (id, note, ver) => this.setSessionNote(id, note, ver),
      getSessionNoteHistory: (id, params) =>
        this.getSessionNoteHistory(id, params),
      inspectUnifiedSession: (id) => this.inspectUnifiedSession(id),
      resolveTargetSwarm: (ref) => this.swarmFsHandlers.resolveTargetSwarm(ref),
      resolveFsCat: (body, diag, signal) =>
        this.swarmFsHandlers.resolveFsCat(body, diag, signal),
      handleSwarmFsLs: (body, diag) =>
        this.swarmFsHandlers.handleSwarmFsLs(body, diag),
      handleSwarmFsStat: (body, diag) =>
        this.swarmFsHandlers.handleSwarmFsStat(body, diag),
      handleSwarmFsSet: (body, diag, signal) =>
        this.swarmFsHandlers.handleSwarmFsSet(body, diag, signal),
      handleSwarmFsRm: (body, diag) =>
        this.swarmFsHandlers.handleSwarmFsRm(body, diag),
      handleSwarmSearch: (body, diag, signal) =>
        this.handleSwarmSearch(body, diag, signal),
      handleSwarmGovernance: (action, body, diag) =>
        this.swarmFsHandlers.handleSwarmGovernance(action, body, diag),
      handleRunsList: (body) => this.runsCoordinator.handleRunsList(body),
      resolveMcpSwarmRef: (explicit) => this.resolveMcpSwarmRef(explicit),
      resolveMcpSwarmUrl: (explicit) =>
        this.runsCoordinator.resolveMcpSwarmUrl(explicit),
      resolveMcpCatalogSwarmUrl: (explicit) =>
        this.resolveMcpCatalogSwarmUrl(explicit),
      defaultSwarmForMcpTarget: (target, swarm, allowTrailingSlash) =>
        this.runsCoordinator.defaultSwarmForMcpTarget(
          target,
          swarm,
          allowTrailingSlash,
        ),
      parseTargetUriOrPath: (target, swarm, p, opts) =>
        this.runsCoordinator.parseTargetUriOrPath(target, swarm, p, opts),
    });
    this.sessionRegistry = new SessionRegistry({
      stateDir,
      env,
      runHost: this.runsCoordinator.createSessionRunHost(),
      getSessionPolicyConfig: () =>
        resolveSessionPolicyConfig(
          this.effectiveItems({ includeSecrets: false }),
          (warning) => {
            this.diagnostic?.(`[config] ${warning}`);
          },
        ),
      isConfiguredConsoleApp: (appCid) => this.isConfiguredConsoleApp(appCid),
      memorySampler: createPlatformProcessMemorySampler(),
      getRunRecord: (runId) => {
        const row = this.state.db
          .prepare("SELECT id FROM runs WHERE id=?")
          .get(runId);
        return row ? this.state.run(runId) : undefined;
      },
      getDaemonPort: () => this.daemonPort,
      getMaxEmbedsPerParent: () => this.configuredMaxEmbedsPerParent(),
      getConfiguredConsoleCid: () => this.configuredConsoleCid(),
      isRunEmbedCapable: (runId, appCid) => {
        const active = this.activeRuns.get(runId);
        if (!active || active.finished || active.record.appCid !== appCid)
          return false;
        if (!active.consoleGrant)
          return active.handler.grantedCapabilities.has(IPAB_EMBED_CAPABILITY);
        try {
          this.systemConsole.assertEmbedAuthorized(active.consoleGrant);
          return true;
        } catch {
          return false;
        }
      },
      isRunPreviewCapable: (runId, appCid) => {
        const active = this.activeRuns.get(runId);
        if (
          !active ||
          active.finished ||
          active.record.appCid !== appCid ||
          !active.consoleGrant ||
          active.consoleGrant.runId !== runId
        ) {
          return false;
        }
        try {
          this.systemConsole.assertPreviewAuthorized(active.consoleGrant);
          return true;
        } catch {
          return false;
        }
      },
      resolveScopedTarget: (runId, spec, signal) =>
        this.runsCoordinator.resolveScopedTarget(runId, spec, signal),
      retainEmbedSave: (parent, child, cid, live, verified, retrying) =>
        this.runsCoordinator.retainEmbedSave(
          parent,
          child,
          cid,
          live,
          verified,
          retrying,
        ),
      beginEmbedSave: (child) => {
        const run = this.activeRuns.get(child);
        if (run) run.cas = null;
      },
      openBrowserUrl: (url, kind = "daemon-session") => {
        if (kind === "web-app") {
          openWebAppUrl(url, this.env, { excludePort: this.daemonPort });
        } else {
          openBrowserSessionUrl(url, this.env);
        }
      },
      onDiagnostic: (text) => {
        this.diagnostic?.(text);
      },
      onSessionScopeReleased: (sessionId, runId) => {
        this.previewThumbnailRegistry.revokeScope(sessionId);
        if (runId) {
          this.previewThumbnailRegistry.revokeScope(runId);
          this.runDraftTargets.delete(runId);
        }
      },
      getPendingDraft: (session) => {
        const drafts = this.state.listOpenDrafts();
        const matched = drafts.find((draft) => {
          if (
            session.appCid &&
            draft.appCid &&
            draft.appCid !== session.appCid
          ) {
            return false;
          }
          if (session.target && draft.targetUri === session.target) {
            return true;
          }
          if (session.bundleCid && draft.baseCid === session.bundleCid) {
            return true;
          }
          return false;
        });
        if (!matched) return null;
        return {
          baseCid: matched.baseCid,
          draftCid: matched.draftCid,
          remoteCid: matched.baseCid,
          updatedAt: matched.updatedAt,
        };
      },
    });
    this.systemConsole = new SystemConsoleHost({
      stateDir,
      generation: this.generation,
      isRunActive: (runId, appCid) => {
        const active = this.activeRuns.get(runId);
        return Boolean(
          active && !active.finished && active.record.appCid === appCid,
        );
      },
      currentConfiguredConsoleCid: () => this.configuredConsoleCid(),
      listActiveRuns: (): readonly ActiveRunSnapshot[] =>
        [...this.activeRuns.values()].map((item) => ({
          id: item.id,
          origin: item.record.origin,
          appCid: item.record.appCid,
          inputCid: item.inputCid,
          startedAt: item.record.startedAt,
          phase: item.phase,
          pid: item.pid,
          historyEnabled: item.history,
          retainEnabled: item.retain,
          logEnabled: item.log,
          historyWriteError: item.historyWriteError,
          argv: item.record.argv,
          openTarget: item.openTarget
            ? {
                uri: item.openTarget.uri,
                swarmUrl: item.openTarget.swarmUrl,
                path: item.openTarget.path,
                writable: item.openTarget.writable,
                initialCid: item.openTarget.initialCid,
              }
            : null,
        })),
      listHistoryRuns: (limit, beforeId) => {
        const page = listHistory(this.state, {}, limit, beforeId);
        return {
          items: page.items.map((item) => this.state.run(item.id)),
          nextBefore: page.nextBefore,
        };
      },
      getHistoryRun: (runId) => {
        try {
          return this.state.run(runId);
        } catch {
          return null;
        }
      },
      listSessions: () =>
        this.sessionRegistry.snapshotSessions({ includeFinished: true }),
      getSession: (sessionId) =>
        this.sessionRegistry.snapshotSession(sessionId),
      observeSessionPressure: (signal) =>
        this.sessionRegistry.getPressureSnapshot({ signal }),
      closeSessionVerified: (params) =>
        this.sessionRegistry.closeSessionVerified(params),
      killSession: (sessionId) => this.sessionRegistry.killSession(sessionId),
      hasActiveRetentionHold: (runId) =>
        this.consoleAdapter.consoleHasActiveRetentionHold(runId),
      inspectLocalOutputPath: (outputPath, signal) =>
        this.consoleAdapter.consoleInspectLocalOutputPath(outputPath, signal),
      removeSessionAndHistory: (params) =>
        this.consoleAdapter.consoleRemoveSessionAndHistory(params),
      listSwarms: () => this.state.allSwarms(),
      listHubSwarms: () => this.hubManager.list(),
      getDefaultSwarmConfig: () => {
        const value = this.state.config({ includeSecrets: false })[
          "swarm.default"
        ];
        return typeof value === "string" ? value : null;
      },
      readRawDefaultHubAlias: () => readRawDefaultHubSwarmAlias(stateDir),
      probeHub: (entry, signal) => this.hubManager.probe(entry, signal),
      observeStorage: async (signal) => {
        const s = await this.getStore();
        return s.observeRetention({ signal });
      },
      builtinSummary: () => {
        let totalBlockBytes = 0;
        for (const bytes of this.builtins.blocks.values()) {
          totalBlockBytes += bytes.byteLength;
        }
        return {
          names: [],
          totalBlockBytes,
        };
      },
      getLocalBlock: async (cid, options) => {
        const s = await this.getStore();
        return s.block.get(cid, options);
      },
      getProfile: (signal) => this.consoleAdapter.consoleGetProfile(signal),
      fsLs: (params, signal) => this.consoleAdapter.consoleFsLs(params, signal),
      fsStat: (params, signal) =>
        this.consoleAdapter.consoleFsStat(params, signal),
      fsSearch: (params, signal) =>
        this.consoleAdapter.consoleFsSearch(params, signal),
      getSessionNotes: (sessionIds) => this.state.getSessionNotes(sessionIds),
      getSessionNote: (sessionId) => this.state.getSessionNote(sessionId),
      setSessionNote: (params) =>
        this.setSessionNote(
          params.sessionId,
          params.note,
          params.expectedNoteVersion,
        ),
      getSessionNoteHistory: (params) =>
        this.getSessionNoteHistory(params.sessionId, {
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.order !== undefined ? { order: params.order } : {}),
          ...(params.beforeSeq !== undefined
            ? { beforeSeq: params.beforeSeq }
            : {}),
          ...(params.afterSeq !== undefined
            ? { afterSeq: params.afterSeq }
            : {}),
        }),
    });
  }

  handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    return this.httpRouter.handleRequest(request, response);
  }

  listUnifiedSessions(
    query: {
      readonly all?: boolean;
      readonly includeArchived?: boolean;
      readonly includeCrashed?: boolean;
      readonly status?: SessionStatus;
      readonly app?: string;
      readonly since?: string;
      readonly until?: string;
      readonly limit?: number;
      readonly before?: string;
    } = {},
  ): {
    readonly sessionStatusVersion: 2;
    readonly sessions: readonly Record<string, unknown>[];
    readonly nextBefore: string | null;
  } {
    return this.sessionsManager.listUnifiedSessions(query);
  }

  resolveCanonicalSessionOrRun(id: string): {
    readonly canonicalId: string;
    readonly source: "session" | "active-run" | "history-run";
  } | null {
    return this.sessionsManager.resolveCanonicalSessionOrRun(id);
  }

  getSessionNote(id: string): SessionNoteResponse {
    return this.sessionsManager.getSessionNote(id);
  }

  setSessionNote(
    id: string,
    rawNote: unknown,
    rawExpectedNoteVersion: unknown,
  ): Promise<SetSessionNoteResult> {
    return this.sessionsManager.setSessionNote(
      id,
      rawNote,
      rawExpectedNoteVersion,
    );
  }

  getSessionNoteHistory(
    id: string,
    params: SessionNoteHistoryParams = {},
  ): SessionNoteHistoryResponse {
    return this.sessionsManager.getSessionNoteHistory(id, params);
  }

  inspectUnifiedSession(id: string): Promise<{
    readonly session: SessionDetail | Record<string, unknown>;
    readonly tools: readonly unknown[];
    readonly views: readonly unknown[];
    readonly run?: RunRecord;
  }> {
    return this.sessionsManager.inspectUnifiedSession(id);
  }

  createMcpBackend(): DaemonMcpBackend {
    return this.mcpBackendFactory.createMcpBackend();
  }

  private resolveScopedTarget(
    runId: string,
    spec: EmbedSessionTargetSpec,
    signal: AbortSignal,
  ): Promise<ResolvedOpenTarget> {
    return this.runsCoordinator.resolveScopedTarget(runId, spec, signal);
  }

  private handleSwarmSearch(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.swarmFsHandlers.handleSwarmSearch(body, diagnostic, signal);
  }

  private createSessionRunHost(): SessionRunHost {
    return this.runsCoordinator.createSessionRunHost();
  }
}

export function createDaemonApiHandler(service: DaemonService): ((
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>) & {
  readonly handlesDaemonShutdown: true;
  readonly beforeIdleShutdown: () => Promise<boolean>;
} {
  const handler = (request: IncomingMessage, response: ServerResponse) =>
    service.handleRequest(request, response);
  return Object.assign(handler, {
    handlesDaemonShutdown: true as const,
    beforeIdleShutdown: async () => {
      const res = await service.requestShutdown({ force: false });
      return res.accepted;
    },
  });
}
