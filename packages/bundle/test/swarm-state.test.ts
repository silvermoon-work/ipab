import { describe, expect, it } from "vitest";
import { inspectSchema, validateSchemaValue } from "../src/index.js";
import {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  legacySwarmStateSchema,
  legacyV7SwarmRootSchema,
  legacyV7SwarmRootType,
  parseSwarmRootState,
  parseSwarmState,
  previousSwarmStateSchema,
  resolveSwarmRootPaths,
  swarmRootSchema,
  swarmRootType,
  swarmStateSchema,
  type LegacyV7SwarmRootState,
  type SwarmRootStateV8,
} from "../src/swarm-state.js";

const LEGACY_V7_SWARM_ROOT_SCHEMA_CID =
  "bafyreib25pe3dewn2qyfvm64b3uj2qopjl7cy7olizdzz3srsn6srjlbse";

const configUrl =
  "https://variables.example/v1/0123456789abcdef/fedcba9876543210";
const paths = {
  templatePath: "ipab/template",
  registryPath: "ipab/registry",
  skillPath: "ipab/skills",
};
const v8Paths = {
  appPath: DEFAULT_SWARM_APP_PATH,
  bindingPath: DEFAULT_SWARM_BINDING_PATH,
  skillPath: DEFAULT_SWARM_SKILL_PATH,
  templatePath: DEFAULT_SWARM_TEMPLATE_PATH,
};
const target = swarmStateSchema.cid.toString();

