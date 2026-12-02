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
      ["build-content", "publish"],
      ["publish", "remote-search"],
      ["publish", "published-index-ready"],
      ["published-index-ready", "remote-search"],
      ["remote-search", "owner-get"],
    ])
      expect(ids.indexOf(before!)).toBeLessThan(ids.indexOf(after!));
    const requestCopy = testcase.steps.find(
      (step) => step.id === "handoff-request",
    );
    expect(requestCopy && "copy" in requestCopy && requestCopy.copy).toEqual({
      fromClient: "member",
      source: "/home/lab/request.json",
      toClient: "owner",
      destination: "/home/lab/request.json",
    });
    for (const step of testcase.steps) {
      expect(step.assert.length).toBeGreaterThan(0);
      if ("run" in step) {
        expect(step.timeout).toBeGreaterThan(0);
        expect(step.timeout).toBeLessThanOrEqual(90_000);
        expect(step.run).not.toMatch(/\bsleep\b|\|\|\s*true|docker|curl/);
        if (step.id === "approve") expect(step.run).not.toContain("--pivot");
        if (step.id === "publish") expect(step.run).toContain("--snapshot");
        if (step.id === "remote-search") {
          expect(step.client).toBe("member");
          expect(step.run).toContain("--schema");
          expect(step.run).toContain('read("publication.json")');
        }
      }
    }
  });
});
