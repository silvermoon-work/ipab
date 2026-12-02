import { describe, expect, test } from "vitest";

describe("trusted case assertions", { tags: ["release-e2e"] }, () => {
  test("requires successful commands and the exact retained shell state", async () => {
    const { succeeds, retained } = await import("../src/assertions.mjs");
    const actual = {
      exitCode: 0,
      stdout: "IPAB shell smoke\n/home/lab",
      stderr: "",
    };
    expect(() => {
      retained(actual);
    }).not.toThrow();
    expect(() => {
      succeeds({ ...actual, exitCode: 1 });
    }).toThrow();
    expect(() => {
      retained({ ...actual, stdout: "lost state" });
    }).toThrow();
    expect(() => {
      retained({ ...actual, stderr: "unexpected" });
    }).toThrow();
  });
});
