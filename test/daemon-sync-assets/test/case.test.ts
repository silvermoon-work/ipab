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
    ).toEqual([
      "handoff-config",
      "handoff-request",
      "copy-template",
      "copy-app",
      "copy-content-type",
      "copy-skill",
    ]);
    const memberCopies = testcase.steps.filter(
      (step) => "copy" in step && step.copy.to.startsWith("client://member/"),
    );
    expect(memberCopies.map((step) => step.id)).toEqual(["handoff-config"]);
    for (const step of testcase.steps) {
      if ("copy" in step) {
        expect(step.copy.from).toMatch(/^(bundle:\/\/\/|client:\/\/)/);
        expect(step.copy.to).toMatch(/^client:\/\/(owner|member)\/home\/lab\//);
      }
      if ("run" in step) {
        expect(step.run).not.toContain("node -e");
        expect(step.run).not.toContain("base64 -d");
        expect(step.run).not.toContain("for _ in");
      }
    }
    const steps = testcase.steps.map((step) => step.id);
    expect(steps.indexOf("baseline")).toBeLessThan(
      steps.indexOf("copy-template"),
    );
    expect(steps.indexOf("copy-template")).toBeLessThan(
      steps.indexOf("build-template"),
    );
    expect(steps.indexOf("copy-app")).toBeLessThan(steps.indexOf("build-app"));
    expect(steps.indexOf("copy-content-type")).toBeLessThan(
      steps.indexOf("build-app"),
    );
    expect(steps.indexOf("copy-skill")).toBeLessThan(
      steps.indexOf("build-skill"),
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
