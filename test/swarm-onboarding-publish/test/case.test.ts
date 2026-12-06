import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
  });

  test("owns a LAN onboarding and ordinary-member receipt workflow, not shell smoke", () => {
    expect(testcase.topology).toEqual({
      clients: ["owner", "member"],
      networks: { lan: { clients: ["owner", "member"] } },
    });
    const ids = testcase.steps.map((step) => step.id);
    for (const [before, after] of [
      ["request", "handoff-request"],
      ["handoff-request", "approve"],
      ["approve", "join-sync"],
      ["owner-daemon-ready", "publish"],
      ["copy-content", "build-content"],
      ["build-content", "publish"],
      ["publish", "published-status"],
      ["published-status", "published-index-ready"],
      ["published-index-ready", "remote-search"],
      ["remote-search", "owner-get"],
      ["owner-get", "owner-verify-cid"],
    ])
      expect(ids.indexOf(before!)).toBeLessThan(ids.indexOf(after!));
    const configCopy = testcase.steps.find(
      (step) => step.id === "handoff-config",
    );
    expect(configCopy && "copy" in configCopy && configCopy.copy).toEqual({
      from: "client://owner/home/lab/creation.json",
      to: "client://member/home/lab/creation.json",
    });
    const requestCopy = testcase.steps.find(
      (step) => step.id === "handoff-request",
    );
    expect(requestCopy && "copy" in requestCopy && requestCopy.copy).toEqual({
      from: "client://member/home/lab/request.json",
      to: "client://owner/home/lab/request.json",
    });
    const contentCopy = testcase.steps.find(
      (step) => step.id === "copy-content",
    );
    expect(contentCopy && "copy" in contentCopy && contentCopy.copy).toEqual({
      from: "bundle:///fixtures/content",
      to: "client://member/home/lab/content",
    });
    const retryIds = new Set([
      "owner-daemon-ready",
      "member-daemon-ready",
      "published-index-ready",
    ]);
    for (const step of testcase.steps) {
      expect(step.assert.length).toBeGreaterThan(0);
      if ("run" in step) {
        expect(step.timeout).toBeGreaterThan(0);
        expect(step.timeout).toBeLessThanOrEqual(90_000);
        expect(step.run).not.toMatch(
          /\bsleep\b|\bfor\b|\bwhile\b|\|\|\s*true|docker|curl|node\s+-e|endpoint\.json|127\.0\.0\.1|fetch\(|published-status\.json/,
        );
        if (retryIds.has(step.id))
          expect(step.retry).toEqual({ timeout: 60_000, interval: 1_000 });
        if (step.id === "approve") expect(step.run).not.toContain("--pivot");
        if (step.id === "publish")
          expect(step.run).toContain("fs set notes/onboarding --source");
        if (step.id === "remote-search") {
          expect(step.client).toBe("member");
          expect(step.run).toContain("--schema");
        }
      }
    }
  });
});
