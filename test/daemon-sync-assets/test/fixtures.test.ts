import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { bundle, skillType, templateType } from "../src/fixtures.mjs";

describe("asset fixture contracts", { tags: ["unit"] }, () => {
  test("uses the exact supported standard Template and Skill type definitions", async () => {
    const template: unknown = parse(
      await readFile(
        new URL("../../../templates/check/.bundle-type.yaml", import.meta.url),
        "utf8",
      ),
    );
    const skill: unknown = parse(
      await readFile(
        new URL(
          "../../../examples/agent-skill/.bundle-type.yaml",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(templateType).toEqual(template);
    expect(skillType).toEqual(skill);
  });
  test("the shared Builder rejects malformed Skill entry data before publication", async () => {
    await expect(
      bundle({
        ".bundle.yaml": JSON.stringify({
          title: "Bad Skill",
          entry: "SKILL.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(skillType),
        "SKILL.md": "---\nname: INVALID\n---\nMissing required description\n",
      }),
    ).rejects.toThrow();
  });
});
