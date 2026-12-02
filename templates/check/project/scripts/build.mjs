import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const entryFile = join(rootDir, "src", "index.ts");
const implDir = join(rootDir, "impl");
const implFile = join(implDir, "index.mjs");
const distDir = join(rootDir, "dist");
const bundleCar = join(distDir, "bundle.car");

mkdirSync(implDir, { recursive: true });
mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [entryFile],
  outfile: implFile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  mainFields: ["module", "main"],
  banner: {
    js: 'import { createRequire as __ipabCreateRequire } from "node:module";\nconst require = __ipabCreateRequire(import.meta.url);',
  },
});

const args = [
  "bundle",
  "build",
  ".",
  "--output",
  bundleCar,
  "--no-import",
  "--replace",
];

const localCli = join(
  rootDir,
  "node_modules",
  "@ipab",
  "cli",
  "dist",
  "main.js",
);
const cliScript =
  process.env.IPAB_CLI || (existsSync(localCli) ? localCli : "");

const result = cliScript
  ? spawnSync(process.execPath, [cliScript, ...args], {
      cwd: rootDir,
      stdio: "inherit",
      shell: false,
    })
  : spawnSync("ipab", args, {
      cwd: rootDir,
      stdio: "inherit",
      shell: process.platform === "win32",
    });

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
