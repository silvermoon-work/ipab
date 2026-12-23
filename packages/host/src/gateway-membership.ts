import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  GatewayMembershipSnapshot,
  MembershipSource,
} from "@ipab/host-client";
import type { KernelClient } from "@ipab/kernel-client";
import { syncLocalVerifiedProjectionsForRoot, verifyRosterJws } from "#gateway";

export interface GatewayMembershipSourceOptions {
  readonly getKernelClient: () => KernelClient;
  /** Local host deviceId that MUST remain a member on every roster refresh. */
  readonly selfDeviceId?: string;
  /** Optional path to persist the highest observed (root, generation, epoch, rosterDigest) watermark across restarts. */
  readonly watermarkPath?: string;
  /** Optional env used to atomically refresh matching local Gateway identity projections from verified L0 rosters. */
  readonly syncCredentialsEnv?: NodeJS.ProcessEnv;
  /** Optional explicit credentials dir for atomic local projection refresh. */
  readonly syncCredentialsDir?: string;
}

interface RosterWatermark {
  readonly root: string;
  readonly generation: bigint;
  readonly epoch: bigint;
  readonly rosterDigest: string;
  readonly activeMembers: Readonly<Record<string, string>>;
  readonly revokedTupleMinSerials: Readonly<Record<string, string>>;
  readonly requiredDirectoryMinGeneration?: bigint;
}

interface PersistedRosterWatermark {
  readonly root: string;
  readonly generation: string;
  readonly epoch: string;
  readonly rosterDigest: string;
  readonly activeMembers?: Readonly<Record<string, string>>;
  readonly revokedTupleMinSerials?: Readonly<Record<string, string>>;
  readonly requiredDirectoryMinGeneration?: string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

function parseWatermarkJson(raw: string): RosterWatermark {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Persisted roster watermark must be a JSON object.");
  }
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec.root !== "string" ||
    !rec.root ||
    typeof rec.generation !== "string" ||
    !/^\d+$/.test(rec.generation) ||
    typeof rec.epoch !== "string" ||
    !/^\d+$/.test(rec.epoch) ||
    typeof rec.rosterDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(rec.rosterDigest)
  ) {
    throw new Error("Persisted roster watermark has invalid fields.");
  }
  const reqMinGen =
    typeof rec.requiredDirectoryMinGeneration === "string" &&
    /^\d+$/.test(rec.requiredDirectoryMinGeneration)
      ? BigInt(rec.requiredDirectoryMinGeneration)
      : undefined;
  return {
    root: rec.root,
    generation: BigInt(rec.generation),
    epoch: BigInt(rec.epoch),
    rosterDigest: rec.rosterDigest,
    activeMembers: parseStringRecord(rec.activeMembers),
    revokedTupleMinSerials: parseStringRecord(rec.revokedTupleMinSerials),
    ...(reqMinGen !== undefined
      ? { requiredDirectoryMinGeneration: reqMinGen }
      : {}),
  };
}

/**
 * Live L0 trust-backed membership source for the Gateway.
 *
 * Reads the current Authority from L0 `trust.inspect()`, cryptographically verifies
 * the active signed Roster JWS against `authority.root` (enforcing `epoch`, `generation`,
 * host self-membership, and persisted anti-rollback / anti-divergence watermarks),
 * and exposes `invalidate()` hooks wired to `L1TrustMonitor` (`trust.changed` SSE),
 * `trust.apply` / `trust.install` mutations, and watchdog recovery.
 */
export class GatewayMembershipSource implements MembershipSource {
  private readonly getKernelClient: () => KernelClient;
  private readonly selfDeviceId: string | undefined;
  private readonly watermarkPath: string | undefined;
  private readonly syncCredentialsEnv: NodeJS.ProcessEnv | undefined;
  private readonly syncCredentialsDir: string | undefined;
  private readonly listeners = new Set<() => void>();
  private watermark: RosterWatermark | null = null;
  private watermarkLoaded = false;
  private currentDirectorySerial: bigint | null = null;

