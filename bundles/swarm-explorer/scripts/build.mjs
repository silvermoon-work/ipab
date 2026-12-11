import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  swarmRootType,
  swarmStateType,
  previousSwarmStateType,
  legacySwarmStateType,
} from "@ipab/bundle/swarm-state/contract";
import { encodeSchema } from "@ipab/bundle/data";

for (const [name, schema] of [
  ["state-v7", swarmRootType],
  ["state-v6", swarmStateType],
  ["state-v5", previousSwarmStateType],
  ["state-legacy", legacySwarmStateType],
]) {
  const declared = JSON.parse(
    await readFile(new URL(`../schemas/${name}.json`, import.meta.url), "utf8"),
  );
  if (
    (await encodeSchema(declared)).cid.toString() !==
    (await encodeSchema(schema)).cid.toString()
  )
    throw new Error(
      `schemas/${name}.json does not match the shared State type`,
    );
}
const { prepareApp } = await import("@ipab/cli/devtools");
await prepareApp(fileURLToPath(new URL("../", import.meta.url)), {
  replace: true,
});
const work = await mkdtemp(join(process.cwd(), ".ipab-explorer-build-"));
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
