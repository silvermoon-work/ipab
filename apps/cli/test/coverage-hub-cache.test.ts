import { mkdirSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  DEFAULT_HUB_CACHE_MAX_BYTES,
  HubCacheManager,
} from "../src/hub-cache.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function putRawBlock(store: IpfsStore, payload: string): Promise<string> {
  const bytes = new TextEncoder().encode(payload);
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid.toString();
}

describe(
  "HubCacheManager env parsing, flush LRU, reclaim, and GC edge branches",
  { tags: ["unit"] },
  () => {
    let root: string;

    beforeEach(async () => {
      mkdirSync(resolve(".test-work"), { recursive: true });
      root = await mkdtemp(join(resolve(".test-work"), "cov-hub-cache-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
    });

    it("parses IPAB_HUB_CACHE_MAX_BYTES from env and rejects invalid or unsafe values", () => {
      const cacheDir = join(root, "env-cache");
      const fromEnv = new HubCacheManager({
        cacheDir,
        env: { IPAB_HUB_CACHE_MAX_BYTES: "4096" },
      });
      expect(fromEnv.maxBytes).toBe(4096);

      const zeroEnv = new HubCacheManager({
        cacheDir,
        env: { IPAB_HUB_CACHE_MAX_BYTES: "0" },
      });
      expect(zeroEnv.maxBytes).toBe(0);

      const nonNumeric = new HubCacheManager({
        cacheDir,
        env: { IPAB_HUB_CACHE_MAX_BYTES: "abc" },
      });
      expect(nonNumeric.maxBytes).toBe(DEFAULT_HUB_CACHE_MAX_BYTES);

      const unsafe = new HubCacheManager({
        cacheDir,
        env: { IPAB_HUB_CACHE_MAX_BYTES: "999999999999999999999999999" },
      });
      expect(unsafe.maxBytes).toBe(DEFAULT_HUB_CACHE_MAX_BYTES);

      const invalidOverride = new HubCacheManager({
        cacheDir,
        maxBytes: -5,
        env: { IPAB_HUB_CACHE_MAX_BYTES: "2048" },
      });
      expect(invalidOverride.maxBytes).toBe(2048);
    });

    it("ignores empty or post-close recordAccess calls and skips non-file block entries on flush", async () => {
      const cacheDir = join(root, "flush-edge");
      const store = new IpfsStore({ dataDir: cacheDir });
      cleanups.push(() => store.close());

      const validCid = await putRawBlock(store, "valid-block-data");
      const dirCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("dir-placeholder")),
      ).toString();
      await mkdir(join(cacheDir, "blocks", dirCid), { recursive: true });

      const mgr = new HubCacheManager({ cacheDir, maxBytes: 1024 * 1024 });
      mgr.recordAccess("swarm-a", []);
      mgr.recordAccess("swarm-a", ["not-a-valid-cid", dirCid, validCid]);
      await mgr.flush();
      await mgr.close();

      // Post-close recordAccess is a no-op
      mgr.recordAccess("swarm-a", [validCid]);
      await mgr.flush();

      const info = await lstat(join(cacheDir, "blocks", validCid));
      expect(info.isFile()).toBe(true);
    });

    it("evicts LRU blocks during flush with CID tie-breaking and stops once within maxBytes", async () => {
      const cacheDir = join(root, "flush-lru");
      const store = new IpfsStore({ dataDir: cacheDir });
      cleanups.push(() => store.close());

      const cids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        cids.push(
          await putRawBlock(store, `payload-${String(i)}-`.padEnd(32, "x")),
        );
      }
      const sorted = [...cids].sort();
      const protectedCid = sorted[0]!;

      // All recorded at identical timestamp so CID tie-break comparator runs both < and >
      const mgr = new HubCacheManager({
        cacheDir,
        maxBytes: 64,
        now: () => 5_000,
      });
      cleanups.push(() => mgr.close());

      mgr.recordAccess("swarm-a", [
        sorted[3]!,
        sorted[1]!,
        sorted[2]!,
        sorted[0]!,
      ]);
      await mgr.flush({ protectedCids: new Set([protectedCid]) });

      // Protected CID and highest CID remain; middle two evicted until <= 64 bytes
      expect(
        (await lstat(join(cacheDir, "blocks", protectedCid))).isFile(),
      ).toBe(true);
      await expect(
        lstat(join(cacheDir, "blocks", sorted[1]!)),
      ).rejects.toThrow();
      await expect(
        lstat(join(cacheDir, "blocks", sorted[2]!)),
      ).rejects.toThrow();
      expect((await lstat(join(cacheDir, "blocks", sorted[3]!))).isFile()).toBe(
        true,
      );
    });

    it("handles corrupted index JSON, already-missing blocks in reclaimSwarm, and missing blocksDir in gc", async () => {
      const cacheDir = join(root, "corrupt-and-reclaim");
      await mkdir(cacheDir, { recursive: true });
      await writeFile(
        join(cacheDir, "hub-cache-index.json"),
        "{not-json",
        "utf8",
      );

      const mgr = new HubCacheManager({ cacheDir, maxBytes: 1024 });
      cleanups.push(() => mgr.close());

      // gc on missing blocksDir + corrupted index returns empty result without throwing
      const emptyGc = await mgr.gc({ activeSwarmKeys: new Set() });
      expect(emptyGc).toEqual({
        removedBlocks: 0,
        reclaimedBytes: 0,
        retainedBlocks: 0,
        retainedBytes: 0,
      });

      // Now add a block, record access, delete the file behind its back, then reclaimSwarm
      const store = new IpfsStore({ dataDir: cacheDir });
      cleanups.push(() => store.close());
      const cid = await putRawBlock(store, "vanished-block");
      mgr.recordAccess("swarm-x", [cid]);
      await mgr.flush();

      await unlink(join(cacheDir, "blocks", cid));
      const reclaimed = await mgr.reclaimSwarm("swarm-x");
      expect(reclaimed.removedBlocks).toBe(1);
      expect(reclaimed.reclaimedBytes).toBeGreaterThan(0);
    });

    it("reconciles .gc-trash files, non-canonical CIDs, non-files, stale index entries, untracked blocks, and inactive swarms during gc()", async () => {
      const cacheDir = join(root, "gc-reconcile");
      const store = new IpfsStore({ dataDir: cacheDir });
      cleanups.push(() => store.close());

      const inactiveCid = await putRawBlock(
        store,
        "inactive-swarm-block-12345",
      );
      const activeCidA = await putRawBlock(store, "active-swarm-block-A-12345");
      const activeCidB = await putRawBlock(store, "active-swarm-block-B-12345");
      const staleCid = await putRawBlock(store, "stale-removed-from-disk-12");
      const untrackedCid = await putRawBlock(
        store,
        "untracked-on-disk-block-12",
      );

      const clock = 10_000;
      const mgr = new HubCacheManager({
        cacheDir,
        maxBytes: 1024 * 1024,
        now: () => clock,
      });
      cleanups.push(() => mgr.close());

      mgr.recordAccess("swarm-inactive", [inactiveCid, staleCid]);
      mgr.recordAccess("swarm-active", [activeCidA, activeCidB]);
      await mgr.flush();

      // Remove staleCid from disk so gc drops its stale index row
      await unlink(join(cacheDir, "blocks", staleCid));

      // Create .gc-trash-*, non-CID file, non-canonical CIDv0 filename, and a directory named as valid CIDv1
      const blocksDir = join(cacheDir, "blocks");
      await writeFile(join(blocksDir, ".gc-trash-leftover"), "trash", "utf8");
      await writeFile(join(blocksDir, "not-a-cid.tmp"), "ignore", "utf8");
      const v0Cid = CID.createV0(
        await sha256.digest(new TextEncoder().encode("v0-payload")),
      ).toString();
      await writeFile(join(blocksDir, v0Cid), "v0-data", "utf8");
      const dirAsCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("dir-as-cid")),
      ).toString();
      await mkdir(join(blocksDir, dirAsCid), { recursive: true });

      // Phase 1 removes inactiveCid; Phase 2 evicts untrackedCid first, then tie-broken active CID to fit budget
      const sortedActive = [activeCidA, activeCidB].sort();
      const result = await mgr.gc({
        activeSwarmKeys: new Set(["swarm-active"]),
        maxBytes: 30,
      });

      // .gc-trash-leftover deleted
      await expect(
        lstat(join(blocksDir, ".gc-trash-leftover")),
      ).rejects.toThrow();
      // inactiveCid and untrackedCid and lower sortedActive evicted
      await expect(lstat(join(blocksDir, inactiveCid))).rejects.toThrow();
      await expect(lstat(join(blocksDir, untrackedCid))).rejects.toThrow();
      await expect(lstat(join(blocksDir, sortedActive[0]!))).rejects.toThrow();
      expect((await lstat(join(blocksDir, sortedActive[1]!))).isFile()).toBe(
        true,
      );
      expect(result.removedBlocks).toBe(3);
      expect(result.retainedBlocks).toBe(1);
    });
  },
);
