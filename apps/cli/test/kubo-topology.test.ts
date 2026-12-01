import { describe, expect, it } from "vitest";
import { PivotCandidates, topologyConfig } from "../src/kubo-topology.js";
import { parseValue, effectiveConfig } from "../src/config.js";
import { parse, help } from "../src/cli.js";

describe("private pivot topology", { tags: ["unit"] }, () => {
  it("migrates stale public routing and all-member peering without changing identity or listeners", () => {
    const config = {
      Identity: { PeerID: "owned", PrivKey: "keep" },
      Addresses: { API: "/ip4/127.0.0.1/tcp/5001" },
      Bootstrap: ["public"],
      Peering: { Peers: [{ ID: "ordinary", Addrs: [] }] },
      Swarm: { DisableNatPortMap: true, RelayService: {} },
      Routing: { Type: "none", Routers: { public: {} } },
    };
    const peers = [{ ID: "pivot", Addrs: ["/ip4/8.8.8.8/tcp/4001"] }];
    const ordinary = topologyConfig(config, false, peers, false);
    expect(ordinary).toMatchObject({
      Identity: config.Identity,
      Addresses: config.Addresses,
      Bootstrap: ["/ip4/8.8.8.8/tcp/4001/p2p/pivot"],
      Peering: { Peers: [] },
      Routing: { Type: "dhtclient", DelegatedRouters: [] },
      Internal: { Libp2pForceReachability: "private" },
      Swarm: {
        RelayClient: { StaticRelays: ["/ip4/8.8.8.8/tcp/4001/p2p/pivot"] },
        RelayService: { Enabled: false },
        EnableHolePunching: true,
      },
    });
    expect(ordinary.Routing).not.toHaveProperty("Routers");
    const pivot = topologyConfig(ordinary, true, [], true);
    expect(pivot).toMatchObject({
      Bootstrap: [],
      Routing: { Type: "dhtserver", LoopbackAddressesOnLanDHT: true },
      Internal: { Libp2pForceReachability: "public" },
      Swarm: { RelayService: { Enabled: true } },
    });
    expect(topologyConfig(pivot, true, [], true)).toEqual(pivot);
  });

  it("cools down by PeerID, retries identical addresses and resets changed addresses without reviving removed peers", () => {
    const candidates = new PivotCandidates();
    const profiles = new Map([["pivot", ["old", "old"]]]);
    candidates.reconcile(profiles);
    candidates.result("pivot", false, 0, 0.5);
    candidates.result("pivot", false, 0, 0.5);
    expect(candidates.active(0).size).toBe(1);
    candidates.result("pivot", false, 0, 0.5);
    expect(candidates.active(59_999).size).toBe(0);
    candidates.reconcile(profiles);
    expect(candidates.active(60_000).size).toBe(1);
    candidates.result("pivot", false, 60_000, 0.5);
    expect(candidates.active(60_001).size).toBe(0);
    candidates.reconcile(new Map([["pivot", ["new"]]]));
    expect(candidates.active(60_001).get("pivot")).toEqual(["new"]);
    candidates.result("pivot", true);
    candidates.reconcile(new Map());
    expect(candidates.known("pivot")).toBeUndefined();
    expect(candidates.active().size).toBe(0);
  });

  it("makes pivot opt-in and exposes foreground daemon help and selection", () => {
    expect(parseValue("swarm.pivot", "true", true)).toBe(true);
    expect(parseValue("swarm.pivot", "default", true)).toBe(false);
    expect(() => parseValue("swarm.pivot", "yes", true)).toThrow(
      "true or false",
    );
    expect(
      effectiveConfig({}, { json: false }, { IPAB_SWARM_PIVOT: "true" }).find(
        (item) => item.key === "swarm.pivot",
      ),
    ).toMatchObject({ value: true, source: "env" });
    expect(parse(["daemon", "--swarm", "work"])).toMatchObject({
      path: "daemon",
      flags: { swarm: "work" },
    });
    expect(parse(["daemon", "--help"]).help).toBe(true);
    expect(help("daemon")).toContain("foreground");
    expect(() => parse(["daemon", "extra"])).toThrow("Invalid arguments");
  });
});
