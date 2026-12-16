import { describe, expect, it } from "vitest";
import {
  isSwarmRootSchema,
  legacyV7SwarmRootSchema,
  parseSwarmMeta,
  swarmRootSchema,
} from "../src/swarm-meta.js";

describe("Swarm Meta paths", { tags: ["unit"] }, () => {
  it("accepts only current-Swarm flat Name prefixes and normalizes v7/v8 paths", () => {
    expect(
      parseSwarmMeta({
        templatePath: "custom/templates",
        registryPath: "apps",
      }),
    ).toEqual({
      appPath: "ipab/apps",
      bindingPath: "apps",
      templatePath: "custom/templates",
      registryPath: "apps",
    });
    expect(
      parseSwarmMeta({
        templatePath: "templates",
        registryPath: "apps",
        skillPath: "custom/skills",
      }),
    ).toEqual({
      appPath: "ipab/apps",
      bindingPath: "apps",
      templatePath: "templates",
      registryPath: "apps",
      skillPath: "custom/skills",
    });
    expect(
      parseSwarmMeta({
        appPath: "custom/apps",
        bindingPath: "custom/bindings",
        templatePath: "custom/templates",
        skillPath: "custom/skills",
        rootVersion: 8,
      }),
    ).toEqual({
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      registryPath: "custom/bindings",
      templatePath: "custom/templates",
      skillPath: "custom/skills",
      rootVersion: 8,
    });
    expect(isSwarmRootSchema(swarmRootSchema.cid.toString())).toBe(true);
    expect(isSwarmRootSchema(legacyV7SwarmRootSchema.cid.toString())).toBe(
      true,
    );
    expect(
      isSwarmRootSchema(
        "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm",
      ),
    ).toBe(false);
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
      expect(() =>
        parseSwarmMeta({
          appPath: path,
          bindingPath: "ipab/bindings",
          templatePath: "templates",
        }),
      ).toThrow();
    }
    for (const value of [
      { templatePath: "templates" },
      { templatePath: "templates", registryPath: "apps", swarm: "elsewhere" },
      { templatePath: { name: "templates" }, registryPath: "apps" },
      {
        templatePath: "templates",
        bindingPath: "ipab/bindings",
        registryPath: "ipab/registry",
      },
    ])
      expect(() => parseSwarmMeta(value)).toThrow();
  });
});
