import { createPublicKey } from "node:crypto";
import type { Readable } from "node:stream";
import {
  HostError,
  L1HttpClient,
  L1IpcError,
  MEDIA_TYPE_CAR_V1,
  MEDIA_TYPE_OCTET_STREAM,
  RemoteError,
  isHostFailureError,
  type L1HostStatusResponse,
  type L1IpcCallOptions,
  type RemoteWorkbenchConnector,
  type RemoteWorkbenchDescriptor,
  type WorkbenchClient,
  type WorkbenchMode,
} from "@ipab/host-client";
import {
  verifyDirectoryEnvelope,
  verifyRootJwkMatchesId,
  verifyRosterJws,
  type DirectoryMemberEntry,
  type Ed25519PublicJwk,
  type VerifiedGatewayDirectory,
} from "./directory.js";
import {
  loadGatewayIdentity,
  updateRemoteRosterWatermark,
  type LoadedGatewayIdentity,
  type LocalVerifiedProjection,
  type RemoteRosterWatermark,
} from "./identity.js";
import { RemoteHostTransport } from "./remote-transport.js";
import { getRemote, normalizeGatewayOrigin } from "./remotes.js";

export interface DirectRemoteConnectOptions {
  readonly origin: string;
  readonly targetDeviceId: string;
  readonly targetLeafPem: string;
  readonly targetLeafSha256: string;
  readonly clientIdentity: {
    readonly keyPem: string;
    readonly certPem: string;
  };
}

export interface RemoteHostConnection {
  readonly client: WorkbenchClient;
  readonly origin: string;
  readonly targetDeviceId: string;
  close(): void;
}

function isProtocolOrHostError(err: unknown): boolean {
  return (
    err instanceof HostError ||
    err instanceof L1IpcError ||
    isHostFailureError(err)
  );
}

/**
 * Create a `WorkbenchClient` backed by `L1HttpClient` + `RemoteHostTransport`.
 * - Never falls back to local IPC.
 * - Never retries on transport failure.
 * - Marks `content.commit` transport failures after bytes are sent as `outcome: "unknown"`.
 */
