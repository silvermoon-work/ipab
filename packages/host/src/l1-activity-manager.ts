import { randomUUID } from "node:crypto";
import {
  KernelApiError,
  type KernelClient,
  type LogWindow,
  type Payload,
  type Verdict,
} from "@ipab/kernel-client";
import { launchWithIntent, waitForSessionExit } from "./l1-reconciler.js";
import type {
  ActivityRecord,
  AttachmentRecord,
  L1Store,
  RunRecord,
  StopIntent,
} from "./l1-store.js";
import { verifyLaunchGates } from "./l1-trust-monitor.js";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_LEASE_TTL_MS = 45_000;
export const DEFAULT_MAX_BACKGROUND_ACTIVITIES = 8;
export const DEFAULT_BACKGROUND_IDLE_TTL_MS = 30 * 60 * 1_000;
export const DEFAULT_MAX_CONCURRENT_EVICTIONS = 2;

export type ActivityManagerErrorCode =
  | "INVALID_INPUT"
  | "ACTIVITY_NOT_FOUND"
  | "ATTACHMENT_NOT_FOUND"
  | "SINGLETON_FORCE_NEW_REJECTED"
  | "ACTIVITY_NOT_RUNNING"
  | "TRUST_DENIED"
  | "TRUST_UNAVAILABLE"
  | "SESSION_NOT_RUNNING";

export class ActivityManagerError extends Error {
  readonly code: ActivityManagerErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ActivityManagerErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ActivityManagerError";
    this.code = code;
    this.details = details;
  }
}

export type InstanceKeyMode = "singleton" | "target" | "independent";
export type OpenDisposition = "created" | "reused" | "resumed";

export interface OpenActivityInput {
  readonly appCid: string;
  readonly stableAppIdentity?: string;
  readonly targetId?: string | null;
  readonly canonicalTargetIdentity?: string | null;
  readonly argv?: readonly string[];
  readonly contractVersion?: string;
  readonly singleton?: boolean;
  readonly forceNew?: boolean;
  readonly participantId?: string;
  readonly leaseTtlMs?: number;
  readonly signal?: AbortSignal;
}

export interface OpenActivityResult {
  readonly activityId: string;
  readonly sessionId: string | null;
  readonly attachmentId: string;
  readonly disposition: OpenDisposition;
  readonly activity: ActivityRecord;
}

export interface ActivityView {
  readonly activity: ActivityRecord;
  readonly activeRun: RunRecord | null;
  readonly attachments: readonly AttachmentRecord[];
}

export interface L1ActivityManagerOptions {
  readonly store: L1Store;
  readonly client: Pick<KernelClient, "session" | "trust">;
  readonly workspaceHash: string;
  readonly deviceId: string;
  readonly leaseTtlMs?: number;
  readonly maxBackgroundActivities?: number;
  readonly backgroundIdleTtlMs?: number;
  readonly maxConcurrentEvictions?: number;
  readonly now?: () => number;
}

export function computeInstanceKey(input: {
  workspaceHash: string;
  mode: InstanceKeyMode;
  stableAppIdentity: string;
  canonicalTargetIdentity?: string | null;
  activityId?: string;
}): string {
  if (input.mode === "singleton") {
    return `singleton:${input.workspaceHash}:${input.stableAppIdentity}`;
  }
  if (input.mode === "target") {
    const target = input.canonicalTargetIdentity ?? "";
    return `target:${input.workspaceHash}:${input.stableAppIdentity}:${target}`;
  }
  return `independent:${input.workspaceHash}:${input.activityId ?? randomUUID()}`;
}

function isRunningStatus(status: RunRecord["status"]): boolean {
  return status === "running" || status === "starting";
}

function callOpts(signal?: AbortSignal): { signal: AbortSignal } | undefined {
  return signal ? { signal } : undefined;
}

interface CoalescedOpenBase {
  readonly activityId: string;
  readonly sessionId: string | null;
  readonly disposition: OpenDisposition;
}

