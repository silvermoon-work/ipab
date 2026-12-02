import { spawnSync } from "node:child_process";

export function run(tool, args) {
  const result = spawnSync(process.execPath, [tool, ...args], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

export function test(args) {
  run("../../node_modules/vitest/vitest.mjs", [
    "run",
    "--root",
    ".",
    "--config",
    "../../vitest.config.ts",
    ...args,
  ]);
}
