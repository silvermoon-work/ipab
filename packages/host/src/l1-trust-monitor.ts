import { setTimeout as delay } from "node:timers/promises";
import {
  KernelApiError,
  type Cursor,
  type KernelClient,
  type KernelSseEvent,
  type TrustChangedEvent,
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

export type TrustChangedTrigger = Partial<TrustChangedEvent>;

export interface TrustScanSummary {
  readonly evaluatedAppCids: readonly string[];
  readonly trustUnavailable: boolean;
  readonly blockedRunIds: readonly string[];
  readonly killedSessionIds: readonly string[];
  readonly revokedGrantIds: readonly string[];
}

export interface L1TrustMonitorOptions {
  readonly store: L1Store;
  readonly client: Pick<KernelClient, "trust" | "session" | "subscribeEvents">;
  readonly deviceId: string;
  readonly fullSweepIntervalMs?: number;
  readonly reconnectDelayMs?: number;
  readonly onTrustUnavailableChanged?: (unavailable: boolean) => void;
  readonly onTrustChanged?: (trigger?: TrustChangedTrigger) => void;
  readonly onScanCompleted?: (summary: TrustScanSummary) => void;
  readonly onActivityTrustRevoked?: (activityId: string, runId: string) => void;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_FULL_SWEEP_INTERVAL_MS = 30_000;
const DEFAULT_RECONNECT_DELAY_MS = 500;
const ACTIVE_RUN_STATUSES = [
  "intent",
  "starting",
  "running",
  "stopping",
  "start_unknown",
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
 * - Subscribes to strongly-typed `trust.changed` & `session.stateChanged` SSE topics with cursor resume.
 * - Recovers from `409 events.invalidCursor` gaps and reconnects by resetting cursor and triggering a full scan.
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
  private readonly fullSweepIntervalMs: number;
  private readonly reconnectDelayMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onTrustUnavailableChanged:
    ((unavailable: boolean) => void) | undefined;
  private readonly onTrustChanged:
    ((trigger?: TrustChangedTrigger) => void) | undefined;
  private readonly onScanCompleted:
    ((summary: TrustScanSummary) => void) | undefined;
  private readonly onActivityTrustRevoked:
    ((activityId: string, runId: string) => void) | undefined;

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
    this.fullSweepIntervalMs =
      options.fullSweepIntervalMs ?? DEFAULT_FULL_SWEEP_INTERVAL_MS;
    this.reconnectDelayMs =
      options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.sleep = options.sleep ?? defaultSleep;
    this.onTrustUnavailableChanged = options.onTrustUnavailableChanged;
    this.onTrustChanged = options.onTrustChanged;
    this.onScanCompleted = options.onScanCompleted;
    this.onActivityTrustRevoked = options.onActivityTrustRevoked;
  }

  isTrustUnavailable(): boolean {
    return this.trustUnavailable;
  }

  start(options?: { readonly skipInitialScan?: boolean }): void {
    if (this.abortController) return;
    const ac = new AbortController();
    this.abortController = ac;
    if (!options?.skipInitialScan) {
      void this.triggerScan();
    }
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
    this.onTrustChanged?.(trigger);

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

    if (
      evaluatedAppCids.length === 0 &&
      !signal?.aborted &&
      typeof this.client.trust.inspect === "function"
    ) {
      try {
        await this.client.trust.inspect(signal ? { signal } : undefined);
      } catch (err) {
        if (isTrustUnavailableError(err)) {
          anyUnavailable = true;
        } else {
          throw err;
        }
      }
    }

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
        if (run.sessionId) {
          try {
            await this.client.session.kill(
              { sessionId: run.sessionId },
              signal ? { signal } : undefined,
            );
            killedSessionIds.push(run.sessionId);
          } catch (err) {
            if (!(
              err instanceof KernelApiError &&
              (err.code === "session.notFound" ||
                err.code === "session.notRunning")
            )) {
              // Best-effort kill; reconciler/next sweep will enforce if transport failed.
            }
          }
        }
        if (run.ownerKind === "activity") {
          this.onActivityTrustRevoked?.(run.ownerId, run.runId);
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

  private async runEventLoop(signal: AbortSignal): Promise<void> {
    let lastCursor: Cursor | undefined;
    let isReconnect = false;

    while (!this.isAborted(signal)) {
      let needsReconnectScan = isReconnect;
      try {
        for await (const ev of this.client.subscribeEvents({
          topics: ["trust.changed", "session.stateChanged"],
          sessions: ["*"],
          ...(lastCursor !== undefined ? { lastEventId: lastCursor } : {}),
          signal,
        })) {
          if (this.isAborted(signal)) break;
          if (needsReconnectScan) {
            needsReconnectScan = false;
            void this.triggerScan();
          }
          this.handleSseEvent(ev);
          lastCursor = ev.id;
        }
      } catch (err) {
        if (this.isAborted(signal)) break;
        if (
          err instanceof KernelApiError &&
          err.code === "events.invalidCursor"
        ) {
          lastCursor = undefined;
          isReconnect = true;
          void this.triggerScan();
          continue;
        }
      }

      isReconnect = true;
      if (this.isAborted(signal)) break;
      try {
        await this.sleep(this.reconnectDelayMs, signal);
      } catch {
        break;
      }
    }
  }

  private handleSseEvent(ev: KernelSseEvent): void {
    if (ev.event === "trust.changed") {
      void this.triggerScan(ev.data);
      return;
    }
    if (
      ev.event === "session.stateChanged" &&
      ev.data.state.kind === "running"
    ) {
      void this.triggerScan();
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