describe("portable Swarm State contract", { tags: ["unit"] }, () => {
  it("parses exact v6 and both unchanged v5 variants", () => {
    const names = { ipab: target, "ipab/template/node": target };
    for (const value of [
      { v: 6, configUrl, ...paths, names },
      { v: 5, ...paths, names },
      {
        v: 5,
        templatePath: paths.templatePath,
        registryPath: paths.registryPath,
        names,
      },
    ])
      expect(parseSwarmState(value)).toEqual(value);
    expect(
      new Set([
        legacySwarmStateSchema.cid.toString(),
        previousSwarmStateSchema.cid.toString(),
        target,
      ]).size,
    ).toBe(3);
  });

  it("rejects foreign URL shapes and noncanonical stable URLs", () => {
    for (const url of [
      undefined,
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
        parseSwarmState({
          v: 6,
          configUrl: url,
          ...paths,
          names: {},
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
        parseSwarmState({ v: 6, configUrl: url, ...paths, names: {} })
          .configUrl,
      ).toBe(url);
    }
  });

  it("rejects unsafe paths, noncanonical CIDs and unknown fields", () => {
    const state = { v: 6, configUrl, ...paths, names: {} };
    for (const path of ["../x", "/x", "a//b", "a\\b", "a%2fb", "a:b", "a."])
      for (const key of ["templatePath", "registryPath", "skillPath"])
        expect(() => parseSwarmState({ ...state, [key]: path })).toThrow();
    for (const names of [
      { "../bad": target },
      { fine: "not-a-cid" },
      { fine: "QmYwAPJzv5CZsnAzt8auVTLjYYhF6TYHUNNmBoF8WwMfC1" },
    ])
      expect(() => parseSwarmState({ ...state, names })).toThrow();
    for (const value of [
      { ...state, extra: true },
      { ...state, v: 5 },
      { ...state, v: 7 },
      { ...state, skillPath: undefined },
      { ...state, names: [] },
    ])
      expect(() => parseSwarmState(value)).toThrow();
  });

  it("UT-ROOT-01: validates v8 Swarm root state, default path constants, and strict rejection", () => {
    expect(DEFAULT_SWARM_APP_PATH).toBe("ipab/apps");
    expect(DEFAULT_SWARM_BINDING_PATH).toBe("ipab/bindings");
    expect(DEFAULT_SWARM_SKILL_PATH).toBe("ipab/skills");
    expect(DEFAULT_SWARM_TEMPLATE_PATH).toBe("ipab/templates");

    const v8Root: SwarmRootStateV8 = {
      v: 8,
      configUrl,
      ...v8Paths,
    };
    const parsed = parseSwarmRootState(v8Root);
    expect(parsed).toEqual(v8Root);
    const v8SchemaDefs = inspectSchema(swarmRootType.schema);
    expect(() => {
      validateSchemaValue(v8SchemaDefs, parsed, { depth: 64, charge() {} });
    }).not.toThrow();
    expect(() => {
      validateSchemaValue(
        v8SchemaDefs,
        { ...parsed, extra: "x" },
        { depth: 64, charge() {} },
      );
    }).toThrow();

    const tooLongPath = "a".repeat(197);
    const invalidInputs: unknown[] = [
      // Missing required fields
      {
        v: 8,
        configUrl,
        bindingPath: v8Paths.bindingPath,
        skillPath: v8Paths.skillPath,
        templatePath: v8Paths.templatePath,
      },
      {
        v: 8,
        configUrl,
        appPath: v8Paths.appPath,
        skillPath: v8Paths.skillPath,
        templatePath: v8Paths.templatePath,
      },
      {
        v: 8,
        configUrl,
        appPath: v8Paths.appPath,
        bindingPath: v8Paths.bindingPath,
        templatePath: v8Paths.templatePath,
      },
      {
        v: 8,
        configUrl,
        appPath: v8Paths.appPath,
        bindingPath: v8Paths.bindingPath,
        skillPath: v8Paths.skillPath,
      },
      { v: 8, ...v8Paths },
      // Extra unknown fields
      { ...v8Root, registryPath: "ipab/registry" },
      { ...v8Root, extra: "x" },
      { ...v8Root, names: {} },
      // Invalid paths & configUrl
      { ...v8Root, appPath: tooLongPath },
      { ...v8Root, bindingPath: tooLongPath },
      { ...v8Root, appPath: "" },
      { ...v8Root, bindingPath: "../escape" },
      { ...v8Root, skillPath: "a:b" },
      { ...v8Root, templatePath: "a\\b" },
      { ...v8Root, configUrl: "" },
      { ...v8Root, configUrl: `${configUrl}/` },
    ];
    for (const bad of invalidInputs) {
      expect(() => parseSwarmRootState(bad)).toThrow();
    }
  });

  it("UT-ROOT-02: preserves legacy v7 schema CID and parses v7/v8 union strictly", () => {
    expect(legacyV7SwarmRootSchema.cid.toString()).toBe(
      LEGACY_V7_SWARM_ROOT_SCHEMA_CID,
    );
    expect(swarmRootSchema.cid.toString()).not.toBe(
      legacyV7SwarmRootSchema.cid.toString(),
    );
    expect(
      new Set([
        legacySwarmStateSchema.cid.toString(),
        previousSwarmStateSchema.cid.toString(),
        swarmStateSchema.cid.toString(),
        legacyV7SwarmRootSchema.cid.toString(),
        swarmRootSchema.cid.toString(),
      ]).size,
    ).toBe(5);

    const v7Root: LegacyV7SwarmRootState = { v: 7, configUrl, ...paths };
    const v8Root: SwarmRootStateV8 = { v: 8, configUrl, ...v8Paths };
    expect(parseSwarmRootState(v7Root)).toEqual(v7Root);
    expect(parseSwarmRootState(v8Root)).toEqual(v8Root);
    const v7SchemaDefs = inspectSchema(legacyV7SwarmRootType.schema);
    expect(() => {
      validateSchemaValue(v7SchemaDefs, v7Root, { depth: 64, charge() {} });
    }).not.toThrow();

    for (const bad of [
      { ...v7Root, v: 6 },
      { ...v8Root, v: 9 },
      { ...v8Root, v: "8" },
      { ...v7Root, appPath: DEFAULT_SWARM_APP_PATH },
      { ...v7Root, bindingPath: DEFAULT_SWARM_BINDING_PATH },
      { ...v7Root, names: {} },
      { ...v7Root, extra: true },
      {
        v: 7,
        configUrl,
        templatePath: paths.templatePath,
        registryPath: paths.registryPath,
      },
      { ...v7Root, configUrl: `${configUrl}/` },
      { ...v7Root, templatePath: "../bad" },
    ]) {
      expect(() => parseSwarmRootState(bad)).toThrow();
    }
  });

  it("UT-ROOT-03: normalizes v8 and v7 root paths via resolveSwarmRootPaths", () => {
    const defaultV8: SwarmRootStateV8 = { v: 8, configUrl, ...v8Paths };
    expect(resolveSwarmRootPaths(defaultV8)).toEqual({
      rootVersion: 8,
      appPath: "ipab/apps",
      bindingPath: "ipab/bindings",
      registryPath: "ipab/bindings",
      skillPath: "ipab/skills",
      templatePath: "ipab/templates",
    });

    const customV8: SwarmRootStateV8 = {
      v: 8,
      configUrl,
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      skillPath: "custom/skills",
      templatePath: "custom/templates",
    };
    expect(resolveSwarmRootPaths(customV8)).toEqual({
      rootVersion: 8,
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      registryPath: "custom/bindings",
      skillPath: "custom/skills",
      templatePath: "custom/templates",
    });

    const defaultV7: LegacyV7SwarmRootState = {
      v: 7,
      configUrl,
      templatePath: "ipab/templates",
      registryPath: "ipab/registry",
      skillPath: "ipab/skills",
    };
    expect(resolveSwarmRootPaths(defaultV7)).toEqual({
      rootVersion: 7,
      appPath: DEFAULT_SWARM_APP_PATH,
      bindingPath: "ipab/registry",
      registryPath: "ipab/registry",
      skillPath: "ipab/skills",
      templatePath: "ipab/templates",
    });

    const customV7: LegacyV7SwarmRootState = {
      v: 7,
      configUrl,
      templatePath: "custom/tpl",
      registryPath: "custom/reg",
      skillPath: "custom/sk",
    };
    expect(resolveSwarmRootPaths(customV7)).toEqual({
      rootVersion: 7,
      appPath: DEFAULT_SWARM_APP_PATH,
      bindingPath: "custom/reg",
      registryPath: "custom/reg",
      skillPath: "custom/sk",
      templatePath: "custom/tpl",
    });
  });
});
