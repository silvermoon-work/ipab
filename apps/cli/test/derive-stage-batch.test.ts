import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { openBundle } from "@ipab/bundle";
import { IpfsStore, type StagedBlock } from "@ipab/ipfs-store";
import { HostError } from "../src/errors.js";
import { Ownership } from "../src/history.js";
import { ContextHandler } from "../src/ipc.js";
import {
  CHUNK_BYTES,
  DeriveStageBatcher,
  OutputSpace,
  deriveBundle,
} from "../src/space.js";
import { State } from "../src/state.js";

const utf8 = new TextEncoder();

const noteType = {
  contentType: "application/json",
  schema: { type: "object" },
} as const;

async function rawCid(bytes: Uint8Array): Promise<CID> {
  return CID.createV1(0x55, await sha256.digest(bytes));
}

describe(
  "BUG-024: DeriveStageBatcher bounded deduplicated batch staging",
  { tags: ["unit"] },
  () => {
    it("coalesces identical CIDs, snapshots bytes against caller mutation, and flushes final partial batch", async () => {
      const batches: StagedBlock[][] = [];
      const batcher = new DeriveStageBatcher(
        (blocks) => {
          batches.push(blocks.map((b) => ({ cid: b.cid, bytes: b.bytes })));
          return Promise.resolve();
        },
        { maxBlocks: 8, maxBytes: 1024 },
      );

      const mutable = new Uint8Array([121]);
      const cidY = await rawCid(mutable);
      for (let i = 0; i < 20; i += 1) {
        await batcher.enqueue(cidY, mutable);
      }
      // Mutate caller buffer after enqueue; snapshot must remain intact.
      mutable[0] = 0;
      expect(batcher.queuedBlocks).toBe(1);
      expect(batcher.queuedBytes).toBe(1);
      expect(batches).toHaveLength(0);

      await batcher.flush();
      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(1);
      expect(batches[0]![0]!.cid.toString()).toBe(cidY.toString());
      expect(Array.from(batches[0]![0]!.bytes)).toEqual([121]);
      expect(batcher.queuedBlocks).toBe(0);
      expect(batcher.queuedBytes).toBe(0);

      // Flushing when empty is a no-op.
      await batcher.flush();
      expect(batches).toHaveLength(1);
    });

    it("flushes on count threshold and byte threshold, and stages oversized legal blocks directly in order", async () => {
      const batches: StagedBlock[][] = [];
      const batcher = new DeriveStageBatcher(
        (blocks) => {
          batches.push([...blocks]);
          return Promise.resolve();
        },
        { maxBlocks: 3, maxBytes: 10 },
      );

      // 3 distinct 2-byte blocks hit maxBlocks === 3 -> immediate flush.
      const b1 = utf8.encode("aa");
      const b2 = utf8.encode("bb");
      const b3 = utf8.encode("cc");
      await batcher.enqueue(await rawCid(b1), b1);
      await batcher.enqueue(await rawCid(b2), b2);
      expect(batches).toHaveLength(0);
      await batcher.enqueue(await rawCid(b3), b3);
      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(3);

      // 6-byte block + 5-byte block exceeds maxBytes (10) -> flushes [6B] before enqueueing [5B].
      const b4 = utf8.encode("123456");
      const b5 = utf8.encode("abcde");
      await batcher.enqueue(await rawCid(b4), b4);
      expect(batches).toHaveLength(1);
      await batcher.enqueue(await rawCid(b5), b5);
      expect(batches).toHaveLength(2);
      expect(batches[1]!.map((b) => b.bytes.byteLength)).toEqual([6]);
      expect(batcher.queuedBlocks).toBe(1);
      expect(batcher.queuedBytes).toBe(5);

      // Oversized 12-byte legal block (> maxBytes 10) flushes pending [5B] first, then stages [12B] directly.
      const big = utf8.encode("0123456789ab");
      await batcher.enqueue(await rawCid(big), big);
      expect(batches).toHaveLength(4);
      expect(batches[2]!.map((b) => b.bytes.byteLength)).toEqual([5]);
      expect(batches[3]!.map((b) => b.bytes.byteLength)).toEqual([12]);
      expect(batcher.queuedBlocks).toBe(0);
      expect(batcher.queuedBytes).toBe(0);

      // Empty block (0 bytes) + trailing partial batch.
      const empty = new Uint8Array(0);
      const b6 = utf8.encode("z");
      await batcher.enqueue(await rawCid(empty), empty);
      await batcher.enqueue(await rawCid(b6), b6);
      expect(batcher.queuedBlocks).toBe(2);
      await batcher.flush();
      expect(batches).toHaveLength(5);
      expect(batches[4]!.map((b) => b.bytes.byteLength)).toEqual([0, 1]);
    });

    it("fails closed on duplicate CID byte collision and blocks subsequent operations", async () => {
      const sink = vi.fn(async () => {});
      const batcher = new DeriveStageBatcher(sink, {
        maxBlocks: 8,
        maxBytes: 1024,
      });

      const a = utf8.encode("hello");
      const cidA = await rawCid(a);
      await batcher.enqueue(cidA, a);

      // Differing bytes (same length and differing length) for the same CID must fail closed.
      await expect(
        batcher.enqueue(cidA, utf8.encode("world")),
      ).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        phase: "validation",
      });
      await expect(batcher.flush()).rejects.toThrow("already failed");
      await expect(batcher.enqueue(cidA, a)).rejects.toThrow("already failed");
      expect(sink).not.toHaveBeenCalled();

      // Differing byteLength collision path.
      const batcher2 = new DeriveStageBatcher(sink, {
        maxBlocks: 8,
        maxBytes: 1024,
      });
      await batcher2.enqueue(cidA, a);
      await expect(
        batcher2.enqueue(cidA, utf8.encode("longer-payload")),
      ).rejects.toMatchObject({
        code: "OPERATION_FAILED",
        phase: "validation",
      });
    });

    it("honors pre-abort and mid-flush abort without clearing failed batch or allowing late flush", async () => {
      const preAborted = new AbortController();
      const preReason = new HostError(
        "Pre-aborted derive.",
        1,
        "OPERATION_ABORTED",
        "execution",
      );
      preAborted.abort(preReason);
      const sinkNever = vi.fn(async () => {});
      const batcherPre = new DeriveStageBatcher(sinkNever, {
        signal: preAborted.signal,
      });
      const b = utf8.encode("x");
      await expect(batcherPre.enqueue(await rawCid(b), b)).rejects.toBe(
        preReason,
      );
      expect(sinkNever).not.toHaveBeenCalled();

      // Mid-flush abort preserves exact abort reason and prevents late flush.
      const midController = new AbortController();
      const midReason = new HostError(
        "Aborted mid-flush.",
        1,
        "OPERATION_ABORTED",
        "execution",
      );
      const sinkAbort = vi.fn(() => {
        midController.abort(midReason);
        return Promise.resolve();
      });
      const batcherMid = new DeriveStageBatcher(sinkAbort, {
        maxBlocks: 1,
        maxBytes: 1024,
        signal: midController.signal,
      });
      await expect(batcherMid.enqueue(await rawCid(b), b)).rejects.toBe(
        midReason,
      );
      expect(batcherMid.queuedBlocks).toBe(1);
      await expect(batcherMid.flush()).rejects.toBe(midReason);
      expect(sinkAbort).toHaveBeenCalledTimes(1);
    });
  },
);

