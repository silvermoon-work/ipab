import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  defaults,
  diagnoseUserConfig,
  type GatewayController as EmbeddedController,
  type GatewayMemberStatus,
  type GatewayState,
  type GatewayStatus,
  type HostApi,
  type MembershipSource,
} from "@ipab/host-client";
import {
  createGatewayController,
  GatewayHttpError,
  loadGatewayIdentity,
  verifyDirectoryEnvelope,
} from "#gateway";

export type { GatewayState, GatewayStatus };

export interface ValidatedGatewayConfig {
  readonly host: string;
  readonly port: number;
  readonly identityRef: string;
  readonly directoryPath?: string;
}

export interface GatewayController {
  start(
    config: ValidatedGatewayConfig,
    signal: AbortSignal,
  ): Promise<void> | void;
  status?(): GatewayStatus;
  refreshMembership?(): Promise<void>;
  beginTrustMutationBarrier?(): void;
  endTrustMutationBarrier?(): Promise<void>;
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

const ALLOWED_STATES: ReadonlySet<GatewayState> = new Set([
  "disabled",
  "starting",
  "listening",
  "unavailable",
  "stopping",
]);

function sanitizeMemberStatus(raw: unknown): GatewayMemberStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const entry = raw as Record<string, unknown>;
  if (
    typeof entry.deviceId !== "string" ||
    entry.deviceId.trim().length === 0
  ) {
    return null;
  }
  return {
    deviceId: entry.deviceId,
    authorized: entry.authorized === true,
    connected: entry.connected === true,
    activeConnections:
      typeof entry.activeConnections === "number" &&
      Number.isSafeInteger(entry.activeConnections) &&
      entry.activeConnections >= 0
        ? entry.activeConnections
        : 0,
    activeStreams:
      typeof entry.activeStreams === "number" &&
      Number.isSafeInteger(entry.activeStreams) &&
      entry.activeStreams >= 0
        ? entry.activeStreams
        : 0,
    lastSuccessAt:
      typeof entry.lastSuccessAt === "string" ? entry.lastSuccessAt : null,
  };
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
  const state: GatewayState = ALLOWED_STATES.has(raw.state)
    ? raw.state
    : "unavailable";
  const listening = state === "listening" && raw.listening === true;
  const members = Array.isArray(raw.members)
    ? raw.members
        .map((entry) => sanitizeMemberStatus(entry))
        .filter((entry): entry is GatewayMemberStatus => entry !== null)
    : undefined;
  const lastSuccessAt =
    typeof raw.lastSuccessAt === "string" || raw.lastSuccessAt === null
      ? raw.lastSuccessAt
      : undefined;
  return {
    enabled: raw.enabled,
    state,
    reason: typeof raw.reason === "string" ? raw.reason : null,
    listening,
    ...(listening && typeof raw.endpoint === "string"
      ? { endpoint: raw.endpoint }
      : {}),
    ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
    ...(members !== undefined ? { members } : {}),
  };
}

function extractFailureReason(err: unknown): string {
  if (err instanceof GatewayHttpError && /^[A-Z0-9_]+$/.test(err.code)) {
    return err.code;
  }
  return "GATEWAY_FAILED";
}

