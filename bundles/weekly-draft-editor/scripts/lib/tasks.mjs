import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, copyFileSync, cpSync } from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { prepareApp } from "@ipab/cli/devtools";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
export function run(entry, args) {
  const result = spawnSync(
    process.execPath,
    [isAbsolute(entry) ? entry : require.resolve(entry), ...args],
    { cwd: root, stdio: "inherit", shell: false },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`Command failed: ${entry} (${result.status})`);
}
export function test(args) {
  run(join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"), [
    "run",
    "--root",
    ".",
    "--config",
    "../../vitest.config.ts",
    ...args,
  ]);
}
export async function prebuild() {
  const output = process.env.IPAB_BUILD_DIR;
  if (!output) throw new Error("Use prepareApp to provide IPAB_BUILD_DIR.");
  for (const [entry, outfile, platform, format] of [
    ["main.ts", "app.cjs", "node", "cjs"],
    ["browser.ts", join("web", "draft.js"), "browser", "iife"],
  ])
    await build({
      entryPoints: [join(root, "src", entry)],
      outfile: join(output, outfile),
      platform,
      format,
      bundle: true,
      target: "es2022",
    });
}
export async function buildApp() {
  const work = mkdtempSync(join(root, ".ipab-weekly-build-"));
  try {
    const definition = join(work, "definition.mjs");
    await build({
      entryPoints: [join(root, "src", "app.ts")],
      outfile: definition,
      bundle: true,
      packages: "external",
      platform: "node",
      format: "esm",
      target: "node22.20",
    });
    const { draftApp } = await import(pathToFileURL(definition).href);
    const { supportedTypes } = await import("@ipab/open-sdk");
    await prepareApp(root, {
      replace: true,
      supportedTypes: (await supportedTypes(draftApp)).map((item) => item.type),
    });
    const content = join(work, "content");
    cpSync(join(root, "content"), content, { recursive: true });
    copyFileSync(
      join(root, "schemas", "contribution.json"),
      join(content, ".bundle-type.yaml"),
    );
    const cli = fileURLToPath(
      new URL("../../../../apps/cli/dist/main.js", import.meta.url),
    );
    for (const [command, input, output] of [
      [["build"], join(root, "dist", "prepared-app"), "app.car"],
      [["bundle", "build"], content, "draft.car"],
    ]) {
      const result = spawnSync(
        process.execPath,
        [
          cli,
          "--state-dir",
          join(work, "state"),
          ...command,
          input,
          "--output",
          join(root, "dist", output),
          "--no-import",
          "--replace",
        ],
        { stdio: "inherit", shell: false },
      );
      if (result.error) throw result.error;
      if (result.status !== 0)
        throw new Error(`Bundle build failed (${result.status})`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
