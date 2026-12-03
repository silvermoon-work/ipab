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

  test("enforces the isolated topology, metadata-only host transfers, and ordinary CLI steps", () => {
    expect(testcase.topology).toEqual({
      clients: ["a", "pivot", "b"],
      networks: {
        "lan-a": { clients: ["a", "pivot"] },
        "lan-b": { clients: ["pivot", "b"] },
      },
    });
    const copies = testcase.steps.filter((step) => "copy" in step);
    expect(copies.map((step) => step.copy)).toEqual([
      {
        from: "client://pivot/home/lab/peer-b.ip",
        to: "client://a/home/lab/peer-b.ip",
      },
      {
        from: "client://pivot/home/lab/peer-a.ip",
        to: "client://b/home/lab/peer-a.ip",
      },
      {
        from: "client://pivot/home/lab/creation.json",
        to: "client://a/home/lab/creation.json",
      },
      {
        from: "client://a/home/lab/request-a.json",
        to: "client://pivot/home/lab/request-a.json",
      },
      {
        from: "client://pivot/home/lab/creation.json",
        to: "client://b/home/lab/creation.json",
      },
      {
        from: "client://b/home/lab/request-b.json",
        to: "client://pivot/home/lab/request-b.json",
      },
      {
        from: "bundle:///fixtures/content",
        to: "client://a/home/lab/content",
      },
    ]);
    for (const step of testcase.steps) {
      if ("run" in step) {
        expect(step.run).not.toContain("node <<");
        expect(step.run).not.toContain("spawnSync");
        expect(step.run).not.toContain("endpoint.json");
        expect(step.run).not.toContain("while [");
        expect(step.run).not.toContain("---STATUS---");
        expect(step.run).not.toContain("---ENTRY---");
        expect(step.run).not.toContain("---PUBLISHED---");
        expect(step.run).not.toContain("---PAYLOAD---");
      }
    }
    const byId = new Map(testcase.steps.map((step) => [step.id, step]));
    for (const id of [
      "pivot-ready",
      "join-a",
      "join-b",
      "pivot-search",
      "remote-search-b",
    ]) {
      const target = byId.get(id);
      expect(target && "run" in target ? target.retry : undefined).toEqual({
        timeout: 60_000,
        interval: 1_000,
      });
    }
    const ids = testcase.steps.map((step) => step.id);
    expect(ids.indexOf("create-swarm")).toBeLessThan(
      ids.indexOf("pivot-ready"),
    );
    for (const client of ["a", "b"]) {
      expect(ids.indexOf(`copy-config-${client}`)).toBeLessThan(
        ids.indexOf(`configure-${client}`),
      );
      expect(ids.indexOf(`configure-${client}`)).toBeLessThan(
        ids.indexOf(`request-${client}`),
      );
      expect(ids.indexOf(`request-${client}`)).toBeLessThan(
        ids.indexOf(`copy-request-${client}`),
      );
      expect(ids.indexOf(`copy-request-${client}`)).toBeLessThan(
        ids.indexOf(`approve-${client}`),
      );
      expect(ids.indexOf(`approve-${client}`)).toBeLessThan(
        ids.indexOf(`get-root-${client}`),
      );
      expect(ids.indexOf(`get-root-${client}`)).toBeLessThan(
        ids.indexOf(`root-entry-${client}`),
      );
      expect(ids.indexOf(`root-entry-${client}`)).toBeLessThan(
        ids.indexOf(`join-${client}`),
      );
    }
    expect(ids.indexOf("stage-bundle-a")).toBeLessThan(
      ids.indexOf("write-entry-a"),
    );
    expect(ids.indexOf("write-entry-a")).toBeLessThan(ids.indexOf("build-a"));
    expect(ids.indexOf("build-a")).toBeLessThan(ids.indexOf("publish-a"));
    expect(ids.indexOf("publish-a")).toBeLessThan(
      ids.indexOf("status-after-publish-a"),
    );
    expect(ids.indexOf("status-after-publish-a")).toBeLessThan(
      ids.indexOf("pivot-status-after"),
    );
    expect(ids.indexOf("pivot-status-after")).toBeLessThan(
      ids.indexOf("pivot-search"),
    );
    expect(ids.indexOf("pivot-search")).toBeLessThan(
      ids.indexOf("pivot-get-local"),
    );
    expect(ids.indexOf("pivot-get-local")).toBeLessThan(
      ids.indexOf("status-b-after"),
    );
    expect(ids.indexOf("status-b-after")).toBeLessThan(
      ids.indexOf("remote-search-b"),
    );
    expect(ids.indexOf("remote-search-b")).toBeLessThan(ids.indexOf("get-b"));
    expect(ids.indexOf("get-b")).toBeLessThan(ids.indexOf("rebuild-b"));
    expect(ids.indexOf("rebuild-b")).toBeLessThan(
      ids.indexOf("isolation-a-after"),
    );
    expect(ids.indexOf("rebuild-b")).toBeLessThan(
      ids.indexOf("isolation-b-after"),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });
});
