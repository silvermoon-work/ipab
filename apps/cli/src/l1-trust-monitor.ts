import { setTimeout as delay } from "node:timers/promises";
import {
  KernelApiError,
  type KernelClient,
  type KernelSseEvent,
  type Verdict,
} from "@ipab/kernel-client";
import type {
  LaunchGrantRecord,
  L1Store,
  OwnerKind,
  RunRecord,
} from "./l1-store.js";

export type LaunchGateDenyReason =
  | "missing_grant"
  | "grant_mismatch"
  | "trust_unavailable"
  | "untrusted"
  | "grant_stale";

export type LaunchGateResult =
  | {
      readonly allowed: true;
      readonly grant: LaunchGrantRecord;
      readonly verdict: Verdict;
    }
  | {
      readonly allowed: false;
      readonly reason: LaunchGateDenyReason;
      readonly message: string;
      readonly grant?: LaunchGrantRecord;
      readonly verdict?: Verdict;
    };

export interface LaunchGateRequest {
  readonly ownerKind: OwnerKind;
  readonly ownerId: string;
  readonly deviceId: string;
  readonly appCid: string;
  readonly argv: readonly string[];
  readonly contractVersion?: string;
}

export interface TrustChangedTrigger {
  readonly revision?: string;
  readonly epoch?: string;
  readonly generation?: string;
}

export interface TrustScanSummary {
  readonly evaluatedAppCids: readonly string[];
  readonly trustUnavailable: boolean;
  readonly blockedRunIds: readonly string[];
  readonly killedSessionIds: readonly string[];
  readonly revokedGrantIds: readonly string[];
}

export type TrustMonitorMode = "sse" | "fallback_poll";

