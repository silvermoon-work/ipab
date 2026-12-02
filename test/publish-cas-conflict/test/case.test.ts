import { describe, expect, test } from "vitest";
import { Script } from "node:vm";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";
import { quote } from "../src/scenario.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(quote("it's exact")).toBe("'it'\\''s exact'");
    expect(testcase.topology.clients).toEqual(["pivot", "a", "b"]);
    const byId = new Map(testcase.steps.map((s) => [s.id, s]));
    for (const id of [
      "history-unavailable",
      "launch-a",
      "launch-b",
      "verify-conflict",
      "exact-old-cas",
      "stale-cas",
    ]) {
      expect(byId.get(id)).toHaveProperty("assert", ["evidence"]);
    }
    expect(JSON.stringify(byId.get("launch-a"))).toContain("spawnSync");
    expect(JSON.stringify(byId.get("launch-b"))).toContain("spawnSync");
    expect(JSON.stringify(byId.get("history-unavailable"))).toContain(
      "refs/local",
    );
    for (const step of testcase.steps) {
      if ("run" in step) {
        expect(
          () =>
            new Script(
              step.run.slice("node -e '".length, -1).replaceAll("'\\''", "'"),
            ),
        ).not.toThrow();
      }
    }
  });
});
