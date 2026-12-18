import { describe, expect, it } from "vitest";
import {
  encodeSchema,
  inspectSchema,
  validateSchemaValue,
} from "../src/index.js";
import {
  ARTIFACT_SCHEMA_CID,
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  LEGACY_V0_ARTIFACT_SCHEMA_CID,
  SWARM_ROOT_SCHEMA_CID,
  artifactType,
  getSwarmRootSchema,
  legacyV0ArtifactType,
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

  it("enforces RFC 3339 timestamp pattern on artifactType and preserves LEGACY_V0_ARTIFACT_SCHEMA_CID", async () => {
    const encodedNew = await encodeSchema(artifactType);
    const encodedLegacy = await encodeSchema(legacyV0ArtifactType);
    expect(encodedNew.cid.toString()).toBe(ARTIFACT_SCHEMA_CID);
    expect(encodedLegacy.cid.toString()).toBe(LEGACY_V0_ARTIFACT_SCHEMA_CID);
    expect(ARTIFACT_SCHEMA_CID).not.toBe(LEGACY_V0_ARTIFACT_SCHEMA_CID);

    const defs = inspectSchema(artifactType.schema);
    const validCid =
      "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq";
    for (const ts of [
      "2026-12-17T07:03:23.925Z",
      "2026-12-11T00:00:00Z",
      "2026-12-17t15:03:23+08:00",
      "2026-12-17T15:03:23.123456-05:30",
      "2026-02-28T23:59:59.123456+23:59",
      "2024-02-29T00:00:00Z",
      "2000-02-29t00:00:00z",
    ]) {
      expect(() => {
        validateSchemaValue(
          defs,
          { value: validCid, timestamp: ts },
          { depth: 64, charge() {} },
        );
      }).not.toThrow();
    }
    for (const badTs of [
      "not-a-date",
      "2026-13-01T00:00:00Z",
      "2026-12-17 00:00:00Z",
      "2026-12-17",
      "2026-12-17T25:00:00Z",
      "2026-12-17T00:00:00",
      "2026-02-31T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "1900-02-29T00:00:00Z",
    ]) {
      expect(() => {
        validateSchemaValue(
          defs,
          { value: validCid, timestamp: badTs },
          { depth: 64, charge() {} },
        );
      }).toThrow();
    }
  });
});
