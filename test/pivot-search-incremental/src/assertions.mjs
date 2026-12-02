import assert from "node:assert/strict";

/**
 * @typedef {{name:string, targetCid:string, kind:string, reference:string, bundle:{title:string, schemaCid:string}}} Match
 * @typedef {{headCid:string, root:string, indexedAt:string, total:number, limit:number, offset:number, hasMore:boolean, nextOffset:number|null}} Meta
 * @typedef {{matches:Match[], swarms:Meta[]}} SearchResult
 * @typedef {{
 * configUrl:string, member:string, signature:string,
 * published:{cid:string, contentCid:string}, removable:{name:string},
 * all:SearchResult, initialSearch:SearchResult, pruning:SearchResult, pages:SearchResult[], bundles:SearchResult,
 * dirs:SearchResult, files:SearchResult, empty:SearchResult, wrongSchema:SearchResult,
 * before:string, head:string, stale:SearchResult, got:{cid:string,targetCid:string},
 * content:string, gone:SearchResult, retained:SearchResult,
 * exitCode:number, stdout:string, stderr:string
 * }} Outcome
 */

/** @param {import("@ipab/testlab").CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
function json(actual) {
  succeeds(actual);
  assert.ok(
    actual.stderr
      .split("\n")
      .filter(Boolean)
      .every((line) => line.startsWith("[pivot-search] ")),
    actual.stderr,
  );
  return /** @type {Outcome} */ (JSON.parse(actual.stdout));
}

const paths = [
  "docs/design",
  "docs/design/entry.json",
  "docs/design/notes.txt",
  "docs/design/sub",
  "docs/design/sub/spec",
  "docs/design/sub/spec/entry.json",
];
/** @param {string} value */
const cid = (value) => assert.match(value, /^baf[ky][a-z2-7]+$/);
/** @template T @param {T[]} values @returns {T} */
function first(values) {
  const value = values[0];
  assert.ok(value);
  return value;
}
/** @param {SearchResult} value @param {string[]} expected */
function result(value, expected) {
  assert.equal(value.swarms.length, 1);
  const meta = first(value.swarms);
  cid(meta.headCid);
  assert.equal(meta.headCid, meta.root);
  assert.ok(Number.isFinite(Date.parse(meta.indexedAt)));
  assert.equal(meta.total, expected.length);
  assert.deepEqual(
    value.matches.map((item) => item.name).sort(),
    [...expected].sort(),
  );
  for (const item of value.matches) {
    cid(item.targetCid);
    assert.ok(item.reference.startsWith("ipab://https%3A%2F%2F"));
  }
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function created(actual) {
  assert.match(json(actual).configUrl, /^https:\/\/variables\.test:8787\/v1\//);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function requested(actual) {
  const value = json(actual);
  assert.equal(typeof value.member, "string");
  assert.ok(value.member.length > 10);
  assert.equal(typeof value.signature, "string");
  assert.ok(value.signature.length > 10);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function approved(actual) {
  assert.deepEqual(json(actual), { approved: true });
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function ready(actual) {
  result(json(actual).initialSearch, []);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function initial(actual) {
  const value = json(actual);
  result(value.all, paths);
  assert.equal(value.published.cid, value.published.contentCid);
  assert.deepEqual(
    value.all.matches.map((match) => [match.name, match.targetCid]),
    [
      [
        "docs/design",
        "bafybeihw2pnqhqqkpz32gg5ce3xgitkmj462rc3uq5x6iezfzqh5qfefve",
      ],
      [
        "docs/design/entry.json",
        "bafkreigykyfxmwghsk655vuyg6yflyxnkryixzqshn53jte7vxzgd2qjd4",
      ],
      [
        "docs/design/notes.txt",
        "bafkreifkuryi5gkeewemuxzps7wtdkxicxmc4er7hih6ayi6fd7msxrgzi",
      ],
      [
        "docs/design/sub",
        "bafybeiclveiad64m76e3eb2mhnalixnd732d5lnquo3hlklyhmgc35xham",
      ],
      [
        "docs/design/sub/spec",
        "bafybeidwbu7ruulzmggqns2ect2skeqkbf4kvyk5wmwojtwkujj723fzte",
      ],
      [
        "docs/design/sub/spec/entry.json",
        "bafkreigtgncownykvuzgiga6357klzeqz5inmw522szwcwknieaaljkuoa",
      ],
    ],
  );
  assert.equal(
    first(value.all.matches.filter((m) => m.name === "docs/design")).targetCid,
    value.published.cid,
  );
  assert.deepEqual(
    value.all.matches
      .filter((m) => m.kind === "bundle")
      .map((m) => m.bundle.title)
      .sort(),
    ["Design Overview", "Nested Specification"],
  );
  assert.ok(value.removable.name.endsWith("/prune/only"));
  result(value.pruning, [
    "ipab/templates/prune",
    "ipab/templates/prune/only",
    "ipab/templates/prune/only/entry.json",
  ]);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function filtered(actual) {
  const value = json(actual);
  assert.equal(value.pages.length, 3);
  const names = [];
  for (const [i, page] of value.pages.entries()) {
    const meta = first(page.swarms);
    assert.equal(meta.headCid, first(first(value.pages).swarms).headCid);
    assert.equal(meta.headCid, meta.root);
    assert.equal(meta.total, 6);
    assert.equal(meta.limit, 2);
    assert.equal(meta.offset, i * 2);
    assert.equal(meta.hasMore, i < 2);
    assert.equal(meta.nextOffset, i < 2 ? (i + 1) * 2 : null);
    assert.equal(page.matches.length, 2);
    names.push(...page.matches.map((m) => m.name));
  }
  assert.deepEqual(names, [...paths].sort());
  result(value.bundles, ["docs/design", "docs/design/sub/spec"]);
  for (const match of value.bundles.matches) {
    assert.equal(match.kind, "bundle");
    cid(match.bundle.schemaCid);
    assert.equal(
      match.bundle.schemaCid,
      "bafyreiabfzbswfpkkxsnpo2ejpivwxllzgf2bak6bdojysu6gqwrkxgrya",
    );
  }
  result(value.dirs, ["docs/design/sub"]);
  assert.equal(first(value.dirs.matches).kind, "dir");
  result(value.files, ["docs/design/sub/spec/entry.json"]);
  assert.equal(first(value.files.matches).kind, "file");
  result(value.empty, []);
  result(value.wrongSchema, []);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function updated(actual) {
  const value = json(actual);
  cid(value.before);
  assert.notEqual(value.before, value.head);
  result(value.all, ["docs/design", "docs/design/entry.json"]);
  assert.equal(first(value.all.swarms).headCid, value.head);
  assert.equal(
    first(value.all.matches.filter((m) => m.name === "docs/design")).targetCid,
    value.published.cid,
  );
  assert.notEqual(value.published.cid, value.published.contentCid);
  assert.equal(value.got.cid, value.published.contentCid);
  assert.equal(value.got.targetCid, value.published.cid);
  result(value.stale, []);
  assert.equal(value.content, "updated search content\n");
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function pruned(actual) {
  const value = json(actual);
  assert.notEqual(value.before, value.head);
  result(value.gone, []);
  assert.equal(first(value.gone.swarms).headCid, value.head);
  result(value.retained, ["docs/design", "docs/design/entry.json"]);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function disabled(actual) {
  assert.deepEqual(json(actual), { disabled: true });
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function unavailable(actual) {
  const value = json(actual);
  assert.notEqual(value.exitCode, 0);
  assert.match(
    value.stderr + "\n" + value.stdout,
    /No Pivot search service is available/,
  );
  assert.ok(!value.stdout.includes('"matches"'));
}
