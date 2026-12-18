import { CID } from "multiformats/cid";
import type { BundleCardPreview } from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL } from "../config.js";
import {
  HUB_ROOT_METADATA_FILES,
  type DaemonHubManager,
} from "../daemon-hub.js";
import {
  buildPreviewSnapshotUrl,
  buildPreviewThumbnailUrl,
  DAEMON_API_PREVIEW_SCOPE_ID,
  type BundleCardPreviewCache,
  type PreviewThumbnailRegistry,
} from "../daemon-preview-assets.js";
import type { SessionRegistry } from "../daemon-session-registry.js";
import { HostError, message } from "../errors.js";
import { removeHistory } from "../history.js";
import type { HubSwarmEntry } from "../hub-store.js";
import { isProcessAlive } from "../process-kill.js";
import { hubSearchIndexKey } from "../search-index.js";
import type { State } from "../state.js";
import {
  accountProfile,
  type InProcessKeyedMutex,
  type SwarmContext,
} from "../swarm.js";
import { normalizeSwarmFsPath } from "../swarm-fs-core.js";
import {
  commitSwarmPaths,
  readSwarmFsSnapshot,
  swarmRootSkipFiles,
} from "../swarm-fs.js";
import {
  consoleError,
  type ConsoleFsListPayload,
  type ConsoleFsSearchPayload,
  type ConsoleFsStatPayload,
  type OutputCleanupResult,
  type OutputCleanupStatus,
  type OutputGuardAssessment,
  type SwarmCatalogEntry,
} from "../system-console.js";
import {
  listV7ConsoleFs,
  searchV7ConsoleFs,
  statV7ConsoleFs,
  type ConsoleFsPreviewContext,
} from "../system-console-fs.js";
import {
  LOCAL_SWARM_MUTEX_KEY,
  storeFactoryFor,
  type DaemonCardPreview,
  type DaemonCardPreviewSnapshot,
  type DaemonCardPreviewThumbnail,
} from "./helpers.js";

export interface DaemonConsoleHost {
  readonly state: State;
  readonly mutex: InProcessKeyedMutex;
  readonly hubManager: DaemonHubManager;
  readonly sessionRegistry: SessionRegistry;
  readonly previewThumbnailRegistry: PreviewThumbnailRegistry;
  readonly cardPreviewCache: BundleCardPreviewCache;
  readonly diagnostic: ((text: string) => void) | undefined;
  getStore(): Promise<IpfsStore>;
  daemonLoopbackOrigin(): string | undefined;
  resolveCidForPreview(
    cid: CID,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array>;
  createSwarmContext(
    diagnostic?: (text: string) => void,
    options?: { forceRefresh?: boolean | undefined; includeSecrets?: boolean },
  ): Promise<SwarmContext>;
  finishSwarmContext(ctx: SwarmContext): Promise<void>;
  withSwarmContext<T>(
    fn: (ctx: SwarmContext) => Promise<T>,
    diagnostic?: (text: string) => void,
    options?: { forceRefresh?: boolean; includeSecrets?: boolean },
  ): Promise<T>;
  acquireDeleteTombstone(canonicalId: string): Promise<void>;
  releaseDeleteTombstone(canonicalId: string): Promise<void>;
}

export class DaemonConsoleAdapter {
  constructor(private readonly ctx: DaemonConsoleHost) {}

  consolePreviewContext(scopeId?: string): ConsoleFsPreviewContext {
    const baseOrigin = this.ctx.daemonLoopbackOrigin();
    return {
      previewCache: this.ctx.cardPreviewCache,
      previewRegistry: this.ctx.previewThumbnailRegistry,
      ...(scopeId !== undefined ? { scopeId } : {}),
      ...(baseOrigin !== undefined ? { baseOrigin } : {}),
    };
  }

