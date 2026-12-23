import { existsSync } from "node:fs";
import type { Readable } from "node:stream";
import type { L1HostStatusResponse, OpenBytes } from "./host-api.js";
import { HostError, RemoteError, syntax } from "./host-error.js";
import { isHostFailureError } from "./host-failure.js";
import type {
  ActivityView,
  ActivityWaitInput,
  ActivityWaitResult,
  AttachmentRecord,
  Authority,
  Availability,
  ContentCommitRequest,
  ContentCommitResponse,
  ContentInspectRequest,
  ContentListRequest,
  ContentProbeRequest,
  DownloadCarOptions,
  DownloadCarResult,
  DownloadFileOptions,
  DownloadFileResult,
  Evidence,
  HandoffNoteCurrent,
  HandoffNoteHistoryEntry,
  HandoffNoteSetResult,
  Head,
  HostTrustApplyInput,
  Inspection,
  LogWindow,
  OpenActivityInput,
  OpenActivityResult,
  Page,
  Payload,
  Receipt,
  RegisterServiceInput,
  ServiceView,
  TrustApplyResponse,
  TrustInstallRequest,
  TrustListRequest,
  UpdateServiceInput,
  Verdict,
} from "./host-types.js";
import type { DeriveL1EndpointDeps } from "./l1-endpoint.js";
import {
  L1IpcClient,
  type L1IpcCallOptions,
  type OpenEventsClientOptions,
} from "./l1-ipc-client.js";
import { isL1TransportUnavailableError, L1IpcError } from "./l1-ipc-wire.js";

export type WorkbenchTarget =
  | { readonly kind: "local"; readonly stateDir: string }
  | { readonly kind: "remote"; readonly name: string };

export type WorkbenchMode = "ensure" | "existing";

const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateRemoteName(raw: string): string {
  if (!REMOTE_NAME_RE.test(raw)) {
    syntax(
      `Invalid --remote name "${raw}"; expected 1-64 characters matching [A-Za-z0-9][A-Za-z0-9._-]* (no URLs or credentials).`,
    );
  }
  return raw;
}

/**
 * Narrow semantic workbench client exposed to CLI commands and MCP tools.
 * Contains no raw KernelClient and no arbitrary route/path escape hatch.
 */
export interface WorkbenchClient {
  // ── Host ──
  hostStatus(opts?: L1IpcCallOptions): Promise<L1HostStatusResponse>;
  hostShutdown(opts?: L1IpcCallOptions): Promise<{ stopping: true }>;

