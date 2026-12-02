import { describe, expect, it } from "vitest";
import {
  legacySwarmStateSchema,
  parseSwarmRootState,
  parseSwarmState,
  previousSwarmStateSchema,
  swarmRootSchema,
  swarmStateSchema,
} from "../src/swarm-state.js";

const configUrl =
  "https://variables.example/v1/0123456789abcdef/fedcba9876543210";
const paths = {
  templatePath: "ipab/template",
  registryPath: "ipab/registry",
  skillPath: "ipab/skills",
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

  it("parses exact v7 Swarm root state without names and rejects invalid shapes", () => {
    const rootState = { v: 7 as const, configUrl, ...paths };
    expect(parseSwarmRootState(rootState)).toEqual(rootState);
    expect(
      new Set([
        legacySwarmStateSchema.cid.toString(),
        previousSwarmStateSchema.cid.toString(),
        swarmStateSchema.cid.toString(),
        swarmRootSchema.cid.toString(),
      ]).size,
    ).toBe(4);
    for (const bad of [
      { ...rootState, names: {} },
      { ...rootState, v: 6 },
      { ...rootState, extra: true },
      {
        v: 7,
        configUrl,
        templatePath: paths.templatePath,
        registryPath: paths.registryPath,
      },
      { ...rootState, configUrl: `${configUrl}/` },
      { ...rootState, templatePath: "../bad" },
    ])
      expect(() => parseSwarmRootState(bad)).toThrow();
  });
});
