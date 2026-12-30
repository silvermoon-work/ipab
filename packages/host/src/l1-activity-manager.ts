import { randomUUID } from "node:crypto";
import {
  KernelApiError,
  type KernelClient,
  type LogWindow,
  type Payload,
  type Process,
  type Verdict,
} from "@ipab/kernel-client";
import {
  argvEquals,
  launchWithIntent,
  parseLaunchMarkers,
  waitForSessionExit,
} from "./l1-reconciler.js";
import type {
  ActivityEventRecord,
  ActivityProcessState,
  ActivityRecord,
  ActivityTerminalReason,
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
export type OpenDisposition = "created" | "reused";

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
  readonly attachmentId: string | null;
  readonly disposition: OpenDisposition;
  readonly activity: ActivityRecord;
  readonly webUrl?: string;
}

export interface ActivityView {
  readonly activity: ActivityRecord;
  readonly activeRun: RunRecord | null;
  readonly attachments: readonly AttachmentRecord[];
}

export interface L1ActivityManagerOptions {
  readonly store: L1Store;
  readonly client:
    | Pick<KernelClient, "session" | "trust">
    | (() => Pick<KernelClient, "session" | "trust">);
  readonly getKernelSignal?: () => AbortSignal;
  readonly workspaceHash: string;
  readonly deviceId: string;
  readonly leaseTtlMs?: number;
  readonly maxBackgroundActivities?: number;
  readonly backgroundIdleTtlMs?: number;
  readonly maxConcurrentEvictions?: number;
  readonly now?: () => number;
  readonly hasBrowserAttachment?: (activityId: string) => boolean;
  readonly onActivityEvent?: (event: ActivityEventRecord) => void;
  readonly onActivityTerminated?: (
    activityId: string,
    event: ActivityEventRecord,
  ) => void;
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
  signal?.throwIfAborted();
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
  private readonly clientSource: L1ActivityManagerOptions["client"];
  private readonly getKernelSignal: L1ActivityManagerOptions["getKernelSignal"];

  private get client(): Pick<KernelClient, "session" | "trust"> {
    return typeof this.clientSource === "function"
      ? this.clientSource()
      : this.clientSource;
  }

  private kernelRpcSignal(signal?: AbortSignal): AbortSignal | undefined {
    const epoch = this.getKernelSignal?.();
    return epoch && signal
      ? AbortSignal.any([epoch, signal])
      : (epoch ?? signal);
  }
  private readonly workspaceHash: string;
  private readonly deviceId: string;
  private readonly leaseTtlMs: number;
  private readonly maxBackgroundActivities: number;
  private readonly backgroundIdleTtlMs: number;
  private readonly maxConcurrentEvictions: number;
  private readonly now: () => number;
  private readonly hasBrowserAttachment:
    ((activityId: string) => boolean) | undefined;
  private readonly onActivityEvent:
    ((event: ActivityEventRecord) => void) | undefined;
  private readonly onActivityTerminated:
    ((activityId: string, event: ActivityEventRecord) => void) | undefined;

  private readonly browserAttachedActivities = new Set<string>();
  private readonly inFlightOpens = new Map<
    string,
    Promise<CoalescedOpenBase>
  >();
  private readonly activityLocks = new Map<string, Promise<void>>();

  constructor(options: L1ActivityManagerOptions) {
    this.store = options.store;
    this.clientSource = options.client;
    this.getKernelSignal = options.getKernelSignal;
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
    this.hasBrowserAttachment = options.hasBrowserAttachment;
    this.onActivityEvent = options.onActivityEvent;
    this.onActivityTerminated = options.onActivityTerminated;
  }

