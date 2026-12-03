import { describe, expect, test } from "vitest";
import type { AssertionContext, CommandResult } from "@ipab/testlab";

const designCid = "bafybeihw2pnqhqqkpz32gg5ce3xgitkmj462rc3uq5x6iezfzqh5qfefve";
const designSchema =
  "bafyreiabfzbswfpkkxsnpo2ejpivwxllzgf2bak6bdojysu6gqwrkxgrya";
const templateCid =
  "bafybeitemplatecid2345672345672345672345672345672345672345";
const templateSchema =
  "bafyreitemplateschema234567234567234567234567234567234567234";

const headInitial =
  "bafybeiaaaaa2345672345672345672345672345672345672345672345";
const headPublished =
  "bafybeibbbbb2345672345672345672345672345672345672345672345";
const headUpdated =
  "bafybeiccccc2345672345672345672345672345672345672345672345";
const headPruned = "bafybeiddddd2345672345672345672345672345672345672345672345";

const actual = (value: unknown, stderr = ""): CommandResult => ({
  exitCode: 0,
  stdout: JSON.stringify(value) + "\n",
  stderr,
});

const lines = (values: unknown[], stderr = ""): CommandResult => ({
  exitCode: 0,
  stdout: values.map((v) => JSON.stringify(v)).join("\n") + "\n",
  stderr,
});

const ctx = (steps: Record<string, CommandResult> = {}): AssertionContext => ({
  step: {
    id: "synthetic",
    client: "member",
    run: "true",
    expected: "synthetic",
    assert: ["succeeds"],
  },
  steps,
});

const match = (
  name: string,
  targetCid: string,
  kind = "file",
  title = "",
  schemaCid = designSchema,
) => ({
  name,
  targetCid,
  reference: `ipab://https%3A%2F%2Fvariables.test/${name}`,
  kind,
  bundle: { title, schemaCid },
});

const searchResponse = (
  matches: ReturnType<typeof match>[],
  headCid: string,
  offset = 0,
  total = matches.length,
  limit = 100,
) => ({
  matches,
  swarms: [
    {
      headCid,
      root: headCid,
      indexedAt: "2026-12-02T00:00:00Z",
      total,
      offset,
      limit,
      hasMore: offset + matches.length < total,
      nextOffset:
        offset + matches.length < total ? offset + matches.length : null,
    },
  ],
});

const baseSteps = (): Record<string, CommandResult> => ({
  "status-initial": actual({ root: headInitial }),
  "build-design": actual({
    kind: "content-bundle",
    cid: designCid,
    schemaCid: designSchema,
  }),
  "publish-design": actual({ cid: designCid, contentCid: designCid }),
  "build-template": actual({
    kind: "content-bundle",
    cid: templateCid,
    schemaCid: templateSchema,
  }),
  "status-published": actual({ root: headPublished }),
  "update-design": actual({ cid: "bafyartifact", contentCid: "bafypayload" }),
  "status-updated": actual({ root: headUpdated }),
  "status-pruned": actual({ root: headPruned }),
});

