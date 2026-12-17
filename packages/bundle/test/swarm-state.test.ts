import { describe, expect, it } from "vitest";
import { inspectSchema, validateSchemaValue } from "../src/index.js";
import {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  SWARM_ROOT_SCHEMA_CID,
  getSwarmRootSchema,
  parseSwarmRootState,
  resolveSwarmRootPaths,
  swarmRootType,
  swarmStatePath,
  type SwarmRootState,
} from "../src/swarm-state.js";

const defaultPaths = {
  appPath: DEFAULT_SWARM_APP_PATH,
  bindingPath: DEFAULT_SWARM_BINDING_PATH,
  skillPath: DEFAULT_SWARM_SKILL_PATH,
  templatePath: DEFAULT_SWARM_TEMPLATE_PATH,
};

describe("portable Swarm Root State contract", { tags: ["unit"] }, () => {
  it("validates Swarm root state, default path constants, and strict schema rejection", async () => {
    expect(DEFAULT_SWARM_APP_PATH).toBe("ipab/apps");
    expect(DEFAULT_SWARM_BINDING_PATH).toBe("ipab/bindings");
    expect(DEFAULT_SWARM_SKILL_PATH).toBe("ipab/skills");
    expect(DEFAULT_SWARM_TEMPLATE_PATH).toBe("ipab/templates");
    const swarmRootSchema = await getSwarmRootSchema();
    expect(swarmRootSchema.cid.version).toBe(1);
    expect(swarmRootSchema.cid.toString()).toBe(SWARM_ROOT_SCHEMA_CID);

    const root: SwarmRootState = { ...defaultPaths };
    const parsed = parseSwarmRootState(root);
    expect(parsed).toEqual(root);
    const schemaDefs = inspectSchema(swarmRootType.schema);
    expect(() => {
      validateSchemaValue(schemaDefs, parsed, { depth: 64, charge() {} });
    }).not.toThrow();
    expect(() => {
      validateSchemaValue(
        schemaDefs,
        { ...parsed, extra: "x" },
        { depth: 64, charge() {} },
      );
    }).toThrow();

    const tooLongPath = "a".repeat(197);
    const invalidInputs: unknown[] = [
      null,
      [],
      "not-an-object",
      // Missing required fields
      {
        bindingPath: defaultPaths.bindingPath,
        skillPath: defaultPaths.skillPath,
        templatePath: defaultPaths.templatePath,
      },
      {
        appPath: defaultPaths.appPath,
        skillPath: defaultPaths.skillPath,
        templatePath: defaultPaths.templatePath,
      },
      {
        appPath: defaultPaths.appPath,
        bindingPath: defaultPaths.bindingPath,
        templatePath: defaultPaths.templatePath,
      },
      {
        appPath: defaultPaths.appPath,
        bindingPath: defaultPaths.bindingPath,
        skillPath: defaultPaths.skillPath,
      },
      // Extra / legacy fields rejected
      {
        ...root,
        configUrl:
          "https://variables.example/v1/0123456789abcdef/fedcba9876543210",
      },
      { ...root, v: 1 },
      { ...root, v: 7 },
      { ...root, v: 8 },
      { ...root, registryPath: "ipab/registry" },
      { ...root, extra: "x" },
      { ...root, names: {} },
      // Invalid paths
      { ...root, appPath: tooLongPath },
      { ...root, bindingPath: tooLongPath },
      { ...root, appPath: "" },
      { ...root, bindingPath: "../escape" },
      { ...root, skillPath: "a:b" },
      { ...root, templatePath: "a\\b" },
      { ...root, templatePath: "a\x00b" },
    ];
    for (const bad of invalidInputs) {
      expect(() => parseSwarmRootState(bad)).toThrow();
    }
    expect(swarmStatePath("a/b")).toBe("a/b");
  });

  it("normalizes root paths via resolveSwarmRootPaths", () => {
    const defaultRoot: SwarmRootState = { ...defaultPaths };
    expect(resolveSwarmRootPaths(defaultRoot)).toEqual({
      appPath: "ipab/apps",
      bindingPath: "ipab/bindings",
      skillPath: "ipab/skills",
      templatePath: "ipab/templates",
    });

    const customRoot: SwarmRootState = {
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      skillPath: "custom/skills",
      templatePath: "custom/templates",
    };
    expect(resolveSwarmRootPaths(customRoot)).toEqual({
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      skillPath: "custom/skills",
      templatePath: "custom/templates",
    });
  });
});
