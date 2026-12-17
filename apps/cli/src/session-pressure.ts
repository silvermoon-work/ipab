import type { SessionPolicyConfig } from "./config.js";
import type {
  HostMemorySnapshot,
  MemorySampleSource,
} from "./process-memory.js";

export const DEFAULT_LAUNCH_ATTACH_GRACE_MS = 15_000;
export const DEFAULT_VIEWPORT_IDLE_TTL_MS = 300_000;
export const DEFAULT_VIEWPORT_SWEEP_INTERVAL_MS = 30_000;
export const DEFAULT_RECLAIM_COOLDOWN_MS = 30_000;
export const MAX_RECLAIM_PER_CYCLE = 2;
export const MAX_RETAINED_RECLAIM_ON_CRITICAL = 1;
export const MAX_RECENT_RECLAIM_EVENTS = 50;
export const BUDGET_EXIT_HIGH_RATIO = 0.85;
export const BUDGET_CRITICAL_RATIO = 1.15;

export const DEFAULT_SESSION_POLICY_CONFIG: SessionPolicyConfig = Object.freeze(
  {
    maxManaged: 8,
    idleTimeoutMs: 600_000,
    viewportIdleTtlMs: DEFAULT_VIEWPORT_IDLE_TTL_MS,
    memoryLimitMb: null,
    memoryPressureHighPercent: null,
    memoryPressureLowPercent: 80,
    memorySampleIntervalMs: 30_000,
    reclaimNegotiationTimeoutMs: 3_000,
    reclaimExitGraceMs: 2_000,
    retentionDefaultTtlSeconds: 1_800,
    retentionMaxTtlSeconds: 86_400,
    reclaimRetainedOnCritical: false,
  },
);

export type SessionLifecycleTier =
  "foreground" | "background_retained" | "background_reclaimable";

export type ReclaimTrigger =
  "quota" | "memory_pressure" | "memory_critical" | "manual";

export type ReclaimOutcome =
  | "graceful"
  | "force_killed"
  | "exited_abnormally"
  | "aborted_reattached"
  | "aborted_retained"
  | "aborted_user_close"
  | "skipped_ineligible"
  | "uncertain";

export type MemoryPressureState = "normal" | "high" | "critical";

export interface BlockedCapacitySummary {
  readonly foreground: number;
  readonly backgroundRetained: number;
  readonly cliOrigin: number;
  readonly starting: number;
  readonly closing: number;
  readonly disconnectedOwned: number;
}

export interface SessionTierCounts {
  readonly foreground: number;
  readonly backgroundRetained: number;
  readonly backgroundReclaimable: number;
}

export interface ReclaimEventNegotiationSummary {
  readonly outcome: string;
  readonly decision: string;
  readonly appReason: string | null;
  readonly appCode: string | null;
  readonly timeoutPhase: string | null;
  readonly usedLegacyFallback: boolean;
}

export interface ReclaimEventRecord {
  readonly eventId: string;
  readonly timestamp: string;
  readonly sessionId: string;
  readonly appCid: string | null;
  readonly trigger: ReclaimTrigger;
  readonly lifecycleTier: SessionLifecycleTier | null;
  readonly memoryBytes: number | null;
  readonly memorySource: MemorySampleSource;
  readonly negotiation: ReclaimEventNegotiationSummary | null;
  readonly outcome: ReclaimOutcome;
  readonly finalStatus: string;
  readonly error: string | null;
}

export interface ReclaimCandidateInput {
  readonly sessionId: string;
  readonly origin: "daemon" | "cli";
  readonly status: string;
  readonly hasManagedApp: boolean;
  readonly reclaimInProgress: boolean;
  readonly isConsoleReserved: boolean;
  readonly lifecycleTier: SessionLifecycleTier | null;
  readonly consumesSlot: boolean;
  readonly memoryBytes: number | null;
  readonly memorySource: MemorySampleSource;
  readonly idleSinceMs: number;
}

