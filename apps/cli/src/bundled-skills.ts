import { join } from "node:path";
import { bundledSkillSource } from "./skill-source.js";
import {
  inspectBundledSkill,
  manageSkills,
  officialSkillsPortFor,
  bundledSkillOrigin,
  type SkillsPort,
} from "./skills.js";
import { HostError } from "./errors.js";

export async function inspectBundledSkills(
  port?: SkillsPort,
  env: NodeJS.ProcessEnv = process.env,
) {
  return inspectBundledSkill(
    await bundledSkillSource(),
    port ?? officialSkillsPortFor(env),
  );
}

export async function installBundledSkills(
  env: NodeJS.ProcessEnv,
  preview: (text: string) => void,
  port: SkillsPort = officialSkillsPortFor(env),
) {
  const catalog = await port.catalog();
  const agents = catalog.detected
    .filter((agent) =>
      catalog.supported.some(
        (entry) => entry.id === agent.id && entry.globalSkillsDir !== null,
      ),
    )
    .map((agent) => agent.id);
  if (!agents.length)
    throw new HostError(
      "No globally supported agents detected. Install an Agent, then retry ipab doctor --fix.",
    );
  const result = await manageSkills(
    { env, bundledSkill: await bundledSkillSource() },
    bundledSkillOrigin,
    {
      sync: true,
      names: [],
      agents,
      overrideExisting: false,
      dryRun: false,
      yes: true,
      tty: false,
      confirm: () => Promise.resolve(false),
      preview,
    },
    port,
  );
  if (!result.ok)
    throw new HostError(
      [
        "Bundled IPAB Skill installation failed; existing custom content was preserved.",
        ...result.items.flatMap((item) => item.problems),
        ...result.results.flatMap((item) => (item.error ? [item.error] : [])),
        `Inspect ${join(port.home, ".ipab", "skills", "installations.json")} and retry ipab doctor --fix.`,
      ].join("\n"),
    );
}
