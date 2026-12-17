import { mkdirSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initHub, startHubServer } from "@ipab/hub";
import { encodeBlocksToCar } from "@ipab/hub-protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import { DaemonHubManager } from "../src/daemon-hub.js";
import {
  createHubBlockClient,
  HubClient,
  prefetchDagBlocks,
} from "../src/hub-client.js";
import { hubSwarmsPath } from "../src/hub-store.js";
import { accountIdentity } from "../src/identity.js";
import { encodeUnixfsDirectory } from "../src/unixfs-tree.js";
import { content } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

describe(
  "HubClient timeouts, retry backoff, singleflight, BFS prefetch, streaming uploadDag, and DaemonHubManager lock decoupling (ARCH-023, ARCH-047, ARCH-048)",
  { tags: ["unit"] },
  () => {
    let root: string;

    beforeEach(async () => {
      mkdirSync(resolve(".test-work"), { recursive: true });
      root = await mkdtemp(join(resolve(".test-work"), "hub-resilience-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
    });

    it("retries HTTP 429 (with Retry-After) and 503 with backoff, and aborts hanging requests via requestTimeoutMs", async () => {
      const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root };
      const identity = await accountIdentity(env, true);
      const sleeps: number[] = [];
      let calls = 0;

      const client = new HubClient({
        url: "http://127.0.0.1:19999",
        owner: identity.publicKey,
        identity,
        cacheDir: join(root, "cache"),
        swarmId: "0123456789abcdef",
        requestTimeoutMs: 50,
        maxRetries: 3,
        retryBaseDelayMs: 20,
        retryMaxDelayMs: 500,
        random: () => 0.5,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        fetchImpl: (_input, init) => {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  error: { code: "RATE_LIMITED", message: "slow down" },
                }),
                {
                  status: 429,
                  headers: {
                    "content-type": "application/json",
                    "retry-after": "1",
                  },
                },
              ),
            );
          }
          if (calls === 2) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  error: { code: "HUB_UNAVAILABLE", message: "try again" },
                }),
                { status: 503 },
              ),
            );
          }
          if (calls === 3) {
            // Simulate a hung socket that gets aborted by requestTimeoutMs
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                const reason: unknown = init.signal?.reason;
                reject(
                  reason instanceof Error
                    ? reason
                    : new Error(
                        typeof reason === "string" ? reason : "aborted",
                      ),
                );
              });
            });
          }
          return Promise.resolve(
            new Response(JSON.stringify({ present: ["cid1"], missing: [] }), {
              status: 200,
            }),
          );
        },
      });

      const res = await client.hasBlocks(["cid1"]);
      expect(res).toEqual({ present: ["cid1"], missing: [] });
      expect(calls).toBe(4);
      // 1st retry honored Retry-After capped to retryMaxDelayMs (500ms)
      expect(sleeps[0]).toBe(500);
      expect(sleeps).toHaveLength(3);
      await client.close();
    });

    it("fails fast on ECONNREFUSED without retry delays", async () => {
      const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root };
      const identity = await accountIdentity(env, true);
      let calls = 0;
      const sleeps: number[] = [];

      const client = new HubClient({
        url: "http://127.0.0.1:19999",
        owner: identity.publicKey,
        identity,
        cacheDir: join(root, "cache"),
        swarmId: "0123456789abcdef",
        maxRetries: 3,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        fetchImpl: () => {
          calls += 1;
          const cause = Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          });
          return Promise.reject(new TypeError("fetch failed", { cause }));
        },
      });

      await expect(client.hasBlocks(["cid1"])).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });
      expect(calls).toBe(1);
      expect(sleeps).toEqual([]);
      await client.close();
    });

    it("coalesces concurrent block.get and prefetchBlocks via singleflight and prefetches trees in BFS batches", async () => {
      const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root };
      const identity = await accountIdentity(env, true);
      const cacheDir = join(root, "hub-cache");

      // Build a 3-level DAG: root -> [subA, subB] -> [leaf1, leaf2, leaf3, leaf4]
      const leaves = await Promise.all(
        ["leaf-1", "leaf-2", "leaf-3", "leaf-4"].map(async (text) => {
          const bytes = new TextEncoder().encode(text);
          const cid = CID.createV1(0x55, await sha256.digest(bytes));
          return { cid, bytes };
        }),
      );
      const subA = await encodeUnixfsDirectory([
        { Name: "a1.txt", Hash: leaves[0]!.cid },
        { Name: "a2.txt", Hash: leaves[1]!.cid },
      ]);
      const subB = await encodeUnixfsDirectory([
        { Name: "b1.txt", Hash: leaves[2]!.cid },
        { Name: "b2.txt", Hash: leaves[3]!.cid },
      ]);
      const rootDir = await encodeUnixfsDirectory([
        { Name: "subA", Hash: subA.cid },
        { Name: "subB", Hash: subB.cid },
      ]);

      const blockMap = new Map<string, { cid: CID; bytes: Uint8Array }>();
      for (const b of [...leaves, subA, subB, rootDir]) {
        blockMap.set(b.cid.toV1().toString(), b);
      }

      const fetchBatches: string[][] = [];
      const client = new HubClient({
        url: "http://127.0.0.1:19998",
        owner: identity.publicKey,
        identity,
        cacheDir,
        swarmId: "0123456789abcdef",
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(
            Buffer.from(init?.body as Uint8Array).toString("utf8"),
          ) as { cids: string[] };
          fetchBatches.push(body.cids);
          // Brief tick so concurrent callers overlap in-flight
          await new Promise((r) => setTimeout(r, 15));
          const found = body.cids
            .map((k) => blockMap.get(k))
            .filter((b): b is { cid: CID; bytes: Uint8Array } => Boolean(b));
          return new Response(Buffer.from(encodeBlocksToCar(found)), {
            status: 200,
            headers: { "content-type": "application/vnd.ipld.car; version=1" },
          });
        },
      });

      const blockClient = createHubBlockClient(client, cacheDir);
      // 1. Singleflight: 4 concurrent requests for the same CID trigger ONE HTTP fetch
      const leaf0Key = leaves[0]!.cid.toString();
      const [g1, g2, p1, p2] = await Promise.all([
        blockClient.block.get(leaf0Key),
        blockClient.block.get(leaf0Key),
        blockClient.prefetchBlocks([leaf0Key]),
        blockClient.prefetchBlocks([leaf0Key]),
      ]);
      expect(new TextDecoder().decode(g1)).toBe("leaf-1");
      expect(new TextDecoder().decode(g2)).toBe("leaf-1");
      expect(p1.fetched + p1.cached).toBe(1);
      expect(p2.fetched + p2.cached).toBe(1);
      expect(fetchBatches).toHaveLength(1);

      // 2. BFS batch prefetch of 3-level tree (7 blocks total, 1 already cached) -> 3 level batches instead of 6 serial RTTs
      fetchBatches.length = 0;
      const { store, blockClient: sharedBc } = client.createHubStore();
      try {
        const bfs = await prefetchDagBlocks(store, sharedBc, [rootDir.cid]);
        expect(bfs.visited).toBe(7);
        // Level 0: [rootDir], Level 1: [subA, subB], Level 2: [leaf1..leaf4] (3 batches total!)
        expect(fetchBatches.length).toBeLessThanOrEqual(3);
      } finally {
        await store.close();
        await client.close();
      }
    });

    it("streams uploadDag without re-reading already-present blocks and chunks uploads by maxBatchCids", async () => {
      const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root };
      const identity = await accountIdentity(env, true);
      const localStore = new IpfsStore({ dataDir: join(root, "local-store") });
      cleanups.push(() => localStore.close());

      const leaves = await Promise.all(
        ["b1", "b2", "b3", "b4"].map(async (text) => {
          const bytes = new TextEncoder().encode(text);
          const cid = CID.createV1(0x55, await sha256.digest(bytes));
          await localStore.put(cid, bytes);
          return cid;
        }),
      );
      const dirBytes = dagPb.encode({
        Links: leaves.map((Hash, i) => ({
          Name: `f${String(i)}`,
          Hash,
          Tsize: 2,
        })),
      });
      const rootCid = CID.createV1(dagPb.code, await sha256.digest(dirBytes));
      await localStore.put(rootCid, dirBytes);

      const alreadyOnHub = new Set<string>([
        leaves[0]!.toString(),
        leaves[1]!.toString(),
      ]);
      const readsByCid = new Map<string, number>();
      const origGet = localStore.block.get.bind(localStore.block);
      vi.spyOn(localStore.block, "get").mockImplementation((cid, opts) => {
        const key = CID.parse(cid).toV1().toString();
        readsByCid.set(key, (readsByCid.get(key) ?? 0) + 1);
        return origGet(cid, opts);
      });

      const uploadedBatches: number[] = [];
      const client = new HubClient({
        url: "http://127.0.0.1:19997",
        owner: identity.publicKey,
        identity,
        cacheDir: join(root, "cache"),
        swarmId: "0123456789abcdef",
        fetchImpl: (input, init) => {
          const urlStr =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (urlStr.endsWith("/v1/blocks/has")) {
            const body = JSON.parse(
              Buffer.from(init?.body as Uint8Array).toString("utf8"),
            ) as { cids: string[] };
            const present = body.cids.filter((c) => alreadyOnHub.has(c));
            const missing = body.cids.filter((c) => !alreadyOnHub.has(c));
            return Promise.resolve(
              new Response(JSON.stringify({ present, missing }), {
                status: 200,
              }),
            );
          }
          uploadedBatches.push((init?.body as Uint8Array).byteLength);
          return Promise.resolve(
            new Response(JSON.stringify({ stored: 1, alreadyPresent: 0 }), {
              status: 200,
            }),
          );
        },
      });
      client.limits = {
        ...client.limits,
        maxBatchCids: 2,
      };

      const result = await client.uploadDag(localStore, rootCid);
      expect(result.totalBlocks).toBe(5);
      expect(result.batches).toBe(2); // 3 missing blocks / maxBatchCids 2 = 2 batches
      // Already-present blocks were read ONLY once (for CID discovery), NEVER re-read for upload!
      expect(readsByCid.get(leaves[0]!.toString())).toBe(1);
      expect(readsByCid.get(leaves[1]!.toString())).toBe(1);
      // Missing blocks were read twice (discovery + streaming CAR batch)
      expect(readsByCid.get(leaves[2]!.toString())).toBe(2);
      await client.close();
    });

    it("preserves offline fallback after sync() by prefetching fsRootCid and avoids hub-swarms.json rewrites on unchanged head (ARCH-023, ARCH-047)", async () => {
      const ownerHome = join(root, "owner-home");
      const memberHome = join(root, "member-home");
      const memberState = join(root, "member-state");
      const hubDir = join(root, "hub-data");
      const storeDir = join(root, "store-data");
      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: ownerHome,
        USERPROFILE: ownerHome,
      };
      const memberEnv: NodeJS.ProcessEnv = {
        HOME: memberHome,
        USERPROFILE: memberHome,
      };

      const ownerIdentity = await accountIdentity(ownerEnv, true);
      const initialized = await initHub({
        hubDir,
        name: "Sync Offline Hub",
        ownerIdentity,
      });
      const hub = await startHubServer({ hubDir, host: "127.0.0.1", port: 0 });
      let hubClosed = false;
      const closeHub = async () => {
        if (hubClosed) return;
        hubClosed = true;
        await hub.close();
      };
      cleanups.push(closeHub);

      const localStore = new IpfsStore({ dataDir: storeDir });
      cleanups.push(() => localStore.close());

      const manager = new DaemonHubManager({
        stateDir: memberState,
        env: memberEnv,
        mutex: { run: <T>(_key: string, fn: () => Promise<T>) => fn() },
      });
      cleanups.push(() => manager.close());

      const joined = await manager.join({
        url: hub.url,
        owner: initialized.owner,
        name: "SyncMember",
        alias: "team",
      });
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });
      await manager.connect({
        url: hub.url,
        owner: initialized.owner,
        alias: "team",
      });

      // Owner publishes a new bundle on Hub via separate owner manager so member doesn't have the new fsRootCid yet
      const ownerManager = new DaemonHubManager({
        stateDir: join(root, "owner-state"),
        env: ownerEnv,
        mutex: { run: <T>(_key: string, fn: () => Promise<T>) => fn() },
      });
      cleanups.push(() => ownerManager.close());
      await ownerManager.connect({
        url: hub.url,
        owner: initialized.owner,
        alias: "team",
      });
      const doc = await content(localStore, { hello: "after-sync" });
      await ownerManager.fsSet("team", {
        path: "notes/synced-doc",
        cid: doc.root,
        sourceStore: localStore,
      });

      // Member runs sync() -> must prefetch new fsRootCid + metadata blocks
      const synced = await manager.sync("team");
      expect(synced.updated).toBe(true);

      // Repeated online status() calls on unchanged head must NOT rewrite hub-swarms.json
      const registryPath = hubSwarmsPath(memberState);
      const mtimeBefore = (await stat(registryPath)).mtimeMs;
      await new Promise((r) => setTimeout(r, 30));
      await manager.status("team");
      await manager.status("team");
      const mtimeAfter = (await stat(registryPath)).mtimeMs;
      expect(mtimeAfter).toBe(mtimeBefore);

      // Now Hub goes offline -> offline status() & fsLs("") MUST still succeed using the synced fsRootCid!
      await closeHub();
      const offlineStatus = await manager.status("team");
      expect(offlineStatus.offline).toBe(true);
      expect(offlineStatus.headCid).toBe(synced.headCid);
      const offlineRootLs = await manager.fsLs("team", { path: "" });
      expect(offlineRootLs.offline).toBe(true);
      expect(offlineRootLs.entries.some((e) => e.name === "notes")).toBe(true);
    }, 30_000);
  },
);
