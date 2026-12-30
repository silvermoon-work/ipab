import path, { join } from "node:path";
import {
  HostApiError,
  HostError,
  isL1TransportUnavailableError,
  L1_API_VERSION,
  resolveKernelStateDir,
  type HostApi,
  type KernelInfo,
  type L1HostStatusResponse,
} from "@ipab/host-client";
import type {
  KernelClient,
  KernelInfo as L0KernelInfo,
} from "@ipab/kernel-client";
import {
  inspectKernel,
  inspectMainRoot,
  KernelIncompatibleError,
} from "./kernel-abi.js";
import {
  createEmbeddedGatewayController,
  GatewayLifecycle,
  type GatewayLifecycleOptions,
} from "./gateway-controller.js";
import { GatewayMembershipSource } from "./gateway-membership.js";
import { L1ActivityEventLog } from "./l1-activity-event-log.js";
import {
  L1ActivityManager,
  type L1ActivityManagerOptions,
} from "./l1-activity-manager.js";
import {
  acquireWorkbenchLock,
  deriveL1Endpoint,
  ensureSecureDirectory,
  type DeriveL1EndpointDeps,
  type L1EndpointInfo,
  type WorkbenchLockHandle,
} from "./l1-endpoint.js";
import { L1HandoffNoteService } from "./l1-handoff-note.js";
import { createL1HostApi } from "./l1-host-api.js";
import {
  assertSharedStateDirectory,
  createLocalContentApi,
  LocalPrivateRoot,
  type SharedKernelGeneration,
} from "./l1-private-content.js";
import { assertIdleL1Endpoint, L1IpcClient, L1IpcServer } from "./l1-ipc.js";
import { L1Reconciler, parseCursor } from "./l1-reconciler.js";
import { L1ServiceManager } from "./l1-service-manager.js";
import { getL1StorePath, L1Store, type RunRecord } from "./l1-store.js";
import {
  L1TrustMonitor,
  type L1TrustMonitorOptions,
} from "./l1-trust-monitor.js";
import { L1KernelWatchdog, type L1WatchdogOptions } from "./l1-watchdog.js";
import { L1WebHost, type L1WebHostOptions } from "./l1-web-host.js";
import { ManagedHomeLeases } from "./managed-home-leases.js";
import { ManagedHomeUpgrade } from "./managed-home-upgrade.js";
import { validateTrustRootFile } from "./trust-root.js";

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 5_000;
export const DEFAULT_INITIAL_TRUST_PROBE_TIMEOUT_MS = 2_000;
export const DEFAULT_BOOT_RECONCILE_MAX_ATTEMPTS = 3;
export const DEFAULT_BOOT_RECONCILE_RETRY_DELAY_MS = 250;

export interface L1HostOptions {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly initTrust?: boolean;
  readonly trustRoot?: string;
  readonly nodeBin?: string;
  readonly binaryPath?: string;
  readonly verifyDirectory?: boolean;
  readonly maintenanceIntervalMs?: number;
  readonly initialTrustProbeTimeoutMs?: number;
  readonly bootReconcileMaxAttempts?: number;
  readonly bootReconcileRetryDelayMs?: number;
  readonly watchdogOptions?: Partial<L1WatchdogOptions>;
  readonly managedStart?: {
    readonly runId: string;
    readonly afterLock: () => Promise<void>;
    readonly beforeKernel: () => Promise<void>;
    readonly beforeShutdown: () => Promise<void>;
  };
  readonly endpointDeps?: DeriveL1EndpointDeps;
  readonly gatewayOptions?: GatewayLifecycleOptions;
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
  readonly webHostOptions?: Partial<
    Pick<
      L1WebHostOptions,
      | "reconnectGraceMs"
      | "heartbeatIntervalMs"
      | "rpcTimeoutMs"
      | "maxConcurrentRpcPerTab"
      | "maxRequestBodyBytes"
      | "bindHost"
    >
  >;
}

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

