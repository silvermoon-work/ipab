import { HostError } from "./host-error.js";

export const CHUNK_BYTES = 64 * 1024;

export function relativePath(path: string): string {
  if (
    path.length > 1024 ||
    !path ||
    path.includes("\\") ||
    path.includes("%") ||
    [...path].some(
      (char) =>
        char.charCodeAt(0) < 32 ||
        char.charCodeAt(0) === 127 ||
        ':*?"<>|'.includes(char),
    ) ||
    path
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || /[. ]$/.test(part),
      )
  )
    throw new HostError(
      "Unsafe Space path; use an unambiguous directory-relative / path.",
      1,
      "PATH_INVALID",
      "execution",
    );
  return path;
}
