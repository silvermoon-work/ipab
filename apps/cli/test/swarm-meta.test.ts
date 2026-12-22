import { describe, expect, it } from "vitest";
import { encodeSchema } from "@ipab/bundle";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  LEGACY_01X_SWARM_ROOT_SCHEMA_CID,
  SWARM_ROOT_SCHEMA_CID,
  getSwarmRootSchema,
  isSwarmRootSchema,
  legacy01xSwarmRootType,
  legacySwarmMetaSchema,
  parseLocalSwarmRootState,
  parseSwarmMeta,
} from "../src/swarm-meta.js";

describe("Swarm Meta paths", { tags: ["unit"] }, () => {
  it("accepts only current-Swarm flat Name prefixes and normalizes root paths", async () => {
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
      }),
    ).toEqual({
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      registryPath: "custom/bindings",
      templatePath: "custom/templates",
      skillPath: "custom/skills",
    });
    const swarmRootSchema = await getSwarmRootSchema();
    expect(isSwarmRootSchema(SWARM_ROOT_SCHEMA_CID)).toBe(true);
    expect(isSwarmRootSchema(swarmRootSchema.cid.toString())).toBe(true);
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

  it("accepts only exact 0.2.0 or 0.1.x local Swarm root schemas and local placeholder configUrl (GA-01X)", async () => {
    const legacy01xSchema = await encodeSchema(legacy01xSwarmRootType);
    expect(legacy01xSchema.cid.toString()).toBe(
      LEGACY_01X_SWARM_ROOT_SCHEMA_CID,
    );
    expect(isSwarmRootSchema(LEGACY_01X_SWARM_ROOT_SCHEMA_CID)).toBe(true);
    expect(isSwarmRootSchema(legacySwarmMetaSchema.cid.toString())).toBe(false);

    const fourFields = {
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      skillPath: "custom/skills",
      templatePath: "custom/templates",
    };
    expect(parseLocalSwarmRootState(SWARM_ROOT_SCHEMA_CID, fourFields)).toEqual(
      fourFields,
    );
    expect(() =>
      parseLocalSwarmRootState(SWARM_ROOT_SCHEMA_CID, {
        configUrl: LOCAL_SWARM_URL,
        ...fourFields,
      }),
    ).toThrow();

    expect(
      parseLocalSwarmRootState(LEGACY_01X_SWARM_ROOT_SCHEMA_CID, {
        configUrl: LOCAL_SWARM_URL,
        ...fourFields,
      }),
    ).toEqual(fourFields);

    for (const badEntry of [
      fourFields,
      {
        configUrl:
          "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
        ...fourFields,
      },
      {
        configUrl:
          "https://hub.example.com/v1/0000000000000000/0000000000000000",
        ...fourFields,
      },
      { configUrl: 123, ...fourFields },
      null,
      [],
    ]) {
      expect(() =>
        parseLocalSwarmRootState(LEGACY_01X_SWARM_ROOT_SCHEMA_CID, badEntry),
      ).toThrow(/placeholder configUrl/i);
    }

    expect(() =>
      parseLocalSwarmRootState(
        legacySwarmMetaSchema.cid.toString(),
        fourFields,
      ),
    ).toThrow(/exact Swarm root schema/i);
  });
});
