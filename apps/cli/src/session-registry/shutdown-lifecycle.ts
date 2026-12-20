import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  type ShutdownRequestReason,
} from "@ipab/app-protocol";
import type { EmbedSessionManager } from "../daemon-embed-session.js";
import { HostError } from "../host-error.js";
import {
  waitForProcessExit,
  type KillProcessTreeResult,
} from "../process-kill.js";
import {
  clampShutdownGraceMs,
  classifyLegacyUnhandledShutdown,
  describeShutdownTimeoutPhase,
  raceWithTimeout,
} from "../shutdown-negotiation.js";
import {
  beginShutdownSpan,
  endShutdownSpan,
  recordShutdownTrace,
} from "../shutdown-trace.js";
import {
  SessionRegistryError,
  canonicalizeSwarmTarget,
  effectiveManagedExitCode,
  formatError,
  isCleanCancelledManagedExit,
  isCleanManagedExit,
  isExternalInterruption,
  isGracefulManagedExit,
  isSessionTerminal,
  type DaemonShutdownRejectedSession,
  type DaemonShutdownResult,
  type GracefulShutdownOptions,
  type InternalSession,
  type ManagedDaemonAppExit,
  type ManagedDaemonAppProcessExit,
  type SessionCloseResult,
  type SessionKillResult,
  type SessionRunHost,
  type SessionShutdownAckInput,
  type SessionStatus,
  type SessionStatusReason,
  type VerifiedSessionCloseResult,
} from "./types.js";

export interface SessionShutdownHost {
  readonly sessions: Map<string, InternalSession>;
  readonly runHost: SessionRunHost | undefined;
  readonly embedManager: EmbedSessionManager;
  readonly shutdownNegotiationTimeoutMs: number;
  readonly graceMs: number;
  readonly idleTimeoutMs: number;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly killProcessTreeFn: (
    pid: number,
    child?: Pick<ChildProcess, "kill">,
  ) => KillProcessTreeResult | Promise<KillProcessTreeResult>;
  readonly onDiagnostic: (text: string) => void;
  lookupSession(idOrRunId: string): InternalSession | undefined;
  requireSession(id: string): InternalSession;
  setStatus(
    session: InternalSession,
    status: SessionStatus,
    code: SessionStatusReason["code"],
    source: SessionStatusReason["source"],
    error?: string | null,
    exit?: { code: number | null; signal: string | null },
  ): void;
  clearEphemeralGraceTimer(session: InternalSession): void;
  clearIdleTimer(session: InternalSession): void;
  clearRetentionTimer(session: InternalSession): void;
  stopBackgroundTimers(): void;
  nowMs(): number;
  getIdleTimeoutMs(): number;
  isSessionEffectivelyForeground(
    session: InternalSession,
    now?: number,
  ): boolean;
  scheduleIdleTimer(session: InternalSession, overrideDelayMs?: number): void;
  releaseSessionScope(session: InternalSession): void;
  revokeViewGrants(sessionId: string, embedId?: string): void;
  sweepExpiredViewGrants(nowMs?: number): number;
  drainPendingEmbedCleanups(): Promise<void>;
  emitSessionState(session: InternalSession): void;
  persist(): Promise<void>;
}

interface GracefulShutdownBranchContext {
  readonly session: InternalSession;
  readonly options: GracefulShutdownOptions;
  readonly reason: ShutdownRequestReason;
  readonly requestId: string;
  readonly requestedAt: string;
  readonly negotiationTimeoutMs: number;
  readonly exitGraceMs: number;
  readonly frameGraceMs: number;
  readonly alreadyInPhase2Closing: boolean;
  readonly capturedClosingNegotiationMeta: InternalSession["closingNegotiationMeta"];
  readonly controller: AbortController;
  readonly restoreRunningStatus: () => Promise<void>;
  readonly teardownEmbedsAndDownstream: () => Promise<void>;
  readonly makeAbortPromise: () => Promise<{ readonly kind: "aborted" }>;
  readonly finalizeDaemonExit: (
    exit: ManagedDaemonAppExit,
    meta: {
      readonly decision: "accepted" | "unhandled" | "no_response";
      readonly appReason: string | null;
      readonly appCode: string | null;
      readonly usedLegacyFallback: boolean;
    },
  ) => Promise<SessionCloseResult>;
}

export class SessionShutdownService {
  private shuttingDown = false;
  private shutdownCompleted = false;
  private inFlightShutdown: Promise<DaemonShutdownResult> | undefined;

  constructor(private readonly ctx: SessionShutdownHost) {}

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  private mapShutdownReasonToStatusCode(
    reason: ShutdownRequestReason,
  ): SessionStatusReason["code"] {
    if (reason === "idle_timeout") return "idle_timeout";
    if (reason === "daemon_shutdown") return "daemon_shutdown";
    if (reason === "embed_parent_cleanup") return "embed_parent_cleanup";
    if (reason === "resource_pressure") return "resource_pressure";
    if (reason === "host_cancel") return "user_cancelled";
    return "completed";
  }

  applyManagedAppExit(
    session: InternalSession,
    exit: ManagedDaemonAppExit,
    options?: { readonly closeReason?: ShutdownRequestReason },
  ): void {
    if (isSessionTerminal(session.status)) return;
    session.unsubChannelClose?.();
    session.unsubChannelClose = undefined;
    session.channelEndpoint = undefined;
    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    void client?.close().catch(() => {});
    session.managedApp = undefined;
    session.exitCode = exit.exitCode;

    if (session.pendingKillReasonCode !== null) {
      const killCode = session.pendingKillReasonCode;
      const killError =
        session.pendingKillError ??
        (killCode === "resource_pressure_killed"
          ? "Session was force-killed due to resource pressure."
          : "Killed by user.");
      this.ctx.setStatus(
        session,
        "interrupted",
        killCode,
        "daemon",
        killError,
        {
          code: exit.code,
          signal: exit.signal ?? "SIGKILL",
        },
      );
      session.saved = false;
      session.outputCid = null;
    } else if (isGracefulManagedExit(exit)) {
      const closeReason = options?.closeReason;
      const reasonCode: SessionStatusReason["code"] = closeReason
        ? this.mapShutdownReasonToStatusCode(closeReason)
        : session.reason?.code === "idle_timeout" ||
            session.reason?.code === "daemon_shutdown" ||
            session.reason?.code === "embed_parent_cleanup" ||
            session.reason?.code === "resource_pressure"
          ? session.reason.code
          : "completed";
      const source: SessionStatusReason["source"] =
        reasonCode === "completed" ? "app_exit" : "daemon";
      this.ctx.setStatus(session, "finished", reasonCode, source, null, exit);
      const finalOutputCid = exit.outputCid ?? session.outputCid ?? null;
      session.outputCid = finalOutputCid;
      session.saved = Boolean(
        finalOutputCid &&
        session.bundleCid &&
        finalOutputCid !== session.bundleCid,
      );
      session.dirty = false;
    } else if (exit.cancelled) {
      if (isCleanCancelledManagedExit(exit)) {
        const closeReason = options?.closeReason;
        const reasonCode: SessionStatusReason["code"] = closeReason
          ? this.mapShutdownReasonToStatusCode(closeReason)
          : "user_cancelled";
        const source: SessionStatusReason["source"] = closeReason
          ? "daemon"
          : "app_exit";
        this.ctx.setStatus(session, "finished", reasonCode, source, null, {
          code: 0,
          signal: null,
        });
      } else {
        this.ctx.setStatus(
          session,
          "interrupted",
          "user_cancelled",
          "app_exit",
          exit.error ?? "Session cancelled.",
          exit,
        );
      }
      session.saved = false;
      session.outputCid = null;
    } else if (isExternalInterruption(exit.code, exit.signal)) {
      this.ctx.setStatus(
        session,
        "interrupted",
        "external_interrupt",
        "app_exit",
        exit.error ??
          `App was interrupted (code=${String(exit.code)}, signal=${String(exit.signal)}).`,
        exit,
      );
      session.saved = false;
      session.outputCid = null;
    } else {
      this.ctx.setStatus(
        session,
        "crashed",
        exit.code === 0 ? "app_error" : "app_exit_nonzero",
        "app_exit",
        exit.error ??
          `App process exited unexpectedly (code=${String(effectiveManagedExitCode(exit))}, signal=${String(exit.signal)}).`,
        { code: effectiveManagedExitCode(exit), signal: exit.signal },
      );
      session.saved = false;
      session.outputCid = null;
    }

    session.exitCode =
      session.pendingKillReasonCode === null &&
      isCleanCancelledManagedExit(exit)
        ? 0
        : exit.exitCode;
    session.updatedAt = new Date(this.ctx.nowMs()).toISOString();
    void this.ctx.persist();
    this.ctx.emitSessionState(session);
  }

