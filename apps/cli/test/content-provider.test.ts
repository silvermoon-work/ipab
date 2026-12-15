import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as dagCbor from "@ipld/dag-cbor";
import { CarBlockIterator } from "@ipld/car/iterator";
import { contentCar, shallowContentCar } from "../src/content-provider.js";
import { frozenPublicationClosure, jsonBundle } from "../src/swarm.js";
import { swarmStateType } from "../src/swarm-meta.js";

describe("CAR content packaging", { tags: ["mock"] }, () => {
  let store: IpfsStore, root: string;
  beforeEach(async () => {
    store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    const bytes = new TextEncoder().encode("private network payload");
    const cid = CID.createV1(0x55, await sha256.digest(bytes));
    await store.put(cid, bytes);
    root = cid.toString();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
  });
  it("walks nested linked data and deduplicates roots without treating ordinary values as dependencies", async () => {
    const bytes = dagCbor.encode({
      nested: [
        { link: CID.parse(root) },
        CID.parse(root),
        {},
        null,
        false,
        "not a CID link",
      ],
    });
    const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
    await store.put(cid, bytes);
    const car = await CarBlockIterator.fromBytes(
      await contentCar(store, [cid.toString(), cid.toString()]),
    );
    expect((await car.getRoots()).map((value) => value.toString())).toEqual([
      cid.toString(),
    ]);
    const blocks: string[] = [];
    for await (const block of car) blocks.push(block.cid.toString());
    expect(blocks).toEqual(expect.arrayContaining([root, cid.toString()]));
    expect(blocks).toHaveLength(2);
  });

  it("collects the complete published content closure for a legacy publication", async () => {
    const put = async (value: unknown) => {
      const bytes = dagCbor.encode(value);
      const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
      await store.put(cid, bytes);
      return cid;
    };
    const type = { contentType: "application/json" };
    const payload = await jsonBundle(store, type, {
      message: "published payload",
    });
    const state = await jsonBundle(store, swarmStateType, {
      v: 6,
      configUrl: "https://scope.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb",
      templatePath: "templates",
      registryPath: "registry",
      skillPath: "skills",
      names: { payload },
    });
    const publication = await put({ v: 1, state: CID.parse(state) });
    const roots = await frozenPublicationClosure(store, publication.toString());
    expect(roots).toEqual(
      expect.arrayContaining([publication.toString(), payload]),
    );
  });

  it("handles shallowContentCar DAG-CBOR recursion", async () => {
    const cborBytes = dagCbor.encode({
      items: [{ ref: CID.parse(root) }, "plain"],
      obj: { nested: CID.parse(root) },
    });
    const cborCid = CID.createV1(dagCbor.code, await sha256.digest(cborBytes));
    await store.put(cborCid, cborBytes);

    const car = await shallowContentCar(
      store,
      [root, cborCid.toString()],
      [cborCid.toString()],
      AbortSignal.timeout(5_000),
    );
    const reader = await CarBlockIterator.fromBytes(car);
    const cids: string[] = [];
    for await (const block of reader) cids.push(block.cid.toV1().toString());
    expect(cids).toContain(root);
    expect(cids).toContain(cborCid.toString());
  });

  it("enforces per-block byte limits in contentCar and shallowContentCar", async () => {
    const oversized = new Uint8Array(1024);
    const fakeStore = IpfsStore.fromClient({
      block: {
        get: () => Promise.resolve(oversized),
      },
    });
    const fakeBlock = vi
      .spyOn(fakeStore.block, "get")
      .mockResolvedValue(new Uint8Array(2 * 1024 * 1024 + 1));
    await expect(contentCar(fakeStore, [root])).rejects.toThrow(
      "block exceeds byte limit",
    );
    await expect(shallowContentCar(fakeStore, [root], [])).rejects.toThrow(
      "block exceeds byte limit",
    );
    fakeBlock.mockRestore();
    await fakeStore.close();

    // Cover contentCar with AbortSignal and dagPb recursion
    const carWithSignal = await contentCar(
      store,
      [root],
      AbortSignal.timeout(5_000),
    );
    expect(carWithSignal.byteLength).toBeGreaterThan(0);
  });
});
