import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";
import { readiness } from "../src/commands.mjs";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(testcase.topology.networks).toEqual({
      lan: { clients: ["owner", "consumer"] },
    });
    expect(
      testcase.steps.filter((step) => "copy" in step).map((step) => step.id),
    ).toEqual(["handoff-request"]);
    expect(readiness(false)).toContain('"member"');
    const open = testcase.steps.find((step) => step.id === "open");
    if (!open || !("run" in open)) throw new Error("Missing open step");
    expect(open.run).toContain(
      "ipab open --log ipab://work/inputs/calculation",
    );
  });
});
