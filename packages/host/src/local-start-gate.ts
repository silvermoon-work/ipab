import { lstat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

export async function withLocalStartGate<T>(
  file: string,
  operation: () => Promise<T>,
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<T> {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error("Local startup gate must be a regular, unlinked database.");
  }
  const db = new DatabaseSync(file);
  try {
    for (;;) {
      signal.throwIfAborted();
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("errcode" in error) ||
          error.errcode !== 5
        )
          throw error;
        await sleep(50, undefined, { signal });
      }
    }
    return await operation();
  } finally {
    db.close();
  }
}
