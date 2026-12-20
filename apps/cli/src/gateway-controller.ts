import { defaults, diagnoseUserConfig } from "@ipab/host-client";

export type GatewayState = "disabled" | "unavailable";

export interface GatewayStatus {
  readonly enabled: boolean | null;
  readonly state: GatewayState;
  readonly reason: string | null;
  readonly listening: false;
}

export interface ValidatedGatewayConfig {
  readonly host: string;
  readonly port: number;
  readonly identityRef: string;
}

export interface GatewayController {
  start(
    config: ValidatedGatewayConfig,
    signal: AbortSignal,
  ): Promise<void> | void;
  status?(): GatewayStatus;
  stop(signal: AbortSignal): Promise<void> | void;
}

export interface GatewayDiagnosis {
  readonly status: GatewayStatus;
  readonly validated: ValidatedGatewayConfig | null;
}

export const DEFAULT_GATEWAY_INIT_TIMEOUT_MS = 1_000;
export const DEFAULT_GATEWAY_STOP_TIMEOUT_MS = 1_000;

export async function diagnoseGatewayConfig(
  stateDir: string,
): Promise<GatewayDiagnosis> {
  const diag = await diagnoseUserConfig(stateDir);
  if (!diag.ok) {
    return {
      status: {
        enabled: null,
        state: "unavailable",
        reason: diag.code,
        listening: false,
      },
      validated: null,
    };
  }

  const enabled = diag.config["gateway.enabled"] === true;
  if (!enabled) {
    return {
      status: {
        enabled: false,
        state: "disabled",
        reason: null,
        listening: false,
      },
      validated: null,
    };
  }

  const port = diag.config["gateway.port"];
  if (typeof port !== "number") {
    return {
      status: {
        enabled: true,
        state: "unavailable",
        reason: "PORT_REQUIRED",
        listening: false,
      },
      validated: null,
    };
  }

  const identityRef = diag.config["gateway.identityRef"];
  if (typeof identityRef !== "string") {
    return {
      status: {
        enabled: true,
        state: "unavailable",
        reason: "IDENTITY_REQUIRED",
        listening: false,
      },
      validated: null,
    };
  }

  const host =
    typeof diag.config["gateway.host"] === "string"
      ? diag.config["gateway.host"]
      : (defaults["gateway.host"] as string);

  return {
    status: {
      enabled: true,
      state: "unavailable",
      reason: "C5_NOT_IMPLEMENTED",
      listening: false,
    },
    validated: {
      host,
      port,
      identityRef,
    },
  };
}

export interface GatewayLifecycleOptions {
  readonly controller?: GatewayController;
  readonly initTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
}

function sanitizeControllerStatus(raw?: GatewayStatus): GatewayStatus {
  if (!raw) {
    return {
      enabled: true,
      state: "unavailable",
      reason: "C5_NOT_IMPLEMENTED",
      listening: false,
    };
  }
  return {
    enabled: raw.enabled,
    state: raw.state === "disabled" ? "disabled" : "unavailable",
    reason: typeof raw.reason === "string" ? raw.reason : null,
    listening: false,
  };
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<
  { readonly timedOut: false; readonly value: T } | { readonly timedOut: true }
> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      resolve({ timedOut: true });
    }, timeoutMs);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * Isolated optional gateway lifecycle slot.
 * Never throws into L1Host.start()/stop(), never binds any socket by default,
 * and discards stale/late init results while reclaiming late resources.
 */
export class GatewayLifecycle {
  private readonly controller: GatewayController | undefined;
  private readonly initTimeoutMs: number;
  private readonly stopTimeoutMs: number;

  private currentStatus: GatewayStatus = {
    enabled: null,
    state: "unavailable",
    reason: "INITIALIZING",
    listening: false,
  };
  private generation = 0;
  private stopped = false;
  private initAbort: AbortController | null = null;
  private initTask: Promise<void> | null = null;
  private controllerActive = false;
  private stopPromise: Promise<void> | null = null;

  constructor(options: GatewayLifecycleOptions = {}) {
    this.controller = options.controller;
    this.initTimeoutMs =
      options.initTimeoutMs ?? DEFAULT_GATEWAY_INIT_TIMEOUT_MS;
    this.stopTimeoutMs =
      options.stopTimeoutMs ?? DEFAULT_GATEWAY_STOP_TIMEOUT_MS;
  }

