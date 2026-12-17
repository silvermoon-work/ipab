import { mkdirSync } from "node:fs";
import { lstat, mkdtemp, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import { copyReachableBlocks } from "../src/daemon-hub.js";
import { HubCacheManager } from "../src/hub-cache.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

describe(
  "HubCacheManager capacity LRU, per-Swarm reclamation, and zero-copy hardlink bridge (ARCH-023, ARCH-052)",
  { tags: ["unit"] },
  () => {
    let root: string;

    beforeEach(async () => {
      mkdirSync(resolve(".test-work"), { recursive: true });
      root = await mkdtemp(join(resolve(".test-work"), "hub-cache-gc-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
    });

    async function putRawBlock(
      store: IpfsStore,
      payload: string,
    ): Promise<string> {
      const bytes = new TextEncoder().encode(payload);
      const cid = CID.createV1(0x55, await sha256.digest(bytes));
      await store.put(cid, bytes);
      return cid.toString();
    }

    it("reclaims blocks exclusive to a removed Swarm while preserving blocks shared with another active Swarm", async () => {
      const cacheDir = join(root, "hub-cache");
      const store = new IpfsStore({ dataDir: cacheDir });
      cleanups.push(() => store.close());

      const onlyA = await putRawBlock(store, "exclusive-to-swarm-A");
      const sharedAB = await putRawBlock(store, "shared-by-A-and-B");
      const onlyB = await putRawBlock(store, "exclusive-to-swarm-B");

      let clock = 1_000;
      const cacheMgr = new HubCacheManager({
        cacheDir,
        maxBytes: 1024 * 1024,
        now: () => clock,
      });
      cleanups.push(() => cacheMgr.close());

      cacheMgr.recordAccess("https://a.example\nownerA", [onlyA, sharedAB]);
      clock += 100;
      cacheMgr.recordAccess("https://b.example\nownerB", [sharedAB, onlyB]);
      await cacheMgr.flush();

      // Reclaiming Swarm A deletes onlyA but keeps sharedAB and onlyB
      const reclaimed = await cacheMgr.reclaimSwarm(
        "https://a.example\nownerA",
      );
      expect(reclaimed.removedBlocks).toBe(1);
      expect(reclaimed.reclaimedBytes).toBeGreaterThan(0);

      await expect(lstat(join(cacheDir, "blocks", onlyA))).rejects.toThrow();
      expect((await lstat(join(cacheDir, "blocks", sharedAB))).isFile()).toBe(
        true,
      );
      expect((await lstat(join(cacheDir, "blocks", onlyB))).isFile()).toBe(
        true,
      );
    });

    it("enforces maxBytes LRU budget during gc() while protecting pinned head CIDs", async () => {
      const cacheDir = join(root, "hub-cache");
      const store = new IpfsStore({ dataDir: cacheDir });
      cleanups.push(() => store.close());

      const pinnedHead = await putRawBlock(store, "H".repeat(200));
      const oldest = await putRawBlock(store, "O".repeat(200));
      const newest = await putRawBlock(store, "N".repeat(200));

      let clock = 1_000;
      const cacheMgr = new HubCacheManager({
        cacheDir,
        maxBytes: 1024 * 1024,
        now: () => clock,
      });
      cleanups.push(() => cacheMgr.close());

      const swarmKey = "https://team.example\nowner1";
      cacheMgr.recordAccess(swarmKey, [pinnedHead]);
      await cacheMgr.flush();
      clock = 2_000;
      cacheMgr.recordAccess(swarmKey, [oldest]);
      await cacheMgr.flush();
      clock = 3_000;
      cacheMgr.recordAccess(swarmKey, [newest]);
      await cacheMgr.flush();

      // GC with tight budget of 450 bytes -> keeps pinnedHead (200B) + newest (200B), evicts oldest (200B)
      const gcRes = await cacheMgr.gc({
        activeSwarmKeys: new Set([swarmKey]),
        protectedCids: new Set([pinnedHead]),
        maxBytes: 450,
      });
      expect(gcRes.removedBlocks).toBe(1);
      expect(gcRes.retainedBlocks).toBe(2);
      expect(gcRes.retainedBytes).toBeLessThanOrEqual(450);

      expect((await lstat(join(cacheDir, "blocks", pinnedHead))).isFile()).toBe(
        true,
      );
      expect((await lstat(join(cacheDir, "blocks", newest))).isFile()).toBe(
        true,
      );
      await expect(lstat(join(cacheDir, "blocks", oldest))).rejects.toThrow();
    });

    it("hardlinks blocks in copyReachableBlocks on the same volume and preserves target after source GC", async () => {
      const hubCacheDir = join(root, "hub-cache");
      const targetDir = join(root, "target-store");
      const hubStore = new IpfsStore({ dataDir: hubCacheDir });
      const targetStore = new IpfsStore({ dataDir: targetDir });
      cleanups.push(() => hubStore.close());
      cleanups.push(() => targetStore.close());

      const cidStr = await putRawBlock(hubStore, "zero-copy-hardlink-payload");
      const copied = await copyReachableBlocks(
        hubStore,
        targetStore,
        CID.parse(cidStr),
        undefined,
        {
          hardlinkFromDir: hubCacheDir,
          targetDataDir: targetDir,
        },
      );
      expect(copied).toBe(1);

      const srcStat = await stat(join(hubCacheDir, "blocks", cidStr));
      const dstStat = await stat(join(targetDir, "blocks", cidStr));
      // Same volume hardlink shares inode and increments link count
      expect(srcStat.nlink).toBeGreaterThanOrEqual(2);
      expect(dstStat.ino).toBe(srcStat.ino);

      // Unlinking the hub-cache copy leaves the targetStore block readable
      await rm(join(hubCacheDir, "blocks", cidStr));
      const readBack = await targetStore.block.get(cidStr);
      expect(new TextDecoder().decode(readBack)).toBe(
        "zero-copy-hardlink-payload",
      );
    });
  },
);
