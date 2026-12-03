import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { AssertionContext, CommandResult } from "@ipab/testlab";

const payload = readFileSync(
  new URL("../fixtures/content/input.json", import.meta.url),
  "utf8",
);

const raw = (stdout: string, exitCode = 0): CommandResult => ({
  exitCode,
  stdout,
  stderr: "",
});
const actual = (value: unknown) => raw(`${JSON.stringify(value)}\n`);
const lines = (...values: unknown[]) =>
  raw(`${values.map((value) => JSON.stringify(value)).join("\n")}\n`);
const ctx = (steps: Record<string, CommandResult>): AssertionContext => ({
  step: {
    id: "test",
    client: "owner",
    run: "true",
    expected: "test",
    assert: ["succeeds"],
  },
  steps,
});

const head = `bafybei${"a".repeat(52)}`;
const appCid = `bafybei${"b".repeat(52)}`;
const contentCid = `bafybei${"c".repeat(52)}`;
const contentSchemaCid = `bafyrei${"d".repeat(52)}`;
const appSchemaCid = `bafyrei${"e".repeat(52)}`;
const url = "https://variables.test:8787/v1/scope/config";

const contentBuildResult = {
  kind: "content-bundle",
  cid: contentCid,
  schemaCid: contentSchemaCid,
  output: "/home/lab/content.car",
  bytes: 512,
  imported: false,
};
const appBuildResult = {
  kind: "content-bundle",
  cid: appCid,
  schemaCid: appSchemaCid,
  output: "/home/lab/app.car",
  bytes: 1024,
  imported: false,
};