/**
 * Headless `ActivityManager`-style interactive session governance for L1 host shell.
 * - Stable logical `activityId` + 4 orthogonal states (`lifecycle`/`processState`/`linkState`/`operationState`).
 * - Instance key locking (workbench singleton rejecting `forceNew`, default same-target reuse, explicit independent) with concurrent-open coalescing.
 * - Participant-scoped `attachmentId` leases (15s heartbeat / 45s TTL / explicit detach).
 * - Background LRU eviction (default max 8, idle 30m, concurrency 2, sorted by `lastInteractionAt ASC, activityId ASC`) with re-verification under lock.
 * - Single 5s exit window via L0 `session.stop` (zero draft/dirty/checkpoint negotiation); explicit kill & trust revocation via `session.kill`.
 */
export class L1ActivityManager {
  private readonly store: L1Store;
  private readonly client: Pick<KernelClient, "session" | "trust">;
  private readonly workspaceHash: string;
  private readonly deviceId: string;
  private readonly leaseTtlMs: number;
  private readonly maxBackgroundActivities: number;
  private readonly backgroundIdleTtlMs: number;
  private readonly maxConcurrentEvictions: number;
  private readonly now: () => number;

  private readonly inFlightOpens = new Map<
    string,
    Promise<CoalescedOpenBase>
  >();
  private readonly activityLocks = new Map<string, Promise<void>>();