  async publishSessionOutputIfRequested(
    session: InternalSession,
    publishTarget: string | undefined,
  ): Promise<{ readonly target: string; readonly cid: string } | null> {
    if (
      !publishTarget ||
      !session.outputCid ||
      !this.ctx.runHost?.publishOutput
    ) {
      return null;
    }
    const outputCid = session.outputCid;
    const canonicalSession = canonicalizeSwarmTarget(
      session.target,
      session.swarm,
    );
    const effectiveSwarm =
      canonicalSession?.swarm ?? session.swarm ?? undefined;
    const canonicalPublish = canonicalizeSwarmTarget(
      publishTarget,
      effectiveSwarm,
    );
    const sameTargetExpect =
      session.bundleCid &&
      canonicalSession !== null &&
      canonicalPublish !== null &&
      canonicalSession.path === canonicalPublish.path &&
      canonicalSession.swarm === canonicalPublish.swarm
        ? { expectCid: session.bundleCid }
        : undefined;
    const published = await this.ctx.runHost.publishOutput(
      publishTarget,
      outputCid,
      effectiveSwarm,
      sameTargetExpect,
    );
    session.published = published;
    session.updatedAt = new Date().toISOString();
    await this.ctx.persist();
    this.ctx.emitSessionState(session);
    return published;
  }

  /**
   * Unified 4-outcome OS-style graceful shutdown engine shared by all 7 close entrypoints.
   * Never silently escalates to Force Kill (SIGKILL) and never calls App business tools.
   */
  async requestGracefulShutdown(
    sessionId: string,
    options: GracefulShutdownOptions = {},
  ): Promise<SessionCloseResult> {
    const session = this.ctx.requireSession(sessionId);
    const isUserClose = (options.reason ?? "user_close") === "user_close";
    if (isUserClose) {
      session.lifecycleEpoch += 1;
      session.lastUserCloseEpoch = session.lifecycleEpoch;
      session.userCloseInFlightCount += 1;
      session.userCloseRequested = true;
    }
    const releaseUserCloseFlag = () => {
      if (!isUserClose) return;
      session.userCloseInFlightCount = Math.max(
        0,
        session.userCloseInFlightCount - 1,
      );
      if (session.userCloseInFlightCount === 0) {
        session.userCloseRequested = false;
      }
    };

    try {
      return await this.requestGracefulShutdownCore(session, options);
    } finally {
      releaseUserCloseFlag();
    }
  }

  private async requestGracefulShutdownCore(
    session: InternalSession,
    options: GracefulShutdownOptions = {},
  ): Promise<SessionCloseResult> {
    if (session.status === "finished") {
      return {
        sessionId: session.sessionId,
        status: "finished",
        saved: session.saved ?? false,
        outputCid: session.outputCid ?? null,
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: session.exitCode ?? 0,
          signal: null,
        },
        ...(session.published !== undefined
          ? { published: session.published }
          : {}),
      };
    }

    // Single-flight deduplication: concurrent callers share the exact same negotiation.
    if (session.closingPromise) {
      return session.closingPromise;
    }

    if (session.status === "disconnected") {
      throw new SessionRegistryError(
        "SESSION_DISCONNECTED",
        "Session control is disconnected; inspect its process before closing or cleaning up.",
      );
    }

