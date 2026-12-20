import {
  KernelApiError,
  type KernelClient,
  type KernelInfo,
  type Payload,
  type TrustApplyRequest,
  type TrustInstallRequest,
  type TrustListRequest,
} from "@ipab/kernel-client";
import { resolveKernelStateDir } from "./kernel-host.js";
import {
  ActivityManagerError,
  L1ActivityManager,
  type L1ActivityManagerOptions,
  type OpenActivityInput,
} from "./l1-activity-manager.js";
import {
  acquireWorkbenchLock,
  deriveL1Endpoint,
  type DeriveL1EndpointDeps,
  type L1EndpointInfo,
  type WorkbenchLockHandle,
} from "./l1-endpoint.js";
import { HandoffNoteError, L1HandoffNoteService } from "./l1-handoff-note.js";
import {
  L1IpcClient,
  L1IpcError,
  L1IpcServer,
  type L1HostStatusResponse,
} from "./l1-ipc.js";
import { L1Reconciler, parseCursor } from "./l1-reconciler.js";
import {
  L1ServiceManager,
  ServiceManagerError,
  type RegisterServiceInput,
  type UpdateServiceInput,
} from "./l1-service-manager.js";
import {
  getL1StorePath,
  L1Store,
  L1StoreError,
  type RunRecord,
} from "./l1-store.js";
import {
  L1TrustMonitor,
  type L1TrustMonitorOptions,
} from "./l1-trust-monitor.js";
import { L1KernelWatchdog, type L1WatchdogOptions } from "./l1-watchdog.js";

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 5_000;

export interface L1HostOptions {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly initTrust?: boolean;
  readonly trustRoot?: string;
  readonly nodeBin?: string;
  readonly binaryPath?: string;
  readonly verifyDirectory?: boolean;
  readonly maintenanceIntervalMs?: number;
  readonly watchdogOptions?: Partial<L1WatchdogOptions>;
  readonly endpointDeps?: DeriveL1EndpointDeps;
  readonly activityOptions?: Partial<
    Pick<
      L1ActivityManagerOptions,
      | "leaseTtlMs"
      | "maxBackgroundActivities"
      | "backgroundIdleTtlMs"
      | "maxConcurrentEvictions"
    >
  >;
  readonly trustMonitorOptions?: Partial<
    Pick<L1TrustMonitorOptions, "fullSweepIntervalMs" | "reconnectDelayMs">
  >;
}

function reqStr(body: Record<string, unknown>, field: string): string {
  const val = body[field];
  if (typeof val !== "string" || !val.trim()) {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a nonempty string.`,
      400,
    );
  }
  return val;
}

function optStr(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a string.`,
      400,
    );
  }
  return val;
}