export interface ReclaimCandidateExplanation {
  readonly rank: number;
  readonly sessionId: string;
  readonly lifecycleTier: "background_reclaimable" | "background_retained";
  readonly consumesSlot: boolean;
  readonly memoryBytes: number | null;
  readonly memorySource: MemorySampleSource;
  readonly idleSinceMs: number;
  readonly reasonSummary: string;
}

export type ReclaimCandidateEntry = ReclaimCandidateExplanation;

export interface SessionPressureMemorySummary {
  readonly state: MemoryPressureState;
  readonly budgetState: MemoryPressureState;
  readonly hostState: MemoryPressureState;
  readonly sampledAt: string;
  readonly daemonRssBytes: number;
  readonly managedSessionsMemoryBytes: number;
  readonly knownMemorySessions: number;
  readonly unknownMemorySessions: number;
  readonly hostMemoryTotalBytes: number | null;
  readonly hostMemoryAvailableBytes: number | null;
  readonly hostMemoryUsedPercent: number | null;
  readonly hostMemorySource: HostMemorySnapshot["source"];
  readonly memoryLimitMb: number | null;
  readonly memoryPressureHighPercent: number | null;
  readonly memoryPressureLowPercent: number;
}

export interface SessionPressureSnapshot {
  readonly sampledAt: string;
  readonly maxSessions: number;
  readonly activeSlots: number;
  readonly normalActiveSlots: number;
  readonly consoleReservedActive: boolean;
  readonly tierCounts: SessionTierCounts;
  readonly blockedSummary: BlockedCapacitySummary;
  readonly memoryPressure: SessionPressureMemorySummary;
  readonly quotaCandidates: readonly ReclaimCandidateExplanation[];
  readonly memoryCandidates: readonly ReclaimCandidateExplanation[];
  readonly recentReclaims: readonly ReclaimEventRecord[];
}

export interface RankReclaimCandidatesOptions {
  readonly trigger: ReclaimTrigger;
  readonly reclaimRetainedOnCritical?: boolean;
}

export function pressureRank(state: MemoryPressureState): number {
  if (state === "critical") return 2;
  if (state === "high") return 1;
  return 0;
}

export function maxPressureState(
  a: MemoryPressureState,
  b: MemoryPressureState,
): MemoryPressureState {
  return pressureRank(a) >= pressureRank(b) ? a : b;
}

export function evaluateBudgetHysteresis(
  previous: MemoryPressureState,
  managedBytes: number,
  memoryLimitMb: number | null,
): MemoryPressureState {
  if (
    memoryLimitMb === null ||
    !Number.isFinite(memoryLimitMb) ||
    memoryLimitMb <= 0 ||
    !Number.isFinite(managedBytes) ||
    managedBytes < 0
  ) {
    return "normal";
  }

  const limitBytes = memoryLimitMb * 1024 * 1024;
  const exitHighBytes = limitBytes * BUDGET_EXIT_HIGH_RATIO;
  const criticalBytes = limitBytes * BUDGET_CRITICAL_RATIO;

  if (managedBytes >= criticalBytes) {
    return "critical";
  }
  if (previous === "critical") {
    if (managedBytes >= limitBytes) return "critical";
    if (managedBytes >= exitHighBytes) return "high";
    return "normal";
  }
  if (previous === "high") {
    return managedBytes < exitHighBytes ? "normal" : "high";
  }
  return managedBytes >= limitBytes ? "high" : "normal";
}

export function evaluateHostHysteresis(
  previous: MemoryPressureState,
  hostUsedPercent: number | null,
  highPercent: number | null,
  lowPercent: number,
): MemoryPressureState {
  if (
    highPercent === null ||
    !Number.isFinite(highPercent) ||
    hostUsedPercent === null ||
    !Number.isFinite(hostUsedPercent)
  ) {
    return "normal";
  }

  const effectiveLow =
    lowPercent >= highPercent ? Math.max(40, highPercent - 5) : lowPercent;
  const criticalPercent = Math.min(99, highPercent + 5);

  if (hostUsedPercent >= criticalPercent) {
    return "critical";
  }
  if (previous === "critical") {
    if (hostUsedPercent >= highPercent) return "critical";
    if (hostUsedPercent >= effectiveLow) return "high";
    return "normal";
  }
  if (previous === "high") {
    return hostUsedPercent < effectiveLow ? "normal" : "high";
  }
  return hostUsedPercent >= highPercent ? "high" : "normal";
}

