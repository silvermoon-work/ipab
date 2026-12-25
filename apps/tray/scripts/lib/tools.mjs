import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

export function tsc(...args) {
  execFileSync(
    process.execPath,
    [require.resolve("typescript/bin/tsc"), ...args],
    {
      stdio: "inherit",
    },
  );
}

export function vitest(...args) {
  execFileSync(
    process.execPath,
    [
      join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"),
      "run",
      "--root",
      ".",
      "--config",
      "../../vitest.config.ts",
      ...args,
    ],
    { stdio: "inherit" },
  );
}
