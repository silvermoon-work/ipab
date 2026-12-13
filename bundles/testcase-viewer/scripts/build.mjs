import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareApp } from "@ipab/cli/devtools";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const work = mkdtempSync(join(root, ".ipab-testcase-viewer-build-"));
try {
  const definition = join(work, "definition.mjs");
  await build({
    entryPoints: [join(root, "src", "server", "app.ts")],
    outfile: definition,
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    target: "node22.20",
  });
  const { testcaseViewer, supportedTypes } = await import(
    pathToFileURL(definition).href
  );
  await prepareApp(root, {
    replace: true,
    supportedTypes: (await supportedTypes(testcaseViewer)).map(
      (item) => item.type,
    ),
  });
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../../apps/cli/dist/main.js", import.meta.url)),
      "--state-dir",
      join(work, "state"),
      "bundle",
      "assemble",
      fileURLToPath(new URL("../dist/prepared-app/", import.meta.url)),
      "--output",
      fileURLToPath(new URL("../dist/app.car", import.meta.url)),
      "--no-import",
      "--replace",
    ],
    { stdio: "inherit", shell: false },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