export interface L1TrustMonitorOptions {
  readonly store: L1Store;
  readonly client: Pick<KernelClient, "trust" | "session" | "subscribeEvents">;
  readonly deviceId: string;
  readonly fallbackPollIntervalMs?: number;
  readonly fullSweepIntervalMs?: number;
  readonly reconnectDelayMs?: number;
  readonly onTrustUnavailableChanged?: (unavailable: boolean) => void;
  readonly onScanCompleted?: (summary: TrustScanSummary) => void;
  readonly onModeChanged?: (mode: TrustMonitorMode) => void;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_FALLBACK_POLL_INTERVAL_MS = 2_000;
const DEFAULT_FULL_SWEEP_INTERVAL_MS = 30_000;
const DEFAULT_RECONNECT_DELAY_MS = 500;
const ACTIVE_RUN_STATUSES = [
  "intent",
  "starting",
  "running",
  "stopping",
] as const;

function argvEquals(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isTrustUnavailableError(err: unknown): boolean {
  if (err instanceof KernelApiError) {
    return err.code === "trust.unavailable" || err.code === "kernel.busy";
  }
  // Network/IPC disconnects or timeouts must not be misclassified as revocation.
  return true;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await delay(ms, undefined, signal ? { signal } : undefined);
}

/**
 * Dual-gate launch verification:
 * 1. Local `launch_grant` exact match (deviceId, appCid, exact ordered argv, contractVersion)
 * 2. Live L0 `trust.evaluate({ appCid, deviceId })` returning `trusted: true` with matching `epoch` & `barrier`
 *
 * Strictly distinguishes `trust.unavailable` (pauses new launches without revoking) from revocation/staleness.
 */
export async function verifyLaunchGates(
  store: L1Store,
  client: Pick<KernelClient, "trust">,
  req: LaunchGateRequest,
  options: { signal?: AbortSignal } = {},
): Promise<LaunchGateResult> {
  const grant = store.getActiveLaunchGrant(req.ownerKind, req.ownerId);
  if (!grant) {
    return {
      allowed: false,
      reason: "missing_grant",
      message: `No active launch grant for ${req.ownerKind} "${req.ownerId}".`,
    };
  }

  const expectedContract = req.contractVersion ?? grant.contractVersion;
  if (
    grant.deviceId !== req.deviceId ||
    grant.appCid !== req.appCid ||
    grant.contractVersion !== expectedContract ||
    !argvEquals(grant.argv, req.argv)
  ) {
    return {
      allowed: false,
      reason: "grant_mismatch",
      message: `Launch grant "${grant.grantId}" does not match requested deviceId/appCid/argv/contractVersion.`,
      grant,
    };
  }

  let verdict: Verdict;
  try {
    verdict = await client.trust.evaluate(
      { appCid: req.appCid, deviceId: req.deviceId },
      options.signal ? { signal: options.signal } : undefined,
    );
  } catch (err) {
    if (isTrustUnavailableError(err)) {
      return {
        allowed: false,
        reason: "trust_unavailable",
        message: `Trust evaluation unavailable: ${err instanceof Error ? err.message : String(err)}`,
        grant,
      };
    }
    throw err;
  }

  if (!verdict.trusted) {
    return {
      allowed: false,
      reason: "untrusted",
      message: `Kernel trust verdict denied app "${req.appCid}" on device "${req.deviceId}".`,
      grant,
      verdict,
    };
  }

  if (
    verdict.epoch !== grant.approvedEpoch ||
    verdict.barrier !== grant.approvedBarrier
  ) {
    return {
      allowed: false,
      reason: "grant_stale",
      message: `Launch grant "${grant.grantId}" epoch/barrier (${grant.approvedEpoch}/${grant.approvedBarrier}) no longer matches current verdict (${verdict.epoch}/${verdict.barrier}).`,
      grant,
      verdict,
    };
  }

  return { allowed: true, grant, verdict };
}

/**
 * Real-time trust revocation monitor & immediate kill-switch.
 * - Supports `trust.changed` SSE topic with coalesced serial scans by deduplicated `appCid`.
 * - Auto-degrades to `session.stateChanged` + 2s periodic `trust.evaluate` fallback on L0 0.1.0 (`400`).
 * - Always retains a 30s full re-verification sweep.
 * - Separates `trust.unavailable` (pauses launches, never kills) from confirmed revocation/staleness (immediate `session.kill`).
 */
export class L1TrustMonitor {
  private readonly store: L1Store;
  private readonly client: Pick<
    KernelClient,
    "trust" | "session" | "subscribeEvents"
  >;
  private readonly deviceId: string;
  private readonly fallbackPollIntervalMs: number;
  private readonly fullSweepIntervalMs: number;
  private readonly reconnectDelayMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onTrustUnavailableChanged:
    ((unavailable: boolean) => void) | undefined;
  private readonly onScanCompleted:
    ((summary: TrustScanSummary) => void) | undefined;
  private readonly onModeChanged:
    ((mode: TrustMonitorMode) => void) | undefined;

  private mode: TrustMonitorMode = "sse";
  private trustUnavailable = false;
  private abortController: AbortController | null = null;
  private backgroundTasks: Promise<void>[] = [];

  private scanInFlight: Promise<TrustScanSummary> | null = null;
  private rescanPending = false;
  private latestPendingRevision: string | null = null;

  constructor(options: L1TrustMonitorOptions) {
    this.store = options.store;
    this.client = options.client;
    this.deviceId = options.deviceId;
    this.fallbackPollIntervalMs =
      options.fallbackPollIntervalMs ?? DEFAULT_FALLBACK_POLL_INTERVAL_MS;
    this.fullSweepIntervalMs =
      options.fullSweepIntervalMs ?? DEFAULT_FULL_SWEEP_INTERVAL_MS;
    this.reconnectDelayMs =
      options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.sleep = options.sleep ?? defaultSleep;
    this.onTrustUnavailableChanged = options.onTrustUnavailableChanged;
    this.onScanCompleted = options.onScanCompleted;
    this.onModeChanged = options.onModeChanged;
  }

  getMode(): TrustMonitorMode {
    return this.mode;
  }

  isTrustUnavailable(): boolean {
    return this.trustUnavailable;
  }

  start(): void {
    if (this.abortController) return;
    const ac = new AbortController();
    this.abortController = ac;
    this.backgroundTasks = [
      this.runEventLoop(ac.signal),
      this.runFullSweepLoop(ac.signal),
    ];
  }

  async stop(): Promise<void> {
    const ac = this.abortController;
    if (!ac) return;
    this.abortController = null;
    ac.abort();
    await Promise.allSettled(this.backgroundTasks);
    this.backgroundTasks = [];
    if (this.scanInFlight) {
      await Promise.allSettled([this.scanInFlight]);
    }
  }

  /**
   * Coalesce concurrent `trust.changed` triggers into single-round serial scans.
   */
  triggerScan(trigger?: TrustChangedTrigger): Promise<TrustScanSummary> {
    if (trigger?.revision !== undefined) {
      this.latestPendingRevision = trigger.revision;
      if (this.store.getWorkspace()) {
        this.store.updateWorkspaceState({
          trustPendingRevision: trigger.revision,
        });
      }
    }

    if (this.scanInFlight) {
      this.rescanPending = true;
      return this.scanInFlight;
    }

    const runner = this.executeSerialScanLoop();
    this.scanInFlight = runner;
    return runner;
  }

  private hasPendingRescan(): boolean {
    return this.rescanPending;
  }

  private isAborted(signal: AbortSignal): boolean {
    return signal.aborted;
  }

  private async executeSerialScanLoop(): Promise<TrustScanSummary> {
    try {
      let lastSummary: TrustScanSummary;
      do {
        this.rescanPending = false;
        const targetRevision = this.latestPendingRevision;
        lastSummary = await this.scanOnce(this.abortController?.signal);
        if (
          !this.hasPendingRescan() &&
          targetRevision !== null &&
          targetRevision === this.latestPendingRevision &&
          !lastSummary.trustUnavailable &&
          this.store.getWorkspace()
        ) {
          this.latestPendingRevision = null;
          this.store.updateWorkspaceState({ trustPendingRevision: null });
        }
      } while (
        this.hasPendingRescan() &&
        !this.abortController?.signal.aborted
      );
      return lastSummary;
    } finally {
      this.scanInFlight = null;
    }
  }

  /**
   * Perform a single-round serial trust evaluation over all deduplicated active `appCid`s.
   */
  async scanOnce(signal?: AbortSignal): Promise<TrustScanSummary> {
    const activeRuns = this.store.listRuns({ statuses: ACTIVE_RUN_STATUSES });
    const activeGrants = this.store.listActiveLaunchGrants();

    const uniqueAppCids = new Set<string>();
    for (const run of activeRuns) uniqueAppCids.add(run.appCid);
    for (const grant of activeGrants) uniqueAppCids.add(grant.appCid);

    const evaluatedAppCids = [...uniqueAppCids].sort();
    const blockedRunIds: string[] = [];
    const killedSessionIds: string[] = [];
    const revokedGrantIds: string[] = [];
    let anyUnavailable = false;

    for (const appCid of evaluatedAppCids) {
      if (signal?.aborted) break;

      let verdict: Verdict;
      try {
        verdict = await this.client.trust.evaluate(
          { appCid, deviceId: this.deviceId },
          signal ? { signal } : undefined,
        );
      } catch (err) {
        if (isTrustUnavailableError(err)) {
          anyUnavailable = true;
          // Never revoke or kill when trust subsystem is unavailable.
          continue;
        }
        throw err;
      }

      const affectedRuns: RunRecord[] = activeRuns.filter(
        (run) =>
          run.appCid === appCid &&
          (!verdict.trusted ||
            run.approvedEpoch !== verdict.epoch ||
            run.approvedBarrier !== verdict.barrier),
      );
      const staleGrants: LaunchGrantRecord[] = activeGrants.filter(
        (grant) =>
          grant.appCid === appCid &&
          (!verdict.trusted ||
            grant.approvedEpoch !== verdict.epoch ||
            grant.approvedBarrier !== verdict.barrier),
      );

      if (affectedRuns.length === 0 && staleGrants.length === 0) {
        continue;
      }

      const reason = verdict.trusted
        ? "trust_epoch_or_barrier_changed"
        : "trust_revoked";

      this.store.transaction(() => {
        for (const grant of staleGrants) {
          if (this.store.revokeLaunchGrant(grant.grantId, reason)) {
            revokedGrantIds.push(grant.grantId);
          }
        }
        for (const run of affectedRuns) {
          this.store.updateRun(run.runId, {
            status: "blocked_trust",
            stopIntent: "trust_revoke",
            exitAttribution: reason,
          });
          blockedRunIds.push(run.runId);
          if (run.ownerKind === "service") {
            if (this.store.getServiceRuntime(run.ownerId)) {
              this.store.updateServiceRuntime(run.ownerId, {
                status: "blocked_trust",
                lastError: reason,
              });
            }
          } else {
            if (this.store.getActivity(run.ownerId)) {
              this.store.updateActivity(run.ownerId, {
                lifecycle: "blocked_trust",
              });
            }
          }
        }
      });

      // Immediately kill all affected sessions with zero grace period.
      for (const run of affectedRuns) {
        if (!run.sessionId) continue;
        try {
          await this.client.session.kill(
            { sessionId: run.sessionId },
            signal ? { signal } : undefined,
          );
          killedSessionIds.push(run.sessionId);
        } catch (err) {
          if (
            err instanceof KernelApiError &&
            (err.code === "session.notFound" ||
              err.code === "session.notRunning")
          ) {
            continue;
          }
          // Best-effort kill; reconciler/next sweep will enforce if transport failed.
        }
      }
    }

    this.setTrustUnavailable(anyUnavailable);
    const summary: TrustScanSummary = {
      evaluatedAppCids,
      trustUnavailable: anyUnavailable,
      blockedRunIds,
      killedSessionIds,
      revokedGrantIds,
    };
    this.onScanCompleted?.(summary);
    return summary;
  }

  private setTrustUnavailable(unavailable: boolean): void {
    if (this.trustUnavailable !== unavailable) {
      this.trustUnavailable = unavailable;
      this.onTrustUnavailableChanged?.(unavailable);
    }
  }

  private setMode(mode: TrustMonitorMode): void {
    if (this.mode !== mode) {
      this.mode = mode;
      this.onModeChanged?.(mode);
    }
  }

  private async runEventLoop(signal: AbortSignal): Promise<void> {
    let fallbackPollTask: Promise<void> | null = null;

    while (!this.isAborted(signal)) {
      const topics =
        this.mode === "sse"
          ? ["trust.changed", "session.stateChanged"]
          : ["session.stateChanged"];

      try {
        for await (const ev of this.client.subscribeEvents({
          topics,
          sessions: ["*"],
          signal,
        })) {
          if (this.isAborted(signal)) break;
          const eventName = (ev as { event: string }).event;
          if (eventName === "trust.changed") {
            const payload = (ev as { data?: TrustChangedTrigger }).data;
            void this.triggerScan(payload);
          } else {
            this.handleSessionEvent(ev);
          }
        }
      } catch (err) {
        if (this.isAborted(signal)) break;
        if (
          this.mode === "sse" &&
          err instanceof KernelApiError &&
          (err.httpStatus === 400 || err.code === "protocol.invalidRequest")
        ) {
          // L0 0.1.0 transitional degradation: switch to session.stateChanged + 2s polling fallback.
          this.setMode("fallback_poll");
          fallbackPollTask ??= this.runFallbackPollLoop(signal);
          continue;
        }
      }

      if (this.isAborted(signal)) break;
      try {
        await this.sleep(this.reconnectDelayMs, signal);
      } catch {
        break;
      }
    }

    if (fallbackPollTask) {
      await Promise.allSettled([fallbackPollTask]);
    }
  }

  private handleSessionEvent(ev: KernelSseEvent): void {
    if (
      ev.event === "session.stateChanged" &&
      ev.data.state.kind === "running"
    ) {
      void this.triggerScan();
    }
  }

  private async runFallbackPollLoop(signal: AbortSignal): Promise<void> {
    while (!this.isAborted(signal)) {
      try {
        await this.triggerScan();
      } catch {
        // Ignore transient poll errors; next tick will retry.
      }
      if (this.isAborted(signal)) break;
      try {
        await this.sleep(this.fallbackPollIntervalMs, signal);
      } catch {
        break;
      }
    }
  }

  private async runFullSweepLoop(signal: AbortSignal): Promise<void> {
    while (!this.isAborted(signal)) {
      try {
        await this.sleep(this.fullSweepIntervalMs, signal);
      } catch {
        break;
      }
      if (this.isAborted(signal)) break;
      try {
        await this.triggerScan();
      } catch {
        // Ignore transient sweep errors; next sweep will retry.
      }
    }
  }
}