async function awaitWithAbortSignal<T>(
  promise: Promise<T>,
  abortSignal: AbortSignal,
): Promise<T> {
  if (abortSignal.aborted) {
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new Error("Aborted");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(
        abortSignal.reason instanceof Error
          ? abortSignal.reason
          : new Error("Aborted"),
      );
    };
    abortSignal.addEventListener("abort", onAbort, { once: true });
  });
  // Suppress unhandled rejection if `promise` rejects after abort wins the race.
  promise.catch(() => {});
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      abortSignal.removeEventListener("abort", onAbort);
    }
  }
}

async function sleepWithAbortSignal(
  ms: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (abortSignal?.aborted) {
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new Error("Aborted");
  }
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(
        abortSignal?.reason instanceof Error
          ? abortSignal.reason
          : new Error("Aborted"),
      );
    };
    const cleanup = () => {
      abortSignal?.removeEventListener("abort", onAbort);
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Unified L1 host shell composition root aggregating:
 * - Workbench lock & independent L1 SQLite store
 * - L0 `ipab-kernel` Watchdog
 * - Reconciler (Snapshot + Cursor)
 * - Trust Monitor (dual-gate + real-time kill-switch)
 * - Service Manager (`systemd`-style)
 * - ActivityManager (headless interactive sessions + LRU + single 5s `session.stop`)
 * - Handoff Note service (version CAS + append-only history)
 * - Optional isolated GatewayController lifecycle slot (zero TCP by default)
 * - Semantic HostApi + local UDS / Windows Named Pipe HTTP/1.1 IPC server
 */
export class L1Host {
  readonly stateDir: string;
  private readonly options: L1HostOptions;

  private lock: WorkbenchLockHandle | null = null;
  private store: L1Store | null = null;
  private endpointInfo: L1EndpointInfo | null = null;
  private watchdog: L1KernelWatchdog | null = null;
  private privateRoot: LocalPrivateRoot | null = null;
  private reconciler: L1Reconciler | null = null;
  private trustMonitor: L1TrustMonitor | null = null;
  private serviceManager: L1ServiceManager | null = null;
  private activityManager: L1ActivityManager | null = null;
  private eventLog: L1ActivityEventLog | null = null;
  private webHost: L1WebHost | null = null;
  private handoffNote: L1HandoffNoteService | null = null;
  private membershipSource: GatewayMembershipSource | null = null;
  private gatewayLifecycle: GatewayLifecycle | null = null;
  private gatewayInitPromise: Promise<void> | null = null;
  private hostApi: HostApi | null = null;
  private ipcServer: L1IpcServer | null = null;
  private managedHome: ManagedHomeUpgrade | null = null;
  private kernelInfo: KernelInfo | null = null;
  private kernelEpoch = new AbortController();
  private kernelRecovery: Promise<void> | null = null;
  private kernelRecoveryAbort: AbortController | null = null;
  private kernelMonitorStop: Promise<unknown> | null = null;
  private started = false;
  private stopped = true;
  private maintenanceTimer: NodeJS.Timeout | null = null;
  private maintenanceInFlight: Promise<void> | null = null;
  private lastRecoveredBoot: string | null = null;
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
    const client = this.watchdog.getClient();
    if (this.kernelEpoch.signal.aborted) {
      throw new HostApiError(
        "KERNEL_UNAVAILABLE",
        "Kernel recovery has not completed.",
        503,
      );
    }
    return client;
  }

  getHostApi(): HostApi {
    if (!this.hostApi) {
      throw new Error("L1Host has not been started.");
    }
    return this.hostApi;
  }

  getWebHost(): L1WebHost | null {
    return this.webHost;
  }

  waitForGatewayInit(): Promise<void> {
    return this.gatewayInitPromise ?? Promise.resolve();
  }

  async start(signal?: AbortSignal): Promise<L1HostStatusResponse> {
    if (this.ipcServer) {
      return this.getStatus();
    }
    signal?.throwIfAborted();
    this.stopPromise = null;
    this.stopped = false;

    if (this.options.trustRoot !== undefined) {
      await validateTrustRootFile(this.options.trustRoot);
    }

    const verifyDirectory = this.options.verifyDirectory ?? true;
    await assertSharedStateDirectory(this.stateDir);
    const lock = await acquireWorkbenchLock(this.stateDir, {
      verifyDirectory,
      serialize: true,
      beforeReclaim: () =>
        assertIdleL1Endpoint(
          deriveL1Endpoint(this.stateDir, this.options.endpointDeps).endpoint,
        ),
      ...(this.options.managedStart
        ? { workbenchRunId: this.options.managedStart.runId }
        : {}),
    });
    this.lock = lock;

    try {
      await this.options.managedStart?.afterLock();
      await assertSharedStateDirectory(this.stateDir);
      if (verifyDirectory) {
        // Pre-create and harden `<stateDir>/runtime` before spawning ipab-kernel.
        // On elevated Windows accounts (e.g. GitHub Actions windows-latest),
        // TokenOwner defaults to BUILTIN\Administrators, so a directory created
        // by ipab-kernel itself fails its subsequent owner == TokenUser check.
        await ensureSecureDirectory(path.join(this.stateDir, "runtime"));
      }

      const store = new L1Store(getL1StorePath(this.stateDir));
      this.store = store;

      const endpointInfo = deriveL1Endpoint(
        this.stateDir,
        this.options.endpointDeps,
      );
      this.endpointInfo = endpointInfo;
      await assertIdleL1Endpoint(endpointInfo.endpoint);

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
        beforeSpawn: async () => {
          await this.options.watchdogOptions?.beforeSpawn?.();
          await assertSharedStateDirectory(this.stateDir);
        },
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
              this.invalidateKernel(new Error("Kernel connection changed."));
              this.recoverKernel(newInfo);
            }
          },
          onUnavailable: (error) => {
            this.options.watchdogOptions?.callbacks?.onUnavailable?.(error);
            this.invalidateKernel(error);
          },
          onShutdownFence: async () => {
            this.clearMaintenanceTimer();
            if (this.started && store.getWorkspace()) {
              store.updateWorkspaceState({ shutdownFence: true });
            }
            await this.options.watchdogOptions?.callbacks?.onShutdownFence?.();
          },
        },
      });
      this.watchdog = watchdog;

      await this.options.managedStart?.beforeKernel();
      const info = await watchdog.start(signal);
      const startupSignal = signal
        ? AbortSignal.any([signal, this.kernelEpoch.signal])
        : this.kernelEpoch.signal;
      this.kernelInfo = await this.readKernelStatus(info, startupSignal);

      const boot = parseCursor(this.kernelInfo.cursor).boot;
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
        client: () => watchdog.getClient(),
        deviceId: info.deviceId,
      });

      const eventLog = new L1ActivityEventLog({ store });
      this.eventLog = eventLog;

      let webHostRef: L1WebHost | null = null;

      const activityManager = new L1ActivityManager({
        ...this.options.activityOptions,
        store,
        client: () => watchdog.getClient(),
        getKernelSignal: () => this.getKernelWorkSignal(),
        workspaceHash: endpointInfo.stateHash,
        deviceId: info.deviceId,
        hasBrowserAttachment: (activityId) =>
          webHostRef?.hasBrowserAttachment(activityId) ?? false,
        onActivityEvent: (ev) => {
          eventLog.notifyEvent(ev);
          if (ev.kind === "terminal" && ev.reason) {
            webHostRef?.onActivityTerminated(ev.activityId, ev.reason);
          }
        },
      });

      const webHost = new L1WebHost({
        ...this.options.webHostOptions,
        store,
        activityManager,
        eventLog,
      });
      webHostRef = webHost;
      this.webHost = webHost;

      // Seal orphaned interactive activities from any previous Host boot BEFORE
      // L1Reconciler starts so they are sealed as `host_restarted` rather than `exited`,
      // and never re-adopted if stopping fails.
      await this.reconcileActivityBoot(activityManager, startupSignal);

      this.serviceManager = serviceManager;
      this.activityManager = activityManager;

      const reconciler = new L1Reconciler({
        store,
        client,
        onRunExited: (run) => {
          this.handleReconciledRunExited(run);
        },
      });
      this.reconciler = reconciler;
      await reconciler.start({ expectedBoot: boot, signal: startupSignal });

      const membershipSource = new GatewayMembershipSource({
        getKernelClient: () => this.getKernelClient(),
        selfDeviceId: info.deviceId,
        watermarkPath: join(this.stateDir, "gateway", "roster-watermark.json"),
        syncCredentialsEnv: this.options.env ?? process.env,
      });
      this.membershipSource = membershipSource;

      let gatewayLifecycleRef: GatewayLifecycle | null = null;

      const trustMonitor = new L1TrustMonitor({
        ...this.options.trustMonitorOptions,
        store,
        client,
        deviceId: info.deviceId,
        onTrustChanged: () => {
          membershipSource.invalidate();
          void gatewayLifecycleRef?.refreshMembership();
        },
        onActivityTrustRevoked: (activityId) => {
          activityManager.finishActivity(activityId, "trust_revoked");
        },
      });
      this.trustMonitor = trustMonitor;
      const initialProbeTimeoutMs = Math.max(
        1,
        this.options.initialTrustProbeTimeoutMs ??
          DEFAULT_INITIAL_TRUST_PROBE_TIMEOUT_MS,
      );
      const timeoutController = new AbortController();
      const probeTimer = setTimeout(() => {
        timeoutController.abort(
          new Error(
            `Initial trust probe timed out after ${String(initialProbeTimeoutMs)}ms`,
          ),
        );
      }, initialProbeTimeoutMs);
      probeTimer.unref();
      const probeSignal = AbortSignal.any([
        startupSignal,
        timeoutController.signal,
      ]);
      try {
        await awaitWithAbortSignal(
          trustMonitor.scanOnce(probeSignal),
          probeSignal,
        );
      } catch (err) {
        if (startupSignal.aborted) {
          throw err;
        }
        // Non-fatal initial probe timeout/failure; background SSE/sweep loops will continue.
      } finally {
        clearTimeout(probeTimer);
      }
      if (
        this.options.trustRoot !== undefined &&
        trustMonitor.isTrustUnavailable()
      ) {
        throw new HostError(
          `Kernel trust engine failed to initialize with --trust-root "${this.options.trustRoot}".`,
          1,
          "INVALID_TRUST_ROOT",
          "startup",
          { trustRoot: this.options.trustRoot },
        );
      }
      trustMonitor.start({ skipInitialScan: true });

      await serviceManager.reconcileBoot(lock.workbenchRunId, {
        modeOverride: bootMode,
        signal: startupSignal,
      });
      this.lastRecoveredBoot = store.getWorkspace()?.kernelBoot ?? boot;

      const handoffNote = new L1HandoffNoteService(store);
      this.handoffNote = handoffNote;

      const hostApi = createL1HostApi({
        getStatus: () => this.getStatus(),
        requestShutdown: async (expectedWorkbenchRunId) => {
          if (
            expectedWorkbenchRunId !== undefined &&
            this.lock?.workbenchRunId !== expectedWorkbenchRunId
          ) {
            throw new HostApiError(
              "CONFLICT",
              "Host changed before shutdown; no stop was requested.",
              409,
            );
          }
          await this.options.managedStart?.beforeShutdown();
          setImmediate(() => {
            void this.stop();
          });
        },
        isStopping: () => this.isStopping(),
        getKernelClient: () => this.getKernelClient(),
        getKernelSignal: () => this.getKernelWorkSignal(),
        getDeviceId: () => this.kernelInfo!.deviceId,
        serviceManager,
        activityManager,
        eventLog,
        webHost,
        handoffNote,
        onTrustMutationStart: () => {
          gatewayLifecycleRef?.beginTrustMutationBarrier();
        },
        onTrustMutated: async () => {
          membershipSource.invalidate();
          if (gatewayLifecycleRef?.getStatus().listening) {
            await gatewayLifecycleRef.endTrustMutationBarrier();
          } else {
            await gatewayLifecycleRef?.endTrustMutationBarrier();
            await membershipSource.readCurrent().catch(() => {});
          }
        },
      });
      this.hostApi = hostApi;
      const getGeneration = (): SharedKernelGeneration => {
        const client = this.getKernelClient();
        const kernel = this.kernelInfo;
        const pid = watchdog.getStatus().pid;
        if (!kernel || !pid || this.isStopping()) {
          throw new HostApiError(
            "HOST_NOT_READY",
            "The shared kernel is not ready.",
            503,
          );
        }
        return {
          client,
          pid,
          signal: this.kernelEpoch.signal,
          boot: parseCursor(kernel.cursor).boot,
          deviceId: kernel.deviceId,
        };
      };
      const privateRoot = new LocalPrivateRoot(
        this.stateDir,
        store.homes,
        getGeneration,
        () => this.isStopping(),
        () => this.getKernelWorkSignal(),
      );
      this.privateRoot = privateRoot;

      const gatewayLifecycle = new GatewayLifecycle({
        ...this.options.gatewayOptions,
        controller:
          this.options.gatewayOptions?.controller ??
          createEmbeddedGatewayController({
            stateDir: this.stateDir,
            hostApi,
            membership: membershipSource,
            deviceId: info.deviceId,
            ...(this.options.env ? { env: this.options.env } : {}),
          }),
      });
      gatewayLifecycleRef = gatewayLifecycle;
      this.gatewayLifecycle = gatewayLifecycle;

      startupSignal.throwIfAborted();
      const managedHome = new ManagedHomeUpgrade(
        new ManagedHomeLeases(store.homes, lock.workbenchRunId, getGeneration),
        endpointInfo.stateHash,
        lock.workbenchRunId,
      );
      this.managedHome = managedHome;
      const ipcServer = new L1IpcServer({
        endpoint: endpointInfo.endpoint,
        verifyDirectory,
        hostApi,
        localContent: createLocalContentApi(
          hostApi.content,
          privateRoot.content,
          () => this.getKernelWorkSignal(),
        ),
        temporaryRootStateDir: this.stateDir,
        managedHome,
        onFatal: (error) => {
          process.emitWarning(`L1 IPC listener failed: ${String(error)}`);
          void this.stop().catch((cause: unknown) => {
            process.emitWarning(`L1 IPC shutdown failed: ${String(cause)}`);
          });
        },
      });
      await ipcServer.start();
      this.ipcServer = ipcServer;
      startupSignal.throwIfAborted();

      // Isolated gateway initialization runs strictly AFTER local IPC is ready.
      const gatewayInit = gatewayLifecycle.startAsync(this.stateDir);
      this.gatewayInitPromise = gatewayInit;
      if (!this.options.gatewayOptions?.controller) {
        await awaitWithAbortSignal(gatewayInit, startupSignal);
      }
      startupSignal.throwIfAborted();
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
    const watchdog = this.watchdog.getStatus();
    const visibleKernel = this.kernelEpoch.signal.aborted
      ? null
      : this.kernelInfo;
    return {
      stateDir: this.stateDir,
      stateHash: this.endpointInfo.stateHash,
      endpoint: this.endpointInfo.endpoint,
      workbenchRunId: this.lock.workbenchRunId,
      deviceId: this.kernelInfo.deviceId,
      l1ApiVersion: L1_API_VERSION,
      kernel: visibleKernel,
      watchdog: { ...watchdog, info: visibleKernel },
      trustUnavailable:
        !visibleKernel || (this.trustMonitor?.isTrustUnavailable() ?? false),
      shutdownFence: workspace?.shutdownFence ?? false,
      gateway: this.gatewayLifecycle?.getStatus() ?? {
        enabled: null,
        state: "unavailable",
        reason: "INITIALIZING",
        listening: false,
      },
      capabilities: {
        activityExpectedSessionId: true,
        shutdownExpectedWorkbenchRunId: true,
      },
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
   * 1. Persist shutdownFence = true & abort/stop optional GatewayController
   * 2. Close L1 IPC server (aborting active streams/SSE with bounded drain)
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
      const signal = this.kernelEpoch.signal;
      if (signal.aborted) {
        const kernel = this.watchdog?.getStatus();
        if (kernel?.state === "healthy" && kernel.info) {
          this.recoverKernel(kernel.info);
        }
        return;
      }
      try {
        await this.serviceManager?.tick({ signal });
      } catch {
        // Isolate service tick failures so background LRU eviction still runs.
      }
      if (
        this.kernelEpoch.signal.aborted ||
        this.kernelEpoch.signal !== signal ||
        this.isStopping()
      ) {
        return;
      }
      try {
        await this.activityManager?.evictBackgroundLru({ signal });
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

  private getKernelWorkSignal(): AbortSignal {
    const signal = this.kernelEpoch.signal;
    if (signal.aborted) this.getKernelClient();
    return signal;
  }

  private async readKernelStatus(
    info: L0KernelInfo,
    signal?: AbortSignal,
  ): Promise<KernelInfo> {
    const client = this.watchdog!.getClient();
    const options = signal ? { signal } : undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) info = await inspectKernel(client, options);
      const main = await inspectMainRoot(client, options);
      if (parseCursor(info.cursor).boot === parseCursor(main.cursor).boot) {
        return { ...info, headCid: main.headCid, cursor: main.cursor };
      }
    }
    throw new Error(
      "Could not read main status from a consistent kernel boot.",
    );
  }

  private invalidateKernel(error: Error): void {
    this.managedHome?.invalidate();
    const reason = new HostApiError(
      error instanceof KernelIncompatibleError
        ? error.code
        : "KERNEL_UNAVAILABLE",
      error.message,
      503,
    );
    this.kernelEpoch.abort(reason);
    this.kernelRecoveryAbort?.abort(reason);
    this.membershipSource?.invalidate();
    this.kernelMonitorStop ??= Promise.allSettled([
      this.reconciler?.stop(),
      this.trustMonitor?.stop(),
    ]);
  }

  private recoverKernel(info: L0KernelInfo): void {
    if (this.kernelRecovery || this.isStopping() || !this.started) return;
    const recovery = new AbortController();
    this.kernelRecoveryAbort = recovery;
    this.kernelRecovery = (async () => {
      const monitorStop = this.kernelMonitorStop;
      this.kernelMonitorStop = null;
      await monitorStop;
      await this.maintenanceInFlight;
      recovery.signal.throwIfAborted();
      if (this.isStopping()) return;
      const status = await this.readKernelStatus(info, recovery.signal);
      const boot = parseCursor(status.cursor).boot;
      await this.reconciler!.start({
        expectedBoot: boot,
        signal: recovery.signal,
      });
      recovery.signal.throwIfAborted();
      if (this.lastRecoveredBoot !== boot) {
        await this.serviceManager!.reconcileBoot(this.lock!.workbenchRunId, {
          modeOverride: "recovery",
          signal: recovery.signal,
        });
        recovery.signal.throwIfAborted();
        this.lastRecoveredBoot = boot;
      }
      if (this.isStopping()) return;
      this.kernelInfo = status;
      this.kernelEpoch = new AbortController();
      this.trustMonitor!.start();
    })()
      .catch(async (error: unknown) => {
        if (recovery.signal.aborted) return;
        await this.reconciler?.stop();
        process.emitWarning(
          error instanceof Error ? error.message : String(error),
          { code: "KERNEL_RECOVERY" },
        );
      })
      .finally(() => {
        this.kernelRecovery = null;
        this.kernelRecoveryAbort = null;
      });
  }

  private async reconcileActivityBoot(
    activityManager: L1ActivityManager,
    signal?: AbortSignal,
  ): Promise<void> {
    const maxAttempts = Math.max(
      1,
      Math.floor(
        this.options.bootReconcileMaxAttempts ??
          DEFAULT_BOOT_RECONCILE_MAX_ATTEMPTS,
      ),
    );
    const retryDelayMs = Math.max(
      0,
      Math.floor(
        this.options.bootReconcileRetryDelayMs ??
          DEFAULT_BOOT_RECONCILE_RETRY_DELAY_MS,
      ),
    );

    let lastFailed: string[] = [];
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("Aborted");
      }
      const result = await activityManager.reconcileBoot(
        signal ? { signal } : {},
      );
      if (result.failedActivityIds.length === 0) {
        return;
      }
      lastFailed = result.failedActivityIds;
      if (attempt < maxAttempts) {
        await sleepWithAbortSignal(retryDelayMs, signal);
      }
    }

    throw new Error(
      `Failed to stop orphaned activities during Host boot reconciliation after ${String(maxAttempts)} attempt(s): ${lastFailed.join(", ")}`,
    );
  }

  private async performStop(): Promise<void> {
    const wasStarted = this.started;
    this.started = false;
    this.managedHome?.invalidate();
    const privateDrain = this.privateRoot?.stop();
    this.privateRoot = null;
    this.kernelRecoveryAbort?.abort();
    this.clearMaintenanceTimer();
    // Keep the Node event loop alive until orderly teardown completes and waitForStop() resolves.
    const shutdownKeepAlive = setInterval(() => {}, 60_000);
    try {
      if (wasStarted && this.store?.getWorkspace()) {
        this.store.updateWorkspaceState({ shutdownFence: true });
      }
      const safeRun = async (fn: () => Promise<void>): Promise<void> => {
        try {
          await fn();
        } catch {
          // Ignore individual teardown errors so every subsystem still cleans up.
        }
      };
      if (this.activityManager) {
        const target = this.activityManager;
        this.activityManager = null;
        await safeRun(() => target.shutdownAll());
        // Yield briefly so woken long-poll waiters can flush their terminal response
        // before Gateway and IPC servers drain active connections.
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      if (this.eventLog) {
        this.eventLog.dispose();
        this.eventLog = null;
      }
      if (this.webHost) {
        const target = this.webHost;
        this.webHost = null;
        await safeRun(() => target.stop());
      }
      if (this.gatewayLifecycle) {
        const target = this.gatewayLifecycle;
        this.gatewayLifecycle = null;
        this.gatewayInitPromise = null;
        await safeRun(() => target.stop());
      }
      await safeRun(async () => {
        await this.kernelRecovery;
      });
      this.lastRecoveredBoot = null;
      if (this.maintenanceInFlight) {
        try {
          await this.maintenanceInFlight;
        } catch {
          // Ignore teardown maintenance errors.
        }
      }
      if (this.ipcServer) {
        const target = this.ipcServer;
        this.ipcServer = null;
        await safeRun(() => target.stop());
      }
      this.managedHome = null;
      this.hostApi = null;
      await privateDrain;
      if (this.serviceManager) {
        const target = this.serviceManager;
        this.serviceManager = null;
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
        await safeRun(() =>
          target.stop(wasStarted ? {} : { detachAttached: true }),
        );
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
}

/**
 * Return true only for transport-level connection failures indicating no L1 host is listening
 * on the target UDS / Windows Named Pipe endpoint (`ENOENT` / `ECONNREFUSED`).
 * Never returns true for protocol/business errors (`L1IpcError`).
 */
export { isL1TransportUnavailableError };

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
  let existingClient: L1IpcClient | null = null;
  let connected = false;
  try {
    existingClient = new L1IpcClient({
      stateDir: options.stateDir,
      ...(options.endpointDeps ? { endpointDeps: options.endpointDeps } : {}),
    });
    await existingClient.hostStatus({ signal: AbortSignal.timeout(1_500) });
    connected = true;
  } catch (err) {
    if (!isL1TransportUnavailableError(err)) {
      throw err;
    }
  }
  if (connected && existingClient) {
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
