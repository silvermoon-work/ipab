import { safePath } from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { readContentConfiguration } from "@ipab/ipfs-store/node";
import { CID } from "multiformats/cid";

const MAX_INSPECT_BYTES = 2 * 1024 * 1024;

export type InspectResult =
  | {
      readonly kind: "file";
      readonly cid: string;
      readonly path: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly kind: "directory";
      readonly cid: string;
      readonly path: string;
      readonly entries: readonly {
        readonly name: string;
        readonly type: "file" | "directory" | "other";
        readonly cid: string;
      }[];
    };

export function normalizeInspectPath(relativePath?: string): string {
  if (relativePath === undefined) return "";
  const trimmed = relativePath.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  return safePath(trimmed);
}

export async function inspectCidPath(
  cidText: string,
  relativePath: string | undefined,
  options: {
    readonly stateDir: string;
    readonly signal?: AbortSignal;
  },
): Promise<InspectResult> {
  const rootCid = CID.parse(cidText.trim()).toString();
  const normalized = normalizeInspectPath(relativePath);
  const target = normalized ? `${rootCid}/${normalized}` : rootCid;
  const store = new IpfsStore(await readContentConfiguration());
  try {
    const node = await store.read(target, {
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (node.type === "directory") {
      const entries: {
        name: string;
        type: "file" | "directory" | "other";
        cid: string;
      }[] = [];
      for await (const entry of node.entries({
        ...(options.signal ? { signal: options.signal } : {}),
      })) {
        const child = await store.read(entry.cid, {
          ...(options.signal ? { signal: options.signal } : {}),
        });
        entries.push({
          name: entry.name,
          type: child.type === "directory" ? "directory" : "file",
          cid: entry.cid.toString(),
        });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      return {
        kind: "directory",
        cid: rootCid,
        path: normalized,
        entries,
      };
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of node.content({
      ...(options.signal ? { signal: options.signal } : {}),
    })) {
      total += chunk.byteLength;
      if (total > MAX_INSPECT_BYTES) {
        throw new Error(
          `Content at ${target} exceeds the ${MAX_INSPECT_BYTES} byte inspect limit.`,
        );
      }
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      kind: "file",
      cid: rootCid,
      path: normalized,
      bytes,
    };
  } finally {
    await store.close();
  }
}
