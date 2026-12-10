import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import { readCatStream } from "../src/swarm-fs-core.js";
import { importFiles } from "./helpers.js";

describe("readCatStream edge cases", { tags: ["unit"] }, () => {
  let root: string | undefined;
  let store: IpfsStore | undefined;

  afterEach(async () => {
    await store?.close();
    store = undefined;
    if (root) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  async function collect(iter: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of iter) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  it("slices multi-chunk UnixFS files across chunk boundaries and rejects directories", async () => {
    root = await mkdtemp(join(tmpdir(), "ipab-cat-stream-"));
    store = new IpfsStore({ backend: "local", dataDir: join(root, "blocks") });

    // Create a >512 KiB file so UnixFS splits into multiple 256 KiB chunks
    const size = 600_000;
    const big = new Uint8Array(size);
    for (let i = 0; i < size; i++) big[i] = i & 0xff;
    const dirCid = await importFiles(store, { "big.bin": big });
    const dirNode = await store.read(dirCid);
    expect(dirNode.type).toBe("directory");
    let fileCid = "";
    if (dirNode.type === "directory") {
      for await (const entry of dirNode.entries()) {
        if (entry.name === "big.bin") fileCid = entry.cid.toString();
      }
    }
    expect(fileCid).toBeTruthy();

    // Offset skipping past first chunk + limit crossing chunk boundary
    const sliced = await collect(
      readCatStream(store, fileCid, "file", { offset: 300_000, limit: 1024 }),
    );
    expect(sliced.byteLength).toBe(1024);
    expect(sliced.equals(Buffer.from(big.subarray(300_000, 301_024)))).toBe(
      true,
    );

    // Offset past EOF returns empty
    const emptyFile = await collect(
      readCatStream(store, fileCid, "file", { offset: size + 100 }),
    );
    expect(emptyFile.byteLength).toBe(0);

    // Calling readCatStream with kind="file" on a directory CID throws IS_DIRECTORY
    await expect(
      collect(readCatStream(store, dirCid, "file")),
    ).rejects.toMatchObject({ code: "IS_DIRECTORY" });

    // Raw block offset/limit and offset >= byteLength
    const rawBytes = new TextEncoder().encode("0123456789");
    const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes)).toString();
    await store.put(CID.parse(rawCid), rawBytes);

    const rawSlice = await collect(
      readCatStream(store, rawCid, "raw", { offset: 3, limit: 4 }),
    );
    expect(rawSlice.toString("utf8")).toBe("3456");

    const rawEmpty = await collect(
      readCatStream(store, rawCid, "raw", { offset: 100 }),
    );
    expect(rawEmpty.byteLength).toBe(0);

    // Aborted signal throws
    const aborted = new AbortController();
    aborted.abort(new Error("aborted-cat"));
    await expect(
      collect(readCatStream(store, rawCid, "raw", { signal: aborted.signal })),
    ).rejects.toThrow();
  });
});
