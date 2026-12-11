import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeSchema } from "@ipab/bundle/data";

const canonicalTemplateSchemaCid =
  "bafyreieosvcalrhqa3brr3zmxuoryztfmqez2y5ugb37kgrsamvq6n6v5u";
const declared = JSON.parse(
  await readFile(new URL("../schemas/template.json", import.meta.url), "utf8"),
);
if (
  (await encodeSchema(declared)).cid.toString() !== canonicalTemplateSchemaCid
)
  throw new Error(
    "schemas/template.json does not match the canonical project-template.v1 type CID",
  );

const { prepareApp } = await import("@ipab/cli/devtools");
await prepareApp(fileURLToPath(new URL("../", import.meta.url)), {
  replace: true,
});
const work = await mkdtemp(join(process.cwd(), ".ipab-template-viewer-build-"));
try {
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
  await rm(work, { recursive: true, force: true });
}
