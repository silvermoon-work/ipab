import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareApp } from "@ipab/cli/devtools";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = fileURLToPath(
  new URL("../../../apps/cli/dist/main.js", import.meta.url),
);
const work = await mkdtemp(join(root, ".ipab-bug-build-"));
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
  const { bugApp, supportedTypes } = await import(
    pathToFileURL(definition).href
  );
  await prepareApp(root, {
    replace: true,
    supportedTypes: (await supportedTypes(bugApp)).map((item) => item.type),
  });
  const type = await readFile(join(root, "schemas", "bug.json"));
  const example = join(work, "example");
  await mkdir(example);
  await writeFile(
    join(example, ".bundle.yaml"),
    "title: Bug report example\ndescription: An illustrative report, not a confirmed product defect.\nentry: bug.json\ntype: bug-type.json\n",
  );
  await writeFile(join(example, "bug-type.json"), type);
  await cp(join(root, "content", "bug.json"), join(example, "bug.json"));
  const template = join(work, "template");
  await cp(join(root, "template"), template, { recursive: true });
  await cp(
    fileURLToPath(
      new URL("../../../templates/check/.bundle-type.yaml", import.meta.url),
    ),
    join(template, ".bundle-type.yaml"),
  );
  await writeFile(join(template, "project", "bug-type.json"), type);
  const contract = join(work, "contract");
  await mkdir(contract);
  await writeFile(
    join(contract, ".bundle.yaml"),
    "title: IPAB Bug v1 type contract\nentry: bug-type.json\ntype: .bundle-type.yaml\n",
  );
  await writeFile(
    join(contract, ".bundle-type.yaml"),
    "contentType: application/json\n",
  );
  await writeFile(join(contract, "bug-type.json"), type);
  await cp(join(root, "README.md"), join(contract, "README.md"));
  for (const [command, input, name] of [
    [["build"], join(root, "dist", "prepared-app"), "app"],
    [["bundle", "build"], example, "bug-example"],
    [["bundle", "build"], template, "bug-template"],
    [["bundle", "build"], contract, "bug-contract"],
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
        join(root, "dist", `${name}.car`),
        "--no-import",
        "--replace",
      ],
      { stdio: "inherit", shell: false },
    );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(`${name} build failed (${result.status})`);
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
