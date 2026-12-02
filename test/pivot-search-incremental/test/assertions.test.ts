import { describe, expect, test } from "vitest";

describe("trusted search assertions", { tags: ["release-e2e"] }, () => {
  test("requires exact initial CIDs, stale-descendant removal, retrieved payload and preserved sibling after pruning", async () => {
    const checks = await import("../src/assertions.mjs");
    const actual = (value: unknown) => ({
      exitCode: 0,
      stdout: JSON.stringify(value),
      stderr: "",
    });
    const match = (name: string, targetCid: string, title = "") => ({
      name,
      targetCid,
      reference: `ipab://https%3A%2F%2Fvariables.test/${name}`,
      kind: title ? "bundle" : "file",
      bundle: { title },
    });
    const response = (matches: ReturnType<typeof match>[]) => ({
      matches,
      swarms: [
        {
          headCid: "bafynew",
          root: "bafynew",
          indexedAt: "2026-12-02T00:00:00Z",
          total: matches.length,
        },
      ],
    });
    const rootCid =
      "bafybeihw2pnqhqqkpz32gg5ce3xgitkmj462rc3uq5x6iezfzqh5qfefve";
    expect(() => {
      checks.ready(actual({ initialSearch: response([]) }));
    }).not.toThrow();
    const initial = {
      published: { cid: rootCid, contentCid: rootCid },
      removable: { name: "ipab/templates/prune/only" },
      all: response([
        match("docs/design", rootCid, "Design Overview"),
        match(
          "docs/design/entry.json",
          "bafkreigykyfxmwghsk655vuyg6yflyxnkryixzqshn53jte7vxzgd2qjd4",
        ),
        match(
          "docs/design/notes.txt",
          "bafkreifkuryi5gkeewemuxzps7wtdkxicxmc4er7hih6ayi6fd7msxrgzi",
        ),
        match(
          "docs/design/sub",
          "bafybeiclveiad64m76e3eb2mhnalixnd732d5lnquo3hlklyhmgc35xham",
        ),
        match(
          "docs/design/sub/spec",
          "bafybeidwbu7ruulzmggqns2ect2skeqkbf4kvyk5wmwojtwkujj723fzte",
          "Nested Specification",
        ),
        match(
          "docs/design/sub/spec/entry.json",
          "bafkreigtgncownykvuzgiga6357klzeqz5inmw522szwcwknieaaljkuoa",
        ),
      ]),
      pruning: response([
        match("ipab/templates/prune", "bafyabc"),
        match("ipab/templates/prune/only", "bafyabc"),
        match("ipab/templates/prune/only/entry.json", "bafyabc"),
      ]),
    };
    expect(() => {
      checks.initial(actual(initial));
    }).not.toThrow();
    const note = initial.all.matches[2];
    if (!note) throw new Error("Missing file");
    note.targetCid = "bafywrong";
    expect(() => {
      checks.initial(actual(initial));
    }).toThrow();
    const changed = {
      before: "bafyold",
      head: "bafynew",
      published: { cid: "bafyartifact", contentCid: "bafypayload" },
      got: { cid: "bafypayload", targetCid: "bafyartifact" },
      all: response([
        match("docs/design", "bafyartifact"),
        match("docs/design/entry.json", "bafyentry"),
      ]),
      stale: response([]),
      content: "updated search content\n",
    };
    expect(() => {
      checks.updated(actual(changed));
    }).not.toThrow();
    changed.content = "old content";
    expect(() => {
      checks.updated(actual(changed));
    }).toThrow();
    const pruned = {
      before: "bafyold",
      head: "bafynew",
      gone: response([]),
      retained: changed.all,
    };
    expect(() => {
      checks.pruned(actual(pruned));
    }).not.toThrow();
    pruned.gone = response([match("ipab/templates/prune", "bafyabc")]);
    expect(() => {
      checks.pruned(actual(pruned));
    }).toThrow();
  });

  test("checks provisioning, signed Request shape and shutdown evidence", async () => {
    const checks = await import("../src/assertions.mjs");
    const actual = (value: unknown) => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify(value),
    });
    expect(() => {
      checks.created(
        actual({ configUrl: "https://variables.test:8787/v1/scope/config" }),
      );
    }).not.toThrow();
    expect(() => {
      checks.created({
        ...actual({ configUrl: "https://variables.test:8787/v1/scope/config" }),
        stderr: '[pivot-search] ["swarm","create"]\n',
      });
    }).not.toThrow();
    expect(() => {
      checks.created({
        ...actual({ configUrl: "https://variables.test:8787/v1/scope/config" }),
        stderr: "unexpected CLI diagnostic",
      });
    }).toThrow();
    expect(() => {
      checks.requested(
        actual({
          member: "ordinary-member-identity",
          signature: "signed-request",
        }),
      );
    }).not.toThrow();
    expect(() => {
      checks.approved(actual({ approved: true }));
    }).not.toThrow();
    expect(() => {
      checks.disabled(actual({ disabled: true }));
    }).not.toThrow();
    expect(() => {
      checks.requested(actual({ member: "ordinary-member-identity" }));
    }).toThrow();
    expect(() => {
      checks.disabled(actual({ disabled: false }));
    }).toThrow();
  });

  test("requires all three real pages, exact filters and matching indexed HEAD", async () => {
    const { filtered } = await import("../src/assertions.mjs");
    const names = [
      "docs/design",
      "docs/design/entry.json",
      "docs/design/notes.txt",
      "docs/design/sub",
      "docs/design/sub/spec",
      "docs/design/sub/spec/entry.json",
    ];
    const schemaCid =
      "bafyreiabfzbswfpkkxsnpo2ejpivwxllzgf2bak6bdojysu6gqwrkxgrya";
    const match = (name: string, kind = "file") => ({
      name,
      kind,
      targetCid: "bafyabc",
      reference: `ipab://https%3A%2F%2Fvariables.test/${name}`,
      bundle: { title: "Test", schemaCid },
    });
    const response = (
      matches: ReturnType<typeof match>[],
      offset = 0,
      total = matches.length,
      limit = 100,
    ) => ({
      matches,
      swarms: [
        {
          headCid: "bafyhead",
          root: "bafyhead",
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
    const value = {
      pages: [0, 2, 4].map((offset) =>
        response(
          names.slice(offset, offset + 2).map((name) => match(name)),
          offset,
          6,
          2,
        ),
      ),
      bundles: response([
        match("docs/design", "bundle"),
        match("docs/design/sub/spec", "bundle"),
      ]),
      dirs: response([match("docs/design/sub", "dir")]),
      files: response([match("docs/design/sub/spec/entry.json")]),
      empty: response([]),
      wrongSchema: response([]),
    };
    const actual = () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify(value),
    });
    expect(() => {
      filtered(actual());
    }).not.toThrow();
    const page = value.pages.at(-1);
    if (!page) throw new Error("Missing terminal page");
    page.matches[0] = match("docs/design");
    expect(() => {
      filtered(actual());
    }).toThrow();
    page.matches[0] = match("docs/design/sub/spec");
    const bundle = value.bundles.matches[0];
    if (!bundle) throw new Error("Missing Bundle match");
    bundle.bundle.schemaCid = "bafyincorrect";
    expect(() => {
      filtered(actual());
    }).toThrow();
  });

  test("rejects successful local fallback and unrelated failures", async () => {
    const { unavailable, succeeds } = await import("../src/assertions.mjs");
    const actual = {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        exitCode: 1,
        stdout: "",
        stderr: "No Pivot search service is available for Swarm",
      }),
    };
    expect(() => {
      unavailable(actual);
    }).not.toThrow();
    expect(() => {
      unavailable({
        ...actual,
        stdout: JSON.stringify({
          exitCode: 0,
          stdout: '{"matches":[]}',
          stderr: "",
        }),
      });
    }).toThrow();
    expect(() => {
      unavailable({
        ...actual,
        stdout: JSON.stringify({
          exitCode: 1,
          stdout: "",
          stderr: "network failure",
        }),
      });
    }).toThrow();
    expect(() => {
      succeeds({ ...actual, exitCode: 1 });
    }).toThrow();
  });

  test("rejects stale indexed HEAD and incomplete pagination", async () => {
    const { filtered, pruned, updated } = await import("../src/assertions.mjs");
    const actual = { exitCode: 0, stdout: '{"pages":[]}', stderr: "" };
    expect(() => {
      filtered(actual);
    }).toThrow();
    expect(() => {
      pruned({ ...actual, stdout: '{"before":"same","head":"same"}' });
    }).toThrow();
    expect(() => {
      updated({ ...actual, stdout: '{"before":"bafyabc","head":"bafyabc"}' });
    }).toThrow();
  });
});
