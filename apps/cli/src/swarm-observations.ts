import { createHash } from "node:crypto";
import { join } from "node:path";
import { object, HostError } from "./errors.js";
import { readPrivate, writePrivate, privateDirectory } from "./swarm-files.js";
import { nodeRecord, validateAddress, type PeerConnection } from "./kubo.js";
import { isCanonicalPublicKey } from "@ipab/bundle/pointer/protocol";
import type { PivotCandidate } from "./kubo-topology.js";
import type { Organization } from "./swarm.js";
import { parsePivotStatus, type PivotStatus } from "./pivot-rpc.js";

export type PivotLocalStatus =
  "selected" | "cooldown" | "unknown" | "self" | "candidate";

export interface PivotObservation extends PivotCandidate {
  peerId: string;
  selected: boolean;
}
export interface NetworkingSnapshot {
  v: 1;
  binding: string;
  pid: number;
  running: boolean;
  updatedAt: number;
  verifiedAt: number | null;
  error: string | null;
  topology: string | null;
  pivots: PivotObservation[];
  account?: string;
  readiness?: Record<
    string,
    {
      observedAt: number;
      status: PivotStatus | null;
      error: string | null;
    }
  >;
  connections?: {
    observedAt: number | null;
    error: string | null;
    peers: PeerConnection[];
  };
}
export interface LocalObservations {
  status: "current" | "stale" | "unavailable";
  updatedAt: string | null;
  verifiedAt: string | null;
  error: string | null;
  snapshot: NetworkingSnapshot | null;
}
export const observationMaxAge = 90_000;

export function networkingBinding(
  configUrl: string,
  account: string,
  config: Organization,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        configUrl,
        account,
        config.owner,
        config.scopeId,
        config.headId,
        config.epoch,
        config.members.map(
          ({
            publicKey,
            role,
            peerId,
            profileId,
            approvalId,
            memberId,
            encryptionKey,
            requestId,
          }) =>
            config.v === 3
              ? [
                  publicKey,
                  role ?? "ordinary",
                  peerId,
                  profileId,
                  approvalId ?? null,
                ]
              : [
                  publicKey,
                  encryptionKey ?? null,
                  peerId,
                  profileId,
                  requestId ?? null,
                  memberId ?? null,
                ],
        ),
      ]),
    )
    .digest("hex");
}
const fileName = (url: string) =>
  `${createHash("sha256").update(url).digest("hex")}.json`;
const timestamp = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 8_640_000_000_000_000;
const nullableError = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && value.length <= 2048);
function sameAddresses(value: unknown, expected: readonly string[]): boolean {
  if (value === null || value === undefined) return expected.length === 0;
  if (!Array.isArray(value)) return false;
  const addresses = value as unknown[];
  return (
    addresses.every((address) => typeof address === "string") &&
    JSON.stringify([...addresses].sort()) === JSON.stringify(expected)
  );
}

