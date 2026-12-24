import { X509Certificate } from "node:crypto";
import type https from "node:https";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import type {
  GatewayMemberStatus,
  GatewayMembershipSnapshot,
  MembershipSource,
  RemotePrincipal,
} from "@ipab/host-client";
import {
  computeCertSha256,
  type DirectoryMemberEntry,
  type VerifiedGatewayDirectory,
} from "./directory.js";
import { GatewayHttpError } from "./errors.js";
import {
  authenticatePeerSocket,
  buildGatewayServerSecureContext,
  type GatewayTlsIdentity,
} from "./tls.js";

export interface GatewayLimits {
  readonly maxTcpConnections: number;
  readonly maxConnectionsPerMember: number;
  readonly maxInFlightRequests: number;
  readonly maxActiveStreams: number;
  readonly maxStreamsPerMember: number;
  readonly maxSsePerMember: number;
}

export const DEFAULT_GATEWAY_LIMITS: GatewayLimits = {
  maxTcpConnections: 64,
  maxConnectionsPerMember: 8,
  maxInFlightRequests: 32,
  maxActiveStreams: 16,
  maxStreamsPerMember: 4,
  maxSsePerMember: 2,
};

export interface TrackedRequest {
  readonly deviceId: string;
  readonly controller: AbortController;
  readonly isStream: boolean;
  readonly isSse: boolean;
  readonly gateStreamStep?: () => Promise<boolean>;
  cancel?: () => void;
}

export interface GatewayConnectionManagerOptions {
  readonly identity: GatewayTlsIdentity;
  readonly directory: VerifiedGatewayDirectory;
  readonly membership: MembershipSource;
  readonly selfDeviceId?: string;
  readonly limits?: Partial<GatewayLimits>;
  readonly membershipReadTimeoutMs?: number;
  readonly fallbackPollIntervalMs?: number;
  readonly nowFn?: () => number;
  readonly onAvailabilityChanged?: (
    available: boolean,
    reason: string | null,
  ) => void;
}

/**
 * Tracks all TCP/TLS sockets, active requests, and streaming/SSE handles,
 * and enforces linearizable membership revocation:
 * - On `onInvalidate()`, synchronously increments `fenceEpoch` and freezes dispatch.
 * - Serializes `membership.readCurrent()` with 500ms timeout; discards stale snapshots.
 * - Immediately updates TLS SecureContext and aborts/destroys every socket & stream
 *   belonging to removed members (or all members on expiry / membership unavailability).
 * - Never touches local Service/Activity desired state or calls `session.kill`.
 */
export class GatewayConnectionManager {
  readonly limits: GatewayLimits;
  private readonly identity: GatewayTlsIdentity;
  private directory: VerifiedGatewayDirectory;
  private readonly membership: MembershipSource;
  private readonly selfDeviceId: string | undefined;
  private readonly membershipReadTimeoutMs: number;
  private readonly fallbackPollIntervalMs: number;
  private readonly nowFn: () => number;
  private readonly onAvailabilityChanged:
    ((available: boolean, reason: string | null) => void) | undefined;

  private server: https.Server | null = null;
  private snapshot: GatewayMembershipSnapshot | null = null;
  private highestSeen: {
    readonly root: string;
    readonly generation: bigint;
    readonly epoch: bigint;
    readonly rosterDigest: string;
  } | null = null;
  private readonly revokedTupleMinSerials = new Map<string, bigint>();
  private requiredDirectoryMinGeneration: bigint | undefined = undefined;
  private authorizedByDeviceId = new Map<string, DirectoryMemberEntry>();
  private authorizedByCertSha256 = new Map<string, DirectoryMemberEntry>();

  private fenceEpoch = 0;
  private frozen = true;
  private mutationBarrierDepth = 0;
  private barrierWaiters: (() => void)[] = [];
  private unavailableReason: string | null = "INITIALIZING";
  private refreshInFlight: Promise<void> | null = null;
  private refreshNeeded = false;
  private fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeInvalidate: (() => void) | null = null;
  private stopped = false;

