import { describe, expect, it } from "vitest";
import { parseSwarmMeta } from "../src/swarm-meta.js";

describe("Swarm Meta paths", { tags: ["unit"] }, () => {
  it("accepts only current-Swarm flat Name prefixes", () => {
    expect(
      parseSwarmMeta({
        templatePath: "custom/templates",
        registryPath: "apps",
      }),
    ).toEqual({ templatePath: "custom/templates", registryPath: "apps" });
    expect(
      parseSwarmMeta({
        templatePath: "templates",
        registryPath: "apps",
        skillPath: "custom/skills",
      }),
    ).toEqual({
      templatePath: "templates",
      registryPath: "apps",
      skillPath: "custom/skills",
    });
    for (const path of [
      "",
      "/absolute",
      "../parent",
      "x//y",
      "x\\y",
      "https://example.test/x",
      "ipab:///templates",
      "builtin:template.node",
    ]) {
      expect(() =>
        parseSwarmMeta({ templatePath: path, registryPath: "apps" }),
      ).toThrow();
      expect(() =>
        parseSwarmMeta({ templatePath: "templates", registryPath: path }),
      ).toThrow();
      expect(() =>
        parseSwarmMeta({
          templatePath: "templates",
          registryPath: "apps",
          skillPath: path,
        }),
      ).toThrow();
    }
    for (const value of [
      { templatePath: "templates" },
      { templatePath: "templates", registryPath: "apps", swarm: "elsewhere" },
      { templatePath: { name: "templates" }, registryPath: "apps" },
    ])
      expect(() => parseSwarmMeta(value)).toThrow();
  });
});
