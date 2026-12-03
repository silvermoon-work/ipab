import { describe, expect, it } from "vitest";
import { projectConfig } from "../src/domain.js";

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
});
