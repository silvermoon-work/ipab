import {
  createWriter,
  headerLength,
  blockLength,
} from "@ipld/car/buffer-writer";
import * as dagPb from "@ipld/dag-pb";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import { bundleLimits, openBundle } from "@ipab/bundle";
import { bytes } from "./space.js";
import { HostError } from "./errors.js";

export async function contentCar(
  store: IpfsStore,
  roots: readonly string[],
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const blocks = new Map<string, { cid: CID; bytes: Uint8Array }>();
  let total = 0;
  const visit = async (cid: CID, depth: number): Promise<void> => {
    const key = cid.toV1().toString();
    if (blocks.has(key)) return;
    if (depth > bundleLimits.depth || blocks.size >= bundleLimits.blocks)
      throw new HostError("Publication DAG exceeds limits.");
    const value = await store.block.get(key, signal ? { signal } : {});
    if (value.byteLength > bundleLimits.blockBytes)
      throw new HostError("Publication block exceeds byte limit.");
    total += value.length;
    if (total > bundleLimits.bytes)
      throw new HostError("Publication exceeds byte budget.");
    blocks.set(key, { cid, bytes: value });
    if (cid.code === dagPb.code)
      for (const link of dagPb.decode(value).Links)
        await visit(link.Hash, depth + 1);
    else if (cid.code === dagCbor.code) {
      const scan = async (value: unknown): Promise<void> => {
        const link = CID.asCID(value);
        if (link) await visit(link, depth + 1);
        else if (Array.isArray(value))
          for (const item of value) await scan(item);
        else if (value && typeof value === "object")
          for (const item of Object.values(value)) await scan(item);
      };
      await scan(dagCbor.decode(value));
    }
  };
  const cids = [...new Set(roots)].map((root) => CID.parse(root));
  for (const cid of cids) await visit(cid, 0);
  const size =
    headerLength({ roots: cids }) +
    [...blocks.values()].reduce((sum, block) => sum + blockLength(block), 0);
  const writer = createWriter(new ArrayBuffer(size), { roots: cids });
  for (const block of blocks.values()) writer.write(block);
  return writer.close();
}

/**
 * Builds a CAR containing only the specified single blocks (non-recursive, e.g. UnixFS path
 * directory blocks) plus the full DAG closure of `recursiveRoots` (e.g. published target).
 */
export async function shallowContentCar(
  store: IpfsStore,
  directBlocks: readonly string[],
  recursiveRoots: readonly string[],
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const blocks = new Map<string, { cid: CID; bytes: Uint8Array }>();
  let total = 0;
  const recordSingle = async (cid: CID): Promise<Uint8Array> => {
    const key = cid.toV1().toString();
    const existing = blocks.get(key);
    if (existing) return existing.bytes;
    if (blocks.size >= bundleLimits.blocks)
      throw new HostError("Publication DAG exceeds limits.");
    const value = await store.block.get(key, signal ? { signal } : {});
    if (value.byteLength > bundleLimits.blockBytes)
      throw new HostError("Publication block exceeds byte limit.");
    total += value.length;
    if (total > bundleLimits.bytes)
      throw new HostError("Publication exceeds byte budget.");
    blocks.set(key, { cid: cid.toV1(), bytes: value });
    return value;
  };
  const visit = async (cid: CID, depth: number): Promise<void> => {
    const key = cid.toV1().toString();
    if (blocks.has(key)) return;
    if (depth > bundleLimits.depth || blocks.size >= bundleLimits.blocks)
      throw new HostError("Publication DAG exceeds limits.");
    const value = await recordSingle(cid);
    if (cid.code === dagPb.code)
      for (const link of dagPb.decode(value).Links)
        await visit(link.Hash, depth + 1);
    else if (cid.code === dagCbor.code) {
      const scan = async (item: unknown): Promise<void> => {
        const link = CID.asCID(item);
        if (link) await visit(link, depth + 1);
        else if (Array.isArray(item))
          for (const entry of item) await scan(entry);
        else if (item && typeof item === "object")
          for (const entry of Object.values(item)) await scan(entry);
      };
      await scan(dagCbor.decode(value));
    }
  };
  for (const root of [...new Set(recursiveRoots)])
    await visit(CID.parse(root), 0);
  for (const root of [...new Set(directBlocks)])
    await recordSingle(CID.parse(root));
  const cids = [...new Set([...directBlocks, ...recursiveRoots])].map((root) =>
    CID.parse(root).toV1(),
  );
  const size =
    headerLength({ roots: cids }) +
    [...blocks.values()].reduce((sum, block) => sum + blockLength(block), 0);
  const writer = createWriter(new ArrayBuffer(size), { roots: cids });
  for (const block of blocks.values()) writer.write(block);
  return writer.close();
}

export async function bundleJson(store: IpfsStore, root: string) {
  const bundle = await openBundle(CID.parse(root), {
    resolveCid: (cid) => store.block.get(cid.toString()),
  });
  const value: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      await bytes(await bundle.readFile(bundle.manifest.entry), 1024 * 1024),
    ),
  );
  return { bundle, value };
}