export interface EmbeddedGatewayControllerDeps {
  readonly stateDir: string;
  readonly hostApi: HostApi;
  readonly membership: MembershipSource;
  readonly deviceId: string;
  readonly directoryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Resolve and wire the real embedded `@ipab/gateway` mTLS TLS 1.3 controller.
 * Loads the configured Gateway identity & signed directory envelope, then
 * binds HTTPS/1.1 strictly on the validated host/port. Any failure throws a
 * sanitized `GatewayHttpError` which `GatewayLifecycle` degrades to `unavailable`.
 */
export function createEmbeddedGatewayController(
  deps: EmbeddedGatewayControllerDeps,
): GatewayController {
  let inner: EmbeddedController | null = null;

  return {
    async start(config, signal) {
      if (signal.aborted) {
        throw new GatewayHttpError(
          "GATEWAY_ABORTED",
          "Gateway start aborted.",
          503,
        );
      }

      const identityAlias = config.identityRef.startsWith("ref:")
        ? config.identityRef.slice(4)
        : config.identityRef;
      const identity = await loadGatewayIdentity({
        alias: identityAlias,
        ...(deps.env ? { env: deps.env } : {}),
      });
      if (identity.deviceId !== deps.deviceId) {
        throw new GatewayHttpError(
          "IDENTITY_DEVICE_MISMATCH",
          "Gateway identity deviceId does not match the local kernel deviceId.",
          500,
        );
      }

      let rawDirectory: Buffer;
      if (identity.directoryRaw) {
        rawDirectory = identity.directoryRaw;
      } else {
        const directoryFile =
          config.directoryPath ??
          deps.directoryPath ??
          path.join(deps.stateDir, "gateway", "directory.json");
        try {
          rawDirectory = await readFile(directoryFile);
        } catch (err) {
          throw new GatewayHttpError(
            "DIRECTORY_MISSING",
            `Gateway directory file is missing or unreadable: ${err instanceof Error ? err.message : String(err)}`,
            503,
          );
        }
      }

      if (
        !identity.directoryPublicKeyPem ||
        !identity.directoryKeyFingerprint
      ) {
        throw new GatewayHttpError(
          "DIRECTORY_KEY_MISSING",
          "Gateway identity is missing pinned directory signing public key metadata.",
          503,
        );
      }

      const currentMembership = await deps.membership.readCurrent(signal);
      const directory = verifyDirectoryEnvelope(rawDirectory, {
        directorySigningPublicKey: identity.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: identity.directoryKeyFingerprint,
        expectedRoot: identity.expectedRoot ?? currentMembership.root,
        ...(identity.lastDirectorySerial !== null
          ? { minSerial: identity.lastDirectorySerial }
          : {}),
      });

      inner = createGatewayController({
        identity,
        directory,
        bindHost: config.host,
        bindPort: config.port,
      });

      const status = await inner.start({
        stateDir: deps.stateDir,
        signal,
        hostApi: deps.hostApi,
        membership: deps.membership,
        deviceId: deps.deviceId,
        ...(deps.env ? { env: deps.env } : {}),
      });
      if (!status.listening) {
        throw new GatewayHttpError(
          status.reason && /^[A-Z0-9_]+$/.test(status.reason)
            ? status.reason
            : "GATEWAY_START_FAILED",
          status.reason ?? "Gateway failed to start.",
          503,
        );
      }
    },
    status() {
      if (!inner) {
        return {
          enabled: true,
          state: "unavailable",
          reason: "NOT_STARTED",
          listening: false,
        };
      }
      return inner.getStatus();
    },
    async refreshMembership() {
      if (!inner?.refreshMembership) return;
      await inner.refreshMembership();
    },
    beginTrustMutationBarrier() {
      inner?.beginTrustMutationBarrier?.();
    },
    async endTrustMutationBarrier() {
      if (!inner?.endTrustMutationBarrier) {
        if (inner?.refreshMembership) {
          await inner.refreshMembership();
        }
        return;
      }
      await inner.endTrustMutationBarrier();
    },
    async stop() {
      if (!inner) return;
      const current = inner;
      inner = null;
      await current.stop({ deadlineMs: DEFAULT_GATEWAY_STOP_TIMEOUT_MS });
    },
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
   * Synchronously await a membership refresh and revoked-connection cleanup on the active controller.
   */
  async refreshMembership(): Promise<void> {
    if (
      this.controllerActive &&
      this.controller?.refreshMembership &&
      !this.stopped
    ) {
      await this.controller.refreshMembership();
    }
  }

  beginTrustMutationBarrier(): void {
    if (
      this.controllerActive &&
      this.controller?.beginTrustMutationBarrier &&
      !this.stopped
    ) {
      this.controller.beginTrustMutationBarrier();
    }
  }

  async endTrustMutationBarrier(): Promise<void> {
    if (!this.controllerActive || this.stopped) return;
    if (this.controller?.endTrustMutationBarrier) {
      await this.controller.endTrustMutationBarrier();
    } else if (this.controller?.refreshMembership) {
      await this.controller.refreshMembership();
    }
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
    } catch (err) {
      if (isStale()) {
        return;
      }
      this.currentStatus = {
        enabled: true,
        state: "unavailable",
        reason: extractFailureReason(err),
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
