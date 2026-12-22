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
}
