import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "prettier";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const entryFile = join(rootDir, "src", "index.ts");
const implDir = join(rootDir, "impl");
const implFile = join(implDir, "index.mjs");
const distDir = join(rootDir, "dist");
const bundleCar = join(distDir, "bundle.car");
const cliMain = fileURLToPath(
  new URL("../../../apps/cli/dist/main.js", import.meta.url),
);

function loadEsbuild() {
  try {
    return createRequire(import.meta.url)("esbuild");
  } catch {
    return createRequire(
      new URL("../../../packages/check-spec/package.json", import.meta.url),
    )("esbuild");
  }
}

const esbuild = loadEsbuild();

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
    js: '/* eslint-disable */\nimport { createRequire as __ipabCreateRequire } from "node:module";\nconst require = __ipabCreateRequire(import.meta.url);',
  },
});

const rawImpl = readFileSync(implFile, "utf8");
const formattedImpl = await format(rawImpl, { filepath: implFile });
writeFileSync(implFile, formattedImpl, "utf8");

const tempState = mkdtempSync(
  join(rootDir, ".ipab-silvermoon-project-check-build-"),
);
try {
  const result = spawnSync(
    process.execPath,
    [
      cliMain,
      "--state-dir",
      join(tempState, "state"),
      "bundle",
      "build",
      rootDir,
      "--output",
      bundleCar,
      "--no-import",
      "--replace",
    ],
    { cwd: rootDir, stdio: "inherit", shell: false },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(tempState, { recursive: true, force: true });
}