  private readonly rawSockets = new Set<Socket>();
  private readonly tlsSocketMember = new Map<TLSSocket, string>();
  private readonly memberSockets = new Map<string, Set<TLSSocket>>();
  private readonly activeRequests = new Set<TrackedRequest>();
  private readonly memberStreamCount = new Map<string, number>();
  private readonly memberSseCount = new Map<string, number>();
  private readonly memberLastSuccessAt = new Map<string, string>();
  private lastSuccessAt: string | null = null;

  constructor(options: GatewayConnectionManagerOptions) {
    this.identity = options.identity;
    this.directory = options.directory;
    this.membership = options.membership;
    if (options.selfDeviceId !== undefined) {
      this.selfDeviceId = options.selfDeviceId;
    } else {
      try {
        const selfCertSha256 = computeCertSha256(
          new X509Certificate(options.identity.certPem).raw,
        );
        this.selfDeviceId =
          options.directory.membersByCertSha256.get(selfCertSha256)?.deviceId;
      } catch {
        this.selfDeviceId = undefined;
      }
    }
    this.limits = { ...DEFAULT_GATEWAY_LIMITS, ...options.limits };
    this.membershipReadTimeoutMs = options.membershipReadTimeoutMs ?? 500;
    this.fallbackPollIntervalMs = options.fallbackPollIntervalMs ?? 1_000;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onAvailabilityChanged = options.onAvailabilityChanged;
    this.membership.setDirectorySerial?.(this.directory.serial);
  }

  attachServer(server: https.Server): void {
    this.server = server;

    server.on("connection", (socket: Socket) => {
      if (
        this.stopped ||
        this.rawSockets.size >= this.limits.maxTcpConnections
      ) {
        socket.destroy();
        return;
      }
      this.rawSockets.add(socket);
      socket.once("close", () => {
        this.rawSockets.delete(socket);
      });
    });

    server.on("secureConnection", (tlsSocket: TLSSocket) => {
      if (this.stopped || this.frozen) {
        tlsSocket.destroy();
        return;
      }
      const member = authenticatePeerSocket(
        tlsSocket,
        this.authorizedByCertSha256,
      );
      if (!member) {
        tlsSocket.destroy();
        return;
      }
      const existing = this.memberSockets.get(member.deviceId);
      if (existing && existing.size >= this.limits.maxConnectionsPerMember) {
        tlsSocket.destroy();
        return;
      }
      this.tlsSocketMember.set(tlsSocket, member.deviceId);
      let set = existing;
      if (!set) {
        set = new Set();
        this.memberSockets.set(member.deviceId, set);
      }
      set.add(tlsSocket);
      this.recordMemberSuccess(member.deviceId);
      tlsSocket.once("close", () => {
        this.tlsSocketMember.delete(tlsSocket);
        const s = this.memberSockets.get(member.deviceId);
        if (s) {
          s.delete(tlsSocket);
          if (s.size === 0) {
            this.memberSockets.delete(member.deviceId);
          }
        }
      });
    });

    this.unsubscribeInvalidate = this.membership.onInvalidate(() => {
      this.invalidateNow();
    });
    this.ensureFallbackPoll();
  }

  getAuthorizedLeafPems(): string[] {
    return [...this.authorizedByDeviceId.values()].map((m) => m.certPem);
  }