function buildRemoteWorkbenchClient(
  transport: RemoteHostTransport,
): WorkbenchClient {
  const http = new L1HttpClient({
    createRequest: transport.createRequest,
    transportLabel: "Gateway",
  });

  async function callJson<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    opts?: L1IpcCallOptions,
  ): Promise<T> {
    let bytesSent = false;
    try {
      return await http.requestJson<T>(method, path, body, {
        ...(opts?.signal ? { signal: opts.signal } : {}),
        onBeforeSend: () => {
          bytesSent = true;
        },
      });
    } catch (err) {
      if (isProtocolOrHostError(err)) {
        throw err;
      }
      throw transport.mapTransportError(err, { method, path, bytesSent });
    }
  }

  return {
    hostStatus: (opts) => callJson("GET", "/v1/host/status", undefined, opts),
    hostShutdown: (opts) => callJson("POST", "/v1/host/shutdown", {}, opts),

    serviceRegister: (input, opts) =>
      callJson("POST", "/v1/services/register", input, opts),
    serviceList: (opts) => callJson("POST", "/v1/services/list", {}, opts),
    serviceInspect: (serviceId, opts) =>
      callJson("POST", "/v1/services/inspect", { serviceId }, opts),
    serviceEnable: (serviceId, opts) =>
      callJson("POST", "/v1/services/enable", { serviceId }, opts),
    serviceAuthorize: (serviceId, opts) =>
      callJson("POST", "/v1/services/authorize", { serviceId }, opts),
    serviceDisable: (serviceId, opts) =>
      callJson("POST", "/v1/services/disable", { serviceId }, opts),
    serviceStart: (serviceId, opts) =>
      callJson("POST", "/v1/services/start", { serviceId }, opts),
    serviceStop: (serviceId, opts) =>
      callJson("POST", "/v1/services/stop", { serviceId }, opts),
    serviceRestart: (serviceId, opts) =>
      callJson("POST", "/v1/services/restart", { serviceId }, opts),
    serviceUpdate: (serviceId, patch, opts) =>
      callJson("POST", "/v1/services/update", { serviceId, ...patch }, opts),
    serviceRemove: (serviceId, opts) =>
      callJson("POST", "/v1/services/remove", { serviceId }, opts),
    serviceResetFailed: (serviceId, opts) =>
      callJson("POST", "/v1/services/reset-failed", { serviceId }, opts),

    activityOpen: (input, opts) =>
      callJson("POST", "/v1/activities/open", input, opts),
    activityList: (opts) => callJson("POST", "/v1/activities/list", {}, opts),
    activityInspect: (activityId, opts) =>
      callJson("POST", "/v1/activities/inspect", { activityId }, opts),
    activityAttach: (input, opts) =>
      callJson("POST", "/v1/activities/attach", input, opts),
    activityHeartbeat: (input, opts) =>
      callJson("POST", "/v1/activities/heartbeat", input, opts),
    activityDetach: (attachmentId, opts) =>
      callJson("POST", "/v1/activities/detach", { attachmentId }, opts),
    activitySuspend: (activityId, opts) =>
      callJson("POST", "/v1/activities/suspend", { activityId }, opts),
    activityKill: (activityId, opts) =>
      callJson("POST", "/v1/activities/kill", { activityId }, opts),
    activityRequest: (input, opts) =>
      callJson("POST", "/v1/activities/request", input, opts),
    activityNotify: (input, opts) =>
      callJson("POST", "/v1/activities/notify", input, opts),
    activityLogs: (input, opts) =>
      callJson("POST", "/v1/activities/logs", input, opts),
    activityWait: (input, opts) =>
      callJson("POST", "/v1/activities/wait", input, opts),

    noteGet: (activityId, opts) =>
      callJson("POST", "/v1/notes/get", { activityId }, opts),
    noteSet: (input, opts) => callJson("POST", "/v1/notes/set", input, opts),
    noteHistory: (activityId, opts) =>
      callJson("POST", "/v1/notes/history", { activityId }, opts),

    trustInspect: (opts) => callJson("POST", "/v1/trust/inspect", {}, opts),
    trustEvaluate: (input, opts) =>
      callJson("POST", "/v1/trust/evaluate", input, opts),
    trustList: (input, opts) => callJson("POST", "/v1/trust/list", input, opts),
    trustInstall: (input, opts) =>
      callJson("POST", "/v1/trust/install", input, opts),
    trustApply: (input, opts) =>
      callJson("POST", "/v1/trust/apply", input, opts),

    content: {
      snapshot: (opts) => callJson("POST", "/v1/content/snapshot", {}, opts),
      inspect: (req, opts) =>
        callJson("POST", "/v1/content/inspect", req, opts),
      list: (req, opts) => callJson("POST", "/v1/content/list", req, opts),
      probe: (req, opts) => callJson("POST", "/v1/content/probe", req, opts),
      commit: (req, opts) => callJson("POST", "/v1/content/commit", req, opts),
    },

    uploadFile: async (
      source: Readable | Buffer | Uint8Array,
      opts?: L1IpcCallOptions,
    ) => {
      try {
        return await http.uploadStream(
          "/v1/content/file",
          MEDIA_TYPE_OCTET_STREAM,
          source,
          opts,
        );
      } catch (err) {
        if (isProtocolOrHostError(err)) throw err;
        throw transport.mapTransportError(err, {
          method: "POST",
          path: "/v1/content/file",
          bytesSent: true,
        });
      }
    },

    uploadCar: async (
      source: Readable | Buffer | Uint8Array,
      opts?: L1IpcCallOptions,
    ) => {
      try {
        return await http.uploadStream(
          "/v1/content/car",
          MEDIA_TYPE_CAR_V1,
          source,
          opts,
        );
      } catch (err) {
        if (isProtocolOrHostError(err)) throw err;
        throw transport.mapTransportError(err, {
          method: "POST",
          path: "/v1/content/car",
          bytesSent: true,
        });
      }
    },

    downloadFile: async (options) => {
      try {
        return await http.downloadFile(options);
      } catch (err) {
        if (isProtocolOrHostError(err)) throw err;
        throw transport.mapTransportError(err, {
          method: "GET",
          path: "/v1/content/file",
          bytesSent: true,
        });
      }
    },

    downloadCar: async (options) => {
      try {
        return await http.downloadCar(options);
      } catch (err) {
        if (isProtocolOrHostError(err)) throw err;
        throw transport.mapTransportError(err, {
          method: "GET",
          path: "/v1/content/car",
          bytesSent: true,
        });
      }
    },

    openEvents: async (options) => {
      try {
        return await http.openEvents(options);
      } catch (err) {
        if (isProtocolOrHostError(err)) throw err;
        throw transport.mapTransportError(err, {
          method: "GET",
          path: "/v1/events",
          bytesSent: true,
        });
      }
    },
  };
}

