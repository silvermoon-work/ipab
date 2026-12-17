import { validateSafeRelativePath } from "@ipab/hub-protocol/unixfs";
import { HostError } from "./host-error.js";

export const CHUNK_BYTES = 64 * 1024;
export const EMPTY_UNIXFS_DIRECTORY_CID =
  "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354";

export function visibleOutputCid(
  cid: string | null | undefined,
): string | null {
  if (typeof cid !== "string") return null;
  const trimmed = cid.trim();
  if (!trimmed || trimmed === EMPTY_UNIXFS_DIRECTORY_CID) return null;
  return trimmed;
}

export function relativePath(path: string): string {
  return validateSafeRelativePath(path, {
    maxLength: 1024,
    onError: () => {
      throw new HostError(
        "Unsafe Space path; use an unambiguous directory-relative / path.",
        2,
        "PATH_INVALID",
        "execution",
      );
    },
  });
}
