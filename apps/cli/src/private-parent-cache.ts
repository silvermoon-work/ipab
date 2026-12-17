import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";

export interface CachedPrivateParent {
  identity: string;
  checked: Promise<void>;
  verifiedSync?: boolean;
}

const privateParents = new Map<string, CachedPrivateParent>();

function cacheKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function directoryIdentity(stat: {
  dev: number;
  ino: number;
  birthtimeMs: number;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

export function getPrivateParent(
  path: string,
): CachedPrivateParent | undefined {
  return privateParents.get(cacheKey(path));
}

export function setPrivateParent(
  path: string,
  entry: CachedPrivateParent,
): void {
  privateParents.set(cacheKey(path), entry);
}

export function deletePrivateParent(
  path: string,
  expected: CachedPrivateParent,
): void {
  const key = cacheKey(path);
  if (privateParents.get(key) === expected) privateParents.delete(key);
}

export function recordVerifiedPrivateDirectorySync(path: string): void {
  if (process.platform !== "win32") return;
  const resolved = resolve(path);
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
  privateParents.set(cacheKey(resolved), {
    identity: directoryIdentity(stat),
    checked: Promise.resolve(),
    verifiedSync: true,
  });
}

export function isVerifiedPrivateDirectorySync(path: string): boolean {
  if (process.platform !== "win32") return false;
  const resolved = resolve(path);
  const saved = privateParents.get(cacheKey(resolved));
  if (!saved || !saved.verifiedSync) return false;
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (
    !stat ||
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    saved.identity !== directoryIdentity(stat)
  ) {
    return false;
  }
  return true;
}

export async function recordVerifiedPrivateDirectory(
  path: string,
): Promise<void> {
  if (process.platform !== "win32") return;
  const resolved = resolve(path);
  const stat = await lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) return;
  privateParents.set(cacheKey(resolved), {
    identity: directoryIdentity(stat),
    checked: Promise.resolve(),
  });
}

export async function isVerifiedPrivateDirectory(
  path: string,
): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const resolved = resolve(path);
  const saved = privateParents.get(cacheKey(resolved));
  if (!saved) return false;
  try {
    const stat = await lstat(resolved);
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      saved.identity !== directoryIdentity(stat)
    )
      return false;
    await saved.checked;
    return true;
  } catch {
    return false;
  }
}