  getStatus(): GatewayStatus {
    if (this.controllerActive && this.controller?.status && !this.stopped) {
      try {
        return sanitizeControllerStatus(this.controller.status());
      } catch {
        return {
          enabled: true,
          state: "unavailable",
          reason: "GATEWAY_FAILED",
          listening: false,
        };
      }
    }
    return this.currentStatus;
  }

  /**
   * Run isolated one-shot initialization after L1Host IPC is ready.
   * Safe to call without awaiting blocking local IPC readiness.
   */
  startAsync(stateDir: string): Promise<void> {
    this.stopped = false;
    this.stopPromise = null;
    const gen = ++this.generation;
    const abort = new AbortController();
    this.initAbort = abort;

    const task = this.runInitialize(stateDir, gen, abort);
    this.initTask = task;
    void task.finally(() => {
      if (this.initTask === task) {
        this.initTask = null;
      }
      if (this.initAbort === abort) {
        this.initAbort = null;
      }
    });
    return task;
  }

  private async runInitialize(
    stateDir: string,
    gen: number,
    abort: AbortController,
  ): Promise<void> {
    let diag: GatewayDiagnosis;
    try {
      diag = await diagnoseGatewayConfig(stateDir);
    } catch {
      if (this.generation === gen && !this.stopped) {
        this.currentStatus = {
          enabled: null,
          state: "unavailable",
          reason: "CONFIG_IO",
          listening: false,
        };
      }
      return;
    }

    if (this.generation !== gen || this.stopped) {
      return;
    }

    if (!diag.validated || !this.controller) {
      this.currentStatus = diag.status;
      return;
    }

    const controller = this.controller;
    const startPromise = new Promise<void>((resolve, reject) => {
      try {
        Promise.resolve(controller.start(diag.validated!, abort.signal)).then(
          () => {
            resolve();
          },
          (err: unknown) => {
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    // Ensure late completion after timeout or stop still cleans up the resource.
    void startPromise.then(
      () => {
        if (this.generation !== gen || this.stopped) {
          void this.invokeControllerStop(controller);
        }
      },
      () => {
        // Handled by race below or ignored when stale.
      },
    );

    const isStale = () => this.generation !== gen || this.stopped;
    try {
      const outcome = await raceWithTimeout(
        startPromise,
        this.initTimeoutMs,
        () => {
          abort.abort();
        },
      );
      if (isStale()) {
        return;
      }
      if (outcome.timedOut) {
        this.currentStatus = {
          enabled: true,
          state: "unavailable",
          reason: "GATEWAY_TIMEOUT",
          listening: false,
        };
        return;
      }
      this.controllerActive = true;
      this.currentStatus = sanitizeControllerStatus(controller.status?.());
    } catch {
      if (isStale()) {
        return;
      }
      this.currentStatus = {
        enabled: true,
        state: "unavailable",
        reason: "GATEWAY_FAILED",
        listening: false,
      };
    }
  }

  private async invokeControllerStop(
    controller: GatewayController,
  ): Promise<void> {
    const stopAbort = new AbortController();
    const stopPromise = (async () => {
      try {
        await controller.stop(stopAbort.signal);
      } catch {
        /* ignore stop errors during shutdown */
      }
    })();
    await raceWithTimeout(stopPromise, this.stopTimeoutMs, () => {
      stopAbort.abort();
    });
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    const promise = (async () => {
      this.stopped = true;
      this.generation += 1;
      this.initAbort?.abort();
      this.initAbort = null;

      const pendingInit = this.initTask;
      if (pendingInit) {
        await raceWithTimeout(
          (async () => {
            try {
              await pendingInit;
            } catch {
              /* ignore init errors during shutdown */
            }
          })(),
          this.stopTimeoutMs,
          () => {
            /* timeout elapsed while waiting for init */
          },
        );
      }

      if (this.controller && this.controllerActive) {
        this.controllerActive = false;
        await this.invokeControllerStop(this.controller);
      }
    })();
    this.stopPromise = promise;
    try {
      await promise;
    } finally {
      if (this.stopPromise === promise) {
        this.stopPromise = null;
      }
    }
  }
}
