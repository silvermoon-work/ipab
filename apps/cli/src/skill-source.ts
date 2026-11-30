import { fileURLToPath } from "node:url";
import { openBundle } from "@ipab/bundle";
import { readCar } from "./authoring.js";
import { skillIdentity } from "./skill-definition.js";

export async function seedSkillSource() {
  const car = await readCar(
    fileURLToPath(new URL("../dist/builtins/skill.ipab.car", import.meta.url)),
    {},
  );
  const bundle = await openBundle(car.root, { resolveCid: car.resolveCid });
  if ((await skillIdentity(bundle)) !== "ipab")
    throw new Error("IPAB Skill seed identity must be ipab.");
  return { cid: car.root.toString(), blocks: car.blocks };
}
