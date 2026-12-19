import { chmodSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const compilation = spawnSync(
  process.execPath,
  [
    fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
    "--project",
    "tsconfig.build.json",
  ],
  { stdio: "inherit", shell: false },
);
if (compilation.error) throw compilation.error;
process.exitCode = compilation.status ?? 1;
if (process.exitCode === 0 && process.platform !== "win32") {
  const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
  chmodSync(entry, statSync(entry).mode | 0o111);
}
