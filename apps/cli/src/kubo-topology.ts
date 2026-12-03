import { object } from "./errors.js";
import type { PeeringPeer } from "./kubo-peering.js";

export function bootstrapAddresses(peers: readonly PeeringPeer[]): string[] {
  return [
    ...new Set(
      peers.flatMap(({ ID, Addrs }) =>
        Addrs.map((address) => `${address}/p2p/${ID}`),
      ),
    ),
  ].sort();
}

export function withoutBootstrap(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const rest = { ...config };
  delete rest.Bootstrap;
  return rest;
}

export function topologyConfig(
  config: Record<string, unknown>,
  pivot: boolean,
  peers: readonly PeeringPeer[],
  loopback: boolean,
): Record<string, unknown> {
  const swarm = object(config.Swarm, "Kubo Swarm configuration");
  return {
    ...config,
    Bootstrap: bootstrapAddresses(peers),
    Peering: { Peers: [] },
    AutoConf: { Enabled: false },
    AutoTLS: { Enabled: false },
    AutoNAT: { ServiceMode: "disabled" },
    Ipns: {
      ...object(config.Ipns ?? {}, "Kubo IPNS configuration"),
      DelegatedPublishers: [],
    },
    Routing: {
      Type: pivot ? "dhtserver" : "dhtclient",
      DelegatedRouters: [],
      LoopbackAddressesOnLanDHT: loopback,
    },
    Internal: {
      ...object(config.Internal ?? {}, "Kubo Internal configuration"),
      // Private swarms cannot use public AutoNAT; keep static role declaration.
      Libp2pForceReachability: pivot ? "public" : "private",
      NonPublicAddrPublishing: true,
    },
    Experimental: {
      ...object(config.Experimental ?? {}, "Kubo Experimental configuration"),
      Libp2pStreamMounting: true,
    },
    Discovery: { MDNS: { Enabled: false } },
    Swarm: {
      ...swarm,
      EnableHolePunching: false,
      RelayClient: {
        Enabled: false,
        StaticRelays: [],
      },
      RelayService: {
        ...object(swarm.RelayService ?? {}, "Kubo relay service"),
        Enabled: false,
      },
    },
  };
}

export interface PivotCandidate {
  addresses: string[];
  failures: number;
  retryAt: number;
  probe: "success" | "failure" | "unknown";
  probedAt: number | null;
  error: string | null;
}

export class PivotCandidates {
  private readonly candidates = new Map<string, PivotCandidate>();

  reconcile(profiles: ReadonlyMap<string, readonly string[]>) {
    for (const id of this.candidates.keys())
      if (!profiles.has(id)) this.candidates.delete(id);
    for (const [id, values] of profiles) {
      const addresses = [...new Set(values)].sort();
      const current = this.candidates.get(id);
      if (JSON.stringify(current?.addresses) !== JSON.stringify(addresses))
        this.candidates.set(id, {
          addresses,
          failures: 0,
          retryAt: 0,
          probe: "unknown",
          probedAt: null,
          error: null,
        });
    }
  }

  known(id: string): readonly string[] | undefined {
    return this.candidates.get(id)?.addresses;
  }

  observations(): Map<string, PivotCandidate> {
    return new Map(
      [...this.candidates].map(([id, value]) => [
        id,
        { ...value, addresses: [...value.addresses] },
      ]),
    );
  }

  active(now = Date.now()): Map<string, readonly string[]> {
    return new Map(
      [...this.candidates]
        .filter(([, value]) => value.addresses.length && value.retryAt <= now)
        .map(([id, value]) => [id, value.addresses]),
    );
  }

  result(
    id: string,
    healthy: boolean,
    now = Date.now(),
    random = Math.random(),
    error: string | null = null,
  ) {
    const candidate = this.candidates.get(id);
    if (!candidate) return;
    candidate.probe = healthy ? "success" : "failure";
    candidate.probedAt = now;
    candidate.error = error;
    if (healthy) {
      candidate.failures = 0;
      candidate.retryAt = 0;
    } else {
      candidate.failures++;
      if (candidate.failures >= 3)
        candidate.retryAt =
          now +
          Math.ceil(
            Math.min(
              900_000,
              60_000 * 2 ** Math.min(candidate.failures - 3, 4),
            ) *
              (0.8 + random * 0.4),
          );
    }
  }
}
