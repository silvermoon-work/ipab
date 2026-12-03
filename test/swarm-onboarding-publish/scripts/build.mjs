import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeBundleCar } from "@ipab/bundle-builder";
import { filesystemTree } from "@ipab/bundle-builder/node";
import { parseTestCase, testcaseType } from "@ipab/testlab/case";
import { loadCase } from "@ipab/testlab";
import { stringify } from "yaml";
import { run } from "./lib/run.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
run("../../node_modules/typescript/bin/tsc", [
  "--project",
  "tsconfig.build.json",
]);
const { testcase } = await import("../dist/source/testcase.js");
await parseTestCase(testcase);
const output = join(root, "dist", "case");
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await writeFile(
  join(output, ".bundle.yaml"),
  stringify({
    title: testcase.title,
    entry: "testcase.yaml",
    type: ".bundle-type.yaml",
  }),
);
await writeFile(join(output, ".bundle-type.yaml"), stringify(testcaseType));
await writeFile(join(output, "testcase.yaml"), stringify(testcase));
await cp(join(root, "src", "assertions.mjs"), join(output, "assertions.mjs"));
await cp(join(root, "src", "fixtures.mjs"), join(output, "fixtures.mjs"));
await cp(join(root, "fixtures"), join(output, "fixtures"), { recursive: true });
await loadCase(output);
const car = await encodeBundleCar(await filesystemTree(output));
try {
  await writeFile(
    join(root, "dist", "testcase.car"),
    new Uint8Array(await new Response(car.stream).arrayBuffer()),
  );
} finally {
  await car.close();
}
