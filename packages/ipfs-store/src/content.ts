import { unixfs } from "@helia/unixfs";
import { MemoryBlockstore } from "blockstore-core";
import {
  type ExportContentOptions,
  exporter,
  type UnixFSEntry,
} from "ipfs-unixfs-exporter";
import { CID } from "multiformats/cid";
import { acquireBlock, contentLinks } from "./dag.js";
import { composeSignals } from "./signals.js";
import { ContentError } from "./errors.js";
import type { IpfsClient } from "./gateway.js";

export interface ContentAccessOptions {
  cacheBlocks?: boolean;
  cacheBytes?: number;
  signal: AbortSignal;
  retainedBlocks: Map<string, Uint8Array>;
  retentionBudget: { bytes: number; limit: number };
  maxBlockBytes: number;
  maxDagBlocks: number;
  depth?: number;
}

/** Reader-owned unique-block accounting; no task or logical-path policy. */
export function contentStore(
  client: IpfsClient,
  options: ContentAccessOptions,
) {
  return Object.assign(new MemoryBlockstore(), {
    get: async function* (cid: CID, getOptions?: { signal?: AbortSignal }) {
      const { signal, dispose } = composeSignals(
        options.signal,
        getOptions?.signal,
      );
      try {
        signal.throwIfAborted();
        const key = cid.toV1().toString();
        const retained = options.retainedBlocks.get(key);
        if (retained) {
          yield Uint8Array.from(retained);
          return;
        }
        const bytes = await acquireBlock(client, cid, {
          signal,
          blockBytes: options.maxBlockBytes,
        });
        signal.throwIfAborted();
        // Another concurrent read may have retained this block during the await.
        if (options.cacheBlocks !== false && !options.retainedBlocks.has(key)) {
          if (options.cacheBytes !== undefined) {
            while (
              options.retainedBlocks.size &&
              options.retentionBudget.bytes + bytes.byteLength >
                options.cacheBytes
            ) {
              const oldest = options.retainedBlocks.entries().next().value!;
              options.retainedBlocks.delete(oldest[0]);
              options.retentionBudget.bytes -= oldest[1].byteLength;
            }
          }
          if (
            options.retainedBlocks.size >= options.maxDagBlocks ||
            options.retentionBudget.bytes + bytes.byteLength >
              options.retentionBudget.limit
          )
            throw new ContentError(
              "capacity_exceeded",
              "IPFS retention capacity exceeded.",
            );
          options.retentionBudget.bytes += bytes.byteLength;
          options.retainedBlocks.set(key, bytes);
        }
        yield Uint8Array.from(bytes);
      } finally {
        dispose();
      }
    },
  });
}
export async function openContent(
  client: IpfsClient,
  path: string,
  options: ContentAccessOptions,
): Promise<UnixFSEntry> {
  const store = contentStore(client, options);
  const entry = await exporter(path, store, { signal: options.signal });
  if (entry.type !== "file" && entry.type !== "raw") return entry;
  const [root, ...parts] = path.split("/");
  const fs = unixfs({ blockstore: store });
  return {
    ...entry,
    content: async function* (contentOptions: ExportContentOptions = {}) {
      const { signal, dispose } = composeSignals(
        options.signal,
        contentOptions.signal,
      );
      try {
        signal.throwIfAborted();
        if (entry.size > BigInt(Number.MAX_SAFE_INTEGER))
          throw new Error("IPFS file capacity exceeded.");
        const start = contentOptions.offset ?? 0;
        const length = contentOptions.length ?? Number(entry.size) - start;
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(length) ||
          start < 0 ||
          length < 0 ||
          start + length > Number(entry.size)
        )
          throw new Error("Invalid UnixFS content range.");
        // UnixFS' exporter queues eagerly. One range per pull bounds its read-ahead.
        const window = 262_144;
        for (let offset = start; offset < start + length; offset += window) {
          const range = {
            path: parts.join("/"),
            signal,
            blockReadConcurrency: 1,
            offset,
            length: Math.min(window, start + length - offset),
          };
          for await (const chunk of fs.cat(CID.parse(root!), range)) {
            signal.throwIfAborted();
            if (chunk.byteLength) yield chunk;
          }
        }
        signal.throwIfAborted();
      } finally {
        dispose();
      }
    },
  };
}

/** Verify and retain every linked block, not only file bytes read by the caller. */
export async function prepareContent(
  client: IpfsClient,
  root: string,
  options: ContentAccessOptions,
): Promise<void> {
  const store = contentStore(client, options);
  const heights = new Map<string, number>();
  const seen = new Set<string>();
  let total = 0;
  const walk = async (cid: CID, depth: number): Promise<number> => {
    options.signal.throwIfAborted();
    if (depth > (options.depth ?? 64))
      throw new Error("IPFS DAG depth capacity exceeded.");
    const key = cid.toV1().toString();
    const known = heights.get(key);
    if (known !== undefined) {
      if (depth + known > (options.depth ?? 64))
        throw new Error("IPFS DAG depth capacity exceeded.");
      return known;
    }
    seen.add(key);
    if (seen.size > options.maxDagBlocks)
      throw new Error("IPFS block capacity exceeded.");
    const parts: Uint8Array[] = [];
    for await (const part of store.get(cid)) parts.push(part);
    const bytes = Buffer.concat(parts);
    total += bytes.byteLength;
    if (total > options.retentionBudget.limit)
      throw new ContentError(
        "capacity_exceeded",
        "IPFS DAG byte capacity exceeded.",
      );
    let height = 0;
    for (const link of contentLinks(cid, bytes))
      height = Math.max(height, 1 + (await walk(link, depth + 1)));
    heights.set(key, height);
    return height;
  };
  await walk(CID.parse(root), 0);
}
