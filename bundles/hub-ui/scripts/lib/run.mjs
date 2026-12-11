import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

export function run(tool, args) {
  const entry =
    tool === "tsc"
      ? require.resolve("typescript/bin/tsc")
      : join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  const result = spawnSync(process.execPath, [entry, ...args], {
    stdio: "inherit",
    shell: false,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

export const testArgs = [
  "run",
  "--root",
  ".",
  "--config",
  "../../vitest.config.ts",
];
