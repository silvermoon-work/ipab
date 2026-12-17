import { randomUUID } from "node:crypto";
import {
  IPAB_RETENTION_MIN_TTL_MS,
  type SessionBackgroundRetention,
  type SessionRetentionOwner,
} from "@ipab/app-protocol";
import { isValidRetentionReason } from "@ipab/app-protocol/protocol";
import type { SessionPolicyConfig } from "../config.js";
import {
  createPlatformProcessMemorySampler,
  type MemorySampleSource,
  type MemorySnapshotBatch,
  type ProcessMemorySampler,
} from "../process-memory.js";
import {
  DEFAULT_LAUNCH_ATTACH_GRACE_MS,
  DEFAULT_RECLAIM_COOLDOWN_MS,
  DEFAULT_SESSION_POLICY_CONFIG,
  DEFAULT_VIEWPORT_IDLE_TTL_MS,
  DEFAULT_VIEWPORT_SWEEP_INTERVAL_MS,
  evaluateBudgetHysteresis,
  evaluateHostHysteresis,
  MAX_RECENT_RECLAIM_EVENTS,
  MAX_RECLAIM_PER_CYCLE,
  MAX_RETAINED_RECLAIM_ON_CRITICAL,
  maxPressureState,
  rankReclaimCandidates,
  type BlockedCapacitySummary,
  type MemoryPressureState,
  type ReclaimCandidateExplanation,
  type ReclaimCandidateInput,
  type ReclaimEventNegotiationSummary,
  type ReclaimEventRecord,
  type ReclaimOutcome,
  type ReclaimTrigger,
  type SessionLifecycleTier,
  type SessionPressureMemorySummary,
  type SessionPressureSnapshot,
  type SessionTierCounts,
} from "../session-pressure.js";
import {
  SessionRegistryError,
  canonicalizeCid,
  formatError,
  isSessionTerminal,
  type CapacitySlotLease,
  type GracefulShutdownOptions,
  type InternalSession,
  type SessionCloseResult,
} from "./types.js";

export interface SessionPressureHost {
  readonly sessions: Map<string, InternalSession>;
  readonly maxSessions: number;
  readonly idleTimeoutMs: number;
  readonly defaultViewportIdleTtlMs: number;
  readonly launchAttachGraceMs: number;
  readonly getSessionPolicyConfigFn: (() => SessionPolicyConfig) | undefined;
  readonly memorySampler: ProcessMemorySampler | undefined;
  readonly nowFn: () => number;
  readonly isConfiguredConsoleAppFn: ((appCid: string) => boolean) | undefined;
  readonly enableBackgroundTimers: boolean;
  readonly onDiagnostic: (text: string) => void;
  getConfiguredConsoleCid(): string | null;
  isShuttingDown(): boolean;
  lookupSession(idOrRunId: string): InternalSession | undefined;
  requireSession(id: string): InternalSession;
  clearIdleTimer(session: InternalSession): void;
  clearEphemeralGraceTimer(session: InternalSession): void;
  scheduleIdleTimer(session: InternalSession, overrideDelayMs?: number): void;
  maybeTransitionToDetached(
    session: InternalSession,
    now?: number,
    forceResetIdleTimer?: boolean,
  ): boolean;
  requestGracefulShutdown(
    sessionId: string,
    options?: GracefulShutdownOptions,
  ): Promise<SessionCloseResult>;
  killSessionInternal(
    session: InternalSession,
    options: {
      readonly reasonCode: "user_cancelled" | "resource_pressure_killed";
      readonly errorDetail: string;
    },
  ): Promise<{ readonly killed: boolean; readonly processExited: boolean }>;
  emitSessionState(session: InternalSession): void;
  persist(): Promise<void>;
}

export class SessionPressureService {
  private readonly memorySampler: ProcessMemorySampler;
  private disposed = false;
  private pendingNormalSessionStarts = 0;
  private pendingConsoleReservedStart = false;
  private budgetPressureState: MemoryPressureState = "normal";
  private hostPressureState: MemoryPressureState = "normal";
  private combinedPressureState: MemoryPressureState = "normal";
  private lastMemoryReclaimAtMs: number | null = null;
  private memoryPressureCycleRunning = false;
  private lastMemoryBatch: MemorySnapshotBatch | null = null;
  private readonly recentReclaims: ReclaimEventRecord[] = [];
  private viewportSweepTimer?: NodeJS.Timeout | undefined;
  private memoryMonitorTimer?: NodeJS.Timeout | undefined;

  constructor(private readonly ctx: SessionPressureHost) {
    this.memorySampler =
      ctx.memorySampler ??
      createPlatformProcessMemorySampler({ now: () => this.nowMs() });
    if (ctx.enableBackgroundTimers) {
      this.startBackgroundTimers();
    }
  }

  nowMs(): number {
    return this.ctx.nowFn();
  }

  getPolicyConfig(): SessionPolicyConfig {
    if (this.ctx.getSessionPolicyConfigFn) {
      return this.ctx.getSessionPolicyConfigFn();
    }
    return {
      ...DEFAULT_SESSION_POLICY_CONFIG,
      maxManaged: this.ctx.maxSessions,
      idleTimeoutMs: this.ctx.idleTimeoutMs,
      viewportIdleTtlMs: this.ctx.defaultViewportIdleTtlMs,
    };
  }

  getMaxSessions(): number {
    return this.getPolicyConfig().maxManaged;
  }

  getIdleTimeoutMs(): number {
    return this.getPolicyConfig().idleTimeoutMs;
  }

  getViewportIdleTtlMs(): number {
    return this.getPolicyConfig().viewportIdleTtlMs;
  }

  hasPendingStarts(): boolean {
    return (
      this.pendingNormalSessionStarts > 0 || this.pendingConsoleReservedStart
    );
  }

  private shouldRunMemoryMonitor(): boolean {
    return (
      this.ctx.enableBackgroundTimers &&
      !this.disposed &&
      !this.ctx.isShuttingDown() &&
      this.getPolicyConfig().memorySampleIntervalMs > 0
    );
  }

  ensureMemoryMonitorArmed(): void {
    if (
      !this.disposed &&
      !this.ctx.isShuttingDown() &&
      this.memoryMonitorTimer === undefined &&
      !this.memoryPressureCycleRunning &&
      this.shouldRunMemoryMonitor()
    ) {
      this.scheduleNextMemoryMonitorTick();
    }
  }

  private ensureViewportSweepTimer(): void {
    if (this.disposed || this.ctx.isShuttingDown()) return;
    if (this.viewportSweepTimer !== undefined) return;
    this.viewportSweepTimer = setInterval(() => {
      if (this.disposed || this.ctx.isShuttingDown()) return;
      const result = this.pruneStaleViewportAttachments();
      if (result.changed) {
        void this.ctx.persist();
      }
      this.ensureMemoryMonitorArmed();
    }, DEFAULT_VIEWPORT_SWEEP_INTERVAL_MS);
    this.viewportSweepTimer.unref();
  }

