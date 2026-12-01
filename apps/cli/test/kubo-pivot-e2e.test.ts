import { test, expect } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { secureNew } from "../src/identity.js";
import { topologyConfig } from "../src/kubo-topology.js";
import { kuboBinary } from "../src/kubo-install.js";
import {
  startNode,
  prepareNode,
  stopNode,
  probePeer,
  type KuboNode,
} from "../src/kubo.js";

test(
  "Kubo private pivot DHT, sparse content discovery and limited relay boundary",
  {
    tags: ["release-e2e"],
    timeout: 300_000,
  },
  async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(join(base, "pivot-"));
    await secureNew(root, true);
    const scopes = [1, 2, 3].map((n) => n.toString().repeat(64));
    const key = randomBytes(32).toString("hex");
    const nodes: KuboNode[] = [];
    const rpc = async (node: KuboNode, command: string, timeout = 15_000) => {
      try {
        return await fetch(`${node.api}/api/v0/${command}`, {
          method: "POST",
          headers: { authorization: `Bearer ${node.auth}` },
          signal: AbortSignal.timeout(timeout),
        });
      } catch (cause) {
        throw new Error(`Owned test RPC failed: ${command}`, { cause });
      }
    };
    const text = async (node: KuboNode, command: string, timeout?: number) => {
      const response = await rpc(node, command, timeout);
      const body = await response.text();
      if (!response.ok) throw new Error(`${command}: ${body}`);
      return body;
    };
    try {
      if (process.env.IPAB_TEST_KUBO_ARCHIVE)
        await kuboBinary(root, {
          archive: process.env.IPAB_TEST_KUBO_ARCHIVE,
        });
      const pivot = await prepareNode(root, scopes[0]!, "loopback");
      nodes.push(pivot);
      Object.assign(
        pivot,
        await startNode(root, scopes[0]!, key, 1, "loopback", {
          self: pivot.peerId,
          peers: [],
          pivot: true,
        }),
      );
      const candidates = [
        {
          ID: pivot.peerId,
          Addrs: pivot.addresses.map((address) => address.split("/p2p/")[0]!),
        },
      ];
      for (const scope of scopes.slice(1)) {
        const node = await prepareNode(root, scope, "loopback");
        nodes.push(node);
        // Distinct loopback aliases let us gate client-to-client direct dials
        // without blocking either client's shared relay connection.
        const ip = `127.0.0.${nodes.length}`;
        const config = JSON.parse(
          await readFile(join(node.repo, "config"), "utf8"),
        ) as { Addresses: { Swarm: string[] } };
        config.Addresses.Swarm = config.Addresses.Swarm.map((address) =>
          address.replace("127.0.0.1", ip),
        );
        await writeFile(join(node.repo, "config"), JSON.stringify(config));
        Object.assign(
          node,
          await startNode(root, scope, key, 1, "loopback", {
            self: node.peerId,
            peers: candidates,
          }),
        );
        node.addresses = node.addresses.map((address) =>
          address.replace("127.0.0.1", ip),
        );
        expect(await probePeer(node, pivot.peerId, pivot.addresses)).toBe(true);
      }
      const [, a, b] = nodes as [KuboNode, KuboNode, KuboNode];
      for (const node of nodes) {
        const config = JSON.parse(
          await readFile(join(node.repo, "config"), "utf8"),
        ) as Record<string, unknown>;
        expect(config).toMatchObject({
          AutoConf: { Enabled: false },
          Peering: { Peers: [] },
          Routing: {
            Type: node === pivot ? "dhtserver" : "dhtclient",
            DelegatedRouters: [],
          },
        });
        expect(await readFile(join(node.repo, "swarm.key"), "utf8")).toContain(
          key,
        );
        const unauthorized = await fetch(`${node.api}/api/v0/id`, {
          method: "POST",
        });
        expect(unauthorized.status).toBe(403);
        await unauthorized.body?.cancel();
      }
      // Both clients know only the pivot at startup. Resolve the other client
      // through private DHT before making a direct content connection.
      let found = "";
      for (let i = 0; i < 30; i++) {
        try {
          found = await text(a, `routing/findpeer?arg=${b.peerId}`, 5_000);
          if (found.includes(b.peerId)) break;
        } catch {
          await delay(500);
        }
      }
      expect(found).toContain(b.peerId);
      const payload = randomBytes(128);
      const form = new FormData();
      form.append("file", new Blob([payload]), "block");
      const put = await fetch(
        `${b.api}/api/v0/block/put?format=raw&mhtype=sha2-256`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${b.auth}` },
          body: form,
        },
      );
      expect(put.ok).toBe(true);
      const { Key: cid } = (await put.json()) as { Key: string };
      await text(b, `routing/provide?arg=${cid}`, 30_000);
      const fetched = await rpc(a, `block/get?arg=${cid}`, 30_000);
      expect(fetched.ok).toBe(true);
      expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(
        new Uint8Array(payload),
      );

      // libp2p suppresses nonpublic relay advertisements. An explicit circuit
      // dial still verifies that the private pivot accepted a real reservation.
      const relayAddress = `${pivot.addresses[0]!}/p2p-circuit/p2p/${b.peerId}`;
      // Keep established pivot connections, but reject all new loopback direct
      // connections. This also prevents DCUtR from disguising a relay-only test.
      await text(a, "swarm/filters/add?arg=%2Fip4%2F127.0.0.3%2Fipcidr%2F32");
      await text(b, "swarm/filters/add?arg=%2Fip4%2F127.0.0.2%2Fipcidr%2F32");
      await text(
        a,
        `swarm/disconnect?arg=${encodeURIComponent(`/p2p/${b.peerId}`)}`,
      );
      await text(a, `swarm/connect?arg=${encodeURIComponent(relayAddress)}`);
      const connections = await text(a, "swarm/peers?verbose=true");
      const peerConnections = JSON.parse(connections) as {
        Peers: { Peer: string; Addr: string }[];
      };
      expect(
        peerConnections.Peers.filter((peer) => peer.Peer === b.peerId),
      ).toHaveLength(1);
      expect(
        peerConnections.Peers.find((peer) => peer.Peer === b.peerId)?.Addr,
      ).toContain("p2p-circuit");
      const second = new FormData();
      const relayPayload = randomBytes(128);
      second.append("file", new Blob([relayPayload]), "relay-only");
      const added = await fetch(
        `${b.api}/api/v0/block/put?format=raw&mhtype=sha2-256`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${b.auth}` },
          body: second,
        },
      );
      expect(added.ok).toBe(true);
      const relayBlock = (await added.json()) as { Key: string };
      await text(b, `routing/provide?arg=${relayBlock.Key}`, 30_000);
      // Stock Kubo/Boxo does not opt Bitswap streams into limited connections.
      // Preserve this explicit boundary until a supported upstream fix exists.
      await expect(
        rpc(a, `block/get?arg=${relayBlock.Key}`, 5_000),
      ).rejects.toMatchObject({ cause: { name: "TimeoutError" } });
      await text(a, "swarm/filters/rm?arg=%2Fip4%2F127.0.0.3%2Fipcidr%2F32");
      await text(b, "swarm/filters/rm?arg=%2Fip4%2F127.0.0.2%2Fipcidr%2F32");
      // PeerID-only disconnect rejects Limited connectedness in Kubo 0.43.2,
      // returning HTTP 200 with a failure string. Close the exact circuit.
      expect(
        await text(
          a,
          `swarm/disconnect?arg=${encodeURIComponent(relayAddress)}`,
        ),
      ).not.toContain("failure");
      await text(a, `swarm/connect?arg=${encodeURIComponent(b.addresses[0]!)}`);
      const direct = JSON.parse(await text(a, "swarm/peers")) as {
        Peers: { Peer: string; Addr: string }[];
      };
      expect(
        direct.Peers.filter((peer) => peer.Peer === b.peerId).map(
          (peer) => peer.Addr,
        ),
      ).toEqual([b.addresses[0]!.split("/p2p/")[0]]);
      const recovered = await rpc(a, `block/get?arg=${relayBlock.Key}`, 15_000);
      expect(recovered.ok).toBe(true);
      expect(new Uint8Array(await recovered.arrayBuffer())).toEqual(
        new Uint8Array(relayPayload),
      );

      const persisted = JSON.parse(
        await readFile(join(a.repo, "config"), "utf8"),
      ) as Record<string, unknown>;
      expect(topologyConfig(persisted, false, candidates, true)).toEqual(
        persisted,
      );
      const running = await startNode(root, scopes[1]!, key, 1, "loopback", {
        self: a.peerId,
        peers: candidates,
      });
      expect(running.pid).toBe(a.pid);
      const previousPid = a.pid;
      await stopNode(a);
      Object.assign(
        a,
        await startNode(root, scopes[1]!, key, 1, "loopback", {
          self: a.peerId,
          peers: candidates,
        }),
      );
      expect(a.pid).not.toBe(previousPid);
      expect(a.api).toBe(running.api);
      expect(a.repo).toBe(running.repo);
      const afterRestart = randomBytes(128);
      const fresh = new FormData();
      fresh.append("file", new Blob([afterRestart]), "after-restart");
      const stored = await fetch(
        `${b.api}/api/v0/block/put?format=raw&mhtype=sha2-256`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${b.auth}` },
          body: fresh,
          signal: AbortSignal.timeout(15_000),
        },
      );
      expect(stored.ok).toBe(true);
      const freshBlock = (await stored.json()) as { Key: string };
      await text(b, `routing/provide?arg=${freshBlock.Key}`, 30_000);
      const restarted = await rpc(a, `block/get?arg=${freshBlock.Key}`, 30_000);
      expect(restarted.ok).toBe(true);
      expect(new Uint8Array(await restarted.arrayBuffer())).toEqual(
        new Uint8Array(afterRestart),
      );
    } finally {
      await Promise.all(nodes.map((node) => stopNode(node)));
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  },
);
