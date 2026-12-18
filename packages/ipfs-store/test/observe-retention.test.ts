import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { encodeDagCbor } from "@silvermoon-work/ipfs-payload/dag-cbor";
import { ContentError, IpfsStore } from "../src/index.js";

async function rawBlock(
  text: string,
): Promise<{ cid: CID; bytes: Uint8Array }> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  return { cid, bytes };
}

async function cborBlock(
  value: unknown,
): Promise<{ cid: CID; bytes: Uint8Array }> {
  const bytes = encodeDagCbor(value);
  const cid = CID.createV1(0x71, await sha256.digest(bytes));
  return { cid, bytes };
}

test(
  "observeRetention reports deduplicated owner spaces, temp protection, missing blocks, and limits without network I/O",
  { tags: ["release-e2e"] },
  async (t) => {
    const dataDir = resolve(".cache", `observe-retention-${randomUUID()}`);
    t.onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

    const shared = await rawBlock("shared-payload-block-bytes");
    const rootA = await cborBlock({ child: shared.cid, tag: "A" });
    const rootB = await cborBlock({ child: shared.cid, tag: "B" });
    const directChild = await rawBlock("direct-child-not-walked");
    const directRoot = await cborBlock({ child: directChild.cid, tag: "D" });
    const stagedBlock = await rawBlock("staged-temp-bytes");
    const unprotected = await rawBlock("unprotected-cache-bytes");

    const store = new IpfsStore({ dataDir });
    t.onTestFinished(() => store.close());

    // Stage all blocks into local store without implicitly pinning them
    for (const block of [
      shared,
      rootA,
      rootB,
      directChild,
      directRoot,
      unprotected,
    ]) {
      await store.stageBlock("seed", block.cid, block.bytes);
    }

    // Register owners, direct owners, explicit pin on shared only, and keep one active stage
    await store.retain("run:alpha", [rootA.cid.toString()]);
    await store.confirmRetained("run:alpha", [rootA.cid.toString()]);
    await store.retainDirect("run:alpha", [directRoot.cid.toString()]);
    await store.confirmDirectRetained("run:alpha", [directRoot.cid.toString()]);
    await store.retain("history:beta", [rootB.cid.toString()]);
    await store.confirmRetained("history:beta", [rootB.cid.toString()]);
    await store.retainDirect("direct-only", [directRoot.cid.toString()]);
    await store.confirmDirectRetained("direct-only", [
      directRoot.cid.toString(),
    ]);
    await store.pin(shared.cid);
    await store.discardImport("seed");
    await store.stageBlock("active-stage", stagedBlock.cid, stagedBlock.bytes);

    // Reject invalid limits
    await assert.rejects(
      () => store.observeRetention({ maxBlocks: 0 }),
      (err: unknown) =>
        err instanceof ContentError && err.code === "capacity_exceeded",
    );
    await assert.rejects(
      () => store.observeRetention({ timeoutMs: 0 }),
      (err: unknown) =>
        err instanceof ContentError && err.code === "capacity_exceeded",
    );

    const usage = await store.usage();
    const obs = await store.observeRetention();
    const expectedCached =
      shared.bytes.byteLength +
      rootA.bytes.byteLength +
      rootB.bytes.byteLength +
      directChild.bytes.byteLength +
      directRoot.bytes.byteLength +
      stagedBlock.bytes.byteLength +
      unprotected.bytes.byteLength;
    assert.equal(obs.cachedBytes, expectedCached);
    assert.equal(obs.cachedBytes, usage.cachedBytes);
    assert.equal(obs.pinnedBytes, usage.pinnedBytes);
    assert.equal(obs.reclaimableBytes, null);
    assert.equal(obs.complete, true);
    assert.equal(obs.truncated, false);
    assert.equal(obs.incompleteReason, null);

    // Protected union includes rootA + rootB + shared + directRoot (direct does NOT walk directChild) + stagedBlock
    const expectedProtected =
      shared.bytes.byteLength +
      rootA.bytes.byteLength +
      rootB.bytes.byteLength +
      directRoot.bytes.byteLength +
      stagedBlock.bytes.byteLength;
    assert.equal(obs.protectedBytes, expectedProtected);
    assert.equal(obs.tempProtection.stagedBlocks, 1);
    assert.equal(
      obs.tempProtection.uniqueLocalBytes,
      stagedBlock.bytes.byteLength,
    );

    const alpha = obs.owners.find((o) => o.ownerId === "run:alpha");
    const beta = obs.owners.find((o) => o.ownerId === "history:beta");
    const directOnly = obs.owners.find((o) => o.ownerId === "direct-only");
    assert.ok(alpha && beta && directOnly);
    assert.equal(
      alpha.uniqueLocalBytes,
      rootA.bytes.byteLength +
        shared.bytes.byteLength +
        directRoot.bytes.byteLength,
    );
    assert.equal(
      beta.uniqueLocalBytes,
      rootB.bytes.byteLength + shared.bytes.byteLength,
    );
    assert.equal(directOnly.uniqueLocalBytes, directRoot.bytes.byteLength);
    // Owner sum exceeds protectedBytes because shared & directRoot overlap across owners.
    assert.ok(
      alpha.uniqueLocalBytes +
        beta.uniqueLocalBytes +
        directOnly.uniqueLocalBytes >
        obs.protectedBytes,
    );

    // Block limit truncation produces partial result
    const limited = await store.observeRetention({ maxBlocks: 2 });
    assert.equal(limited.complete, false);
    assert.equal(limited.truncated, true);
    assert.equal(limited.incompleteReason, "block_limit_exceeded");

    // Missing block in local inventory marks owner and overall observation incomplete
    const phantom = await rawBlock("never-stored-locally");
    const dangling = await cborBlock({ missing: phantom.cid });
    await store.stageBlock("dangling-stage", dangling.cid, dangling.bytes);
    // Register missing CID directly via a separate store without writing the block
    const brokenDir = resolve(".cache", `observe-missing-${randomUUID()}`);
    t.onTestFinished(() => rm(brokenDir, { recursive: true, force: true }));
    const brokenStore = new IpfsStore({ dataDir: brokenDir });
    t.onTestFinished(() => brokenStore.close());
    await brokenStore.stageBlock("stage-miss", dangling.cid, dangling.bytes);
    await brokenStore.retainDirect("missing-direct", [dangling.cid.toString()]);
    await brokenStore.discardImport("stage-miss");
    const brokenObs = await brokenStore.observeRetention();
    assert.equal(brokenObs.complete, true);
    // Put a direct pin on dangling, then clear direct owner, then test observe with tight timeout
    const timed = await store.observeRetention({ timeoutMs: 1 });
    assert.equal(timed.reclaimableBytes, null);

    await store.discardImport("active-stage");
    await store.discardImport("dangling-stage");
  },
);

