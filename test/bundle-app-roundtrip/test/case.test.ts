import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(testcase.topology.networks).toEqual({
      lan: { clients: ["owner", "consumer"] },
    });
    expect(
      testcase.steps.filter((step) => "copy" in step).map((step) => step.id),
    ).toEqual(["handoff-config", "handoff-request"]);
    for (const step of testcase.steps) {
      if (!("run" in step)) continue;
      expect(step.run).not.toContain("node -e");
      expect(step.run).not.toContain("spawnSync");
      expect(step.run).not.toContain("endpoint.json");
      expect(step.run).not.toContain("base64 -d");
      expect(step.run).not.toContain("for i in");
      expect(step.run).not.toContain("sleep ");
    }

    const byId = (id: string) => {
      const step = testcase.steps.find((entry) => entry.id === id);
      if (!step || !("run" in step)) throw new Error(`Missing run step: ${id}`);
      return step;
    };

    const pivotReady = byId("pivot-ready");
    expect(pivotReady.run).toBe("ipab --json swarm status --refresh");
    expect(pivotReady.retry).toEqual({ timeout: 60_000, interval: 1_000 });

    const indexReady = byId("index-ready");
    expect(indexReady.run).toBe(
      "ipab --json search calculator --refresh --prefix apps --kind bundle",
    );
    expect(indexReady.retry).toEqual({ timeout: 60_000, interval: 1_000 });

    expect(byId("build-content").run).toContain(
      "ipab --json bundle build /home/lab/content --no-import --output /home/lab/content.car",
    );
    expect(byId("build-app").run).toContain(
      "ipab --json bundle build /home/lab/app --no-import --output /home/lab/app.car",
    );
    expect(byId("open").run).toBe(
      "ipab open --log ipab://work/inputs/calculation",
    );
  });
});