  formatDaemonCardPreview(
    preview: BundleCardPreview,
    scopeId: string = DAEMON_API_PREVIEW_SCOPE_ID,
  ): DaemonCardPreview {
    const baseOrigin = this.ctx.daemonLoopbackOrigin();
    if (preview.thumbnail !== null || preview.snapshots.length > 0) {
      this.ctx.previewThumbnailRegistry.authorize(scopeId, preview.cid);
    }
    let thumbnail: DaemonCardPreviewThumbnail | null = null;
    if (preview.thumbnail !== null) {
      thumbnail = {
        path: preview.thumbnail.path,
        mimeType: preview.thumbnail.mimeType,
        bytes: preview.thumbnail.bytes,
        alt: preview.thumbnail.alt,
        width: preview.thumbnail.width,
        height: preview.thumbnail.height,
        url: buildPreviewThumbnailUrl(baseOrigin, preview.cid),
      };
    }
    const snapshots: DaemonCardPreviewSnapshot[] = preview.snapshots.map(
      (snapshot) => ({
        id: snapshot.id,
        path: snapshot.path,
        title: snapshot.title,
        alt: snapshot.alt,
        width: snapshot.width,
        height: snapshot.height,
        mimeType: snapshot.mimeType,
        url: buildPreviewSnapshotUrl(preview.cid, snapshot.id, baseOrigin),
      }),
    );
    return {
      cid: preview.cid,
      schemaCid: preview.schemaCid,
      contentType: preview.contentType,
      title: preview.title,
      description: preview.description,
      layout: preview.layout,
      thumbnail,
      snapshots,
      source: preview.source,
      degradedReason: preview.degradedReason,
    };
  }

  async readDaemonCardPreview(
    cid: string,
    signal?: AbortSignal,
    scopeId: string = DAEMON_API_PREVIEW_SCOPE_ID,
    hubEntry?: HubSwarmEntry,
  ): Promise<DaemonCardPreview> {
    const parsed = CID.parse(cid).toV1();
    if (hubEntry) {
      try {
        const preview = await this.ctx.hubManager.withVerifiedFsStore(
          hubEntry,
          signal,
          ({ store }) =>
            this.ctx.cardPreviewCache.getOrRead(parsed, {
              resolveCid: (key, opts) =>
                store.block.get(key.toV1().toString(), opts),
              ...(signal ? { signal } : {}),
            }),
        );
        return this.formatDaemonCardPreview(preview, scopeId);
      } catch {
        signal?.throwIfAborted();
      }
    }
    const preview = await this.ctx.cardPreviewCache.getOrRead(parsed, {
      resolveCid: (key, opts) => this.ctx.resolveCidForPreview(key, opts),
      ...(signal ? { signal } : {}),
    });
    return this.formatDaemonCardPreview(preview, scopeId);
  }

  async resolveHubEntryForConsoleTarget(
    target: SwarmCatalogEntry,
  ): Promise<HubSwarmEntry> {
    const hubs = await this.ctx.hubManager.list();
    const exact = hubs.find(
      (hub) =>
        `hub:${hub.url}:${hub.owner}:${hub.swarmId ?? "pending"}` ===
        target.identityKey,
    );
    if (exact) return exact;
    const byUrlOwner = hubs.find(
      (hub) => hub.url === target.url && hub.owner === target.owner,
    );
    if (byUrlOwner) return byUrlOwner;
    throw consoleError(
      "CONSOLE_STALE_TARGET",
      `Hub Swarm "${target.identityKey}" is no longer registered.`,
    );
  }

  async consoleGetProfile(
    signal: AbortSignal,
  ): Promise<{ readonly displayName: string | null }> {
    signal.throwIfAborted();
    const profile = await this.ctx.withSwarmContext(
      (ctx) => accountProfile(ctx),
      undefined,
      { includeSecrets: false },
    );
    const trimmed = typeof profile.name === "string" ? profile.name.trim() : "";
    return { displayName: trimmed.length > 0 ? trimmed : null };
  }