    if (session.status === "crashed" || session.status === "interrupted") {
      if (session.pid !== null && this.ctx.isProcessAlive(session.pid)) {
        throw new SessionRegistryError(
          "SESSION_PROCESS_ALIVE",
          "Session PID still appears alive without verified control; refusing cleanup.",
        );
      }
      this.ctx.clearIdleTimer(session);
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
      session.status = "finished";
      session.error = null;
      session.endedAt ??= new Date().toISOString();
      session.exitCode = session.exitCode ?? 0;
      session.saved = false;
      session.outputCid = null;
      session.updatedAt = new Date().toISOString();
      this.ctx.releaseSessionScope(session);
      await this.ctx.persist();
      this.ctx.emitSessionState(session);
      return {
        sessionId: session.sessionId,
        status: "finished",
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: session.exitCode,
          signal: null,
        },
      };
    }

    if (!session.supportsOpenSave && options.publishTarget !== undefined) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Session "${session.sessionId}" does not support Open publish semantics (requires open mode or open-v1 lifecycle).`,
        {
          sessionId: session.sessionId,
          mode: session.mode,
          supportsOpenSave: false,
        },
        2,
      );
    }

    const reason: ShutdownRequestReason = options.reason ?? "user_close";
    const negotiationTimeoutMs = Math.max(
      10,
      Math.min(
        IPAB_SHUTDOWN_GRACE_MAX_MS,
        Math.trunc(
          options.negotiationTimeoutMs ?? this.ctx.shutdownNegotiationTimeoutMs,
        ),
      ),
    );
    const exitGraceMs = Math.max(
      10,
      Math.min(
        IPAB_SHUTDOWN_GRACE_MAX_MS,
        Math.trunc(options.exitGraceMs ?? this.ctx.graceMs),
      ),
    );
    const frameGraceMs = clampShutdownGraceMs(negotiationTimeoutMs);

    // Startup guard: wait for launchDaemonSession startupPromise (including downstream + asset setup)
    // before negotiating so booting apps are never raced or misclassified.
    if (session.status === "starting") {
      const startup = session.startupPromise;
      if (!startup) {
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "rejected",
            decision: "no_response",
            appReason:
              "应用尚在启动初始化阶段，暂未就绪协商退出；请稍后重试关闭或显式执行「强制终止」。",
            appCode: "APP_STARTING",
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        };
      }
      const startWait = await raceWithTimeout(startup, negotiationTimeoutMs);

      const statusAfterStartup: SessionStatus = (
        session as { status: SessionStatus }
      ).status;
      if (
        startWait.timedOut ||
        statusAfterStartup === "starting" ||
        !this.ctx.sessions.has(session.sessionId)
      ) {
        return {
          sessionId: session.sessionId,
          status: statusAfterStartup,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "rejected",
            decision: "no_response",
            appReason:
              "应用尚在启动初始化阶段，暂未就绪协商退出；请稍后重试关闭或显式执行「强制终止」。",
            appCode: "APP_STARTING",
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        };
      }
      if (isSessionTerminal(statusAfterStartup)) {
        const settled = session.settledExit;
        const graceful =
          session.pendingKillReasonCode === null &&
          statusAfterStartup === "finished" &&
          (!settled || isCleanManagedExit(settled));
        const published = graceful
          ? await this.publishSessionOutputIfRequested(
              session,
              options.publishTarget,
            )
          : null;
        return {
          sessionId: session.sessionId,
          status: statusAfterStartup,
          saved: session.saved ?? false,
          outputCid: session.outputCid ?? null,
          negotiation: {
            outcome: graceful ? "exited_gracefully" : "exited_abnormally",
            decision: graceful ? "accepted" : "no_response",
            appReason: null,
            appCode: null,
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: settled
              ? effectiveManagedExitCode(settled)
              : session.exitCode,
            signal: settled?.signal ?? session.reason?.signal ?? null,
          },
          ...(published ? { published } : {}),
        };
      }
      const closingAfterStartup = (
        session as { closingPromise?: Promise<SessionCloseResult> }
      ).closingPromise;
      if (closingAfterStartup) {
        return closingAfterStartup;
      }
    }

    // CLI-origin capability guard: NEVER write pendingCloseRequest for legacy CLI without shutdown-negotiation.
    if (
      session.origin === "cli" &&
      !session.cliCapabilities.has(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY)
    ) {
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "rejected",
          decision: "unhandled",
          appReason:
            "该会话由旧版 CLI 启动，不支持安全协商退出；请在对应终端中手动关闭，或显式执行「强制终止」。",
          appCode: "LEGACY_CLI_UNSUPPORTED",
          timeoutPhase: null,
          usedLegacyFallback: true,
          exitCode: null,
          signal: null,
        },
      };
    }

    const alreadyInPhase2Closing = session.status === "closing";
    const capturedClosingNegotiationMeta = session.closingNegotiationMeta;
    const requestId = randomUUID();
    const requestedAt = new Date().toISOString();
    const controller = new AbortController();

    this.ctx.clearIdleTimer(session);
    this.ctx.clearEphemeralGraceTimer(session);
    session.detachedAt = null;
    session.status = "closing";
    if (!alreadyInPhase2Closing || !session.reason) {
      session.reason = {
        code: this.mapShutdownReasonToStatusCode(reason),
        source: "daemon",
        observedAt: requestedAt,
      };
    }
    session.updatedAt = requestedAt;
    session.activeShutdownController = controller;
    session.activeShutdownRequestId = requestId;

    const restoreRunningStatus = async (): Promise<void> => {
      if (
        isSessionTerminal(session.status) ||
        session.pendingKillReasonCode !== null
      ) {
        return;
      }
      const nowMs = this.ctx.nowMs();
      const nextStatus: SessionStatus = this.ctx.isSessionEffectivelyForeground(
        session,
        nowMs,
      )
        ? "active"
        : "detached";
      session.status = nextStatus;
      delete session.reason;
      session.updatedAt = new Date(nowMs).toISOString();
      if (nextStatus === "detached") {
        session.detachedAt = nowMs;
        if (reason === "idle_timeout") {
          session.lastActivityAt = nowMs;
          // Back off by at least full idleTimeoutMs (>= 60s) to avoid tight retry loops.
          this.ctx.scheduleIdleTimer(
            session,
            Math.max(this.ctx.getIdleTimeoutMs(), 60_000),
          );
        } else {
          this.ctx.scheduleIdleTimer(session);
        }
      }
      await this.ctx.persist();
      this.ctx.emitSessionState(session);
    };

    const teardownEmbedsAndDownstream = async (): Promise<void> => {
      if (session.embeddedViewports.size > 0) {
        this.ctx.embedManager.revokeAllForChild(session.sessionId, "closing");
      }
      this.ctx.revokeViewGrants(session.sessionId);
      await this.ctx.embedManager.detachAllForParent(session.sessionId, {
        graceMs: 0,
        dirtyPolicy: "negotiate-close",
      });
      session.unsubChannelClose?.();
      session.unsubChannelClose = undefined;
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
    };

    const makeAbortPromise = (): Promise<{ readonly kind: "aborted" }> =>
      new Promise((resolve) => {
        if (controller.signal.aborted) {
          resolve({ kind: "aborted" });
          return;
        }
        controller.signal.addEventListener(
          "abort",
          () => {
            resolve({ kind: "aborted" });
          },
          { once: true },
        );
      });

    const finalizeDaemonExit = async (
      exit: ManagedDaemonAppExit,
      meta: {
        readonly decision: "accepted" | "unhandled" | "no_response";
        readonly appReason: string | null;
        readonly appCode: string | null;
        readonly usedLegacyFallback: boolean;
      },
    ): Promise<SessionCloseResult> => {
      session.settledExit = exit;
      this.applyManagedAppExit(session, exit, { closeReason: reason });
      const graceful =
        session.pendingKillReasonCode === null && isCleanManagedExit(exit);
      const published = graceful
        ? await this.publishSessionOutputIfRequested(
            session,
            options.publishTarget,
          )
        : null;
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: session.saved ?? false,
        outputCid: session.outputCid ?? null,
        negotiation: {
          outcome: graceful ? "exited_gracefully" : "exited_abnormally",
          decision: meta.decision,
          appReason: meta.appReason,
          appCode: meta.appCode,
          timeoutPhase: null,
          usedLegacyFallback: meta.usedLegacyFallback,
          exitCode: graceful ? 0 : effectiveManagedExitCode(exit),
          signal: exit.signal,
        },
        ...(published ? { published } : {}),
      };
    };

    const closeTask = (async (): Promise<SessionCloseResult> => {
      try {
        // Persist "closing" without tearing down Embeds or downstream channels before acceptance.
        const tPersist = beginShutdownSpan();
        await this.ctx.persist();
        endShutdownSpan(tPersist, {
          sessionId: session.sessionId,
          requestId,
          operation: "shutdown",
          phase: "persist_closing",
          detail: reason,
        });
        this.ctx.emitSessionState(session);

        const branchCtx: GracefulShutdownBranchContext = {
          session,
          options,
          reason,
          requestId,
          requestedAt,
          negotiationTimeoutMs,
          exitGraceMs,
          frameGraceMs,
          alreadyInPhase2Closing,
          capturedClosingNegotiationMeta,
          controller,
          restoreRunningStatus,
          teardownEmbedsAndDownstream,
          makeAbortPromise,
          finalizeDaemonExit,
        };
        if (session.origin === "daemon") {
          return await this.negotiateDaemonOriginShutdown(branchCtx);
        }
        return await this.negotiateCliOriginShutdown(branchCtx);
      } finally {
        // Atomically clear closingPromise and immediately hand off any late settledExit to prevent stuck "closing".
        session.closingPromise = undefined;
        session.activeShutdownController = undefined;
        session.activeShutdownRequestId = undefined;
        if (session.settledExit && !isSessionTerminal(session.status)) {
          this.applyManagedAppExit(session, session.settledExit, {
            closeReason: reason,
          });
        }
      }
    })();

    session.closingPromise = closeTask;
    return closeTask;
  }

  private async negotiateDaemonOriginShutdown(
    ctx: GracefulShutdownBranchContext,
  ): Promise<SessionCloseResult> {
    const {
      session,
      reason,
      requestId,
      requestedAt,
      negotiationTimeoutMs,
      exitGraceMs,
      frameGraceMs,
      alreadyInPhase2Closing,
      capturedClosingNegotiationMeta,
      controller,
      restoreRunningStatus,
      teardownEmbedsAndDownstream,
      makeAbortPromise,
      finalizeDaemonExit,
    } = ctx;

    const getSettledExit = (): ManagedDaemonAppExit | undefined =>
      session.settledExit;
    const getSettledProcessExit = (): ManagedDaemonAppProcessExit | undefined =>
      session.settledProcessExit;
    const getPendingKillReasonCode = () => session.pendingKillReasonCode;
    const app = session.managedApp;
    const existingPhase2Meta = capturedClosingNegotiationMeta ??
      session.closingNegotiationMeta ?? {
        decision: "accepted" as const,
        appReason: null,
        appCode: null,
        usedLegacyFallback: false,
      };
    const alreadySettled = getSettledExit();
    if (alreadySettled) {
      return finalizeDaemonExit(
        alreadySettled,
        alreadyInPhase2Closing
          ? existingPhase2Meta
          : {
              decision: "accepted",
              appReason: null,
              appCode: null,
              usedLegacyFallback: false,
            },
      );
    }
    if (getPendingKillReasonCode() !== null) {
      const latestExit = getSettledExit();
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "exited_abnormally",
          decision: alreadyInPhase2Closing
            ? existingPhase2Meta.decision
            : "no_response",
          appReason:
            session.pendingKillError ??
            "Shutdown preempted by explicit Force Kill.",
          appCode:
            getPendingKillReasonCode() === "resource_pressure_killed"
              ? "RESOURCE_PRESSURE_KILLED"
              : "KILLED_BY_USER",
          timeoutPhase: null,
          usedLegacyFallback: alreadyInPhase2Closing
            ? existingPhase2Meta.usedLegacyFallback
            : false,
          exitCode: latestExit ? effectiveManagedExitCode(latestExit) : null,
          signal:
            latestExit?.signal ??
            (session.status === "interrupted" ? "SIGKILL" : null),
        },
      };
    }
    if (!app) {
      if (alreadyInPhase2Closing) {
        const procExit = getSettledProcessExit();
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "timed_out",
            decision: existingPhase2Meta.decision,
            appReason: procExit
              ? "应用进程已退出，但宿主仍在完成运行收尾（日志、存储与历史落盘）；无需强制终止，请稍后查询状态或重试关闭。"
              : existingPhase2Meta.appReason,
            appCode: procExit
              ? "RUN_FINALIZATION_TIMEOUT"
              : existingPhase2Meta.appCode,
            timeoutPhase: procExit ? "run_finalization" : "process_exit",
            usedLegacyFallback: existingPhase2Meta.usedLegacyFallback,
            exitCode: procExit ? procExit.code : null,
            signal: procExit ? procExit.signal : null,
          },
        };
      }
      await restoreRunningStatus();
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "timed_out",
          decision: "no_response",
          appReason:
            "Managed process handle unavailable; cannot negotiate shutdown.",
          appCode: "NO_MANAGED_APP",
          timeoutPhase: "negotiation_response",
          usedLegacyFallback: false,
          exitCode: null,
          signal: null,
        },
      };
    }

    let decision: "accepted" | "rejected" | "unhandled" | "no_response" =
      alreadyInPhase2Closing ? existingPhase2Meta.decision : "unhandled";
    let appReason: string | null = alreadyInPhase2Closing
      ? existingPhase2Meta.appReason
      : null;
    let appCode: string | null = alreadyInPhase2Closing
      ? existingPhase2Meta.appCode
      : null;
    let usedLegacyFallback = alreadyInPhase2Closing
      ? existingPhase2Meta.usedLegacyFallback
      : false;

    if (!alreadyInPhase2Closing) {
      // Phase 1: Send ShutdownRequestFrame and race response vs proactive exit vs timeout vs kill preemption.
      if (typeof app.requestShutdown === "function") {
        let p1Timer: NodeJS.Timeout | undefined;
        const tP1 = beginShutdownSpan();
        recordShutdownTrace({
          sessionId: session.sessionId,
          requestId,
          operation: "shutdown",
          phase: "p1_dispatch",
          detail: `budget=${String(negotiationTimeoutMs)}ms,exit=${String(exitGraceMs)}ms`,
        });
        const responsePromise = app
          .requestShutdown({
            requestId,
            reason,
            graceMs: frameGraceMs,
            requestedAt,
            signal: controller.signal,
          })
          .then(
            (frame) => ({ kind: "response" as const, frame }),
            () => ({ kind: "response" as const, frame: null }),
          );
        const exitPromise = app.exited.then((exit) => ({
          kind: "exit" as const,
          exit,
        }));
        const timeoutPromise = new Promise<{ readonly kind: "timeout" }>(
          (resolve) => {
            p1Timer = setTimeout(() => {
              resolve({ kind: "timeout" });
            }, negotiationTimeoutMs);
            p1Timer.unref();
          },
        );
        const p1 = await Promise.race([
          responsePromise,
          exitPromise,
          timeoutPromise,
          makeAbortPromise(),
        ]);
        if (p1Timer) clearTimeout(p1Timer);
        endShutdownSpan(tP1, {
          sessionId: session.sessionId,
          requestId,
          operation: "shutdown",
          phase: "p1_result",
          ok: p1.kind !== "timeout",
          detail:
            p1.kind === "response"
              ? `response:${p1.frame?.decision ?? "null"}`
              : p1.kind,
        });

        if (p1.kind === "aborted" || getPendingKillReasonCode() !== null) {
          const latestExit = getSettledExit();
          return {
            sessionId: session.sessionId,
            status: session.status,
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "exited_abnormally",
              decision: "no_response",
              appReason:
                session.pendingKillError ??
                "Shutdown preempted by explicit Force Kill.",
              appCode:
                getPendingKillReasonCode() === "resource_pressure_killed"
                  ? "RESOURCE_PRESSURE_KILLED"
                  : "KILLED_BY_USER",
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: latestExit
                ? effectiveManagedExitCode(latestExit)
                : null,
              signal:
                latestExit?.signal ??
                (session.status === "interrupted" ? "SIGKILL" : null),
            },
          };
        }

        if (p1.kind === "exit") {
          return finalizeDaemonExit(p1.exit, {
            decision: isCleanManagedExit(p1.exit) ? "accepted" : "no_response",
            appReason: null,
            appCode: null,
            usedLegacyFallback: false,
          });
        }

        if (p1.kind === "timeout") {
          app.cancelShutdown?.(requestId);
          const lateExit = getSettledExit();
          if (lateExit) {
            return finalizeDaemonExit(lateExit, {
              decision: isCleanManagedExit(lateExit)
                ? "accepted"
                : "no_response",
              appReason: null,
              appCode: null,
              usedLegacyFallback: false,
            });
          }
          await restoreRunningStatus();
          return {
            sessionId: session.sessionId,
            status: session.status,
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "timed_out",
              decision: "no_response",
              appReason:
                "应用未在协商宽限期内响应退出请求；宿主未自动升级为强制终止，进程可能仍在运行。",
              appCode: "NEGOTIATION_TIMEOUT",
              timeoutPhase: "negotiation_response",
              usedLegacyFallback: false,
              exitCode: null,
              signal: null,
            },
          };
        }

        // p1.kind === "response"
        if (p1.frame === null) {
          // IPC may have disconnected slightly before child "close" resolved app.exited.
          let settleTimer: NodeJS.Timeout | undefined;
          const settledNow = getSettledExit();
          const quickExit = await Promise.race([
            settledNow ? Promise.resolve(settledNow) : app.exited,
            new Promise<undefined>((resolve) => {
              settleTimer = setTimeout(() => {
                resolve(undefined);
              }, 50);
              settleTimer.unref();
            }),
          ]);
          if (settleTimer) clearTimeout(settleTimer);
          if (quickExit) {
            return finalizeDaemonExit(quickExit, {
              decision: isCleanManagedExit(quickExit)
                ? "accepted"
                : "no_response",
              appReason: null,
              appCode: null,
              usedLegacyFallback: false,
            });
          }
          await restoreRunningStatus();
          return {
            sessionId: session.sessionId,
            status: session.status,
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "timed_out",
              decision: "no_response",
              appReason: "未收到应用协商退出响应；宿主未自动强制终止。",
              appCode: "NO_SHUTDOWN_RESPONSE",
              timeoutPhase: "negotiation_response",
              usedLegacyFallback: false,
              exitCode: null,
              signal: null,
            },
          };
        }

        decision = p1.frame.decision;
        appReason = p1.frame.reason ?? null;
        appCode = p1.frame.code ?? null;
      } else {
        // Mock or legacy ManagedDaemonApp without requestShutdown: treat as unhandled.
        decision = "unhandled";
      }

      if (decision === "rejected") {
        await restoreRunningStatus();
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "rejected",
            decision: "rejected",
            appReason: appReason ?? "应用拒绝退出。",
            appCode,
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        };
      }

      if (decision === "unhandled") {
        usedLegacyFallback = true;
        const channelEndpoint = session.channelEndpoint;
        const legacy = classifyLegacyUnhandledShutdown({
          openSessionActivated: Boolean(app.hasActivatedOpenSession),
          hasMcpChannel: Boolean(channelEndpoint),
        });
        if (legacy.action === "reject") {
          await restoreRunningStatus();
          return {
            sessionId: session.sessionId,
            status: session.status,
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "rejected",
              decision: "unhandled",
              appReason: legacy.reason,
              appCode: legacy.code,
              timeoutPhase: null,
              usedLegacyFallback: true,
              exitCode: null,
              signal: null,
            },
          };
        }
        if (legacy.action === "close_channel") {
          await teardownEmbedsAndDownstream();
          session.channelEndpoint = undefined;
          if (typeof app.fallbackCloseChannel === "function") {
            await app.fallbackCloseChannel(legacy.closeReason).catch(() => {});
          } else if (channelEndpoint) {
            await channelEndpoint.close(legacy.closeReason).catch(() => {});
          }
        } else {
          // Category B: Non-MCP / exec / legacy Web App without ipab.mcp channel.
          // Never blindly send SIGTERM or SIGKILL on either Windows or POSIX.
          await restoreRunningStatus();
          return {
            sessionId: session.sessionId,
            status: session.status,
            saved: false,
            outputCid: null,
            negotiation: {
              outcome: "timed_out",
              decision: "unhandled",
              appReason: legacy.reason,
              appCode: legacy.daemonCode,
              timeoutPhase: "negotiation_response",
              usedLegacyFallback: true,
              exitCode: null,
              signal: null,
            },
          };
        }
      } else {
        // decision === "accepted": teardown embeds & downstream strictly AFTER acceptance.
        const tTd = beginShutdownSpan();
        await teardownEmbedsAndDownstream();
        endShutdownSpan(tTd, {
          sessionId: session.sessionId,
          requestId,
          operation: "shutdown",
          phase: "teardown_downstream",
          ok: true,
        });
      }
    }

    const phase2Decision: "accepted" | "unhandled" =
      decision === "unhandled" ? "unhandled" : "accepted";

    // Phase 2: Separate raw process termination (app.processExited) from host run finalization (app.exited).
    // NEVER Force Kill on timeout.
    const preP2Exit = getSettledExit();
    if (preP2Exit) {
      return finalizeDaemonExit(preP2Exit, {
        decision: phase2Decision,
        appReason,
        appCode,
        usedLegacyFallback,
      });
    }

    const buildAbortedResult = (): SessionCloseResult => {
      const latestExit = getSettledExit();
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "exited_abnormally",
          decision: phase2Decision,
          appReason,
          appCode,
          timeoutPhase: null,
          usedLegacyFallback,
          exitCode: latestExit ? effectiveManagedExitCode(latestExit) : null,
          signal:
            latestExit?.signal ??
            (session.status === "interrupted" ? "SIGKILL" : null),
        },
      };
    };

    const p2StartMs = this.ctx.nowMs();
    const tP2Mono = beginShutdownSpan();
    let observedProcessExit = getSettledProcessExit();

    if (!observedProcessExit) {
      let p2Timer: NodeJS.Timeout | undefined;
      recordShutdownTrace({
        sessionId: session.sessionId,
        requestId,
        operation: "shutdown",
        phase: "p2_wait_start",
        detail: `exitGraceMs=${String(exitGraceMs)}`,
      });
      const p2 = await Promise.race([
        app.exited.then((exit) => ({ kind: "exit" as const, exit })),
        app.processExited.then((processExit) => ({
          kind: "process_exit" as const,
          processExit,
        })),
        new Promise<{ readonly kind: "timeout" }>((resolve) => {
          p2Timer = setTimeout(() => {
            resolve({ kind: "timeout" });
          }, exitGraceMs);
          p2Timer.unref();
        }),
        makeAbortPromise(),
      ]);
      if (p2Timer) clearTimeout(p2Timer);
      endShutdownSpan(tP2Mono, {
        sessionId: session.sessionId,
        requestId,
        operation: "shutdown",
        phase: "p2_result",
        ok: p2.kind === "exit" || p2.kind === "process_exit",
        detail: p2.kind,
      });

      if (p2.kind === "aborted" || getPendingKillReasonCode() !== null) {
        return buildAbortedResult();
      }

      if (p2.kind === "exit") {
        return finalizeDaemonExit(p2.exit, {
          decision: phase2Decision,
          appReason,
          appCode,
          usedLegacyFallback,
        });
      }

      if (p2.kind === "process_exit") {
        observedProcessExit = p2.processExit;
        session.settledProcessExit = p2.processExit;
      } else {
        // Recheck both observations before and across persistence so a process
        // that exited at the timer boundary is never misclassified as live.
        const boundaryExit = getSettledExit();
        if (boundaryExit) {
          return finalizeDaemonExit(boundaryExit, {
            decision: phase2Decision,
            appReason,
            appCode,
            usedLegacyFallback,
          });
        }
        observedProcessExit = getSettledProcessExit();
        if (!observedProcessExit) {
          session.closingNegotiationMeta = {
            decision: phase2Decision,
            appReason,
            appCode,
            usedLegacyFallback,
          };
          session.updatedAt = new Date().toISOString();
          const tPersist = beginShutdownSpan();
          await this.ctx.persist();
          endShutdownSpan(tPersist, {
            sessionId: session.sessionId,
            requestId,
            operation: "shutdown",
            phase: "persist_timeout",
            detail: "process_exit",
          });
          const postPersistExit = getSettledExit();
          if (postPersistExit) {
            return finalizeDaemonExit(postPersistExit, {
              decision: phase2Decision,
              appReason,
              appCode,
              usedLegacyFallback,
            });
          }
          observedProcessExit = getSettledProcessExit();
          if (!observedProcessExit) {
            this.ctx.emitSessionState(session);
            return {
              sessionId: session.sessionId,
              status: session.status,
              saved: false,
              outputCid: null,
              negotiation: {
                outcome: "timed_out",
                decision: phase2Decision,
                appReason,
                appCode,
                timeoutPhase: "process_exit",
                usedLegacyFallback,
                exitCode: null,
                signal: null,
              },
            };
          }
        }
      }
    }

    // Child process has exited; await bounded single-flight run finalization (app.exited).
    const postProcExit = getSettledExit();
    if (postProcExit) {
      return finalizeDaemonExit(postProcExit, {
        decision: phase2Decision,
        appReason,
        appCode,
        usedLegacyFallback,
      });
    }

    const elapsedP2Ms = Math.max(0, this.ctx.nowMs() - p2StartMs);
    // User close gets one separate bounded finalization window capped at exitGraceMs;
    // daemon_shutdown / pressure / idle / embed cleanup strictly clip to remaining exitGraceMs.
    const finalizationGraceMs =
      reason === "user_close"
        ? exitGraceMs
        : Math.max(0, Math.trunc(exitGraceMs - elapsedP2Ms));

    if (finalizationGraceMs > 0) {
      let finTimer: NodeJS.Timeout | undefined;
      const tFinWait = beginShutdownSpan();
      recordShutdownTrace({
        sessionId: session.sessionId,
        requestId,
        operation: "shutdown",
        phase: "finalization_wait_start",
        detail: `budget=${String(finalizationGraceMs)}ms`,
      });
      const fin = await Promise.race([
        app.exited.then((exit) => ({ kind: "exit" as const, exit })),
        new Promise<{ readonly kind: "timeout" }>((resolve) => {
          finTimer = setTimeout(() => {
            resolve({ kind: "timeout" });
          }, finalizationGraceMs);
          finTimer.unref();
        }),
        makeAbortPromise(),
      ]);
      if (finTimer) clearTimeout(finTimer);
      endShutdownSpan(tFinWait, {
        sessionId: session.sessionId,
        requestId,
        operation: "shutdown",
        phase: "finalization_wait_result",
        ok: fin.kind === "exit",
        detail: fin.kind,
      });

      if (fin.kind === "aborted" || getPendingKillReasonCode() !== null) {
        return buildAbortedResult();
      }
      if (fin.kind === "exit") {
        return finalizeDaemonExit(fin.exit, {
          decision: phase2Decision,
          appReason,
          appCode,
          usedLegacyFallback,
        });
      }
    }

    const preFinPersistExit = getSettledExit();
    if (preFinPersistExit) {
      return finalizeDaemonExit(preFinPersistExit, {
        decision: phase2Decision,
        appReason,
        appCode,
        usedLegacyFallback,
      });
    }

    session.closingNegotiationMeta = {
      decision: phase2Decision,
      appReason,
      appCode,
      usedLegacyFallback,
    };
    session.updatedAt = new Date().toISOString();
    const tFinPersist = beginShutdownSpan();
    await this.ctx.persist();
    endShutdownSpan(tFinPersist, {
      sessionId: session.sessionId,
      requestId,
      operation: "shutdown",
      phase: "persist_timeout",
      detail: "run_finalization",
    });
    const postFinPersistExit = getSettledExit();
    if (postFinPersistExit) {
      return finalizeDaemonExit(postFinPersistExit, {
        decision: phase2Decision,
        appReason,
        appCode,
        usedLegacyFallback,
      });
    }
    this.ctx.emitSessionState(session);
    return {
      sessionId: session.sessionId,
      status: session.status,
      saved: false,
      outputCid: null,
      negotiation: {
        outcome: "timed_out",
        decision: phase2Decision,
        appReason:
          "应用进程已退出，但宿主仍在完成运行收尾（日志、存储与历史落盘）；无需强制终止，请稍后查询状态或重试关闭。",
        appCode: "RUN_FINALIZATION_TIMEOUT",
        timeoutPhase: "run_finalization",
        usedLegacyFallback,
        exitCode: observedProcessExit.code,
        signal: observedProcessExit.signal,
      },
    };
  }

  private async negotiateCliOriginShutdown(
    ctx: GracefulShutdownBranchContext,
  ): Promise<SessionCloseResult> {
    const {
      session,
      options,
      reason,
      requestId,
      requestedAt,
      negotiationTimeoutMs,
      exitGraceMs,
      frameGraceMs,
      alreadyInPhase2Closing,
      capturedClosingNegotiationMeta,
      controller,
      restoreRunningStatus,
      teardownEmbedsAndDownstream,
    } = ctx;
    // Branch B: CLI-origin with "shutdown-negotiation" capability.
    const buildCliTerminalResult = async (meta: {
      readonly decision: "accepted" | "unhandled" | "no_response";
      readonly appReason: string | null;
      readonly appCode: string | null;
      readonly usedLegacyFallback: boolean;
    }): Promise<SessionCloseResult> => {
      const outcome = session.cliUnregisterOutcome;
      const graceful =
        session.pendingKillReasonCode === null && session.status === "finished";
      const published = graceful
        ? await this.publishSessionOutputIfRequested(
            session,
            options.publishTarget,
          )
        : null;
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: session.saved ?? false,
        outputCid: session.outputCid ?? null,
        negotiation: {
          outcome: graceful ? "exited_gracefully" : "exited_abnormally",
          decision: meta.decision,
          appReason: meta.appReason,
          appCode: meta.appCode,
          timeoutPhase: null,
          usedLegacyFallback: meta.usedLegacyFallback,
          exitCode: outcome?.exitCode ?? session.exitCode,
          signal: outcome?.signal ?? session.reason?.signal ?? null,
        },
        ...(published ? { published } : {}),
      };
    };

    let cliPhase2Meta: {
      readonly decision: "accepted" | "unhandled";
      readonly appReason: string | null;
      readonly appCode: string | null;
      readonly usedLegacyFallback: boolean;
    };

    if (alreadyInPhase2Closing) {
      cliPhase2Meta = capturedClosingNegotiationMeta ??
        session.closingNegotiationMeta ?? {
          decision: "accepted",
          appReason: null,
          appCode: null,
          usedLegacyFallback: false,
        };
    } else {
      session.cliShutdownAck = undefined;
      session.cliUnregisterOutcome = undefined;
      session.pendingCancelRequestId = undefined;
      session.pendingCloseRequest = {
        requestId,
        reason,
        graceMs: frameGraceMs,
        requestedAt,
      };
      await this.ctx.persist();

      // CLI Phase 1: Wait for heartbeat shutdownAck or unregister.
      let cliP1Timer: NodeJS.Timeout | undefined;
      const cliP1 = await new Promise<
        | { readonly kind: "ack"; readonly ack: SessionShutdownAckInput }
        | { readonly kind: "terminal" }
        | { readonly kind: "timeout" }
        | { readonly kind: "aborted" }
      >((resolve) => {
        if (isSessionTerminal(session.status)) {
          resolve({ kind: "terminal" });
          return;
        }
        if (session.cliShutdownAck?.requestId === requestId) {
          resolve({ kind: "ack", ack: session.cliShutdownAck });
          return;
        }
        if (controller.signal.aborted) {
          resolve({ kind: "aborted" });
          return;
        }
        let done = false;
        const finish = (
          val:
            | {
                readonly kind: "ack";
                readonly ack: SessionShutdownAckInput;
              }
            | { readonly kind: "terminal" }
            | { readonly kind: "timeout" }
            | { readonly kind: "aborted" },
        ) => {
          if (done) return;
          done = true;
          if (cliP1Timer) clearTimeout(cliP1Timer);
          controller.signal.removeEventListener("abort", onAbort);
          resolve(val);
        };
        const onAbort = () => {
          finish({ kind: "aborted" });
        };
        controller.signal.addEventListener("abort", onAbort, {
          once: true,
        });
        session.cliAckWaiters.push((ack) => {
          if (ack.requestId === requestId) {
            finish({ kind: "ack", ack });
          }
        });
        session.cliCloseWaiters.push(() => {
          finish({ kind: "terminal" });
        });
        cliP1Timer = setTimeout(() => {
          finish({ kind: "timeout" });
        }, negotiationTimeoutMs);
        cliP1Timer.unref();
      });

      if (cliP1.kind === "aborted" || session.pendingKillReasonCode !== null) {
        session.pendingCloseRequest = undefined;
        session.pendingCancelRequestId = requestId;
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "exited_abnormally",
            decision: "no_response",
            appReason:
              session.pendingKillError ??
              "Shutdown preempted by explicit Force Kill.",
            appCode:
              session.pendingKillReasonCode === "resource_pressure_killed"
                ? "RESOURCE_PRESSURE_KILLED"
                : "KILLED_BY_USER",
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: session.exitCode,
            signal: session.reason?.signal ?? "SIGKILL",
          },
        };
      }

      if (cliP1.kind === "terminal") {
        session.pendingCloseRequest = undefined;
        return buildCliTerminalResult({
          decision: session.status === "finished" ? "accepted" : "no_response",
          appReason: null,
          appCode: null,
          usedLegacyFallback: false,
        });
      }

      if (cliP1.kind === "timeout") {
        session.pendingCloseRequest = undefined;
        session.pendingCancelRequestId = requestId;
        if (session.pid !== null && !this.ctx.isProcessAlive(session.pid)) {
          this.ctx.setStatus(
            session,
            "disconnected",
            "channel_disconnected",
            "daemon",
            "CLI process is no longer alive after shutdown negotiation timeout.",
          );
          await this.ctx.persist();
          this.ctx.emitSessionState(session);
        } else {
          await restoreRunningStatus();
        }
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "timed_out",
            decision: "no_response",
            appReason:
              "CLI 会话未在协商宽限期内响应退出请求；宿主未自动强制终止，请检查对应终端进程后重试或显式执行「强制终止」。",
            appCode: "CLI_NEGOTIATION_TIMEOUT",
            timeoutPhase: "negotiation_response",
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        };
      }

      const ack = cliP1.ack;
      session.pendingCloseRequest = undefined;
      if (ack.decision === "rejected") {
        const isLegacyFallbackRejection =
          ack.code === "LEGACY_APP_NO_SHUTDOWN_HANDLER";
        await restoreRunningStatus();
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "rejected",
            decision: "rejected",
            appReason: ack.reason ?? "应用拒绝退出。",
            appCode: ack.code ?? null,
            timeoutPhase: null,
            usedLegacyFallback: isLegacyFallbackRejection,
            exitCode: null,
            signal: null,
          },
        };
      }

      // Category B: CLI did not close the non-MCP child (no ipab.mcp channel) — restore running status immediately.
      if (
        ack.decision === "unhandled" &&
        ack.code === "LEGACY_NON_MCP_NO_CHANNEL"
      ) {
        await restoreRunningStatus();
        return {
          sessionId: session.sessionId,
          status: session.status,
          saved: false,
          outputCid: null,
          negotiation: {
            outcome: "timed_out",
            decision: "unhandled",
            appReason:
              ack.reason ??
              "该存量应用未注册协商退出处理器且无安全关闭通道，进程仍在运行；请手动结束或显式执行「强制终止」。",
            appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
            timeoutPhase: "negotiation_response",
            usedLegacyFallback: true,
            exitCode: null,
            signal: null,
          },
        };
      }

      // ack.decision === "accepted" or Category A2 "unhandled"
      if (ack.decision === "accepted") {
        await teardownEmbedsAndDownstream();
      }
      cliPhase2Meta = {
        decision: ack.decision,
        appReason: ack.reason ?? null,
        appCode: ack.code ?? null,
        usedLegacyFallback: ack.decision === "unhandled",
      };
    }

    // CLI Phase 2: Wait for unregister with authoritative exit evidence.
    if (!isSessionTerminal(session.status)) {
      let cliP2Timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        if (isSessionTerminal(session.status) || controller.signal.aborted) {
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          if (cliP2Timer) clearTimeout(cliP2Timer);
          controller.signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          finish();
        };
        controller.signal.addEventListener("abort", onAbort, {
          once: true,
        });
        session.cliCloseWaiters.push(finish);
        cliP2Timer = setTimeout(finish, exitGraceMs);
        cliP2Timer.unref();
      });
    }

    if (isSessionTerminal(session.status)) {
      return buildCliTerminalResult(cliPhase2Meta);
    }

    if (controller.signal.aborted || session.pendingKillReasonCode !== null) {
      return {
        sessionId: session.sessionId,
        status: session.status,
        saved: false,
        outputCid: null,
        negotiation: {
          outcome: "exited_abnormally",
          decision: cliPhase2Meta.decision,
          appReason: cliPhase2Meta.appReason,
          appCode: cliPhase2Meta.appCode,
          timeoutPhase: null,
          usedLegacyFallback: cliPhase2Meta.usedLegacyFallback,
          exitCode: session.cliUnregisterOutcome?.exitCode ?? session.exitCode,
          signal:
            session.cliUnregisterOutcome?.signal ??
            session.reason?.signal ??
            (session.status === "interrupted" ? "SIGKILL" : null),
        },
      };
    }

    session.closingNegotiationMeta = cliPhase2Meta;
    session.updatedAt = new Date().toISOString();
    await this.ctx.persist();
    this.ctx.emitSessionState(session);
    return {
      sessionId: session.sessionId,
      status: session.status,
      saved: false,
      outputCid: null,
      negotiation: {
        outcome: "timed_out",
        decision: cliPhase2Meta.decision,
        appReason: cliPhase2Meta.appReason,
        appCode: cliPhase2Meta.appCode,
        timeoutPhase: "process_exit",
        usedLegacyFallback: cliPhase2Meta.usedLegacyFallback,
        exitCode: null,
        signal: null,
      },
    };
  }

  async closeSession(params: {
    readonly sessionId: string;
    readonly save?: boolean;
    readonly publishTarget?: string;
    readonly reason?: ShutdownRequestReason;
  }): Promise<SessionCloseResult> {
    if (params.save === true) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        'The "save: true" close option is no longer supported; call the application\'s own save tool before closing, or omit "save" for graceful shutdown negotiation.',
        { sessionId: params.sessionId },
        2,
      );
    }
    return this.requestGracefulShutdown(params.sessionId, {
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
      ...(params.publishTarget !== undefined
        ? { publishTarget: params.publishTarget }
        : {}),
    });
  }

  /**
   * Verified close path for System Console controlled OS-level actions ("close" | "cleanup").
   * Never calls App business tools or silently escalates to Force Kill.
   */
  async closeSessionVerified(params: {
    readonly sessionId: string;
    readonly action: "close" | "cleanup";
    readonly waitTimeoutMs?: number;
  }): Promise<VerifiedSessionCloseResult> {
    const session = this.ctx.requireSession(params.sessionId);

    if (session.status === "finished") {
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: params.action,
        processExited: true,
        outputCid: session.outputCid ?? null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation:
          params.action === "close"
            ? {
                outcome: "exited_gracefully",
                decision: "accepted",
                appReason: null,
                appCode: null,
                timeoutPhase: null,
                usedLegacyFallback: false,
                exitCode: session.exitCode ?? 0,
                signal: null,
              }
            : null,
        error: null,
      };
    }

    if (params.action === "cleanup") {
      if (
        session.status !== "crashed" &&
        session.status !== "interrupted" &&
        session.status !== "disconnected" &&
        session.status !== "closing"
      ) {
        return {
          sessionId: session.sessionId,
          status: "failed",
          action: "cleanup",
          processExited: false,
          outputCid: null,
          candidateOutputCid: session.candidateOutputCid ?? null,
          negotiation: null,
          error: `Cleanup only applies to crashed, interrupted, disconnected, or dead closing sessions (current status: ${session.status}).`,
        };
      }
      // Strict unknown-PID & live-process guard: cleanup is ONLY allowed when PID is known and confirmed dead.
      if (session.pid === null || this.ctx.isProcessAlive(session.pid)) {
        return {
          sessionId: session.sessionId,
          status: "failed",
          action: "cleanup",
          processExited: false,
          outputCid: null,
          candidateOutputCid: session.candidateOutputCid ?? null,
          negotiation: null,
          error:
            session.pid === null
              ? "Target process PID is unknown; refusing automatic cleanup. Use ipab doctor to inspect."
              : "Target process PID still appears alive without verified control; refusing automatic kill/cleanup. Use ipab doctor to inspect.",
        };
      }
      const client = session.downstreamClient;
      session.downstreamClient = undefined;
      await client?.close().catch(() => {});
      session.status = "finished";
      session.error = null;
      session.endedAt ??= new Date().toISOString();
      session.saved = false;
      session.outputCid = null;
      session.updatedAt = new Date().toISOString();
      this.ctx.releaseSessionScope(session);
      await this.ctx.persist();
      this.ctx.emitSessionState(session);
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: "cleanup",
        processExited: true,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: null,
        error: null,
      };
    }

    if (
      isSessionTerminal(session.status) ||
      session.status === "disconnected"
    ) {
      return {
        sessionId: session.sessionId,
        status: "failed",
        action: params.action,
        processExited: false,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: null,
        error:
          "Session is not controllable; inspect the process before cleanup.",
      };
    }

    const waitMs =
      params.waitTimeoutMs !== undefined
        ? Math.max(
            10,
            Math.min(IPAB_SHUTDOWN_GRACE_MAX_MS, params.waitTimeoutMs),
          )
        : undefined;
    const res = await this.requestGracefulShutdown(params.sessionId, {
      reason: "user_close",
      ...(waitMs !== undefined
        ? { negotiationTimeoutMs: waitMs, exitGraceMs: waitMs }
        : {}),
    });

    const neg = res.negotiation;
    if (neg.outcome === "exited_gracefully") {
      return {
        sessionId: session.sessionId,
        status: "completed",
        action: "close",
        processExited: true,
        outputCid: res.outputCid,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: neg,
        error: null,
      };
    }
    if (neg.outcome === "rejected") {
      return {
        sessionId: session.sessionId,
        status: "rejected",
        action: "close",
        processExited: false,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: neg,
        error: neg.appReason ?? "Application rejected graceful shutdown.",
      };
    }
    if (neg.outcome === "timed_out") {
      const projection = describeShutdownTimeoutPhase(neg.timeoutPhase);
      return {
        sessionId: session.sessionId,
        status: "timed_out",
        action: "close",
        processExited: projection.processExited,
        outputCid: null,
        candidateOutputCid: session.candidateOutputCid ?? null,
        negotiation: neg,
        error: neg.appReason ?? projection.verifiedError,
      };
    }
    return {
      sessionId: session.sessionId,
      status: "failed",
      action: "close",
      processExited: true,
      outputCid: null,
      candidateOutputCid: session.candidateOutputCid ?? null,
      negotiation: neg,
      error:
        session.error ??
        `Application exited abnormally (code=${String(neg.exitCode)}, signal=${String(neg.signal)}).`,
    };
  }

  async killSessionInternal(
    session: InternalSession,
    options: {
      readonly reasonCode: "user_cancelled" | "resource_pressure_killed";
      readonly errorDetail: string;
    },
  ): Promise<{ readonly killed: boolean; readonly processExited: boolean }> {
    session.pendingKillReasonCode = options.reasonCode;
    session.pendingKillError = options.errorDetail;

    const activeRequestId = session.activeShutdownRequestId;
    if (activeRequestId) {
      if (session.origin === "daemon") {
        session.managedApp?.cancelShutdown?.(activeRequestId);
      } else {
        session.pendingCancelRequestId = activeRequestId;
        session.pendingCloseRequest = undefined;
      }
    }
    session.activeShutdownController?.abort(
      new HostError(options.errorDetail, 137, "CANCELLED", "session"),
    );

    session.unsubChannelClose?.();
    session.unsubChannelClose = undefined;
    session.channelEndpoint = undefined;
    session.attachedViewports.clear();
    if (session.embeddedViewports.size > 0) {
      this.ctx.embedManager.revokeAllForChild(session.sessionId, "killed");
    }
    this.ctx.revokeViewGrants(session.sessionId);
    await this.ctx.embedManager.detachAllForParent(session.sessionId, {
      graceMs: 0,
      dirtyPolicy: "negotiate-close",
    });

    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    await client?.close().catch(() => {});

    let killed = false;
    const app = session.managedApp;
    if (app) {
      if (app.kill) {
        await app.kill(options.errorDetail);
        killed = true;
      } else if (session.pid !== null) {
        killed = (await this.ctx.killProcessTreeFn(session.pid)).killed;
      }
    } else if (session.pid !== null) {
      killed = (await this.ctx.killProcessTreeFn(session.pid)).killed;
    }

    if (session.runId && this.ctx.runHost && !app?.didCancelRun?.()) {
      await this.ctx.runHost
        .cancelRun(session.runId, {
          exitCode: 137,
          reason: options.errorDetail,
        })
        .catch(() => {});
    }

    const exitedCleanly =
      session.pid === null ||
      (await waitForProcessExit(session.pid, 300, 25, (pid) =>
        this.ctx.isProcessAlive(pid),
      ));
    if (!exitedCleanly) {
      if (
        options.reasonCode === "resource_pressure_killed" &&
        session.status !== "closing" &&
        !isSessionTerminal(session.status)
      ) {
        session.status = "disconnected";
        session.owned = true;
      }
      session.error =
        options.reasonCode === "resource_pressure_killed"
          ? "Force kill signal sent under resource pressure, but target process PID still appears alive."
          : "Force kill signal sent, but target process PID still appears alive.";
      session.updatedAt = new Date(this.ctx.nowMs()).toISOString();
      await this.ctx.persist();
      this.ctx.emitSessionState(session);
      return { killed, processExited: false };
    }

    session.managedApp = undefined;
    if (!isSessionTerminal(session.status)) {
      this.ctx.setStatus(
        session,
        "interrupted",
        options.reasonCode,
        "daemon",
        options.errorDetail,
        { code: null, signal: "SIGKILL" },
      );
      session.saved = false;
      session.outputCid = null;
    }
    await this.ctx.drainPendingEmbedCleanups();
    await this.ctx.persist();
    this.ctx.emitSessionState(session);
    return { killed, processExited: true };
  }

  async killSession(sessionId: string): Promise<SessionKillResult> {
    const session = this.ctx.requireSession(sessionId);
    if (
      isSessionTerminal(session.status) &&
      (session.pid === null || !this.ctx.isProcessAlive(session.pid))
    ) {
      return {
        sessionId: session.sessionId,
        status: session.status,
        pid: session.pid,
        killed: false,
        processExited: true,
        reason: session.reason ?? null,
      };
    }

    const res = await this.killSessionInternal(session, {
      reasonCode: "user_cancelled",
      errorDetail: "Killed by user.",
    });

    return {
      sessionId: session.sessionId,
      status: res.processExited ? session.status : "uncertain",
      pid: session.pid,
      killed: res.killed,
      processExited: res.processExited,
      reason: session.reason ?? null,
    };
  }

  async removeSession(
    sessionId: string,
  ): Promise<{ readonly removed: boolean; readonly runId: string | null }> {
    const session = this.ctx.lookupSession(sessionId);
    if (!session) return { removed: false, runId: null };
    const canonicalId = session.sessionId;
    if (!isSessionTerminal(session.status)) {
      if (
        session.status === "disconnected" &&
        session.pid !== null &&
        this.ctx.isProcessAlive(session.pid)
      ) {
        throw new SessionRegistryError(
          "SESSION_PROCESS_ALIVE",
          `Session "${canonicalId}" is disconnected with a live process (pid ${String(session.pid)}). Kill it with "ipab session kill ${canonicalId}" before removing.`,
        );
      }
      if (session.status !== "disconnected") {
        throw new SessionRegistryError(
          "SESSION_ACTIVE",
          `Session "${canonicalId}" is ${session.status}. Close or kill it before removing.`,
        );
      }
    }
    const runId = session.runId;
    this.ctx.clearIdleTimer(session);
    this.ctx.clearRetentionTimer(session);
    this.ctx.releaseSessionScope(session);
    await this.ctx.drainPendingEmbedCleanups();
    this.ctx.sessions.delete(canonicalId);
    await this.ctx.persist();
    return { removed: true, runId };
  }

  async shutdown(
    options: { readonly force?: boolean } = {},
  ): Promise<DaemonShutdownResult> {
    const force = options.force === true;
    if (this.shutdownCompleted) {
      return {
        accepted: true,
        rejectedSessions: [],
        timedOutSessions: [],
      };
    }
    if (this.inFlightShutdown) {
      const pending = this.inFlightShutdown;
      if (this.shuttingDown || !force) {
        return pending;
      }
      const prior = await pending;
      if (prior.accepted) {
        return prior;
      }
    }

    const runShutdown = async (): Promise<DaemonShutdownResult> => {
      const negotiationBudgetMs = Math.min(
        this.ctx.shutdownNegotiationTimeoutMs,
        4_000,
      );
      const exitBudgetMs = Math.min(this.ctx.graceMs, 2_000);
      const combinedBudgetMs = negotiationBudgetMs + exitBudgetMs;

      const candidates: InternalSession[] = [];
      for (const session of this.ctx.sessions.values()) {
        this.ctx.clearIdleTimer(session);
        this.ctx.clearEphemeralGraceTimer(session);
        if (isSessionTerminal(session.status)) continue;
        const isNegotiableDaemon =
          session.origin === "daemon" &&
          Boolean(session.managedApp || session.closingPromise);
        const isNegotiableCli =
          session.origin === "cli" &&
          (session.cliCapabilities.has(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY) ||
            Boolean(session.closingPromise));
        if (isNegotiableDaemon || isNegotiableCli) {
          candidates.push(session);
        }
      }

      const rejectedSessions: DaemonShutdownRejectedSession[] = [];
      const timedOutSessions: DaemonShutdownRejectedSession[] = [];

      if (candidates.length > 0) {
        await Promise.allSettled(
          candidates.map(async (session) => {
            try {
              let result: SessionCloseResult | null = null;
              if (session.closingPromise) {
                // Reuse in-flight closingPromise without sending a duplicate ShutdownRequestFrame.
                result = await Promise.race([
                  session.closingPromise,
                  new Promise<null>((resolve) => {
                    const t = setTimeout(() => {
                      resolve(null);
                    }, combinedBudgetMs);
                    t.unref();
                  }),
                ]);
                if (result === null) {
                  const inFlightPhase = session.settledProcessExit
                    ? "run_finalization"
                    : "process_exit";
                  timedOutSessions.push({
                    sessionId: session.sessionId,
                    outcome: "timed_out",
                    appReason:
                      inFlightPhase === "run_finalization"
                        ? "In-flight session process exited, but host run finalization did not complete within daemon shutdown budget."
                        : "In-flight session close did not complete within daemon shutdown budget.",
                    appCode:
                      inFlightPhase === "run_finalization"
                        ? "RUN_FINALIZATION_TIMEOUT"
                        : "DAEMON_SHUTDOWN_TIMEOUT",
                    timeoutPhase: inFlightPhase,
                  });
                  return;
                }
              } else {
                result = await this.requestGracefulShutdown(session.sessionId, {
                  reason: "daemon_shutdown",
                  negotiationTimeoutMs: negotiationBudgetMs,
                  exitGraceMs: exitBudgetMs,
                });
              }

              if (result.negotiation.outcome === "rejected") {
                rejectedSessions.push({
                  sessionId: session.sessionId,
                  outcome: "rejected",
                  appReason: result.negotiation.appReason,
                  appCode: result.negotiation.appCode,
                  timeoutPhase: null,
                });
              } else if (result.negotiation.outcome === "timed_out") {
                timedOutSessions.push({
                  sessionId: session.sessionId,
                  outcome: "timed_out",
                  appReason: result.negotiation.appReason,
                  appCode: result.negotiation.appCode,
                  timeoutPhase: result.negotiation.timeoutPhase,
                });
              }
            } catch (cause) {
              this.ctx.onDiagnostic(
                `[session][${session.sessionId}] Shutdown negotiation failed: ${formatError(cause)}`,
              );
              timedOutSessions.push({
                sessionId: session.sessionId,
                outcome: "timed_out",
                appReason: formatError(cause),
                appCode: "DAEMON_SHUTDOWN_ERROR",
                timeoutPhase: "negotiation_response",
              });
            }
          }),
        );
      }

      if (
        !force &&
        (rejectedSessions.length > 0 || timedOutSessions.length > 0)
      ) {
        // Refuse Daemon shutdown to avoid breaking IPC pipes and killing live sessions!
        for (const session of this.ctx.sessions.values()) {
          if (!isSessionTerminal(session.status)) {
            this.ctx.scheduleIdleTimer(session);
          }
        }
        await this.ctx.persist();
        return {
          accepted: false,
          rejectedSessions,
          timedOutSessions,
        };
      }

      this.shuttingDown = true;
      this.ctx.stopBackgroundTimers();
      const cleanupTasks: Promise<void>[] = [];
      for (const session of this.ctx.sessions.values()) {
        this.ctx.clearIdleTimer(session);
        this.ctx.clearRetentionTimer(session);
        this.ctx.clearEphemeralGraceTimer(session);
        this.ctx.releaseSessionScope(session);
        if (isSessionTerminal(session.status)) continue;

        session.unsubChannelClose?.();
        session.unsubChannelClose = undefined;
        session.channelEndpoint = undefined;
        session.pendingCloseRequest = undefined;
        const client = session.downstreamClient;
        session.downstreamClient = undefined;
        if (client) {
          cleanupTasks.push(client.close().catch(() => {}));
        }
        if (session.origin === "daemon") {
          const app = session.managedApp;
          session.managedApp = undefined;
          this.ctx.setStatus(
            session,
            "disconnected",
            "daemon_shutdown",
            "daemon",
            "Daemon forced shutdown.",
          );
          if (app?.kill) {
            cleanupTasks.push(
              app.kill("Daemon forced shutdown.").catch(() => {}),
            );
          } else if (app) {
            cleanupTasks.push(
              app
                .close({ cancel: true, reason: "Daemon forced shutdown." })
                .catch(() => {}),
            );
          } else if (
            session.pid !== null &&
            session.pid !== process.pid &&
            this.ctx.isProcessAlive(session.pid)
          ) {
            const pidToKill = session.pid;
            cleanupTasks.push(
              Promise.resolve()
                .then(() => this.ctx.killProcessTreeFn(pidToKill))
                .then(() => undefined)
                .catch(() => {
                  // Best-effort orphan cleanup on forced shutdown.
                }),
            );
          }
        } else {
          this.ctx.setStatus(
            session,
            "disconnected",
            "daemon_shutdown",
            "daemon",
            "Daemon forced shutdown.",
          );
        }
      }
      await Promise.allSettled(cleanupTasks);
      this.ctx.embedManager.stop();
      await this.ctx.drainPendingEmbedCleanups();
      this.ctx.sweepExpiredViewGrants();
      this.shutdownCompleted = true;
      await this.ctx.persist();
      return {
        accepted: true,
        rejectedSessions,
        timedOutSessions,
      };
    };

    const task = runShutdown();
    this.inFlightShutdown = task;
    try {
      return await task;
    } finally {
      if (this.inFlightShutdown === task) {
        this.inFlightShutdown = undefined;
      }
    }
  }
}
