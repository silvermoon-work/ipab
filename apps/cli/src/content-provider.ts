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
import { publicUrl } from "./config.js";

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
 * Builds a CAR containing only the specified single blocks (non-recursive, e.g. v7 path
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

/** Explicit upload bridge, not a Store backend or daemon lifecycle controller. */
export async function provideContent(
  store: IpfsStore,
  roots: readonly string[],
  endpoint: string,
  fetcher: typeof fetch = fetch,
  authorizationToken?: string,
  retainedRoots: readonly string[] = roots,
  signal?: AbortSignal,
): Promise<void> {
  const url = new URL(publicUrl(endpoint));
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    throw new HostError(
      "Kubo provider must use HTTPS or account-local loopback HTTP.",
    );
  const car = await contentCar(store, roots, signal);
  const owner = `publication:${roots[0]!}`;
  store.registerOwner(owner, retainedRoots);
  await store.retain(owner, retainedRoots, signal ? { signal } : {});
  await store.confirmRetained(owner, retainedRoots, signal ? { signal } : {});
  const data = new FormData();
  data.append("file", new Blob([Uint8Array.from(car)]), "content.car");
  const response = await fetcher(
    `${url.toString().replace(/\/$/, "")}/api/v0/dag/import?pin-roots=true`,
    {
      method: "POST",
      ...(authorizationToken
        ? { headers: { authorization: `Bearer ${authorizationToken}` } }
        : {}),
      body: data,
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok || !response.body)
    throw new HostError(
      `Content provider import failed (HTTP ${response.status}); HEAD was not changed.`,
    );
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    await bytes(response.body, 256 * 1024),
  );
  const accepted = new Set<string>();
  for (const line of text.trim().split(/\r?\n/)) {
    const item = JSON.parse(line) as {
      Root?: { Cid?: { "/"?: string }; PinErrorMsg?: string };
      ErrMsg?: string;
    };
    if (item.ErrMsg || item.Root?.PinErrorMsg)
      throw new HostError("Content provider failed to pin imported roots.");
    if (item.Root?.Cid?.["/"])
      accepted.add(CID.parse(item.Root.Cid["/"]).toV1().toString());
  }
  if (roots.some((root) => !accepted.has(CID.parse(root).toV1().toString())))
    throw new HostError(
      "Content provider did not confirm every imported/pinned root; HEAD was not changed.",
    );
}

/**
 * Shallow provider bridge for v7 UnixFS root updates:
 * - Retains `directBlocks` directly (non-recursively) and `recursiveRoots` recursively in local Store.
 * - Imports a shallow CAR into Kubo with `pin-roots=false`.
 * - Calls `/api/v0/pin/add?recursive=false` for each direct path directory block,
 *   and `/api/v0/pin/add?recursive=true` for each recursive content root.
 */
export async function provideShallowContent(
  store: IpfsStore,
  options: {
    directBlocks: readonly string[];
    recursiveRoots: readonly string[];
    retainedDirect?: readonly string[];
    retainedRecursive?: readonly string[];
    endpoint: string;
    fetcher?: typeof fetch;
    authorizationToken?: string;
    owner?: string;
    signal?: AbortSignal;
  },
): Promise<void> {
  const {
    directBlocks,
    recursiveRoots,
    endpoint,
    fetcher = fetch,
    authorizationToken,
    signal,
  } = options;
  const retainedDirect = options.retainedDirect ?? directBlocks;
  const retainedRecursive = options.retainedRecursive ?? recursiveRoots;
  const url = new URL(publicUrl(endpoint));
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    throw new HostError(
      "Kubo provider must use HTTPS or account-local loopback HTTP.",
    );
  const car = await shallowContentCar(
    store,
    directBlocks,
    recursiveRoots,
    signal,
  );
  const owner =
    options.owner ??
    `publication:${directBlocks[0] ?? recursiveRoots[0] ?? "empty"}`;
  const retainOptions = signal ? { signal } : {};
  if (retainedDirect.length) {
    store.registerDirectOwner(owner, retainedDirect);
    await store.retainDirect(owner, retainedDirect, retainOptions);
    await store.confirmDirectRetained(owner, retainedDirect, retainOptions);
  }
  if (retainedRecursive.length) {
    store.registerOwner(owner, retainedRecursive);
    await store.retain(owner, retainedRecursive, retainOptions);
    await store.confirmRetained(owner, retainedRecursive, retainOptions);
  }
  const base = url.toString().replace(/\/$/, "");
  const headers = authorizationToken
    ? { authorization: `Bearer ${authorizationToken}` }
    : undefined;
  const requestSignal = () =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
  const data = new FormData();
  data.append("file", new Blob([Uint8Array.from(car)]), "content.car");
  const response = await fetcher(`${base}/api/v0/dag/import?pin-roots=false`, {
    method: "POST",
    ...(headers ? { headers } : {}),
    body: data,
    redirect: "error",
    signal: requestSignal(),
  });
  if (!response.ok || !response.body)
    throw new HostError(
      `Content provider import failed (HTTP ${response.status}); HEAD was not changed.`,
    );
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    await bytes(response.body, 256 * 1024),
  );
  for (const line of text.trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const item = JSON.parse(line) as { ErrMsg?: string };
    if (item.ErrMsg)
      throw new HostError("Content provider failed to import shallow blocks.");
  }
  const pinOne = async (cid: string, recursive: boolean) => {
    const pinResponse = await fetcher(
      `${base}/api/v0/pin/add?arg=${encodeURIComponent(cid)}&recursive=${recursive ? "true" : "false"}`,
      {
        method: "POST",
        ...(headers ? { headers } : {}),
        redirect: "error",
        signal: requestSignal(),
      },
    );
    if (!pinResponse.ok || !pinResponse.body)
      throw new HostError(
        `Content provider pin failed for ${cid} (HTTP ${pinResponse.status}); HEAD was not changed.`,
      );
    await bytes(pinResponse.body, 64 * 1024);
  };
  for (const cid of [...new Set(directBlocks)])
    await pinOne(CID.parse(cid).toV1().toString(), false);
  for (const cid of [...new Set(recursiveRoots)])
    await pinOne(CID.parse(cid).toV1().toString(), true);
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
