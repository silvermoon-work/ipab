import { syntax } from "./host-error.js";

export interface NormalizedFsPath {
  /** Normalized relative path; empty string for root "/". */
  path: string;
  /** Path segments; empty array for root "/". */
  segments: string[];
  /** True when the normalized path is root "/". */
  isRoot: boolean;
}

// eslint-disable-next-line no-control-regex
const FORBIDDEN_PATH_CHARS = /[\\:%*?"<>|\u0000-\u001f\u007f]/;

/**
 * Normalizes a Swarm UnixFS path and rejects unsafe or invalid syntax with
 * exitCode 2 / INVALID_ARGUMENT.
 */
export function normalizeSwarmFsPath(
  input: string | undefined,
  options?: { allowRoot?: boolean; allowTrailingSlash?: boolean },
): NormalizedFsPath {
  const allowRoot = options?.allowRoot ?? false;
  const allowTrailingSlash = options?.allowTrailingSlash ?? false;

  if (input === undefined || input === "") {
    if (allowRoot) return { path: "", segments: [], isRoot: true };
    syntax("Path must not be empty.");
  }

  if (input.length > 1024)
    syntax("Path exceeds maximum length of 1024 characters.");

  if (FORBIDDEN_PATH_CHARS.test(input))
    syntax(`Path "${input}" contains forbidden characters.`);

  if (input.includes("//"))
    syntax(`Path "${input}" must not contain consecutive slashes.`);

  if (input === "/" || input === ".") {
    if (allowRoot) return { path: "", segments: [], isRoot: true };
    syntax("Root path is not allowed for this operation.");
  }

  let normalized = input.startsWith("/") ? input.slice(1) : input;

  if (normalized.endsWith("/")) {
    if (!allowTrailingSlash)
      syntax(`Trailing slash is not allowed in path "${input}".`);
    normalized = normalized.slice(0, -1);
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..")
      syntax(`Path "${input}" contains an invalid segment "${segment}".`);
    if (segment.endsWith(".") || segment.endsWith(" "))
      syntax(
        `Path "${input}" segment "${segment}" must not end with a dot or space.`,
      );
  }

  return {
    path: segments.join("/"),
    segments,
    isRoot: false,
  };
}