/**
 * Connect directly to a remote Gateway given explicit verified TLS materials.
 * Never falls back to local IPC.
 */
export function connectRemoteHostDirect(
  options: DirectRemoteConnectOptions,
): RemoteHostConnection {
  const transport = new RemoteHostTransport({
    origin: options.origin,
    targetDeviceId: options.targetDeviceId,
    targetLeafPem: options.targetLeafPem,
    targetLeafSha256: options.targetLeafSha256,
    clientIdentity: options.clientIdentity,
  });
  const client = buildRemoteWorkbenchClient(transport);
  return {
    client,
    origin: transport.origin,
    targetDeviceId: transport.targetDeviceId,
    close() {
      transport.close();
    },
  };
}

export interface ResolveRemoteOptions {
  readonly descriptor: RemoteWorkbenchDescriptor;
  readonly credentialsDir?: string;
  readonly remotesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}

export interface PreflightRemoteHostOptions {
  readonly client: WorkbenchClient;
  readonly directory: VerifiedGatewayDirectory;
  readonly target: DirectoryMemberEntry;
  readonly selfDeviceId: string;
  /** Locally pinned cold-root Ed25519 public JWK bound to `directory.root`. Required for signature verification. */
  readonly rootPublicJwk: Ed25519PublicJwk | null;
  /** Host/L0-verified local membership projection. Required; never bootstrapped or expanded from remote responses. */
  readonly localVerifiedProjection: LocalVerifiedProjection | null;
  /** Separate monotonic remote rollback/divergence watermark. */
  readonly remoteRosterWatermark?: RemoteRosterWatermark | null;
  readonly persistRemoteWatermark?: (
    watermark: RemoteRosterWatermark,
  ) => Promise<void>;
}

function assertMonotonicAgainst(
  verified: {
    readonly root: string;
    readonly generation: bigint;
    readonly epoch: bigint;
    readonly rosterDigest: string;
  },
  baseline: {
    readonly root: string;
    readonly generation: string;
    readonly epoch: string;
    readonly rosterDigest: string;
  },
  label: string,
): void {
  if (baseline.root !== verified.root) {
    throw new RemoteError(
      `Remote roster root does not match ${label} root.`,
      "REMOTE_ROOT_MISMATCH",
    );
  }
  const baseGen = BigInt(baseline.generation);
  const baseEpoch = BigInt(baseline.epoch);
  if (verified.generation < baseGen || verified.epoch < baseEpoch) {
    throw new RemoteError(
      `Remote roster rollback detected: observed (gen=${verified.generation.toString()}, epoch=${verified.epoch.toString()}) < ${label} (gen=${baseGen.toString()}, epoch=${baseEpoch.toString()}).`,
      "REMOTE_ROSTER_ROLLBACK",
    );
  }
  if (
    verified.generation === baseGen &&
    (verified.epoch !== baseEpoch ||
      verified.rosterDigest !== baseline.rosterDigest)
  ) {
    throw new RemoteError(
      `Remote roster divergence detected at generation ${verified.generation.toString()} against ${label}.`,
      "REMOTE_ROSTER_DIVERGENCE",
    );
  }
}

/**
 * Perform mandatory remote host preflight:
 * 0. Local pin & Host/L0-verified local projection check (fail closed if missing, wrong root,
 *    or target/self tuple absent from local projection).
 * 1. `GET /v1/host/status`: confirm target deviceId, trust availability, and no shutdown fence.
 * 2. `POST /v1/trust/inspect`: cryptographically verify signed Roster JWS Ed25519 signature
 *    against the locally pinned cold-root public JWK (NEVER skipped), verify directory minGeneration,
 *    `(root, deviceId, memberX)` for target and self, and anti-rollback / anti-divergence against
 *    both `localVerifiedProjection` and `remoteRosterWatermark`.
 * 3. Advance ONLY the separate monotonic `remoteRosterWatermark` (never mutating `localVerifiedProjection`).
 */
