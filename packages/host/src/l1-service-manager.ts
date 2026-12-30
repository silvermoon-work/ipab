import {
  KernelApiError,
  type KernelClient,
  type Verdict,
} from "@ipab/kernel-client";
import { launchWithIntent, waitForSessionExit } from "./l1-reconciler.js";
import type {
  L1Store,
  LaunchGrantRecord,
  RestartPolicy,
  RunRecord,
  ServiceRecord,
  ServiceRuntimeRecord,
  StopIntent,
} from "./l1-store.js";
import { verifyLaunchGates } from "./l1-trust-monitor.js";

export const SERVICE_FAILURE_WINDOW_MS = 120_000;
export const SERVICE_WINDOW_FAILURE_LIMIT = 5;
export const SERVICE_CONSECUTIVE_FAILURE_LIMIT = 8;
export const SERVICE_STABLE_RUN_RESET_MS = 300_000;
export const SERVICE_MAX_BACKOFF_MS = 60_000;

export type ServiceManagerErrorCode =
  | "SERVICE_NOT_FOUND"
  | "SERVICE_EXISTS"
  | "INVALID_INPUT"
  | "CIRCUIT_OPEN"
  | "TRUST_DENIED"
  | "TRUST_UNAVAILABLE"
  | "RECONCILING";

export class ServiceManagerError extends Error {
  readonly code: ServiceManagerErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ServiceManagerErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ServiceManagerError";
    this.code = code;
    this.details = details;
  }
}

export interface RegisterServiceInput {
  readonly serviceId: string;
  readonly appCid: string;
  readonly argvTemplate?: readonly string[];
  readonly restartPolicy?: RestartPolicy;
  readonly contractVersion?: string;
}

export interface UpdateServiceInput {
  readonly appCid?: string;
  readonly argvTemplate?: readonly string[];
  readonly restartPolicy?: RestartPolicy;
  readonly contractVersion?: string;
}

export interface ServiceView {
  readonly service: ServiceRecord;
  readonly runtime: ServiceRuntimeRecord;
  readonly activeRun: RunRecord | null;
  readonly activeGrant: LaunchGrantRecord | null;
}

export interface L1ServiceManagerOptions {
  readonly store: L1Store;
  readonly client:
    | Pick<KernelClient, "session" | "trust">
    | (() => Pick<KernelClient, "session" | "trust">);
  readonly deviceId: string;
  readonly now?: () => number;
  readonly random?: () => number;
}

/**
 * Exponential backoff with jitter: `min(60s, 1s * 2^(n-1) * random[0.8, 1.2])`.
 */
export function computeServiceBackoffMs(
  consecutiveFailures: number,
  random: () => number = Math.random,
): number {
  const n = Math.max(1, Math.floor(consecutiveFailures));
  const jitter = 0.8 + Math.max(0, Math.min(1, random())) * 0.4;
  const raw = 1_000 * 2 ** (n - 1) * jitter;
  return Math.min(SERVICE_MAX_BACKOFF_MS, Math.round(raw));
}