function formatMemoryForSummary(
  memoryBytes: number | null,
  memorySource: MemorySampleSource,
): string {
  if (memoryBytes === null) {
    return `memory=unknown (${memorySource}, fallback=LRU)`;
  }
  const mib = memoryBytes / (1024 * 1024);
  return `memory=${mib.toFixed(1)} MiB (${memorySource})`;
}

function tierPriority(
  tier: "background_reclaimable" | "background_retained",
): number {
  return tier === "background_reclaimable" ? 0 : 1;
}

export function rankReclaimCandidates(
  candidates: readonly ReclaimCandidateInput[],
  options: RankReclaimCandidatesOptions,
): ReclaimCandidateExplanation[] {
  const { trigger, reclaimRetainedOnCritical = false } = options;

  const eligible: Array<
    ReclaimCandidateInput & {
      readonly lifecycleTier: "background_reclaimable" | "background_retained";
    }
  > = [];

  for (const candidate of candidates) {
    if (candidate.origin !== "daemon") continue;
    if (candidate.status !== "active" && candidate.status !== "detached") {
      continue;
    }
    if (!candidate.hasManagedApp) continue;
    if (candidate.reclaimInProgress) continue;
    if (candidate.isConsoleReserved) continue;
    if (
      candidate.lifecycleTier !== "background_reclaimable" &&
      candidate.lifecycleTier !== "background_retained"
    ) {
      continue;
    }

    if (trigger === "quota") {
      if (!candidate.consumesSlot) continue;
      if (candidate.lifecycleTier !== "background_reclaimable") continue;
    } else if (trigger === "memory_pressure") {
      if (candidate.lifecycleTier !== "background_reclaimable") continue;
    } else if (trigger === "memory_critical") {
      if (
        candidate.lifecycleTier === "background_retained" &&
        !reclaimRetainedOnCritical
      ) {
        continue;
      }
    }

    eligible.push(
      candidate as ReclaimCandidateInput & {
        readonly lifecycleTier:
          "background_reclaimable" | "background_retained";
      },
    );
  }

  eligible.sort((a, b) => {
    const tierDiff =
      tierPriority(a.lifecycleTier) - tierPriority(b.lifecycleTier);
    if (tierDiff !== 0) return tierDiff;

    const aKnown = a.memoryBytes !== null ? 0 : 1;
    const bKnown = b.memoryBytes !== null ? 0 : 1;
    if (aKnown !== bKnown) return aKnown - bKnown;

    if (a.memoryBytes !== null && b.memoryBytes !== null) {
      const memDiff = b.memoryBytes - a.memoryBytes;
      if (memDiff !== 0) return memDiff;
    }

    const lruDiff = a.idleSinceMs - b.idleSinceMs;
    if (lruDiff !== 0) return lruDiff;

    if (a.sessionId < b.sessionId) return -1;
    if (a.sessionId > b.sessionId) return 1;
    return 0;
  });

  return eligible.map((item, index) => {
    const idleIso = Number.isFinite(item.idleSinceMs)
      ? new Date(item.idleSinceMs).toISOString()
      : "unknown";
    const reasonSummary = [
      `trigger=${trigger}`,
      `tier=${item.lifecycleTier}`,
      formatMemoryForSummary(item.memoryBytes, item.memorySource),
      `idleSince=${idleIso}`,
      item.consumesSlot ? "slot=yes" : "slot=no",
    ].join(", ");

    return {
      rank: index + 1,
      sessionId: item.sessionId,
      lifecycleTier: item.lifecycleTier,
      consumesSlot: item.consumesSlot,
      memoryBytes: item.memoryBytes,
      memorySource: item.memorySource,
      idleSinceMs: item.idleSinceMs,
      reasonSummary,
    };
  });
}
