import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { encodeDagCbor } from "@silvermoon-work/ipfs-payload/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "../src/index.js";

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

describe(
  "Retention pin/pinDirect re-pin phase preservation",
  { tags: ["unit"] },
  () => {
    it("preserves pinned status when re-pinning an already-pinned root fails or aborts during prepare", async () => {
      const dataDir = await makeTempDir("ipab-ipfs-bug-pin-");
      const store = new IpfsStore({ dataDir });
      try {
        const bytes = new TextEncoder().encode("already-pinned-block");
        const cid = await rawBlock(bytes);
        await store.put(cid, bytes);
        await store.pin(cid);

        expect(store.pins()).toEqual([cid.toV1().toString()]);
        expect((await store.usage()).pinnedBytes).toBe(bytes.byteLength);

        // Abort right after phase 1 ("hold") completes, before runPrepare finishes.
        const controller = new AbortController();
        const store2 = new IpfsStore({
          dataDir,
          onCoordinationEvent(event) {
            if (event.op === "pin" && event.phase === "hold") {
              controller.abort(new Error("transient abort before prepare"));
            }
          },
        });
        try {
          await expect(
            store2.pin(cid, { signal: controller.signal }),
          ).rejects.toThrow("transient abort before prepare");

          // The root was ALREADY pinned before the failed re-pin; it must remain in pins() and usage().
          expect(store2.pins()).toEqual([cid.toV1().toString()]);
          expect((await store2.usage()).pinnedBytes).toBe(bytes.byteLength);
        } finally {
          await store2.close();
        }
      } finally {
        await store.close();
      }
    });

    it("preserves directPinned status when re-pinning an already-directPinned root fails or aborts during prepare", async () => {
      const dataDir = await makeTempDir("ipab-ipfs-bug-pindirect-");
      const store = new IpfsStore({ dataDir });
      try {
        const bytes = new TextEncoder().encode("already-direct-pinned-block");
        const cid = await rawBlock(bytes);
        await store.put(cid, bytes);
        await store.pinDirect(cid);

        expect(store.directPins()).toEqual([cid.toV1().toString()]);
        expect((await store.usage()).pinnedBytes).toBe(bytes.byteLength);

        const controller = new AbortController();
        const store2 = new IpfsStore({
          dataDir,
          onCoordinationEvent(event) {
            if (event.op === "pinDirect" && event.phase === "hold") {
              controller.abort(
                new Error("transient abort before prepareDirect"),
              );
            }
          },
        });
        try {
          await expect(
            store2.pinDirect(cid, { signal: controller.signal }),
          ).rejects.toThrow("transient abort before prepareDirect");

          expect(store2.directPins()).toEqual([cid.toV1().toString()]);
          expect((await store2.usage()).pinnedBytes).toBe(bytes.byteLength);
        } finally {
          await store2.close();
        }
      } finally {
        await store.close();
      }
    });
  },
);

describe(
  "ARCH-010: staged blocks never upgraded to pin-pending by reconcile or left poisoning gc()",
  { tags: ["unit"] },
  () => {
    it("does not upgrade staged incomplete parent blocks to pin-pending during reconcile and allows gc() before and after discardImport()", async () => {
      const dataDir = await makeTempDir("ipab-ipfs-arch010-");
      const store = new IpfsStore({ dataDir });
      try {
        const ownerBytes = new TextEncoder().encode("healthy-owner-block");
        const ownerCid = await rawBlock(ownerBytes);
        const orphanBytes = new TextEncoder().encode("orphan-garbage");
        const orphanCid = await rawBlock(orphanBytes);
        const missingChildBytes = new TextEncoder().encode("missing-child");
        const missingChildCid = await rawBlock(missingChildBytes);
        const parentBytes = encodeDagCbor({ child: missingChildCid });
        const parentCid = CID.createV1(0x71, await sha256.digest(parentBytes));

        await store.put(ownerCid, ownerBytes);
        await store.put(orphanCid, orphanBytes);
        await store.retain("healthy-owner", [ownerCid.toString()]);
        await store.confirmRetained("healthy-owner", [ownerCid.toString()]);

        // Stage parent block before its child has arrived.
        await store.stageBlock("import-session", parentCid, parentBytes);

        // Concurrent reconcile from another owner must NOT upgrade staged parent to pin-pending.
        await store.reconcile("healthy-owner", [ownerCid.toString()]);

        const db = new DatabaseSync(
          join(dataDir, "retention", "retention.sqlite"),
          { readOnly: true },
        );
        try {
          expect(
            db
              .prepare("SELECT phase FROM pins WHERE cid=?")
              .get(parentCid.toString())?.phase,
          ).toBe("staged");
        } finally {
          db.close();
        }

        // GC while staged succeeds, reclaims orphan, and keeps staged parent + healthy owner.
        const gcWhileStaged = await store.gc();
        expect(gcWhileStaged).toEqual({
          removedBlocks: 1,
          reclaimedBytes: orphanBytes.byteLength,
        });
        expect(await store.block.get(parentCid.toString())).toEqual(
          parentBytes,
        );

        // Discarding the incomplete import cleans up the staged pin and lets GC reclaim parent.
        await store.discardImport("import-session");
        const dbAfterDiscard = new DatabaseSync(
          join(dataDir, "retention", "retention.sqlite"),
          { readOnly: true },
        );
        try {
          expect(
            dbAfterDiscard
              .prepare("SELECT phase FROM pins WHERE cid=?")
              .get(parentCid.toString()),
          ).toBeUndefined();
        } finally {
          dbAfterDiscard.close();
        }

        const gcAfterDiscard = await store.gc();
        expect(gcAfterDiscard).toEqual({
          removedBlocks: 1,
          reclaimedBytes: parentBytes.byteLength,
        });
      } finally {
        await store.close();
      }
    });

    it("rolls back transient pin-pending on failed ownerless pin/pinDirect/finishImport so gc() is not blocked", async () => {
      const dataDir = await makeTempDir("ipab-ipfs-arch010-pin-");
      const store = new IpfsStore({ dataDir });
      try {
        const orphanBytes = new TextEncoder().encode("reclaimable-orphan");
        const orphanCid = await rawBlock(orphanBytes);
        const missingChildBytes = new TextEncoder().encode("absent-child");
        const missingChildCid = await rawBlock(missingChildBytes);
        const parentBytes = encodeDagCbor({ child: missingChildCid });
        const parentCid = CID.createV1(0x71, await sha256.digest(parentBytes));

        await store.put(orphanCid, orphanBytes);
        await store.put(parentCid, parentBytes);

        // Failed ownerless pin() must not leave pin-pending poisoning gc().
        await expect(store.pin(parentCid)).rejects.toMatchObject({
          code: "retention_unfinished",
        });
        await expect(store.pinDirect(missingChildCid)).rejects.toMatchObject({
          code: "retention_unfinished",
        });

        // Failed ownerless finishImport() restores staged phase and cleans up after discardImport().
        await store.stageBlock("orphan-import", parentCid, parentBytes);
        await expect(
          store.finishImport("orphan-import", parentCid),
        ).rejects.toMatchObject({ code: "retention_unfinished" });
        await store.discardImport("orphan-import");

        const gcResult = await store.gc();
        expect(gcResult).toEqual({
          removedBlocks: 2,
          reclaimedBytes: orphanBytes.byteLength + parentBytes.byteLength,
        });
      } finally {
        await store.close();
      }
    });
  },
);