function argvEquals(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isActiveRunStatus(status: RunRecord["status"]): boolean {
  return (
    status === "intent" ||
    status === "starting" ||
    status === "running" ||
    status === "stopping" ||
    status === "start_unknown"
  );
}

/**
 * `systemd`-inspired resident service orchestrator for L1 host shell.
 * - Separates `enabled` / `desired` / `observed` state.
 * - Uses `workbenchRunId` to distinguish full boot (starts enabled services) from crash recovery (preserves `desired`).
 * - Enforces dual-gate trust verification before every launch.
 * - Implements exponential backoff + 120s/5-failure & 8-consecutive circuit breaker + 300s stable-run reset.
 * - Records explicit stop intent before stopping so manual/shutdown/revoke stops never trigger self-healing.
 * - Transport disconnects/timeouts transition to `reconciling` without counting as crashes.
 */
export class L1ServiceManager {
  private readonly store: L1Store;
  private readonly clientSource: L1ServiceManagerOptions["client"];
  private readonly deviceId: string;
  private readonly now: () => number;
  private readonly random: () => number;

  private lastWorkbenchRunId: string | null = null;
  private readonly failureWindowMap = new Map<string, number[]>();
  private readonly serviceLocks = new Map<string, Promise<void>>();

  constructor(options: L1ServiceManagerOptions) {
    this.store = options.store;
    this.clientSource = options.client;
    this.deviceId = options.deviceId;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  private get client(): Pick<KernelClient, "session" | "trust"> {
    return typeof this.clientSource === "function"
      ? this.clientSource()
      : this.clientSource;
  }

  private async withServiceLock<T>(
    serviceId: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const prev = this.serviceLocks.get(serviceId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.serviceLocks.set(serviceId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.serviceLocks.get(serviceId) === chained) {
        this.serviceLocks.delete(serviceId);
      }
    }
  }

  private requireService(serviceId: string): {
    service: ServiceRecord;
    runtime: ServiceRuntimeRecord;
  } {
    const service = this.store.getService(serviceId);
    if (!service) {
      throw new ServiceManagerError(
        "SERVICE_NOT_FOUND",
        `Service "${serviceId}" not found.`,
      );
    }
    const runtime = this.store.getServiceRuntime(serviceId);
    if (!runtime) {
      throw new ServiceManagerError(
        "SERVICE_NOT_FOUND",
        `Service runtime for "${serviceId}" not found.`,
      );
    }
    return { service, runtime };
  }

  private findLatestActiveRun(serviceId: string): RunRecord | null {
    const runs = this.store.listRunsByOwner("service", serviceId);
    return runs.find((r) => isActiveRunStatus(r.status)) ?? null;
  }

  private buildView(serviceId: string): ServiceView {
    const { service, runtime } = this.requireService(serviceId);
    return {
      service,
      runtime,
      activeRun: this.findLatestActiveRun(serviceId),
      activeGrant: this.store.getActiveLaunchGrant("service", serviceId),
    };
  }

  /**
   * Register a service (disabled and stopped by default; never auto-executes).
   */
  register(input: RegisterServiceInput): ServiceView {
    const serviceId = input.serviceId.trim();
    const appCid = input.appCid.trim();
    if (!serviceId || !appCid) {
      throw new ServiceManagerError(
        "INVALID_INPUT",
        "serviceId and appCid must be nonempty.",
      );
    }
    if (this.store.getService(serviceId)) {
      throw new ServiceManagerError(
        "SERVICE_EXISTS",
        `Service "${serviceId}" already exists.`,
      );
    }
    this.store.upsertService({
      serviceId,
      appCid,
      argvTemplate: input.argvTemplate ?? [],
      restartPolicy: input.restartPolicy ?? "on-failure",
      contractVersion: input.contractVersion ?? "1",
      enabled: false,
      desired: "stopped",
    });
    return this.buildView(serviceId);
  }

  private async evaluateTrustForGrant(
    appCid: string,
    signal?: AbortSignal,
  ): Promise<Verdict> {
    let verdict: Verdict;
    try {
      verdict = await this.client.trust.evaluate(
        { appCid, deviceId: this.deviceId },
        signal ? { signal } : undefined,
      );
    } catch (err) {
      if (
        !(err instanceof KernelApiError) ||
        err.code === "trust.unavailable" ||
        err.code === "kernel.busy"
      ) {
        throw new ServiceManagerError(
          "TRUST_UNAVAILABLE",
          `Trust evaluation unavailable: ${err instanceof Error ? err.message : String(err)}`,
          { reason: "trust_unavailable" },
        );
      }
      throw err;
    }
    if (!verdict.trusted) {
      throw new ServiceManagerError(
        "TRUST_DENIED",
        `Kernel trust verdict denied app "${appCid}" on device "${this.deviceId}".`,
        { reason: "untrusted" },
      );
    }
    return verdict;
  }

  async enable(
    serviceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ServiceView> {
    return this.withServiceLock(serviceId, async () => {
      options.signal?.throwIfAborted();
      const { service, runtime } = this.requireService(serviceId);
      const gate = await verifyLaunchGates(
        this.store,
        this.client,
        {
          ownerKind: "service",
          ownerId: serviceId,
          deviceId: this.deviceId,
          appCid: service.appCid,
          argv: service.argvTemplate,
          contractVersion: service.contractVersion,
        },
        options,
      );
      options.signal?.throwIfAborted();
      if (!gate.allowed) {
        if (gate.reason === "trust_unavailable") {
          throw new ServiceManagerError("TRUST_UNAVAILABLE", gate.message, {
            reason: gate.reason,
          });
        }
        throw new ServiceManagerError(
          "TRUST_DENIED",
          `${gate.message} Run "ipab service authorize ${serviceId}" first.`,
          { reason: gate.reason },
        );
      }
      this.store.transaction(() => {
        this.store.upsertService({
          serviceId: service.serviceId,
          appCid: service.appCid,
          argvTemplate: service.argvTemplate,
          restartPolicy: service.restartPolicy,
          contractVersion: service.contractVersion,
          enabled: true,
          desired: service.desired,
        });
        if (runtime.status === "blocked_trust") {
          this.store.updateServiceRuntime(service.serviceId, {
            status: "stopped",
            lastError: null,
          });
        }
      });
      return this.buildView(serviceId);
    });
  }

  /**
   * Explicitly authorize a service (issues a fresh `launch_grant` locking current L0 epoch/barrier)
   * without altering `enabled` or clearing circuit-breaker `failed` state.
   */
  async authorize(
    serviceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ServiceView> {
    return this.withServiceLock(serviceId, async () => {
      options.signal?.throwIfAborted();
      const { service, runtime } = this.requireService(serviceId);
      const verdict = await this.evaluateTrustForGrant(
        service.appCid,
        options.signal,
      );
      options.signal?.throwIfAborted();
      this.store.transaction(() => {
        this.store.createLaunchGrant({
          ownerKind: "service",
          ownerId: service.serviceId,
          deviceId: this.deviceId,
          appCid: service.appCid,
          argv: service.argvTemplate,
          contractVersion: service.contractVersion,
          approvedEpoch: verdict.epoch,
          approvedBarrier: verdict.barrier,
        });
        if (runtime.status === "blocked_trust") {
          this.store.updateServiceRuntime(service.serviceId, {
            status: "stopped",
            lastError: null,
          });
        }
      });
      return this.buildView(serviceId);
    });
  }

  async disable(
    serviceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ServiceView> {
    return this.withServiceLock(serviceId, async () => {
      options.signal?.throwIfAborted();
      const { service } = this.requireService(serviceId);
      this.store.upsertService({
        serviceId: service.serviceId,
        appCid: service.appCid,
        argvTemplate: service.argvTemplate,
        restartPolicy: service.restartPolicy,
        contractVersion: service.contractVersion,
        enabled: false,
        desired: "stopped",
      });
      await this.stopActiveRun(serviceId, "user_stop", options.signal);
      return this.buildView(serviceId);
    });
  }

  /**
   * Reconcile services at workbench boot or crash-recovery:
   * - Full boot (`workbenchRunId !== lastWorkbenchRunId` unless overridden): starts all `enabled` services.
   * - Recovery (`workbenchRunId === lastWorkbenchRunId` or `modeOverride: "recovery"`): preserves existing `desired` state (never revives manually stopped services).
   */
  async reconcileBoot(
    workbenchRunId: string,
    options: {
      modeOverride?: "full_boot" | "recovery";
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    mode: "full_boot" | "recovery";
    started: string[];
    errors: Record<string, string>;
  }> {
    const mode =
      options.modeOverride ??
      (this.lastWorkbenchRunId !== workbenchRunId ? "full_boot" : "recovery");
    this.lastWorkbenchRunId = workbenchRunId;

    const started: string[] = [];
    const errors: Record<string, string> = {};

    for (const listed of this.store.listServices()) {
      await this.withServiceLock(listed.serviceId, async () => {
        const service = this.store.getService(listed.serviceId);
        const runtime = this.store.getServiceRuntime(listed.serviceId);
        if (!service || !runtime) return;

        const shouldRun =
          mode === "full_boot"
            ? service.enabled
            : service.desired === "running";
        if (!shouldRun) return;
        if (runtime.status === "failed" || runtime.status === "blocked_trust") {
          return;
        }

        const activeRun = this.findLatestActiveRun(service.serviceId);
        if (
          activeRun &&
          (activeRun.status === "running" ||
            activeRun.status === "starting" ||
            activeRun.status === "intent" ||
            activeRun.status === "start_unknown")
        ) {
          return;
        }

        try {
          await this.startLocked(service.serviceId, options);
          started.push(service.serviceId);
        } catch (err) {
          errors[service.serviceId] =
            err instanceof Error ? err.message : String(err);
        }
      });
    }

    return { mode, started, errors };
  }

  async start(
    serviceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ServiceView> {
    return this.withServiceLock(serviceId, () =>
      this.startLocked(serviceId, options),
    );
  }

  private async startLocked(
    serviceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ServiceView> {
    options.signal?.throwIfAborted();
    const { service, runtime } = this.requireService(serviceId);
    if (runtime.status === "failed") {
      throw new ServiceManagerError(
        "CIRCUIT_OPEN",
        `Service "${serviceId}" is in failed state; run resetFailed before starting.`,
      );
    }

    // Persist desired = running
    if (service.desired !== "running") {
      this.store.upsertService({
        serviceId: service.serviceId,
        appCid: service.appCid,
        argvTemplate: service.argvTemplate,
        restartPolicy: service.restartPolicy,
        contractVersion: service.contractVersion,
        enabled: service.enabled,
        desired: "running",
      });
    }

    const activeRun = this.findLatestActiveRun(serviceId);
    if (
      activeRun &&
      (activeRun.status === "running" ||
        activeRun.status === "starting" ||
        activeRun.status === "intent")
    ) {
      return this.buildView(serviceId);
    }

    const gate = await verifyLaunchGates(
      this.store,
      this.client,
      {
        ownerKind: "service",
        ownerId: serviceId,
        deviceId: this.deviceId,
        appCid: service.appCid,
        argv: service.argvTemplate,
        contractVersion: service.contractVersion,
      },
      options,
    );
    options.signal?.throwIfAborted();

    if (!gate.allowed) {
      if (gate.reason === "trust_unavailable") {
        this.store.updateServiceRuntime(serviceId, {
          status: "reconciling",
          lastError: gate.message,
        });
        throw new ServiceManagerError("TRUST_UNAVAILABLE", gate.message, {
          reason: gate.reason,
        });
      }
      this.store.updateServiceRuntime(serviceId, {
        status: "blocked_trust",
        nextRetryAt: null,
        lastError: gate.message,
      });
      throw new ServiceManagerError("TRUST_DENIED", gate.message, {
        reason: gate.reason,
      });
    }

    const nextGen = runtime.runGeneration + 1;
    this.store.updateServiceRuntime(serviceId, {
      runGeneration: nextGen,
      status: "starting",
      nextRetryAt: null,
      lastError: null,
    });

    const workspace = this.store.getWorkspace();
    try {
      const launched = await launchWithIntent(
        this.store,
        this.client,
        {
          ownerKind: "service",
          ownerId: serviceId,
          runGeneration: nextGen,
          appCid: service.appCid,
          baseArgv: service.argvTemplate,
          grantId: gate.grant.grantId,
          approvedEpoch: gate.verdict.epoch,
          approvedBarrier: gate.verdict.barrier,
          kernelBoot: workspace?.kernelBoot ?? null,
        },
        options,
      );

      if (launched.startUnknown) {
        // Transport / timeout failure: enter reconciling without counting as crash.
        this.store.updateServiceRuntime(serviceId, {
          status: "reconciling",
          lastError: "start_response_lost",
        });
        return this.buildView(serviceId);
      }

      this.store.updateServiceRuntime(serviceId, {
        status: "running",
        lastError: null,
      });
      return this.buildView(serviceId);
    } catch (err) {
      if (err instanceof KernelApiError) {
        this.recordCrashFailure(serviceId, err.message);
        throw err;
      }
      this.store.updateServiceRuntime(serviceId, {
        status: "reconciling",
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw new ServiceManagerError(
        "RECONCILING",
        `Service "${serviceId}" launch entered reconciling state: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async stop(
    serviceId: string,
    options: { stopIntent?: StopIntent; signal?: AbortSignal } = {},
  ): Promise<ServiceView> {
    return this.withServiceLock(serviceId, async () => {
      options.signal?.throwIfAborted();
      const { service } = this.requireService(serviceId);
      const intent = options.stopIntent ?? "user_stop";

      if (intent !== "shutdown" && service.desired !== "stopped") {
        this.store.upsertService({
          serviceId: service.serviceId,
          appCid: service.appCid,
          argvTemplate: service.argvTemplate,
          restartPolicy: service.restartPolicy,
          contractVersion: service.contractVersion,
          enabled: service.enabled,
          desired: "stopped",
        });
      }

      await this.stopActiveRun(serviceId, intent, options.signal);
      return this.buildView(serviceId);
    });
  }

  async restart(
    serviceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ServiceView> {
    return this.withServiceLock(serviceId, async () => {
      this.requireService(serviceId);
      await this.stopActiveRun(serviceId, "user_stop", options.signal);
      return this.startLocked(serviceId, options);
    });
  }

  update(serviceId: string, patch: UpdateServiceInput): ServiceView {
    const { service } = this.requireService(serviceId);
    const nextAppCid = patch.appCid?.trim() || service.appCid;
    const nextArgv = patch.argvTemplate ?? service.argvTemplate;
    const nextPolicy = patch.restartPolicy ?? service.restartPolicy;
    const nextContract = patch.contractVersion ?? service.contractVersion;

    const grantInvalidated =
      nextAppCid !== service.appCid ||
      nextContract !== service.contractVersion ||
      !argvEquals(nextArgv, service.argvTemplate);

    this.store.transaction(() => {
      this.store.upsertService({
        serviceId: service.serviceId,
        appCid: nextAppCid,
        argvTemplate: nextArgv,
        restartPolicy: nextPolicy,
        contractVersion: nextContract,
        enabled: service.enabled,
        desired: service.desired,
      });
      if (grantInvalidated) {
        const activeGrant = this.store.getActiveLaunchGrant(
          "service",
          serviceId,
        );
        if (activeGrant) {
          this.store.revokeLaunchGrant(activeGrant.grantId, "service_updated");
        }
      }
    });

    return this.buildView(serviceId);
  }

  async remove(
    serviceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ serviceId: string; removed: boolean }> {
    return this.withServiceLock(serviceId, async () => {
      options.signal?.throwIfAborted();
      this.requireService(serviceId);
      await this.stopActiveRun(serviceId, "user_stop", options.signal);
      this.store.transaction(() => {
        const grant = this.store.getActiveLaunchGrant("service", serviceId);
        if (grant) {
          this.store.revokeLaunchGrant(grant.grantId, "service_removed");
        }
        this.store.deleteService(serviceId);
      });
      this.failureWindowMap.delete(serviceId);
      return { serviceId, removed: true };
    });
  }

  resetFailed(serviceId: string): ServiceView {
    this.requireService(serviceId);
    this.failureWindowMap.delete(serviceId);
    this.store.updateServiceRuntime(serviceId, {
      status: "stopped",
      failureWindowStartedAt: null,
      consecutiveFailures: 0,
      nextRetryAt: null,
      lastError: null,
    });
    return this.buildView(serviceId);
  }

  list(): ServiceView[] {
    return this.store
      .listServices()
      .map((svc) => this.buildView(svc.serviceId));
  }

  inspect(serviceId: string): ServiceView {
    return this.buildView(serviceId);
  }

  /**
   * Process an exited run event:
   * - Never self-heals when `stopIntent !== 'none'`, `desired !== 'running'`, stale generation, or `blocked_trust`.
   * - Resets consecutive failure count if the run was stable for >= 300s.
   * - Applies backoff & circuit breaker (5 failures in 120s OR 8 consecutive failures -> `failed`).
   */
  async handleRunExited(runId: string): Promise<ServiceView | null> {
    const initialRun = this.store.getRun(runId);
    if (!initialRun || initialRun.ownerKind !== "service") return null;

    return this.withServiceLock(initialRun.ownerId, () => {
      const run = this.store.getRun(runId);
      if (!run || run.ownerKind !== "service") return null;

      const service = this.store.getService(run.ownerId);
      const runtime = this.store.getServiceRuntime(run.ownerId);
      if (!service || !runtime) return null;

      // Stale generation exit must never trigger self-healing.
      if (run.runGeneration < runtime.runGeneration) {
        return this.buildView(service.serviceId);
      }

      // Trust revocation: remain blocked_trust, never restart.
      if (
        run.stopIntent === "trust_revoke" ||
        run.status === "blocked_trust" ||
        runtime.status === "blocked_trust"
      ) {
        this.store.updateServiceRuntime(service.serviceId, {
          status: "blocked_trust",
          nextRetryAt: null,
        });
        return this.buildView(service.serviceId);
      }

      // Kernel boot change loss is settled to stopped for recovery orchestration, not counted as a crash failure.
      if (
        run.status === "lost" &&
        run.exitAttribution === "kernel_boot_changed"
      ) {
        if (runtime.status !== "failed") {
          this.store.updateServiceRuntime(service.serviceId, {
            status: "stopped",
            nextRetryAt: null,
          });
        }
        return this.buildView(service.serviceId);
      }

      // Explicit stop intent or desired=stopped: never self-heal.
      if (run.stopIntent !== "none" || service.desired !== "running") {
        this.store.updateServiceRuntime(service.serviceId, {
          status: "stopped",
          nextRetryAt: null,
        });
        return this.buildView(service.serviceId);
      }

      // Check if run ran stably for >= 300s before exiting -> reset consecutive failure count.
      if (run.startedAt) {
        const startedMs = Date.parse(run.startedAt);
        const endedMs = run.endedAt ? Date.parse(run.endedAt) : this.now();
        if (
          Number.isFinite(startedMs) &&
          Number.isFinite(endedMs) &&
          endedMs - startedMs >= SERVICE_STABLE_RUN_RESET_MS
        ) {
          this.failureWindowMap.delete(service.serviceId);
          this.store.updateServiceRuntime(service.serviceId, {
            consecutiveFailures: 0,
            failureWindowStartedAt: null,
          });
        }
      }

      if (service.restartPolicy === "never") {
        this.store.updateServiceRuntime(service.serviceId, {
          status: "stopped",
          nextRetryAt: null,
        });
        return this.buildView(service.serviceId);
      }

      if (
        service.restartPolicy === "on-failure" &&
        run.exitKind === "code" &&
        run.exitCode === 0
      ) {
        this.store.updateServiceRuntime(service.serviceId, {
          status: "stopped",
          nextRetryAt: null,
        });
        return this.buildView(service.serviceId);
      }

      this.recordCrashFailure(
        service.serviceId,
        `Process exited (${run.exitKind ?? "unknown"}${run.exitCode !== null ? `:${String(run.exitCode)}` : ""})`,
      );
      return this.buildView(service.serviceId);
    });
  }

  /**
   * Periodic maintenance tick:
   * 1. Resets consecutive failures for services running stably >= 300s.
   * 2. Executes due backoff retries for `retrying` services with `desired === "running"`.
   */
  async tick(options: { signal?: AbortSignal } = {}): Promise<{
    resetStableIds: string[];
    retriedIds: string[];
  }> {
    const nowMs = this.now();
    const resetStableIds: string[] = [];
    const retriedIds: string[] = [];

    for (const listed of this.store.listServices()) {
      await this.withServiceLock(listed.serviceId, async () => {
        const service = this.store.getService(listed.serviceId);
        const runtime = this.store.getServiceRuntime(listed.serviceId);
        if (!service || !runtime) return;

        if (runtime.status === "running" && runtime.consecutiveFailures > 0) {
          const activeRun = this.findLatestActiveRun(service.serviceId);
          if (activeRun?.startedAt) {
            const startedMs = Date.parse(activeRun.startedAt);
            if (
              Number.isFinite(startedMs) &&
              nowMs - startedMs >= SERVICE_STABLE_RUN_RESET_MS
            ) {
              this.failureWindowMap.delete(service.serviceId);
              this.store.updateServiceRuntime(service.serviceId, {
                consecutiveFailures: 0,
                failureWindowStartedAt: null,
              });
              resetStableIds.push(service.serviceId);
            }
          }
        }

        if (
          runtime.status === "retrying" &&
          service.desired === "running" &&
          runtime.nextRetryAt !== null
        ) {
          const activeRun = this.findLatestActiveRun(service.serviceId);
          if (
            activeRun &&
            (activeRun.status === "running" ||
              activeRun.status === "starting" ||
              activeRun.status === "intent")
          ) {
            return;
          }
          const dueMs = Date.parse(runtime.nextRetryAt);
          if (Number.isFinite(dueMs) && nowMs >= dueMs) {
            retriedIds.push(service.serviceId);
            try {
              await this.startLocked(service.serviceId, options);
            } catch {
              // Error state already persisted by startLocked().
            }
          }
        }
      });
    }

    return { resetStableIds, retriedIds };
  }

  /**
   * Orderly shutdown of all running services via L0 `session.stop` (single 5s exit window).
   */
  async shutdownAll(options: { signal?: AbortSignal } = {}): Promise<void> {
    for (const service of this.store.listServices()) {
      await this.withServiceLock(service.serviceId, () =>
        this.stopActiveRun(service.serviceId, "shutdown", options.signal),
      );
    }
  }

  private recordCrashFailure(serviceId: string, errorMessage: string): void {
    const runtime = this.store.getServiceRuntime(serviceId);
    if (!runtime) return;

    const nowMs = this.now();
    const prevTimestamps = this.failureWindowMap.get(serviceId) ?? [];
    const windowCutoff = nowMs - SERVICE_FAILURE_WINDOW_MS;
    const recentTimestamps = prevTimestamps.filter((ts) => ts >= windowCutoff);
    recentTimestamps.push(nowMs);
    this.failureWindowMap.set(serviceId, recentTimestamps);

    const consecutive = runtime.consecutiveFailures + 1;
    const totalRestarts = runtime.totalRestarts + 1;
    const windowStartedAt = new Date(recentTimestamps[0]!).toISOString();

    if (
      recentTimestamps.length >= SERVICE_WINDOW_FAILURE_LIMIT ||
      consecutive >= SERVICE_CONSECUTIVE_FAILURE_LIMIT
    ) {
      this.store.updateServiceRuntime(serviceId, {
        status: "failed",
        failureWindowStartedAt: windowStartedAt,
        consecutiveFailures: consecutive,
        totalRestarts,
        nextRetryAt: null,
        lastError: errorMessage,
      });
      return;
    }

    const backoffMs = computeServiceBackoffMs(consecutive, this.random);
    const nextRetryAt = new Date(nowMs + backoffMs).toISOString();
    this.store.updateServiceRuntime(serviceId, {
      status: "retrying",
      failureWindowStartedAt: windowStartedAt,
      consecutiveFailures: consecutive,
      totalRestarts,
      nextRetryAt,
      lastError: errorMessage,
    });
  }

  private finalizeStoppedRun(
    serviceId: string,
    runId: string,
    stopIntent: StopIntent,
  ): void {
    const latestRun = this.store.getRun(runId);
    const revokedMidStop =
      stopIntent === "trust_revoke" ||
      latestRun?.stopIntent === "trust_revoke" ||
      latestRun?.status === "blocked_trust";
    const finalStopIntent: StopIntent = revokedMidStop
      ? "trust_revoke"
      : stopIntent;

    this.store.updateRun(runId, {
      status: revokedMidStop ? "blocked_trust" : "exited",
      stopIntent: finalStopIntent,
      exitAttribution: finalStopIntent,
      endedAt: new Date(this.now()).toISOString(),
    });
    this.store.updateServiceRuntime(serviceId, {
      status: revokedMidStop ? "blocked_trust" : "stopped",
      nextRetryAt: null,
    });
  }

  private async stopActiveRun(
    serviceId: string,
    stopIntent: StopIntent,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const activeRun = this.findLatestActiveRun(serviceId);
    if (!activeRun) {
      const runtime = this.store.getServiceRuntime(serviceId);
      if (runtime && runtime.status !== "blocked_trust") {
        this.store.updateServiceRuntime(serviceId, {
          status: "stopped",
          nextRetryAt: null,
        });
      }
      return;
    }

    // Persist explicit stopIntent BEFORE calling L0 session.stop.
    this.store.updateRun(activeRun.runId, {
      stopIntent,
      status: activeRun.status === "running" ? "stopping" : activeRun.status,
    });

    if (!activeRun.sessionId) {
      this.finalizeStoppedRun(serviceId, activeRun.runId, stopIntent);
      return;
    }

    try {
      const callOpts = signal ? { signal } : undefined;
      const snap =
        stopIntent === "trust_revoke"
          ? await this.client.session.kill(
              { sessionId: activeRun.sessionId },
              callOpts,
            )
          : await this.client.session.stop(
              { sessionId: activeRun.sessionId },
              callOpts,
            );
      if (snap.process.state.kind !== "exited") {
        await waitForSessionExit(
          this.client,
          activeRun.sessionId,
          signal ? { signal } : undefined,
        );
      }
      this.finalizeStoppedRun(serviceId, activeRun.runId, stopIntent);
    } catch (err) {
      if (err instanceof KernelApiError && err.code === "session.notFound") {
        this.finalizeStoppedRun(serviceId, activeRun.runId, stopIntent);
        return;
      }
      // Transport disconnect / timeout -> reconciling, never counted as crash.
      this.store.updateServiceRuntime(serviceId, {
        status: "reconciling",
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
