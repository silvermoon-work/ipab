import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  isVerifiedPrivateDirectory,
  protectedPath,
  protectedPaths,
  secureNew,
  verifyAccountOnlyPaths,
  type ProtectedPath,
} from "./identity.js";
import { HostError } from "./host-error.js";

function nodeError(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { code?: unknown }).code === code
  );
}

export async function privateDirectory(
  parent: string,
  name: string,
): Promise<string> {
  const path = join(parent, name);
  try {
    await lstat(path);
  } catch (cause) {
    if (!nodeError(cause, "ENOENT")) throw cause;
    try {
      await mkdir(path, { mode: 0o700 });
      const inherit = await isVerifiedPrivateDirectory(parent);
      await secureNew(path, true, inherit ? { inherit: true } : undefined);
    } catch (error) {
      if (!nodeError(error, "EEXIST")) throw error;
    }
  }
  await protectedPath(path, true);
  return path;
}
export async function readPrivate<T>(
  directory: string,
  name: string,
  additionalPaths: readonly ProtectedPath[] = [],
  maximumBytes = 2 * 1024 * 1024,
): Promise<T | undefined> {
  const path = join(directory, name);
  if (additionalPaths.length) {
    try {
      await lstat(path);
    } catch (cause) {
      if (nodeError(cause, "ENOENT")) return undefined;
      throw cause;
    }
    await protectedPaths([{ path }, ...additionalPaths]);
    await verifyAccountOnlyPaths([
      path,
      ...additionalPaths.map((entry) => entry.path),
    ]);
  } else {
    try {
      await protectedPath(path);
    } catch (cause) {
      if (nodeError(cause, "ENOENT")) return undefined;
      throw cause;
    }
    await verifyAccountOnlyPaths([path]);
  }
  if ((await lstat(path)).size > maximumBytes)
    throw new HostError("Protected state is oversized.");
  return JSON.parse(await readFile(path, "utf8")) as T;
}
const WINDOWS_RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160] as const;

async function renameReplacing(
  temporary: string,
  target: string,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, target);
      return;
    } catch (cause) {
      if (
        process.platform !== "win32" ||
        (!nodeError(cause, "EPERM") && !nodeError(cause, "EBUSY")) ||
        attempt >= WINDOWS_RENAME_RETRY_DELAYS_MS.length
      ) {
        throw cause;
      }
      const targetIsDirectory = await lstat(target).then(
        (stat) => stat.isDirectory(),
        () => false,
      );
      if (targetIsDirectory) throw cause;
      await new Promise((resolve) =>
        setTimeout(resolve, WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]),
      );
    }
  }
}

export async function writePrivate(
  directory: string,
  name: string,
  value: unknown,
): Promise<void> {
  const target = join(directory, name);
  const temporary = join(directory, `.write-${randomUUID()}`);
  const file = await open(temporary, "wx", 0o600);
  try {
    await secureNew(temporary, false, { inherit: true });
    await file.writeFile(JSON.stringify(value));
    await file.sync();
    await file.close();
    await renameReplacing(temporary, target);
  } finally {
    await file.close();
    await unlink(temporary).catch((cause: unknown) => {
      if (!nodeError(cause, "ENOENT")) throw cause;
    });
  }
}
export async function withPrivateLock<T>(
  directory: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
  attempts = 300,
): Promise<T> {
  signal?.throwIfAborted();
  const path = join(directory, "operation.sqlite");
  try {
    const handle = await open(path, "wx", 0o600);
    await handle.close();
    await secureNew(path, false, { inherit: true });
  } catch (cause) {
    if (!nodeError(cause, "EEXIST")) throw cause;
  }
  await protectedPath(path);
  const db = new DatabaseSync(path);
  let locked = false;
  try {
    db.exec("PRAGMA busy_timeout=0");
    for (let attempt = 0; attempt < attempts; attempt++) {
      signal?.throwIfAborted();
      try {
        db.exec("BEGIN IMMEDIATE");
        locked = true;
        break;
      } catch (cause) {
        const errcode =
          typeof cause === "object" && cause !== null
            ? (cause as { errcode?: unknown }).errcode
            : undefined;
        const isBusy =
          (typeof errcode === "number" && (errcode & 0xff) === 5) ||
          (cause instanceof Error &&
            cause.message.includes("database is locked"));
        if (!isBusy) throw cause;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!locked)
      throw new HostError(
        "Another local Swarm operation is still running; retry later.",
      );
    signal?.throwIfAborted();
    return await operation();
  } finally {
    try {
      if (locked) db.exec("ROLLBACK");
    } catch {
      // Best-effort rollback before closing lock handle.
    } finally {
      db.close();
    }
  }
}
