import { HostError } from "./host-error.js";

export const CHUNK_BYTES = 64 * 1024;
export const EMPTY_UNIXFS_DIRECTORY_CID =
  "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354";

const WINDOWS_RESERVED_DEVICE_NAME_RE =
  /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

export function isWindowsReservedDeviceName(segment: string): boolean {
  return WINDOWS_RESERVED_DEVICE_NAME_RE.test(segment);
}

export function hasWindowsReservedDeviceName(path: string): boolean {
  return path
    .split("/")
    .some((segment) => isWindowsReservedDeviceName(segment));
}

export class CaseCollisionTracker {
  private readonly files = new Map<string, string>();
  private readonly directories = new Map<string, string>();

  constructor(private readonly label = "path") {}

  add(path: string, kind: "file" | "directory"): void {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join("/");
      const ancestorKey = ancestor.toLowerCase();
      if (this.files.has(ancestorKey)) {
        throw new HostError(
          `Duplicate or overlapping ${this.label}: ${path} conflicts with ${this.files.get(ancestorKey)!}.`,
        );
      }
      const existingDir = this.directories.get(ancestorKey);
      if (existingDir !== undefined && existingDir !== ancestor) {
        throw new HostError(
          `Case-colliding ${this.label}: ${path} conflicts with ${existingDir}.`,
        );
      }
      this.directories.set(ancestorKey, ancestor);
    }
    const key = path.toLowerCase();
    if (kind === "file") {
      const existingFile = this.files.get(key);
      if (existingFile !== undefined) {
        throw new HostError(
          `Case-colliding or duplicate ${this.label}: ${path} conflicts with ${existingFile}.`,
        );
      }
      const existingDir = this.directories.get(key);
      if (existingDir !== undefined) {
        throw new HostError(
          `Duplicate or overlapping ${this.label}: ${path} conflicts with ${existingDir}.`,
        );
      }
      this.files.set(key, path);
    } else {
      const existingFile = this.files.get(key);
      if (existingFile !== undefined) {
        throw new HostError(
          `Duplicate or overlapping ${this.label}: ${path} conflicts with ${existingFile}.`,
        );
      }
      const existingDir = this.directories.get(key);
      if (existingDir !== undefined) {
        throw new HostError(
          `Case-colliding or duplicate ${this.label}: ${path} conflicts with ${existingDir}.`,
        );
      }
      this.directories.set(key, path);
    }
  }
}

export function visibleOutputCid(
  cid: string | null | undefined,
): string | null {
  if (typeof cid !== "string") return null;
  const trimmed = cid.trim();
  if (!trimmed || trimmed === EMPTY_UNIXFS_DIRECTORY_CID) return null;
  return trimmed;
}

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
  if (hasWindowsReservedDeviceName(path)) {
    throw new HostError(
      `Unsafe Space path "${path}"; Windows reserved device names (CON, PRN, AUX, NUL, COM0-COM9, LPT0-LPT9) are not allowed.`,
      1,
      "PATH_INVALID",
      "execution",
    );
  }
  return path;
}
