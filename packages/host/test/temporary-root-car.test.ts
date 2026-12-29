import { buffer } from "node:stream/consumers";
import { Readable } from "node:stream";
import { CID } from "multiformats/cid";
import * as pb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { sha256 } from "multiformats/hashes/sha2";
import { expect, it, vi } from "vitest";
import {
  peekRootBlock,
  readRootBlock,
  sparseCar,
} from "../src/temporary-root-car.js";
import {
  encodeDirectory,
  exactLinks,
  totalSize,
} from "../src/temporary-root-dag-pb.js";

it(
  "copies just the first record and cancels without requesting another chunk",
  {
    tags: ["unit"],
  },
  async () => {
    const bytes = Buffer.from("target");
    const cid = CID.createV1(0x55, await sha256.digest(bytes));
    const first = await buffer(sparseCar(cid, [{ cid, bytes }]));
    const cancel = vi.fn();
    const finalizer = vi.fn();
    const split = first.length - 3;
    const rest = Buffer.concat([
      first.subarray(split),
      Buffer.alloc(1000, 0xff),
    ]);
    const result = await readRootBlock(
      {
        rootCid: cid.toString(),
        nodeCid: cid.toString(),
        cancel,
        bytes: (async function* () {
          try {
            yield await Promise.resolve(first.subarray(0, split));
            yield rest;
            throw new Error("Do not read past the first record");
          } finally {
            expect(cancel).toHaveBeenCalledOnce();
            finalizer();
          }
        })(),
      },
      cid,
    );

    expect(result.bytes).toEqual(new Uint8Array(bytes));
    expect(result.bytes.buffer).not.toBe(rest.buffer);
    expect(result.bytes.buffer.byteLength).toBe(
      cid.bytes.length + bytes.length,
    );
    expect(finalizer).toHaveBeenCalledOnce();
  },
);

it(
  "peeks only the root record and replays the CAR byte for byte on demand",
  { tags: ["unit"] },
  async () => {
    const bytes = Buffer.from("target");
    const cid = CID.createV1(0x55, await sha256.digest(bytes));
    const first = await buffer(sparseCar(cid, [{ cid, bytes }]));
    const tail = Buffer.from("remaining stream");
    const cancel = vi.fn();
    const readTail = vi.fn();
    const result = await peekRootBlock(
      {
        rootCid: cid.toString(),
        nodeCid: cid.toString(),
        cancel,
        bytes: (async function* () {
          yield await Promise.resolve(first.subarray(0, -3));
          yield Buffer.concat([first.subarray(-3), tail.subarray(0, 3)]);
          readTail();
          yield tail.subarray(3);
        })(),
      },
      cid,
      new AbortController().signal,
    );
    expect(result.block.bytes).toEqual(new Uint8Array(bytes));
    expect(readTail).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(await buffer(Readable.from(result.bytes))).toEqual(
      Buffer.concat([first, tail]),
    );
    expect(readTail).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  },
);

it(
  "cancels a truncated CAR without accepting the incomplete root record",
  {
    tags: ["unit"],
  },
  async () => {
    const bytes = Buffer.from("target");
    const cid = CID.createV1(0x55, await sha256.digest(bytes));
    const first = await buffer(sparseCar(cid, [{ cid, bytes }]));
    const cancel = vi.fn();
    await expect(
      readRootBlock(
        {
          rootCid: cid.toString(),
          nodeCid: cid.toString(),
          cancel,
          bytes: Readable.from([first.subarray(0, -1)]),
        },
        cid,
      ),
    ).rejects.toMatchObject({ code: "content.invalidGraph" });
    expect(cancel).toHaveBeenCalledOnce();
  },
);

it(
  "preserves exact Tsize above the safe-number range and rejects an overflowing DAG sum",
  { tags: ["unit"] },
  async () => {
    const cid = CID.createV1(0x55, await sha256.digest(new Uint8Array([1])));
    const link = { Hash: cid, Name: "shared", Tsize: (1n << 54n) + 1n };
    const data = new UnixFS({ type: "directory" }).marshal();
    const bytes = encodeDirectory(data, [link]);
    expect(exactLinks(bytes, pb.decode(bytes).Links)).toEqual([link]);
    expect(totalSize(bytes, [link, link])).toBe(
      BigInt(bytes.length) + 2n * link.Tsize,
    );
    expect(() =>
      totalSize(bytes, [{ ...link, Tsize: (1n << 64n) - 1n }]),
    ).toThrow(expect.objectContaining({ code: "content.invalidGraph" }));
  },
);