export async function preflightRemoteHost(
  options: PreflightRemoteHostOptions,
): Promise<{
  readonly status: L1HostStatusResponse;
  readonly watermark: RemoteRosterWatermark;
}> {
  const {
    client,
    directory,
    target,
    selfDeviceId,
    rootPublicJwk,
    localVerifiedProjection,
    remoteRosterWatermark,
  } = options;

  // 0a. Require locally pinned cold-root public JWK bound to directory.root (ABI KeyId).
  const pinnedRootKey = verifyRootJwkMatchesId(rootPublicJwk, directory.root);

  // 0b. Require Host/L0-verified local projection containing both target and self tuples.
  if (!localVerifiedProjection) {
    throw new RemoteError(
      "Local Host/L0-verified roster projection is required before remote preflight; refusing to bootstrap trust from remote responses.",
      "REMOTE_PROJECTION_MISSING",
    );
  }
  if (localVerifiedProjection.root !== directory.root) {
    throw new RemoteError(
      `Local verified projection root "${localVerifiedProjection.root}" does not match pinned root "${directory.root}".`,
      "REMOTE_ROOT_MISMATCH",
    );
  }
  const selfDirEntry = directory.membersByDeviceId.get(selfDeviceId);
  if (!selfDirEntry) {
    throw new RemoteError(
      `Local client "${selfDeviceId}" is not present in verified Gateway directory.`,
      "REMOTE_AUTH_FAILED",
    );
  }
  if (localVerifiedProjection.members[target.deviceId] !== target.memberX) {
    throw new RemoteError(
      `Remote target (${directory.root}, ${target.deviceId}) is not authorized in local verified roster projection.`,
      "REMOTE_AUTH_FAILED",
    );
  }
  if (localVerifiedProjection.members[selfDeviceId] !== selfDirEntry.memberX) {
    throw new RemoteError(
      `Local client (${directory.root}, ${selfDeviceId}) is not authorized in local verified roster projection.`,
      "REMOTE_AUTH_FAILED",
    );
  }

  // 1. Remote host status check.
  const status = await client.hostStatus();
  if (status.deviceId !== target.deviceId) {
    throw new RemoteError(
      `Remote host deviceId "${status.deviceId}" does not match expected target "${target.deviceId}".`,
      "REMOTE_IDENTITY_MISMATCH",
    );
  }
  if (status.trustUnavailable || status.shutdownFence) {
    throw new RemoteError(
      "Remote host trust state is unavailable or host is shutting down.",
      "REMOTE_UNAVAILABLE",
    );
  }

  // 2. Remote Authority & mandatory Ed25519 signature verification against locally pinned cold-root JWK.
  const authority = await client.trustInspect();
  if (authority.root !== directory.root) {
    throw new RemoteError(
      `Remote Authority root "${authority.root}" does not match pinned root "${directory.root}".`,
      "REMOTE_ROOT_MISMATCH",
    );
  }
  if (typeof authority.roster !== "string" || authority.roster.length === 0) {
    throw new RemoteError(
      "Remote Authority did not provide a signed roster JWS during preflight.",
      "REMOTE_AUTH_FAILED",
    );
  }

  const verified = verifyRosterJws(
    authority.roster,
    directory.root,
    pinnedRootKey,
    { requireSignature: true },
  );
  const authorityGen = BigInt(authority.generation);
  const authorityEpoch = BigInt(authority.epoch);
  if (
    verified.generation !== authorityGen ||
    verified.epoch !== authorityEpoch
  ) {
    throw new RemoteError(
      "Remote Authority metadata does not match its signed roster JWS.",
      "REMOTE_AUTH_FAILED",
    );
  }
  if (verified.generation < directory.minGeneration) {
    throw new RemoteError(
      `Remote roster generation ${verified.generation.toString()} is below directory minimum ${directory.minGeneration.toString()}.`,
      "REMOTE_AUTH_FAILED",
    );
  }

  const targetRosterKey = verified.memberKeys.get(target.deviceId);
  if (
    !verified.members.has(target.deviceId) ||
    targetRosterKey !== target.memberX
  ) {
    throw new RemoteError(
      `Remote target (${directory.root}, ${target.deviceId}) is not authorized with expected memberX in remote signed roster.`,
      "REMOTE_AUTH_FAILED",
    );
  }

  const selfRosterKey = verified.memberKeys.get(selfDeviceId);
  if (
    !verified.members.has(selfDeviceId) ||
    selfRosterKey !== selfDirEntry.memberX
  ) {
    throw new RemoteError(
      `Local client (${directory.root}, ${selfDeviceId}) is not authorized with expected memberX in remote signed roster.`,
      "REMOTE_AUTH_FAILED",
    );
  }

  assertMonotonicAgainst(
    verified,
    localVerifiedProjection,
    "local verified projection",
  );
  if (remoteRosterWatermark) {
    assertMonotonicAgainst(
      verified,
      remoteRosterWatermark,
      "persisted remote watermark",
    );
  }

  const nextWatermark: RemoteRosterWatermark = {
    root: verified.root,
    generation: verified.generation.toString(),
    epoch: verified.epoch.toString(),
    rosterDigest: verified.rosterDigest,
  };
  const shouldPersist =
    !remoteRosterWatermark ||
    verified.generation > BigInt(remoteRosterWatermark.generation) ||
    verified.epoch > BigInt(remoteRosterWatermark.epoch);
  if (shouldPersist && options.persistRemoteWatermark) {
    await options.persistRemoteWatermark(nextWatermark);
  }

  return { status, watermark: nextWatermark };
}