  startBackgroundTimers(): void {
    if (this.disposed || this.ctx.isShuttingDown()) return;
    this.stopBackgroundTimers();
    this.ensureViewportSweepTimer();
    this.scheduleNextMemoryMonitorTick();
  }

  private scheduleNextMemoryMonitorTick(): void {
    if (this.memoryMonitorTimer !== undefined) {
      clearTimeout(this.memoryMonitorTimer);
      this.memoryMonitorTimer = undefined;
    }
    if (
      this.disposed ||
      this.ctx.isShuttingDown() ||
      !this.shouldRunMemoryMonitor()
    ) {
      return;
    }
    const policy = this.getPolicyConfig();
    const intervalMs = policy.memorySampleIntervalMs;
    if (intervalMs <= 0) return;
    this.memoryMonitorTimer = setTimeout(() => {
      this.memoryMonitorTimer = undefined;
      if (this.disposed || this.ctx.isShuttingDown()) return;
      const latestPolicy = this.getPolicyConfig();
      const triggersEnabled =
        latestPolicy.memoryLimitMb !== null ||
        latestPolicy.memoryPressureHighPercent !== null;
      const hasLiveDaemonSession = [...this.ctx.sessions.values()].some(
        (s) => s.origin === "daemon" && !isSessionTerminal(s.status),
      );
      if (triggersEnabled && hasLiveDaemonSession) {
        void this.evaluateMemoryPressure()
          .catch((cause: unknown) => {
            this.ctx.onDiagnostic(
              `[session] Memory pressure cycle failed: ${formatError(cause)}`,
            );
          })
          .finally(() => {
            this.scheduleNextMemoryMonitorTick();
          });
      } else {
        this.scheduleNextMemoryMonitorTick();
      }
    }, intervalMs);
    this.memoryMonitorTimer.unref();
  }

  stopBackgroundTimers(): void {
    if (this.viewportSweepTimer !== undefined) {
      clearInterval(this.viewportSweepTimer);
      this.viewportSweepTimer = undefined;
    }
    if (this.memoryMonitorTimer !== undefined) {
      clearTimeout(this.memoryMonitorTimer);
      this.memoryMonitorTimer = undefined;
    }
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    this.disposed = true;
    this.stopBackgroundTimers();
    for (const session of this.ctx.sessions.values()) {
      this.ctx.clearIdleTimer(session);
      this.clearRetentionTimer(session);
      this.ctx.clearEphemeralGraceTimer(session);
    }
  }

  clearRetentionTimer(session: InternalSession): void {
    if (session.retentionTimer !== undefined) {
      clearTimeout(session.retentionTimer);
      session.retentionTimer = undefined;
    }
  }

  scheduleRetentionTimer(session: InternalSession): void {
    this.clearRetentionTimer(session);
    const retention = session.backgroundRetention;
    if (!retention || this.disposed || this.ctx.isShuttingDown()) return;
    const expiresAtMs = Date.parse(retention.expiresAt);
    if (!Number.isFinite(expiresAtMs)) return;
    const delayMs = Math.max(0, expiresAtMs - this.nowMs());
    const timer = setTimeout(() => {
      session.retentionTimer = undefined;
      if (
        this.disposed ||
        this.ctx.isShuttingDown() ||
        !session.backgroundRetention
      ) {
        return;
      }
      const now = this.nowMs();
      if (Date.parse(session.backgroundRetention.expiresAt) > now) {
        this.scheduleRetentionTimer(session);
        return;
      }
      session.backgroundRetention = null;
      session.updatedAt = new Date(now).toISOString();
      this.ctx.onDiagnostic(
        `[session][${session.sessionId}] Background retention lease expired.`,
      );
      if (
        session.status === "detached" &&
        !this.isSessionEffectivelyForeground(session, now)
      ) {
        session.detachedAt = now;
        this.ctx.scheduleIdleTimer(session);
      }
      this.ctx.emitSessionState(session);
    }, delayMs);
    timer.unref();
    session.retentionTimer = timer;
  }

  hasActiveBackgroundRetention(
    session: InternalSession,
    now = this.nowMs(),
  ): boolean {
    const retention = session.backgroundRetention;
    if (!retention) return false;
    const expiresAtMs = Date.parse(retention.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      this.clearRetentionTimer(session);
      session.backgroundRetention = null;
      this.ctx.onDiagnostic(
        `[session][${session.sessionId}] Background retention lease expired (lazy check).`,
      );
      if (
        session.status === "detached" &&
        !this.isSessionEffectivelyForeground(session, now)
      ) {
        session.detachedAt = now;
        this.ctx.scheduleIdleTimer(session);
      }
      return false;
    }
    return true;
  }

  hasRetainedParent(
    session: InternalSession,
    now: number,
    visited: Set<string> = new Set(),
  ): boolean {
    if (visited.has(session.sessionId)) return false;
    visited.add(session.sessionId);
    for (const embedEntry of session.embeddedViewports.values()) {
      const parent = this.ctx.sessions.get(embedEntry.parentSessionId);
      if (!parent || isSessionTerminal(parent.status)) continue;
      if (this.hasActiveBackgroundRetention(parent, now)) {
        return true;
      }
      if (this.hasRetainedParent(parent, now, visited)) {
        return true;
      }
    }
    return false;
  }

  isSessionEffectivelyForeground(
    sessionOrId: InternalSession | string,
    now = this.nowMs(),
    visited: Set<string> = new Set(),
  ): boolean {
    const session =
      typeof sessionOrId === "string"
        ? this.ctx.lookupSession(sessionOrId)
        : sessionOrId;
    if (!session) return false;
    if (visited.has(session.sessionId)) {
      return false;
    }
    visited.add(session.sessionId);

    if (session.attachedBrowserClients.size > 0) {
      return true;
    }

    const ttlMs = this.getViewportIdleTtlMs();
    for (const lastActiveAtMs of session.attachedViewports.values()) {
      if (ttlMs === 0 || now - lastActiveAtMs < ttlMs) {
        return true;
      }
    }

    for (const embedEntry of session.embeddedViewports.values()) {
      const parent = this.ctx.sessions.get(embedEntry.parentSessionId);
      if (
        parent &&
        !isSessionTerminal(parent.status) &&
        (this.isSessionEffectivelyForeground(parent, now, visited) ||
          this.isWithinLaunchAttachGrace(parent, now))
      ) {
        return true;
      }
    }

    return false;
  }

  isWithinLaunchAttachGrace(session: InternalSession, now: number): boolean {
    return (
      session.origin === "daemon" &&
      session.status === "active" &&
      !session.hasEverAttachedClient &&
      session.detachedAt === null &&
      this.ctx.launchAttachGraceMs > 0 &&
      now - session.openedAtMs < this.ctx.launchAttachGraceMs
    );
  }