  // ── Services ──
  serviceRegister(
    input: RegisterServiceInput,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceList(opts?: L1IpcCallOptions): Promise<{ services: ServiceView[] }>;
  serviceInspect(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceEnable(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceAuthorize(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceDisable(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceStart(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceStop(serviceId: string, opts?: L1IpcCallOptions): Promise<ServiceView>;
  serviceRestart(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceUpdate(
    serviceId: string,
    patch: UpdateServiceInput,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceRemove(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{ serviceId: string; removed: boolean }>;
  serviceResetFailed(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;

  // ── Activities ──
  activityOpen(
    input: Omit<OpenActivityInput, "signal">,
    opts?: L1IpcCallOptions,
  ): Promise<OpenActivityResult>;
  activityList(
    opts?: L1IpcCallOptions,
  ): Promise<{ activities: ActivityView[] }>;
  activityInspect(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView>;
  activityAttach(
    input: { activityId: string; participantId: string; leaseTtlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<AttachmentRecord>;
  activityHeartbeat(
    input: { attachmentId: string; leaseTtlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<AttachmentRecord>;
  activityDetach(
    attachmentId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{
    attachmentId: string;
    activityId: string;
    remainingAttachments: number;
  }>;
  activitySuspend(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView>;
  activityKill(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView>;
  activityRequest(
    input: {
      activityId: string;
      payload: Payload;
      timeoutMilliseconds?: number;
      expectedSessionId?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<Payload>;
  activityNotify(
    input: {
      activityId: string;
      payload: Payload;
      expectedSessionId?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<Record<string, never>>;
  activityLogs(
    input: { activityId: string; offset?: string | null; limit?: number },
    opts?: L1IpcCallOptions,
  ): Promise<LogWindow>;
  activityWait(
    input: ActivityWaitInput,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityWaitResult>;

  // ── Handoff Notes ──
  noteGet(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<HandoffNoteCurrent>;
  noteSet(
    input: {
      activityId: string;
      expectedVersion: number;
      text: string | null;
      operationId: string;
      author?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<HandoffNoteSetResult>;
  noteHistory(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{ entries: HandoffNoteHistoryEntry[] }>;

  // ── Trust ──
  trustInspect(opts?: L1IpcCallOptions): Promise<Authority>;
  trustEvaluate(
    input: { appCid: string; deviceId?: string },
    opts?: L1IpcCallOptions,
  ): Promise<Verdict>;
  trustList(
    input: TrustListRequest,
    opts?: L1IpcCallOptions,
  ): Promise<Evidence>;
  trustInstall(
    input: TrustInstallRequest,
    opts?: L1IpcCallOptions,
  ): Promise<Authority>;
  trustApply(
    input: HostTrustApplyInput,
    opts?: L1IpcCallOptions,
  ): Promise<TrustApplyResponse>;

  // ── Content & Events ──
  readonly content: {
    readonly snapshot: (opts?: L1IpcCallOptions) => Promise<Head>;
    readonly inspect: (
      req: ContentInspectRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Inspection>;
    readonly list: (
      req: ContentListRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Page>;
    readonly probe: (
      req: ContentProbeRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Availability>;
    readonly commit: (
      req: ContentCommitRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<ContentCommitResponse>;
  };
  uploadFile(
    source: Readable | Buffer | Uint8Array,
    opts?: L1IpcCallOptions,
  ): Promise<Receipt>;
  uploadCar(
    source: Readable | Buffer | Uint8Array,
    opts?: L1IpcCallOptions,
  ): Promise<Receipt>;
  downloadFile(options: DownloadFileOptions): Promise<DownloadFileResult>;
  downloadCar(options: DownloadCarOptions): Promise<DownloadCarResult>;
  openEvents(options: OpenEventsClientOptions): Promise<OpenBytes>;
}

/**
 * Narrow an `L1IpcClient` to `WorkbenchClient` without exposing arbitrary `request()`.
 */
export function createL1WorkbenchClient(ipc: L1IpcClient): WorkbenchClient {
  return {
    hostStatus: (opts) => ipc.hostStatus(opts),
    hostShutdown: (opts) => ipc.hostShutdown(opts),
    serviceRegister: (input, opts) => ipc.serviceRegister(input, opts),
    serviceList: (opts) => ipc.serviceList(opts),
    serviceInspect: (id, opts) => ipc.serviceInspect(id, opts),
    serviceEnable: (id, opts) => ipc.serviceEnable(id, opts),
    serviceAuthorize: (id, opts) => ipc.serviceAuthorize(id, opts),
    serviceDisable: (id, opts) => ipc.serviceDisable(id, opts),
    serviceStart: (id, opts) => ipc.serviceStart(id, opts),
    serviceStop: (id, opts) => ipc.serviceStop(id, opts),
    serviceRestart: (id, opts) => ipc.serviceRestart(id, opts),
    serviceUpdate: (id, patch, opts) => ipc.serviceUpdate(id, patch, opts),
    serviceRemove: (id, opts) => ipc.serviceRemove(id, opts),
    serviceResetFailed: (id, opts) => ipc.serviceResetFailed(id, opts),
    activityOpen: (input, opts) => ipc.activityOpen(input, opts),
    activityList: (opts) => ipc.activityList(opts),
    activityInspect: (id, opts) => ipc.activityInspect(id, opts),
    activityAttach: (input, opts) => ipc.activityAttach(input, opts),
    activityHeartbeat: (input, opts) => ipc.activityHeartbeat(input, opts),
    activityDetach: (id, opts) => ipc.activityDetach(id, opts),
    activitySuspend: (id, opts) => ipc.activitySuspend(id, opts),
    activityKill: (id, opts) => ipc.activityKill(id, opts),
    activityRequest: (input, opts) => ipc.activityRequest(input, opts),
    activityNotify: (input, opts) => ipc.activityNotify(input, opts),
    activityLogs: (input, opts) => ipc.activityLogs(input, opts),
    activityWait: (input, opts) => ipc.activityWait(input, opts),
    noteGet: (id, opts) => ipc.noteGet(id, opts),
    noteSet: (input, opts) => ipc.noteSet(input, opts),
    noteHistory: (id, opts) => ipc.noteHistory(id, opts),
    trustInspect: (opts) => ipc.trustInspect(opts),
    trustEvaluate: (input, opts) => ipc.trustEvaluate(input, opts),
    trustList: (input, opts) => ipc.trustList(input, opts),
    trustInstall: (input, opts) => ipc.trustInstall(input, opts),
    trustApply: (input, opts) => ipc.trustApply(input, opts),
    content: {
      snapshot: (opts) => ipc.content.snapshot(opts),
      inspect: (req, opts) => ipc.content.inspect(req, opts),
      list: (req, opts) => ipc.content.list(req, opts),
      probe: (req, opts) => ipc.content.probe(req, opts),
      commit: (req, opts) => ipc.content.commit(req, opts),
    },
    uploadFile: (source, opts) => ipc.uploadFile(source, opts),
    uploadCar: (source, opts) => ipc.uploadCar(source, opts),
    downloadFile: (options) => ipc.downloadFile(options),
    downloadCar: (options) => ipc.downloadCar(options),
    openEvents: (options) => ipc.openEvents(options),
  };
}

export interface RemoteWorkbenchDescriptor {
  readonly name: string;
  readonly origin?: string;
  readonly deviceId?: string;
  readonly identityRef?: string;
}

export interface RemoteWorkbenchResolver {
  resolve(
    name: string,
  ):
    | RemoteWorkbenchDescriptor
    | null
    | Promise<RemoteWorkbenchDescriptor | null>;
}

export interface RemoteWorkbenchConnector {
  connect<T>(
    descriptor: RemoteWorkbenchDescriptor,
    mode: WorkbenchMode,
    fn: (client: WorkbenchClient) => Promise<T>,
  ): Promise<T>;
}

export interface LocalHostStartOptions {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly endpointDeps?: DeriveL1EndpointDeps;
  readonly verifyDirectory?: boolean;
}

export interface LocalHostHandle {
  readonly endpoint: string;
  start(): Promise<unknown>;
  stop(): Promise<void>;
}

export interface WorkbenchConnectionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly endpointDeps?: DeriveL1EndpointDeps;
  readonly verifyDirectory?: boolean;
  readonly probeTimeoutMs?: number;
  readonly remoteResolver?: RemoteWorkbenchResolver;
  readonly remoteConnector?: RemoteWorkbenchConnector;
  readonly createLocalClient?: (
    target: { stateDir: string } | { endpoint: string },
  ) => WorkbenchClient;
  readonly createLocalHost?: (
    options: LocalHostStartOptions,
  ) => LocalHostHandle | Promise<LocalHostHandle>;
}

const DEFAULT_REMOTE_RESOLVER: RemoteWorkbenchResolver = {
  resolve: () => null,
};

function isLockContentionError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "WORKBENCH_LOCKED" || code === "EEXIST") return true;
  if (err instanceof Error && /lock/i.test(err.message)) return true;
  return false;
}

/**
 * Open a single scoped `WorkbenchClient` for either a Local or Remote target.
 * - Remote targets never touch local stateDir, config, locks, or sockets.
 * - Local `existing` never starts a host and throws `HOST_NOT_RUNNING` on ENOENT/ECONNREFUSED.
 * - Local `ensure` starts an on-demand host via `options.createLocalHost` ONLY if the initial
 *   `hostStatus` probe fails with ENOENT/ECONNREFUSED.
 */
export async function withWorkbench<T>(
  target: WorkbenchTarget,
  mode: WorkbenchMode,
  fn: (client: WorkbenchClient) => Promise<T>,
  options: WorkbenchConnectionOptions = {},
): Promise<T> {
  if (target.kind === "remote") {
    const resolver = options.remoteResolver ?? DEFAULT_REMOTE_RESOLVER;
    const descriptor = await resolver.resolve(target.name);
    if (!descriptor) {
      throw new RemoteError(
        `Unknown remote workbench "${target.name}". No remote workbench with this name is configured; omit --remote to target the local workbench.`,
        "REMOTE_UNKNOWN",
        { details: { targetKind: "remote", name: target.name } },
      );
    }
    if (!options.remoteConnector) {
      throw new RemoteError(
        `Remote workbench "${descriptor.name}" is unavailable: no remote connector is configured.`,
        "REMOTE_UNAVAILABLE",
        { details: { targetKind: "remote", name: descriptor.name } },
      );
    }
    try {
      return await options.remoteConnector.connect(descriptor, mode, fn);
    } catch (err) {
      if (
        err instanceof HostError ||
        err instanceof L1IpcError ||
        isHostFailureError(err)
      ) {
        throw err;
      }
      throw new RemoteError(
        `Remote workbench "${descriptor.name}" is unavailable: ${err instanceof Error ? err.message : String(err)}`,
        "REMOTE_UNAVAILABLE",
        { details: { targetKind: "remote", name: descriptor.name } },
      );
    }
  }

  const probeTimeoutMs = options.probeTimeoutMs ?? 1_500;
  const makeLocalClient = (
    spec: { stateDir: string } | { endpoint: string },
  ): WorkbenchClient => {
    if (options.createLocalClient) {
      return options.createLocalClient(spec);
    }
    const ipc =
      "endpoint" in spec
        ? new L1IpcClient({ endpoint: spec.endpoint })
        : new L1IpcClient({
            stateDir: spec.stateDir,
            ...(options.endpointDeps
              ? { endpointDeps: options.endpointDeps }
              : {}),
          });
    return createL1WorkbenchClient(ipc);
  };

  if (mode === "existing") {
    const makeHostNotRunningError = () =>
      new HostError(
        `L1 host is not running for state directory "${target.stateDir}". Start it with "ipab host run".`,
        1,
        "HOST_NOT_RUNNING",
        "state",
        { targetKind: "local", stateDir: target.stateDir },
      );
    if (!options.createLocalClient && !existsSync(target.stateDir)) {
      throw makeHostNotRunningError();
    }
    try {
      const existingClient = makeLocalClient({ stateDir: target.stateDir });
      return await fn(existingClient);
    } catch (err) {
      if (isL1TransportUnavailableError(err)) {
        throw makeHostNotRunningError();
      }
      throw err;
    }
  }

  // mode === "ensure"
  let existingClient: WorkbenchClient | null = null;
  let connected = false;
  if (options.createLocalClient || existsSync(target.stateDir)) {
    try {
      existingClient = makeLocalClient({ stateDir: target.stateDir });
      await existingClient.hostStatus({
        signal: AbortSignal.timeout(probeTimeoutMs),
      });
      connected = true;
    } catch (err) {
      if (!isL1TransportUnavailableError(err)) {
        throw err;
      }
    }
  }

  if (connected && existingClient) {
    return await fn(existingClient);
  }

  if (!options.createLocalHost) {
    throw new HostError(
      `L1 host is not running for state directory "${target.stateDir}", and no createLocalHost factory was supplied. Start the host with "ipab host run" or provide options.createLocalHost.`,
      1,
      "HOST_NOT_RUNNING",
      "state",
      { targetKind: "local", stateDir: target.stateDir },
    );
  }

  const hostOptions: LocalHostStartOptions = {
    stateDir: target.stateDir,
    ...(options.env ? { env: options.env } : {}),
    ...(options.endpointDeps ? { endpointDeps: options.endpointDeps } : {}),
    ...(options.verifyDirectory !== undefined
      ? { verifyDirectory: options.verifyDirectory }
      : {}),
  };

  const host: LocalHostHandle = await options.createLocalHost(hostOptions);

  try {
    await host.start();
  } catch (startErr) {
    if (isLockContentionError(startErr)) {
      // Concurrent host startup won the lock: re-probe the same Local endpoint once.
      const retryClient =
        existingClient ?? makeLocalClient({ stateDir: target.stateDir });
      try {
        await retryClient.hostStatus({
          signal: AbortSignal.timeout(probeTimeoutMs),
        });
      } catch {
        throw startErr;
      }
      return await fn(retryClient);
    }
    throw startErr;
  }

  try {
    const client = makeLocalClient({ endpoint: host.endpoint });
    return await fn(client);
  } finally {
    await host.stop();
  }
}
