import { describe, expect, it, vi } from "vitest";
import {
  PivotCandidates,
  bootstrapAddresses,
  topologyConfig,
  withoutBootstrap,
} from "../src/kubo-topology.js";
import { parseValue, effectiveConfig } from "../src/config.js";
import { parse, help } from "../src/cli.js";
import {
  snapshotFreshness,
  pivotLocalStatus,
  observationMaxAge,
  type NetworkingSnapshot,
  type LocalObservations,
} from "../src/swarm-observations.js";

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
      Internal: {
        Libp2pForceReachability: "private",
        NonPublicAddrPublishing: true,
      },
      Experimental: { Libp2pStreamMounting: true },
      Swarm: {
        RelayClient: { Enabled: false, StaticRelays: [] },
        RelayService: { Enabled: false },
        EnableHolePunching: false,
      },
    });
    expect(ordinary.Routing).not.toHaveProperty("Routers");
    const pivot = topologyConfig(ordinary, true, [], true);
    expect(pivot).toMatchObject({
      Bootstrap: [],
      Peering: { Peers: [] },
      Routing: { Type: "dhtserver", LoopbackAddressesOnLanDHT: true },
      Internal: {
        Libp2pForceReachability: "public",
        NonPublicAddrPublishing: true,
      },
      Experimental: { Libp2pStreamMounting: true },
      Swarm: {
        RelayClient: { Enabled: false, StaticRelays: [] },
        RelayService: { Enabled: false },
        EnableHolePunching: false,
      },
    });
    expect(topologyConfig(pivot, true, [], true)).toEqual(pivot);
    expect(topologyConfig(pivot, true, peers, true)).toMatchObject({
      Peering: { Peers: [] },
      Bootstrap: ["/ip4/8.8.8.8/tcp/4001/p2p/pivot"],
      Swarm: {
        RelayClient: { Enabled: false, StaticRelays: [] },
        RelayService: { Enabled: false },
      },
    });
  });

  it("normalizes bootstrap addresses and strips Bootstrap without mutating input", () => {
    expect(
      bootstrapAddresses([
        {
          ID: "peerB",
          Addrs: ["/ip4/10.0.0.2/tcp/4001", "/ip4/10.0.0.2/tcp/4001"],
        },
        {
          ID: "peerA",
          Addrs: ["/ip4/10.0.0.1/tcp/4002", "/ip4/10.0.0.1/tcp/4001"],
        },
      ]),
    ).toEqual([
      "/ip4/10.0.0.1/tcp/4001/p2p/peerA",
      "/ip4/10.0.0.1/tcp/4002/p2p/peerA",
      "/ip4/10.0.0.2/tcp/4001/p2p/peerB",
    ]);
    const original: Record<string, unknown> = {
      Bootstrap: ["/ip4/10.0.0.1/tcp/4001/p2p/peerA"],
      Routing: { Type: "dhtclient" },
    };
    const stripped = withoutBootstrap(original);
    expect(stripped).toEqual({ Routing: { Type: "dhtclient" } });
    expect(original.Bootstrap).toEqual(["/ip4/10.0.0.1/tcp/4001/p2p/peerA"]);
  });

  it("cools down by PeerID, retries identical addresses and resets changed addresses without reviving removed peers", () => {
    const candidates = new PivotCandidates();
    const profiles = new Map([["pivot", ["old", "old"]]]);
    candidates.reconcile(profiles);
    expect(candidates.observations().get("pivot")).toMatchObject({
      probe: "unknown",
      probedAt: null,
      failures: 0,
    });
    candidates.result("pivot", false, 0, 0.5);
    candidates.result("pivot", false, 0, 0.5);
    expect(candidates.active(0).size).toBe(1);
    candidates.result("pivot", false, 0, 0.5);
    expect(candidates.active(59_999).size).toBe(0);
    expect(candidates.observations().get("pivot")).toMatchObject({
      probe: "failure",
      probedAt: 0,
      failures: 3,
      retryAt: 60_000,
    });
    candidates.reconcile(profiles);
    expect(candidates.active(60_000).size).toBe(1);
    candidates.result("pivot", false, 60_000, 0.5);
    expect(candidates.active(60_001).size).toBe(0);
    candidates.reconcile(new Map([["pivot", ["new"]]]));
    expect(candidates.active(60_001).get("pivot")).toEqual(["new"]);
    candidates.result("pivot", true);
    expect(candidates.observations().get("pivot")).toMatchObject({
      probe: "success",
      failures: 0,
      retryAt: 0,
    });
    candidates.reconcile(new Map());
    expect(candidates.known("pivot")).toBeUndefined();
    expect(candidates.active().size).toBe(0);
  });

  it.each([0, 0.123456789, 0.5, 0.999999999])(
    "keeps jittered cooldown deadlines integral and retries at the deadline (%s)",
    (random) => {
      const candidates = new PivotCandidates();
      candidates.reconcile(new Map([["pivot", ["address"]]]));
      for (let failure = 0; failure < 3; failure++)
        candidates.result("pivot", false, 1_000, random);
      const deadline = candidates.observations().get("pivot")!.retryAt;
      expect(Number.isSafeInteger(deadline)).toBe(true);
      expect(deadline).toBeGreaterThanOrEqual(49_000);
      expect(deadline).toBeLessThanOrEqual(73_000);
      expect(candidates.active(deadline - 1).has("pivot")).toBe(false);
      expect(candidates.active(deadline).has("pivot")).toBe(true);
    },
  );

  it("keeps declaration, applied selection, probes and cooldown distinct and refuses stale observations", () => {
    const now = Date.now();
    const snapshot: NetworkingSnapshot = {
      v: 1,
      binding: "a".repeat(64),
      pid: process.pid,
      running: true,
      updatedAt: now,
      verifiedAt: now,
      error: null,
      topology: "b".repeat(64),
      pivots: [
        {
          peerId: "pivot",
          addresses: ["address"],
          selected: true,
          failures: 0,
          retryAt: 0,
          probe: "unknown",
          probedAt: null,
          error: null,
        },
      ],
    };
    const local: LocalObservations = {
      status: "current",
      updatedAt: null,
      verifiedAt: null,
      error: null,
      snapshot,
    };
    const status = (pivot = true, self = false) =>
      pivotLocalStatus(pivot, self, ["address"], "pivot", local, now);
    expect(snapshotFreshness(snapshot, snapshot.binding, now)).toBeNull();
    expect(status()).toBe("selected");
    snapshot.pivots[0]!.selected = false;
    expect(status()).toBe("candidate");
    snapshot.pivots[0]!.retryAt = now + 60_000;
    expect(status()).toBe("cooldown");
    expect(status(false)).toBeNull();
    expect(status(true, true)).toBe("self");
    expect(
      pivotLocalStatus(true, false, ["changed"], "pivot", local, now),
    ).toBe("unknown");
    local.status = "stale";
    expect(status()).toBe("unknown");
    expect(snapshotFreshness(snapshot, "changed", now)).toContain(
      "binding changed",
    );
    expect(
      snapshotFreshness(
        snapshot,
        snapshot.binding,
        now + observationMaxAge + 1,
      ),
    ).toContain("stale");
    snapshot.error = "Control plane unavailable";
    expect(snapshotFreshness(snapshot, snapshot.binding, now)).toBe(
      snapshot.error,
    );
    snapshot.running = false;
    expect(snapshotFreshness(snapshot, snapshot.binding, now)).toContain(
      "stopped",
    );
    snapshot.running = true;
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not running"), { code: "ESRCH" });
    });
    try {
      expect(snapshotFreshness(snapshot, snapshot.binding, now)).toContain(
        "not running",
      );
    } finally {
      kill.mockRestore();
    }
  });

  it("does not treat an unverified, future-dated or inaccessible daemon as current", () => {
    const now = Date.now();
    const snapshot: NetworkingSnapshot = {
      v: 1,
      binding: "a".repeat(64),
      pid: process.pid,
      running: true,
      updatedAt: now,
      verifiedAt: now,
      error: null,
      topology: null,
      pivots: [],
    };
    for (const change of [
      { updatedAt: now + 1 },
      { verifiedAt: null },
      { verifiedAt: now + 1 },
      { verifiedAt: now - 180_001 },
    ]) {
      expect(
        snapshotFreshness({ ...snapshot, ...change }, snapshot.binding, now),
      ).toBe("Daemon observations are stale.");
    }
    expect(
      snapshotFreshness(
        { ...snapshot, verifiedAt: now - 180_000 },
        snapshot.binding,
        now,
      ),
    ).toBeNull();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("Access denied"), { code: "EPERM" });
    });
    try {
      expect(snapshotFreshness(snapshot, snapshot.binding, now)).toBe(
        "Daemon liveness could not be verified.",
      );
    } finally {
      kill.mockRestore();
    }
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
    expect(parse(["daemon"])).toMatchObject({
      path: "daemon",
    });
    expect(() => parse(["daemon", "--swarm", "work"])).toThrow(
      "does not accept --swarm",
    );
    expect(() => parse(["--swarm", "work", "daemon"])).toThrow(
      "does not accept --swarm",
    );
    expect(parse(["daemon", "--help"]).help).toBe(true);
    expect(help("daemon")).toContain("foreground");
    expect(parse(["swarm", "members", "--local"]).options.local).toBe(true);
    expect(help("swarm members")).toContain(
      "no HOME identity access, node activation or probes",
    );
    expect(() => parse(["daemon", "extra"])).toThrow("Invalid arguments");
  });

  it.each([
    ["get", "ipab:///notes/hello"],
    ["open", "ipab:///notes/hello"],
    ["search", "hello"],
    ["templates", "list"],
    ["templates", "show", "node"],
    ["templates", "render", "node", "app"],
    ["skills", "list"],
    ["skills", "sync", "ipab"],
    ["pin", "ipab:///notes/hello"],
    ["swarm", "members"],
    ["swarm", "status"],
  ])("accepts refresh names and compatibility aliases on %j", (...command) => {
    for (const flag of ["refresh", "no-refresh", "force", "no-force"]) {
      expect(parse([...command, `--${flag}`]).options[flag]).toBe(true);
    }
    for (const positive of ["refresh", "force"])
      for (const negative of ["no-refresh", "no-force"])
        expect(() =>
          parse([...command, `--${positive}`, `--${negative}`]),
        ).toThrow("mutually exclusive");
    expect(
      help(
        command
          .slice(
            0,
            command[0] === "swarm" ||
              command[0] === "templates" ||
              command[0] === "skills"
              ? 2
              : 1,
          )
          .join(" "),
      ),
    ).toContain("--refresh");
  });

  it("preserves every refresh spelling in the opaque exec tail", () => {
    for (const flag of ["--refresh", "--no-refresh", "--force", "--no-force"]) {
      const parsed = parse([
        "exec",
        flag,
        "APP",
        "--refresh",
        "--no-force",
        "--help",
      ]);
      expect(parsed.options[flag.slice(2)]).toBe(true);
      expect(parsed.positional).toEqual([
        "APP",
        "--refresh",
        "--no-force",
        "--help",
      ]);
      expect(parsed.help).toBe(false);
    }
    for (const positive of ["--refresh", "--force"])
      for (const negative of ["--no-refresh", "--no-force"])
        expect(() => parse(["exec", positive, negative, "APP"])).toThrow(
          "mutually exclusive",
        );
  });
});
