import { describe, expect, test } from "vitest";

const cid = "bafybeiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const configUrl =
  "https://variables.test:8787/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
const status = {
  root: cid,
  configUrl,
  owner: "owner",
  lastWriter: { subject: "owner" },
};
const search = {
  matches: [
    {
      name: "notes/overlap",
      targetCid: cid,
      kind: "bundle",
      bundle: { title: "Overlap bridge evidence" },
    },
  ],
  swarms: [{ headCid: cid, configUrl, total: 1 }],
};
const daemon = {
  role: "member",
  running: true,
  receiptRpc: { active: false },
  sync: { lastSuccessAt: "now" },
  pivots: [{ probe: "success" }],
};
const entry = { v: 7, configUrl };
const payload =
  JSON.stringify({ message: "Across isolated LANs — 经 Pivot", configUrl }) +
  "\n";

describe("trusted case assertions", { tags: ["release-e2e"] }, () => {
  test("accepts independent evidence and rejects false positives for each proof", async () => {
    const assertions = await import("../src/assertions.mjs");
    const examples = [
      [
        "networkShape",
        {
          client: "pivot",
          interfaces: ["1", "2", "3"],
          ipv4Forwarding: 0,
          ipv6Forwarding: 0,
          defaultRoute: false,
        },
        {
          client: "pivot",
          interfaces: ["1", "2", "3"],
          ipv4Forwarding: 1,
          ipv6Forwarding: 0,
          defaultRoute: false,
        },
      ],
      [
        "isolated",
        {
          client: "a",
          pivotReachable: true,
          remote: "172.20.1.2",
          code: "ETIMEDOUT",
        },
        {
          client: "a",
          pivotReachable: true,
          remote: "172.20.1.2",
          code: "ECONNREFUSED",
        },
      ],
      [
        "signedRequest",
        {
          v: 2,
          role: "ordinary",
          member: "a",
          owner: "owner",
          signature: "s".repeat(88),
          configUrl,
        },
        {
          v: 2,
          role: "pivot",
          member: "a",
          owner: "owner",
          signature: "s".repeat(88),
          configUrl,
        },
      ],
      [
        "created",
        {
          entry,
          creation: { configUrl },
          daemon: { ...daemon, role: "pivot", receiptRpc: { active: true } },
        },
        { entry: { ...entry, v: 6 }, creation: { configUrl }, daemon },
      ],
      [
        "joined",
        { root: { cid }, entry, status, daemon },
        { root: { cid }, entry, status, daemon: { ...daemon, role: "pivot" } },
      ],
      [
        "published",
        {
          built: { cid },
          published: { cid, contentCid: cid },
          status,
          request: { member: "a" },
        },
        {
          built: { cid },
          published: { cid, contentCid: cid },
          status: { ...status, lastWriter: { subject: "a" } },
          request: { member: "a" },
        },
      ],
      [
        "persisted",
        { search, status, cid, pin: { Type: `indirect through ${cid}` } },
        { search, status, cid, pin: { Type: "direct" } },
      ],
      [
        "searched",
        { search, status, daemon },
        {
          search: {
            ...search,
            matches: [{ ...search.matches[0], bundle: { title: "wrong" } }],
          },
          status,
          daemon,
        },
      ],
      [
        "exported",
        {
          search,
          received: { cid },
          rebuilt: { cid },
          actualPayload: payload,
          expectedPayload: payload,
          files: [".bundle-type.yaml", ".bundle.yaml", "entry.json"],
        },
        {
          search,
          received: { cid },
          rebuilt: { cid: "wrong" },
          actualPayload: payload,
          expectedPayload: payload,
          files: [".bundle-type.yaml", ".bundle.yaml", "entry.json"],
        },
      ],
    ] as const;
    for (const [name, accepted, rejected] of examples) {
      const check = assertions[name];
      expect(() => {
        check({ exitCode: 0, stdout: JSON.stringify(accepted), stderr: "" });
      }, name).not.toThrow();
      expect(() => {
        check({ exitCode: 0, stdout: JSON.stringify(rejected), stderr: "" });
      }, name).toThrow();
      expect(() => {
        check({
          exitCode: 1,
          stdout: JSON.stringify(accepted),
          stderr: "failed",
        });
      }, name).toThrow();
    }
    expect(() => {
      assertions.succeeds({ exitCode: 0, stdout: "", stderr: "" });
    }).not.toThrow();
    expect(() => {
      assertions.succeeds({ exitCode: 1, stdout: "", stderr: "failed" });
    }).toThrow();
  });

  test("accepts recursive pins or an indirect pin through the exact current HEAD only", async () => {
    const { persisted } = await import("../src/assertions.mjs");
    const result = (type: string) => ({
      exitCode: 0,
      stdout: JSON.stringify({ search, status, cid, pin: { Type: type } }),
      stderr: "",
    });
    expect(() => {
      persisted(result("recursive"));
    }).not.toThrow();
    for (const type of ["indirect", "direct", `indirect through ${cid}a`]) {
      expect(() => {
        persisted(result(type));
      }).toThrow();
    }
  });

  test("rejects stale indexes, wrong paths, CID substitutions and altered bytes", async () => {
    const { searched, exported, networkShape } =
      await import("../src/assertions.mjs");
    const result = (value: unknown) => ({
      exitCode: 0,
      stdout: JSON.stringify(value),
      stderr: "",
    });
    expect(() => {
      networkShape(
        result({
          client: "a",
          interfaces: ["172.20.1.2", "172.20.2.2"],
          ipv4Forwarding: 0,
          ipv6Forwarding: 0,
          defaultRoute: false,
        }),
      );
    }).not.toThrow();
    for (const changed of [
      { ...search, matches: [{ ...search.matches[0], name: "notes/other" }] },
      { ...search, swarms: [{ ...search.swarms[0], headCid: cid + "a" }] },
      { ...search, matches: [] },
    ])
      expect(() => {
        searched(result({ search: changed, status, daemon }));
      }).toThrow();
    const valid = {
      search,
      received: { cid },
      rebuilt: { cid },
      actualPayload: payload,
      expectedPayload: payload,
      files: [".bundle-type.yaml", ".bundle.yaml", "entry.json"],
    };
    for (const changed of [
      { ...valid, actualPayload: payload + "\n" },
      { ...valid, received: { cid: cid + "a" } },
      { ...valid, files: ["entry.json"] },
      { ...valid, expectedPayload: "forged", actualPayload: "forged" },
    ])
      expect(() => {
        exported(result(changed));
      }).toThrow();
    expect(() => {
      networkShape(
        result({
          client: "pivot",
          interfaces: ["same", "same", "same"],
          ipv4Forwarding: 0,
          ipv6Forwarding: 0,
          defaultRoute: false,
        }),
      );
    }).toThrow();
  });
});