  constructor(options: GatewayMembershipSourceOptions) {
    this.getKernelClient = options.getKernelClient;
    this.selfDeviceId = options.selfDeviceId;
    this.watermarkPath = options.watermarkPath;
    this.syncCredentialsEnv = options.syncCredentialsEnv;
    this.syncCredentialsDir = options.syncCredentialsDir;
  }

  setDirectorySerial(serial: bigint): void {
    this.currentDirectorySerial = serial;
  }

  private async ensureWatermarkLoaded(): Promise<RosterWatermark | null> {
    if (this.watermarkLoaded) {
      return this.watermark;
    }
    if (!this.watermarkPath) {
      this.watermarkLoaded = true;
      return this.watermark;
    }
    try {
      const raw = await readFile(this.watermarkPath, "utf8");
      this.watermark = parseWatermarkJson(raw);
      this.watermarkLoaded = true;
      return this.watermark;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        this.watermarkLoaded = true;
        return null;
      }
      throw new Error(
        `Failed to load persisted roster watermark: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  private async persistWatermark(next: RosterWatermark): Promise<void> {
    if (!this.watermarkPath) {
      this.watermark = next;
      return;
    }
    const payload: PersistedRosterWatermark = {
      root: next.root,
      generation: next.generation.toString(),
      epoch: next.epoch.toString(),
      rosterDigest: next.rosterDigest,
      activeMembers: next.activeMembers,
      revokedTupleMinSerials: next.revokedTupleMinSerials,
      ...(next.requiredDirectoryMinGeneration !== undefined
        ? {
            requiredDirectoryMinGeneration:
              next.requiredDirectoryMinGeneration.toString(),
          }
        : {}),
    };
    const dir = path.dirname(this.watermarkPath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.watermarkPath}.${randomUUID()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmpPath, this.watermarkPath);
    this.watermark = next;
  }

  async recordRevokedTupleSerial(
    tupleKey: string,
    minDirectorySerial: bigint,
  ): Promise<void> {
    const current = await this.ensureWatermarkLoaded();
    if (!current) return;
    const prevRaw = current.revokedTupleMinSerials[tupleKey];
    if (prevRaw !== undefined && BigInt(prevRaw) >= minDirectorySerial) {
      return;
    }
    await this.persistWatermark({
      ...current,
      revokedTupleMinSerials: {
        ...current.revokedTupleMinSerials,
        [tupleKey]: minDirectorySerial.toString(),
      },
    });
  }

  async readCurrent(signal?: AbortSignal): Promise<GatewayMembershipSnapshot> {
    const prevWatermark = await this.ensureWatermarkLoaded();
    const client = this.getKernelClient();
    const authority = await client.trust.inspect(
      signal ? { signal } : undefined,
    );
    const authorityGeneration = BigInt(authority.generation);
    const authorityEpoch = BigInt(authority.epoch);

    if (!authority.roster) {
      if (this.selfDeviceId || prevWatermark) {
        throw new Error(
          "L0 Authority has no active signed roster; cannot authorize Gateway membership.",
        );
      }
      return {
        root: authority.root,
        generation: authorityGeneration,
        epoch: authorityEpoch,
        members: new Set<string>(),
        memberKeys: new Map<string, string>(),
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

    const members = new Set(verified.members);
    const rosterDigest = sha256Hex(authority.roster);
    if (prevWatermark) {
      if (prevWatermark.root !== authority.root) {
        throw new Error(
          `L0 Authority root "${authority.root}" does not match persisted watermark root "${prevWatermark.root}".`,
        );
      }
      if (
        authorityGeneration < prevWatermark.generation ||
        authorityEpoch < prevWatermark.epoch
      ) {
        throw new Error(
          `Roster rollback detected: observed (generation=${authorityGeneration.toString()}, epoch=${authorityEpoch.toString()}) < persisted watermark (generation=${prevWatermark.generation.toString()}, epoch=${prevWatermark.epoch.toString()}).`,
        );
      }
      if (
        authorityGeneration === prevWatermark.generation &&
        (authorityEpoch !== prevWatermark.epoch ||
          rosterDigest !== prevWatermark.rosterDigest)
      ) {
        throw new Error(
          `Same-generation roster divergence detected at generation=${authorityGeneration.toString()}.`,
        );
      }
    }

    const activeMembers: Record<string, string> = {};
    for (const devId of members) {
      activeMembers[devId] = verified.memberKeys.get(devId) ?? "";
    }

    const nextRevokedTupleMinSerials: Record<string, string> = {
      ...(prevWatermark?.revokedTupleMinSerials ?? {}),
    };
    let revokedChanged = false;
    if (prevWatermark) {
      const invalidationSerial = this.currentDirectorySerial ?? 1n;
      for (const [prevDevId, prevMemberX] of Object.entries(
        prevWatermark.activeMembers,
      )) {
        if (!prevMemberX) continue;
        const currentMemberX = activeMembers[prevDevId];
        if (!members.has(prevDevId) || currentMemberX !== prevMemberX) {
          const tupleKey = `${authority.root}|${prevDevId}|${prevMemberX}`;
          const existingRaw = nextRevokedTupleMinSerials[tupleKey];
          const existing =
            existingRaw !== undefined && /^\d+$/.test(existingRaw)
              ? BigInt(existingRaw)
              : 0n;
          if (invalidationSerial > existing) {
            nextRevokedTupleMinSerials[tupleKey] =
              invalidationSerial.toString();
            revokedChanged = true;
          }
        }
      }
    }

    let requiredDirectoryMinGeneration =
      prevWatermark?.requiredDirectoryMinGeneration;
    if (
      prevWatermark &&
      authorityEpoch > prevWatermark.epoch &&
      authorityGeneration > prevWatermark.generation + 1n
    ) {
      if (
        requiredDirectoryMinGeneration === undefined ||
        authorityGeneration > requiredDirectoryMinGeneration
      ) {
        requiredDirectoryMinGeneration = authorityGeneration;
      }
    }

    const shouldAdvance =
      !prevWatermark ||
      authorityGeneration > prevWatermark.generation ||
      authorityEpoch > prevWatermark.epoch ||
      revokedChanged;
    if (shouldAdvance) {
      await this.persistWatermark({
        root: authority.root,
        generation: authorityGeneration,
        epoch: authorityEpoch,
        rosterDigest,
        activeMembers,
        revokedTupleMinSerials: nextRevokedTupleMinSerials,
        ...(requiredDirectoryMinGeneration !== undefined
          ? { requiredDirectoryMinGeneration }
          : {}),
      });
    }

    // Atomically refresh localVerifiedProjection on matching local Gateway identities
    // from this Host/L0-verified roster (including member removals, even before self rejection).
    if (
      (this.syncCredentialsDir || this.syncCredentialsEnv) &&
      Object.values(activeMembers).every((x) => x.length > 0)
    ) {
      await syncLocalVerifiedProjectionsForRoot({
        projection: {
          root: authority.root,
          generation: authorityGeneration.toString(),
          epoch: authorityEpoch.toString(),
          rosterDigest,
          members: activeMembers,
        },
        ...(this.syncCredentialsDir
          ? { credentialsDir: this.syncCredentialsDir }
          : {}),
        ...(this.syncCredentialsEnv ? { env: this.syncCredentialsEnv } : {}),
      });
    }

    // Record self removal in watermark BEFORE rejecting self-membership.
    if (this.selfDeviceId && !members.has(this.selfDeviceId)) {
      throw new Error(
        `Host self deviceId "${this.selfDeviceId}" is not present in the active L0 roster.`,
      );
    }

    const revokedMap = new Map<string, bigint>();
    const persistedRevoked =
      this.watermark?.revokedTupleMinSerials ??
      prevWatermark?.revokedTupleMinSerials ??
      {};
    for (const [k, v] of Object.entries(persistedRevoked)) {
      if (/^\d+$/.test(v)) {
        revokedMap.set(k, BigInt(v));
      }
    }

    return {
      root: authority.root,
      generation: authorityGeneration,
      epoch: authorityEpoch,
      members,
      memberKeys: verified.memberKeys,
      ...(revokedMap.size > 0 ? { revokedTupleMinSerials: revokedMap } : {}),
      ...(requiredDirectoryMinGeneration !== undefined
        ? { requiredDirectoryMinGeneration }
        : {}),
      rawRosterJws: authority.roster,
      rosterDigest,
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
