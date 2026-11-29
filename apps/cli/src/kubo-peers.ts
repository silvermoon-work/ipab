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

/** Give an existing connection or local Kubo block the first opportunity.
 * A pending Bitswap request can use new peers; if it returned a miss already,
 * try again after each new connection, not just the first one.
 */
export async function readWithPeers(
  groups: ReadonlyMap<string, readonly string[]>,
  read: (signal: AbortSignal) => Promise<Uint8Array>,
  connect: (address: string, signal: AbortSignal) => Promise<void>,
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
  const start = () => {
    dialing ??= Promise.all(
      [...groups.values()].map(async (addresses) => {
        const peer = new AbortController();
        const attempt = AbortSignal.any([signal, peer.signal]);
        await Promise.all(
          addresses.map(async (address) => {
            try {
              await connect(address, attempt);
              if (attempt.aborted) return;
              peer.abort();
              progress.connections++;
              wake?.();
            } catch (cause) {
              if (detailed && !attempt.aborted)
                try {
                  diagnostic?.(
                    `Swarm dial ${address}: ${cause instanceof HostError ? cause.message : "network unavailable"}`,
                  );
                } catch (error) {
                  lifetime.abort(error);
                }
            }
          }),
        );
      }),
    ).then(() => {
      progress.finished = true;
      wake?.();
    });
  };
  const grace = groups.size ? setTimeout(start, 50) : undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      const seen = progress.connections;
      try {
        return await read(signal);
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
