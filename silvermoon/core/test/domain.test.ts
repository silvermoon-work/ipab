import { describe, expect, it } from "vitest";
import { SilvermoonError, projectConfig } from "../src/domain.js";

describe("projectConfig field-level diagnostics", { tags: ["unit"] }, () => {
  it("reports missing version: 2 explicitly", () => {
    expect(() =>
      projectConfig("primaryRepository: owner/repo\nprimaryBranch: main\n"),
    ).toThrow(/version: 2/);
  });

  it("reports unsupported version explicitly", () => {
    expect(() =>
      projectConfig(
        "version: 1\nprimaryRepository: owner/repo\nprimaryBranch: main\n",
      ),
    ).toThrow(/Unsupported project configuration version \(1\)/);
  });

  it("reports missing primaryRepository and primaryBranch separately", () => {
    expect(() => projectConfig("version: 2\nprimaryBranch: main\n")).toThrow(
      /primaryRepository/,
    );
    expect(() =>
      projectConfig("version: 2\nprimaryRepository: owner/repo\n"),
    ).toThrow(/primaryBranch/);
  });

  it("lists all allowed fields including checkpointAcceptance on unknown key", () => {
    expect(() =>
      projectConfig(
        "version: 2\nprimaryRepository: owner/repo\nprimaryBranch: main\nextra: true\n",
      ),
    ).toThrow(/checkpointAcceptance/);
  });

  it("accepts valid v2 config with optional preferredLanguage and checkpointAcceptance", () => {
    expect(
      projectConfig(
        [
          "version: 2",
          "primaryRepository: owner/repo",
          "primaryBranch: main",
          "preferredLanguage: zh-CN",
          "checkpointAcceptance:",
          "  test-spec: delegated",
          "  implementation: consensus",
        ].join("\n"),
      ),
    ).toEqual({
      version: 2,
      primaryRepository: "owner/repo",
      primaryBranch: "main",
      preferredLanguage: "zh-CN",
      checkpointAcceptance: {
        "test-spec": "delegated",
        implementation: "consensus",
      },
    });
  });

  it("rejects null, unknown stage key, and invalid mode in project checkpointAcceptance (TC-05.1)", () => {
    const cases = [
      [
        "version: 2",
        "primaryRepository: owner/repo",
        "primaryBranch: main",
        "checkpointAcceptance:",
        "  technical-spec: null",
      ].join("\n"),
      [
        "version: 2",
        "primaryRepository: owner/repo",
        "primaryBranch: main",
        "checkpointAcceptance:",
        "  unknown-stage: delegated",
      ].join("\n"),
      [
        "version: 2",
        "primaryRepository: owner/repo",
        "primaryBranch: main",
        "checkpointAcceptance:",
        "  requirements: inherit",
      ].join("\n"),
    ];
    for (const yamlSource of cases) {
      let caught: unknown;
      try {
        projectConfig(yamlSource);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SilvermoonError);
      expect((caught as SilvermoonError).code).toBe("config");
    }
  });
});
