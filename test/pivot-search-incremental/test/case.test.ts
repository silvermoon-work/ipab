import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { fixtureCid, schemaCid, testcase } from "../src/testcase.js";

describe("remote incremental search contract", { tags: ["unit"] }, () => {
  test("validates the LAN, signed Request transfer and bounded indexed HEAD polls without executing assertions", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(testcase.topology).toEqual({
      clients: ["pivot", "member"],
      networks: { lan: { clients: ["pivot", "member"] } },
    });
    expect(testcase.steps.filter((step) => "copy" in step)).toHaveLength(2);
    const runs = testcase.steps.filter((step) => "run" in step);
    expect(runs.find((step) => step.id === "publish")?.run).toContain(
      fixtureCid,
    );
    expect(runs.find((step) => step.id === "filters-pages")?.run).toContain(
      schemaCid,
    );
    expect(runs.find((step) => step.id === "update")?.run).toContain(
      '"--expect"',
    );
    expect(runs.find((step) => step.id === "delete-prune")?.run).toContain(
      '"templates","remove"',
    );
    expect(runs.find((step) => step.id === "no-pivot")?.run).toContain(
      "No Pivot search service is available",
    );
  });

  test("rejects a Request copy to an undeclared client", async () => {
    const invalid = structuredClone(testcase);
    const copy = invalid.steps.find((step) => "copy" in step);
    if (!copy || !("copy" in copy)) throw new Error("Missing Request transfer");
    copy.copy.toClient = "outsider";
    await expect(parseTestCase(invalid)).rejects.toThrow("Unknown client");
  });
});