describe("trusted search assertions", { tags: ["release-e2e"] }, () => {
  test("validates configuration, provisioning, signed Request, status and shutdown", async () => {
    const checks = await import("../src/assertions.mjs");
    expect(() => {
      checks.pivotConfigured(
        lines([
          { key: "swarm.pivot", value: true },
          { key: "swarm.syncInterval", value: 2 },
        ]),
      );
    }).not.toThrow();
    expect(() => {
      checks.memberConfigured(
        lines([
          { key: "swarm.pivot", value: false },
          { key: "swarm.syncInterval", value: 86400 },
        ]),
      );
    }).not.toThrow();
    expect(() => {
      checks.pivotConfigured(lines([{ key: "swarm.pivot", value: true }]));
    }).toThrow();
    expect(() => {
      checks.created(
        actual({ configUrl: "https://variables.test:8787/v1/scope/config" }),
      );
    }).not.toThrow();
    expect(() => {
      checks.registered(
        actual({
          alias: "work",
          configUrl: "https://variables.test:8787/v1/scope/config",
        }),
      );
    }).not.toThrow();
    expect(() => {
      checks.requested(
        actual({
          member: "ordinary-member-identity",
          signature: "signed-request",
        }),
      );
    }).not.toThrow();
    expect(() => {
      checks.requested(actual({ member: "ordinary-member-identity" }));
    }).toThrow();
    expect(() => {
      checks.approved(
        actual({ configUrl: "https://variables.test:8787/v1/scope/config" }),
      );
    }).not.toThrow();
    expect(() => {
      checks.swarmStatus(actual({ root: headInitial }));
    }).not.toThrow();
    expect(() => {
      checks.headAdvancedFromInitial(
        actual({ root: headPublished }),
        ctx(baseSteps()),
      );
    }).not.toThrow();
    expect(() => {
      checks.headAdvancedFromInitial(
        actual({ root: headInitial }),
        ctx(baseSteps()),
      );
    }).toThrow();
    expect(() => {
      checks.headAdvancedFromPublished(
        actual({ root: headUpdated }),
        ctx(baseSteps()),
      );
    }).not.toThrow();
    expect(() => {
      checks.headAdvancedFromUpdated(
        actual({ root: headPruned }),
        ctx(baseSteps()),
      );
    }).not.toThrow();
    expect(() => {
      checks.disabled(actual({ key: "swarm.pivot", value: false }));
    }).not.toThrow();
    expect(() => {
      checks.disabled(actual({ key: "swarm.pivot", value: true }));
    }).toThrow();
  });

  test("verifies built CARs, dynamic CIDs, titles and prunable template entries", async () => {
    const checks = await import("../src/assertions.mjs");
    const steps = baseSteps();

    expect(() => {
      checks.builtBundle(steps["build-design"]!);
    }).not.toThrow();
    expect(() => {
      checks.builtBundle(
        actual({
          kind: "bundle-schema",
          cid: designCid,
          schemaCid: designSchema,
        }),
      );
    }).toThrow();
    expect(() => {
      checks.emptyAtInitialHead(
        actual(searchResponse([], headInitial)),
        ctx(steps),
      );
    }).not.toThrow();
    expect(() => {
      checks.emptyAtInitialHead(
        actual(searchResponse([], headPublished)),
        ctx(steps),
      );
    }).toThrow();
    expect(() => {
      checks.publishedDesign(
        actual({ cid: designCid, contentCid: designCid }),
        ctx(steps),
      );
    }).not.toThrow();
    expect(() => {
      checks.publishedDesign(
        actual({ cid: "bafywrong", contentCid: designCid }),
        ctx(steps),
      );
    }).toThrow();
    expect(() => {
      checks.templateSet(
        actual({
          name: "ipab/templates/prune/only",
          targetCid: "bafytarget",
          templateCid,
          typeCid: templateSchema,
        }),
        ctx(steps),
      );
    }).not.toThrow();
    expect(() => {
      checks.templateSet(
        actual({
          name: "ipab/templates/prune/only",
          targetCid: "bafytarget",
          templateCid: "bafywrong",
          typeCid: templateSchema,
        }),
        ctx(steps),
      );
    }).toThrow();

    const designMatches = [
      match("docs/design", designCid, "bundle", "Design Overview"),
      match("docs/design/entry.json", "bafkreientry"),
      match("docs/design/notes.txt", "bafkreinotes"),
      match("docs/design/sub", "bafybeisubdir", "dir"),
      match(
        "docs/design/sub/spec",
        "bafybeinested",
        "bundle",
        "Nested Specification",
      ),
      match("docs/design/sub/spec/entry.json", "bafkreinestedentry"),
    ];
    expect(() => {
      checks.initialDesign(
        actual(searchResponse(designMatches, headPublished)),
        ctx(steps),
      );
    }).not.toThrow();

    const wrongRoot = structuredClone(designMatches);
    wrongRoot[0]!.targetCid = "bafywrong";
    expect(() => {
      checks.initialDesign(
        actual(searchResponse(wrongRoot, headPublished)),
        ctx(steps),
      );
    }).toThrow();

    expect(() => {
      checks.initialPrune(
        actual(
          searchResponse(
            [
              match("ipab/templates/prune", "bafyabc", "dir"),
              match("ipab/templates/prune/only", "bafyabc", "bundle"),
              match("ipab/templates/prune/only/entry.json", "bafyabc", "file"),
            ],
            headPublished,
          ),
        ),
        ctx(steps),
      );
    }).not.toThrow();
  });

  test("validates three explicit pagination steps and bundle/dir/file/empty filters", async () => {
    const checks = await import("../src/assertions.mjs");
    const steps = baseSteps();
    const names = [
      "docs/design",
      "docs/design/entry.json",
      "docs/design/notes.txt",
      "docs/design/sub",
      "docs/design/sub/spec",
      "docs/design/sub/spec/entry.json",
    ];
    const [p1, p2, p3] = [0, 2, 4].map((offset) =>
      actual(
        searchResponse(
          names.slice(offset, offset + 2).map((name) => match(name, "bafyabc")),
          headPublished,
          offset,
          6,
          2,
        ),
      ),
    );
    expect(() => {
      checks.page1(p1!, ctx(steps));
      checks.page2(p2!, ctx(steps));
      checks.page3(
        p3!,
        ctx({ ...steps, "search-page-1": p1!, "search-page-2": p2! }),
      );
    }).not.toThrow();

    const duplicate = actual(
      searchResponse(
        [
          match("docs/design", "bafyabc"),
          match("docs/design/sub/spec/entry.json", "bafyabc"),
        ],
        headPublished,
        4,
        6,
        2,
      ),
    );
    expect(() => {
      checks.page3(
        duplicate,
        ctx({ ...steps, "search-page-1": p1!, "search-page-2": p2! }),
      );
    }).toThrow();

    const bundleMatches = [
      match("docs/design", "bafyabc", "bundle", "Design Overview"),
      match("docs/design/sub/spec", "bafyabc", "bundle", "Nested"),
    ];
    expect(() => {
      checks.filteredBundles(
        actual(searchResponse(bundleMatches, headPublished)),
        ctx(steps),
      );
    }).not.toThrow();
    const badBundle = structuredClone(bundleMatches);
    badBundle[0]!.bundle.schemaCid = "bafyincorrect";
    expect(() => {
      checks.filteredBundles(
        actual(searchResponse(badBundle, headPublished)),
        ctx(steps),
      );
    }).toThrow();

    expect(() => {
      checks.filteredDirs(
        actual(
          searchResponse(
            [match("docs/design/sub", "bafyabc", "dir")],
            headPublished,
          ),
        ),
        ctx(steps),
      );
      checks.filteredFiles(
        actual(
          searchResponse(
            [match("docs/design/sub/spec/entry.json", "bafyabc", "file")],
            headPublished,
          ),
        ),
        ctx(steps),
      );
      checks.emptySearch(actual(searchResponse([], headPublished)), ctx(steps));
    }).not.toThrow();
  });

  test("validates update, get payload, template removal, pruning and retained sibling", async () => {
    const checks = await import("../src/assertions.mjs");
    const steps = baseSteps();

    expect(() => {
      checks.updatedPublish(
        actual({ cid: "bafyartifact", contentCid: "bafypayload" }),
        ctx(steps),
      );
    }).not.toThrow();
    expect(() => {
      checks.updatedPublish(
        actual({ cid: designCid, contentCid: "bafypayload" }),
        ctx(steps),
      );
    }).toThrow();

    const updatedMatches = [
      match("docs/design", "bafyartifact", "bundle"),
      match("docs/design/entry.json", "bafyentry", "file"),
    ];
    expect(() => {
      checks.updatedSearch(
        actual(searchResponse(updatedMatches, headUpdated)),
        ctx(steps),
      );
      checks.emptyAtUpdatedHead(
        actual(searchResponse([], headUpdated)),
        ctx(steps),
      );
      checks.updatedGet(
        actual({ cid: "bafypayload", targetCid: "bafyartifact" }),
        ctx(steps),
      );
      checks.updatedContent({
        exitCode: 0,
        stdout: "updated search content\n",
        stderr: "",
      });
    }).not.toThrow();
    expect(() => {
      checks.updatedContent({
        exitCode: 0,
        stdout: "old content\n",
        stderr: "",
      });
    }).toThrow();

    expect(() => {
      checks.templateRemoved(
        actual({ removed: { name: "ipab/templates/prune/only" } }),
      );
      checks.emptyAtPrunedHead(
        actual(searchResponse([], headPruned)),
        ctx(steps),
      );
      checks.retainedDesign(
        actual(searchResponse(updatedMatches, headPruned)),
        ctx(steps),
      );
    }).not.toThrow();
  });

  test("rejects successful local fallback, missing prior steps and unrelated failures", async () => {
    const checks = await import("../src/assertions.mjs");
    expect(() => {
      checks.unavailable({
        exitCode: 1,
        stdout: "",
        stderr: "No Pivot search service is available for Swarm",
      });
    }).not.toThrow();
    expect(() => {
      checks.unavailable({
        exitCode: 0,
        stdout: '{"matches":[]}',
        stderr: "",
      });
    }).toThrow();
    expect(() => {
      checks.unavailable({
        exitCode: 1,
        stdout: "",
        stderr: "network failure",
      });
    }).toThrow();
    expect(() => {
      checks.succeeds({ exitCode: 1, stdout: "", stderr: "boom" });
    }).toThrow();
    expect(() => {
      checks.emptySearch(actual(searchResponse([], headPublished)), ctx());
    }).toThrow(/Missing prior step/);
  });
});
