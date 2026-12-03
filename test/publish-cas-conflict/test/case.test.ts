import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the streamlined shell-based scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(testcase.topology.clients).toEqual(["pivot", "a", "b"]);
    const byId = new Map(testcase.steps.map((s) => [s.id, s]));
    const expectedAssertions: ReadonlyArray<[string, string]> = [
      ["create", "created"],
      ["pivot-ready", "pivotReady"],
      ["history-publish", "historyPublished"],
      ["history-unpin", "succeeds"],
      ["history-evict", "historyEvicted"],
      ["history-probe", "historyUnavailable"],
      ["request-a", "succeeds"],
      ["request-file-a", "requested"],
      ["approve-a", "approved"],
      ["activate-a", "activated"],
      ["content-a", "built"],
      ["race-gate", "gateCreated"],
      ["launch-a", "launched"],
      ["launch-b", "launched"],
      ["collect-a", "collected"],
      ["collect-b", "collected"],
      ["verify-conflict", "verifyConflict"],
      ["exact-old-cas", "replaced"],
      ["replacement-head", "replacementHead"],
      ["stale-cas-reject", "staleConflict"],
      ["stale-cas-preserved", "stalePreserved"],
    ];
    for (const [id, assertion] of expectedAssertions) {
      expect(byId.get(id)).toHaveProperty("assert", [assertion]);
    }
    for (const step of testcase.steps) {
      if ("run" in step) {
        expect(step.run.split("\n").length).toBeLessThanOrEqual(5);
        expect(step.run).not.toContain("spawnSync");
        expect(step.run).not.toContain("node:assert");
        expect(step.run).not.toContain("state/swarm-daemon/endpoint.json");
        expect(step.run).not.toContain("for _ in");
        expect(step.run).not.toContain("===");
      }
    }
    const runOf = (id: string) => {
      const found = byId.get(id);
      expect(found && "run" in found ? found.run : "").not.toBe("");
      return found && "run" in found ? found.run : "";
    };
    expect(runOf("pivot-ready")).toBe("ipab --json swarm status --refresh");
    expect(byId.get("pivot-ready")).toMatchObject({
      retry: { timeout: 60_000, interval: 1_000 },
    });
    expect(byId.get("collect-a")).toMatchObject({
      retry: { timeout: 85_000, interval: 200 },
    });
    expect(byId.get("collect-b")).toMatchObject({
      retry: { timeout: 85_000, interval: 200 },
    });
    expect(runOf("launch-a")).toContain(
      "ipab --json publish notes/race /home/lab/note.car --snapshot",
    );
    expect(runOf("stale-cas-reject")).toContain(
      'ipab --json publish notes/race /home/lab/note.car --expect "$old_cid"',
    );
  });
});
