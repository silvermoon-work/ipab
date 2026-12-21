import type { ChildProcess } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import type {
  SessionBackgroundRetention,
  SessionRetentionOwner,
  ShutdownRequestReason,
} from "@ipab/app-protocol";
import type {
  CallToolResult,
  ClientCapabilities,
  ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { UnixfsNode } from "@ipab/ipfs-store";
import type { SessionPolicyConfig } from "./config.js";
import type { OpenPendingDraftDescriptor } from "./context.js";
import type { PreparedRun } from "./daemon-client.js";
import {
  createEmbedKernelChannelHandler,
  EmbedSessionError,
  EmbedSessionManager,
  type EmbedHostSessionRecord,
  type EmbedRegistryHost,
  type EmbedSessionTargetSpec,
  type EphemeralSessionLifecycle,
} from "./daemon-embed-session.js";
import {
  createStaticContentKernelChannelHandler,
  SessionStaticContentRegistry,
} from "./daemon-static-content.js";
import { HostError } from "./host-error.js";
import type {
  ContextRetentionHandler,
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "./ipc.js";
import { resolveLocalPathIfPresent } from "./local-path-resolve.js";
import {
  killProcessTreeAsync,
  type KillProcessTreeResult,
} from "./process-kill.js";
import type { ProcessMemorySampler } from "./process-memory.js";
import type { RunRecord } from "./state.js";
import { SessionAssetsAndViewsService } from "./session-registry/assets-and-views.js";
import { SessionLaunchService } from "./session-registry/session-launch.js";
import {
  defaultCreateDownstreamClient,
  defaultCreateDownstreamClientFromChannel,
  validateJsonSchema,
} from "./session-registry/mcp-downstream.js";
import { SessionPersistenceService } from "./session-registry/persistence.js";
import { SessionPressureService } from "./session-registry/pressure-lifecycle.js";
import { SessionShutdownService } from "./session-registry/shutdown-lifecycle.js";
import { parseFsReadTarget } from "./swarm-fs-path.js";
import {
  DEFAULT_CLOSE_GRACE_MS,
  DEFAULT_DOWNSTREAM_TIMEOUT_MS,
  DEFAULT_LAUNCH_ATTACH_GRACE_MS,
  DEFAULT_MAX_INLINE_ASSET_TOTAL_BYTES,
  DEFAULT_MAX_INLINE_ASSET_VIEW_BYTES,
  DEFAULT_SHUTDOWN_NEGOTIATION_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_VIEWPORT_IDLE_TTL_MS,
  SessionRegistryError,
  canonicalizeCid,
  defaultIsProcessAlive,
  formatError,
  isRecord,
  isSessionTerminal,
  parseIdleTimeoutMs,
  parseMaxSessions,
  withTimeout,
  type AppToolInlineSummary,
  type AppToolSpec,
  type AppViewSpec,
  type DaemonShutdownResult,
  type DownstreamMcpClient,
  type GracefulShutdownOptions,
  type HeartbeatCliSessionParams,
  type InternalSession,
  type ManagedDaemonApp,
  type MemoryPressureState,
  type OpenSessionMetadataReportInput,
  type ReadAssetBundleFileResult,
  type ReclaimEventRecord,
  type ReclaimOutcome,
  type ReclaimTrigger,
  type RegisterCliChannelSessionParams,
  type RegisterCliSessionParams,
  type ResolvedOpenTarget,
  type SessionBrowserSnapshot,
  type SessionCloseRequestSignal,
  type SessionCloseResult,
  type SessionDetail,
  type SessionExecParams,
  type SessionFetchViewResult,
  type SessionKillResult,
  type SessionLifecycleTier,
  type SessionOpenParams,
  type SessionPressureSnapshot,
  type SessionReadOnlySnapshot,
  type SessionRegistryOptions,
  type SessionRunHost,
  type SessionStateEvent,
  type SessionStatus,
  type SessionStatusReason,
  type SessionSummary,
  type SessionViewResult,
  type SessionWaitResult,
  type UnregisterCliSessionParams,
  type VerifiedSessionCloseResult,
  type VerifiedViewGrant,
} from "./session-registry/types.js";

export {
  DEFAULT_CLOSE_EXIT_GRACE_MS,
  DEFAULT_CLOSE_GRACE_MS,
  DEFAULT_DOWNSTREAM_TIMEOUT_MS,
  DEFAULT_LAUNCH_ATTACH_GRACE_MS,
  DEFAULT_MAX_INLINE_ASSET_TOTAL_BYTES,
  DEFAULT_MAX_INLINE_ASSET_VIEW_BYTES,
  DEFAULT_MAX_MANAGED_SESSIONS,
  DEFAULT_RECLAIM_COOLDOWN_MS,
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  DEFAULT_SESSION_POLICY_CONFIG,
  DEFAULT_SHUTDOWN_NEGOTIATION_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_VIEWPORT_IDLE_TTL_MS,
  DEFAULT_VIEWPORT_SWEEP_INTERVAL_MS,
  IPAB_MCP_CHANNEL_NAME,
  MAX_RECENT_RECLAIM_EVENTS,
  MAX_RECLAIM_PER_CYCLE,
  MAX_RETAINED_RECLAIM_ON_CRITICAL,
  SESSIONS_PERSIST_FILE,
  SessionRegistryError,
  defaultIsProcessAlive,
  isExternalInterruption,
  isSessionStatus,
  isSessionTerminal,
  isSessionUnavailable,
  rankReclaimCandidates,
  type AppToolInlineSummary,
  type AppToolSpec,
  type AppViewSpec,
  type BlockedCapacitySummary,
  type DaemonShutdownRejectedSession,
  type DaemonShutdownResult,
  type DownstreamMcpClient,
  type GracefulShutdownOptions,
  type HeartbeatCliSessionParams,
  type ManagedAppEndpointReady,
  type ManagedAppReadyResult,
  type ManagedDaemonApp,
  type ManagedDaemonAppExit,
  type ManagedDaemonAppProcessExit,
  type ManagedDaemonAppShutdownParams,
  type ShutdownTimeoutPhase,
  type MemoryPressureState,
  type OpenSessionMetadataReportInput,
  type PreparedOpenTarget,
  type ReadAssetBundleFileResult,
  type ReclaimCandidateEntry,
  type ReclaimCandidateExplanation,
  type ReclaimCandidateInput,
  type ReclaimEventNegotiationSummary,
  type ReclaimEventRecord,
  type ReclaimOutcome,
  type ReclaimTrigger,
  type RegisterCliChannelSessionParams,
  type RegisterCliSessionParams,
  type ResolvedAppAssetsBundle,
  type ResolvedOpenTarget,
  type SessionBackgroundRetention,
  type SessionBrowserSnapshot,
  type SessionCheckpoint,
  type SessionCloseRequestSignal,
  type SessionCloseResult,
  type SessionDetail,
  type SessionExecParams,
  type SessionFetchViewResult,
  type SessionKillResult,
  type SessionLifecycleTier,
  type SessionMode,
  type SessionOpenParams,
  type SessionOrigin,
  type SessionPressureMemorySummary,
  type SessionPressureSnapshot,
  type SessionReadOnlySnapshot,
  type SessionRegistryOptions,
  type SessionRetentionOwner,
  type SessionRunHost,
  type SessionSdkMetadata,
  type SessionShutdownAckInput,
  type SessionStateEvent,
  type SessionStatus,
  type SessionStatusReason,
  type SessionSummary,
  type SessionTierCounts,
  type SessionViewResult,
  type SessionWaitResult,
  type ShutdownNegotiationDetail,
  type ShutdownNegotiationOutcome,
  type UnregisterCliSessionParams,
  type VerifiedSessionCloseResult,
  type VerifiedViewGrant,
} from "./session-registry/types.js";
export {
  createKernelChannelTransport,
  defaultCreateDownstreamClient,
  defaultCreateDownstreamClientFromChannel,
  summarizeToolsForInline,
  validateJsonSchema,
} from "./session-registry/mcp-downstream.js";
export { startInProcessManagedApp } from "./session-registry/managed-app.js";

export class SessionRegistry implements EmbedRegistryHost {
  readonly maxSessions: number;

  readonly embedManager: EmbedSessionManager;

  private readonly stateDir: string;

  private readonly startupTimeoutMs: number;

  private readonly downstreamTimeoutMs: number;

  private readonly shutdownNegotiationTimeoutMs: number;

  private readonly graceMs: number;

  private readonly idleTimeoutMs: number;

  private readonly defaultViewportIdleTtlMs: number;

  private readonly launchAttachGraceMs: number;

  private readonly getSessionPolicyConfigFn:
    (() => SessionPolicyConfig) | undefined;

  private readonly memorySamplerOpt: ProcessMemorySampler | undefined;

  private readonly nowFn: () => number;

  private readonly isConfiguredConsoleAppFn:
    ((appCid: string) => boolean) | undefined;

  private readonly enableBackgroundTimers: boolean;

  private readonly runHost: SessionRunHost | undefined;

  private readonly resolveTarget: (input: string) => Promise<string>;

  private readonly startManagedAppFn:
    | ((
        prepared: PreparedRun,
        options: {
          readonly sessionId: string;
          readonly openBrowser?: boolean;
          readonly graceMs: number;
          readonly onDiagnostic: (text: string) => void;
          readonly retentionHandler?: ContextRetentionHandler;
        },
      ) => ManagedDaemonApp)
    | undefined;

  private readonly createDownstreamClientFn: (
    url: string,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;

  private readonly createDownstreamClientFromChannelFn: (
    endpoint: KernelChannelEndpoint,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;

  private readonly isProcessAlive: (pid: number) => boolean;

  private readonly killProcessTreeFn: (
    pid: number,
    child?: Pick<ChildProcess, "kill">,
  ) => KillProcessTreeResult | Promise<KillProcessTreeResult>;

  private readonly onDiagnostic: (text: string) => void;

  private readonly getDaemonPortFn: (() => number | null) | undefined;

  private readonly openBrowserUrlFn:
    ((url: string, kind?: "daemon-session" | "web-app") => void) | undefined;

  private readonly getRunRecord:
    ((runId: string) => RunRecord | undefined) | undefined;

  private readonly getPendingDraftFn: SessionRegistryOptions["getPendingDraft"];

  private readonly maxPersistedTerminalSessions: number;

  private readonly maxPersistedSessionsBytes: number;

  private readonly getMaxEmbedsPerParentFn: (() => number) | undefined;

  private readonly hasExplicitMaxEmbedsPerParent: boolean;

  private readonly getConfiguredConsoleCidFn: (() => string | null) | undefined;

  private readonly isRunEmbedCapableFn: SessionRegistryOptions["isRunEmbedCapable"];
  private readonly isRunPreviewCapableFn: SessionRegistryOptions["isRunPreviewCapable"];

  private readonly resolveScopedTarget: SessionRegistryOptions["resolveScopedTarget"];

  readonly retainEmbedSave?: NonNullable<EmbedRegistryHost["retainEmbedSave"]>;

  readonly beginEmbedSave?: (child: string) => void;

  readonly staticContentRegistry: SessionStaticContentRegistry;

  private readonly onSessionScopeReleased:
    ((sessionId: string, runId: string | null) => void) | undefined;

  private readonly sessionDisposedListeners = new Set<
    (sessionId: string) => void
  >();

  private readonly pendingEmbedCleanups = new Set<Promise<void>>();

  private readonly maxInlineAssetViewBytes: number;

  private readonly maxInlineAssetTotalBytes: number;

  private trackEmbedCleanup(task: Promise<void>): Promise<void> {
    const tracked = task
      .catch(() => {})
      .finally(() => {
        this.pendingEmbedCleanups.delete(tracked);
      });
    this.pendingEmbedCleanups.add(tracked);
    return tracked;
  }

  async drainPendingEmbedCleanups(): Promise<void> {
    while (this.pendingEmbedCleanups.size > 0) {
      await Promise.allSettled([...this.pendingEmbedCleanups]);
    }
    await this.embedManager.drainPendingCleanups();
  }

  private readonly sessions = new Map<string, InternalSession>();

  private nowMs(): number {
    return this.nowFn();
  }

  resolveSessionId(id: string): string | null {
    if (this.sessions.has(id)) return id;
    for (const s of this.sessions.values()) {
      if (s.runId === id) return s.sessionId;
    }
    return null;
  }

  private lookupSession(idOrLegacy: string): InternalSession | undefined {
    const canonical = this.resolveSessionId(idOrLegacy);
    return canonical ? this.sessions.get(canonical) : undefined;
  }

  private setStatus(
    session: InternalSession,
    status: SessionStatus,
    code: SessionStatusReason["code"],
    source: SessionStatusReason["source"],
    error: string | null = null,
    exit?: { code: number | null; signal: string | null },
  ): void {
    const now = new Date().toISOString();
    session.status = status;
    session.updatedAt = now;
    session.endedAt = isSessionTerminal(status) ? now : null;
    session.reason = {
      code,
      source,
      observedAt: now,
      ...(exit ? { exitCode: exit.code, signal: exit.signal } : {}),
    };
    session.error = error;
    if (isSessionTerminal(status) || status === "disconnected") {
      this.clearIdleTimer(session);
      this.pressureService.clearRetentionTimer(session);
      this.clearEphemeralGraceTimer(session);
      session.backgroundRetention = null;
      session.detachedAt = null;
      session.exitCode = status === "finished" ? 0 : exit?.code || 1;
    } else if (status === "closing") {
      this.clearIdleTimer(session);
      this.clearEphemeralGraceTimer(session);
    }
    if (isSessionTerminal(status)) {
      session.owned = false;
      session.closingNegotiationMeta = undefined;
      this.assetsService.resetSessionAssetBundles(session);
      this.releaseSessionScope(session);
      if (session.embeddedViewports.size > 0) {
        this.embedManager.revokeAllForChild(session.sessionId, status);
      }
      void this.trackEmbedCleanup(
        this.embedManager
          .detachAllForParent(session.sessionId, {
            graceMs: 0,
            dirtyPolicy: "negotiate-close",
          })
          .catch((cause: unknown) => {
            this.onDiagnostic(
              `[session][${session.sessionId}] Cascade embed cleanup failed: ${formatError(cause)}`,
            );
          }),
      );
    }
  }

  private clearEphemeralGraceTimer(session: InternalSession): void {
    if (session.ephemeralLifecycle.kind === "ephemeral-grace-pending") {
      clearTimeout(session.ephemeralLifecycle.timer);
      session.ephemeralLifecycle = { kind: "managed" };
    }
  }

  promoteEphemeralSession(sessionId: string): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    if (session.ephemeralLifecycle.kind === "ephemeral-grace-pending") {
      clearTimeout(session.ephemeralLifecycle.timer);
    }
    if (session.ephemeralLifecycle.kind !== "managed") {
      session.ephemeralLifecycle = { kind: "managed" };
    }
  }

  onSessionDisposed(listener: (sessionId: string) => void): () => void {
    this.sessionDisposedListeners.add(listener);
    return () => {
      this.sessionDisposedListeners.delete(listener);
    };
  }

  private releaseSessionScope(session: InternalSession): void {
    this.staticContentRegistry.revokeSession(session.sessionId);
    if (session.runId && session.runId !== session.sessionId) {
      this.staticContentRegistry.revokeSession(session.runId);
    }
    session.inlineAssetViews.clear();
    this.onSessionScopeReleased?.(session.sessionId, session.runId);
    for (const listener of [...this.sessionDisposedListeners]) {
      try {
        listener(session.sessionId);
      } catch {
        // Ignore individual listener cleanup errors.
      }
    }
  }

  private clearIdleTimer(session: InternalSession): void {
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  private hasAttachedClients(session: InternalSession): boolean {
    return this.pressureService.isSessionEffectivelyForeground(
      session,
      this.nowMs(),
    );
  }

  private isIdleTimeoutEligible(session: InternalSession): boolean {
    const now = this.nowMs();
    return (
      session.origin === "daemon" &&
      !this.pressureService.isSessionEffectivelyForeground(session, now) &&
      !this.pressureService.hasActiveBackgroundRetention(session, now) &&
      !this.pressureService.hasRetainedParent(session, now) &&
      (session.status === "detached" ||
        (session.mode === "open" && session.status === "active"))
    );
  }

  private idleBaselineMs(session: InternalSession): number {
    const parsedOpenedAt = Date.parse(session.openedAt);
    const createdAt = Number.isFinite(parsedOpenedAt) ? parsedOpenedAt : 0;
    return Math.max(session.detachedAt ?? 0, session.lastActivityAt, createdAt);
  }

  private scheduleIdleTimer(
    session: InternalSession,
    overrideDelayMs?: number,
  ): void {
    this.clearIdleTimer(session);
    const idleTimeoutMs = this.pressureService.getIdleTimeoutMs();
    if (
      this.pressureService.isDisposed() ||
      this.isShuttingDown() ||
      idleTimeoutMs <= 0
    ) {
      return;
    }
    if (!this.isIdleTimeoutEligible(session)) return;
    const baseline = this.idleBaselineMs(session);
    const remaining =
      overrideDelayMs !== undefined
        ? Math.max(0, overrideDelayMs)
        : Math.max(0, idleTimeoutMs - (this.nowMs() - baseline));
    const timer = setTimeout(() => {
      session.idleTimer = undefined;
      if (
        this.pressureService.isDisposed() ||
        this.isShuttingDown() ||
        !this.isIdleTimeoutEligible(session)
      ) {
        return;
      }
      const latestIdleTimeoutMs = this.pressureService.getIdleTimeoutMs();
      if (latestIdleTimeoutMs <= 0) return;
      const latestBaseline = this.idleBaselineMs(session);
      if (
        overrideDelayMs === undefined &&
        this.nowMs() - latestBaseline < latestIdleTimeoutMs
      ) {
        this.scheduleIdleTimer(session);
        return;
      }
      void this.requestGracefulShutdown(session.sessionId, {
        reason: "idle_timeout",
      })
        .then((res) => {
          if (res.negotiation.outcome === "rejected") {
            this.onDiagnostic(
              `[session][${session.sessionId}] Idle timeout shutdown rejected by app (${res.negotiation.appCode ?? "REJECTED"}): ${res.negotiation.appReason ?? "no reason"}`,
            );
          } else if (res.negotiation.outcome === "timed_out") {
            this.onDiagnostic(
              `[session][${session.sessionId}] Idle timeout shutdown timed out in phase ${res.negotiation.timeoutPhase ?? "unknown"}; process left running without force kill.`,
            );
          }
        })
        .catch((cause: unknown) => {
          this.onDiagnostic(
            `[session][${session.sessionId}] Idle timeout close failed: ${formatError(cause)}`,
          );
        });
    }, remaining);
    timer.unref();
    session.idleTimer = timer;
  }

  private activateSession(session: InternalSession): boolean {
    session.lastActivityAt = this.nowMs();
    session.detachedAt = null;
    let reactivated = false;
    if (session.status === "detached") {
      session.status = "active";
      reactivated = true;
    }
    if (
      this.pressureService.isSessionEffectivelyForeground(
        session,
        session.lastActivityAt,
      )
    ) {
      this.clearIdleTimer(session);
    } else {
      this.scheduleIdleTimer(session);
    }
    return reactivated;
  }

  private maybeTransitionToDetached(
    session: InternalSession,
    now = this.nowMs(),
    forceResetIdleTimer = true,
  ): boolean {
    if (
      session.origin === "daemon" &&
      session.status === "active" &&
      !this.pressureService.isSessionEffectivelyForeground(session, now)
    ) {
      session.status = "detached";
      session.detachedAt = now;
      session.updatedAt = new Date(now).toISOString();
      if (forceResetIdleTimer || session.idleTimer === undefined) {
        this.scheduleIdleTimer(session);
      }
      this.emitSessionState(session);
      return true;
    }
    return false;
  }

  async disconnectSession(sessionId: string, reason: string): Promise<void> {
    if (this.isShuttingDown()) return;
    const session = this.requireSession(sessionId);
    if (isSessionTerminal(session.status) || session.status === "closing")
      return;
    this.setStatus(
      session,
      "disconnected",
      "channel_disconnected",
      "daemon",
      reason,
    );
    session.channelEndpoint = undefined;
    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    try {
      await client?.close();
    } finally {
      await this.persist();
      this.emitSessionState(session);
    }
  }

  hasActiveWork(): boolean {
    if (this.pressureService.hasPendingStarts()) {
      return true;
    }
    for (const s of this.sessions.values()) {
      if (this.pressureService.isSessionConsumingSlot(s)) {
        return true;
      }
    }
    return false;
  }

  counts(): {
    readonly activeSessions: number;
    readonly detachedSessions: number;
    readonly crashedSessions: number;
    readonly disconnectedSessions: number;
    readonly interruptedSessions: number;
  } {
    let activeSessions = 0;
    let detachedSessions = 0;
    let crashedSessions = 0;
    let disconnectedSessions = 0;
    let interruptedSessions = 0;
    for (const s of this.sessions.values()) {
      if (s.status === "active" || s.status === "starting") activeSessions++;
      else if (s.status === "detached") detachedSessions++;
      else if (s.status === "crashed") crashedSessions++;
      else if (s.status === "disconnected") disconnectedSessions++;
      else if (s.status === "interrupted") interruptedSessions++;
    }
    return {
      activeSessions,
      detachedSessions,
      crashedSessions,
      disconnectedSessions,
      interruptedSessions,
    };
  }

  private toSummary(s: InternalSession): SessionSummary {
    const now = this.nowMs();
    const lifecycleTier = this.pressureService.classifySessionTier(s, now);
    const activeRetention = this.pressureService.hasActiveBackgroundRetention(
      s,
      now,
    )
      ? s.backgroundRetention
      : null;
    const sample = s.lastMemorySample;
    return {
      sessionId: s.sessionId,
      mode: s.mode,
      origin: s.origin,
      status: s.status,
      target: s.target,
      bundleCid: s.bundleCid,
      appCid: s.appCid,
      assetsBundleCids: [...s.assetsBundleCids],
      runId: s.runId,
      readOnly: s.readOnly,
      webUrl: s.webUrl,
      viewUri: s.viewUri,
      pid: s.pid,
      revision: s.revision,
      checkpointsCount: s.checkpoints.length,
      openedAt: s.openedAt,
      updatedAt: s.updatedAt,
      lifecycleTier,
      reclaimable: lifecycleTier === "background_reclaimable",
      backgroundRetention: activeRetention,
      memoryBytes: sample ? sample.memoryBytes : null,
      memorySampledAt: sample ? sample.sampledAt : null,
      memorySource: sample ? sample.source : null,
      lastActivityAt: new Date(s.lastActivityAt).toISOString(),
      detachedAt:
        s.detachedAt !== null ? new Date(s.detachedAt).toISOString() : null,
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
      ...(s.saved !== undefined ? { saved: s.saved } : {}),
      ...(s.outputCid !== undefined ? { outputCid: s.outputCid } : {}),
      ...(s.error !== undefined ? { error: s.error } : {}),
    };
  }

  private toDetail(s: InternalSession): SessionDetail {
    return {
      ...this.toSummary(s),
      mcpUrl: s.mcpUrl,
      checkpoints: [...s.checkpoints],
      attachedViewports: [...s.attachedViewports.keys()],
      ...(s.published !== undefined ? { published: s.published } : {}),
    };
  }

  private toReadOnlySnapshot(s: InternalSession): SessionReadOnlySnapshot {
    const processAlive =
      s.pid === null
        ? null
        : s.status === "finished"
          ? false
          : this.isProcessAlive(s.pid);
    return {
      ...this.toDetail(s),
      swarm: s.swarm,
      confirmedCid: s.confirmedCid,
      dirty: s.dirty,
      pendingDraft: s.pendingDraft
        ? {
            baseCid: s.pendingDraft.baseCid,
            draftCid: s.pendingDraft.draftCid,
            updatedAt: s.pendingDraft.updatedAt,
          }
        : null,
      targetBaseCid: s.targetBaseCid,
      metadataSource:
        s.metadataSource ?? (s.revision !== null ? "mcp-tool" : "none"),
      sdkMetadata: s.sdkMetadata ?? null,
      candidateOutputCid: s.candidateOutputCid ?? null,
      processAlive,
      embeddedViewportCount: s.embeddedViewports.size,
      ephemeralOwnerSessionId:
        s.ephemeralLifecycle.kind === "managed"
          ? null
          : s.ephemeralLifecycle.ownerSessionId,
    };
  }

  /** Pure read-only snapshot; never connects downstream or mutates detached state. */
  snapshotSessions(options?: {
    readonly includeFinished?: boolean;
  }): readonly SessionReadOnlySnapshot[] {
    const includeFinished = options?.includeFinished ?? true;
    const result: SessionReadOnlySnapshot[] = [];
    for (const s of this.sessions.values()) {
      if (!includeFinished && s.status === "finished") continue;
      result.push(this.toReadOnlySnapshot(s));
    }
    return result;
  }

  snapshotSession(sessionId: string): SessionReadOnlySnapshot | null {
    const s = this.lookupSession(sessionId);
    return s ? this.toReadOnlySnapshot(s) : null;
  }

  verifySessionUiToken(sessionId: string, candidate: string): boolean {
    const session = this.lookupSession(sessionId);
    if (!session || !candidate) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(session.uiToken, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  getSessionUiToken(sessionId: string): string | null {
    return this.lookupSession(sessionId)?.uiToken ?? null;
  }

  getSessionBrowserHostPath(sessionId: string): string | null {
    const session = this.lookupSession(sessionId);
    if (!session) return null;
    if (
      !session.channelEndpoint &&
      !session.mcpUrl &&
      session.views.length === 0
    ) {
      return null;
    }
    return `/ui/sessions/${encodeURIComponent(session.sessionId)}?token=${session.uiToken}`;
  }

  getPreferredViewUri(sessionId: string): string | null {
    const session = this.lookupSession(sessionId);
    if (!session) return null;
    const toolViewUri =
      session.allTools.find((t) => t.uiResourceUri !== undefined)
        ?.uiResourceUri ?? null;
    return toolViewUri ?? session.viewUri ?? session.views[0]?.uri ?? null;
  }

  getSessionBrowserSnapshot(sessionId: string): SessionBrowserSnapshot | null {
    const session = this.lookupSession(sessionId);
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      mode: session.mode,
      status: session.status,
      target: session.target,
      bundleCid: session.bundleCid,
      appCid: session.appCid,
      readOnly: session.readOnly,
      confirmedCid: session.confirmedCid ?? session.bundleCid,
      dirty: session.dirty,
      pendingDraft: session.pendingDraft,
      webUrl: session.webUrl,
      viewUri: session.viewUri,
      preferredViewUri: this.getPreferredViewUri(session.sessionId),
      views: [...session.views],
      ...(session.saved !== undefined ? { saved: session.saved } : {}),
      ...(session.outputCid !== undefined
        ? { outputCid: session.outputCid }
        : {}),
      ...(session.error !== undefined ? { error: session.error } : {}),
      updatedAt: session.updatedAt,
      ...(session.reason ? { reason: session.reason } : {}),
      ...(session.endedAt !== undefined ? { endedAt: session.endedAt } : {}),
    };
  }

  async readStaticContentNode(
    path: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly runId?: string | null;
    },
  ): Promise<UnixfsNode | null> {
    if (!this.runHost?.readStaticContentNode) {
      return null;
    }
    return await this.runHost.readStaticContentNode(path, options);
  }

  createStaticContentChannel(
    sessionId: string,
    runId: string | null = null,
  ): KernelChannelHandler {
    return createStaticContentKernelChannelHandler(this.staticContentRegistry, {
      sessionId,
      runId,
      getPort: () => this.getDaemonPortFn?.() ?? null,
      readNode: (path, options) => {
        const effectiveRunId =
          runId ?? this.lookupSession(sessionId)?.runId ?? null;
        return this.readStaticContentNode(path, {
          ...options,
          ...(effectiveRunId !== null ? { runId: effectiveRunId } : {}),
        });
      },
      retainCid: async (cid, signal) => {
        const effectiveRunId =
          runId ?? this.lookupSession(sessionId)?.runId ?? null;
        if (effectiveRunId && this.runHost?.retainStaticContentCid) {
          await this.runHost.retainStaticContentCid(
            effectiveRunId,
            cid,
            signal,
          );
        }
      },
    });
  }

  /** Accept typed SDK metadata bound strictly to the caller's own runId. */
  reportOpenSessionMetadata(
    runId: string,
    report: OpenSessionMetadataReportInput,
  ): boolean {
    let target: InternalSession | undefined;
    for (const candidate of this.sessions.values()) {
      if (candidate.runId === runId) {
        target = candidate;
        break;
      }
    }
    if (!target) return false;
    if (
      !Number.isSafeInteger(report.sequence) ||
      report.sequence < 1 ||
      !Number.isSafeInteger(report.revision) ||
      report.revision < 0
    ) {
      return false;
    }
    const previous = target.sdkMetadata;
    if (previous) {
      if (report.sequence <= previous.sequence) return false;
      if (report.revision < previous.revision) return false;
    }
    const receivedAt = new Date().toISOString();
    const resolvedConfirmedCid =
      typeof report.confirmedCid === "string" && report.confirmedCid.length > 0
        ? report.confirmedCid
        : (target.confirmedCid ?? report.inputCid);
    target.sdkMetadata = {
      sequence: report.sequence,
      revision: report.revision,
      status: report.status,
      inputCid: report.inputCid,
      confirmedCid: resolvedConfirmedCid,
      lastSavedRevision: report.lastSavedRevision ?? null,
      dirty: report.dirty,
      changedFromInput: report.changedFromInput,
      outcomeStatus: report.outcome?.status ?? null,
      receivedAt,
    };
    target.metadataSource = "sdk-report";
    target.revision = report.revision;
    target.confirmedCid = resolvedConfirmedCid;
    target.dirty = Boolean(report.dirty);
    if (report.checkpoint) {
      const canonicalCheckpointCid =
        canonicalizeCid(report.checkpoint.bundleCid) ??
        report.checkpoint.bundleCid;
      this.recordCheckpointIfAbsent(
        target,
        canonicalCheckpointCid,
        report.checkpoint.revision,
        receivedAt,
      );
    }
    if (
      (report.outcome?.status === "finished" ||
        report.outcome?.status === "closed") &&
      "bundleCid" in report.outcome &&
      typeof report.outcome.bundleCid === "string"
    ) {
      target.candidateOutputCid = report.outcome.bundleCid;
      target.confirmedCid = report.outcome.bundleCid;
    } else if (resolvedConfirmedCid) {
      target.candidateOutputCid = resolvedConfirmedCid;
    }
    if (report.targetBaseCid !== undefined) {
      target.targetBaseCid = report.targetBaseCid;
    }
    target.updatedAt = receivedAt;
    this.emitSessionState(target);
    return true;
  }

  /** Update live targetBaseCid and confirmedCid after a successful host saveOpenTarget and broadcast. */
  notifyOpenTargetSaved(
    runId: string,
    newCid: string,
    confirmedCid: string = newCid,
  ): boolean {
    for (const candidate of this.sessions.values()) {
      if (candidate.runId === runId) {
        candidate.targetBaseCid = newCid;
        candidate.confirmedCid = confirmedCid;
        candidate.pendingDraft = null;
        candidate.updatedAt = new Date().toISOString();
        this.emitSessionState(candidate);
        return true;
      }
    }
    return false;
  }

  /** Update live pendingDraft metadata for a session bound to runId and broadcast. */
  notifyPendingDraft(
    runId: string,
    draft: OpenPendingDraftDescriptor | null,
  ): boolean {
    for (const candidate of this.sessions.values()) {
      if (candidate.runId === runId) {
        candidate.pendingDraft = draft;
        candidate.updatedAt = new Date().toISOString();
        this.emitSessionState(candidate);
        return true;
      }
    }
    return false;
  }

  private buildSessionStateEvent(s: InternalSession): SessionStateEvent {
    return {
      sessionId: s.sessionId,
      eventSeq: s.eventSeq,
      status: s.status,
      revision: s.revision,
      confirmedCid: s.confirmedCid ?? s.bundleCid,
      dirty: s.dirty,
      pendingDraft: s.pendingDraft,
      targetBaseCid: s.targetBaseCid,
      saved: Boolean(s.saved),
      outputCid: s.outputCid ?? null,
      error: s.error ?? null,
      updatedAt: s.updatedAt,
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
    };
  }

  private buildWaitResult(s: InternalSession): SessionWaitResult {
    const status =
      s.status === "interrupted"
        ? "interrupted"
        : s.status === "disconnected"
          ? "disconnected"
          : s.status === "crashed"
            ? "crashed"
            : "finished";
    const exitCode =
      status !== "finished" ? s.exitCode || 1 : (s.exitCode ?? 0);
    return {
      sessionId: s.sessionId,
      status,
      exitCode,
      saved: Boolean(s.saved),
      outputCid: s.outputCid ?? null,
      error: s.error ?? null,
    };
  }

  private emitSessionState(s: InternalSession): void {
    s.eventSeq += 1;
    const event = this.buildSessionStateEvent(s);
    for (const listener of [...s.eventListeners]) {
      try {
        listener(event);
      } catch {
        // Ignore individual subscriber errors.
      }
    }
    if (isSessionTerminal(s.status) || s.status === "disconnected") {
      const waitResult = this.buildWaitResult(s);
      const waiters = [...s.exitWaiters];
      s.exitWaiters.clear();
      for (const wake of waiters) {
        try {
          wake(waitResult);
        } catch {
          // Ignore waiter callback errors.
        }
      }
    }
  }

  getSessionStateEvent(sessionId: string): SessionStateEvent | null {
    const s = this.lookupSession(sessionId);
    return s ? this.buildSessionStateEvent(s) : null;
  }

  subscribeSessionEvents(
    sessionId: string,
    listener: (event: SessionStateEvent) => void,
  ): () => void {
    const s = this.requireSession(sessionId);
    s.eventListeners.add(listener);
    return () => {
      s.eventListeners.delete(listener);
    };
  }

  waitForSessionEvent(
    sessionId: string,
    afterSeq = 0,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<{ readonly event: SessionStateEvent; readonly changed: boolean }> {
    const s = this.requireSession(sessionId);
    const clampedTimeout = Math.max(0, Math.min(25_000, Math.floor(timeoutMs)));
    if (
      s.eventSeq > afterSeq ||
      isSessionTerminal(s.status) ||
      s.status === "disconnected" ||
      clampedTimeout === 0
    ) {
      return Promise.resolve({
        event: this.buildSessionStateEvent(s),
        changed: s.eventSeq > afterSeq,
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({
        event: this.buildSessionStateEvent(s),
        changed: false,
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (event: SessionStateEvent, changed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.eventListeners.delete(onEvent);
        signal?.removeEventListener("abort", onAbort);
        resolve({ event, changed });
      };
      const onEvent = (event: SessionStateEvent) => {
        if (
          event.eventSeq > afterSeq ||
          isSessionTerminal(event.status) ||
          event.status === "disconnected"
        ) {
          finish(event, event.eventSeq > afterSeq);
        }
      };
      const onAbort = () => {
        finish(this.buildSessionStateEvent(s), s.eventSeq > afterSeq);
      };
      const timer = setTimeout(() => {
        finish(this.buildSessionStateEvent(s), s.eventSeq > afterSeq);
      }, clampedTimeout);
      timer.unref();
      s.eventListeners.add(onEvent);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  waitForSessionExit(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionWaitResult> {
    const s = this.requireSession(sessionId);
    if (isSessionTerminal(s.status) || s.status === "disconnected") {
      return Promise.resolve(this.buildWaitResult(s));
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new HostError("Wait aborted.", 130, "CANCELLED", "session"),
      );
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onExit = (result: SessionWaitResult) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        s.exitWaiters.delete(onExit);
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new HostError("Wait aborted.", 130, "CANCELLED", "session"),
        );
      };
      s.exitWaiters.add(onExit);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private modelVisibleTools(s: InternalSession): AppToolSpec[] {
    return s.allTools.filter((tool) => tool.visibility.includes("model"));
  }

  private requireSession(sessionId: string): InternalSession {
    const s = this.lookupSession(sessionId);
    if (!s) {
      throw new SessionRegistryError(
        "SESSION_NOT_FOUND",
        `Session "${sessionId}" not found. Call session_list to inspect available sessions.`,
        { sessionId },
      );
    }
    return s;
  }

  listSessions(
    options: {
      readonly includeCrashed?: boolean;
      readonly status?: SessionStatus;
    } = {},
  ): SessionSummary[] {
    const includeCrashed = options.includeCrashed ?? true;
    const result: SessionSummary[] = [];
    for (const s of this.sessions.values()) {
      if (s.status === "finished" && options.status !== "finished") continue;
      if (!includeCrashed && s.status === "crashed") continue;
      if (options.status !== undefined && s.status !== options.status) continue;
      result.push(this.toSummary(s));
    }
    return result;
  }

  async inspectSession(sessionId: string): Promise<{
    readonly session: SessionDetail;
    readonly tools: readonly AppToolSpec[];
    readonly views: readonly AppViewSpec[];
  }> {
    const session = this.requireSession(sessionId);
    if (
      (session.status === "active" || session.status === "detached") &&
      (session.mcpUrl || session.channelEndpoint) &&
      !session.toolsLoaded
    ) {
      await this.ensureDownstreamConnected(session);
    }
    return {
      session: this.toDetail(session),
      tools: this.modelVisibleTools(session),
      views: [...session.views],
    };
  }

  touchSessionViewport(sessionId: string, viewportId: string): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    const now = this.nowMs();
    this.promoteEphemeralSession(session.sessionId);
    session.attachedViewports.set(viewportId, now);
    session.hasEverAttachedClient = true;
    session.lifecycleEpoch += 1;
    if (this.activateSession(session)) {
      session.updatedAt = new Date(now).toISOString();
      this.emitSessionState(session);
      void this.persist();
    }
  }

  attachViewport(sessionId: string, viewportId: string): void {
    this.touchSessionViewport(sessionId, viewportId);
  }

  attachBrowserClient(sessionId: string, clientId: string): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    const now = this.nowMs();
    this.promoteEphemeralSession(session.sessionId);
    session.attachedBrowserClients.add(clientId);
    session.hasEverAttachedClient = true;
    session.lifecycleEpoch += 1;
    if (this.activateSession(session)) {
      session.updatedAt = new Date(now).toISOString();
      this.emitSessionState(session);
      void this.persist();
    }
  }

  async detachBrowserClient(
    sessionId: string,
    clientId: string,
  ): Promise<void> {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    if (!session.attachedBrowserClients.delete(clientId)) return;
    if (this.maybeTransitionToDetached(session)) {
      await this.persist();
    }
  }

  touchSessionActivity(sessionId: string): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    const now = this.nowMs();
    session.lastActivityAt = now;
    if (this.pressureService.isSessionEffectivelyForeground(session, now)) {
      session.lifecycleEpoch += 1;
    } else {
      this.scheduleIdleTimer(session);
    }
  }

  async onViewportDisconnected(viewportId: string): Promise<void> {
    let changed = false;
    for (const session of this.sessions.values()) {
      if (!session.attachedViewports.has(viewportId)) continue;
      session.attachedViewports.delete(viewportId);
      if (this.maybeTransitionToDetached(session)) {
        changed = true;
      }
    }
    if (changed) {
      await this.persist();
    }
  }

  async callTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    options: {
      readonly viewportId?: string;
      readonly caller?: "model" | "app";
    } = {},
  ): Promise<{
    readonly sessionId: string;
    readonly tool: string;
    readonly result: CallToolResult;
  }> {
    const session = this.requireSession(sessionId);
    if (session.status !== "active" && session.status !== "detached") {
      throw new SessionRegistryError(
        "SESSION_NOT_CALLABLE",
        `Session "${sessionId}" is in status "${session.status}" and cannot accept tool calls.`,
        { sessionId, status: session.status },
      );
    }

    // 1. Detached -> active auto-activation
    const caller = options.caller ?? "model";
    if (options.viewportId || caller === "model") {
      this.promoteEphemeralSession(sessionId);
    }
    let statusChanged = false;
    const callNow = this.nowMs();
    if (options.viewportId) {
      session.attachedViewports.set(options.viewportId, callNow);
      session.hasEverAttachedClient = true;
      session.lifecycleEpoch += 1;
    }
    if (this.activateSession(session)) {
      statusChanged = true;
    }
    session.updatedAt = new Date(callNow).toISOString();

    const client = await this.ensureDownstreamConnected(session);

    // 2. Tool existence & visibility check
    const toolSpec = session.allTools.find((t) => t.name === toolName);
    const visibleTools = session.allTools.filter((t) =>
      t.visibility.includes(caller),
    );
    if (!toolSpec || !toolSpec.visibility.includes(caller)) {
      const availableTools = visibleTools.map((t) => t.name);
      throw new SessionRegistryError(
        "TOOL_NOT_FOUND",
        `Tool "${toolName}" is not available in session "${sessionId}". Available tools: ${availableTools.join(", ") || "(none)"}.`,
        { sessionId, tool: toolName, availableTools },
      );
    }

    // 3. JSON Schema pre-validation
    const validation = validateJsonSchema(toolSpec.inputSchema, args);
    if (!validation.valid) {
      throw new SessionRegistryError(
        "INVALID_ARGUMENTS",
        `Invalid arguments for tool "${toolName}" in session "${sessionId}": ${validation.errors.join("; ")}`,
        {
          sessionId,
          tool: toolName,
          errors: validation.errors,
          inputSchema: toolSpec.inputSchema,
        },
        2,
      );
    }

    // 4. Forward to downstream MCP server & sync observation state
    const seqBeforeCall = session.eventSeq;
    const result = await withTimeout(
      (signal) =>
        client.callTool(
          { name: toolName, arguments: args },
          { signal, timeoutMs: this.downstreamTimeoutMs },
        ),
      this.downstreamTimeoutMs,
      `Tool "${toolName}" in session ${sessionId}`,
    );

    this.syncObservationsFromResult(session, toolName, result);
    const doneNow = this.nowMs();
    session.lastActivityAt = doneNow;
    if (options.viewportId) {
      session.attachedViewports.set(options.viewportId, doneNow);
    }
    if (
      !this.pressureService.isSessionEffectivelyForeground(session, doneNow)
    ) {
      this.scheduleIdleTimer(session);
    }
    session.updatedAt = new Date(doneNow).toISOString();
    if (
      statusChanged ||
      session.revision !== null ||
      session.checkpoints.length > 0
    ) {
      await this.persist();
    }
    if (
      statusChanged ||
      (!result.isError &&
        toolSpec.annotations?.readOnlyHint !== true &&
        session.eventSeq === seqBeforeCall)
    ) {
      this.emitSessionState(session);
    }

    return {
      sessionId,
      tool: toolName,
      result,
    };
  }

  private recordCheckpointIfAbsent(
    session: InternalSession,
    bundleCid: string,
    revision: number,
    createdAt: string,
  ): boolean {
    const exists = session.checkpoints.some(
      (cp) => cp.bundleCid === bundleCid && cp.revision === revision,
    );
    if (exists) return false;
    session.checkpoints.push({
      bundleCid,
      revision,
      createdAt,
    });
    return true;
  }

  private isValidOpenSaveUri(value: unknown): value is string | null {
    if (value === null) return true;
    if (typeof value !== "string" || !value.startsWith("ipab://")) return false;
    try {
      const parsed = parseFsReadTarget(value, {
        allowRoot: false,
        allowTrailingSlash: false,
        allowEmpty: false,
      });
      return parsed.mode === "swarm" && parsed.fromUri;
    } catch {
      return false;
    }
  }

  private syncObservationsFromResult(
    session: InternalSession,
    toolName: string,
    result: CallToolResult,
  ): void {
    if (result.isError) return;
    const sc = isRecord(result.structuredContent)
      ? result.structuredContent
      : undefined;
    if (!sc) return;
    if (typeof sc.revision === "number" && Number.isFinite(sc.revision)) {
      session.revision = sc.revision;
    }
    const observedAt = new Date(this.nowMs()).toISOString();
    if (
      toolName === "checkpoint" &&
      typeof sc.bundleCid === "string" &&
      typeof sc.revision === "number"
    ) {
      this.recordCheckpointIfAbsent(
        session,
        sc.bundleCid,
        sc.revision,
        observedAt,
      );
      return;
    }
    if (
      session.mode === "open" &&
      toolName === "save" &&
      sc.status === "saved" &&
      typeof sc.bundleCid === "string" &&
      canonicalizeCid(sc.bundleCid) === sc.bundleCid &&
      typeof sc.revision === "number" &&
      Number.isSafeInteger(sc.revision) &&
      sc.revision >= 0 &&
      this.isValidOpenSaveUri(sc.uri)
    ) {
      this.recordCheckpointIfAbsent(
        session,
        sc.bundleCid,
        sc.revision,
        observedAt,
      );
    }
  }

  findSessionByRunId(runId: string): SessionDetail | undefined {
    for (const session of this.sessions.values()) {
      if (session.runId === runId) {
        return this.toDetail(session);
      }
    }
    return undefined;
  }

  getSessionDetail(idOrRunId: string): SessionDetail | undefined {
    const found = this.lookupSession(idOrRunId);
    return found ? this.toDetail(found) : undefined;
  }

  // --- Embedded App Session host integration (EmbedRegistryHost) ---

  getDaemonPort(): number | null {
    return this.getDaemonPortFn?.() ?? null;
  }

  getMaxEmbedsPerParent(): number {
    if (this.hasExplicitMaxEmbedsPerParent) {
      return this.embedManager.limits.maxEmbedsPerParent;
    }
    if (this.getMaxEmbedsPerParentFn) {
      return this.getMaxEmbedsPerParentFn();
    }
    return this.embedManager.limits.maxEmbedsPerParent;
  }

  getConfiguredConsoleCid(): string | null {
    return this.getConfiguredConsoleCidFn?.() ?? null;
  }

  getSessionEventSeq(sessionId: string): number {
    return this.lookupSession(sessionId)?.eventSeq ?? 0;
  }

  isConsoleSession(sessionId: string): boolean {
    const session = this.lookupSession(sessionId);
    if (!session || !session.appCid) return false;
    const configuredCid = this.getConfiguredConsoleCid();
    if (!configuredCid) return false;
    const normalizedApp = canonicalizeCid(session.appCid) ?? session.appCid;
    const normalizedConfigured =
      canonicalizeCid(configuredCid) ?? configuredCid;
    return normalizedApp === normalizedConfigured;
  }

  isSessionEmbedCapable(sessionId: string): boolean {
    const session = this.lookupSession(sessionId);
    return Boolean(
      session?.runId &&
      session.appCid &&
      session.runId === session.sessionId &&
      (session.status === "active" || session.status === "detached") &&
      this.isRunEmbedCapableFn?.(session.runId, session.appCid),
    );
  }

  createEmbedChannel(sessionId: string): KernelChannelHandler {
    return createEmbedKernelChannelHandler({
      manager: this.embedManager,
      callerSessionId: sessionId,
      authorized: () => this.isSessionEmbedCapable(sessionId),
      resolveTarget: (spec, signal) => {
        if (!this.resolveScopedTarget)
          throw new EmbedSessionError(
            "EMBED_FORBIDDEN",
            "Missing scoped resolver.",
          );
        return this.resolveScopedTarget(sessionId, spec, signal);
      },
    });
  }

  endEmbedScope(sessionId: string): Promise<void> {
    this.revokeViewGrants(sessionId);
    this.embedManager.revokeAllForChild(sessionId, "run ended");
    return this.trackEmbedCleanup(
      this.embedManager.detachAllForParent(sessionId),
    );
  }

  hasActiveSessionClients(sessionId: string): boolean {
    const session = this.lookupSession(sessionId);
    if (!session) return false;
    if (this.hasAttachedClients(session)) return true;
    for (const embedEntry of session.embeddedViewports.values()) {
      const parent = this.sessions.get(embedEntry.parentSessionId);
      if (parent && !isSessionTerminal(parent.status)) {
        return true;
      }
    }
    return false;
  }

  getEmbedSessionRecord(sessionId: string): EmbedHostSessionRecord | null {
    const s = this.lookupSession(sessionId);
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      mode: s.mode,
      origin: s.origin,
      status: s.status,
      appCid: s.appCid,
      webUrl: s.webUrl,
      readOnly: s.readOnly,
      supportsOpenSave: s.supportsOpenSave,
      dirty: s.dirty,
      sdkDirty: Boolean(s.sdkMetadata?.dirty),
      views: s.views,
      allTools: s.allTools,
      embeddedViewports: s.embeddedViewports,
      childEmbedIds: s.childEmbedIds,
      ephemeralLifecycle: s.ephemeralLifecycle,
      eventSeq: s.eventSeq,
    };
  }

  async activateSessionForEmbed(sessionId: string): Promise<void> {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    session.hasEverAttachedClient = true;
    session.lifecycleEpoch += 1;
    const changed = this.activateSession(session);
    session.updatedAt = new Date(this.nowMs()).toISOString();
    await this.ensureAppAssetsBundleResolved(session);
    if (changed) {
      await this.persist();
      this.emitSessionState(session);
    }
  }

  async onEmbeddedViewportDetached(sessionId: string): Promise<void> {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    if (this.maybeTransitionToDetached(session)) {
      await this.persist();
    }
  }

  setSessionEphemeralLifecycle(
    sessionId: string,
    lifecycle: EphemeralSessionLifecycle,
  ): void {
    const session = this.lookupSession(sessionId);
    if (!session) return;
    session.ephemeralLifecycle = lifecycle;
  }

  getStartupTimeoutMs(): number {
    return this.startupTimeoutMs;
  }

  async closeSessionForEmbed(
    sessionId: string,
    reason: "embed_parent_cleanup",
  ): Promise<SessionCloseResult> {
    return this.requestGracefulShutdown(sessionId, { reason });
  }

  async persistSessionState(): Promise<void> {
    await this.persist();
  }

  private readonly persistenceService: SessionPersistenceService;
  private readonly assetsService: SessionAssetsAndViewsService;
  private readonly launchService: SessionLaunchService;
  private readonly shutdownService: SessionShutdownService;
  private readonly pressureService: SessionPressureService;

  getMaxSessions(): number {
    return this.pressureService.getMaxSessions();
  }

  dispose(): void {
    this.pressureService.dispose();
  }

  isSessionEffectivelyForeground(
    sessionOrId: InternalSession | string,
    now?: number,
    visited?: Set<string>,
  ): boolean {
    return this.pressureService.isSessionEffectivelyForeground(
      sessionOrId,
      now,
      visited,
    );
  }

  classifySessionTier(
    sessionOrId: InternalSession | string,
    now?: number,
  ): SessionLifecycleTier | null {
    return this.pressureService.classifySessionTier(sessionOrId, now);
  }

  pruneStaleViewportAttachments(now?: number): {
    readonly changed: boolean;
    readonly prunedViewports: number;
    readonly detachedSessions: readonly string[];
    readonly expiredRetentions: readonly string[];
  } {
    return this.pressureService.pruneStaleViewportAttachments(now);
  }

  setSessionRetention(
    sessionId: string,
    params: {
      readonly reason: string;
      readonly ttlMs?: number;
      readonly ttlSeconds?: number;
      readonly owner: SessionRetentionOwner;
    },
  ): {
    readonly sessionId: string;
    readonly retention: SessionBackgroundRetention;
    readonly lifecycleTier: SessionLifecycleTier | null;
  } {
    return this.pressureService.setSessionRetention(sessionId, params);
  }

  releaseSessionRetention(
    sessionId: string,
    params: { readonly owner: SessionRetentionOwner },
  ): {
    readonly sessionId: string;
    readonly released: boolean;
    readonly lifecycleTier: SessionLifecycleTier | null;
  } {
    return this.pressureService.releaseSessionRetention(sessionId, params);
  }

  private createSessionRetentionHandler(
    sessionId: string,
  ): ContextRetentionHandler {
    return {
      set: (params) => {
        const res = this.setSessionRetention(sessionId, {
          reason: params.reason,
          ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
          owner: "app",
        });
        return res.retention;
      },
      release: () => {
        this.releaseSessionRetention(sessionId, { owner: "app" });
      },
    };
  }

  isConfiguredConsoleApp(appCid: string | null | undefined): boolean {
    return this.pressureService.isConfiguredConsoleApp(appCid);
  }

  getRecentReclaims(): readonly ReclaimEventRecord[] {
    return this.pressureService.getRecentReclaims();
  }

  reclaimSession(
    sessionId: string,
    options: {
      readonly trigger: ReclaimTrigger;
      readonly claimedEpoch?: number;
      readonly reclaimRetainedOnCritical?: boolean;
      readonly alreadyClaimed?: boolean;
    },
  ): Promise<{
    readonly outcome: ReclaimOutcome;
    readonly event: ReclaimEventRecord;
  }> {
    return this.pressureService.reclaimSession(sessionId, options);
  }

  getPressureSnapshot(options?: {
    readonly refreshMemory?: boolean;
    readonly sampleMemory?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<SessionPressureSnapshot> {
    return this.pressureService.getPressureSnapshot(options);
  }

  evaluateMemoryPressure(options?: {
    readonly bypassCache?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly skipped: boolean;
    readonly state: MemoryPressureState;
    readonly reclaimed: readonly ReclaimEventRecord[];
    readonly snapshot: SessionPressureSnapshot;
  }> {
    return this.pressureService.evaluateMemoryPressure(options);
  }

  runMemoryPressureCycle(options?: {
    readonly bypassCache?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly skipped: boolean;
    readonly state: MemoryPressureState;
    readonly reclaimed: readonly ReclaimEventRecord[];
    readonly snapshot: SessionPressureSnapshot;
  }> {
    return this.pressureService.evaluateMemoryPressure(options);
  }

  isShuttingDown(): boolean {
    return this.shutdownService.isShuttingDown();
  }

  init(): Promise<void> {
    return this.persistenceService.init();
  }

  private persist(): Promise<void> {
    return this.persistenceService.persist();
  }

  reconcileCliRun(
    record: RunRecord,
    observation?: { signal: string | null; cancelled: boolean },
  ): Promise<void> {
    return this.launchService.reconcileCliRun(record, observation);
  }

  private ensureDownstreamConnected(
    session: InternalSession,
  ): Promise<DownstreamMcpClient> {
    return this.launchService.ensureDownstreamConnected(session);
  }

  private ensureAppAssetsBundleResolved(
    session: InternalSession,
  ): Promise<void> {
    return this.assetsService.ensureAppAssetsBundleResolved(session);
  }

  hasActiveAssetBundleCid(cid: string): boolean {
    return this.assetsService.hasActiveAssetBundleCid(cid);
  }

  revokeViewGrants(sessionId: string, embedId?: string): void {
    this.assetsService.revokeViewGrants(sessionId, embedId);
  }

  revokePreviewViewGrants(): void {
    this.assetsService.revokePreviewViewGrants();
  }

  renewViewGrantsForEmbed(
    sessionId: string,
    embedId: string,
    expiresAtMs: number,
  ): void {
    this.assetsService.renewViewGrantsForEmbed(sessionId, embedId, expiresAtMs);
  }

  sweepExpiredViewGrants(nowMs?: number): number {
    return this.assetsService.sweepExpiredViewGrants(nowMs);
  }

  resolveViewGrant(key: string, path: string): VerifiedViewGrant | null {
    return this.assetsService.resolveViewGrant(key, path);
  }

  verifyViewGrant(token: string, path: string): boolean {
    return this.assetsService.verifyViewGrant(token, path);
  }

  registerInlineAssetHtml(
    sessionId: string,
    viewUri: string,
    html: string,
  ): Promise<string> {
    return this.assetsService.registerInlineAssetHtml(sessionId, viewUri, html);
  }

  readActiveAssetBundleFile(
    cid: string,
    relativePath: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<ReadAssetBundleFileResult> {
    return this.assetsService.readActiveAssetBundleFile(
      cid,
      relativePath,
      options,
    );
  }

  resolveViewFramePath(
    sessionId: string,
    viewUri?: string,
    embedId?: string | null,
  ): string | null {
    return this.assetsService.resolveViewFramePath(sessionId, viewUri, embedId);
  }

  resolveViewFrameUrl(sessionId: string, viewUri?: string): string | null {
    return this.assetsService.resolveViewFrameUrl(sessionId, viewUri);
  }

  viewSession(
    sessionId: string,
    viewUri?: string,
    viewportId?: string,
  ): Promise<SessionViewResult> {
    return this.assetsService.viewSession(sessionId, viewUri, viewportId);
  }

  fetchViewHtml(
    sessionId: string,
    viewUri?: string,
    viewportId?: string,
  ): Promise<SessionFetchViewResult> {
    return this.assetsService.fetchViewHtml(sessionId, viewUri, viewportId);
  }

  readSessionResource(
    sessionId: string,
    uri: string,
    viewportId?: string,
  ): Promise<ReadResourceResult> {
    return this.assetsService.readSessionResource(sessionId, uri, viewportId);
  }

  openSession(
    params: SessionOpenParams,
    viewportId?: string,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: boolean;
  }> {
    return this.launchService.openSession(params, viewportId);
  }

  execSession(
    params: SessionExecParams,
    viewportId?: string,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: boolean;
  }> {
    return this.launchService.execSession(params, viewportId);
  }

  reserveCliEmbedParent(
    params: RegisterCliSessionParams & { runId: string },
  ): Promise<void> {
    return this.launchService.reserveCliEmbedParent(params);
  }

  registerCliSession(
    params: RegisterCliSessionParams,
    reservation = false,
  ): Promise<SessionSummary> {
    return this.launchService.registerCliSession(params, reservation);
  }

  registerCliChannelSession(params: RegisterCliChannelSessionParams): Promise<{
    readonly session: SessionSummary;
    readonly browserHostPath: string | null;
  }> {
    return this.launchService.registerCliChannelSession(params);
  }

  ensureSessionReady(sessionId: string): Promise<void> {
    return this.launchService.ensureSessionReady(sessionId);
  }

  heartbeatCliSession(
    sessionId: string,
    params: HeartbeatCliSessionParams = {},
  ): Promise<{
    readonly ok: true;
    readonly status: SessionStatus;
    readonly closeRequest: SessionCloseRequestSignal | null;
    readonly cancelRequestId?: string | null;
  }> {
    return this.launchService.heartbeatCliSession(sessionId, params);
  }

  unregisterCliSession(
    sessionId: string,
    params: UnregisterCliSessionParams = {},
  ): Promise<SessionSummary> {
    return this.launchService.unregisterCliSession(sessionId, params);
  }

  requestGracefulShutdown(
    sessionId: string,
    options: GracefulShutdownOptions = {},
  ): Promise<SessionCloseResult> {
    return this.shutdownService.requestGracefulShutdown(sessionId, options);
  }

  closeSession(params: {
    readonly sessionId: string;
    readonly save?: boolean;
    readonly publishTarget?: string;
    readonly reason?: ShutdownRequestReason;
  }): Promise<SessionCloseResult> {
    return this.shutdownService.closeSession(params);
  }

  closeSessionVerified(params: {
    readonly sessionId: string;
    readonly action: "close" | "cleanup";
    readonly waitTimeoutMs?: number;
  }): Promise<VerifiedSessionCloseResult> {
    return this.shutdownService.closeSessionVerified(params);
  }

  killSession(sessionId: string): Promise<SessionKillResult> {
    return this.shutdownService.killSession(sessionId);
  }

  removeSession(
    sessionId: string,
  ): Promise<{ readonly removed: boolean; readonly runId: string | null }> {
    return this.shutdownService.removeSession(sessionId);
  }

  shutdown(
    options: { readonly force?: boolean } = {},
  ): Promise<DaemonShutdownResult> {
    return this.shutdownService.shutdown(options);
  }

  resolveOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    signal?: AbortSignal,
  ): Promise<ResolvedOpenTarget | null> {
    return this.launchService.resolveOpenTargetForEmbed(spec, signal);
  }

  matchesEmbedScope(
    child: string,
    parent: string,
    target: ResolvedOpenTarget,
    newSession: boolean,
  ): boolean {
    return this.launchService.matchesEmbedScope(
      child,
      parent,
      target,
      newSession,
    );
  }

  findReusableSessionForEmbed(
    reuseKey: string,
    eligible?: (id: string) => boolean,
  ): string | null {
    return this.launchService.findReusableSessionForEmbed(reuseKey, eligible);
  }

  getInFlightOpenForEmbed(
    reuseKey: string,
    signal?: AbortSignal,
  ): {
    readonly promise: Promise<string>;
    readonly ownerSessionId: string | null;
  } | null {
    return this.launchService.getInFlightOpenForEmbed(reuseKey, signal);
  }

  spawnOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    preResolved: ResolvedOpenTarget | null,
    parentSessionId: string,
    signalOrLegacyDepth?: AbortSignal | number,
  ): Promise<string> {
    return this.launchService.spawnOpenTargetForEmbed(
      spec,
      preResolved,
      parentSessionId,
      signalOrLegacyDepth,
    );
  }

  constructor(options: SessionRegistryOptions) {
    this.stateDir = options.stateDir;
    this.getRunRecord = options.getRunRecord;
    this.getPendingDraftFn = options.getPendingDraft;
    const rawMaxTerminal = options.maxPersistedTerminalSessions ?? 200;
    this.maxPersistedTerminalSessions =
      Number.isFinite(rawMaxTerminal) && rawMaxTerminal >= 0
        ? Math.floor(rawMaxTerminal)
        : 200;
    const rawMaxBytes = options.maxPersistedSessionsBytes ?? 1_536 * 1024;
    this.maxPersistedSessionsBytes =
      Number.isFinite(rawMaxBytes) && rawMaxBytes >= 1024
        ? Math.floor(rawMaxBytes)
        : 1_536 * 1024;
    const rawMaxInlineView =
      options.maxInlineAssetViewBytes ?? DEFAULT_MAX_INLINE_ASSET_VIEW_BYTES;
    this.maxInlineAssetViewBytes =
      Number.isFinite(rawMaxInlineView) && rawMaxInlineView >= 1
        ? Math.floor(rawMaxInlineView)
        : DEFAULT_MAX_INLINE_ASSET_VIEW_BYTES;
    const rawMaxInlineTotal =
      options.maxInlineAssetTotalBytes ?? DEFAULT_MAX_INLINE_ASSET_TOTAL_BYTES;
    this.maxInlineAssetTotalBytes =
      Number.isFinite(rawMaxInlineTotal) && rawMaxInlineTotal >= 1
        ? Math.floor(rawMaxInlineTotal)
        : DEFAULT_MAX_INLINE_ASSET_TOTAL_BYTES;
    const env = options.env ?? process.env;
    this.maxSessions = parseMaxSessions(options.maxSessions, env);
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.downstreamTimeoutMs =
      options.downstreamTimeoutMs ?? DEFAULT_DOWNSTREAM_TIMEOUT_MS;
    this.shutdownNegotiationTimeoutMs =
      options.shutdownNegotiationTimeoutMs ??
      DEFAULT_SHUTDOWN_NEGOTIATION_TIMEOUT_MS;
    this.graceMs = options.graceMs ?? DEFAULT_CLOSE_GRACE_MS;
    this.idleTimeoutMs = parseIdleTimeoutMs(options.idleTimeoutMs, env);
    const rawViewportTtl = options.viewportIdleTtlMs;
    this.defaultViewportIdleTtlMs =
      rawViewportTtl !== undefined &&
      Number.isSafeInteger(rawViewportTtl) &&
      rawViewportTtl >= 0
        ? rawViewportTtl
        : DEFAULT_VIEWPORT_IDLE_TTL_MS;
    const rawLaunchGrace = options.launchAttachGraceMs;
    this.launchAttachGraceMs =
      rawLaunchGrace !== undefined &&
      Number.isSafeInteger(rawLaunchGrace) &&
      rawLaunchGrace >= 0
        ? rawLaunchGrace
        : DEFAULT_LAUNCH_ATTACH_GRACE_MS;
    this.getSessionPolicyConfigFn = options.getSessionPolicyConfig;
    this.nowFn = options.now ?? (() => Date.now());
    this.memorySamplerOpt = options.memorySampler;
    this.isConfiguredConsoleAppFn = options.isConfiguredConsoleApp;
    this.enableBackgroundTimers =
      options.enableBackgroundTimers ??
      options.memoryMonitor ??
      env.VITEST !== "true";
    this.runHost = options.runHost;
    this.resolveTarget = options.resolveTarget ?? resolveLocalPathIfPresent;
    this.startManagedAppFn = options.startManagedApp;
    this.createDownstreamClientFn =
      options.createDownstreamClient ?? defaultCreateDownstreamClient;
    this.createDownstreamClientFromChannelFn =
      options.createDownstreamClientFromChannel ??
      defaultCreateDownstreamClientFromChannel;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.killProcessTreeFn = options.killProcessTree ?? killProcessTreeAsync;
    this.onDiagnostic = options.onDiagnostic ?? (() => {});
    this.getDaemonPortFn = options.getDaemonPort;
    this.openBrowserUrlFn = options.openBrowserUrl;
    this.getMaxEmbedsPerParentFn = options.getMaxEmbedsPerParent;
    this.hasExplicitMaxEmbedsPerParent =
      options.embedLimits?.maxEmbedsPerParent !== undefined;
    this.getConfiguredConsoleCidFn = options.getConfiguredConsoleCid;
    this.isRunEmbedCapableFn = options.isRunEmbedCapable;
    this.isRunPreviewCapableFn = options.isRunPreviewCapable;
    this.resolveScopedTarget = options.resolveScopedTarget;
    if (options.retainEmbedSave) this.retainEmbedSave = options.retainEmbedSave;
    if (options.beginEmbedSave) this.beginEmbedSave = options.beginEmbedSave;
    this.onSessionScopeReleased = options.onSessionScopeReleased;
    this.embedManager = new EmbedSessionManager(this, options.embedLimits);
    this.staticContentRegistry = new SessionStaticContentRegistry({
      onSessionGrantChanged: (sessionId) => {
        this.revokeViewGrants(sessionId);
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- host getters preserve live collaborator swaps (e.g. test harnesses)
    const self = this;
    this.persistenceService = new SessionPersistenceService({
      get stateDir() {
        return self.stateDir;
      },
      sessions: this.sessions,
      get maxPersistedTerminalSessions() {
        return self.maxPersistedTerminalSessions;
      },
      get maxPersistedSessionsBytes() {
        return self.maxPersistedSessionsBytes;
      },
      get getRunRecord() {
        return self.getRunRecord;
      },
      get getPendingDraftFn() {
        return self.getPendingDraftFn;
      },
      get isProcessAlive() {
        return self.isProcessAlive;
      },
      get onDiagnostic() {
        return self.onDiagnostic;
      },
      nowMs: () => this.nowMs(),
    });
    this.assetsService = new SessionAssetsAndViewsService({
      sessions: this.sessions,
      get runHost() {
        return self.runHost;
      },
      embedManager: this.embedManager,
      staticContentRegistry: this.staticContentRegistry,
      get downstreamTimeoutMs() {
        return self.downstreamTimeoutMs;
      },
      get maxInlineAssetViewBytes() {
        return self.maxInlineAssetViewBytes;
      },
      get maxInlineAssetTotalBytes() {
        return self.maxInlineAssetTotalBytes;
      },
      get getDaemonPortFn() {
        return self.getDaemonPortFn;
      },
      lookupSession: (id) => this.lookupSession(id),
      requireSession: (id) => this.requireSession(id),
      getPreferredViewUri: (id) => this.getPreferredViewUri(id),
      isSessionEmbedCapable: (id) => this.isSessionEmbedCapable(id),
      isRunPreviewCapable: (runId, appCid) =>
        this.isRunPreviewCapableFn?.(runId, appCid) === true,
      activateSession: (session) => this.activateSession(session),
      promoteEphemeralSession: (id) => {
        this.promoteEphemeralSession(id);
      },
      emitSessionState: (session) => {
        this.emitSessionState(session);
      },
      persist: () => this.persist(),
      nowMs: () => this.nowMs(),
      touchSessionViewport: (id, viewportId) => {
        this.touchSessionViewport(id, viewportId);
      },
      ensureDownstreamConnected: (session) =>
        this.launchService.ensureDownstreamConnected(session),
    });
    this.shutdownService = new SessionShutdownService({
      sessions: this.sessions,
      get runHost() {
        return self.runHost;
      },
      embedManager: this.embedManager,
      get shutdownNegotiationTimeoutMs() {
        return self.shutdownNegotiationTimeoutMs;
      },
      get graceMs() {
        return self.graceMs;
      },
      get idleTimeoutMs() {
        return self.idleTimeoutMs;
      },
      get isProcessAlive() {
        return self.isProcessAlive;
      },
      get killProcessTreeFn() {
        return self.killProcessTreeFn;
      },
      get onDiagnostic() {
        return self.onDiagnostic;
      },
      lookupSession: (id) => this.lookupSession(id),
      requireSession: (id) => this.requireSession(id),
      setStatus: (session, status, code, source, error, exit) => {
        this.setStatus(session, status, code, source, error, exit);
      },
      clearEphemeralGraceTimer: (session) => {
        this.clearEphemeralGraceTimer(session);
      },
      clearIdleTimer: (session) => {
        this.clearIdleTimer(session);
      },
      clearRetentionTimer: (session) => {
        this.pressureService.clearRetentionTimer(session);
      },
      stopBackgroundTimers: () => {
        this.pressureService.stopBackgroundTimers();
      },
      nowMs: () => this.nowMs(),
      getIdleTimeoutMs: () => this.pressureService.getIdleTimeoutMs(),
      isSessionEffectivelyForeground: (session, now) =>
        this.pressureService.isSessionEffectivelyForeground(session, now),
      scheduleIdleTimer: (session, overrideDelayMs) => {
        this.scheduleIdleTimer(session, overrideDelayMs);
      },
      releaseSessionScope: (session) => {
        this.releaseSessionScope(session);
      },
      revokeViewGrants: (id, embedId) => {
        this.revokeViewGrants(id, embedId);
      },
      sweepExpiredViewGrants: (nowMs) => this.sweepExpiredViewGrants(nowMs),
      drainPendingEmbedCleanups: () => this.drainPendingEmbedCleanups(),
      emitSessionState: (session) => {
        this.emitSessionState(session);
      },
      persist: () => this.persist(),
    });
    const shutdownServiceRef = () => this.shutdownService;
    this.launchService = new SessionLaunchService({
      sessions: this.sessions,
      get runHost() {
        return self.runHost;
      },
      get startupTimeoutMs() {
        return self.startupTimeoutMs;
      },
      get graceMs() {
        return self.graceMs;
      },
      get resolveTarget() {
        return self.resolveTarget;
      },
      get startManagedAppFn() {
        return self.startManagedAppFn;
      },
      get createDownstreamClientFn() {
        return self.createDownstreamClientFn;
      },
      get createDownstreamClientFromChannelFn() {
        return self.createDownstreamClientFromChannelFn;
      },
      get isProcessAlive() {
        return self.isProcessAlive;
      },
      get onDiagnostic() {
        return self.onDiagnostic;
      },
      get getDaemonPortFn() {
        return self.getDaemonPortFn;
      },
      get openBrowserUrlFn() {
        return self.openBrowserUrlFn;
      },
      get resolveScopedTarget() {
        return self.resolveScopedTarget;
      },
      get shuttingDown() {
        return shutdownServiceRef().isShuttingDown();
      },
      lookupSession: (id) => this.lookupSession(id),
      requireSession: (id) => this.requireSession(id),
      setStatus: (session, status, code, source, error, exit) => {
        this.setStatus(session, status, code, source, error, exit);
      },
      activateSession: (session) => this.activateSession(session),
      promoteEphemeralSession: (id) => {
        this.promoteEphemeralSession(id);
      },
      nowMs: () => this.nowMs(),
      isSessionEffectivelyForeground: (session, now) =>
        this.pressureService.isSessionEffectivelyForeground(session, now),
      scheduleIdleTimer: (session) => {
        this.scheduleIdleTimer(session);
      },
      acquireCapacitySlot: (opts) =>
        this.pressureService.acquireCapacitySlot(opts),
      createSessionRetentionHandler: (id) =>
        this.createSessionRetentionHandler(id),
      releaseSessionScope: (session) => {
        this.releaseSessionScope(session);
      },
      disconnectSession: (id, reason) => this.disconnectSession(id, reason),
      drainPendingEmbedCleanups: () => this.drainPendingEmbedCleanups(),
      emitSessionState: (session) => {
        this.emitSessionState(session);
      },
      persist: () => this.persist(),
      toSummary: (session) => this.toSummary(session),
      modelVisibleTools: (session) => this.modelVisibleTools(session),
      getSessionBrowserHostPath: (id) => this.getSessionBrowserHostPath(id),
      revokeViewGrants: (id) => {
        this.revokeViewGrants(id);
      },
      ensureAppAssetsBundleResolved: (session) =>
        this.assetsService.ensureAppAssetsBundleResolved(session),
      createEmbedChannel: (id) => this.createEmbedChannel(id),
      createStaticContentChannel: (id, runId) =>
        this.createStaticContentChannel(id, runId),
      applyManagedAppExit: (session, exit) => {
        this.shutdownService.applyManagedAppExit(session, exit);
      },
    });
    this.pressureService = new SessionPressureService({
      sessions: this.sessions,
      get maxSessions() {
        return self.maxSessions;
      },
      get idleTimeoutMs() {
        return self.idleTimeoutMs;
      },
      get defaultViewportIdleTtlMs() {
        return self.defaultViewportIdleTtlMs;
      },
      get launchAttachGraceMs() {
        return self.launchAttachGraceMs;
      },
      get getSessionPolicyConfigFn() {
        return self.getSessionPolicyConfigFn;
      },
      get memorySampler() {
        return self.memorySamplerOpt;
      },
      get nowFn() {
        return self.nowFn;
      },
      get isConfiguredConsoleAppFn() {
        return self.isConfiguredConsoleAppFn;
      },
      get enableBackgroundTimers() {
        return self.enableBackgroundTimers;
      },
      get onDiagnostic() {
        return self.onDiagnostic;
      },
      getConfiguredConsoleCid: () => this.getConfiguredConsoleCid(),
      isShuttingDown: () => this.isShuttingDown(),
      lookupSession: (id) => this.lookupSession(id),
      requireSession: (id) => this.requireSession(id),
      clearIdleTimer: (session) => {
        this.clearIdleTimer(session);
      },
      clearEphemeralGraceTimer: (session) => {
        this.clearEphemeralGraceTimer(session);
      },
      scheduleIdleTimer: (session, overrideDelayMs) => {
        this.scheduleIdleTimer(session, overrideDelayMs);
      },
      maybeTransitionToDetached: (session, now, forceResetIdleTimer) =>
        this.maybeTransitionToDetached(session, now, forceResetIdleTimer),
      requestGracefulShutdown: (id, opts) =>
        this.requestGracefulShutdown(id, opts),
      killSessionInternal: (session, opts) =>
        this.shutdownService.killSessionInternal(session, opts),
      emitSessionState: (session) => {
        this.emitSessionState(session);
      },
      persist: () => this.persist(),
    });
  }
}