  classifySessionTier(
    sessionOrId: InternalSession | string,
    now = this.nowMs(),
  ): SessionLifecycleTier | null {
    const session =
      typeof sessionOrId === "string"
        ? this.ctx.lookupSession(sessionOrId)
        : sessionOrId;
    if (!session) return null;
    if (
      isSessionTerminal(session.status) ||
      session.status === "disconnected"
    ) {
      return null;
    }
    if (session.origin === "cli") {
      return "foreground";
    }
    if (session.status === "starting" || session.status === "closing") {
      return "foreground";
    }
    if (
      this.isSessionEffectivelyForeground(session, now) ||
      this.isWithinLaunchAttachGrace(session, now)
    ) {
      return "foreground";
    }
    if (
      this.hasActiveBackgroundRetention(session, now) ||
      this.hasRetainedParent(session, now)
    ) {
      return "background_retained";
    }
    return "background_reclaimable";
  }

  pruneStaleViewportAttachments(now = this.nowMs()): {
    readonly changed: boolean;
    readonly prunedViewports: number;
    readonly detachedSessions: readonly string[];
    readonly expiredRetentions: readonly string[];
  } {
    const ttlMs = this.getViewportIdleTtlMs();
    let prunedViewports = 0;
    const detachedSessions: string[] = [];
    const expiredRetentions: string[] = [];

    for (const session of this.ctx.sessions.values()) {
      if (isSessionTerminal(session.status)) continue;

      if (session.backgroundRetention) {
        if (!this.hasActiveBackgroundRetention(session, now)) {
          expiredRetentions.push(session.sessionId);
          session.updatedAt = new Date(now).toISOString();
          this.ctx.emitSessionState(session);
        }
      }

      let removedFromSession = false;
      if (ttlMs > 0 && session.attachedViewports.size > 0) {
        for (const [viewportId, lastActiveAtMs] of [
          ...session.attachedViewports.entries(),
        ]) {
          if (now - lastActiveAtMs >= ttlMs) {
            session.attachedViewports.delete(viewportId);
            prunedViewports += 1;
            removedFromSession = true;
          }
        }
      }

      if (
        session.origin === "daemon" &&
        session.status === "active" &&
        !this.isSessionEffectivelyForeground(session, now) &&
        !this.isWithinLaunchAttachGrace(session, now)
      ) {
        if (
          this.ctx.maybeTransitionToDetached(session, now, removedFromSession)
        ) {
          detachedSessions.push(session.sessionId);
        }
      }
    }

    return {
      changed:
        prunedViewports > 0 ||
        detachedSessions.length > 0 ||
        expiredRetentions.length > 0,
      prunedViewports,
      detachedSessions,
      expiredRetentions,
    };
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
    const session = this.ctx.requireSession(sessionId);
    if (isSessionTerminal(session.status)) {
      throw new SessionRegistryError(
        "SESSION_CLOSED",
        `Session "${session.sessionId}" is in terminal status "${session.status}" and cannot be retained.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.status === "disconnected") {
      throw new SessionRegistryError(
        "SESSION_DISCONNECTED",
        `Session "${session.sessionId}" is disconnected and cannot be retained.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.origin !== "daemon") {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Background retention only applies to Daemon-managed sessions (session "${session.sessionId}" has origin "${session.origin}").`,
        { sessionId: session.sessionId, origin: session.origin },
        2,
      );
    }

    if (!isValidRetentionReason(params.reason)) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        "Background retention reason must be a non-empty string up to 256 characters without control characters.",
        { sessionId: session.sessionId },
        2,
      );
    }
    const cleanReason = params.reason.trim();

    const policy = this.getPolicyConfig();
    const maxTtlMs = Math.max(
      IPAB_RETENTION_MIN_TTL_MS,
      policy.retentionMaxTtlSeconds * 1000,
    );
    const defaultTtlMs = Math.min(
      maxTtlMs,
      Math.max(
        IPAB_RETENTION_MIN_TTL_MS,
        policy.retentionDefaultTtlSeconds * 1000,
      ),
    );

    let ttlMs: number;
    if (params.ttlMs !== undefined) {
      if (
        typeof params.ttlMs !== "number" ||
        !Number.isSafeInteger(params.ttlMs) ||
        params.ttlMs < IPAB_RETENTION_MIN_TTL_MS ||
        params.ttlMs > maxTtlMs
      ) {
        throw new SessionRegistryError(
          "VALIDATION_ERROR",
          `Background retention ttlMs must be a safe integer between ${String(IPAB_RETENTION_MIN_TTL_MS)} and ${String(maxTtlMs)}.`,
          { sessionId: session.sessionId, maxTtlMs },
          2,
        );
      }
      ttlMs = params.ttlMs;
    } else if (params.ttlSeconds !== undefined) {
      if (
        typeof params.ttlSeconds !== "number" ||
        !Number.isSafeInteger(params.ttlSeconds) ||
        params.ttlSeconds < 1 ||
        params.ttlSeconds * 1000 > maxTtlMs
      ) {
        throw new SessionRegistryError(
          "VALIDATION_ERROR",
          `Background retention ttlSeconds must be a safe integer between 1 and ${String(Math.floor(maxTtlMs / 1000))}.`,
          { sessionId: session.sessionId, maxTtlMs },
          2,
        );
      }
      ttlMs = params.ttlSeconds * 1000;
    } else {
      ttlMs = defaultTtlMs;
    }

    const now = this.nowMs();
    this.hasActiveBackgroundRetention(session, now);

    if (
      params.owner === "app" &&
      session.backgroundRetention &&
      session.backgroundRetention.owner === "operator"
    ) {
      throw new SessionRegistryError(
        "RETENTION_OWNED_BY_OPERATOR",
        `Background retention on session "${session.sessionId}" is currently owned by an operator and cannot be overwritten by the app.`,
        { sessionId: session.sessionId },
      );
    }

    const nowIso = new Date(now).toISOString();
    const grantedAt =
      session.backgroundRetention &&
      session.backgroundRetention.owner === params.owner
        ? session.backgroundRetention.grantedAt
        : nowIso;
    const expiresAt = new Date(now + ttlMs).toISOString();
    const retention: SessionBackgroundRetention = {
      active: true,
      reason: cleanReason,
      owner: params.owner,
      grantedAt,
      updatedAt: nowIso,
      expiresAt,
      ttlMs,
    };

    session.backgroundRetention = retention;
    session.lifecycleEpoch += 1;
    session.updatedAt = nowIso;
    this.ctx.clearIdleTimer(session);
    this.scheduleRetentionTimer(session);
    this.ctx.onDiagnostic(
      `[session][${session.sessionId}] Background retention set by ${params.owner} (ttlMs=${String(ttlMs)}): ${cleanReason}`,
    );
    this.ctx.emitSessionState(session);

    return {
      sessionId: session.sessionId,
      retention,
      lifecycleTier: this.classifySessionTier(session, now),
    };
  }

  releaseSessionRetention(
    sessionId: string,
    params: { readonly owner: SessionRetentionOwner },
  ): {
    readonly sessionId: string;
    readonly released: boolean;
    readonly lifecycleTier: SessionLifecycleTier | null;
  } {
    const session = this.ctx.requireSession(sessionId);
    if (isSessionTerminal(session.status)) {
      throw new SessionRegistryError(
        "SESSION_CLOSED",
        `Session "${session.sessionId}" is in terminal status "${session.status}".`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.status === "disconnected") {
      throw new SessionRegistryError(
        "SESSION_DISCONNECTED",
        `Session "${session.sessionId}" is disconnected.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }

    const now = this.nowMs();
    if (!this.hasActiveBackgroundRetention(session, now)) {
      return {
        sessionId: session.sessionId,
        released: false,
        lifecycleTier: this.classifySessionTier(session, now),
      };
    }

    if (
      params.owner === "app" &&
      session.backgroundRetention?.owner === "operator"
    ) {
      throw new SessionRegistryError(
        "RETENTION_OWNED_BY_OPERATOR",
        `Background retention on session "${session.sessionId}" is owned by an operator and cannot be released by the app.`,
        { sessionId: session.sessionId },
      );
    }

    this.clearRetentionTimer(session);
    session.backgroundRetention = null;
    session.updatedAt = new Date(now).toISOString();
    this.ctx.onDiagnostic(
      `[session][${session.sessionId}] Background retention released by ${params.owner}.`,
    );
    if (
      session.status === "detached" &&
      !this.isSessionEffectivelyForeground(session, now)
    ) {
      session.detachedAt = now;
      this.ctx.scheduleIdleTimer(session);
    }
    this.ctx.emitSessionState(session);

    return {
      sessionId: session.sessionId,
      released: true,
      lifecycleTier: this.classifySessionTier(session, now),
    };
  }

  private normalizeAppCidCandidate(
    appRef: string | null | undefined,
  ): string | null {
    if (!appRef) return null;
    const trimmed = appRef.trim();
    if (!trimmed) return null;
    const stripped = /^ipfs:\/\//i.test(trimmed)
      ? trimmed.slice("ipfs://".length)
      : trimmed;
    return canonicalizeCid(stripped) ?? stripped;
  }

  isConfiguredConsoleApp(appCid: string | null | undefined): boolean {
    if (!appCid) return false;
    const trimmed = appCid.trim();
    if (!trimmed) return false;
    const normalized = this.normalizeAppCidCandidate(trimmed);
    if (this.ctx.isConfiguredConsoleAppFn) {
      return (
        this.ctx.isConfiguredConsoleAppFn(trimmed) ||
        (normalized !== null &&
          normalized !== trimmed &&
          this.ctx.isConfiguredConsoleAppFn(normalized))
      );
    }
    const configuredCid = this.ctx.getConfiguredConsoleCid();
    if (!configuredCid) return false;
    const normalizedConfigured =
      canonicalizeCid(configuredCid) ?? configuredCid;
    return normalized !== null && normalized === normalizedConfigured;
  }

  isSessionConsumingSlot(s: InternalSession): boolean {
    return (
      s.status === "starting" ||
      s.status === "active" ||
      s.status === "detached" ||
      s.status === "closing" ||
      (s.status === "disconnected" && Boolean(s.owned))
    );
  }

  private findConsoleReservedSessionId(): string | null {
    for (const s of this.ctx.sessions.values()) {
      if (!this.isSessionConsumingSlot(s)) continue;
      if (s.usedConsoleReservedSlot) {
        return s.sessionId;
      }
    }
    return null;
  }

  private hasActiveConfiguredConsoleSession(): boolean {
    for (const s of this.ctx.sessions.values()) {
      if (!this.isSessionConsumingSlot(s)) continue;
      if (this.isConfiguredConsoleApp(s.appCid)) {
        return true;
      }
    }
    return false;
  }

  private isProtectedConsoleSession(s: InternalSession): boolean {
    if (!this.isSessionConsumingSlot(s)) return false;
    if (!this.isConfiguredConsoleApp(s.appCid)) return false;
    if (s.usedConsoleReservedSlot) return true;
    // Also protect the primary (earliest) configured Console session from automatic eviction.
    let earliest: InternalSession | null = null;
    for (const candidate of this.ctx.sessions.values()) {
      if (!this.isSessionConsumingSlot(candidate)) continue;
      if (!this.isConfiguredConsoleApp(candidate.appCid)) continue;
      if (
        !earliest ||
        candidate.openedAtMs < earliest.openedAtMs ||
        (candidate.openedAtMs === earliest.openedAtMs &&
          candidate.sessionId < earliest.sessionId)
      ) {
        earliest = candidate;
      }
    }
    return earliest?.sessionId === s.sessionId;
  }

  private normalActiveSlotCount(): number {
    const reservedConsoleId = this.findConsoleReservedSessionId();
    let count = this.pendingNormalSessionStarts;
    for (const s of this.ctx.sessions.values()) {
      if (!this.isSessionConsumingSlot(s)) continue;
      if (reservedConsoleId !== null && s.sessionId === reservedConsoleId) {
        continue;
      }
      count += 1;
    }
    return count;
  }

  private activeSlotCount(): number {
    let count =
      this.pendingNormalSessionStarts +
      (this.pendingConsoleReservedStart ? 1 : 0);
    for (const s of this.ctx.sessions.values()) {
      if (this.isSessionConsumingSlot(s)) {
        count += 1;
      }
    }
    return count;
  }

  private computeBlockedCapacitySummary(now: number): BlockedCapacitySummary {
    const reservedConsoleId = this.findConsoleReservedSessionId();
    let foreground = 0;
    let backgroundRetained = 0;
    let cliOrigin = 0;
    let starting = 0;
    let closing = 0;
    let disconnectedOwned = 0;

    for (const s of this.ctx.sessions.values()) {
      if (!this.isSessionConsumingSlot(s)) continue;
      if (reservedConsoleId !== null && s.sessionId === reservedConsoleId) {
        continue;
      }
      if (s.origin === "cli") {
        cliOrigin += 1;
        continue;
      }
      if (s.status === "starting") {
        starting += 1;
        continue;
      }
      if (s.status === "closing") {
        closing += 1;
        continue;
      }
      if (s.status === "disconnected" && s.owned) {
        disconnectedOwned += 1;
        continue;
      }
      const tier = this.classifySessionTier(s, now);
      if (tier === "foreground") {
        foreground += 1;
      } else if (tier === "background_retained") {
        backgroundRetained += 1;
      }
    }

    return {
      foreground,
      backgroundRetained,
      cliOrigin,
      starting,
      closing,
      disconnectedOwned,
    };
  }

  private computeTierCounts(now: number): SessionTierCounts {
    let foreground = 0;
    let backgroundRetained = 0;
    let backgroundReclaimable = 0;

    for (const s of this.ctx.sessions.values()) {
      const tier = this.classifySessionTier(s, now);
      if (tier === "foreground") foreground += 1;
      else if (tier === "background_retained") backgroundRetained += 1;
      else if (tier === "background_reclaimable") backgroundReclaimable += 1;
    }

    return { foreground, backgroundRetained, backgroundReclaimable };
  }

  private collectReclaimCandidateInputs(now: number): ReclaimCandidateInput[] {
    const reservedConsoleId = this.findConsoleReservedSessionId();
    const result: ReclaimCandidateInput[] = [];
    for (const s of this.ctx.sessions.values()) {
      const isConsoleReserved = this.isProtectedConsoleSession(s);
      const excludedFromNormalSlots =
        reservedConsoleId !== null && s.sessionId === reservedConsoleId;
      const tier = this.classifySessionTier(s, now);
      const sample = s.lastMemorySample;
      const idleSinceMs = s.detachedAt ?? s.lastActivityAt;
      result.push({
        sessionId: s.sessionId,
        origin: s.origin,
        status: s.status,
        hasManagedApp: Boolean(s.managedApp),
        reclaimInProgress: s.reclaimInProgress,
        isConsoleReserved,
        lifecycleTier: tier,
        consumesSlot:
          this.isSessionConsumingSlot(s) && !excludedFromNormalSlots,
        memoryBytes: sample ? sample.memoryBytes : null,
        memorySource: sample ? sample.source : "unavailable",
        idleSinceMs,
      });
    }
    return result;
  }

  private async refreshSessionMemorySamples(options?: {
    readonly bypassCache?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<MemorySnapshotBatch> {
    const pidSet = new Set<number>();
    for (const s of this.ctx.sessions.values()) {
      if (
        !isSessionTerminal(s.status) &&
        s.pid !== null &&
        Number.isSafeInteger(s.pid) &&
        s.pid > 0
      ) {
        pidSet.add(s.pid);
      }
    }
    const batch = await this.memorySampler.sample([...pidSet], options);
    this.lastMemoryBatch = batch;
    for (const s of this.ctx.sessions.values()) {
      if (isSessionTerminal(s.status) || s.pid === null) {
        continue;
      }
      const sample = batch.sessions.get(s.pid);
      if (sample) {
        s.lastMemorySample = sample;
      }
    }
    return batch;
  }

  private recordReclaimEvent(record: ReclaimEventRecord): void {
    this.recentReclaims.push(record);
    while (this.recentReclaims.length > MAX_RECENT_RECLAIM_EVENTS) {
      this.recentReclaims.shift();
    }
    this.ctx.onDiagnostic(
      `[session][${record.sessionId}] Reclaim event (${record.trigger} -> ${record.outcome}, finalStatus=${record.finalStatus}, tier=${String(record.lifecycleTier)}, memoryBytes=${String(record.memoryBytes)})${record.error ? `: ${record.error}` : ""}`,
    );
  }

  getRecentReclaims(): readonly ReclaimEventRecord[] {
    return [...this.recentReclaims];
  }

  private isUserCloseActive(
    session: InternalSession,
    claimedEpoch: number,
  ): boolean {
    return (
      session.userCloseRequested || session.lastUserCloseEpoch > claimedEpoch
    );
  }

  async reclaimSession(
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
    const session = this.ctx.lookupSession(sessionId);
    const eventTimestamp = new Date(this.nowMs()).toISOString();
    if (!session) {
      const event: ReclaimEventRecord = {
        eventId: randomUUID(),
        timestamp: eventTimestamp,
        sessionId,
        appCid: null,
        trigger: options.trigger,
        lifecycleTier: null,
        memoryBytes: null,
        memorySource: "unavailable",
        negotiation: null,
        outcome: "skipped_ineligible",
        finalStatus: "missing",
        error: "Session not found.",
      };
      this.recordReclaimEvent(event);
      return { outcome: "skipped_ineligible", event };
    }

    if (!options.alreadyClaimed) {
      if (session.reclaimInProgress) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: eventTimestamp,
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: this.classifySessionTier(session),
          memoryBytes: session.lastMemorySample?.memoryBytes ?? null,
          memorySource: session.lastMemorySample?.source ?? "unavailable",
          negotiation: null,
          outcome: "skipped_ineligible",
          finalStatus: session.status,
          error: "Reclamation already in progress for this session.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "skipped_ineligible", event };
      }
      session.reclaimInProgress = true;
    }

    try {
      // Step 1: Pre-negotiation guard (short synchronous check)
      const now = this.nowMs();
      this.pruneStaleViewportAttachments(now);
      const claimedEpoch = options.claimedEpoch ?? session.lifecycleEpoch;
      const tier = this.classifySessionTier(session, now);
      const isConsoleReserved = this.isProtectedConsoleSession(session);
      const allowRetained =
        options.trigger === "manual" ||
        (options.trigger === "memory_critical" &&
          options.reclaimRetainedOnCritical === true);
      const tierEligible =
        tier === "background_reclaimable" ||
        (allowRetained && tier === "background_retained");

      const memoryBytes = session.lastMemorySample?.memoryBytes ?? null;
      const memorySource: MemorySampleSource =
        session.lastMemorySample?.source ?? "unavailable";

      if (
        session.origin !== "daemon" ||
        isSessionTerminal(session.status) ||
        session.status === "starting" ||
        session.status === "closing" ||
        session.status === "disconnected" ||
        !session.managedApp ||
        session.closingPromise !== undefined ||
        isConsoleReserved ||
        session.lifecycleEpoch !== claimedEpoch ||
        session.userCloseRequested ||
        session.lastUserCloseEpoch > claimedEpoch ||
        this.isSessionEffectivelyForeground(session, now) ||
        !tierEligible
      ) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(this.nowMs()).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: null,
          outcome: "skipped_ineligible",
          finalStatus: session.status,
          error: null,
        };
        this.recordReclaimEvent(event);
        return { outcome: "skipped_ineligible", event };
      }

      // Step 2: Bounded negotiation strictly outside any capacity lock
      const policy = this.getPolicyConfig();
      const closeRes = await this.ctx.requestGracefulShutdown(
        session.sessionId,
        {
          reason: "resource_pressure",
          negotiationTimeoutMs: policy.reclaimNegotiationTimeoutMs,
          exitGraceMs: policy.reclaimExitGraceMs,
        },
      );

      const neg = closeRes.negotiation;
      const negSummary: ReclaimEventNegotiationSummary = {
        outcome: neg.outcome,
        decision: neg.decision,
        appReason: neg.appReason,
        appCode: neg.appCode,
        timeoutPhase: neg.timeoutPhase,
        usedLegacyFallback: neg.usedLegacyFallback,
      };

      // Step 3: Branch on negotiation outcome
      if (neg.outcome === "exited_gracefully") {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(this.nowMs()).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "graceful",
          finalStatus: session.status,
          error: null,
        };
        this.recordReclaimEvent(event);
        return { outcome: "graceful", event };
      }

      if (neg.outcome === "exited_abnormally") {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(this.nowMs()).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "exited_abnormally",
          finalStatus: session.status,
          error: session.error ?? null,
        };
        this.recordReclaimEvent(event);
        return { outcome: "exited_abnormally", event };
      }

