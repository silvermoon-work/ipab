import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { ContentError, IpfsStore } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function rawBlock(bytes: Uint8Array): Promise<CID> {
  const digest = await sha256.digest(bytes);
  return CID.createV1(0x55, digest);
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("ipfs-store QA edge cases", { tags: ["unit"] }, () => {
  it("enforces exact blockBytes boundary on put and read", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-boundary-");
    const limit = 1024;
    const store = new IpfsStore({ dataDir, limits: { blockBytes: limit } });
    try {
      const exactBytes = new Uint8Array(limit).fill(0x41);
      const exactCid = await rawBlock(exactBytes);
      await store.put(exactCid, exactBytes);
      const readBack = await store.block.get(exactCid.toString());
      expect(readBack).toEqual(exactBytes);

      const overBytes = new Uint8Array(limit + 1).fill(0x42);
      const overCid = await rawBlock(overBytes);
      await expect(store.put(overCid, overBytes)).rejects.toMatchObject({
        name: "ContentError",
        code: "capacity_exceeded",
      });
    } finally {
      await store.close();
    }
  });

  it("evicts oldest cached blocks in default unbounded store without losing disk readability", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-evict-");
    const store = new IpfsStore({ dataDir });
    try {
      // Default cacheBytes is 16 MiB. Write and read 18 x 1 MiB blocks = 18 MiB.
      const blockSize = 1024 * 1024;
      const cids: CID[] = [];
      for (let i = 0; i < 18; i++) {
        const bytes = new Uint8Array(blockSize);
        bytes[0] = i;
        bytes[blockSize - 1] = i;
        const cid = await rawBlock(bytes);
        await store.put(cid, bytes);
        cids.push(cid);
      }

      for (const cid of cids) {
        await store.block.get(cid.toString());
      }

      expect(store.retainedBytes).toBeLessThanOrEqual(16 * 1024 * 1024);

      // Oldest block was evicted from RAM cache, but must still read cleanly from disk
      const first = await store.block.get(cids[0]!.toString());
      expect(first.byteLength).toBe(blockSize);
      expect(first[0]).toBe(0);
    } finally {
      await store.close();
    }
  });

  it("fails closed on corrupted local block bytes during read, usage, and gc without deleting blocks", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-corrupt-");
    const store = new IpfsStore({ dataDir });
    try {
      const protectedBytes = new TextEncoder().encode("protected payload");
      const protectedCid = await rawBlock(protectedBytes);
      const orphanBytes = new TextEncoder().encode("orphan payload");
      const orphanCid = await rawBlock(orphanBytes);

      await store.put(protectedCid, protectedBytes);
      await store.put(orphanCid, orphanBytes);
      await store.pin(protectedCid);

      // Corrupt the pinned block on disk
      const blockPath = join(dataDir, "blocks", protectedCid.toV1().toString());
      await writeFile(blockPath, new TextEncoder().encode("tampered payload!"));

      // Fresh store instance (no RAM cache) must fail hash verification
      const reader = new IpfsStore({ dataDir });
      try {
        await expect(
          reader.block.get(protectedCid.toString()),
        ).rejects.toThrow();
        await expect(reader.usage()).rejects.toThrow();
        await expect(reader.gc()).rejects.toThrow();

        // Orphan must NOT have been deleted because gc() failed before deletion phase
        const orphanRead = await reader.block.get(orphanCid.toString());
        expect(orphanRead).toEqual(orphanBytes);
      } finally {
        await reader.close();
      }
    } finally {
      await store.close();
    }
  });

  it("keeps recursive and direct pins independent and deduplicates usage bytes", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-pins-");
    const store = new IpfsStore({ dataDir });
    try {
      const bytes = new TextEncoder().encode("shared-block-content");
      const cid = await rawBlock(bytes);
      await store.put(cid, bytes);

      await store.pin(cid);
      await store.pinDirect(cid);

      expect(store.pins()).toEqual([cid.toV1().toString()]);
      expect(store.directPins()).toEqual([cid.toV1().toString()]);

      const usageBoth = await store.usage();
      expect(usageBoth.pinnedBytes).toBe(bytes.byteLength);

      // Unpin recursive only; direct pin remains and protects block from GC
      await store.unpin(cid);
      expect(store.pins()).toEqual([]);
      expect(store.directPins()).toEqual([cid.toV1().toString()]);

      const gcWithDirect = await store.gc();
      expect(gcWithDirect.removedBlocks).toBe(0);

      // Now unpin direct; GC reclaims the block
      await store.unpinDirect(cid);
      expect(store.directPins()).toEqual([]);
      const gcAfter = await store.gc();
      expect(gcAfter.removedBlocks).toBe(1);
      expect(gcAfter.reclaimedBytes).toBe(bytes.byteLength);
    } finally {
      await store.close();
    }
  });

  it("rejects unsafe traversal paths in resolveContent", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-resolve-");
    const store = new IpfsStore({ dataDir });
    try {
      const cid = await rawBlock(new Uint8Array([1, 2, 3]));
      await store.put(cid, new Uint8Array([1, 2, 3]));

      for (const badPath of [
        "../secret",
        "a/../b",
        "./a",
        "/leading",
        "trailing/",
        "a//b",
        "a\\b",
        "a\0b",
      ]) {
        await expect(store.resolveContent(cid, badPath)).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ContentError && err.code === "unsupported_content",
        );
      }
    } finally {
      await store.close();
    }
  });
});