function resolveTargetFromIdentity(
  identity: LoadedGatewayIdentity,
  targetDeviceId: string,
  nowMs?: number,
): { directory: VerifiedGatewayDirectory; target: DirectoryMemberEntry } {
  if (
    !identity.directoryRaw ||
    !identity.directoryPublicKeyPem ||
    !identity.expectedRoot ||
    !identity.directoryKeyFingerprint
  ) {
    throw new RemoteError(
      `Gateway identity "${identity.alias}" has no verified directory configured.`,
      "REMOTE_DIRECTORY_MISSING",
    );
  }
  const directory = verifyDirectoryEnvelope(identity.directoryRaw, {
    directorySigningPublicKey: createPublicKey(identity.directoryPublicKeyPem),
    expectedDirectoryKeyFingerprint: identity.directoryKeyFingerprint,
    expectedRoot: identity.expectedRoot,
    ...(identity.lastDirectorySerial !== null
      ? { minSerial: identity.lastDirectorySerial }
      : {}),
    ...(nowMs !== undefined ? { nowMs } : {}),
  });
  const target = directory.membersByDeviceId.get(targetDeviceId);
  if (!target) {
    throw new RemoteError(
      `Target device "${targetDeviceId}" is not present in the verified gateway directory.`,
      "REMOTE_TARGET_NOT_IN_DIRECTORY",
    );
  }
  return { directory, target };
}

