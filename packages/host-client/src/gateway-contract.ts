import type { HostApi } from "./host-api.js";
import type { GatewayStatus } from "./host-types.js";

/**
 * Validated L0 membership snapshot used by Gateway for authentication,
 * revocation, and live connection pruning.
 */
export interface GatewayMembershipSnapshot {
  readonly root: string;
  readonly generation: bigint;
  readonly epoch: bigint;
  readonly members: ReadonlySet<string>;
  /** Optional map of deviceId -> Ed25519 JWK.x from the signed L0 roster. */
  readonly memberKeys?: ReadonlyMap<string, string>;
  /** Optional persisted invalidation serials keyed by `${root}|${deviceId}|${memberX}`. */
  readonly revokedTupleMinSerials?: ReadonlyMap<string, bigint>;
  /** Optional minimum directory `minGeneration` required after an epoch continuity gap. */
  readonly requiredDirectoryMinGeneration?: bigint;
  readonly rawRosterJws: string;
  readonly rosterDigest: string;
}

/**
 * Host-provided L0 membership source consumed by Gateway.
 * Gateway never imports `@ipab/kernel` or `@ipab/kernel-client` directly.
 */
export interface MembershipSource {
  readCurrent(signal?: AbortSignal): Promise<GatewayMembershipSnapshot>;
  onInvalidate(cb: () => void): () => void;
  /** Optional hook informing the source of the active directory serial for removed-tuple invalidation. */
  setDirectorySerial?(serial: bigint): void;
  /** Optional hook to persist a removed tuple's invalidation directory serial across restarts. */
  recordRevokedTupleSerial?(
    tupleKey: string,
    minDirectorySerial: bigint,
  ): void | Promise<void>;
}

/**
 * Runtime options passed by `@ipab/host` into `GatewayController.start()`.
 */
export interface GatewayStartOptions {
  readonly stateDir: string;
  readonly signal: AbortSignal;
  readonly hostApi: HostApi;
  readonly membership: MembershipSource;
  readonly deviceId: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Narrow Gateway lifecycle boundary shared between `@ipab/host` and `@ipab/gateway`.
 */
export interface GatewayController {
  readonly name: string;
  start(options: GatewayStartOptions): Promise<GatewayStatus>;
  stop(options?: { readonly deadlineMs?: number }): Promise<void>;
  getStatus(): GatewayStatus;
  refreshMembership?(): Promise<void>;
  /** Hold a synchronous mutation barrier freezing dispatch & active streams across trust writes. */
  beginTrustMutationBarrier?(): void;
  /** Release the mutation barrier and await post-install membership refresh & cleanup. */
  endTrustMutationBarrier?(): Promise<void>;
}
