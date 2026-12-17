import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { ContentError, IpfsStore } from "../src/index.js";
import { ContentBlocks } from "../src/dag.js";
import { SharedContent } from "../src/node.js";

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

async function cborBlock(
  value: unknown,
): Promise<{ cid: CID; bytes: Uint8Array }> {
  const bytes = dagCbor.encode(value);
  const digest = await sha256.digest(bytes);
  return { cid: CID.createV1(dagCbor.code, digest), bytes };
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

  it("deduplicates shared subgraphs across multiple roots, handles >24 blocks concurrently, and fails closed on corruption", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-shared-closure-");
    const store = new IpfsStore({ dataDir });
    try {
      // Create 26 shared leaf blocks so both inventory() and localClosure() exercise bounded concurrency (>24).
      const leaves: { cid: CID; bytes: Uint8Array }[] = [];
      let sharedLeafBytes = 0;
      for (let i = 0; i < 26; i++) {
        const bytes = new TextEncoder().encode(`shared-leaf-${i}`);
        const cid = await rawBlock(bytes);
        await store.put(cid, bytes);
        leaves.push({ cid, bytes });
        sharedLeafBytes += bytes.byteLength;
      }

      const sharedNode = await cborBlock({
        leaves: leaves.map((leaf) => leaf.cid),
      });
      await store.put(sharedNode.cid, sharedNode.bytes);

      const rootA = await cborBlock({ name: "a", shared: sharedNode.cid });
      const rootB = await cborBlock({ name: "b", shared: sharedNode.cid });
      await store.put(rootA.cid, rootA.bytes);
      await store.put(rootB.cid, rootB.bytes);

      const orphanBytes = new TextEncoder().encode("orphan-block");
      const orphanCid = await rawBlock(orphanBytes);
      await store.put(orphanCid, orphanBytes);

      await store.pin(rootA.cid);
      await store.pin(rootB.cid);
      // Direct pin on an already recursively-pinned block exercises direct-pin dedup.
      await store.pinDirect(sharedNode.cid);

      const expectedPinned =
        sharedLeafBytes +
        sharedNode.bytes.byteLength +
        rootA.bytes.byteLength +
        rootB.bytes.byteLength;

      const usage = await store.usage();
      expect(usage.pinnedBytes).toBe(expectedPinned);
      expect(usage.cachedBytes).toBe(expectedPinned + orphanBytes.byteLength);

      const gc = await store.gc();
      expect(gc).toEqual({
        removedBlocks: 1,
        reclaimedBytes: orphanBytes.byteLength,
      });

      // Corrupt a shared leaf and ensure usage() and gc() still fail closed.
      await writeFile(
        join(dataDir, "blocks", leaves[0]!.cid.toV1().toString()),
        new TextEncoder().encode("corrupted-leaf"),
      );
      await expect(store.usage()).rejects.toThrow(/verification/);
      await expect(store.gc()).rejects.toThrow(/verification/);
    } finally {
      await store.close();
    }
  });

  it("enforces depth, block, and byte limits in localClosure across shared DAGs", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-closure-limits-");
    const writer = new IpfsStore({ dataDir });
    const leafBytes = new TextEncoder().encode("0123456789abcdef");
    const leafCid = await rawBlock(leafBytes);
    const mid = await cborBlock({ leaf: leafCid });
    const top = await cborBlock({ mid: mid.cid, leaf: leafCid });
    try {
      await writer.put(leafCid, leafBytes);
      await writer.put(mid.cid, mid.bytes);
      await writer.put(top.cid, top.bytes);
      await writer.pin(top.cid);
    } finally {
      await writer.close();
    }

    const totalBytes =
      leafBytes.byteLength + mid.bytes.byteLength + top.bytes.byteLength;

    // Exact limits succeed.
    const exact = new IpfsStore({
      dataDir,
      limits: { depth: 2, blocks: 3, bytes: totalBytes },
    });
    try {
      const usage = await exact.usage();
      expect(usage.pinnedBytes).toBe(totalBytes);
    } finally {
      await exact.close();
    }

    // Depth limit exceeded.
    const shallow = new IpfsStore({ dataDir, limits: { depth: 1 } });
    try {
      await expect(shallow.usage()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ContentError &&
          err.code === "retention_unfinished" &&
          err.cause instanceof Error &&
          /depth capacity/.test(err.cause.message),
      );
    } finally {
      await shallow.close();
    }

    // Block count limit exceeded.
    const fewBlocks = new IpfsStore({ dataDir, limits: { blocks: 2 } });
    try {
      await expect(fewBlocks.usage()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ContentError &&
          err.code === "retention_unfinished" &&
          err.cause instanceof Error &&
          /block capacity/.test(err.cause.message),
      );
    } finally {
      await fewBlocks.close();
    }

    // Byte limit exceeded.
    const fewBytes = new IpfsStore({
      dataDir,
      limits: { bytes: totalBytes - 1 },
    });
    try {
      await expect(fewBytes.usage()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ContentError &&
          err.code === "retention_unfinished" &&
          err.cause instanceof ContentError &&
          err.cause.code === "capacity_exceeded",
      );
    } finally {
      await fewBytes.close();
    }
  });

  it("recovers blocks directory if removed externally after initial publication", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-dir-recover-");
    const store = new IpfsStore({ dataDir });
    try {
      const firstBytes = new TextEncoder().encode("first-block");
      const firstCid = await rawBlock(firstBytes);
      await store.put(firstCid, firstBytes);

      // Simulate external removal of blocks/ directory after blocksDirVerified is cached.
      await rm(join(dataDir, "blocks"), { recursive: true, force: true });

      const secondBytes = new TextEncoder().encode("second-block");
      const secondCid = await rawBlock(secondBytes);
      await store.put(secondCid, secondBytes);
      expect(await store.block.get(secondCid.toString())).toEqual(secondBytes);
    } finally {
      await store.close();
    }
  });

  it("keeps src/ module import graph strictly acyclic with index.ts as a pure barrel (ARCH-026)", async () => {
    const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
    const files = (await readdir(srcDir)).filter((name) =>
      name.endsWith(".ts"),
    );
    const graph = new Map<string, string[]>();
    const specifierRe =
      /(?:from\s+["'](\.\/[^"']+)["']|import\(\s*["'](\.\/[^"']+)["']\s*\))/g;

    for (const file of files) {
      const content = await readFile(join(srcDir, file), "utf8");
      const deps: string[] = [];
      for (const match of content.matchAll(specifierRe)) {
        const spec = match[1] ?? match[2];
        if (!spec) continue;
        deps.push(spec.replace(/^\.\//, "").replace(/\.js$/, ".ts"));
      }
      graph.set(file, deps);
      if (file === "index.ts") {
        // Pure barrel: no local value imports or function/class declarations.
        expect(content).not.toMatch(/^\s*import\s+/m);
        expect(content).not.toMatch(
          /^\s*(?:export\s+)?(?:async\s+)?(?:function|class)\s+/m,
        );
      }
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const dfs = (node: string, stack: string[]): void => {
      if (visiting.has(node)) {
        throw new Error(
          `Circular import detected: ${[...stack, node].join(" -> ")}`,
        );
      }
      if (visited.has(node)) return;
      visiting.add(node);
      for (const dep of graph.get(node) ?? []) {
        dfs(dep, [...stack, node]);
      }
      visiting.delete(node);
      visited.add(node);
    };

    for (const file of files) dfs(file, []);
  });

  it("self-heals bitrot blocks on put() while keeping readBlock() fail-closed (ARCH-029)", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-self-heal-");
    const validBytes = new TextEncoder().encode("valid-block-payload");
    const cid = await rawBlock(validBytes);
    const blockPath = join(dataDir, "blocks", cid.toV1().toString());

    const localOnly = new SharedContent(dataDir, undefined, 64);
    try {
      await localOnly.put(cid, validBytes);
      // Simulate on-disk bitrot (wrong hash).
      await writeFile(blockPath, new TextEncoder().encode("bitrot-bytes!"));

      // readBlock() fails closed on corrupted local block.
      await expect(localOnly.readBlock(cid.toString())).rejects.toThrow(
        /verification/,
      );

      // Publishing verified bytes atomically heals the corrupted regular file.
      await localOnly.put(cid, validBytes);
      expect(await localOnly.readBlock(cid.toString())).toEqual(validBytes);

      // Simulate oversized corrupted regular file (> blockBytes).
      await writeFile(blockPath, new Uint8Array(128).fill(0x5a));
      await expect(localOnly.readBlock(cid.toString())).rejects.toMatchObject({
        code: "capacity_exceeded",
      });
      await localOnly.put(cid, validBytes);
      expect(await localOnly.readBlock(cid.toString())).toEqual(validBytes);

      // Heal a corrupted block even while a reader holds an open handle to it.
      await writeFile(blockPath, new TextEncoder().encode("locked-bitrot"));
      const handle = await open(blockPath, "r");
      try {
        await localOnly.put(cid, validBytes);
        expect(await localOnly.readBlock(cid.toString())).toEqual(validBytes);
      } finally {
        await handle.close();
      }
      await localOnly.cleanupTempFiles(new AbortController().signal);

      // Non-file target (directory) at destination must never be overwritten.
      await rm(blockPath);
      await mkdir(blockPath);
      await expect(localOnly.put(cid, validBytes)).rejects.toThrow(
        /Invalid shared content block/,
      );
    } finally {
      await localOnly.close();
    }
  });

  it("cleans up stale .pending-* and .gc-trash-* files during gc() while preserving fresh .pending-* (ARCH-029)", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-temp-cleanup-");
    const store = new IpfsStore({ dataDir });
    try {
      // GC before blocks/ directory exists returns 0 cleanly.
      expect(await store.gc()).toEqual({ removedBlocks: 0, reclaimedBytes: 0 });

      const bytes = new TextEncoder().encode("pinned-block");
      const cid = await rawBlock(bytes);
      await store.put(cid, bytes);
      await store.pin(cid);

      const blocksDir = join(dataDir, "blocks");
      const stalePending = join(blocksDir, ".pending-crashed-old");
      const freshPending = join(blocksDir, ".pending-inflight-new");
      const leftoverTrash = join(blocksDir, ".gc-trash-leftover");
      const pendingDir = join(blocksDir, ".pending-subdir");
      await writeFile(stalePending, "stale");
      await writeFile(freshPending, "fresh");
      await writeFile(leftoverTrash, "trash");
      await mkdir(pendingDir);

      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      await utimes(stalePending, oneHourAgo, oneHourAgo);

      const result = await store.gc();
      expect(result).toEqual({ removedBlocks: 0, reclaimedBytes: 0 });

      const remaining = await readdir(blocksDir);
      expect(remaining).toContain(cid.toV1().toString());
      expect(remaining).toContain(".pending-inflight-new");
      expect(remaining).toContain(".pending-subdir");
      expect(remaining).not.toContain(".pending-crashed-old");
      expect(remaining).not.toContain(".gc-trash-leftover");
    } finally {
      await store.close();
    }
  });

  it("isolates readBlock() singleflight entries by source so distinct sources do not share failures (ARCH-029)", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-singleflight-source-");
    const payload = new TextEncoder().encode("source-specific-block");
    const cid = await rawBlock(payload);
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolveGate) => {
      releaseSlow = resolveGate;
    });
    const slowFailingSource = {
      block: {
        get: async () => {
          await slowGate;
          throw new Error("primary source failed");
        },
      },
    };
    const fastGoodSource = {
      block: {
        get: () => Promise.resolve(Uint8Array.from(payload)),
      },
    };
    const shared = new SharedContent(dataDir, slowFailingSource);
    try {
      const slowRead = shared.readBlock(cid.toString(), {}, slowFailingSource);
      const fastRead = shared.readBlock(cid.toString(), {}, fastGoodSource);

      // Fast distinct source succeeds immediately without blocking on or failing with slowFailingSource.
      expect(await fastRead).toEqual(payload);
      releaseSlow();
      await expect(slowRead).rejects.toThrow(/primary source failed/);
    } finally {
      releaseSlow();
      await shared.close();
    }

    // ContentBlocks also isolates singleflight entries per source.
    let releaseMemSlow!: () => void;
    const memSlowGate = new Promise<void>((resolveGate) => {
      releaseMemSlow = resolveGate;
    });
    const memSlowSource = {
      block: {
        get: async () => {
          await memSlowGate;
          throw new Error("mem primary failed");
        },
      },
    };
    const memBlocks = new ContentBlocks(memSlowSource);
    try {
      const slowMemRead = memBlocks.readBlock(
        cid.toString(),
        {},
        memSlowSource,
      );
      const fastMemRead = memBlocks.readBlock(
        cid.toString(),
        {},
        fastGoodSource,
      );
      expect(await fastMemRead).toEqual(payload);
      releaseMemSlow();
      await expect(slowMemRead).rejects.toThrow(/mem primary failed/);
    } finally {
      releaseMemSlow();
      await memBlocks.close();
    }
  });

  it("allows immediate re-publication after gc() removeBlock() even while a reader holds an open file handle (ARCH-029)", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-delete-read-race-");
    const store = new IpfsStore({ dataDir });
    const payload = new TextEncoder().encode("concurrent-read-delete-payload");
    const cid = await rawBlock(payload);
    const blockPath = join(dataDir, "blocks", cid.toV1().toString());
    let readerHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await store.put(cid, payload);
      readerHandle = await open(blockPath, "r");

      // GC removes the unpinned block while readerHandle is still open.
      const gcResult = await store.gc();
      expect(gcResult).toEqual({
        removedBlocks: 1,
        reclaimedBytes: payload.byteLength,
      });

      // Re-publishing the same CID while the old handle is still open must succeed
      // without NTFS STATUS_DELETE_PENDING (EPERM/EACCES).
      await store.put(cid, payload);
      expect(await store.block.get(cid.toString())).toEqual(payload);
    } finally {
      await readerHandle?.close();
      await store.gc().catch(() => {});
      await store.close();
    }
  });

  it("stages multi-block putContent() writes against concurrent gc() and cleans up temporary stage sessions (ARCH-020)", async () => {
    const dataDir = await makeTempDir("ipab-ipfs-qa-putcontent-gc-");
    const store = new IpfsStore({ dataDir });
    try {
      const chunkA = new Uint8Array(300_000).fill(0x31);
      const chunkB = new Uint8Array(300_000).fill(0x32);
      let step = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (step === 0) {
            step = 1;
            controller.enqueue(chunkA);
          } else if (step === 1) {
            // Trigger gc() mid-stream after earlier chunks have been written.
            const midGc = await store.gc();
            expect(midGc.removedBlocks).toBe(0);
            step = 2;
            controller.enqueue(chunkB);
          } else {
            controller.close();
          }
        },
      });

      const cid = await store.putContent(stream);
      const node = await store.readContent(cid);
      expect(node.kind).toBe("file");

      // Temporary stage session was cleaned up; unpinned blocks are now reclaimable.
      const afterGc = await store.gc();
      expect(afterGc.removedBlocks).toBeGreaterThan(0);

      // Caller-owned stageSession preserves blocks across gc() until discarded.
      const callerSession = "caller-stage-session";
      const stagedCid = await store.putContent(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("staged-for-caller"));
            controller.close();
          },
        }),
        { stageSession: callerSession },
      );
      expect((await store.gc()).removedBlocks).toBe(0);
      expect(await store.block.get(stagedCid.toString())).toEqual(
        new TextEncoder().encode("staged-for-caller"),
      );
      await store.discardImport(callerSession);
      expect((await store.gc()).removedBlocks).toBe(1);

      // Non-retention source-adapted store falls back cleanly to direct put().
      const adapted = IpfsStore.fromClient({
        block: {
          get: () => Promise.reject(new Error("unexpected fetch")),
        },
      });
      try {
        const adaptedCid = await adapted.putContent(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("adapted-bytes"));
              controller.close();
            },
          }),
        );
        expect(await adapted.block.get(adaptedCid.toString())).toEqual(
          new TextEncoder().encode("adapted-bytes"),
        );
      } finally {
        await adapted.close();
      }
    } finally {
      await store.close();
    }
  });
});