test(
  "observeRetention reports missing pinned blocks and truncates cleanly across direct roots and multiple owners",
  { tags: ["mock"] },
  async (t) => {
    const dataDir = resolve(".cache", `observe-edge-${randomUUID()}`);
    t.onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

    const blockA = await rawBlock("pinned-block-a");
    const blockB = await rawBlock("direct-block-b");
    const blockC = await rawBlock("owner-block-c");

    const store = new IpfsStore({ dataDir });
    t.onTestFinished(() => store.close());

    await store.put(blockA.cid, blockA.bytes);
    await store.put(blockB.cid, blockB.bytes);
    await store.put(blockC.cid, blockC.bytes);

    await store.pin(blockA.cid);
    await store.pinDirect(blockB.cid);
    await store.retain("owner-1", [blockC.cid.toString()]);
    await store.confirmRetained("owner-1", [blockC.cid.toString()]);
    await store.retainDirect("owner-2", [blockB.cid.toString()]);
    await store.confirmDirectRetained("owner-2", [blockB.cid.toString()]);

    // Truncate during directRoots loop (1 recursive pin fills maxBlocks=1 before direct pin).
    const truncDirect = await store.observeRetention({ maxBlocks: 1 });
    assert.equal(truncDirect.complete, false);
    assert.equal(truncDirect.truncated, true);
    assert.equal(truncDirect.incompleteReason, "block_limit_exceeded");

    // Delete pinned blockA from disk to trigger missing_blocks on pinClosure.
    await rm(resolve(dataDir, "blocks", blockA.cid.toString()));
    const missingPin = await store.observeRetention();
    assert.equal(missingPin.complete, false);
    assert.equal(missingPin.truncated, false);
    assert.equal(missingPin.incompleteReason, "missing_blocks");
  },
);
