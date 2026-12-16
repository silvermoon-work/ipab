import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