describe("trusted roundtrip assertions", { tags: ["release-e2e"] }, () => {
  test("rejects unsuccessful commands, malformed envelopes and invalid public origins", async () => {
    const a = await import("../src/assertions.mjs");
    expect(() => {
      a.succeeds(raw("{}", 1));
    }).toThrow();
    expect(() => a.result(actual([]))).toThrow();
    expect(() => a.result(raw("noise"))).toThrow();
    expect(() => a.jsonLines(raw("   \n"))).toThrow();
    expect(() => {
      a.created(actual({ configUrl: url }));
    }).not.toThrow();
    expect(() => {
      a.created(actual({ configUrl: "https://other.invalid" }));
    }).toThrow();
    const status = {
      networking: {
        daemon: {
          status: "current",
          verifiedAt: "2026-12-02T00:00:00Z",
          error: null,
        },
        pivots: [
          {
            pivot: true,
            localStatus: "self",
            addresses: ["/ip4/172.22.0.1/tcp/39257/p2p/12D3KooWTest"],
          },
        ],
      },
    };
    expect(() => {
      a.pivotReady(actual(status));
    }).not.toThrow();
    expect(() => {
      a.pivotReady(
        actual({
          networking: {
            ...status.networking,
            daemon: { ...status.networking.daemon, status: "stale" },
          },
        }),
      );
    }).toThrow();
    expect(() => {
      a.pivotReady(
        actual({
          networking: {
            ...status.networking,
            pivots: [{ pivot: true, localStatus: "self", addresses: [] }],
          },
        }),
      );
    }).toThrow();
    expect(() => {
      a.pivotReady(
        actual({
          networking: {
            ...status.networking,
            pivots: [{ pivot: false, localStatus: "self", addresses: ["a"] }],
          },
        }),
      );
    }).toThrow();
  });

  test("validates in-container bundle builds and cross-step CID separation", async () => {
    const a = await import("../src/assertions.mjs");
    expect(() => {
      a.builtContent(actual(contentBuildResult));
    }).not.toThrow();
    expect(() => {
      a.builtContent(actual({ ...contentBuildResult, bytes: 0 }));
    }).toThrow();
    expect(() => {
      a.builtApp(
        actual(appBuildResult),
        ctx({ "build-content": actual(contentBuildResult) }),
      );
    }).not.toThrow();
    expect(() => {
      a.builtApp(
        actual({ ...appBuildResult, cid: contentCid }),
        ctx({ "build-content": actual(contentBuildResult) }),
      );
    }).toThrow();
    expect(() => {
      a.builtApp(actual(appBuildResult), ctx({}));
    }).toThrow();
  });

  test("separates exact snapshot payloads from HEAD and rejects stale index or discovery", async () => {
    const a = await import("../src/assertions.mjs");
    const appPub = { cid: appCid, contentCid: appCid };
    const contentPub = { cid: contentCid, contentCid };
    const registry = {
      swarms: [
        {
          configUrl: url,
          association: {
            schemaCid: contentSchemaCid,
            appCid,
            argv: ["%"],
          },
        },
      ],
    };
    const headStatus = { root: head };
    const publishOut = lines(appPub, contentPub, registry, headStatus);
    const buildSteps = {
      create: actual({ configUrl: url }),
      "build-content": actual(contentBuildResult),
      "build-app": actual(appBuildResult),
    };

    expect(() => {
      a.published(publishOut, ctx(buildSteps));
    }).not.toThrow();
    expect(() => {
      a.published(
        lines(appPub, contentPub, registry, { root: appCid }),
        ctx(buildSteps),
      );
    }).toThrow();
    expect(() => {
      a.published(
        lines(
          appPub,
          { cid: contentCid, contentCid: head },
          registry,
          headStatus,
        ),
        ctx(buildSteps),
      );
    }).toThrow();
    expect(() => {
      a.published(lines(appPub, contentPub, headStatus), ctx(buildSteps));
    }).toThrow();

    const publishSteps = { ...buildSteps, publish: publishOut };
    const match = {
      swarm: url,
      name: "apps/calculator",
      kind: "bundle",
      targetCid: appCid,
      reference: `ipab://${encodeURIComponent(url)}/apps/calculator`,
    };
    const indexed = {
      matches: [match],
      swarms: [
        {
          root: head,
          headCid: head,
          indexedAt: "2026-12-02T17:10:03.066Z",
        },
      ],
    };
    expect(() => {
      a.indexReady(actual(indexed), ctx(publishSteps));
    }).not.toThrow();
    expect(() => {
      a.indexReady(
        actual({
          ...indexed,
          swarms: [
            {
              root: contentCid,
              headCid: contentCid,
              indexedAt: "2026-12-02T17:10:03.066Z",
            },
          ],
        }),
        ctx(publishSteps),
      );
    }).toThrow();

    expect(() => {
      a.discovered(lines(indexed, headStatus), ctx(publishSteps));
    }).not.toThrow();
    expect(() => {
      a.discovered(
        lines(
          {
            matches: [match],
            swarms: [{ headCid: contentCid }],
          },
          headStatus,
        ),
        ctx(publishSteps),
      );
    }).toThrow();
    expect(() => {
      a.discovered(
        lines(
          {
            matches: [{ ...match, targetCid: head }],
            swarms: [{ headCid: head }],
          },
          headStatus,
        ),
        ctx(publishSteps),
      );
    }).toThrow();

    const getMeta = {
      cid: contentCid,
      targetCid: contentCid,
      directory: "/home/lab/input",
    };
    expect(() => {
      a.downloaded(
        raw(`${JSON.stringify(getMeta)}\n${payload}`),
        ctx(publishSteps),
      );
    }).not.toThrow();
    expect(() => {
      a.downloaded(
        raw(`${JSON.stringify(getMeta)}\n${payload.trim()}`),
        ctx(publishSteps),
      );
    }).toThrow();
    expect(() => {
      a.downloaded(raw(JSON.stringify(getMeta)), ctx(publishSteps));
    }).toThrow();
  });

  test("rejects wrong execution argv, arithmetic, browser mode and unsuccessful persistent results", async () => {
    const a = await import("../src/assertions.mjs");
    const steps = ctx({
      "build-content": actual(contentBuildResult),
      "build-app": actual(appBuildResult),
    });
    const output = {
      inputCid: contentCid,
      message: "Swarm Node roundtrip — exact UTF-8",
      sum: 31,
      mode: "headless",
      browserOpened: false,
      argv: [contentCid],
      outputCid: contentCid,
    };
    expect(() => {
      a.opened(actual(output), steps);
    }).not.toThrow();
    expect(() => {
      a.executed(
        actual({ ...output, argv: [...output.argv, "--no-open"] }),
        steps,
      );
    }).not.toThrow();
    for (const mutation of [
      { sum: 30 },
      { browserOpened: true },
      { outputCid: head },
      { argv: [] },
    ])
      expect(() => {
        a.opened(actual({ ...output, ...mutation }), steps);
      }).toThrow();
    const run = {
      appCid,
      outputCid: contentCid,
      status: "succeeded",
      appExitCode: 0,
      error: null,
      retention: { state: "retained" },
    };
    const execRun = { ...run, id: "exec-id", origin: "exec" };
    const openRun = { ...run, id: "open-id", origin: "open" };
    const list = { items: [execRun, openRun], nextBefore: null };
    expect(() => {
      a.history(lines(list, execRun, openRun), steps);
    }).not.toThrow();
    expect(() => {
      a.history(lines(list, execRun, { ...openRun, appExitCode: 9 }), steps);
    }).toThrow();
    expect(() => {
      a.history(lines(list), steps);
    }).toThrow();
    expect(() => {
      a.history(lines(list, { ...execRun, id: "wrong" }, openRun), steps);
    }).toThrow();
  });
});