  private isBrowserAttached(activityId: string): boolean {
    return this.hasBrowserAttachment
      ? this.hasBrowserAttachment(activityId)
      : this.browserAttachedActivities.has(activityId);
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
      detachedSince: null,
      lastInteractionAt: this.nowIso(),
    });
    return attachment;
  }

  /**
   * Mark an activity as attached by a live browser tab in the Web Host.
   */
  markBrowserAttached(activityId: string): ActivityRecord | null {
    const act = this.store.getActivity(activityId);
    if (
      !act ||
      act.lifecycle === "stopped" ||
      act.lifecycle === "blocked_trust"
    ) {
      return act;
    }
    this.browserAttachedActivities.add(activityId);
    return this.store.updateActivity(activityId, {
      linkState: "attached",
      lifecycle: "active",
      detachedSince: null,
      lastInteractionAt: this.nowIso(),
    });
  }

  /**
   * Mark an activity as detached after all browser tabs have closed and grace expired.
   */
  markBrowserDetached(
    activityId: string,
    detachedSinceIso?: string,
  ): ActivityRecord | null {
    this.browserAttachedActivities.delete(activityId);
    const act = this.store.getActivity(activityId);
    if (
      !act ||
      act.lifecycle === "stopped" ||
      act.lifecycle === "blocked_trust"
    ) {
      return act;
    }
    const nowIso = this.nowIso();
    if (this.store.listActiveAttachments(activityId, nowIso).length > 0) {
      return act;
    }
    return this.store.updateActivity(activityId, {
      linkState: "detached",
      lifecycle: act.processState === "running" ? "idle" : act.lifecycle,
      detachedSince: detachedSinceIso ?? nowIso,
    });
  }

  /**
   * Exactly-once terminal sealing for an activity.
   * Safe to invoke from any exit path (kill, suspend, reclaim, exit, trust revoke, restart, shutdown).
   */
  finishActivity(
    activityId: string,
    reason: ActivityTerminalReason,
    options: { processState?: ActivityProcessState } = {},
  ): ActivityEventRecord | null {
    this.browserAttachedActivities.delete(activityId);
    const outcome = this.store.transaction(() => {
      const act = this.store.getActivity(activityId);
      if (!act) return null;

      const sealed = this.store.appendTerminalActivityEvent({
        activityId,
        reason,
      });

      const isBlockedTrust =
        reason === "trust_revoked" || act.lifecycle === "blocked_trust";
      const nextProcessState: ActivityProcessState =
        options.processState ??
        (act.processState === "lost" ? "lost" : "exited");

      this.store.updateActivity(activityId, {
        lifecycle: isBlockedTrust ? "blocked_trust" : "stopped",
        processState: nextProcessState,
        linkState: "detached",
        operationState: "idle",
        detachedSince: null,
      });
      this.store.deleteActivityAttachments(activityId);
      return sealed;
    });

    if (!outcome) return null;
    if (outcome.inserted) {
      this.onActivityTerminated?.(activityId, outcome.event);
      this.onActivityEvent?.(outcome.event);
    }
    return outcome.event;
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

    const existingInFlight = this.inFlightOpens.get(instanceKey);
    if (existingInFlight) {
      const base = await existingInFlight;
      return {
        activityId: base.activityId,
        sessionId: base.sessionId,
        attachmentId: null,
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
      return {
        activityId: base.activityId,
        sessionId: base.sessionId,
        attachmentId: null,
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
      if (
        existingActivity &&
        existingActivity.lifecycle !== "stopped" &&
        existingActivity.lifecycle !== "blocked_trust" &&
        !this.store.getActivityTerminalEvent(existingActivity.activityId)
      ) {
        const runningRun = this.findActiveRun(existingActivity.activityId);
        if (runningRun && runningRun.sessionId) {
          this.store.updateActivity(existingActivity.activityId, {
            lastInteractionAt: this.nowIso(),
          });
          return {
            activityId: existingActivity.activityId,
            sessionId: runningRun.sessionId,
            disposition: "reused",
          };
        }
      }
      // Existing activity is stopped/terminated: terminal activityId is
      // permanently immutable, so fall through to allocate a new activityId
      // and atomically transfer the instance_claim.
    }

    // Evaluate live L0 trust BEFORE creating activity/claim so denied opens leave no orphan records.
    const verdict = await this.evaluateTrustForGrant(appCid, input.signal);
    input.signal?.throwIfAborted();

    // Create new logical activity + launch grant + instance claim atomically.
    const activityId = preallocatedActivityId ?? randomUUID();
    const initialDetachedSince = this.nowIso();
    this.store.transaction(() => {
      this.store.createActivity({
        activityId,
        appCid,
        targetId: input.targetId ?? null,
        lifecycle: "active",
        processState: "starting",
        linkState: "detached",
        operationState: "idle",
        detachedSince: initialDetachedSince,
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

    const ts = this.nowIso();
    this.store.updateActivity(activityId, {
      lifecycle: "active",
      processState: "running",
      operationState: "idle",
      detachedSince: ts,
      lastInteractionAt: ts,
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
    if (
      remaining.length === 0 &&
      !this.isBrowserAttached(existing.activityId)
    ) {
      const act = this.store.getActivity(existing.activityId);
      if (
        act &&
        act.lifecycle !== "stopped" &&
        act.lifecycle !== "blocked_trust"
      ) {
        this.store.updateActivity(existing.activityId, {
          linkState: "detached",
          lifecycle: act.processState === "running" ? "idle" : act.lifecycle,
          detachedSince: act.detachedSince ?? this.nowIso(),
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
      if (act.lifecycle === "stopped" || act.lifecycle === "blocked_trust") {
        continue;
      }
      if (this.isBrowserAttached(act.activityId)) {
        continue;
      }
      const active = this.store.listActiveAttachments(act.activityId, nowIso);
      if (active.length === 0) {
        this.store.updateActivity(act.activityId, {
          linkState: "detached",
          lifecycle: act.processState === "running" ? "idle" : act.lifecycle,
          detachedSince: act.detachedSince ?? nowIso,
        });
        detachedActivityIds.push(act.activityId);
      }
    }

    return { prunedCount, detachedActivityIds };
  }

  /**
   * Background LRU eviction:
   * - Default max 8 background activities, 30m idle TTL, max 2 concurrent evictions.
   * - Sorted strictly by `detachedSince ASC`, tie-broken by `activityId ASC`.
   * - Ignores `lastInteractionAt`, `operationState === 'busy'`, and active wait observers.
   * - Re-verifies detached state & runGeneration under per-activity lock before invoking L0 `session.stop`.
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
          act.detachedSince !== null &&
          !this.isBrowserAttached(act.activityId) &&
          act.processState === "running" &&
          act.lifecycle !== "stopping" &&
          act.lifecycle !== "stopped" &&
          act.lifecycle !== "blocked_trust",
      );

    detachedRunning.sort((a, b) => {
      const aMs = Date.parse(a.detachedSince!);
      const bMs = Date.parse(b.detachedSince!);
      if (aMs !== bMs) return aMs - bMs;
      return a.activityId.localeCompare(b.activityId);
    });

    const excessCount = Math.max(
      0,
      detachedRunning.length - this.maxBackgroundActivities,
    );
    const candidates: ActivityRecord[] = [];
    for (let i = 0; i < detachedRunning.length; i++) {
      const act = detachedRunning[i]!;
      const detachedMs = nowMs - Date.parse(act.detachedSince!);
      if (i < excessCount || detachedMs >= this.backgroundIdleTtlMs) {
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
            // Re-verify detached state, active leases, and runGeneration under lock.
            const fresh = this.store.getActivity(candidate.activityId);
            if (
              !fresh ||
              fresh.linkState !== "detached" ||
              fresh.detachedSince === null
            ) {
              return false;
            }
            if (this.isBrowserAttached(candidate.activityId)) {
              return false;
            }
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
              "reclaimed",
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
    const intent = options.stopIntent ?? "user_suspend";
    const terminalReason: ActivityTerminalReason =
      intent === "trust_revoke"
        ? "trust_revoked"
        : intent === "evict"
          ? "reclaimed"
          : intent === "shutdown"
            ? "host_shutdown"
            : intent === "user_stop"
              ? "killed"
              : "suspended";
    await this.withActivityLock(activityId, async () => {
      options.signal?.throwIfAborted();
      const run = this.findActiveRun(activityId);
      if (!run) {
        this.finishActivity(activityId, terminalReason);
        return;
      }
      await this.stopActivityRunLocked(
        activityId,
        run,
        intent,
        false,
        options.signal,
        terminalReason,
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
    const terminalReason: ActivityTerminalReason =
      reason === "trust_revoke" ? "trust_revoked" : "killed";
    await this.withActivityLock(activityId, async () => {
      options.signal?.throwIfAborted();
      const run = this.findActiveRun(activityId);
      if (!run) {
        this.finishActivity(activityId, terminalReason);
        return;
      }
      await this.stopActivityRunLocked(
        activityId,
        run,
        reason,
        true,
        options.signal,
        terminalReason,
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
    const signal = this.kernelRpcSignal(options.signal);
    signal?.throwIfAborted();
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
        callOpts(signal),
      );
      signal?.throwIfAborted();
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
    const signal = this.kernelRpcSignal(options.signal);
    signal?.throwIfAborted();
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
      callOpts(signal),
    );
    signal?.throwIfAborted();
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

    const reason: ActivityTerminalReason = blockedTrust
      ? "trust_revoked"
      : run.stopIntent === "evict"
        ? "reclaimed"
        : run.stopIntent === "shutdown"
          ? "host_shutdown"
          : run.stopIntent === "user_suspend"
            ? "suspended"
            : run.stopIntent === "user_stop"
              ? "killed"
              : "exited";

    this.finishActivity(activity.activityId, reason, {
      processState: run.status === "lost" ? "lost" : "exited",
    });
    return this.inspect(activity.activityId);
  }

  /**
   * Startup reconciliation: seal all non-terminal interactive activities left
   * over from a previous Host boot with `host_restarted` and stop any orphaned
   * L0 sessions before L1Reconciler runs.
   */
  async reconcileBoot(options: { signal?: AbortSignal } = {}): Promise<{
    sealedActivityIds: string[];
    failedActivityIds: string[];
  }> {
    const unsealed = this.store.listActivitiesWithoutTerminalEvent();
    if (unsealed.length === 0) {
      return { sealedActivityIds: [], failedActivityIds: [] };
    }

    const listRes = (await this.client.session.list(
      callOpts(options.signal),
    )) as { processes?: Process[] } | undefined;
    const processes = Array.isArray(listRes?.processes)
      ? listRes.processes
      : null;
    const hasProcessList = processes !== null;
    const liveBySessionId = new Map<string, Process>();
    const liveByRunId = new Map<string, Process[]>();

    if (processes) {
      for (const proc of processes) {
        if (proc.state.kind === "exited") continue;
        liveBySessionId.set(proc.sessionId, proc);
        const markers = parseLaunchMarkers(proc.argv);
        if (markers.runId) {
          const existing = liveByRunId.get(markers.runId);
          if (existing) {
            existing.push(proc);
          } else {
            liveByRunId.set(markers.runId, [proc]);
          }
        }
      }
    }

    const sealedActivityIds: string[] = [];
    const failedActivityIds: string[] = [];

    for (const act of unsealed) {
      await this.withActivityLock(act.activityId, async () => {
        const runs = this.store.listRunsByOwner("activity", act.activityId);
        let activityCleanupFailed = false;

        for (const run of runs) {
          const isNonTerminalRun =
            run.status === "intent" ||
            run.status === "starting" ||
            run.status === "running" ||
            run.status === "stopping" ||
            run.status === "start_unknown";

          // Discover matching live L0 sessions via persisted sessionId or
          // exact launch markers (critical for `start_unknown` with null sessionId).
          const targetSessionIds = new Set<string>();
          if (run.sessionId) {
            if (!hasProcessList || liveBySessionId.has(run.sessionId)) {
              targetSessionIds.add(run.sessionId);
            }
          }
          if (hasProcessList) {
            const matchedProcs = liveByRunId.get(run.runId) ?? [];
            for (const proc of matchedProcs) {
              if (
                proc.appCid === run.appCid &&
                argvEquals(run.argv, proc.argv)
              ) {
                targetSessionIds.add(proc.sessionId);
              }
            }
          }

          if (!isNonTerminalRun && targetSessionIds.size === 0) {
            continue;
          }

          let runCleanupFailed = false;
          for (const targetSessionId of targetSessionIds) {
            this.store.updateRun(run.runId, {
              sessionId: run.sessionId ?? targetSessionId,
              status: "stopping",
              stopIntent: "shutdown",
            });
            try {
              const opts = callOpts(options.signal);
              const snap = (await this.client.session.stop(
                { sessionId: targetSessionId },
                opts,
              )) as { process?: { state?: { kind?: string } } } | undefined;
              if (snap?.process?.state?.kind !== "exited") {
                await waitForSessionExit(
                  this.client,
                  targetSessionId,
                  options.signal ? { signal: options.signal } : undefined,
                );
              }
            } catch (err) {
              if (!(
                err instanceof KernelApiError && err.code === "session.notFound"
              )) {
                runCleanupFailed = true;
                activityCleanupFailed = true;
              }
            }
          }

          if (
            !runCleanupFailed &&
            (isNonTerminalRun || targetSessionIds.size > 0)
          ) {
            this.store.updateRun(run.runId, {
              status: "lost",
              stopIntent: "shutdown",
              exitAttribution: "host_restarted",
              endedAt: this.nowIso(),
            });
          }
        }

        if (activityCleanupFailed) {
          failedActivityIds.push(act.activityId);
          return;
        }

        const event = this.finishActivity(act.activityId, "host_restarted", {
          processState: "lost",
        });
        if (event) {
          sealedActivityIds.push(act.activityId);
        }
      });
    }

    return { sealedActivityIds, failedActivityIds };
  }

  /**
   * Orderly shutdown of all running activities via single 5s L0 `session.stop`,
   * sealing all non-terminal activities with `host_shutdown`.
   */
  async shutdownAll(options: { signal?: AbortSignal } = {}): Promise<void> {
    const activities = this.store.listActivities();
    for (const act of activities) {
      const run = this.findActiveRun(act.activityId);
      if (run) {
        await this.withActivityLock(act.activityId, async () => {
          const liveRun = this.findActiveRun(act.activityId);
          if (!liveRun) {
            this.finishActivity(act.activityId, "host_shutdown");
            return;
          }
          await this.stopActivityRunLocked(
            act.activityId,
            liveRun,
            "shutdown",
            false,
            options.signal,
            "host_shutdown",
          );
        });
      } else if (!this.store.getActivityTerminalEvent(act.activityId)) {
        this.finishActivity(act.activityId, "host_shutdown");
      }
    }
  }

  private async stopActivityRunLocked(
    activityId: string,
    run: RunRecord,
    stopIntent: StopIntent,
    forceKill: boolean,
    signal?: AbortSignal,
    explicitReason?: ActivityTerminalReason,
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

    const resolvedReason: ActivityTerminalReason = revokedMidStop
      ? "trust_revoked"
      : (explicitReason ??
        (finalStopIntent === "evict"
          ? "reclaimed"
          : finalStopIntent === "shutdown"
            ? "host_shutdown"
            : finalStopIntent === "user_suspend"
              ? "suspended"
              : "killed"));

    this.finishActivity(activityId, resolvedReason, {
      processState: "exited",
    });
  }
}
