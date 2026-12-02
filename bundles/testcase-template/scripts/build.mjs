import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeBundleCar } from "@ipab/bundle-builder";
import { filesystemTree } from "@ipab/bundle-builder/node";
import { run } from "./lib/run.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
run("../../node_modules/typescript/bin/tsc", [
  "--project",
  "tsconfig.build.json",
]);
const { stageTemplate } = await import("../dist/lib/template.js");
const output = join(root, "dist", "template");
await rm(output, { recursive: true, force: true });
await stageTemplate(
  join(root, "template"),
  fileURLToPath(
    new URL("../../../templates/check/.bundle-type.yaml", import.meta.url),
  ),
  output,
);
const car = await encodeBundleCar(await filesystemTree(output));
try {
  await writeFile(
    join(root, "dist", "template.car"),
    new Uint8Array(await new Response(car.stream).arrayBuffer()),
  );
} finally {
  await car.close();
}
