import { describe, expect, test } from "vitest";

const cid = "bafybeiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const otherCid = "bafybeibbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const configUrl =
  "https://variables.test:8787/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";

const pivotStatus = {
  root: cid,
  configUrl,
  owner: "owner",
  lastWriter: { subject: "owner" },
  networking: {
    daemon: { status: "current", updatedAt: "now", error: null },
    connections: { observedAt: "now", freshness: "current", peers: [] },
    pivots: [{ publicKey: "owner", localStatus: "self", selected: false }],
  },
};

const memberStatus = {
  root: cid,
  configUrl,
  owner: "owner",
  lastWriter: { subject: "owner" },
  networking: {
    daemon: { status: "current", updatedAt: "now", error: null },
    connections: { observedAt: "now", freshness: "current", peers: [{}] },
    pivots: [
      {
        publicKey: "owner",
        localStatus: "selected",
        selected: true,
        probe: { result: "success" },
      },
    ],
  },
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

const entry = { v: 7, configUrl };
const requestA = {
  v: 2,
  role: "ordinary",
  member: "a",
  owner: "owner",
  signature: "s".repeat(88),
  configUrl,
};

const networkOutput = (
  ips: string[],
  routes: Array<{ dst: string }> = [{ dst: "172.22.0.0/16" }],
  forwarding = "0\n0\n",
) =>
  [
    JSON.stringify([
      {
        ifname: "lo",
        addr_info: [{ family: "inet", scope: "host", local: "127.0.0.1" }],
      },
      ...ips.map((local, index) => ({
        ifname: `eth${index}`,
        addr_info: [{ family: "inet", scope: "global", local }],
      })),
    ]),
    JSON.stringify(routes),
    forwarding,
  ]
    .join("\n---ROUTES---\n")
    .replace(
      "\n---ROUTES---\n" + JSON.stringify(routes) + "\n---ROUTES---\n",
      `\n---ROUTES---\n${JSON.stringify(routes)}\n---FORWARDING---\n`,
    );

const isolationOutput = (
  pivotSummary = "1 packets transmitted, 1 received, 0% packet loss",
  remoteLine = "remote=172.23.0.2",
  remotePing = "ping: connect: Network is unreachable",
  isolatedFlag = "isolated=true",
) =>
  `${pivotSummary}\n---ISOLATION---\n${remoteLine}\n${remotePing}\n${isolatedFlag}\n`;

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const okJson = (value: unknown) => ok(`${JSON.stringify(value)}\n`);
const fail = (stdout: string) => ({ exitCode: 1, stdout, stderr: "failed" });

const priorSteps = {
  "create-swarm": okJson({ configUrl }),
  "request-a": okJson(requestA),
  "build-a": okJson({ cid }),
  "status-after-publish-a": okJson(memberStatus),
  "pivot-status-after": okJson(pivotStatus),
  "status-b-after": okJson(memberStatus),
  "remote-search-b": okJson(search),
  "get-b": okJson({ cid }),
};

describe("trusted case assertions", { tags: ["release-e2e"] }, () => {
  test("accepts independent evidence and rejects false positives for each proof", async () => {
    const assertions = await import("../src/assertions.mjs");

    const pivotNet = networkOutput(["172.25.0.2", "172.22.0.2", "172.23.0.1"]);
    const pivotNetForwarding = networkOutput(
      ["172.25.0.2", "172.22.0.2", "172.23.0.1"],
      [{ dst: "172.22.0.0/16" }],
      "1\n0\n",
    );
    expect(() => {
      assertions.networkShape(ok(pivotNet), { step: { client: "pivot" } });
    }).not.toThrow();
    expect(() => {
      assertions.networkShape(ok(pivotNetForwarding), {
        step: { client: "pivot" },
      });
    }).toThrow();
    expect(() => {
      assertions.networkShape(fail(pivotNet), { step: { client: "pivot" } });
    }).toThrow();

    const isoOk = isolationOutput();
    const isoBad = isolationOutput(
      "1 packets transmitted, 1 received, 0% packet loss",
      "remote=172.23.0.2",
      "1 packets transmitted, 1 received, 0% packet loss",
      "isolated=false",
    );
    expect(() => {
      assertions.isolated(ok(isoOk), { step: { client: "a" } });
    }).not.toThrow();
    expect(() => {
      assertions.isolated(ok(isoBad), { step: { client: "a" } });
    }).toThrow();
    expect(() => {
      assertions.isolated(fail(isoOk), { step: { client: "a" } });
    }).toThrow();

    expect(() => {
      assertions.swarmCreated(okJson({ configUrl }));
    }).not.toThrow();
    expect(() => {
      assertions.swarmCreated(okJson({ configUrl: "http://invalid" }));
    }).toThrow();

    expect(() => {
      assertions.gotCid(okJson({ cid }));
    }).not.toThrow();
    expect(() => {
      assertions.gotCid(okJson({ cid: "not-a-cid" }));
    }).toThrow();

    expect(() => {
      assertions.v7Entry(okJson(entry), { steps: priorSteps });
    }).not.toThrow();
    expect(() => {
      assertions.v7Entry(okJson({ ...entry, v: 6 }), { steps: priorSteps });
    }).toThrow();

    expect(() => {
      assertions.pivotReady(okJson(pivotStatus), { steps: priorSteps });
    }).not.toThrow();
    expect(() => {
      assertions.pivotReady(okJson(memberStatus), { steps: priorSteps });
    }).toThrow();

    expect(() => {
      assertions.signedRequest(okJson(requestA), { steps: priorSteps });
    }).not.toThrow();
    expect(() => {
      assertions.signedRequest(okJson({ ...requestA, role: "pivot" }), {
        steps: priorSteps,
      });
    }).toThrow();

    expect(() => {
      assertions.joined(okJson(memberStatus), { steps: priorSteps });
    }).not.toThrow();
    expect(() => {
      assertions.joined(okJson(pivotStatus), { steps: priorSteps });
    }).toThrow();

    expect(() => {
      assertions.published(okJson({ cid, contentCid: cid }), {
        steps: priorSteps,
      });
    }).not.toThrow();
    expect(() => {
      assertions.published(okJson({ cid: otherCid, contentCid: cid }), {
        steps: priorSteps,
      });
    }).toThrow();

    expect(() => {
      assertions.receiptPublished(okJson(memberStatus), { steps: priorSteps });
    }).not.toThrow();
    expect(() => {
      assertions.receiptPublished(
        okJson({ ...memberStatus, lastWriter: { subject: "a" } }),
        { steps: priorSteps },
      );
    }).toThrow();

    expect(() => {
      assertions.pivotStatusAfter(okJson(pivotStatus), { steps: priorSteps });
    }).not.toThrow();
    expect(() => {
      assertions.pivotStatusAfter(okJson(memberStatus), { steps: priorSteps });
    }).toThrow();

    expect(() => {
      assertions.memberStatusAfter(okJson(memberStatus), { steps: priorSteps });
    }).not.toThrow();
    expect(() => {
      assertions.memberStatusAfter(okJson(pivotStatus), { steps: priorSteps });
    }).toThrow();

    expect(() => {
      assertions.searched(okJson(search), {
        step: { client: "pivot" },
        steps: priorSteps,
      });
    }).not.toThrow();
    expect(() => {
      assertions.searched(okJson(search), {
        step: { client: "b" },
        steps: priorSteps,
      });
    }).not.toThrow();
    expect(() => {
      assertions.searched(
        okJson({
          ...search,
          matches: [{ ...search.matches[0], bundle: { title: "wrong" } }],
        }),
        { step: { client: "b" }, steps: priorSteps },
      );
    }).toThrow();

    expect(() => {
      assertions.matchesBuiltCid(okJson({ cid }), { steps: priorSteps });
    }).not.toThrow();
    expect(() => {
      assertions.matchesBuiltCid(okJson({ cid: otherCid }), {
        steps: priorSteps,
      });
    }).toThrow();

    expect(() => {
      assertions.rebuiltMatchesBuiltCid(okJson({ cid, imported: false }), {
        steps: priorSteps,
      });
    }).not.toThrow();
    expect(() => {
      assertions.rebuiltMatchesBuiltCid(okJson({ cid, imported: true }), {
        steps: priorSteps,
      });
    }).toThrow();
    expect(() => {
      assertions.rebuiltMatchesBuiltCid(
        okJson({ cid: otherCid, imported: false }),
        { steps: priorSteps },
      );
    }).toThrow();

    expect(() => {
      assertions.succeeds(ok(""));
    }).not.toThrow();
    expect(() => {
      assertions.succeeds(fail(""));
    }).toThrow();
  });

  test("rejects missing prior steps, stale indexes, wrong paths, CID substitutions, and broken network invariants", async () => {
    const {
      networkShape,
      isolated,
      v7Entry,
      searched,
      rebuiltMatchesBuiltCid,
    } = await import("../src/assertions.mjs");

    expect(() => {
      networkShape(ok(networkOutput(["172.24.0.2", "172.22.0.1"])), {
        step: { client: "a" },
      });
    }).not.toThrow();
    expect(() => {
      networkShape(
        ok(networkOutput(["172.25.0.2", "172.25.0.2", "172.23.0.1"])),
        { step: { client: "pivot" } },
      );
    }).toThrow();
    expect(() => {
      networkShape(
        ok(
          networkOutput(
            ["172.24.0.2", "172.22.0.1"],
            [{ dst: "default" }],
            "0\n0\n",
          ),
        ),
        { step: { client: "a" } },
      );
    }).toThrow();
    expect(() => {
      networkShape(ok("missing markers"), { step: { client: "a" } });
    }).toThrow();

    expect(() => {
      isolated(ok(isolationOutput("1 packets transmitted, 0 received")), {
        step: { client: "b" },
      });
    }).toThrow();

    expect(() => {
      v7Entry(okJson(entry), { steps: {} });
    }).toThrow("Missing prior step output: create-swarm");

    for (const changed of [
      { ...search, matches: [{ ...search.matches[0], name: "notes/other" }] },
      { ...search, matches: [{ ...search.matches[0], targetCid: otherCid }] },
      { ...search, swarms: [{ ...search.swarms[0], headCid: otherCid }] },
      { ...search, matches: [] },
    ]) {
      expect(() => {
        searched(okJson(changed), {
          step: { client: "b" },
          steps: priorSteps,
        });
      }).toThrow();
    }

    expect(() => {
      rebuiltMatchesBuiltCid(okJson({ cid, imported: false }), {
        steps: { ...priorSteps, "get-b": okJson({ cid: otherCid }) },
      });
    }).toThrow();
    expect(() => {
      rebuiltMatchesBuiltCid(okJson({ cid, imported: false }), {
        steps: {
          ...priorSteps,
          "remote-search-b": okJson({
            ...search,
            matches: [{ ...search.matches[0], targetCid: otherCid }],
          }),
        },
      });
    }).toThrow();
  });
});