async function resolveAndConnectRemoteHost(
  options: ResolveRemoteOptions,
): Promise<{
  readonly conn: RemoteHostConnection;
  readonly identity: LoadedGatewayIdentity;
  readonly directory: VerifiedGatewayDirectory;
  readonly target: DirectoryMemberEntry;
}> {
  const { descriptor } = options;
  let origin = descriptor.origin;
  let deviceId = descriptor.deviceId;
  let identityRef = descriptor.identityRef;

  if (!origin || !deviceId || !identityRef) {
    const aliasRecord = await getRemote(descriptor.name, {
      ...(options.remotesPath ? { remotesPath: options.remotesPath } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    if (!aliasRecord) {
      throw new RemoteError(
        `Remote alias "${descriptor.name}" is not configured or unavailable.`,
        "REMOTE_UNAVAILABLE",
      );
    }
    origin = origin ?? aliasRecord.origin;
    deviceId = deviceId ?? aliasRecord.deviceId;
    identityRef = identityRef ?? aliasRecord.identityRef;
  }

  const normalizedOrigin = normalizeGatewayOrigin(origin);
  const identity = await loadGatewayIdentity({
    alias: identityRef,
    ...(options.credentialsDir
      ? { credentialsDir: options.credentialsDir }
      : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  const { directory, target } = resolveTargetFromIdentity(
    identity,
    deviceId,
    options.nowMs,
  );

  const conn = connectRemoteHostDirect({
    origin: normalizedOrigin,
    targetDeviceId: deviceId,
    targetLeafPem: target.certPem,
    targetLeafSha256: target.certSha256,
    clientIdentity: {
      keyPem: identity.keyPem,
      certPem: identity.certPem,
    },
  });
  return { conn, identity, directory, target };
}

/**
 * Connect to a remote Gateway by alias (from `remotes.json`) or explicit descriptor fields.
 * Strictly fails closed if alias, identity, directory, or target device is missing or invalid.
 */
export async function connectRemoteHost(
  options: ResolveRemoteOptions,
): Promise<RemoteHostConnection> {
  const { conn } = await resolveAndConnectRemoteHost(options);
  return conn;
}

/**
 * Create a `RemoteWorkbenchConnector` for `withWorkbench` that routes remote targets
 * strictly through `@ipab/gateway` mTLS without any local fallback, enforcing status
 * and signed-roster preflight against the local verified projection before running `fn`.
 */
export function createRemoteWorkbenchConnector(options?: {
  readonly credentialsDir?: string;
  readonly remotesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: number;
}): RemoteWorkbenchConnector {
  return {
    async connect<T>(
      descriptor: RemoteWorkbenchDescriptor,
      _mode: WorkbenchMode,
      fn: (client: WorkbenchClient) => Promise<T>,
    ): Promise<T> {
      const { conn, identity, directory, target } =
        await resolveAndConnectRemoteHost({
          descriptor,
          ...(options?.credentialsDir
            ? { credentialsDir: options.credentialsDir }
            : {}),
          ...(options?.remotesPath ? { remotesPath: options.remotesPath } : {}),
          ...(options?.env ? { env: options.env } : {}),
          ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        });
      try {
        await preflightRemoteHost({
          client: conn.client,
          directory,
          target,
          selfDeviceId: identity.deviceId,
          rootPublicJwk: identity.rootPublicJwk,
          localVerifiedProjection: identity.localVerifiedProjection,
          remoteRosterWatermark: identity.remoteRosterWatermark,
          persistRemoteWatermark: async (watermark) => {
            await updateRemoteRosterWatermark({
              alias: identity.alias,
              watermark,
              ...(options?.credentialsDir
                ? { credentialsDir: options.credentialsDir }
                : {}),
              ...(options?.env ? { env: options.env } : {}),
            });
          },
        });
        return await fn(conn.client);
      } finally {
        conn.close();
      }
    },
  };
}

export async function probeRemoteHost(options: ResolveRemoteOptions): Promise<{
  readonly origin: string;
  readonly targetDeviceId: string;
  readonly status: L1HostStatusResponse;
}> {
  const { conn, identity, directory, target } =
    await resolveAndConnectRemoteHost(options);
  try {
    const { status } = await preflightRemoteHost({
      client: conn.client,
      directory,
      target,
      selfDeviceId: identity.deviceId,
      rootPublicJwk: identity.rootPublicJwk,
      localVerifiedProjection: identity.localVerifiedProjection,
      remoteRosterWatermark: identity.remoteRosterWatermark,
      persistRemoteWatermark: async (watermark) => {
        await updateRemoteRosterWatermark({
          alias: identity.alias,
          watermark,
          ...(options.credentialsDir
            ? { credentialsDir: options.credentialsDir }
            : {}),
          ...(options.env ? { env: options.env } : {}),
        });
      },
    });
    return {
      origin: conn.origin,
      targetDeviceId: conn.targetDeviceId,
      status,
    };
  } finally {
    conn.close();
  }
}

export {
  addRemote,
  getRemote,
  listRemotes,
  normalizeGatewayOrigin,
  removeRemote,
  resolveRemotesFilePath,
  validateRemoteAlias,
  type RemoteAliasEntry,
} from "./remotes.js";
export {
  RemoteHostTransport,
  type RemoteHostTransportOptions,
} from "./remote-transport.js";
