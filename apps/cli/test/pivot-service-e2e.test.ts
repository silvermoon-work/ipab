import { expect, test } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import { pinPublication } from "../src/pivot-service.js";
import {
  frozenPublicationClosure,
  jsonBundle,
  readSnapshot,
  typedJson,
} from "../src/swarm.js";
import { swarmStateType } from "../src/swarm-meta.js";
import {
  prepareNode,
  startNode,
  stopNode,
  kuboSource,
  type KuboNode,
} from "../src/kubo.js";
import { secureNew } from "../src/identity.js";
import { kuboBinary } from "../src/kubo-install.js";

test(
  "Pivot backbone replicates published payloads after publisher shutdown and serves a fresh reader after restart and GC",
  {
    tags: ["release-e2e"],
    timeout: 240_000,
  },
  async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(join(base, "pivot-pin-"));
    await secureNew(root, true);
    const nodes: KuboNode[] = [];
    const stores: IpfsStore[] = [];
    const scopes = ["a", "b", "c", "d"].map((letter) => letter.repeat(64));
    const key = randomBytes(32).toString("hex");
    const url = "https://scope.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
    const controller = new AbortController();
    try {
      if (process.env.IPAB_TEST_KUBO_ARCHIVE)
        await kuboBinary(root, { archive: process.env.IPAB_TEST_KUBO_ARCHIVE });
      for (const [index, scope] of scopes.entries()) {
        const prepared = await prepareNode(root, scope, "loopback");
        const peers =
          index === 2
            ? [
                {
                  ID: nodes[1]!.peerId,
                  Addrs: nodes[1]!.addresses.map(
                    (address) => address.split("/p2p/")[0]!,
                  ),
                },
              ]
            : [];
        nodes.push(
          await startNode(root, scope, key, 1, "loopback", {
            self: prepared.peerId,
            peers,
            pivot: index === 1 || index === 2,
          }),
        );
      }
      const [writer, primary, secondary, reader] = nodes as [
        KuboNode,
        KuboNode,
        KuboNode,
        KuboNode,
      ];
      const local = new IpfsStore({ dataDir: join(root, "writer-data") });
      stores.push(local);
      const type = { contentType: "application/json" };
      const payload = await jsonBundle(local, type, {
        message: "available without publisher",
      });
      const state = await jsonBundle(local, swarmStateType, {
        v: 6,
        configUrl: url,
        templatePath: "templates",
        registryPath: "registry",
        skillPath: "skills",
        names: { payload },
      });
      const publication = dagCbor.encode({ v: 1, state: CID.parse(state) });
      const cid = CID.createV1(dagCbor.code, await sha256.digest(publication));
      await local.put(cid, publication);
      const roots = await frozenPublicationClosure(local, cid.toString());
      await pinPublication(local, roots, writer, controller.signal);
      const primaryStore = new IpfsStore({
        dataDir: join(root, "primary-data"),
      }).withLocalSource(kuboSource(primary, writer.addresses));
      stores.push(primaryStore);
      const primaryRoots = await frozenPublicationClosure(
        primaryStore,
        cid.toString(),
      );
      await pinPublication(
        primaryStore,
        primaryRoots,
        primary,
        controller.signal,
      );
      await stopNode(writer);
      const secondaryStore = new IpfsStore({
        dataDir: join(root, "secondary-data"),
      }).withLocalSource(kuboSource(secondary, primary.addresses));
      stores.push(secondaryStore);
      const secondaryRoots = await frozenPublicationClosure(
        secondaryStore,
        cid.toString(),
      );
      await pinPublication(
        secondaryStore,
        secondaryRoots,
        secondary,
        controller.signal,
      );
      await pinPublication(
        secondaryStore,
        secondaryRoots,
        secondary,
        controller.signal,
      );
      await stopNode(primary);
      await stopNode(secondary);
      const restarted = await startNode(root, scopes[2]!, key, 1, "loopback", {
        self: secondary.peerId,
        peers: [],
        pivot: true,
      });
      nodes[2] = restarted;
      const gc = await fetch(`${restarted.api}/api/v0/repo/gc`, {
        method: "POST",
        headers: { authorization: `Bearer ${restarted.auth}` },
        signal: AbortSignal.timeout(15_000),
      });
      expect(gc.ok, await gc.text()).toBe(true);
      const fresh = IpfsStore.fromClient(
        kuboSource(reader, restarted.addresses),
      );
      stores.push(fresh);
      expect(
        (
          await readSnapshot(fresh, cid.toString(), url)
        ).names.payload!.toString(),
      ).toBe(payload);
      expect(await typedJson(fresh, payload, type)).toEqual({
        message: "available without publisher",
      });
    } finally {
      controller.abort();
      for (const store of stores) await store.close();
      for (const node of nodes) await stopNode(node);
      await rm(root, { recursive: true, force: true });
    }
  },
);