  getCurrentSnapshot(): GatewayMembershipSnapshot | null {
    return this.snapshot;
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  getUnavailableReason(): string | null {
    return this.unavailableReason;
  }

  recordMemberSuccess(deviceId: string): void {
    const at = new Date(this.nowFn()).toISOString();
    this.lastSuccessAt = at;
    this.memberLastSuccessAt.set(deviceId, at);
    if (this.memberLastSuccessAt.size > 256) {
      for (const key of this.memberLastSuccessAt.keys()) {
        if (
          !this.authorizedByDeviceId.has(key) &&
          !this.memberSockets.has(key)
        ) {
          this.memberLastSuccessAt.delete(key);
          if (this.memberLastSuccessAt.size <= 256) {
            break;
          }
        }
      }
    }
  }

  getLastSuccessAt(): string | null {
    return this.lastSuccessAt;
  }

  getMemberStatuses(): readonly GatewayMemberStatus[] {
    const ids = new Set<string>();
    for (const id of this.authorizedByDeviceId.keys()) {
      ids.add(id);
    }
    for (const id of this.memberSockets.keys()) {
      ids.add(id);
    }
    for (const id of this.memberLastSuccessAt.keys()) {
      ids.add(id);
    }
    if (this.selfDeviceId !== undefined) {
      ids.delete(this.selfDeviceId);
    }
    return [...ids].sort().map((deviceId): GatewayMemberStatus => {
      const activeConnections = this.memberSockets.get(deviceId)?.size ?? 0;
      const activeStreams =
        (this.memberStreamCount.get(deviceId) ?? 0) +
        (this.memberSseCount.get(deviceId) ?? 0);
      return {
        deviceId,
        authorized: this.authorizedByDeviceId.has(deviceId),
        connected: activeConnections > 0,
        activeConnections,
        activeStreams,
        lastSuccessAt: this.memberLastSuccessAt.get(deviceId) ?? null,
      };
    });
  }

  /**
   * Hold an explicit mutation barrier across L0 trust writes (e.g. trust.install / remote trust.apply).
   * Synchronously advances the fence and freezes dispatch & active streams; refuses to thaw on
   * pre-install snapshots until `endMutationBarrierAndRefresh()` completes.
   */
  beginMutationBarrier(): void {
    if (this.stopped) return;
    this.mutationBarrierDepth += 1;
    this.fenceEpoch += 1;
    this.frozen = true;
  }

  /**
   * Release one mutation barrier hold; when the outermost barrier exits, forces a fresh
   * post-install membership read & revocation cleanup before releasing waiting callers/streams.
   */
  async endMutationBarrierAndRefresh(): Promise<void> {
    if (this.mutationBarrierDepth > 0) {
      this.mutationBarrierDepth -= 1;
    }
    if (this.mutationBarrierDepth > 0) {
      return;
    }
    try {
      if (!this.stopped) {
        await this.refreshNow();
      }
    } finally {
      const waiters = this.barrierWaiters;
      this.barrierWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private waitForMutationBarrier(signal?: AbortSignal): Promise<void> {
    if (this.mutationBarrierDepth === 0 || this.stopped || signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const onDone = () => {
        signal?.removeEventListener("abort", onDone);
        resolve();
      };
      this.barrierWaiters.push(onDone);
      signal?.addEventListener("abort", onDone, { once: true });
    });
  }

  /**
   * Gate an active stream step (before write, after drain, or before consuming upload chunk).
   * Blocks while a mutation barrier or membership refresh is in progress, then returns true
   * only if the stream is still authorized, unfrozen, not aborted, and within directory expiry.
   */
  async gateStreamStep(
    deviceId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    while (
      !this.stopped &&
      !signal.aborted &&
      (this.mutationBarrierDepth > 0 || (this.frozen && this.refreshInFlight))
    ) {
      if (this.mutationBarrierDepth > 0) {
        await this.waitForMutationBarrier(signal);
      } else if (this.refreshInFlight) {
        await Promise.race([
          this.refreshInFlight,
          new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
            } else {
              signal.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                { once: true },
              );
            }
          }),
        ]);
      }
    }
    if (
      this.stopped ||
      signal.aborted ||
      this.frozen ||
      this.mutationBarrierDepth > 0 ||
      this.nowFn() >= this.directory.expiresAtMs ||
      !this.authorizedByDeviceId.has(deviceId)
    ) {
      return false;
    }
    return true;
  }

  /**
   * Synchronously advance the revocation fence, freeze new dispatch,
   * and trigger a serialized membership re-read (deferred if a mutation barrier is held).
   */
  invalidateNow(): void {
    if (this.stopped) return;
    this.fenceEpoch += 1;
    this.frozen = true;
    this.refreshNeeded = true;
    if (this.mutationBarrierDepth > 0) {
      return;
    }
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.runRefreshLoop();
    }
  }

  /**
   * Perform an initial or explicit membership refresh and return once applied.
   */
  async refreshNow(): Promise<void> {
    if (this.stopped) return;
    this.ensureFallbackPoll();
    this.fenceEpoch += 1;
    this.frozen = true;
    this.refreshNeeded = true;
    if (this.mutationBarrierDepth > 0) {
      return;
    }
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.runRefreshLoop();
    }
    await this.refreshInFlight;
  }

  private async runRefreshLoop(): Promise<void> {
    try {
      while (
        this.refreshNeeded &&
        !this.stopped &&
        this.mutationBarrierDepth === 0
      ) {
        this.refreshNeeded = false;
        const capturedFence = this.fenceEpoch;
        await this.readAndApplySnapshot(capturedFence);
      }
    } finally {
      this.refreshInFlight = null;
    }
  }

  private async readAndApplySnapshot(capturedFence: number): Promise<void> {
    if (this.mutationBarrierDepth > 0) {
      return;
    }
    if (this.nowFn() >= this.directory.expiresAtMs) {
      this.applyFailure("DIRECTORY_EXPIRED");
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("Membership read timed out"));
    }, this.membershipReadTimeoutMs);
    timer.unref();

    let nextSnapshot: GatewayMembershipSnapshot;
    try {
      nextSnapshot = await this.membership.readCurrent(controller.signal);
    } catch {
      clearTimeout(timer);
      this.applyFailure("MEMBERSHIP_UNAVAILABLE");
      this.ensureFallbackPoll();
      return;
    } finally {
      clearTimeout(timer);
    }

    // Discard stale snapshot if another invalidation occurred or a mutation barrier started while reading.
    if (
      capturedFence !== this.fenceEpoch ||
      this.stopped ||
      this.mutationBarrierDepth > 0
    ) {
      return;
    }

    if (nextSnapshot.root !== this.directory.root) {
      this.applyFailure("ROOT_MISMATCH");
      return;
    }
    if (nextSnapshot.generation < this.directory.minGeneration) {
      this.applyFailure("ROSTER_GENERATION_BELOW_DIRECTORY_MINIMUM");
      return;
    }
    if (this.highestSeen) {
      if (
        nextSnapshot.generation < this.highestSeen.generation ||
        nextSnapshot.epoch < this.highestSeen.epoch
      ) {
        this.applyFailure("ROSTER_ROLLBACK_DETECTED");
        return;
      }
      if (
        nextSnapshot.generation === this.highestSeen.generation &&
        (nextSnapshot.epoch !== this.highestSeen.epoch ||
          nextSnapshot.rosterDigest !== this.highestSeen.rosterDigest)
      ) {
        this.applyFailure("ROSTER_DIVERGENCE_DETECTED");
        return;
      }
    }

    // Merge persisted tuple invalidations & epoch-gap requirements from MembershipSource.
    if (nextSnapshot.revokedTupleMinSerials) {
      for (const [k, minSerial] of nextSnapshot.revokedTupleMinSerials) {
        const prev = this.revokedTupleMinSerials.get(k);
        if (prev === undefined || minSerial > prev) {
          this.revokedTupleMinSerials.set(k, minSerial);
        }
      }
    }
    if (nextSnapshot.requiredDirectoryMinGeneration !== undefined) {
      if (
        this.requiredDirectoryMinGeneration === undefined ||
        nextSnapshot.requiredDirectoryMinGeneration >
          this.requiredDirectoryMinGeneration
      ) {
        this.requiredDirectoryMinGeneration =
          nextSnapshot.requiredDirectoryMinGeneration;
      }
    }
    if (
      this.highestSeen &&
      nextSnapshot.epoch > this.highestSeen.epoch &&
      nextSnapshot.generation > this.highestSeen.generation + 1n
    ) {
      if (
        this.requiredDirectoryMinGeneration === undefined ||
        nextSnapshot.generation > this.requiredDirectoryMinGeneration
      ) {
        this.requiredDirectoryMinGeneration = nextSnapshot.generation;
      }
    }

    // Record newly removed (root, deviceId, memberX) tuples (including self) before any rejection.
    const recordRemovedTuple = (deviceId: string, memberX: string): void => {
      if (!memberX) return;
      const tupleKey = `${this.directory.root}|${deviceId}|${memberX}`;
      const existing = this.revokedTupleMinSerials.get(tupleKey);
      if (existing === undefined || this.directory.serial > existing) {
        this.revokedTupleMinSerials.set(tupleKey, this.directory.serial);
        void Promise.resolve(
          this.membership.recordRevokedTupleSerial?.(
            tupleKey,
            this.directory.serial,
          ),
        ).catch(() => {});
      }
    };

    if (this.snapshot) {
      for (const prevDevId of this.snapshot.members) {
        const prevMemberX =
          this.snapshot.memberKeys?.get(prevDevId) ??
          this.directory.membersByDeviceId.get(prevDevId)?.memberX;
        const nextMemberX = nextSnapshot.memberKeys?.get(prevDevId);
        if (
          prevMemberX &&
          (!nextSnapshot.members.has(prevDevId) || nextMemberX !== prevMemberX)
        ) {
          recordRemovedTuple(prevDevId, prevMemberX);
        }
      }
    }

    const selfDeviceId = this.selfDeviceId;
    const selfDirEntry = selfDeviceId
      ? this.directory.membersByDeviceId.get(selfDeviceId)
      : undefined;
    const selfRosterMemberX = selfDeviceId
      ? nextSnapshot.memberKeys?.get(selfDeviceId)
      : undefined;
    const selfAuthorized =
      selfDeviceId !== undefined &&
      selfDirEntry !== undefined &&
      nextSnapshot.members.has(selfDeviceId) &&
      selfRosterMemberX !== undefined &&
      selfRosterMemberX === selfDirEntry.memberX;

    if (!selfAuthorized) {
      if (selfDeviceId && selfDirEntry) {
        recordRemovedTuple(selfDeviceId, selfDirEntry.memberX);
      }
      this.applyFailure("SELF_NOT_MEMBER");
      return;
    }

    const selfTupleKey = `${this.directory.root}|${selfDirEntry.deviceId}|${selfDirEntry.memberX}`;
    const selfInvalidatedSerial = this.revokedTupleMinSerials.get(selfTupleKey);
    if (
      selfInvalidatedSerial !== undefined &&
      this.directory.serial <= selfInvalidatedSerial
    ) {
      this.applyFailure("SELF_REENDORSEMENT_REQUIRED");
      return;
    }

    if (
      this.requiredDirectoryMinGeneration !== undefined &&
      this.directory.minGeneration < this.requiredDirectoryMinGeneration
    ) {
      this.applyFailure("DIRECTORY_MIN_GENERATION_BELOW_EPOCH_GAP");
      return;
    }

    this.highestSeen = {
      root: nextSnapshot.root,
      generation: nextSnapshot.generation,
      epoch: nextSnapshot.epoch,
      rosterDigest: nextSnapshot.rosterDigest,
    };

    const nextByDevice = new Map<string, DirectoryMemberEntry>();
    const nextByCert = new Map<string, DirectoryMemberEntry>();
    for (const deviceId of nextSnapshot.members) {
      const entry = this.directory.membersByDeviceId.get(deviceId);
      const rosterMemberX = nextSnapshot.memberKeys?.get(deviceId);
      if (!entry || !rosterMemberX || entry.memberX !== rosterMemberX) {
        continue;
      }
      const tupleKey = `${nextSnapshot.root}|${deviceId}|${entry.memberX}`;
      const invalidatedSerial = this.revokedTupleMinSerials.get(tupleKey);
      if (
        invalidatedSerial !== undefined &&
        this.directory.serial <= invalidatedSerial
      ) {
        continue;
      }
      nextByDevice.set(entry.deviceId, entry);
      nextByCert.set(entry.certSha256, entry);
    }

    this.snapshot = nextSnapshot;
    this.authorizedByDeviceId = nextByDevice;
    this.authorizedByCertSha256 = nextByCert;
    this.frozen = false;
    this.unavailableReason = null;
    this.ensureFallbackPoll();

    if (this.server) {
      this.server.setSecureContext(
        buildGatewayServerSecureContext(
          this.identity,
          this.getAuthorizedLeafPems(),
        ),
      );
    }

    // Immediately terminate any sockets, active requests, or SSE streams for removed members.
    this.pruneUnauthorizedMembers(nextByDevice);
    this.onAvailabilityChanged?.(true, null);
  }

  private applyFailure(reason: string): void {
    this.frozen = true;
    this.unavailableReason = reason;
    this.authorizedByDeviceId = new Map();
    this.authorizedByCertSha256 = new Map();
    if (this.server) {
      this.server.setSecureContext(
        buildGatewayServerSecureContext(this.identity, []),
      );
    }
    this.terminateAllRemoteActivity();
    this.onAvailabilityChanged?.(false, reason);
  }

  private ensureFallbackPoll(): void {
    if (this.fallbackPollTimer || this.stopped) return;
    this.fallbackPollTimer = setInterval(() => {
      if (this.stopped) return;
      if (this.frozen) {
        this.invalidateNow();
      } else if (!this.refreshInFlight) {
        this.refreshNeeded = true;
        this.refreshInFlight = this.runRefreshLoop();
      }
    }, this.fallbackPollIntervalMs);
    this.fallbackPollTimer.unref();
  }

  private clearFallbackPoll(): void {
    if (this.fallbackPollTimer) {
      clearInterval(this.fallbackPollTimer);
      this.fallbackPollTimer = null;
    }
  }

  private pruneUnauthorizedMembers(
    allowed: ReadonlyMap<string, DirectoryMemberEntry>,
  ): void {
    for (const tracked of [...this.activeRequests]) {
      if (!allowed.has(tracked.deviceId)) {
        tracked.controller.abort(new Error("Member revoked"));
        tracked.cancel?.();
      }
    }
    for (const [deviceId, sockets] of [...this.memberSockets.entries()]) {
      if (!allowed.has(deviceId)) {
        for (const sock of [...sockets]) {
          sock.destroy();
        }
        this.memberSockets.delete(deviceId);
      }
    }
  }

  private terminateAllRemoteActivity(): void {
    for (const tracked of [...this.activeRequests]) {
      tracked.controller.abort(new Error("Gateway membership unavailable"));
      tracked.cancel?.();
    }
    for (const sockets of [...this.memberSockets.values()]) {
      for (const sock of [...sockets]) {
        sock.destroy();
      }
    }
    this.memberSockets.clear();
  }

  /**
   * Resolve and authorize a request on `tlsSocket`, checking fence, directory expiry,
   * membership, and concurrency/stream quotas.
   */
  async beginRequest(
    tlsSocket: TLSSocket,
    options: { readonly isStream: boolean; readonly isSse: boolean },
  ): Promise<{
    principal: RemotePrincipal;
    tracked: TrackedRequest;
    release: () => void;
  }> {
    // Wait out any active mutation barrier or in-flight refresh before checking authorization.
    while (
      !this.stopped &&
      (this.mutationBarrierDepth > 0 || (this.frozen && this.refreshInFlight))
    ) {
      if (this.mutationBarrierDepth > 0) {
        await this.waitForMutationBarrier();
      } else if (this.refreshInFlight) {
        await this.refreshInFlight;
      }
    }
    if (this.stopped) {
      throw new GatewayHttpError("HOST_STOPPING", "Gateway is stopping.", 503);
    }
    if (this.nowFn() >= this.directory.expiresAtMs) {
      this.applyFailure("DIRECTORY_EXPIRED");
      throw new GatewayHttpError(
        "MEMBERSHIP_UNAVAILABLE",
        "Gateway directory has expired.",
        503,
      );
    }
    if (this.frozen || !this.snapshot) {
      throw new GatewayHttpError(
        "MEMBERSHIP_UNAVAILABLE",
        "Gateway membership state is currently unavailable.",
        503,
      );
    }

    const member = authenticatePeerSocket(
      tlsSocket,
      this.authorizedByCertSha256,
    );
    if (!member) {
      tlsSocket.destroy();
      throw new GatewayHttpError(
        "MEMBERSHIP_REVOKED",
        "Caller is not an active authorized member.",
        403,
      );
    }

    if (this.activeRequests.size >= this.limits.maxInFlightRequests) {
      throw new GatewayHttpError(
        "TOO_MANY_REQUESTS",
        "Gateway in-flight request limit exceeded.",
        429,
      );
    }

    if (options.isStream) {
      let totalStreams = 0;
      for (const r of this.activeRequests) {
        if (r.isStream) totalStreams += 1;
      }
      if (totalStreams >= this.limits.maxActiveStreams) {
        throw new GatewayHttpError(
          "TOO_MANY_REQUESTS",
          "Gateway active stream limit exceeded.",
          429,
        );
      }
      const memberStreams = this.memberStreamCount.get(member.deviceId) ?? 0;
      if (memberStreams >= this.limits.maxStreamsPerMember) {
        throw new GatewayHttpError(
          "TOO_MANY_REQUESTS",
          "Per-member active stream limit exceeded.",
          429,
        );
      }
    }

    if (options.isSse) {
      const memberSse = this.memberSseCount.get(member.deviceId) ?? 0;
      if (memberSse >= this.limits.maxSsePerMember) {
        throw new GatewayHttpError(
          "TOO_MANY_REQUESTS",
          "Per-member active SSE limit exceeded.",
          429,
        );
      }
    }

    const controller = new AbortController();
    const tracked: TrackedRequest = {
      deviceId: member.deviceId,
      controller,
      isStream: options.isStream,
      isSse: options.isSse,
      gateStreamStep: () =>
        this.gateStreamStep(member.deviceId, controller.signal),
    };
    this.activeRequests.add(tracked);
    if (options.isStream) {
      this.memberStreamCount.set(
        member.deviceId,
        (this.memberStreamCount.get(member.deviceId) ?? 0) + 1,
      );
    }
    if (options.isSse) {
      this.memberSseCount.set(
        member.deviceId,
        (this.memberSseCount.get(member.deviceId) ?? 0) + 1,
      );
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeRequests.delete(tracked);
      if (options.isStream) {
        const next = (this.memberStreamCount.get(member.deviceId) ?? 1) - 1;
        if (next <= 0) this.memberStreamCount.delete(member.deviceId);
        else this.memberStreamCount.set(member.deviceId, next);
      }
      if (options.isSse) {
        const next = (this.memberSseCount.get(member.deviceId) ?? 1) - 1;
        if (next <= 0) this.memberSseCount.delete(member.deviceId);
        else this.memberSseCount.set(member.deviceId, next);
      }
    };

    const principal: RemotePrincipal = {
      deviceId: member.deviceId,
      root: this.snapshot.root,
      generation: this.snapshot.generation,
      epoch: this.snapshot.epoch,
    };

    return { principal, tracked, release };
  }

  /**
   * Bounded shutdown within a single absolute deadline:
   * 1. Stop accepting new connections.
   * 2. Immediately abort SSE and long-lived streams.
   * 3. Wait up to min(750ms, remaining) for short in-flight JSON requests.
   * 4. Destroy all remaining sockets before deadline.
   */
  async drainAndClose(deadlineMs = 1_000): Promise<void> {
    this.stopped = true;
    this.frozen = true;
    this.mutationBarrierDepth = 0;
    const waiters = this.barrierWaiters;
    this.barrierWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
    this.clearFallbackPoll();
    if (this.unsubscribeInvalidate) {
      this.unsubscribeInvalidate();
      this.unsubscribeInvalidate = null;
    }

    const deadlineAt = Date.now() + Math.max(50, deadlineMs);

    // 1. Stop accepting new connections.
    const closePromise = this.server
      ? new Promise<void>((resolve) => {
          this.server!.close(() => {
            resolve();
          });
        })
      : Promise.resolve();

    // 2. Immediately abort SSE & long streams.
    for (const tracked of [...this.activeRequests]) {
      if (tracked.isSse || tracked.isStream) {
        tracked.controller.abort(new Error("Gateway shutting down"));
        tracked.cancel?.();
      }
    }

    // 3. Drain short in-flight JSON requests up to min(750ms, remaining - 50ms).
    const shortDrainEnd = Math.min(deadlineAt - 50, Date.now() + 750);
    while (this.activeRequests.size > 0 && Date.now() < shortDrainEnd) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // 4. Abort any stragglers and destroy all sockets.
    for (const tracked of [...this.activeRequests]) {
      tracked.controller.abort(new Error("Gateway shutdown deadline reached"));
      tracked.cancel?.();
    }
    for (const sock of [...this.rawSockets]) {
      sock.destroy();
    }
    this.rawSockets.clear();
    this.memberSockets.clear();
    this.tlsSocketMember.clear();

    const remaining = Math.max(10, deadlineAt - Date.now());
    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => setTimeout(resolve, remaining)),
    ]);
  }
}
