import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { CID } from "multiformats/cid";

export async function resolveViewerSource(
  source: string,
): Promise<{ folder: string } | { contentCid: string }> {
  if (!source || source.length > 4096)
    throw new Error("Viewer source must contain 1..4096 characters");
  let directory = false;
  try {
    const info = await lstat(resolve(source));
    directory = info.isDirectory() || info.isSymbolicLink();
    if (!directory)
      throw new Error("Viewer source exists but is not a directory");
  } catch (error) {
    if (
      !error ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
  }
  if (directory) return { folder: resolve(source) };
  try {
    return { contentCid: CID.parse(source).toV1().toString() };
  } catch (cause) {
    throw new Error(
      `Unknown viewer folder or exact CID: ${source}. Local content aliases are unsupported.`,
      { cause },
    );
  }
}
