import { describe, expect, it } from "vitest";
import { inspectSchema, validateSchemaValue } from "../src/index.js";
import {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  parseSwarmRootState,
  resolveSwarmRootPaths,
  swarmRootSchema,
  swarmRootType,
  swarmStatePath,
  type SwarmRootState,
} from "../src/swarm-state.js";

const configUrl =
  "https://variables.example/v1/0123456789abcdef/fedcba9876543210";
const defaultPaths = {
  appPath: DEFAULT_SWARM_APP_PATH,
  bindingPath: DEFAULT_SWARM_BINDING_PATH,
  skillPath: DEFAULT_SWARM_SKILL_PATH,
  templatePath: DEFAULT_SWARM_TEMPLATE_PATH,
};

describe("portable Swarm Root State contract", { tags: ["unit"] }, () => {
  it("validates Swarm root state, default path constants, and strict schema rejection", () => {
    expect(DEFAULT_SWARM_APP_PATH).toBe("ipab/apps");
    expect(DEFAULT_SWARM_BINDING_PATH).toBe("ipab/bindings");
    expect(DEFAULT_SWARM_SKILL_PATH).toBe("ipab/skills");
    expect(DEFAULT_SWARM_TEMPLATE_PATH).toBe("ipab/templates");
    expect(swarmRootSchema.cid.version).toBe(1);

    const root: SwarmRootState = {
      configUrl,
      ...defaultPaths,
    };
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
        configUrl,
        bindingPath: defaultPaths.bindingPath,
        skillPath: defaultPaths.skillPath,
        templatePath: defaultPaths.templatePath,
      },
      {
        configUrl,
        appPath: defaultPaths.appPath,
        skillPath: defaultPaths.skillPath,
        templatePath: defaultPaths.templatePath,
      },
      {
        configUrl,
        appPath: defaultPaths.appPath,
        bindingPath: defaultPaths.bindingPath,
        templatePath: defaultPaths.templatePath,
      },
      {
        configUrl,
        appPath: defaultPaths.appPath,
        bindingPath: defaultPaths.bindingPath,
        skillPath: defaultPaths.skillPath,
      },
      { ...defaultPaths },
      // Extra / legacy numeric version fields rejected
      { ...root, v: 1 },
      { ...root, v: 7 },
      { ...root, v: 8 },
      { ...root, registryPath: "ipab/registry" },
      { ...root, extra: "x" },
      { ...root, names: {} },
      // Invalid paths & configUrl
      { ...root, appPath: tooLongPath },
      { ...root, bindingPath: tooLongPath },
      { ...root, appPath: "" },
      { ...root, bindingPath: "../escape" },
      { ...root, skillPath: "a:b" },
      { ...root, templatePath: "a\\b" },
      { ...root, templatePath: "a\x00b" },
      { ...root, configUrl: "" },
      { ...root, configUrl: `${configUrl}/` },
    ];
    for (const bad of invalidInputs) {
      expect(() => parseSwarmRootState(bad)).toThrow();
    }
    expect(swarmStatePath("a/b")).toBe("a/b");
  });

  it("rejects foreign URL shapes and noncanonical stable URLs", () => {
    for (const url of [
      undefined,
      123,
      "http://variables.example/v1/0123456789abcdef/fedcba9876543210",
      `${configUrl}/`,
      `${configUrl}?x=1`,
      `${configUrl}#head`,
      configUrl.replace("variables.example", "VARIABLES.example"),
      configUrl.replace("variables.example", "user@variables.example"),
      configUrl.replace("variables.example", "variables.example:443"),
      configUrl.replace("/v1/", "/v1//"),
      configUrl.replace("fedcba9876543210", "head"),
    ])
      expect(() =>
        parseSwarmRootState({
          configUrl: url,
          ...defaultPaths,
        }),
      ).toThrow();
  });

  it("preserves the service protocol's explicit HTTP-loopback support", () => {
    for (const origin of [
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "http://[::1]:8787",
    ]) {
      const url = `${origin}/v1/0123456789abcdef/fedcba9876543210`;
      expect(
        parseSwarmRootState({ configUrl: url, ...defaultPaths }).configUrl,
      ).toBe(url);
    }
  });

  it("normalizes root paths via resolveSwarmRootPaths", () => {
    const defaultRoot: SwarmRootState = { configUrl, ...defaultPaths };
    expect(resolveSwarmRootPaths(defaultRoot)).toEqual({
      appPath: "ipab/apps",
      bindingPath: "ipab/bindings",
      registryPath: "ipab/bindings",
      skillPath: "ipab/skills",
      templatePath: "ipab/templates",
    });

    const customRoot: SwarmRootState = {
      configUrl,
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      skillPath: "custom/skills",
      templatePath: "custom/templates",
    };
    expect(resolveSwarmRootPaths(customRoot)).toEqual({
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      registryPath: "custom/bindings",
      skillPath: "custom/skills",
      templatePath: "custom/templates",
    });
  });
});
