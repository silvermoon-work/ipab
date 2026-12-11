import { openBundle } from "@ipab/bundle";
import { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import {
  exportFsTarget,
  type FsExportKind,
  type FsExportOptions,
  type FsExportResult,
} from "./fs-export.js";

export {
  exportFsTarget,
  type FsExportKind,
  type FsExportOptions,
  type FsExportResult,
};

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