  async consoleFsLs(
    params: {
      readonly target: SwarmCatalogEntry;
      readonly path: string;
      readonly limit: number;
      readonly cursor?: string;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ): Promise<ConsoleFsListPayload> {
    const { target, path, limit, cursor, scopeId } = params;
    const previewContext = this.consolePreviewContext(scopeId);
    if (target.transport === "hub") {
      const hubEntry = await this.resolveHubEntryForConsoleTarget(target);
      return this.ctx.hubManager.withVerifiedFsStore(
        hubEntry,
        signal,
        ({ store, fsRootCid, source }) =>
          listV7ConsoleFs({
            store,
            fsRootCid,
            path,
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            skipRootFiles: HUB_ROOT_METADATA_FILES,
            source,
            signal,
            previewContext,
          }),
      );
    }

    const configUrl =
      target.transport === "local" ? LOCAL_SWARM_URL : target.url;
    if (!configUrl) {
      throw consoleError(
        "CONSOLE_STALE_TARGET",
        `Swarm "${target.identityKey}" has no resolvable URL.`,
      );
    }
    return this.ctx.withSwarmContext(async (ctx) => {
      const snapCtx = await readSwarmFsSnapshot(ctx, configUrl, {
        mode: "local-first",
      });
      return listV7ConsoleFs({
        store: ctx.store,
        fsRootCid: CID.parse(snapCtx.snapshot.stateBundle!.cid),
        path,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
        skipRootFiles: swarmRootSkipFiles(snapCtx.snapshot),
        source: snapCtx.source,
        signal,
        previewContext,
      });
    });
  }

  consoleHasActiveRetentionHold(runId: string): boolean {
    try {
      const record = this.ctx.state.run(runId);
      if (!record.retention.owned || !record.retention.owner) return false;
      const hold = this.ctx.state.hold(record.retention.owner);
      return Boolean(hold && hold.pid !== null && isProcessAlive(hold.pid));
    } catch {
      return false;
    }
  }

  async consoleInspectLocalOutputPath(
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<{ readonly exists: boolean; readonly cid: string | null }> {
    const normalizedPath = normalizeSwarmFsPath(outputPath, {
      allowRoot: false,
      allowTrailingSlash: false,
    }).path;
    return this.ctx.withSwarmContext(async (ctx) => {
      try {
        const snapCtx = await readSwarmFsSnapshot(ctx, LOCAL_SWARM_URL, {
          mode: "local-first",
        });
        const statResult = await statV7ConsoleFs({
          store: ctx.store,
          fsRootCid: CID.parse(snapCtx.snapshot.stateBundle!.cid),
          path: normalizedPath,
          skipRootFiles: swarmRootSkipFiles(snapCtx.snapshot),
          source: snapCtx.source,
          signal: signal ?? new AbortController().signal,
        });
        return {
          exists: true,
          cid: statResult.entry.cid ?? null,
        };
      } catch (error) {
        if (error instanceof HostError && error.code === "PATH_NOT_FOUND") {
          return { exists: false, cid: null };
        }
        throw error;
      }
    });
  }

  async consoleRemoveSessionAndHistory(params: {
    readonly sessionId: string | null;
    readonly runId: string | null;
    readonly deleteOutput: boolean;
    readonly expectedOutputPath: string | null;
    readonly expectedOutputCid: string | null;
    readonly assertGuards: () => Promise<OutputGuardAssessment>;
  }): Promise<{
    readonly recordRemoved: boolean;
    readonly outputCleanup: OutputCleanupResult;
    readonly error: string | null;
  }> {
    const removeLocalRecords = async (): Promise<void> => {
      const canonicalSessionId = params.sessionId
        ? (this.ctx.sessionRegistry.resolveSessionId(params.sessionId) ??
          params.sessionId)
        : null;
      const canonicalId = canonicalSessionId ?? params.runId;
      let acquired = false;
      if (canonicalId) {
        await this.ctx.acquireDeleteTombstone(canonicalId);
        acquired = true;
      }
      try {
        let removedSession = false;
        if (canonicalSessionId) {
          const res =
            await this.ctx.sessionRegistry.removeSession(canonicalSessionId);
          removedSession = res.removed;
        }
        let hasHistory = false;
        if (params.runId) {
          try {
            this.ctx.state.run(params.runId);
            hasHistory = true;
          } catch {
            hasHistory = false;
          }
          if (hasHistory) {
            const store = await this.ctx.getStore();
            await removeHistory(
              this.ctx.state,
              [params.runId],
              storeFactoryFor(store),
              {
                shouldDeleteSessionNotes: (rid) =>
                  this.ctx.sessionRegistry.resolveSessionId(rid) === null,
              },
            );
          }
        }
        if (removedSession && canonicalSessionId && !hasHistory) {
          this.ctx.state.transaction(() => {
            this.ctx.state.deleteSessionNotes(canonicalSessionId);
          });
        }
      } finally {
        if (acquired && canonicalId) {
          await this.ctx.releaseDeleteTombstone(canonicalId);
        }
      }
    };

    if (!params.deleteOutput) {
      try {
        await removeLocalRecords();
        return {
          recordRemoved: true,
          outputCleanup: {
            requested: false,
            status: "not-requested",
            path: params.expectedOutputPath,
            reason: null,
          },
          error: null,
        };
      } catch (error) {
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: false,
            status: "not-requested",
            path: params.expectedOutputPath,
            reason: null,
          },
          error: message(error),
        };
      }
    }

    return this.ctx.mutex.run(LOCAL_SWARM_MUTEX_KEY, async () => {
      const guard = await params.assertGuards();
      if (!guard.eligible) {
        const failedStatus: OutputCleanupStatus =
          guard.status === "safe" ? "failed" : guard.status;
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: failedStatus,
            path: guard.path,
            reason: guard.reason,
            ...(guard.blockingRefs.length > 0
              ? { blockingRefs: guard.blockingRefs }
              : {}),
          },
          error: guard.reason,
        };
      }

      if (!params.expectedOutputPath || !params.expectedOutputCid) {
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "missing",
            path: params.expectedOutputPath,
            reason: "local Swarm 中未找到对应输出路径（可能已被移动或删除）。",
          },
          error: "local Swarm 中未找到对应输出路径（可能已被移动或删除）。",
        };
      }

