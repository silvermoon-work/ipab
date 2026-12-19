import { describe, expect, it } from "vitest";
import {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  defaultSwarmMeta,
  parseSwarmMeta,
} from "../src/swarm-meta.js";

describe("Swarm Meta paths", { tags: ["unit"] }, () => {
  it("accepts only current-Swarm flat Name prefixes and normalizes root paths", () => {
    expect(defaultSwarmMeta()).toEqual({
      appPath: DEFAULT_SWARM_APP_PATH,
      bindingPath: DEFAULT_SWARM_BINDING_PATH,
      registryPath: DEFAULT_SWARM_BINDING_PATH,
    });
    expect(
      parseSwarmMeta({
        registryPath: "apps",
      }),
    ).toEqual({
      appPath: "ipab/apps",
      bindingPath: "apps",
      registryPath: "apps",
    });
    expect(
      parseSwarmMeta({
        appPath: "custom/apps",
        bindingPath: "custom/bindings",
      }),
    ).toEqual({
      appPath: "custom/apps",
      bindingPath: "custom/bindings",
      registryPath: "custom/bindings",
    });
    for (const path of [
      "",
      "/absolute",
      "../parent",
      "x//y",
      "x\\y",
      "https://example.test/x",
      "ipab:///apps",
      "builtin:app.node",
    ]) {
      expect(() => parseSwarmMeta({ registryPath: path })).toThrow();
      expect(() =>
        parseSwarmMeta({ appPath: path, bindingPath: "ipab/bindings" }),
      ).toThrow();
    }
    for (const value of [
      { registryPath: "apps", swarm: "elsewhere" },
      { appPath: { name: "apps" } },
      {
        bindingPath: "ipab/bindings",
        registryPath: "ipab/registry",
      },
      {
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        skillPath: "ipab/skills",
      },
      {
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        templatePath: "ipab/templates",
      },
    ])
      expect(() => parseSwarmMeta(value)).toThrow();
  });
});
