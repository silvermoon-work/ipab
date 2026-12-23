import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const result = spawnSync(
  process.execPath,
  [
    fileURLToPath(
      new URL("./vitest.mjs", import.meta.resolve("vitest/package.json")),
    ),
    "run",
    "--root",
    ".",
    "--config",
    "../../vitest.config.ts",
    "--coverage",
  ],
  { stdio: "inherit", shell: false },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