describe(
  "BUG-024: deriveBundle batch staging failure, abort, retry, and streaming isolation",
  { tags: ["mock"] },
  () => {
    let work: string;
    let state: State;
    let store: IpfsStore;
    let owner: Ownership;
    let sourceCid: string;

    beforeEach(async () => {
      await mkdir(resolve(".test-work"), { recursive: true });
      work = await mkdtemp(join(resolve(".test-work"), "derive-batch-mock-"));
      state = new State(join(work, "state"));
      store = new IpfsStore({
        backend: "local",
        dataDir: join(work, "blocks"),
      });
      owner = await Ownership.create(state, store, "batch-owner", "batch-run");

      const seed = new OutputSpace(store, owner, "seed-batch");
      await seed.write(
        ".bundle.yaml",
        ReadableStream.from([
          utf8.encode(
            'title: "Batch Test"\nentry: "entry.json"\ntype: ".bundle-type.yaml"\n',
          ),
        ]),
      );
      await seed.write(
        ".bundle-type.yaml",
        ReadableStream.from([utf8.encode(JSON.stringify(noteType))]),
      );
      await seed.write(
        "entry.json",
        ReadableStream.from([utf8.encode(JSON.stringify({ v: 1 }))]),
      );
      sourceCid = await seed.finalize();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await owner.release();
      await store.close();
      state.close();
      await rm(work, { recursive: true, force: true });
    });

    it("handles empty, multi-chunk, and duplicate replacement files via stageBlocks while preserving distinct paths", async () => {
      const stageBlocksSpy = vi.spyOn(store, "stageBlocks");
      const multiChunk = new Uint8Array(CHUNK_BYTES * 5 + 37);
      for (let i = 0; i < multiChunk.length; i += 1) {
        multiChunk[i] = i % 251;
      }

      const replacements: Record<string, Uint8Array> = {
        "resources/empty.bin": new Uint8Array(0),
        "resources/large.bin": multiChunk,
      };
      for (let i = 0; i < 16; i += 1) {
        replacements[`resources/dup/${String(i).padStart(2, "0")}.txt`] =
          new Uint8Array([121]);
      }

      const derivedCid = await deriveBundle(
        sourceCid,
        replacements,
        store,
        owner,
      );
      expect(stageBlocksSpy).toHaveBeenCalled();

      const opened = await openBundle(CID.parse(derivedCid), {
        resolveCid: (cid, opts) => store.block.get(cid.toV1().toString(), opts),
      });
      expect(opened.files).toContain("resources/empty.bin");
      expect(opened.files).toContain("resources/large.bin");
      for (let i = 0; i < 16; i += 1) {
        expect(opened.files).toContain(
          `resources/dup/${String(i).padStart(2, "0")}.txt`,
        );
      }

      const readLarge = await store.read(`${derivedCid}/resources/large.bin`);
      expect(readLarge.type).toBe("file");
      if (readLarge.type === "file") {
        const chunks: Uint8Array[] = [];
        for await (const c of readLarge.content()) chunks.push(c);
        const combined = Buffer.concat(chunks);
        expect(combined.byteLength).toBe(multiChunk.byteLength);
        expect(Buffer.compare(combined, multiChunk)).toBe(0);
      }
    });

    it("fails cleanly during stageBlocks flush without finalize/provenance, releases temp hold, and allows fresh retry", async () => {
      const provenance: string[] = [];
      const output = new OutputSpace(store, owner, "run-retry");
      const handler = new ContextHandler({
        store,
        owner,
        output,
        appCid: sourceCid,
        onDerivedBundle: (cid) => provenance.push(cid),
      });

      const finishSpy = vi.spyOn(store, "finishImport");
      const stageError = new HostError(
        "Simulated staging flush failure.",
        1,
        "OPERATION_FAILED",
        "storage",
      );
      const origStageBlocks = store.stageBlocks.bind(store);
      let failOnce = true;
      vi.spyOn(store, "stageBlocks").mockImplementation(
        async (session, blocks, options) => {
          if (failOnce) {
            failOnce = false;
            throw stageError;
          }
          return origStageBlocks(session, blocks, options);
        },
      );

      const liveSignal = new AbortController().signal;
      await expect(
        handler.handle(
          "deriveBundle",
          {
            inputCid: sourceCid,
            replacements: { "resources/a.txt": utf8.encode("alpha") },
          },
          liveSignal,
        ),
      ).rejects.toBe(stageError);

      expect(finishSpy).not.toHaveBeenCalled();
      expect(provenance).toHaveLength(0);
      expect(
        state.holds().filter((h) => h.owner.includes(":derive:")),
      ).toHaveLength(0);

      // Fresh subsequent retry succeeds cleanly.
      const retryCid = await handler.handle(
        "deriveBundle",
        {
          inputCid: sourceCid,
          replacements: { "resources/a.txt": utf8.encode("alpha") },
        },
        liveSignal,
      );
      expect(typeof retryCid).toBe("string");
      expect(provenance).toEqual([retryCid]);
      expect(
        state.holds().filter((h) => h.owner.includes(":derive:")),
      ).toHaveLength(0);
    });

    it("aborts during stageBlocks flush preserving caller abort reason and cleaning up temp hold", async () => {
      const controller = new AbortController();
      const abortReason = new HostError(
        "Caller aborted flush.",
        1,
        "OPERATION_ABORTED",
        "execution",
      );
      const finishSpy = vi.spyOn(store, "finishImport");
      vi.spyOn(store, "stageBlocks").mockImplementation(() => {
        controller.abort(abortReason);
        return Promise.resolve();
      });

      await expect(
        deriveBundle(
          sourceCid,
          { "resources/b.txt": utf8.encode("beta") },
          store,
          owner,
          controller.signal,
        ),
      ).rejects.toBe(abortReason);
      expect(finishSpy).not.toHaveBeenCalled();
      expect(
        state.holds().filter((h) => h.owner.includes(":derive:")),
      ).toHaveLength(0);
    });

    it("keeps regular streaming OutputSpace.write immediately staging via store.stageBlock", async () => {
      const stageBlockSpy = vi.spyOn(store, "stageBlock");
      const stageBlocksSpy = vi.spyOn(store, "stageBlocks");
      const streamOutput = new OutputSpace(store, owner, "stream-regular");

      const cid = await streamOutput.write(
        "streamed.txt",
        ReadableStream.from([utf8.encode("immediate-stage")]),
      );
      expect(cid).toBeTruthy();
      expect(stageBlockSpy).toHaveBeenCalledTimes(1);
      expect(stageBlocksSpy).not.toHaveBeenCalled();
    });
  },
);
