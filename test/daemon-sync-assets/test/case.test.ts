import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(testcase.topology.networks).toEqual({
      lan: { clients: ["owner", "member"] },
    });
    expect(
      testcase.steps.filter((step) => "copy" in step).map((step) => step.id),
    ).toEqual(["handoff-config", "handoff-request"]);
    for (const step of testcase.steps) {
      if ("run" in step) {
        expect(step.run).not.toContain("node -e");
        expect(step.run).not.toContain("base64 -d");
        expect(step.run).not.toContain("for _ in");
      }
    }
    const steps = testcase.steps.map((step) => step.id);
    expect(steps.indexOf("baseline")).toBeLessThan(
      steps.indexOf("build-template"),
    );
    expect(steps.indexOf("build-template")).toBeLessThan(
      steps.indexOf("publish"),
    );
    expect(steps.indexOf("build-app")).toBeLessThan(steps.indexOf("publish"));
    expect(steps.indexOf("build-skill")).toBeLessThan(steps.indexOf("publish"));
    expect(steps.indexOf("publish")).toBeLessThan(steps.indexOf("sync-status"));
    for (const id of [
      "pivot-ready",
      "baseline",
      "sync-status",
      "sync-templates",
      "sync-registry",
      "sync-skills",
    ]) {
      const step = testcase.steps.find((item) => item.id === id);
      if (!step || !("run" in step)) throw new Error(`Missing step: ${id}`);
      expect(step.retry).toEqual({ timeout: 60_000, interval: 1_000 });
    }
    const retained = testcase.steps.find(
      (step) => step.id === "retained-store",
    );
    if (!retained || !("run" in retained))
      throw new Error("Missing retained-store");
    expect(retained.run).toContain("ipab --json store gc");
    expect(retained.run).toContain('ipab --json bundle inspect "$tpl"');
    expect(retained.run).toContain('ipab --json bundle inspect "$app"');
    expect(retained.run).toContain('ipab --json bundle inspect "$skill"');
  });
});