  constructor(options: L1ActivityManagerOptions) {
    this.store = options.store;
    this.client = options.client;
    this.workspaceHash = options.workspaceHash;
    this.deviceId = options.deviceId;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.maxBackgroundActivities =
      options.maxBackgroundActivities ?? DEFAULT_MAX_BACKGROUND_ACTIVITIES;
    this.backgroundIdleTtlMs =
      options.backgroundIdleTtlMs ?? DEFAULT_BACKGROUND_IDLE_TTL_MS;
    this.maxConcurrentEvictions =
      options.maxConcurrentEvictions ?? DEFAULT_MAX_CONCURRENT_EVICTIONS;
    this.now = options.now ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private async withActivityLock<T>(
    activityId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.activityLocks.get(activityId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.activityLocks.set(activityId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.activityLocks.get(activityId) === chained) {
        this.activityLocks.delete(activityId);
      }
    }
  }

  private findLatestRun(activityId: string): RunRecord | null {
    const runs = this.store.listRunsByOwner("activity", activityId);
    return runs[0] ?? null;
  }

  private findActiveRun(activityId: string): RunRecord | null {
    const runs = this.store.listRunsByOwner("activity", activityId);
    return runs.find((r) => isRunningStatus(r.status)) ?? null;
  }

  private requireActivity(activityId: string): ActivityRecord {
    const act = this.store.getActivity(activityId);
    if (!act) {
      throw new ActivityManagerError(
        "ACTIVITY_NOT_FOUND",
        `Activity "${activityId}" not found.`,
      );
    }
    return act;
  }

  private addAttachmentInternal(
    activityId: string,
    participantId: string,
    ttlMs?: number,
  ): AttachmentRecord {
    const effectiveTtl = ttlMs ?? this.leaseTtlMs;
    const expiresAt = new Date(this.now() + effectiveTtl).toISOString();
    const attachment = this.store.upsertAttachment({
      activityId,
      participantId,
      expiresAt,
    });
    this.store.updateActivity(activityId, {
      linkState: "attached",
      lifecycle: "active",
      lastInteractionAt: this.nowIso(),
    });
    return attachment;
  }

  async open(input: OpenActivityInput): Promise<OpenActivityResult> {
    const appCid = input.appCid.trim();
    if (!appCid) {
      throw new ActivityManagerError(
        "INVALID_INPUT",
        "appCid must be nonempty.",
      );
    }
    if (input.singleton && input.forceNew) {
      throw new ActivityManagerError(
        "SINGLETON_FORCE_NEW_REJECTED",
        `App "${input.stableAppIdentity ?? appCid}" is a workbench singleton and rejects forceNew.`,
      );
    }

    const stableAppIdentity = input.stableAppIdentity ?? appCid;
    const canonicalTarget =
      input.canonicalTargetIdentity ?? input.targetId ?? null;
    const mode: InstanceKeyMode = input.singleton
      ? "singleton"
      : !input.forceNew && canonicalTarget !== null
        ? "target"
        : "independent";

    const preallocatedActivityId =
      mode === "independent" ? randomUUID() : undefined;
    const instanceKey = computeInstanceKey({
      workspaceHash: this.workspaceHash,
      mode,
      stableAppIdentity,
      canonicalTargetIdentity: canonicalTarget,
      ...(preallocatedActivityId !== undefined
        ? { activityId: preallocatedActivityId }
        : {}),
    });

    const participantId =
      input.participantId?.trim() || `participant-${randomUUID()}`;

    const existingInFlight = this.inFlightOpens.get(instanceKey);
    if (existingInFlight) {
      const base = await existingInFlight;
      const attachment = this.addAttachmentInternal(
        base.activityId,
        participantId,
        input.leaseTtlMs,
      );
      return {
        activityId: base.activityId,
        sessionId: base.sessionId,
        attachmentId: attachment.attachmentId,
        disposition: "reused",
        activity: this.requireActivity(base.activityId),
      };
    }

    const promise = this.executeOpen(
      instanceKey,
      preallocatedActivityId,
      input,
    );
    this.inFlightOpens.set(instanceKey, promise);
    try {
      const base = await promise;
      const attachment = this.addAttachmentInternal(
        base.activityId,
        participantId,
        input.leaseTtlMs,
      );
      return {
        activityId: base.activityId,
        sessionId: base.sessionId,
        attachmentId: attachment.attachmentId,
        disposition: base.disposition,
        activity: this.requireActivity(base.activityId),
      };
    } finally {
      if (this.inFlightOpens.get(instanceKey) === promise) {
        this.inFlightOpens.delete(instanceKey);
      }
    }
  }

  private async evaluateTrustForGrant(
    appCid: string,
    signal?: AbortSignal,
  ): Promise<Verdict> {
    let verdict: Verdict;
    try {
      verdict = await this.client.trust.evaluate(
        { appCid, deviceId: this.deviceId },
        callOpts(signal),
      );
    } catch (err) {
      if (
        !(err instanceof KernelApiError) ||
        err.code === "trust.unavailable" ||
        err.code === "kernel.busy"
      ) {
        throw new ActivityManagerError(
          "TRUST_UNAVAILABLE",
          `Trust evaluation unavailable: ${err instanceof Error ? err.message : String(err)}`,
          { reason: "trust_unavailable" },
        );
      }
      throw err;
    }
    if (!verdict.trusted) {
      throw new ActivityManagerError(
        "TRUST_DENIED",
        `Kernel trust verdict denied app "${appCid}" on device "${this.deviceId}".`,
        { reason: "untrusted" },
      );
    }
    return verdict;
  }

  private async executeOpen(
    instanceKey: string,
    preallocatedActivityId: string | undefined,
    input: OpenActivityInput,
  ): Promise<CoalescedOpenBase> {
    const appCid = input.appCid.trim();
    const argv = input.argv ?? [];
    const contractVersion = input.contractVersion ?? "1";

    const existingClaim = this.store.getInstanceClaim(instanceKey);
    if (existingClaim && existingClaim.ownerKind === "activity") {
      const existingActivity = this.store.getActivity(existingClaim.ownerId);
      if (existingActivity) {
        const runningRun = this.findActiveRun(existingActivity.activityId);
        if (runningRun && runningRun.sessionId) {
          this.store.updateActivity(existingActivity.activityId, {
            lifecycle: "active",
            processState: "running",
            lastInteractionAt: this.nowIso(),
          });
          return {
            activityId: existingActivity.activityId,
            sessionId: runningRun.sessionId,
            disposition: "reused",
          };
        }

        // Resume existing logical activity with a new process run.
        let verdict: Verdict;
        try {
          verdict = await this.evaluateTrustForGrant(appCid, input.signal);
        } catch (err) {
          if (
            err instanceof ActivityManagerError &&
            err.code === "TRUST_DENIED"
          ) {
            this.store.updateActivity(existingActivity.activityId, {
              lifecycle: "blocked_trust",
              operationState: "failed",
            });
          }
          throw err;
        }

        const nextGen = existingClaim.runGeneration + 1;
        this.store.transaction(() => {
          const existingGrant = this.store.getActiveLaunchGrant(
            "activity",
            existingActivity.activityId,
          );
          const grantValid =
            existingGrant !== null &&
            existingGrant.deviceId === this.deviceId &&
            existingGrant.appCid === appCid &&
            existingGrant.contractVersion === contractVersion &&
            existingGrant.approvedEpoch === verdict.epoch &&
            existingGrant.approvedBarrier === verdict.barrier &&
            existingGrant.argv.length === argv.length &&
            existingGrant.argv.every((v, i) => v === argv[i]);
          if (!grantValid) {
            this.store.createLaunchGrant({
              ownerKind: "activity",
              ownerId: existingActivity.activityId,
              deviceId: this.deviceId,
              appCid,
              argv,
              contractVersion,
              approvedEpoch: verdict.epoch,
              approvedBarrier: verdict.barrier,
            });
          }
          this.store.updateInstanceClaimPhase(instanceKey, "launching");
        });

        try {
          const sessionId = await this.launchActivityProcess(
            existingActivity.activityId,
            nextGen,
            appCid,
            argv,
            contractVersion,
            input.signal,
          );
          this.store.releaseInstanceClaim(instanceKey);
          this.store.acquireInstanceClaim({
            instanceKey,
            ownerKind: "activity",
            ownerId: existingActivity.activityId,
            runGeneration: nextGen,
            phase: "running",
          });
          return {
            activityId: existingActivity.activityId,
            sessionId,
            disposition: "resumed",
          };
        } catch (err) {
          this.store.updateInstanceClaimPhase(instanceKey, existingClaim.phase);
          throw err;
        }
      }
    }

    // Evaluate live L0 trust BEFORE creating activity/claim so denied opens leave no orphan records.
    const verdict = await this.evaluateTrustForGrant(appCid, input.signal);

    // Create new logical activity + launch grant + instance claim atomically.
    const activityId = preallocatedActivityId ?? randomUUID();
    this.store.transaction(() => {
      this.store.createActivity({
        activityId,
        appCid,
        targetId: input.targetId ?? null,
        lifecycle: "active",
        processState: "starting",
        linkState: "detached",
        operationState: "idle",
      });
      this.store.createLaunchGrant({
        ownerKind: "activity",
        ownerId: activityId,
        deviceId: this.deviceId,
        appCid,
        argv,
        contractVersion,
        approvedEpoch: verdict.epoch,
        approvedBarrier: verdict.barrier,
      });
      if (this.store.getInstanceClaim(instanceKey)) {
        this.store.releaseInstanceClaim(instanceKey);
      }
      this.store.acquireInstanceClaim({
        instanceKey,
        ownerKind: "activity",
        ownerId: activityId,
        runGeneration: 1,
        phase: "launching",
      });
    });

    try {
      const sessionId = await this.launchActivityProcess(
        activityId,
        1,
        appCid,
        argv,
        contractVersion,
        input.signal,
      );
      this.store.updateInstanceClaimPhase(instanceKey, "running");
      return {
        activityId,
        sessionId,
        disposition: "created",
      };
    } catch (err) {
      // Roll back the brand-new activity and its launch metadata unless a
      // kernel session or start_unknown run was already recorded.
      const hasLiveOrUnknownRun = this.store
        .listRunsByOwner("activity", activityId)
        .some(
          (r) =>
            r.sessionId !== null ||
            r.status === "running" ||
            r.status === "start_unknown",
        );
      if (hasLiveOrUnknownRun) {
        this.store.releaseInstanceClaim(instanceKey);
      } else {
        this.store.deleteActivity(activityId);
      }
      throw err;
    }
  }

  private async launchActivityProcess(
    activityId: string,
    runGeneration: number,
    appCid: string,
    argv: readonly string[],
    contractVersion: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const gate = await verifyLaunchGates(
      this.store,
      this.client,
      {
        ownerKind: "activity",
        ownerId: activityId,
        deviceId: this.deviceId,
        appCid,
        argv,
        ...(contractVersion !== undefined ? { contractVersion } : {}),
      },
      callOpts(signal),
    );

    if (!gate.allowed) {
      if (gate.reason === "trust_unavailable") {
        this.store.updateActivity(activityId, {
          processState: "absent",
          operationState: "failed",
        });
        throw new ActivityManagerError("TRUST_UNAVAILABLE", gate.message, {
          reason: gate.reason,
        });
      }
      this.store.updateActivity(activityId, {
        lifecycle: "blocked_trust",
        processState: "absent",
        operationState: "failed",
      });
      throw new ActivityManagerError("TRUST_DENIED", gate.message, {
        reason: gate.reason,
      });
    }

    const workspace = this.store.getWorkspace();
    const launched = await launchWithIntent(
      this.store,
      this.client,
      {
        ownerKind: "activity",
        ownerId: activityId,
        runGeneration,
        appCid,
        baseArgv: argv,
        activityId,
        grantId: gate.grant.grantId,
        approvedEpoch: gate.verdict.epoch,
        approvedBarrier: gate.verdict.barrier,
        kernelBoot: workspace?.kernelBoot ?? null,
      },
      callOpts(signal),
    );

    if (launched.startUnknown) {
      this.store.updateActivity(activityId, {
        processState: "starting",
        operationState: "busy",
      });
      return null;
    }

    this.store.updateActivity(activityId, {
      lifecycle: "active",
      processState: "running",
      operationState: "idle",
      lastInteractionAt: this.nowIso(),
    });
    return launched.run.sessionId;
  }

  attach(
    activityId: string,
    participantId: string,
    ttlMs?: number,
  ): AttachmentRecord {
    const act = this.requireActivity(activityId);
    const participant = participantId.trim();
    if (!participant) {
      throw new ActivityManagerError(
        "INVALID_INPUT",
        "participantId must be nonempty.",
      );
    }
    const activeRun = this.findActiveRun(activityId);
    if (
      (act.lifecycle !== "active" && act.lifecycle !== "idle") ||
      act.processState !== "running" ||
      activeRun === null
    ) {
      throw new ActivityManagerError(
        "ACTIVITY_NOT_RUNNING",
        `Activity "${activityId}" is not running (lifecycle=${act.lifecycle}, processState=${act.processState}).`,
        {
          activityId,
          lifecycle: act.lifecycle,
          processState: act.processState,
        },
      );
    }
    return this.addAttachmentInternal(activityId, participant, ttlMs);
  }

  heartbeat(attachmentId: string, ttlMs?: number): AttachmentRecord {
    const existing = this.store.getAttachment(attachmentId);
    if (!existing) {
      throw new ActivityManagerError(
        "ATTACHMENT_NOT_FOUND",
        `Attachment "${attachmentId}" not found.`,
      );
    }
    const effectiveTtl = ttlMs ?? this.leaseTtlMs;
    const expiresAt = new Date(this.now() + effectiveTtl).toISOString();
    const updated = this.store.upsertAttachment({
      attachmentId: existing.attachmentId,
      activityId: existing.activityId,
      participantId: existing.participantId,
      expiresAt,
    });
    this.store.updateActivity(existing.activityId, {
      linkState: "attached",
      lastInteractionAt: this.nowIso(),
    });
    return updated;
  }

  detach(attachmentId: string): {
    attachmentId: string;
    activityId: string;
    remainingAttachments: number;
  } {
    const existing = this.store.getAttachment(attachmentId);
    if (!existing) {
      throw new ActivityManagerError(
        "ATTACHMENT_NOT_FOUND",
        `Attachment "${attachmentId}" not found.`,
      );
    }
    this.store.deleteAttachment(attachmentId);
    const remaining = this.store.listActiveAttachments(
      existing.activityId,
      this.nowIso(),
    );
    if (remaining.length === 0) {
      const act = this.store.getActivity(existing.activityId);
      if (act) {
        this.store.updateActivity(existing.activityId, {
          linkState: "detached",
          lifecycle: act.processState === "running" ? "idle" : act.lifecycle,
        });
      }
    }
    return {
      attachmentId,
      activityId: existing.activityId,
      remainingAttachments: remaining.length,
    };
  }

  pruneExpiredLeases(): {
    prunedCount: number;
    detachedActivityIds: string[];
  } {
    const nowIso = this.nowIso();
    const prunedCount = this.store.pruneExpiredAttachments(nowIso);
    const detachedActivityIds: string[] = [];

    for (const act of this.store.listActivities()) {
      if (act.linkState !== "attached") continue;
      const active = this.store.listActiveAttachments(act.activityId, nowIso);
      if (active.length === 0) {
        this.store.updateActivity(act.activityId, {
          linkState: "detached",
          lifecycle: act.processState === "running" ? "idle" : act.lifecycle,
        });
        detachedActivityIds.push(act.activityId);
      }
    }

    return { prunedCount, detachedActivityIds };
  }

  /**
   * Background LRU eviction:
   * - Default max 8 background activities, 30m idle TTL, max 2 concurrent evictions.
   * - Sorted by `lastInteractionAt ASC`, tie-broken by `activityId ASC`.
   * - Re-verifies active leases & runGeneration under per-activity lock before invoking L0 `session.stop`.
   */
  async evictBackgroundLru(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ evictedActivityIds: string[] }> {
    this.pruneExpiredLeases();

    const nowMs = this.now();
    const detachedRunning = this.store
      .listActivities()
      .filter(
        (act) =>
          act.linkState === "detached" &&
          act.processState === "running" &&
          act.lifecycle !== "stopping" &&
          act.lifecycle !== "blocked_trust",
      );

    detachedRunning.sort((a, b) => {
      const cmp = a.lastInteractionAt.localeCompare(b.lastInteractionAt);
      if (cmp !== 0) return cmp;
      return a.activityId.localeCompare(b.activityId);
    });

    const excessCount = Math.max(
      0,
      detachedRunning.length - this.maxBackgroundActivities,
    );
    const candidates: ActivityRecord[] = [];
    for (let i = 0; i < detachedRunning.length; i++) {
      const act = detachedRunning[i]!;
      const idleMs = nowMs - Date.parse(act.lastInteractionAt);
      if (i < excessCount || idleMs >= this.backgroundIdleTtlMs) {
        candidates.push(act);
      }
    }

    const evictedActivityIds: string[] = [];
    const queue = [...candidates];
    const workerCount = Math.min(this.maxConcurrentEvictions, queue.length);

    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        const candidate = queue.shift();
        if (!candidate) break;
        const expectedRun = this.findActiveRun(candidate.activityId);
        if (!expectedRun) continue;

        const evicted = await this.withActivityLock(
          candidate.activityId,
          async () => {
            // Re-verify active leases and runGeneration under lock.
            const liveAttachments = this.store.listActiveAttachments(
              candidate.activityId,
              this.nowIso(),
            );
            if (liveAttachments.length > 0) return false;

            const currentRun = this.findActiveRun(candidate.activityId);
            if (
              !currentRun ||
              currentRun.runGeneration !== expectedRun.runGeneration
            ) {
              return false;
            }

            await this.stopActivityRunLocked(
              candidate.activityId,
              currentRun,
              "evict",
              false,
              options.signal,
            );
            return true;
          },
        );
        if (evicted) {
          evictedActivityIds.push(candidate.activityId);
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return { evictedActivityIds };
  }

  /**
   * Explicit suspend via single 5s L0 `session.stop` window (zero draft/dirty negotiation).
   */
  async suspend(
    activityId: string,
    options: { stopIntent?: StopIntent; signal?: AbortSignal } = {},
  ): Promise<ActivityView> {
    this.requireActivity(activityId);
    const intent = options.stopIntent ?? "user_stop";
    await this.withActivityLock(activityId, async () => {
      const run = this.findActiveRun(activityId);
      if (!run) {
        this.store.updateActivity(activityId, {
          lifecycle: "stopped",
          processState: "exited",
        });
        return;
      }
      await this.stopActivityRunLocked(
        activityId,
        run,
        intent,
        false,
        options.signal,
      );
    });
    return this.inspect(activityId);
  }

  /**
   * Force kill via L0 `session.kill` (for explicit kill or trust revocation).
   */
  async kill(
    activityId: string,
    options: {
      reason?: "user_stop" | "trust_revoke";
      signal?: AbortSignal;
    } = {},
  ): Promise<ActivityView> {
    this.requireActivity(activityId);
    const reason = options.reason ?? "user_stop";
    await this.withActivityLock(activityId, async () => {
      const run = this.findActiveRun(activityId);
      if (!run) {
        this.store.updateActivity(activityId, {
          lifecycle: reason === "trust_revoke" ? "blocked_trust" : "stopped",
          processState: "exited",
        });
        return;
      }
      await this.stopActivityRunLocked(
        activityId,
        run,
        reason,
        true,
        options.signal,
      );
    });
    return this.inspect(activityId);
  }

  async request(
    activityId: string,
    payload: Payload,
    timeoutMilliseconds = 30_000,
    options: { signal?: AbortSignal; expectedSessionId?: string } = {},
  ): Promise<Payload> {
    this.requireActivity(activityId);
    const run = this.findActiveRun(activityId);
    if (!run || !run.sessionId) {
      throw new ActivityManagerError(
        "SESSION_NOT_RUNNING",
        `Activity "${activityId}" has no running session.`,
      );
    }
    if (
      options.expectedSessionId !== undefined &&
      run.sessionId !== options.expectedSessionId
    ) {
      throw new ActivityManagerError(
        "SESSION_NOT_RUNNING",
        `Activity "${activityId}" active session "${run.sessionId}" does not match expected session "${options.expectedSessionId}".`,
      );
    }
    const targetSessionId = run.sessionId;

    this.store.updateActivity(activityId, {
      operationState: "busy",
      lastInteractionAt: this.nowIso(),
    });
    try {
      const res = await this.client.session.request(
        {
          sessionId: targetSessionId,
          payload,
          timeoutMilliseconds,
        },
        callOpts(options.signal),
      );
      this.store.updateActivity(activityId, {
        operationState: "idle",
        lastInteractionAt: this.nowIso(),
      });
      return res;
    } catch (err) {
      this.store.updateActivity(activityId, {
        operationState: "failed",
      });
      throw err;
    }
  }

  async notify(
    activityId: string,
    payload: Payload,
    options: { signal?: AbortSignal; expectedSessionId?: string } = {},
  ): Promise<void> {
    this.requireActivity(activityId);
    const run = this.findActiveRun(activityId);
    if (!run || !run.sessionId) {
      throw new ActivityManagerError(
        "SESSION_NOT_RUNNING",
        `Activity "${activityId}" has no running session.`,
      );
    }
    if (
      options.expectedSessionId !== undefined &&
      run.sessionId !== options.expectedSessionId
    ) {
      throw new ActivityManagerError(
        "SESSION_NOT_RUNNING",
        `Activity "${activityId}" active session "${run.sessionId}" does not match expected session "${options.expectedSessionId}".`,
      );
    }
    const targetSessionId = run.sessionId;
    await this.client.session.notify(
      { sessionId: targetSessionId, payload },
      callOpts(options.signal),
    );
    this.store.updateActivity(activityId, {
      lastInteractionAt: this.nowIso(),
    });
  }

  async readLogs(
    activityId: string,
    options: {
      offset?: string | null;
      limit?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<LogWindow> {
    this.requireActivity(activityId);
    const run = this.findLatestRun(activityId);
    if (!run || !run.sessionId) {
      throw new ActivityManagerError(
        "SESSION_NOT_RUNNING",
        `Activity "${activityId}" has no associated session for logs.`,
      );
    }
    return this.client.session.readLogs(
      {
        sessionId: run.sessionId,
        offset: options.offset ?? null,
        limit: options.limit ?? 65_536,
      },
      callOpts(options.signal),
    );
  }

  list(): ActivityView[] {
    const nowIso = this.nowIso();
    return this.store.listActivities().map((activity) => ({
      activity,
      activeRun: this.findActiveRun(activity.activityId),
      attachments: this.store.listActiveAttachments(
        activity.activityId,
        nowIso,
      ),
    }));
  }

  inspect(activityId: string): ActivityView {
    const activity = this.requireActivity(activityId);
    return {
      activity,
      activeRun: this.findActiveRun(activityId),
      attachments: this.store.listActiveAttachments(activityId, this.nowIso()),
    };
  }

  /**
   * Settle activity state when L1Reconciler observes a run exit or loss.
   * Ignores stale run generations and preserves `blocked_trust` when revoked.
   */
  handleRunExited(runId: string): ActivityView | null {
    const run = this.store.getRun(runId);
    if (!run || run.ownerKind !== "activity") return null;

    const activity = this.store.getActivity(run.ownerId);
    if (!activity) return null;

    const latestRun = this.findLatestRun(activity.activityId);
    if (latestRun && run.runGeneration < latestRun.runGeneration) {
      return this.inspect(activity.activityId);
    }

    const blockedTrust =
      run.stopIntent === "trust_revoke" ||
      run.status === "blocked_trust" ||
      activity.lifecycle === "blocked_trust";

    this.store.updateActivity(activity.activityId, {
      lifecycle: blockedTrust ? "blocked_trust" : "stopped",
      processState: "exited",
      operationState: "idle",
    });
    return this.inspect(activity.activityId);
  }

  /**
   * Orderly shutdown of all running activities via single 5s L0 `session.stop`.
   */
  async shutdownAll(options: { signal?: AbortSignal } = {}): Promise<void> {
    const activities = this.store.listActivities();
    for (const act of activities) {
      const run = this.findActiveRun(act.activityId);
      if (!run) continue;
      await this.withActivityLock(act.activityId, async () => {
        const liveRun = this.findActiveRun(act.activityId);
        if (!liveRun) return;
        await this.stopActivityRunLocked(
          act.activityId,
          liveRun,
          "shutdown",
          false,
          options.signal,
        );
      });
    }
  }

  private async stopActivityRunLocked(
    activityId: string,
    run: RunRecord,
    stopIntent: StopIntent,
    forceKill: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    this.store.updateRun(run.runId, {
      stopIntent,
      status: "stopping",
    });
    this.store.updateActivity(activityId, {
      lifecycle: "stopping",
      processState: "stopping",
    });

    if (run.sessionId) {
      try {
        const opts = callOpts(signal);
        const snap = forceKill
          ? await this.client.session.kill({ sessionId: run.sessionId }, opts)
          : await this.client.session.stop({ sessionId: run.sessionId }, opts);
        if (snap.process.state.kind !== "exited") {
          await waitForSessionExit(
            this.client,
            run.sessionId,
            signal ? { signal } : undefined,
          );
        }
      } catch (err) {
        if (!(
          err instanceof KernelApiError && err.code === "session.notFound"
        )) {
          this.store.updateActivity(activityId, {
            linkState: "degraded",
            operationState: "failed",
          });
          throw err;
        }
      }
    }

    const latestRun = this.store.getRun(run.runId);
    const revokedMidStop =
      stopIntent === "trust_revoke" ||
      latestRun?.stopIntent === "trust_revoke" ||
      latestRun?.status === "blocked_trust";
    const finalStopIntent: StopIntent = revokedMidStop
      ? "trust_revoke"
      : stopIntent;

    this.store.updateRun(run.runId, {
      status: revokedMidStop ? "blocked_trust" : "exited",
      stopIntent: finalStopIntent,
      exitAttribution: finalStopIntent,
      endedAt: this.nowIso(),
    });
    this.store.updateActivity(activityId, {
      lifecycle: revokedMidStop ? "blocked_trust" : "stopped",
      processState: "exited",
      operationState: "idle",
    });
  }
}
