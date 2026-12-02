import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";
import { readiness } from "../src/commands.mjs";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(testcase.topology.networks).toEqual({
      lan: { clients: ["owner", "member"] },
    });
    expect(
      testcase.steps.filter((step) => "copy" in step).map((step) => step.id),
    ).toEqual(["handoff-request"]);
    expect(readiness(true)).toContain('"pivot"');
    expect(readiness(false)).toContain('"member"');
    const steps = testcase.steps.map((step) => step.id);
    expect(steps.indexOf("baseline")).toBeLessThan(steps.indexOf("publish"));
    expect(steps.indexOf("publish")).toBeLessThan(
      steps.indexOf("periodic-sync"),
    );
    const periodic = testcase.steps.find((step) => step.id === "periodic-sync");
    if (!periodic || !("run" in periodic))
      throw new Error("Missing periodic sync");
    expect(periodic.run).toContain(
      'swarm.sync.headCid!==read("baseline.json")',
    );
  });
});
