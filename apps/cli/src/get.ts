import { bundleLimits, openBundle } from "@ipab/bundle";
import { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import { HostError } from "./errors.js";
import {
  exportFsTarget,
  type FsExportKind,
  type FsExportOptions,
  type FsExportResult,
} from "./fs-export.js";
import {
  CaseCollisionTracker,
  isWindowsReservedDeviceName,
  relativePath,
} from "./space-path.js";

export {
  exportFsTarget,
  type FsExportKind,
  type FsExportOptions,
  type FsExportResult,
};

function assertSafeBundleSegment(name: string): void {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    isWindowsReservedDeviceName(name)
  ) {
    throw new HostError(`Unsafe export path segment "${name}".`);
  }
}

export async function readBundleFiles(
  store: IpfsStore,
  cid: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<ReadonlyMap<string, AsyncIterable<Uint8Array>>> {
  const readOptions = options.signal ? { signal: options.signal } : {};
  const parsedCid = CID.parse(cid).toV1();
  await openBundle(parsedCid, {
    resolveCid: (key) => store.block.get(key.toString(), readOptions),
  });
  const rootNode = await store.read(parsedCid, readOptions);
  if (rootNode.type !== "directory") {
    throw new HostError("Bundle root is not a directory.");
  }
  const files = new Map<string, AsyncIterable<Uint8Array>>();
  const seenPaths = new CaseCollisionTracker("export path");
  const visit = async (
    root: CID,
    relPath: string,
    depth: number,
  ): Promise<void> => {
    options.signal?.throwIfAborted();
    if (depth > bundleLimits.depth) {
      throw new HostError("Download tree exceeds Bundle limits.");
    }
    const node = await store.read(root, readOptions);
    if (node.type === "directory") {
      if (relPath) seenPaths.add(relPath, "directory");
      for await (const item of node.entries()) {
        assertSafeBundleSegment(item.name);
        const nextPath = relPath ? `${relPath}/${item.name}` : item.name;
        relativePath(nextPath);
        await visit(item.cid, nextPath, depth + 1);
      }
    } else {
      seenPaths.add(relPath, "file");
      files.set(relPath, node.content());
    }
  };
  await visit(parsedCid, "", 0);
  return files;
}

export async function getBundle(
  store: IpfsStore,
  cid: string,
  output?: string,
): Promise<string> {
  await openBundle(CID.parse(cid), {
    resolveCid: (key) => store.block.get(key.toString()),
  });
  const result = await exportFsTarget(store, cid, {
    ...(output !== undefined ? { output } : {}),
    raw: true,
  });
  return result.destination;
}
