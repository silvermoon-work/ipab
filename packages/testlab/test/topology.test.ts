import { describe, expect, test } from "vitest";
import { imageName, parseTopology, runId } from "../src/topology.js";

describe("topology boundary", { tags: ["unit"] }, () => {
  test("models overlapping membership without any scenario roles", () => {
    const topology = {
      clients: ["a", "b", "c"],
      networks: {
        lan: { clients: ["a", "b"] },
        overlay: { clients: ["b", "c"] },
      },
    };
    expect(parseTopology(topology)).toEqual(topology);
    expect(parseTopology({ clients: ["a"], networks: {} }).networks).toEqual(
      {},
    );
    expect(
      parseTopology(
        JSON.parse(
          '{"clients":["a"],"networks":{"constructor":{"clients":["a"]}}}',
        ),
      ).networks.constructor,
    ).toEqual({ clients: ["a"] });
  });

  test.each([
    null,
    [],
    {},
    { clients: [], networks: {} },
    { clients: ["a", "a"], networks: {} },
    { clients: ["../x"], networks: {} },
    { clients: ["A"], networks: {} },
    { clients: ["a"], networks: null },
    { clients: ["a"], networks: [] },
    { clients: ["a"], networks: { bad: { clients: ["missing"] } } },
    { clients: ["a"], networks: { bad: { clients: ["a", "a"] } } },
    { clients: ["a"], networks: { bad: { clients: [] } } },
    { clients: ["a"], networks: { bad: [] } },
    { clients: ["a"], networks: { bad: { clients: ["a"], pivot: true } } },
    { clients: ["a"], networks: { "bad;name": { clients: ["a"] } } },
    { clients: ["a"], networks: {}, swarm: {} },
    {
      clients: ["a"],
      networks: Object.fromEntries(
        Array.from({ length: 33 }, (_, i) => [`n${i}`, { clients: ["a"] }]),
      ),
    },
    { clients: Array.from({ length: 33 }, (_, i) => `a${i}`), networks: {} },
  ])("rejects malformed or unknown topology data: %j", (value) => {
    expect(() => parseTopology(value)).toThrow();
  });

  test("validates run and image identifiers before Docker sees them", () => {
    expect(runId("a".repeat(32))).toBe("a".repeat(32));
    expect(imageName("localhost:5000/ipab:test")).toContain("ipab");
    for (const bad of ["--help", "../", "", "a;echo", "x\n"]) {
      expect(() => runId(bad)).toThrow();
      expect(() => imageName(bad)).toThrow();
    }
  });
});
