import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
  });

  test("rejects ambiguous steps and clients outside the declared topology", async () => {
    const first = testcase.steps[0]!;
    await expect(
      parseTestCase({ ...testcase, steps: [first, first] }),
    ).rejects.toThrow("Duplicate step ID");
    await expect(
      parseTestCase({
        ...testcase,
        steps: [
          {
            id: "unknown-client",
            client: "outside",
            run: "true",
            expected: "not reachable",
            assert: ["succeeds"],
          },
        ],
      }),
    ).rejects.toThrow("Unknown client");
  });

  test("enforces the isolated topology and request-only host transfers", () => {
    expect(testcase.topology).toEqual({
      clients: ["a", "pivot", "b"],
      networks: {
        "lan-a": { clients: ["a", "pivot"] },
        "lan-b": { clients: ["pivot", "b"] },
      },
    });
    const copies = testcase.steps.filter((step) => "copy" in step);
    expect(copies.map((step) => step.copy)).toEqual(
      ["a", "b"].map((client) => ({
        fromClient: client,
        source: `/home/lab/request-${client}.json`,
        toClient: "pivot",
        destination: `/home/lab/request-${client}.json`,
      })),
    );
    for (const client of ["a", "b"]) {
      const ids = testcase.steps.map((step) => step.id);
      expect(ids.indexOf(`request-${client}`)).toBeLessThan(
        ids.indexOf(`copy-request-${client}`),
      );
      expect(ids.indexOf(`copy-request-${client}`)).toBeLessThan(
        ids.indexOf(`approve-${client}`),
      );
      expect(ids.indexOf(`approve-${client}`)).toBeLessThan(
        ids.indexOf(`join-${client}`),
      );
    }
    const ids = testcase.steps.map((step) => step.id);
    expect(ids.indexOf("publish-a")).toBeLessThan(
      ids.indexOf("remote-search-b"),
    );
    expect(ids.indexOf("remote-search-b")).toBeLessThan(ids.indexOf("get-b"));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
