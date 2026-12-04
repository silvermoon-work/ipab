import { fileURLToPath } from "node:url";
import { buffer } from "node:stream/consumers";
import { openBundle } from "@ipab/bundle";
import { readCar } from "./authoring.js";
import { inspectSkillBundle, skillIdentity } from "./skill-definition.js";

async function loadSkill() {
  const car = await readCar(
    fileURLToPath(new URL("../dist/builtins/skill.ipab.car", import.meta.url)),
    {},
  );
  const bundle = await openBundle(car.root, { resolveCid: car.resolveCid });
  if ((await skillIdentity(bundle)) !== "ipab")
    throw new Error("IPAB Skill seed identity must be ipab.");
  const metadata = await inspectSkillBundle(bundle);
  return {
    cid: car.root.toString(),
    blocks: car.blocks,
    bundle,
    description: metadata.description,
  };
}

export async function seedSkillSource() {
  const { cid, blocks } = await loadSkill();
  return { cid, blocks };
}

export async function bundledSkillSource() {
  const { cid, bundle, description } = await loadSkill();
  const files = new Map<string, Uint8Array>();
  for (const path of bundle.files)
    files.set(path, await buffer(await bundle.readFile(path)));
  return { cid, files, description };
}
