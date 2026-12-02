import { describe, expect, test } from "vitest";
import { Script } from "node:vm";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";
import { quote } from "../src/scenario.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(quote("it's exact")).toBe("'it'\\''s exact'");
    expect(testcase.topology.clients).toEqual(["owner", "writer", "excluded"]);
    const byId = new Map(testcase.steps.map((s) => [s.id, s]));
    for (const id of [
      "no-pivot",
      "owner-only-grant",
      "writer-publish",
      "exclude-rotate",
      "excluded-denied",
    ]) {
      expect(byId.get(id)).toHaveProperty("assert", ["evidence"]);
    }
    const exclude = byId.get("exclude-rotate");
    expect(exclude && "run" in exclude && exclude.run).toContain(
      '"swarm","exclude"',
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
