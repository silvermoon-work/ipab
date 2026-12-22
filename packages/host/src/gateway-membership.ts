import { createHash } from "node:crypto";
import type {
  GatewayMembershipSnapshot,
  MembershipSource,
} from "@ipab/host-client";
import type { KernelClient } from "@ipab/kernel-client";
import { verifyRosterJws } from "#gateway";

export interface GatewayMembershipSourceOptions {
  readonly getKernelClient: () => KernelClient;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Live L0 trust-backed membership source for the Gateway.
 *
 * Reads the current Authority from L0 `trust.inspect()`, cryptographically verifies
 * the active signed Roster JWS against `authority.root` (enforcing `epoch` & `generation`),
 * and exposes `invalidate()` hooks wired to `L1TrustMonitor` (`trust.changed` SSE),
 * `trust.apply` / `trust.install` mutations, and watchdog recovery.
 */
export class GatewayMembershipSource implements MembershipSource {
  private readonly getKernelClient: () => KernelClient;
  private readonly listeners = new Set<() => void>();

  constructor(options: GatewayMembershipSourceOptions) {
    this.getKernelClient = options.getKernelClient;
  }

  async readCurrent(signal?: AbortSignal): Promise<GatewayMembershipSnapshot> {
    const client = this.getKernelClient();
    const authority = await client.trust.inspect(
      signal ? { signal } : undefined,
    );
    const authorityGeneration = BigInt(authority.generation);
    const authorityEpoch = BigInt(authority.epoch);

    if (!authority.roster) {
      return {
        root: authority.root,
        generation: authorityGeneration,
        epoch: authorityEpoch,
        members: new Set<string>(),
        rawRosterJws: "",
        rosterDigest: sha256Hex(""),
      };
    }

    const verified = verifyRosterJws(authority.roster, authority.root);
    const verifiedGeneration = BigInt(verified.generation);
    const verifiedEpoch = BigInt(verified.epoch);
    if (
      verifiedGeneration !== authorityGeneration ||
      verifiedEpoch !== authorityEpoch
    ) {
      throw new Error(
        `Inconsistent L0 Authority (generation=${authorityGeneration.toString()}, epoch=${authorityEpoch.toString()}) vs signed roster (generation=${verifiedGeneration.toString()}, epoch=${verifiedEpoch.toString()}).`,
      );
    }
    return {
      root: authority.root,
      generation: authorityGeneration,
      epoch: authorityEpoch,
      members: new Set(verified.members),
      rawRosterJws: authority.roster,
      rosterDigest: sha256Hex(authority.roster),
    };
  }

  onInvalidate(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  invalidate(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Never allow a listener error to break trust invalidation fan-out.
      }
    }
  }
}
