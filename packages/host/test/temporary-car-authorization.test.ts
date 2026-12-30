import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { CarWriter } from "@ipld/car";
import * as pb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { expect, it, vi } from "vitest";
import { authorizeCar } from "../src/temporary-car-authorization.js";

async function block(code: number, bytes: Uint8Array) {
  return { cid: CID.createV1(code, await sha256.digest(bytes)), bytes };
}

async function car(root: CID, blocks: { cid: CID; bytes: Uint8Array }[]) {
  const { writer, out } = CarWriter.create([root]);
  const write = async () => {
    for (const value of blocks) await writer.put(value);
    await writer.close();
  };
  const [bytes] = await Promise.all([buffer(Readable.from(out)), write()]);
  return bytes;
}

it(
  "preserves input bytes and reads the remaining CAR on demand",
  { tags: ["unit"] },
  async () => {
    const leaf = await block(0x55, Buffer.alloc(60, 1));
    const first = await car(leaf.cid, [leaf]);
    const both = await car(leaf.cid, [leaf, leaf]);
    const tail = vi.fn();
    const source = (async function* () {
      yield await Promise.resolve(first);
      tail();
      yield both.subarray(first.length);
    })();
    const checked = authorizeCar(
      source,
      new Set(),
      new AbortController().signal,
    );
    expect((await checked.bytes.next()).value).toEqual(first);
    expect(tail).not.toHaveBeenCalled();
    expect(checked.root()).toBeUndefined();
    expect(await buffer(Readable.from(checked.bytes))).toEqual(
      both.subarray(first.length),
    );
    expect(checked.root()).toBe(leaf.cid.toString());
  },
);

it(
  "checks omitted roots and descendants before reporting normal EOF",
  { tags: ["unit"] },
  async () => {
    const leaf = await block(0x55, Buffer.from("target"));
    const root = await block(
      pb.code,
      pb.encode({ Links: [{ Hash: leaf.cid, Name: "child", Tsize: 6 }] }),
    );
    for (const [bytes, allowed] of [
      [await car(root.cid, []), root.cid],
      [await car(root.cid, [root]), leaf.cid],
    ] as const) {
      const signal = new AbortController().signal;
      const denied = authorizeCar(Readable.from([bytes]), new Set(), signal);
      await expect(buffer(Readable.from(denied.bytes))).rejects.toMatchObject({
        code: "temporaryRoot.forbidden",
      });
      expect(denied.root()).toBeUndefined();
      const accepted = authorizeCar(
        Readable.from([bytes]),
        new Set([allowed.toString()]),
        signal,
      );
      expect(await buffer(Readable.from(accepted.bytes))).toEqual(bytes);
      expect(accepted.root()).toBe(root.cid.toString());
    }
  },
);

it(
  "rejects a truncated frame and bounds oversized frames before decoding",
  { tags: ["unit"] },
  async () => {
    const leaf = await block(0x55, Buffer.from("target"));
    const bytes = await car(leaf.cid, [leaf]);
    for (const [source, code] of [
      [bytes.subarray(0, -1), "content.invalidGraph"],
      [Uint8Array.of(0xff, 0xff, 0xff, 0x7f), "temporaryRoot.limit"],
    ] as const) {
      const checked = authorizeCar(
        Readable.from([source]),
        new Set(),
        new AbortController().signal,
      );
      await expect(buffer(Readable.from(checked.bytes))).rejects.toMatchObject({
        code,
      });
      expect(checked.root()).toBeUndefined();
    }
  },
);