      // Step 4: Pre-kill atomic secondary guard
      const preKillNow = this.nowMs();
      this.pruneStaleViewportAttachments(preKillNow);

      if (isSessionTerminal(session.status)) {
        const terminalOutcome: ReclaimOutcome =
          session.status === "finished" ? "graceful" : "exited_abnormally";
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: terminalOutcome,
          finalStatus: session.status,
          error: session.error ?? null,
        };
        this.recordReclaimEvent(event);
        return { outcome: terminalOutcome, event };
      }

      if (this.isUserCloseActive(session, claimedEpoch)) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: this.classifySessionTier(session, preKillNow),
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "aborted_user_close",
          finalStatus: session.status,
          error:
            "Force-kill escalation aborted: concurrent user_close preempted reclamation.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "aborted_user_close", event };
      }

      if (this.isSessionEffectivelyForeground(session, preKillNow)) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: "foreground",
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "aborted_reattached",
          finalStatus: session.status,
          error:
            "Force-kill escalation aborted: session re-attached to foreground during negotiation.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "aborted_reattached", event };
      }

      const preKillHasRetention =
        this.hasActiveBackgroundRetention(session, preKillNow) ||
        this.hasRetainedParent(session, preKillNow);
      const retentionProtectsNow =
        preKillHasRetention &&
        (!allowRetained || session.lifecycleEpoch !== claimedEpoch);
      if (retentionProtectsNow) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: "background_retained",
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "aborted_retained",
          finalStatus: session.status,
          error:
            "Force-kill escalation aborted: active background retention lease granted or renewed during negotiation.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "aborted_retained", event };
      }

      if (session.lifecycleEpoch !== claimedEpoch) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(preKillNow).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: this.classifySessionTier(session, preKillNow),
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "aborted_reattached",
          finalStatus: session.status,
          error:
            "Force-kill escalation aborted: session lifecycleEpoch advanced during negotiation.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "aborted_reattached", event };
      }

      const legacyHint =
        neg.appCode === "LEGACY_APP_NO_SHUTDOWN_HANDLER" ||
        neg.usedLegacyFallback
          ? " [LEGACY_APP_NO_SHUTDOWN_HANDLER: upgrade @ipab/app-protocol and register onShutdownRequest / optional setBackgroundRetention]"
          : "";
      const detailParts = [
        `Force-killed under ${options.trigger} pressure after negotiation ${neg.outcome} (decision=${neg.decision}`,
      ];
      if (neg.appCode) detailParts.push(`, code=${neg.appCode}`);
      if (neg.timeoutPhase) detailParts.push(`, phase=${neg.timeoutPhase}`);
      detailParts.push(")");
      if (neg.appReason) detailParts.push(`: ${neg.appReason}`);
      detailParts.push(legacyHint);
      const errorDetail = detailParts.join("");

      // Atomically claim force-kill attribution before invoking kill
      session.pendingKillReasonCode = "resource_pressure_killed";
      session.pendingKillError = errorDetail;

      // Step 5: Controlled force kill outside capacity lock
      const killResult = await this.ctx.killSessionInternal(session, {
        reasonCode: "resource_pressure_killed",
        errorDetail,
      });

      if (!killResult.processExited) {
        const event: ReclaimEventRecord = {
          eventId: randomUUID(),
          timestamp: new Date(this.nowMs()).toISOString(),
          sessionId: session.sessionId,
          appCid: session.appCid,
          trigger: options.trigger,
          lifecycleTier: tier,
          memoryBytes,
          memorySource,
          negotiation: negSummary,
          outcome: "uncertain",
          finalStatus: session.status,
          error:
            "Force kill signal sent under resource pressure, but root PID exit could not be verified within timeout.",
        };
        this.recordReclaimEvent(event);
        return { outcome: "uncertain", event };
      }

      const event: ReclaimEventRecord = {
        eventId: randomUUID(),
        timestamp: new Date(this.nowMs()).toISOString(),
        sessionId: session.sessionId,
        appCid: session.appCid,
        trigger: options.trigger,
        lifecycleTier: tier,
        memoryBytes,
        memorySource,
        negotiation: negSummary,
        outcome: "force_killed",
        finalStatus: session.status,
        error: errorDetail,
      };
      this.recordReclaimEvent(event);
      return { outcome: "force_killed", event };
    } finally {
      if (!options.alreadyClaimed) {
        session.reclaimInProgress = false;
      }
    }
  }

  async acquireCapacitySlot(
    options: {
      readonly resolvedAppCid?: string | null | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<CapacitySlotLease> {
    options.signal?.throwIfAborted();
    if (this.ctx.isShuttingDown()) {
      throw new SessionRegistryError(
        "DAEMON_SHUTTING_DOWN",
        "Daemon is shutting down; retry after it restarts.",
      );
    }

    this.ensureMemoryMonitorArmed();

    const maxAttempts = Math.max(1, this.getMaxSessions());
    let reclaimedCount = 0;
    const attemptedSessionIds = new Set<string>();
    const reclaimFailures: Array<{
      readonly sessionId: string;
      readonly outcome: ReclaimOutcome;
    }> = [];

    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      options.signal?.throwIfAborted();
      if (this.ctx.isShuttingDown()) {
        throw new SessionRegistryError(
          "DAEMON_SHUTTING_DOWN",
          "Daemon is shutting down; retry after it restarts.",
        );
      }

      // Phase 1: Synchronous critical section (no awaits inside)
      const now = this.nowMs();
      const prune = this.pruneStaleViewportAttachments(now);
      if (prune.changed) {
        void this.ctx.persist();
      }

      // Grant the 1 dedicated Console management slot before consuming normal quota,
      // if this is the configured Console app and no configured Console is currently running.
      if (
        this.isConfiguredConsoleApp(options.resolvedAppCid) &&
        !this.pendingConsoleReservedStart &&
        !this.hasActiveConfiguredConsoleSession()
      ) {
        this.pendingConsoleReservedStart = true;
        let released = false;
        return {
          consoleReserved: true,
          release: () => {
            if (!released) {
              released = true;
              this.pendingConsoleReservedStart = false;
            }
          },
        };
      }

      const maxSessions = this.getMaxSessions();
      if (this.normalActiveSlotCount() < maxSessions) {
        this.pendingNormalSessionStarts += 1;
        let released = false;
        return {
          consoleReserved: false,
          release: () => {
            if (!released) {
              released = true;
              this.pendingNormalSessionStarts = Math.max(
                0,
                this.pendingNormalSessionStarts - 1,
              );
            }
          },
        };
      }

      if (attempt >= maxAttempts) {
        break;
      }

      const preCandidates = rankReclaimCandidates(
        this.collectReclaimCandidateInputs(now),
        { trigger: "quota" },
      ).filter((c) => !attemptedSessionIds.has(c.sessionId));
      if (preCandidates.length === 0) {
        break;
      }

      // Refresh memory snapshot outside synchronous critical section
      await this.refreshSessionMemorySamples({ signal: options.signal });
      options.signal?.throwIfAborted();
      if (this.ctx.isShuttingDown()) {
        throw new SessionRegistryError(
          "DAEMON_SHUTTING_DOWN",
          "Daemon is shutting down; retry after it restarts.",
        );
      }

      // Re-enter Phase 1 synchronous section after memory sampling
      const nowAfterSample = this.nowMs();
      const pruneAfter = this.pruneStaleViewportAttachments(nowAfterSample);
      if (pruneAfter.changed) {
        void this.ctx.persist();
      }

      if (
        this.isConfiguredConsoleApp(options.resolvedAppCid) &&
        !this.pendingConsoleReservedStart &&
        !this.hasActiveConfiguredConsoleSession()
      ) {
        this.pendingConsoleReservedStart = true;
        let released = false;
        return {
          consoleReserved: true,
          release: () => {
            if (!released) {
              released = true;
              this.pendingConsoleReservedStart = false;
            }
          },
        };
      }

      if (this.normalActiveSlotCount() < this.getMaxSessions()) {
        this.pendingNormalSessionStarts += 1;
        let released = false;
        return {
          consoleReserved: false,
          release: () => {
            if (!released) {
              released = true;
              this.pendingNormalSessionStarts = Math.max(
                0,
                this.pendingNormalSessionStarts - 1,
              );
            }
          },
        };
      }

      const ranked = rankReclaimCandidates(
        this.collectReclaimCandidateInputs(nowAfterSample),
        { trigger: "quota" },
      ).filter((c) => !attemptedSessionIds.has(c.sessionId));
      const top = ranked[0];
      if (!top) {
        break;
      }
      const victim = this.ctx.sessions.get(top.sessionId);
      if (!victim || victim.reclaimInProgress) {
        attemptedSessionIds.add(top.sessionId);
        continue;
      }

      victim.reclaimInProgress = true;
      attemptedSessionIds.add(victim.sessionId);
      const claimedEpoch = victim.lifecycleEpoch;

      // Phase 2: Async reclamation strictly outside capacity lock
      let outcome: ReclaimOutcome;
      try {
        const res = await this.reclaimSession(victim.sessionId, {
          trigger: "quota",
          claimedEpoch,
          alreadyClaimed: true,
        });
        outcome = res.outcome;
      } finally {
        // Phase 3: Synchronously release victim claim
        victim.reclaimInProgress = false;
      }

      if (
        outcome === "graceful" ||
        outcome === "force_killed" ||
        outcome === "exited_abnormally"
      ) {
        reclaimedCount += 1;
      } else {
        reclaimFailures.push({ sessionId: victim.sessionId, outcome });
      }
    }

    const finalNow = this.nowMs();
    const maxSessions = this.getMaxSessions();
    const activeCount = this.normalActiveSlotCount();
    const blockedSummary = this.computeBlockedCapacitySummary(finalNow);
    throw new SessionRegistryError(
      "MAX_SESSIONS_REACHED",
      `Maximum concurrent managed sessions (${String(maxSessions)}) reached (${String(activeCount)} active, no reclaimable background sessions available). Inspect with session_list, close a session with session_close, or release background retention with session_retention_set.`,
      {
        maxSessions,
        activeCount,
        reclaimAttempted: true,
        reclaimedCount,
        reclaimFailures,
        blockedSummary,
      },
    );
  }

  private evaluatePressureFromBatch(
    batch: MemorySnapshotBatch,
    policy: SessionPolicyConfig,
  ): SessionPressureMemorySummary {
    let managedSessionsMemoryBytes = 0;
    let knownMemorySessions = 0;
    let unknownMemorySessions = 0;

    for (const s of this.ctx.sessions.values()) {
      if (s.origin !== "daemon" || isSessionTerminal(s.status)) continue;
      const sample =
        s.pid !== null
          ? (batch.sessions.get(s.pid) ?? s.lastMemorySample)
          : null;
      if (sample && sample.memoryBytes !== null) {
        managedSessionsMemoryBytes += sample.memoryBytes;
        knownMemorySessions += 1;
      } else {
        unknownMemorySessions += 1;
      }
    }

    const nextBudgetState = evaluateBudgetHysteresis(
      this.budgetPressureState,
      managedSessionsMemoryBytes,
      policy.memoryLimitMb,
    );
    const nextHostState = evaluateHostHysteresis(
      this.hostPressureState,
      batch.host.usedPercent,
      policy.memoryPressureHighPercent,
      policy.memoryPressureLowPercent,
    );
    const nextCombined = maxPressureState(nextBudgetState, nextHostState);

    if (nextCombined !== this.combinedPressureState) {
      this.ctx.onDiagnostic(
        `[session] Memory pressure state transition: ${this.combinedPressureState} -> ${nextCombined} (budget=${nextBudgetState}, host=${nextHostState}, managedBytes=${String(managedSessionsMemoryBytes)}, hostUsedPercent=${String(batch.host.usedPercent)})`,
      );
    }

    this.budgetPressureState = nextBudgetState;
    this.hostPressureState = nextHostState;
    this.combinedPressureState = nextCombined;

    return {
      state: nextCombined,
      budgetState: nextBudgetState,
      hostState: nextHostState,
      sampledAt: batch.sampledAt,
      daemonRssBytes: batch.daemonRssBytes,
      managedSessionsMemoryBytes,
      knownMemorySessions,
      unknownMemorySessions,
      hostMemoryTotalBytes: batch.host.totalBytes,
      hostMemoryAvailableBytes: batch.host.availableBytes,
      hostMemoryUsedPercent: batch.host.usedPercent,
      hostMemorySource: batch.host.source,
      memoryLimitMb: policy.memoryLimitMb,
      memoryPressureHighPercent: policy.memoryPressureHighPercent,
      memoryPressureLowPercent: policy.memoryPressureLowPercent,
    };
  }

  private buildPressureSnapshotFromSummary(
    memoryPressure: SessionPressureMemorySummary,
    now: number,
    policy: SessionPolicyConfig,
  ): SessionPressureSnapshot {
    const candidates = this.collectReclaimCandidateInputs(now);
    const quotaCandidates = rankReclaimCandidates(candidates, {
      trigger: "quota",
    });
    const memoryTrigger: ReclaimTrigger =
      memoryPressure.state === "critical"
        ? "memory_critical"
        : "memory_pressure";
    const memoryCandidates = rankReclaimCandidates(candidates, {
      trigger: memoryTrigger,
      reclaimRetainedOnCritical: policy.reclaimRetainedOnCritical,
    });
    const consoleReservedActive =
      this.findConsoleReservedSessionId() !== null ||
      this.pendingConsoleReservedStart;

    return {
      sampledAt: memoryPressure.sampledAt,
      maxSessions: policy.maxManaged,
      activeSlots: this.activeSlotCount(),
      normalActiveSlots: this.normalActiveSlotCount(),
      consoleReservedActive,
      tierCounts: this.computeTierCounts(now),
      blockedSummary: this.computeBlockedCapacitySummary(now),
      memoryPressure,
      quotaCandidates,
      memoryCandidates,
      recentReclaims: this.getRecentReclaims(),
    };
  }

  async getPressureSnapshot(options?: {
    readonly refreshMemory?: boolean;
    readonly sampleMemory?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<SessionPressureSnapshot> {
    this.ensureMemoryMonitorArmed();
    const now = this.nowMs();
    const prune = this.pruneStaleViewportAttachments(now);
    if (prune.changed) {
      void this.ctx.persist();
    }
    const policy = this.getPolicyConfig();
    const batch =
      options?.sampleMemory === false
        ? (this.lastMemoryBatch ?? {
            sampledAt: new Date(now).toISOString(),
            daemonRssBytes: process.memoryUsage().rss,
            host: {
              totalBytes: null,
              availableBytes: null,
              usedPercent: null,
              sampledAt: new Date(now).toISOString(),
              source: "unavailable" as const,
            },
            sessions: new Map(),
          })
        : await this.refreshSessionMemorySamples({
            bypassCache: options?.refreshMemory === true,
            signal: options?.signal,
          });
    const memoryPressure = this.evaluatePressureFromBatch(batch, policy);
    return this.buildPressureSnapshotFromSummary(
      memoryPressure,
      this.nowMs(),
      policy,
    );
  }

  async evaluateMemoryPressure(options?: {
    readonly bypassCache?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly skipped: boolean;
    readonly state: MemoryPressureState;
    readonly reclaimed: readonly ReclaimEventRecord[];
    readonly snapshot: SessionPressureSnapshot;
  }> {
    if (
      this.memoryPressureCycleRunning ||
      this.disposed ||
      this.ctx.isShuttingDown()
    ) {
      const now = this.nowMs();
      const policy = this.getPolicyConfig();
      const fallbackBatch: MemorySnapshotBatch = this.lastMemoryBatch ?? {
        sampledAt: new Date(now).toISOString(),
        daemonRssBytes: process.memoryUsage().rss,
        host: {
          totalBytes: null,
          availableBytes: null,
          usedPercent: null,
          sampledAt: new Date(now).toISOString(),
          source: "unavailable",
        },
        sessions: new Map(),
      };
      const memoryPressure = this.evaluatePressureFromBatch(
        fallbackBatch,
        policy,
      );
      return {
        skipped: true,
        state: this.combinedPressureState,
        reclaimed: [],
        snapshot: this.buildPressureSnapshotFromSummary(
          memoryPressure,
          now,
          policy,
        ),
      };
    }

    this.memoryPressureCycleRunning = true;
    try {
      const initialSnapshot = await this.getPressureSnapshot({
        refreshMemory: options?.bypassCache ?? true,
        ...(options?.signal ? { signal: options.signal } : {}),
      });

      let currentState = initialSnapshot.memoryPressure.state;
      if (currentState === "normal") {
        return {
          skipped: false,
          state: "normal",
          reclaimed: [],
          snapshot: initialSnapshot,
        };
      }

      const now = this.nowMs();
      if (
        this.lastMemoryReclaimAtMs !== null &&
        now - this.lastMemoryReclaimAtMs < DEFAULT_RECLAIM_COOLDOWN_MS
      ) {
        return {
          skipped: true,
          state: currentState,
          reclaimed: [],
          snapshot: initialSnapshot,
        };
      }

      const reclaimed: ReclaimEventRecord[] = [];
      let normalReclaimed = 0;
      let retainedReclaimed = 0;
      let attemptedAny = false;
      const attemptedSessionIds = new Set<string>();

      for (;;) {
        if (
          this.isDisposed() ||
          this.ctx.isShuttingDown() ||
          options?.signal?.aborted
        ) {
          break;
        }

        if (attemptedAny) {
          const updatedBatch = await this.refreshSessionMemorySamples({
            bypassCache: true,
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          const updatedPressure = this.evaluatePressureFromBatch(
            updatedBatch,
            this.getPolicyConfig(),
          );
          currentState = updatedPressure.state;
          if (currentState === "normal") {
            break;
          }
        }

        const latestPolicy = this.getPolicyConfig();
        const cycleNow = this.nowMs();
        const prune = this.pruneStaleViewportAttachments(cycleNow);
        if (prune.changed) {
          void this.ctx.persist();
        }

        const candidates = this.collectReclaimCandidateInputs(cycleNow);
        const normalRanked = rankReclaimCandidates(candidates, {
          trigger: "memory_pressure",
        }).filter((c) => !attemptedSessionIds.has(c.sessionId));

        let selected: ReclaimCandidateExplanation | undefined;
        let selectedTier: "background_reclaimable" | "background_retained" =
          "background_reclaimable";

        if (
          normalReclaimed < MAX_RECLAIM_PER_CYCLE &&
          normalRanked.length > 0
        ) {
          selected = normalRanked[0];
          selectedTier = "background_reclaimable";
        } else if (
          currentState === "critical" &&
          latestPolicy.reclaimRetainedOnCritical &&
          retainedReclaimed < MAX_RETAINED_RECLAIM_ON_CRITICAL
        ) {
          const allNormalRemaining = rankReclaimCandidates(candidates, {
            trigger: "memory_pressure",
          });
          if (allNormalRemaining.length === 0) {
            const criticalRanked = rankReclaimCandidates(candidates, {
              trigger: "memory_critical",
              reclaimRetainedOnCritical: true,
            }).filter(
              (c) =>
                c.lifecycleTier === "background_retained" &&
                !attemptedSessionIds.has(c.sessionId),
            );
            selected = criticalRanked[0];
            selectedTier = "background_retained";
          }
        }

        if (!selected) {
          break;
        }

        const victim = this.ctx.sessions.get(selected.sessionId);
        if (!victim || victim.reclaimInProgress) {
          attemptedSessionIds.add(selected.sessionId);
          continue;
        }

        victim.reclaimInProgress = true;
        const claimedEpoch = victim.lifecycleEpoch;
        attemptedAny = true;
        attemptedSessionIds.add(victim.sessionId);

        let res: {
          readonly outcome: ReclaimOutcome;
          readonly event: ReclaimEventRecord;
        };
        try {
          res = await this.reclaimSession(victim.sessionId, {
            trigger:
              currentState === "critical"
                ? "memory_critical"
                : "memory_pressure",
            claimedEpoch,
            reclaimRetainedOnCritical: latestPolicy.reclaimRetainedOnCritical,
            alreadyClaimed: true,
          });
        } finally {
          victim.reclaimInProgress = false;
        }

        reclaimed.push(res.event);
        if (
          res.outcome === "graceful" ||
          res.outcome === "force_killed" ||
          res.outcome === "exited_abnormally"
        ) {
          if (selectedTier === "background_retained") {
            retainedReclaimed += 1;
          } else {
            normalReclaimed += 1;
          }
        }
      }

      if (attemptedAny) {
        this.lastMemoryReclaimAtMs = this.nowMs();
      }

      const finalSnapshot = await this.getPressureSnapshot({
        refreshMemory: false,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      return {
        skipped: false,
        state: finalSnapshot.memoryPressure.state,
        reclaimed,
        snapshot: finalSnapshot,
      };
    } finally {
      this.memoryPressureCycleRunning = false;
    }
  }
}

export { DEFAULT_LAUNCH_ATTACH_GRACE_MS, DEFAULT_VIEWPORT_IDLE_TTL_MS };