      const normalizedPath = normalizeSwarmFsPath(params.expectedOutputPath, {
        allowRoot: false,
        allowTrailingSlash: false,
      }).path;
      const expectedCidV1 = CID.parse(params.expectedOutputCid)
        .toV1()
        .toString();

      let unmountOutcome: "deleted" | "missing" | "modified";
      try {
        const ctx = await this.ctx.createSwarmContext(
          (text) => {
            this.ctx.diagnostic?.(text);
          },
          { includeSecrets: false },
        );
        try {
          const committed = await commitSwarmPaths<{
            readonly outcome: "deleted" | "missing" | "modified";
          }>(ctx, LOCAL_SWARM_URL, {
            refreshAfterCommit: true,
            plan: async (planCtx) => {
              const bound = await planCtx.resolve(normalizedPath);
              if (!bound) {
                return {
                  kind: "noop",
                  result: { outcome: "missing" as const },
                };
              }
              if (bound.toV1().toString() !== expectedCidV1) {
                return {
                  kind: "noop",
                  result: { outcome: "modified" as const },
                };
              }
              return {
                kind: "commit",
                operations: [{ op: "delete", path: normalizedPath }],
                recursiveRoots: [],
                result: { outcome: "deleted" as const },
              };
            },
          });
          unmountOutcome = committed.result.outcome;
        } finally {
          await this.ctx.finishSwarmContext(ctx);
        }
      } catch (error) {
        const errMsg = message(error);
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "failed",
            path: params.expectedOutputPath,
            reason: errMsg,
          },
          error: errMsg,
        };
      }

      if (unmountOutcome !== "deleted") {
        const reason =
          unmountOutcome === "missing"
            ? "local Swarm 中未找到对应输出路径（可能已被移动或删除）。"
            : "该输出路径当前内容 CID 与历史记录不一致，可能已被后续编辑或覆盖。";
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: unmountOutcome,
            path: params.expectedOutputPath,
            reason,
          },
          error: reason,
        };
      }

      try {
        await removeLocalRecords();
        return {
          recordRemoved: true,
          outputCleanup: {
            requested: true,
            status: "deleted",
            path: params.expectedOutputPath,
            reason: null,
          },
          error: null,
        };
      } catch (error) {
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "deleted",
            path: params.expectedOutputPath,
            reason: null,
          },
          error: message(error),
        };
      }
    });
  }

  async consoleFsStat(
    params: {
      readonly target: SwarmCatalogEntry;
      readonly path: string;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ): Promise<ConsoleFsStatPayload> {
    const { target, path, scopeId } = params;
    const previewContext = this.consolePreviewContext(scopeId);
    if (target.transport === "hub") {
      const hubEntry = await this.resolveHubEntryForConsoleTarget(target);
      return this.ctx.hubManager.withVerifiedFsStore(
        hubEntry,
        signal,
        ({ store, fsRootCid, source }) =>
          statV7ConsoleFs({
            store,
            fsRootCid,
            path,
            skipRootFiles: HUB_ROOT_METADATA_FILES,
            source,
            signal,
            previewContext,
          }),
      );
    }

    const configUrl =
      target.transport === "local" ? LOCAL_SWARM_URL : target.url;
    if (!configUrl) {
      throw consoleError(
        "CONSOLE_STALE_TARGET",
        `Swarm "${target.identityKey}" has no resolvable URL.`,
      );
    }
    return this.ctx.withSwarmContext(async (ctx) => {
      const snapCtx = await readSwarmFsSnapshot(ctx, configUrl, {
        mode: "local-first",
      });
      return statV7ConsoleFs({
        store: ctx.store,
        fsRootCid: CID.parse(snapCtx.snapshot.stateBundle!.cid),
        path,
        skipRootFiles: swarmRootSkipFiles(snapCtx.snapshot),
        source: snapCtx.source,
        signal,
        previewContext,
      });
    });
  }

  async consoleFsSearch(
    params: {
      readonly target: SwarmCatalogEntry;
      readonly q: string;
      readonly kind: "all" | "bundle" | "dir" | "file";
      readonly limit: number;
      readonly offset: number;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ): Promise<ConsoleFsSearchPayload> {
    const { target, q, kind, limit, offset, scopeId } = params;
    const previewContext = this.consolePreviewContext(scopeId);
    if (target.transport === "hub") {
      const hubEntry = await this.resolveHubEntryForConsoleTarget(target);
      return this.ctx.hubManager.withVerifiedFsStore(
        hubEntry,
        signal,
        ({ store, fsRootCid, prefetchBlocks }) =>
          searchV7ConsoleFs({
            state: this.ctx.state,
            store,
            indexKey: hubSearchIndexKey(hubEntry),
            fsRootCid,
            skipRootFiles: HUB_ROOT_METADATA_FILES,
            q,
            kind,
            limit,
            offset,
            signal,
            previewContext,
            ...(prefetchBlocks ? { prefetchBlocks } : {}),
          }),
      );
    }

    const configUrl =
      target.transport === "local" ? LOCAL_SWARM_URL : target.url;
    if (!configUrl) {
      throw consoleError(
        "CONSOLE_STALE_TARGET",
        `Swarm "${target.identityKey}" has no resolvable URL.`,
      );
    }
    return this.ctx.withSwarmContext(async (ctx) => {
      const snapCtx = await readSwarmFsSnapshot(ctx, configUrl, {
        mode: "local-first",
      });
      return searchV7ConsoleFs({
        state: this.ctx.state,
        store: ctx.store,
        indexKey: configUrl,
        fsRootCid: CID.parse(snapCtx.snapshot.stateBundle!.cid),
        skipRootFiles: swarmRootSkipFiles(snapCtx.snapshot),
        q,
        kind,
        limit,
        offset,
        signal,
        previewContext,
      });
    });
  }
}
