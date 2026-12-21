import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Isolate every test worker from the developer's global TaskContent Store and
// default IPAB state directory so tests cannot contend with a live daemon or
// leak orphan retention owners into host storage.
const realMkdirTemp = mkdtempSync;
const realRealpath = realpathSync;
const realRmSync = rmSync;
const realWriteFileSync = writeFileSync;

const isolationRoot = realMkdirTemp(
  join(realRealpath(tmpdir()), "ipab-vitest-isolation-"),
);
const isolatedStoreConfig = join(isolationRoot, "store.json");
const isolatedStateDir = join(isolationRoot, "state");

realWriteFileSync(
  isolatedStoreConfig,
  `${JSON.stringify(
    {
      backend: "local",
      dataDir: join(isolationRoot, "blocks"),
    },
    null,
    2,
  )}\n`,
  "utf8",
);

process.env.TASK_CONTENT_CONFIG = isolatedStoreConfig;
process.env.IPAB_STATE_DIR = isolatedStateDir;

let cleaned = false;
function cleanupIsolationRoot(): void {
  if (cleaned) return;
  cleaned = true;
  try {
    realRmSync(isolationRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  } catch {
    // Best-effort cleanup when Windows delays closing SQLite sidecars.
  }
}

afterAll(cleanupIsolationRoot);
process.once("exit", cleanupIsolationRoot);
