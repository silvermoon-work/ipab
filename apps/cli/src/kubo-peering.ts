import { boundedText } from "@ipab/bundle/pointer/scope";
import { HostError, object } from "./errors.js";
import { readPrivate, writePrivate } from "./swarm-files.js";

export interface PeeringPeer {
  ID: string;
  Addrs: string[];
}
export function memberPeers(
  self: string,
  profiles: ReadonlyMap<string, readonly string[]>,
  bootstrap: readonly string[],
): PeeringPeer[] {
  const desired: PeeringPeer[] = [];
  for (const [ID, profile] of profiles) {
    if (ID === self) continue;
    const suffix = `/p2p/${ID}`;
    // A nonempty member-published profile supersedes bootstrap hints for that ID;
    // otherwise a stale hint would survive an explicit address replacement.
    const addresses = profile.length
      ? profile
      : bootstrap.filter((addr) => addr.endsWith(suffix));
    const Addrs = [
      ...new Set(
        addresses.map((addr) => {
          if (!addr.endsWith(suffix))
            throw new HostError("Approved peer address binding changed.");
          return addr.slice(0, -suffix.length);
        }),
      ),
    ]
      .slice(0, 16)
      .sort();
    if (Addrs.length) desired.push({ ID, Addrs });
  }
  return desired.sort((a, b) => a.ID.localeCompare(b.ID));
}
type Rpc = (command: string, signal: AbortSignal) => Promise<Response>;
async function localRpc(rpc: Rpc, command: string, signal: AbortSignal) {
  const response = await rpc(command, signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw new HostError(
      `Owned Kubo peering reconciliation failed (HTTP ${response.status}); retry Swarm activation.`,
    );
  }
  return boundedText(response);
}
function peers(value: unknown): PeeringPeer[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value))
    throw new HostError("Invalid owned Kubo peering list.");
  return value
    .map((item: unknown) => {
      const { ID, Addrs } = object(item, "peering entry");
      if (
        typeof ID !== "string" ||
        !/^[A-Za-z0-9]{1,128}$/.test(ID) ||
        (Addrs !== null &&
          (!Array.isArray(Addrs) ||
            !Addrs.every((addr) => typeof addr === "string")))
      )
        throw new HostError("Invalid owned Kubo peering entry.");
      return { ID, Addrs: [...new Set(Addrs ?? [])].sort() };
    })
    .sort((a, b) => a.ID.localeCompare(b.ID));
}
export async function persistPeers(
  repo: string,
  desired: readonly PeeringPeer[],
  online?: Rpc,
) {
  const config = await readPrivate<Record<string, unknown>>(repo, "config");
  if (!config) throw new HostError("Missing protected Kubo configuration.");
  const peering = object(config.Peering ?? {}, "Kubo Peering configuration");
  if (JSON.stringify(peers(peering.Peers)) === JSON.stringify(desired)) return;
  if (online) {
    await localRpc(
      online,
      `config?arg=Peering.Peers&arg=${encodeURIComponent(JSON.stringify(desired))}&json=true`,
      AbortSignal.timeout(5_000),
    );
  } else {
    await writePrivate(repo, "config", {
      ...config,
      Peering: { ...peering, Peers: desired },
    });
  }
}
export async function reconcilePeers(
  rpc: Rpc,
  desired: readonly PeeringPeer[],
) {
  const signal = AbortSignal.timeout(10_000);
  const result = object(
    JSON.parse(await localRpc(rpc, "swarm/peering/ls", signal)) as unknown,
    "owned Kubo peering response",
  );
  if (!Object.hasOwn(result, "Peers"))
    throw new HostError("Invalid owned Kubo peering response.");
  const actual = peers(result.Peers);
  for (const { ID } of actual)
    if (!desired.some((peer) => peer.ID === ID))
      await localRpc(
        rpc,
        `swarm/peering/rm?arg=${encodeURIComponent(ID)}`,
        signal,
      );
  for (const { ID, Addrs } of desired) {
    if (
      JSON.stringify(actual.find((peer) => peer.ID === ID)?.Addrs) ===
      JSON.stringify(Addrs)
    )
      continue;
    await localRpc(
      rpc,
      `swarm/peering/add?${peerArguments(ID, Addrs)}`,
      signal,
    );
  }
}
export function peerArguments(id: string, addresses: readonly string[]) {
  return addresses
    .map((addr) => `arg=${encodeURIComponent(`${addr}/p2p/${id}`)}`)
    .join("&");
}
