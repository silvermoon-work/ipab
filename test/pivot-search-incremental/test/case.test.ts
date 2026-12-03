import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";

describe("remote incremental search contract", { tags: ["unit"] }, () => {
  test("validates the LAN, signed Request transfer and concise shell steps without executing assertions", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(testcase.topology).toEqual({
      clients: ["pivot", "member"],
      networks: { lan: { clients: ["pivot", "member"] } },
    });
    const copies = testcase.steps.filter((step) => "copy" in step);
    expect(copies).toHaveLength(4);
    expect(copies.map((step) => [step.id, step.copy])).toEqual([
      [
        "copy-config",
        {
          from: "client://pivot/home/lab/creation.json",
          to: "client://member/home/lab/creation.json",
        },
      ],
      [
        "copy-request",
        {
          from: "client://member/home/lab/request.json",
          to: "client://pivot/home/lab/request.json",
        },
      ],
      [
        "copy-design",
        {
          from: "bundle:///fixtures/design",
          to: "client://member/home/lab/design",
        },
      ],
      [
        "copy-template",
        {
          from: "bundle:///fixtures/template",
          to: "client://member/home/lab/template",
        },
      ],
    ]);
    const runs = testcase.steps.filter((step) => "run" in step);
    expect(runs.every((step) => !step.run.includes("spawnSync"))).toBe(true);
    expect(runs.every((step) => !step.run.includes("assert/strict"))).toBe(
      true,
    );
    expect(runs.every((step) => !step.run.includes("base64 -d"))).toBe(true);
    expect(runs.every((step) => !step.run.includes("for _ in"))).toBe(true);
    expect(runs.every((step) => step.run.split("\n").length <= 5)).toBe(true);

    const byId = (id: string) => runs.find((step) => step.id === id);
    expect(byId("build-design")?.run).toContain(
      "ipab --json bundle build /home/lab/design --output /home/lab/design.car",
    );
    expect(byId("publish-design")?.run).toContain(
      "ipab --json publish docs/design /home/lab/design.car --snapshot",
    );
    expect(byId("build-template")?.run).toContain(
      "ipab --json bundle build /home/lab/template --output /home/lab/template.car",
    );
    expect(byId("search-filter-bundles")?.run).toContain(
      '--schema "$DESIGN_SCHEMA"',
    );
    expect(byId("search-page-1")?.run).toContain("--limit 2 --offset 0");
    expect(byId("search-page-2")?.run).toContain("--limit 2 --offset 2");
    expect(byId("search-page-3")?.run).toContain("--limit 2 --offset 4");
    expect(byId("update-design")?.run).toContain('--expect "$PUBLISHED_CID"');
    expect(byId("remove-template")?.run).toContain(
      "ipab --json templates remove prune/only",
    );
    for (const id of [
      "wait-search-ready",
      "search-initial-design",
      "search-updated-design",
      "search-pruned",
      "wait-pivot-stopped",
      "no-pivot",
    ]) {
      expect(byId(id)?.retry?.timeout).toBe(60_000);
    }
  });

  test("rejects a Request copy to an undeclared client", async () => {
    const invalid = structuredClone(testcase);
    const copy = invalid.steps.find((step) => "copy" in step);
    if (!copy || !("copy" in copy)) throw new Error("Missing Request transfer");
    copy.copy.to = "client://outsider/home/lab/creation.json";
    await expect(parseTestCase(invalid)).rejects.toThrow("Unknown client");
  });
});
