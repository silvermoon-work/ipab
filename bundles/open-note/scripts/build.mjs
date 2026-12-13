import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareApp } from "@ipab/cli/devtools";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = join(root, ".cache");
mkdirSync(cache, { recursive: true });
const work = mkdtempSync(join(cache, "ipab-open-build-"));
try {
  const definition = join(work, "definition.mjs");
  await build({
    entryPoints: [join(root, "src", "app.ts")],
    outfile: definition,
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    target: "node22.15",
  });
  const { noteEditor, supportedTypes } = await import(
    pathToFileURL(definition).href
  );
  await prepareApp(root, {
    replace: true,
    supportedTypes: (await supportedTypes(noteEditor)).map((item) => item.type),
  });
  const cli = fileURLToPath(
    new URL("../../../apps/cli/dist/main.js", import.meta.url),
  );
  for (const [command, input, output] of [
    [
      ["bundle", "assemble"],
      join(root, "dist", "prepared-app"),
      join(root, "dist", "app.car"),
    ],
    [
      ["bundle", "build"],
      join(root, "content"),
      join(root, "dist", "note.car"),
    ],
    [
      ["bundle", "build"],
      join(root, "content-v2"),
      join(root, "dist", "note-v2.car"),
    ],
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
        output,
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
