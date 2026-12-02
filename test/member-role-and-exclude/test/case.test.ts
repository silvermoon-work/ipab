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
      "writer-warm-head",
      "owner-disable-pivot",
      "no-pivot",
      "owner-only-grant",
      "writer-publish",
      "exclude-rotate",
      "excluded-denied",
    ]) {
      expect(byId.get(id)).toHaveProperty("assert", ["evidence"]);
    }
    const ids = testcase.steps.map((step) => step.id);
    const phases = [
      "owner-initial-ready",
      "approve-writer",
      "writer-warm-head",
      "owner-disable-pivot",
      "no-pivot",
      "owner-pivot",
      "owner-ready",
      "writer-publish",
    ];
    expect(phases.map((id) => ids.indexOf(id))).toEqual(
      phases.map((id) => ids.indexOf(id)).sort((a, b) => a - b),
    );
    const warm = byId.get("writer-warm-head");
    expect(warm && "run" in warm && warm.run).toContain(
      '"get","--refresh","ipab://work/"',
    );
    const disabled = byId.get("owner-disable-pivot");
    expect(disabled && "run" in disabled && disabled.run).toContain(
      "identity.pid,endpoint.pid",
    );
    const noPivot = byId.get("no-pivot");
    expect(noPivot && "run" in noPivot && noPivot.run).toContain(
      'read("warm-head.json")',
    );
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
