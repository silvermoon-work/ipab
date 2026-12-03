import { test, expect } from "vitest";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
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
  "Kubo private pivot pure-Bootstrap connectivity and live hot-update without restart",
  {
    tags: ["release-e2e"],
    timeout: 300_000,
  },
  async () => {
    const base = await realpath(tmpdir());
    const root = await mkdtemp(join(base, "ipab-pivot-"));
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
    const putBlock = async (node: KuboNode, payload: Buffer<ArrayBuffer>) => {
      const form = new FormData();
      form.append("file", new Blob([payload]), "block");
      const put = await fetch(
        `${node.api}/api/v0/block/put?format=raw&mhtype=sha2-256`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${node.auth}` },
          body: form,
          signal: AbortSignal.timeout(15_000),
        },
      );
      expect(put.ok).toBe(true);
      const { Key } = (await put.json()) as { Key: string };
      await text(node, `routing/provide?arg=${Key}`, 30_000);
      return Key;
    };
    const asCandidate = (node: KuboNode) => ({
      ID: node.peerId,
      Addrs: node.addresses.map((address) => address.split("/p2p/")[0]!),
    });
    try {
      if (process.env.IPAB_TEST_KUBO_ARCHIVE)
        await kuboBinary(root, {
          archive: process.env.IPAB_TEST_KUBO_ARCHIVE,
        });
      const pivotA = await prepareNode(root, scopes[0]!, "loopback");
      nodes.push(pivotA);
      Object.assign(
        pivotA,
        await startNode(root, scopes[0]!, key, 1, "loopback", {
          self: pivotA.peerId,
          peers: [],
          pivot: true,
        }),
      );
      const candA = asCandidate(pivotA);

      const pivotB = await prepareNode(root, scopes[1]!, "loopback");
      nodes.push(pivotB);
      Object.assign(
        pivotB,
        await startNode(root, scopes[1]!, key, 1, "loopback", {
          self: pivotB.peerId,
          peers: [candA],
          pivot: true,
        }),
      );
      const candB = asCandidate(pivotB);
      expect(await probePeer(pivotB, pivotA.peerId, pivotA.addresses)).toBe(
        true,
      );

      const client = await prepareNode(root, scopes[2]!, "loopback");
      nodes.push(client);
      Object.assign(
        client,
        await startNode(root, scopes[2]!, key, 1, "loopback", {
          self: client.peerId,
          peers: [candA, candB],
        }),
      );
      expect(await probePeer(client, pivotA.peerId, pivotA.addresses)).toBe(
        true,
      );
      expect(await probePeer(client, pivotB.peerId, pivotB.addresses)).toBe(
        true,
      );

      for (const node of nodes) {
        const config = JSON.parse(
          await readFile(join(node.repo, "config"), "utf8"),
        ) as Record<string, unknown>;
        expect(config).toMatchObject({
          AutoConf: { Enabled: false },
          Peering: { Peers: [] },
          Routing: {
            Type: node === client ? "dhtclient" : "dhtserver",
            DelegatedRouters: [],
          },
          Swarm: {
            EnableHolePunching: false,
            RelayClient: { Enabled: false, StaticRelays: [] },
            RelayService: { Enabled: false },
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

      // Verify Pivot A <-> Pivot B and Client -> Pivot content transfer over pure Bootstrap.
      const payloadA = randomBytes(128);
      const cidA = await putBlock(pivotA, payloadA);
      const fromPivotB = await rpc(pivotB, `block/get?arg=${cidA}`, 30_000);
      expect(fromPivotB.ok).toBe(true);
      expect(new Uint8Array(await fromPivotB.arrayBuffer())).toEqual(
        new Uint8Array(payloadA),
      );
      const fromClientA = await rpc(client, `block/get?arg=${cidA}`, 30_000);
      expect(fromClientA.ok).toBe(true);
      expect(new Uint8Array(await fromClientA.arrayBuffer())).toEqual(
        new Uint8Array(payloadA),
      );

      const payloadB = randomBytes(128);
      const cidB = await putBlock(pivotB, payloadB);
      const fromClientB = await rpc(client, `block/get?arg=${cidB}`, 30_000);
      expect(fromClientB.ok).toBe(true);
      expect(new Uint8Array(await fromClientB.arrayBuffer())).toEqual(
        new Uint8Array(payloadB),
      );

      // Live Bootstrap hot-updates (cooldown removal, empty, recovery) keep Kubo PID unchanged.
      const pidBefore = client.pid;
      expect(pidBefore).toBeTypeOf("number");
      const persistedInitial = JSON.parse(
        await readFile(join(client.repo, "config"), "utf8"),
      ) as Record<string, unknown>;
      expect(
        topologyConfig(persistedInitial, false, [candA, candB], true),
      ).toEqual(persistedInitial);

      const afterCooldown = await startNode(
        root,
        scopes[2]!,
        key,
        1,
        "loopback",
        {
          self: client.peerId,
          peers: [candA],
        },
      );
      expect(afterCooldown.pid).toBe(pidBefore);
      expect(
        JSON.parse(await readFile(join(client.repo, "config"), "utf8")),
      ).toMatchObject({
        Bootstrap: [...pivotA.addresses].sort(),
      });
      const payloadDuringCooldown = randomBytes(128);
      const cidDuringCooldown = await putBlock(pivotA, payloadDuringCooldown);
      const fetchedDuringCooldown = await rpc(
        client,
        `block/get?arg=${cidDuringCooldown}`,
        30_000,
      );
      expect(fetchedDuringCooldown.ok).toBe(true);
      expect(new Uint8Array(await fetchedDuringCooldown.arrayBuffer())).toEqual(
        new Uint8Array(payloadDuringCooldown),
      );

      const afterEmpty = await startNode(root, scopes[2]!, key, 1, "loopback", {
        self: client.peerId,
        peers: [],
      });
      expect(afterEmpty.pid).toBe(pidBefore);
      expect(
        JSON.parse(await readFile(join(client.repo, "config"), "utf8")),
      ).toMatchObject({
        Bootstrap: [],
      });

      const afterRecovery = await startNode(
        root,
        scopes[2]!,
        key,
        1,
        "loopback",
        {
          self: client.peerId,
          peers: [candA, candB],
        },
      );
      expect(afterRecovery.pid).toBe(pidBefore);
      expect(
        JSON.parse(await readFile(join(client.repo, "config"), "utf8")),
      ).toMatchObject({
        Bootstrap: [...pivotA.addresses, ...pivotB.addresses].sort(),
      });

      // Static role change triggers a controlled restart (new PID) and preserves connectivity.
      Object.assign(
        client,
        await startNode(root, scopes[2]!, key, 1, "loopback", {
          self: client.peerId,
          peers: [candA, candB],
          pivot: true,
        }),
      );
      expect(client.pid).not.toBe(pidBefore);
      expect(client.api).toBe(afterRecovery.api);
      expect(client.repo).toBe(afterRecovery.repo);
      expect(
        JSON.parse(await readFile(join(client.repo, "config"), "utf8")),
      ).toMatchObject({
        Routing: { Type: "dhtserver" },
      });
      const afterRestart = randomBytes(128);
      const freshCid = await putBlock(pivotA, afterRestart);
      const restarted = await rpc(client, `block/get?arg=${freshCid}`, 30_000);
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
        retryDelay: 200,
      });
    }
  },
);
