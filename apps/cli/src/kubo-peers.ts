import { networkInterfaces } from "node:os";
import { HostError } from "./errors.js";

type Interfaces = Record<
  string,
  readonly { address: string; family: string; internal: boolean }[] | undefined
>;
export function advertisedIps(
  listen: "lan" | "loopback",
  interfaces: Interfaces = networkInterfaces(),
): string[] {
  if (listen === "loopback") return ["127.0.0.1"];
  const ips = new Set<string>();
  for (const [name, items] of Object.entries(interfaces)) {
    if (
      /^(?:docker\d+|br-[a-f0-9]+|veth[\da-f]+|cni\d+|podman\d+|virbr\d+|vEthernet \((?:WSL|DockerNAT|Default Switch)\b.*\))$/i.test(
        name,
      )
    )
      continue;
    for (const item of items ?? [])
      if (
        !item.internal &&
        item.family === "IPv4" &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
          item.address,
        )
      )
        ips.add(item.address);
  }
  return [...ips].slice(0, 16);
}

export class BlockUnavailable extends HostError {}

export async function readWithPeers(
  groups: ReadonlyMap<string, readonly string[]>,
  read: (signal: AbortSignal, offline: boolean) => Promise<Uint8Array>,
  connected: (signal: AbortSignal) => Promise<Set<string>>,
  connect: (
    id: string,
    addresses: readonly string[],
    signal: AbortSignal,
  ) => Promise<void>,
  claimFallback: () => boolean,
  parent?: AbortSignal,
  diagnostic?: (line: string) => void,
  detailed = false,
) {
  parent?.throwIfAborted();
  const lifetime = new AbortController();
  const signal = parent
    ? AbortSignal.any([parent, lifetime.signal])
    : lifetime.signal;
  const deadline = setTimeout(() => {
    lifetime.abort(
      new BlockUnavailable("Swarm block unavailable: read timed out."),
    );
  }, 30_000);
  const progress = { connections: 0, finished: false };
  let wake: (() => void) | undefined;
  let dialing: Promise<void> | undefined;
  const supplement = async () => {
    try {
      if (!claimFallback()) return;
      const live = await connected(signal);
      await Promise.allSettled(
        [...groups]
          .filter(([id]) => !live.has(id))
          .map(async ([id, addresses]) => {
            try {
              // Kubo groups these addresses into one AddrInfo and races known routes
              // for this peer. Different providers must not wait on one another.
              await connect(id, addresses, signal);
              if (!signal.aborted) {
                progress.connections++;
                wake?.();
              }
            } catch (cause) {
              if (detailed && !signal.aborted)
                diagnostic?.(
                  `Swarm supplemental dial ${id} (${addresses.join(", ")}): ${cause instanceof HostError ? cause.message : "network unavailable"}`,
                );
            }
          }),
      );
    } catch (cause) {
      // The fallback is optional. A failed local RPC does not cancel Bitswap.
      if (detailed && !signal.aborted)
        diagnostic?.(
          `Swarm supplemental dialing unavailable: ${cause instanceof HostError ? cause.message : "local RPC unavailable"}`,
        );
    } finally {
      progress.finished = true;
      wake?.();
    }
  };
  const start = () => {
    dialing ??= supplement().catch((cause: unknown) => {
      lifetime.abort(cause);
    });
  };
  let grace: NodeJS.Timeout | undefined;
  try {
    if (groups.size) {
      try {
        return await read(signal, true);
      } catch (cause) {
        if (!(cause instanceof BlockUnavailable)) throw cause;
      }
      signal.throwIfAborted();
      // Only after a confirmed offline miss: allow an already-connected
      // provider to answer before spending this source's one supplemental dial.
      grace = setTimeout(start, 50);
    }
    for (;;) {
      signal.throwIfAborted();
      const seen = progress.connections;
      try {
        return await read(signal, false);
      } catch (cause) {
        signal.throwIfAborted();
        if (!(cause instanceof BlockUnavailable) || !groups.size) throw cause;
        start();
        if (progress.connections === seen && !progress.finished)
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        if (progress.connections === seen) throw cause;
      }
    }
  } catch (cause) {
    if (groups.size && !parent?.aborted)
      diagnostic?.(
        `Swarm block read failed; ${progress.connections}/${groups.size} candidate peers connected during this read. Check LAN/VPN reachability and content availability.`,
      );
    signal.throwIfAborted();
    throw cause;
  } finally {
    clearTimeout(grace);
    clearTimeout(deadline);
    lifetime.abort();
    await dialing;
  }
}