function optStrArray(
  body: Record<string, unknown>,
  field: string,
): string[] | undefined {
  const val = body[field];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || !val.every((v) => typeof v === "string")) {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a string array.`,
      400,
    );
  }
  return val;
}

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

const DOMAIN_ERROR_STATUS: Readonly<Record<string, number>> = {
  note_conflict: 409,
  idempotency_conflict: 409,
  activity_not_found: 404,
  invalid_input: 400,
  SERVICE_NOT_FOUND: 404,
  SERVICE_EXISTS: 409,
  CIRCUIT_OPEN: 409,
  TRUST_DENIED: 403,
  TRUST_UNAVAILABLE: 503,
  RECONCILING: 503,
  INVALID_INPUT: 400,
  ACTIVITY_NOT_FOUND: 404,
  ATTACHMENT_NOT_FOUND: 404,
  SINGLETON_FORCE_NEW_REJECTED: 409,
  ACTIVITY_NOT_RUNNING: 409,
  SESSION_NOT_RUNNING: 409,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
};

function mapDomainError(err: unknown): L1IpcError {
  if (err instanceof L1IpcError) return err;
  if (
    err instanceof HandoffNoteError ||
    err instanceof ServiceManagerError ||
    err instanceof ActivityManagerError
  ) {
    const status = DOMAIN_ERROR_STATUS[err.code] ?? 400;
    return new L1IpcError(
      err.code,
      err.message,
      status,
      err.details ? { ...err.details } : undefined,
    );
  }
  if (err instanceof L1StoreError) {
    return new L1IpcError(
      err.code,
      err.message,
      DOMAIN_ERROR_STATUS[err.code] ?? 400,
    );
  }
  if (err instanceof KernelApiError) {
    return new L1IpcError(err.code, err.message, err.httpStatus || 502);
  }
  return new L1IpcError(
    "INTERNAL_ERROR",
    err instanceof Error ? err.message : String(err),
    500,
  );
}

/**
 * Unified L1 host shell runtime aggregating:
 * - Workbench lock & independent L1 SQLite store
 * - L0 `ipab-kernel` Watchdog
 * - Reconciler (Snapshot + Cursor)
 * - Trust Monitor (dual-gate + real-time kill-switch)
 * - Service Manager (`systemd`-style)
 * - ActivityManager (headless interactive sessions + LRU + single 5s `session.stop`)
 * - Handoff Note service (version CAS + append-only history)
 * - Local UDS / Windows Named Pipe HTTP/1.1 JSON IPC server (zero TCP, zero Web host)
 */
export class L1Host {
  readonly stateDir: string;
  private readonly options: L1HostOptions;

  private lock: WorkbenchLockHandle | null = null;
  private store: L1Store | null = null;
  private endpointInfo: L1EndpointInfo | null = null;
  private watchdog: L1KernelWatchdog | null = null;
  private reconciler: L1Reconciler | null = null;
  private trustMonitor: L1TrustMonitor | null = null;
  private serviceManager: L1ServiceManager | null = null;
  private activityManager: L1ActivityManager | null = null;
  private handoffNote: L1HandoffNoteService | null = null;
  private ipcServer: L1IpcServer | null = null;
  private kernelInfo: KernelInfo | null = null;
  private started = false;
  private stopped = true;
  private maintenanceTimer: NodeJS.Timeout | null = null;
  private maintenanceInFlight: Promise<void> | null = null;
  private lastRecoveredBoot: string | null = null;
  private bootRecoveryInFlight: {
    readonly boot: string;
    readonly promise: Promise<void>;
  } | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopWaiters: Array<() => void> = [];

  constructor(options: L1HostOptions) {
    this.options = options;
    this.stateDir = resolveKernelStateDir(options.stateDir);
  }

  getEndpoint(): string {
    if (!this.endpointInfo) {
      throw new Error("L1Host has not been started.");
    }
    return this.endpointInfo.endpoint;
  }

  getStore(): L1Store {
    if (!this.store) {
      throw new Error("L1Host has not been started.");
    }
    return this.store;
  }

  getKernelClient(): KernelClient {
    if (!this.watchdog) {
      throw new Error("L1Host has not been started.");
    }
    return this.watchdog.getClient();
  }

  async start(signal?: AbortSignal): Promise<L1HostStatusResponse> {
    if (this.ipcServer) {
      return this.getStatus();
    }
    this.stopPromise = null;
    this.stopped = false;

    const verifyDirectory = this.options.verifyDirectory ?? true;
    const lock = await acquireWorkbenchLock(this.stateDir, {
      verifyDirectory,
    });
    this.lock = lock;

    try {
      const store = new L1Store(getL1StorePath(this.stateDir));
      this.store = store;

      const endpointInfo = deriveL1Endpoint(
        this.stateDir,
        this.options.endpointDeps,
      );
      this.endpointInfo = endpointInfo;

      const prevWorkspace = store.getWorkspace();
      const persistedKernel = prevWorkspace
        ? {
            deviceId: prevWorkspace.deviceId,
            kernelBoot: prevWorkspace.kernelBoot,
            kernelPid: prevWorkspace.kernelPid,
          }
        : null;

      const watchdog = new L1KernelWatchdog({
        ...compact({
          env: this.options.env,
          initTrust: this.options.initTrust,
          trustRoot: this.options.trustRoot,
          nodeBin: this.options.nodeBin,
          binaryPath: this.options.binaryPath,
        }),
        persistedKernel,
        ...this.options.watchdogOptions,
        stateDir: this.stateDir,
        callbacks: {
          ...this.options.watchdogOptions?.callbacks,
          onKernelPidChanged: (pid, newInfo) => {
            this.options.watchdogOptions?.callbacks?.onKernelPidChanged?.(
              pid,
              newInfo,
            );
            if (store.getWorkspace()) {
              store.updateWorkspaceState({ kernelPid: pid });
            }
          },
          onHealthy: (newInfo) => {
            this.options.watchdogOptions?.callbacks?.onHealthy?.(newInfo);
            if (this.started && !this.stopPromise) {
              this.kernelInfo = newInfo;
              void this.handleKernelRecovered(newInfo);
            }
          },
          onShutdownFence: async () => {
            this.clearMaintenanceTimer();
            if (store.getWorkspace()) {
              store.updateWorkspaceState({ shutdownFence: true });
            }
            await this.options.watchdogOptions?.callbacks?.onShutdownFence?.();
          },
        },
      });
      this.watchdog = watchdog;

      const info = await watchdog.start(signal);
      this.kernelInfo = info;

      const boot = parseCursor(info.cursor).boot;
      const bootMode: "full_boot" | "recovery" =
        prevWorkspace !== null && !prevWorkspace.shutdownFence
          ? "recovery"
          : "full_boot";

      store.bindWorkspace({
        stateHash: endpointInfo.stateHash,
        deviceId: info.deviceId,
        workbenchRunId: lock.workbenchRunId,
        kernelBoot: prevWorkspace?.kernelBoot ?? boot,
        kernelPid: watchdog.getStatus().pid,
      });

      const client = watchdog.getClient();

      const serviceManager = new L1ServiceManager({
        store,
        client,
        deviceId: info.deviceId,
      });
      this.serviceManager = serviceManager;

      const activityManager = new L1ActivityManager({
        ...this.options.activityOptions,
        store,
        client,
        workspaceHash: endpointInfo.stateHash,
        deviceId: info.deviceId,
      });
      this.activityManager = activityManager;

      const reconciler = new L1Reconciler({
        store,
        client,
        onRunExited: (run) => {
          this.handleReconciledRunExited(run);
        },
        onReconciled: (summary) => {
          if (summary.bootChanged && this.started && !this.isStopping()) {
            void this.scheduleBootRecovery(summary.boot);
          }
        },
      });
      this.reconciler = reconciler;
      await reconciler.start();

      const trustMonitor = new L1TrustMonitor({
        ...this.options.trustMonitorOptions,
        store,
        client,
        deviceId: info.deviceId,
      });
      this.trustMonitor = trustMonitor;
      trustMonitor.start();

      await serviceManager.reconcileBoot(lock.workbenchRunId, {
        modeOverride: bootMode,
        ...(signal ? { signal } : {}),
      });
      this.lastRecoveredBoot = store.getWorkspace()?.kernelBoot ?? boot;

      this.handoffNote = new L1HandoffNoteService(store);

      const ipcServer = new L1IpcServer({
        endpoint: endpointInfo.endpoint,
        verifyDirectory,
        handler: (method, routePath, body) =>
          this.dispatchRoute(method, routePath, body),
      });
      await ipcServer.start();
      this.ipcServer = ipcServer;
      this.started = true;

      const maintenanceIntervalMs =
        this.options.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
      if (maintenanceIntervalMs > 0) {
        const timer = setInterval(() => {
          void this.runMaintenanceTick();
        }, maintenanceIntervalMs);
        timer.unref();
        this.maintenanceTimer = timer;
      }

      return this.getStatus();
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }
  }

  getStatus(): L1HostStatusResponse {
    if (
      !this.endpointInfo ||
      !this.lock ||
      !this.watchdog ||
      !this.store ||
      !this.kernelInfo
    ) {
      throw new Error("L1Host has not been started.");
    }
    const workspace = this.store.getWorkspace();
    return {
      stateDir: this.stateDir,
      stateHash: this.endpointInfo.stateHash,
      endpoint: this.endpointInfo.endpoint,
      workbenchRunId: this.lock.workbenchRunId,
      deviceId: this.kernelInfo.deviceId,
      kernel: this.kernelInfo,
      watchdog: this.watchdog.getStatus(),
      trustUnavailable: this.trustMonitor?.isTrustUnavailable() ?? false,
      shutdownFence: workspace?.shutdownFence ?? false,
    };
  }

  /**
   * Resolve once this host has completed orderly shutdown (whether initiated via IPC `host stop` or OS signal).
   */
  waitForStop(): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.stopWaiters.push(resolve);
    });
  }

  private resolveStopWaiters(): void {
    const waiters = this.stopWaiters;
    this.stopWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  /**
   * Orderly shutdown with shutdown fence:
   * 1. Persist shutdownFence = true
   * 2. Close L1 IPC server
   * 3. Stop all running services & activities via single 5s L0 `session.stop`
   * 4. Stop TrustMonitor, Reconciler, and Watchdog (L0 process)
   * 5. Close SQLite store & release workbench lock
   */
  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    const promise = this.performStop();
    this.stopPromise = promise;
    try {
      await promise;
    } finally {
      if (this.stopPromise === promise) {
        this.stopPromise = null;
      }
    }
  }

  /**
   * Run a single periodic maintenance pass:
   * - ServiceManager backoff retries & 300s stable-run counter reset
   * - ActivityManager expired lease pruning & background LRU eviction
   */
  async runMaintenanceTick(): Promise<void> {
    if (this.maintenanceInFlight) {
      return this.maintenanceInFlight;
    }
    if (
      this.stopPromise ||
      !this.store ||
      this.store.getWorkspace()?.shutdownFence
    ) {
      return;
    }
    const run = (async () => {
      try {
        await this.serviceManager?.tick();
      } catch {
        // Isolate service tick failures so background LRU eviction still runs.
      }
      if (this.stopPromise || this.store?.getWorkspace()?.shutdownFence) {
        return;
      }
      try {
        await this.activityManager?.evictBackgroundLru();
      } catch {
        // Isolate activity eviction failures.
      }
    })();
    this.maintenanceInFlight = run;
    try {
      await run;
    } finally {
      if (this.maintenanceInFlight === run) {
        this.maintenanceInFlight = null;
      }
    }
  }

  private clearMaintenanceTimer(): void {
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
  }

  private handleReconciledRunExited(run: RunRecord): void {
    if (this.stopPromise || this.store?.getWorkspace()?.shutdownFence) {
      return;
    }
    try {
      if (run.ownerKind === "service") {
        void this.serviceManager?.handleRunExited(run.runId).catch(() => {});
      } else {
        this.activityManager?.handleRunExited(run.runId);
      }
    } catch {
      // Never let a domain callback crash the reconciler event stream.
    }
  }

  private isStopping(): boolean {
    return (
      this.stopPromise !== null ||
      Boolean(this.store?.getWorkspace()?.shutdownFence)
    );
  }

  private async scheduleBootRecovery(boot: string): Promise<void> {
    if (
      !this.started ||
      this.isStopping() ||
      !this.serviceManager ||
      !this.lock
    ) {
      return;
    }
    if (this.lastRecoveredBoot === boot) {
      return;
    }
    if (this.bootRecoveryInFlight?.boot === boot) {
      return this.bootRecoveryInFlight.promise;
    }
    const previous = this.bootRecoveryInFlight?.promise ?? Promise.resolve();
    const workbenchRunId = this.lock.workbenchRunId;
    const svc = this.serviceManager;
    const run = previous
      .catch(() => {})
      .then(async () => {
        if (
          !this.started ||
          this.isStopping() ||
          this.lastRecoveredBoot === boot
        ) {
          return;
        }
        await svc.reconcileBoot(workbenchRunId, {
          modeOverride: "recovery",
        });
        this.lastRecoveredBoot = boot;
      });
    const entry = { boot, promise: run };
    this.bootRecoveryInFlight = entry;
    try {
      await run;
    } finally {
      if (this.bootRecoveryInFlight === entry) {
        this.bootRecoveryInFlight = null;
      }
    }
  }

  private async handleKernelRecovered(newInfo: KernelInfo): Promise<void> {
    if (this.isStopping()) return;
    let recoveredBoot = parseCursor(newInfo.cursor).boot;
    try {
      const summary = await this.reconciler!.reconcileOnce();
      recoveredBoot = summary.boot;
    } catch {
      // Best-effort reconcile step after kernel restart.
    }
    if (this.isStopping()) return;
    try {
      await this.scheduleBootRecovery(recoveredBoot);
    } catch {
      // Best-effort service recovery step after kernel restart.
    }
    if (this.isStopping()) return;
    try {
      await this.trustMonitor!.triggerScan();
    } catch {
      // Best-effort trust scan after kernel restart.
    }
  }

  private async performStop(): Promise<void> {
    this.started = false;
    this.clearMaintenanceTimer();
    // Keep the Node event loop alive until orderly teardown completes and waitForStop() resolves.
    const shutdownKeepAlive = setInterval(() => {}, 60_000);
    try {
      if (this.store?.getWorkspace()) {
        this.store.updateWorkspaceState({ shutdownFence: true });
      }
      const safeRun = async (fn: () => Promise<void>): Promise<void> => {
        try {
          await fn();
        } catch {
          // Ignore individual teardown errors so every subsystem still cleans up.
        }
      };
      if (this.bootRecoveryInFlight) {
        const pendingRecovery = this.bootRecoveryInFlight.promise;
        await safeRun(() => pendingRecovery);
      }
      this.lastRecoveredBoot = null;
      if (this.maintenanceInFlight) {
        const pending = this.maintenanceInFlight;
        await safeRun(() => pending);
      }
      if (this.ipcServer) {
        const target = this.ipcServer;
        this.ipcServer = null;
        await safeRun(() => target.stop());
      }
      if (this.serviceManager) {
        const target = this.serviceManager;
        this.serviceManager = null;
        await safeRun(() => target.shutdownAll());
      }
      if (this.activityManager) {
        const target = this.activityManager;
        this.activityManager = null;
        await safeRun(() => target.shutdownAll());
      }
      if (this.trustMonitor) {
        const target = this.trustMonitor;
        this.trustMonitor = null;
        await safeRun(() => target.stop());
      }
      if (this.reconciler) {
        const target = this.reconciler;
        this.reconciler = null;
        await safeRun(() => target.stop());
      }
      if (this.watchdog) {
        const target = this.watchdog;
        this.watchdog = null;
        await safeRun(() => target.stop());
      }
      if (this.store) {
        this.store.close();
        this.store = null;
      }
      if (this.lock) {
        const target = this.lock;
        this.lock = null;
        await safeRun(() => target.release());
      }
    } finally {
      clearInterval(shutdownKeepAlive);
      this.stopped = true;
      this.resolveStopWaiters();
    }
  }

  private async dispatchRoute(
    method: string,
    routePath: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    try {
      if (method === "GET" && routePath === "/v1/host/status") {
        return this.getStatus();
      }
      if (method === "POST" && routePath === "/v1/host/shutdown") {
        setImmediate(() => {
          void this.stop();
        });
        return { stopping: true };
      }

      if (method !== "POST") {
        throw new L1IpcError(
          "METHOD_NOT_ALLOWED",
          `Unsupported method ${method} for ${routePath}.`,
          405,
        );
      }

      const svc = this.serviceManager!;
      const act = this.activityManager!;
      const note = this.handoffNote!;
      const client = this.watchdog!.getClient();

      switch (routePath) {
        // ── Services ──
        case "/v1/services/register": {
          const input = {
            serviceId: reqStr(body, "serviceId"),
            appCid: reqStr(body, "appCid"),
            ...compact({
              argvTemplate: optStrArray(body, "argvTemplate"),
              restartPolicy: optStr(body, "restartPolicy"),
              contractVersion: optStr(body, "contractVersion"),
            }),
          } as RegisterServiceInput;
          return svc.register(input);
        }
        case "/v1/services/list":
          return { services: svc.list() };
        case "/v1/services/inspect":
          return svc.inspect(reqStr(body, "serviceId"));
        case "/v1/services/enable":
          return await svc.enable(reqStr(body, "serviceId"));
        case "/v1/services/authorize":
          return await svc.authorize(reqStr(body, "serviceId"));
        case "/v1/services/disable":
          return await svc.disable(reqStr(body, "serviceId"));
        case "/v1/services/start":
          return await svc.start(reqStr(body, "serviceId"));
        case "/v1/services/stop":
          return await svc.stop(reqStr(body, "serviceId"));
        case "/v1/services/restart":
          return await svc.restart(reqStr(body, "serviceId"));
        case "/v1/services/update": {
          const serviceId = reqStr(body, "serviceId");
          const patch = compact({
            appCid: optStr(body, "appCid"),
            argvTemplate: optStrArray(body, "argvTemplate"),
            restartPolicy: optStr(body, "restartPolicy"),
            contractVersion: optStr(body, "contractVersion"),
          }) as UpdateServiceInput;
          return svc.update(serviceId, patch);
        }
        case "/v1/services/remove":
          return await svc.remove(reqStr(body, "serviceId"));
        case "/v1/services/reset-failed":
          return svc.resetFailed(reqStr(body, "serviceId"));

        // ── Activities ──
        case "/v1/activities/open": {
          const openInput = {
            appCid: reqStr(body, "appCid"),
            stableAppIdentity: optStr(body, "stableAppIdentity"),
            targetId: typeof body.targetId === "string" ? body.targetId : null,
            canonicalTargetIdentity:
              typeof body.canonicalTargetIdentity === "string"
                ? body.canonicalTargetIdentity
                : null,
            argv: optStrArray(body, "argv"),
            contractVersion: optStr(body, "contractVersion"),
            singleton: Boolean(body.singleton),
            forceNew: Boolean(body.forceNew),
            participantId: optStr(body, "participantId"),
            leaseTtlMs:
              typeof body.leaseTtlMs === "number" ? body.leaseTtlMs : undefined,
          } as OpenActivityInput;
          return await act.open(openInput);
        }
        case "/v1/activities/list":
          return { activities: act.list() };
        case "/v1/activities/inspect":
          return act.inspect(reqStr(body, "activityId"));
        case "/v1/activities/attach":
          return act.attach(
            reqStr(body, "activityId"),
            reqStr(body, "participantId"),
            typeof body.leaseTtlMs === "number" ? body.leaseTtlMs : undefined,
          );
        case "/v1/activities/heartbeat":
          return act.heartbeat(
            reqStr(body, "attachmentId"),
            typeof body.leaseTtlMs === "number" ? body.leaseTtlMs : undefined,
          );
        case "/v1/activities/detach":
          return act.detach(reqStr(body, "attachmentId"));
        case "/v1/activities/suspend":
          return await act.suspend(reqStr(body, "activityId"));
        case "/v1/activities/kill":
          return await act.kill(reqStr(body, "activityId"));
        case "/v1/activities/request":
          return await act.request(
            reqStr(body, "activityId"),
            body.payload as Payload,
            typeof body.timeoutMilliseconds === "number"
              ? body.timeoutMilliseconds
              : undefined,
          );
        case "/v1/activities/notify":
          await act.notify(reqStr(body, "activityId"), body.payload as Payload);
          return {};
        case "/v1/activities/logs":
          return await act.readLogs(
            reqStr(body, "activityId"),
            compact({
              offset: typeof body.offset === "string" ? body.offset : null,
              limit: typeof body.limit === "number" ? body.limit : undefined,
            }) as { offset?: string | null; limit?: number },
          );

        // ── Handoff Notes ──
        case "/v1/notes/get":
          return note.get(reqStr(body, "activityId"));
        case "/v1/notes/set": {
          const activityId = reqStr(body, "activityId");
          const operationId = reqStr(body, "operationId");
          const expectedVersion =
            typeof body.expectedVersion === "number"
              ? body.expectedVersion
              : -1;
          const text =
            body.text === null
              ? null
              : typeof body.text === "string"
                ? body.text
                : (() => {
                    throw new L1IpcError(
                      "INVALID_INPUT",
                      'Field "text" must be a string or null.',
                      400,
                    );
                  })();
          const author = optStr(body, "author");
          return note.set(
            activityId,
            expectedVersion,
            text,
            operationId,
            author,
          );
        }
        case "/v1/notes/history":
          return { entries: note.history(reqStr(body, "activityId")) };

        // ── Trust ──
        case "/v1/trust/inspect":
          return await client.trust.inspect();
        case "/v1/trust/evaluate": {
          const appCid = reqStr(body, "appCid");
          const deviceId =
            optStr(body, "deviceId") ?? this.kernelInfo!.deviceId;
          return await client.trust.evaluate({ appCid, deviceId });
        }
        case "/v1/trust/list":
          return await client.trust.list(body as unknown as TrustListRequest);
        case "/v1/trust/install":
          return await client.trust.install(
            body as unknown as TrustInstallRequest,
          );
        case "/v1/trust/apply":
          return await client.trust.apply(body as unknown as TrustApplyRequest);

        default:
          throw new L1IpcError(
            "NOT_FOUND",
            `Unknown L1 IPC route "${routePath}".`,
            404,
          );
      }
    } catch (err) {
      throw mapDomainError(err);
    }
  }
}

/**
 * Return true only for transport-level connection failures indicating no L1 host is listening
 * on the target UDS / Windows Named Pipe endpoint (`ENOENT` / `ECONNREFUSED`).
 * Never returns true for protocol/business errors (`L1IpcError`).
 */
export function isL1TransportUnavailableError(err: unknown): boolean {
  if (err instanceof L1IpcError) return false;
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT" || code === "ECONNREFUSED") return true;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && cause !== err) {
    return isL1TransportUnavailableError(cause);
  }
  return false;
}

/**
 * Connect to an already-running L1 host over UDS / Named Pipe, or start an on-demand in-process L1Host
 * for the duration of `fn` and shut it down cleanly afterward.
 * Only transport-level connection failures (`ENOENT` / `ECONNREFUSED`) fall back to starting a host;
 * any business/protocol `L1IpcError` returned by an active host propagates directly.
 */
export async function withL1HostClient<T>(
  options: L1HostOptions,
  fn: (client: L1IpcClient) => Promise<T>,
): Promise<T> {
  const existingClient = new L1IpcClient({
    stateDir: options.stateDir,
    ...(options.endpointDeps ? { endpointDeps: options.endpointDeps } : {}),
  });
  let connected = false;
  try {
    await existingClient.hostStatus({ signal: AbortSignal.timeout(1_500) });
    connected = true;
  } catch (err) {
    if (!isL1TransportUnavailableError(err)) {
      throw err;
    }
  }
  if (connected) {
    return await fn(existingClient);
  }

  const host = new L1Host(options);
  await host.start();
  try {
    const client = new L1IpcClient({ endpoint: host.getEndpoint() });
    return await fn(client);
  } finally {
    await host.stop();
  }
}