function parseSnapshot(input: unknown): NetworkingSnapshot {
  const data = object(input, "local networking snapshot");
  if (
    data.v !== 1 ||
    typeof data.binding !== "string" ||
    !/^[a-f0-9]{64}$/.test(data.binding) ||
    !timestamp(data.pid) ||
    data.pid === 0 ||
    typeof data.running !== "boolean" ||
    !timestamp(data.updatedAt) ||
    !(data.verifiedAt === null || timestamp(data.verifiedAt)) ||
    !nullableError(data.error) ||
    !(
      data.topology === null ||
      (typeof data.topology === "string" &&
        /^[a-f0-9]{64}$/.test(data.topology))
    ) ||
    !Array.isArray(data.pivots) ||
    data.pivots.length > 256
  )
    throw new HostError("Invalid local networking snapshot.");
  const updatedAt = data.updatedAt;
  const pivots = data.pivots.map((input: unknown): PivotObservation => {
    const entry = object(input, "local Pivot observation");
    if (
      typeof entry.peerId !== "string" ||
      !/^[A-Za-z0-9]{32,128}$/.test(entry.peerId) ||
      !Array.isArray(entry.addresses) ||
      entry.addresses.length > 16 ||
      !timestamp(entry.failures) ||
      !timestamp(entry.retryAt) ||
      typeof entry.probe !== "string" ||
      !["success", "failure", "unknown"].includes(entry.probe) ||
      !(entry.probedAt === null || timestamp(entry.probedAt)) ||
      !nullableError(entry.error) ||
      typeof entry.selected !== "boolean" ||
      (entry.probe === "unknown") !== (entry.probedAt === null) ||
      (typeof entry.probedAt === "number" && entry.probedAt > updatedAt) ||
      (entry.probe === "success" &&
        (entry.failures !== 0 ||
          entry.retryAt !== 0 ||
          entry.error !== null)) ||
      (entry.probe === "failure" && entry.failures === 0) ||
      (entry.selected && entry.addresses.length === 0)
    )
      throw new HostError("Invalid local Pivot observation.");
    const peerId = entry.peerId;
    const addresses = entry.addresses.map((address: unknown) => {
      if (typeof address !== "string")
        throw new HostError("Invalid Pivot address.");
      validateAddress(address, peerId);
      return address;
    });
    return {
      peerId,
      addresses,
      failures: entry.failures,
      retryAt: entry.retryAt,
      probe: entry.probe as PivotObservation["probe"],
      probedAt: entry.probedAt,
      error: entry.error,
      selected: entry.selected,
    };
  });
  if (new Set(pivots.map(({ peerId }) => peerId)).size !== pivots.length)
    throw new HostError("Duplicate local Pivot observation.");
  if (data.account !== undefined && !isCanonicalPublicKey(data.account))
    throw new HostError("Invalid observation account.");
  let readiness: NetworkingSnapshot["readiness"];
  if (data.readiness !== undefined) {
    const saved = object(data.readiness, "Pivot readiness observations");
    if (Object.keys(saved).length > 256)
      throw new HostError("Too many Pivot readiness observations.");
    readiness = Object.fromEntries(
      Object.entries(saved).map(([peerId, input]) => {
        const entry = object(input, "Pivot readiness observation");
        if (
          !/^[A-Za-z0-9]{32,128}$/.test(peerId) ||
          !timestamp(entry.observedAt) ||
          entry.observedAt > updatedAt ||
          !nullableError(entry.error)
        )
          throw new HostError("Invalid Pivot readiness observation.");
        return [
          peerId,
          {
            observedAt: entry.observedAt,
            status:
              entry.status === null ? null : parsePivotStatus(entry.status),
            error: entry.error,
          },
        ];
      }),
    );
  }
  let connections: NetworkingSnapshot["connections"];
  if (data.connections !== undefined) {
    const saved = object(data.connections, "connection observation");
    if (
      !(saved.observedAt === null || timestamp(saved.observedAt)) ||
      (typeof saved.observedAt === "number" && saved.observedAt > updatedAt) ||
      !nullableError(saved.error) ||
      !Array.isArray(saved.peers) ||
      saved.peers.length > 4096 ||
      (saved.observedAt === null && saved.peers.length !== 0)
    )
      throw new HostError("Invalid connection observation.");
    connections = {
      observedAt: saved.observedAt,
      error: saved.error,
      peers: saved.peers.map((input: unknown) => {
        const peer = object(input, "connection peer");
        if (
          typeof peer.peerId !== "string" ||
          !/^[A-Za-z0-9]{32,128}$/.test(peer.peerId) ||
          typeof peer.address !== "string" ||
          peer.address.length > 2048 ||
          !peer.address.startsWith("/") ||
          [...peer.address].some((char) => char.charCodeAt(0) <= 32) ||
          !["direct", "relay"].includes(String(peer.transport)) ||
          (peer.transport === "relay") !== peer.address.includes("/p2p-circuit")
        )
          throw new HostError("Invalid connection peer.");
        return {
          peerId: peer.peerId,
          address: peer.address,
          transport: peer.transport as PeerConnection["transport"],
        };
      }),
    };
  }
  return {
    v: 1,
    binding: data.binding,
    pid: data.pid,
    running: data.running,
    updatedAt: data.updatedAt,
    verifiedAt: data.verifiedAt,
    error: data.error,
    topology: data.topology,
    pivots,
    ...(typeof data.account === "string" ? { account: data.account } : {}),
    ...(connections ? { connections } : {}),
    ...(readiness ? { readiness } : {}),
  };
}
export async function networkingAccount(
  stateDir: string,
  url: string,
): Promise<string | undefined> {
  const saved = await readPrivate<unknown>(
    join(stateDir, "swarm-observations"),
    fileName(url),
    [{ path: join(stateDir, "swarm-observations"), directory: true }],
  );
  return saved === undefined ? undefined : parseSnapshot(saved).account;
}
export async function writeNetworkingSnapshot(
  stateDir: string,
  url: string,
  snapshot: NetworkingSnapshot,
): Promise<void> {
  const parsed = parseSnapshot(snapshot);
  if (Buffer.byteLength(JSON.stringify(parsed)) > 2 * 1024 * 1024)
    throw new HostError("Local networking snapshot is oversized.");
  const directory = await privateDirectory(stateDir, "swarm-observations");
  await writePrivate(directory, fileName(url), parsed);
}
export function snapshotFreshness(
  snapshot: NetworkingSnapshot,
  binding: string,
  now = Date.now(),
): string | null {
  if (snapshot.binding !== binding)
    return "Membership or epoch binding changed.";
  if (!snapshot.running) return "Daemon stopped.";
  try {
    process.kill(snapshot.pid, 0);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ESRCH")
      return "Daemon is not running.";
    return "Daemon liveness could not be verified.";
  }
  if (
    snapshot.updatedAt > now ||
    snapshot.verifiedAt === null ||
    snapshot.verifiedAt > snapshot.updatedAt ||
    now - snapshot.updatedAt > observationMaxAge ||
    now - snapshot.verifiedAt > 180_000
  )
    return "Daemon observations are stale.";
  return snapshot.error;
}
export async function readNetworkingSnapshot(
  stateDir: string,
  url: string,
  binding: string,
  scope: string,
  epoch: number,
  peerId: string,
): Promise<LocalObservations> {
  const saved = await readPrivate<unknown>(
    join(stateDir, "swarm-observations"),
    fileName(url),
    [{ path: join(stateDir, "swarm-observations"), directory: true }],
  );
  if (!saved)
    return {
      status: "unavailable",
      updatedAt: null,
      verifiedAt: null,
      error:
        "No daemon observations; run ipab daemon to collect local Pivot observations.",
      snapshot: null,
    };
  const snapshot = parseSnapshot(saved);
  const error = snapshotFreshness(snapshot, binding);
  let topologyError: string | null = null;
  const managed = await readPrivate<unknown>(
    join(stateDir, "swarm-nodes", scope),
    "node.json",
    [
      { path: join(stateDir, "swarm-nodes"), directory: true },
      { path: join(stateDir, "swarm-nodes", scope), directory: true },
    ],
  );
  if (managed) {
    const node = nodeRecord(managed, scope);
    if (
      node.peerId !== peerId ||
      node.epoch !== epoch ||
      !snapshot.topology ||
      node.topology !== snapshot.topology
    )
      topologyError =
        "Applied local topology cannot be confirmed for these observations.";
    if (!topologyError) {
      const config = await readPrivate<Record<string, unknown>>(
        join(stateDir, "swarm-nodes", scope, "repo"),
        "config",
        [
          {
            path: join(stateDir, "swarm-nodes", scope, "repo"),
            directory: true,
          },
        ],
      );
      const selected = snapshot.pivots.filter((pivot) => pivot.selected);
      const bootstrap = selected.flatMap(({ addresses }) => addresses).sort();
      if (
        !config ||
        object(config.Identity, "local Kubo identity").PeerID !== peerId ||
        !sameAddresses(config.Bootstrap, bootstrap)
      )
        topologyError =
          "Current Bootstrap differs from the observed applied selection.";
    }
  } else topologyError = "No existing managed node.";
  return {
    status: error || topologyError ? "stale" : "current",
    updatedAt: new Date(snapshot.updatedAt).toISOString(),
    verifiedAt:
      snapshot.verifiedAt === null
        ? null
        : new Date(snapshot.verifiedAt).toISOString(),
    error:
      [
        ...new Set(
          [
            error,
            snapshot.binding === binding ? snapshot.error : null,
            topologyError,
          ].filter((value) => value !== null),
        ),
      ].join(" ") || null,
    // Never expose observations from another account, epoch or membership.
    snapshot: snapshot.binding === binding ? snapshot : null,
  };
}

export function pivotLocalStatus(
  pivot: boolean,
  self: boolean,
  addresses: readonly string[],
  peerId: string,
  local: LocalObservations,
  now = Date.now(),
): PivotLocalStatus | null {
  if (!pivot) return null;
  if (self) return "self";
  if (local.status !== "current") return "unknown";
  const observation = local.snapshot?.pivots.find(
    (entry) => entry.peerId === peerId,
  );
  if (
    !observation ||
    JSON.stringify([...new Set(addresses)].sort()) !==
      JSON.stringify(observation.addresses)
  )
    return "unknown";
  if (observation.retryAt > now) return "cooldown";
  return observation.selected ? "selected" : "candidate";
}
