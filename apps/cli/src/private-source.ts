import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  HostError,
  PRIVATE_ROOT_RECEIPT,
  PRIVATE_STATE_DIRECTORY,
  PRIVATE_STATE_PAIR_MARKER,
  PRIVATE_STATE_STORE_MARKER,
} from "@ipab/host-client";

function denyPrivateState(): never {
  throw new HostError(
    "A source must not contain IPAB private state. Export the selected private content explicitly instead.",
    1,
    "PRIVATE_BIND_FORBIDDEN",
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function assertNotPrivateSource(
  source: string,
  directory: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const resolved = await realpath(source);
  const isMarker = (name: string) => {
    const key = name.toLowerCase();
    return (
      key === PRIVATE_STATE_PAIR_MARKER ||
      key === PRIVATE_STATE_STORE_MARKER ||
      key === PRIVATE_ROOT_RECEIPT
    );
  };
  if (isMarker(basename(resolved))) denyPrivateState();
  for (
    let folder = directory ? resolved : dirname(resolved);
    ;
    folder = dirname(folder)
  ) {
    signal?.throwIfAborted();
    if (
      (await exists(join(folder, PRIVATE_STATE_STORE_MARKER))) ||
      (await exists(join(folder, PRIVATE_ROOT_RECEIPT))) ||
      (basename(folder).toLowerCase() === PRIVATE_STATE_DIRECTORY &&
        (await exists(join(dirname(folder), PRIVATE_STATE_PAIR_MARKER))))
    )
      denyPrivateState();
    if (folder === dirname(folder)) break;
  }
  if (!directory) return;
  const pending = [resolved];
  for (
    let folder = pending.pop();
    folder !== undefined;
    folder = pending.pop()
  ) {
    signal?.throwIfAborted();
    const entries = await readdir(folder, { withFileTypes: true });
    if (entries.some((entry) => isMarker(entry.name))) denyPrivateState();
    for (const entry of entries) {
      if (entry.isDirectory()) pending.push(join(folder, entry.name));
    }
  }
}
