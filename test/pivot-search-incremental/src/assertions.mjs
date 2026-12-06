import assert from "node:assert/strict";

/**
 * @typedef {{name:string, targetCid:string, kind:string, reference:string, bundle:{title:string, schemaCid:string}}} Match
 * @typedef {{headCid:string, root:string, indexedAt:string, total:number, limit:number, offset:number, hasMore:boolean, nextOffset:number|null}} Meta
 * @typedef {{matches:Match[], swarms:Meta[]}} SearchResult
 * @typedef {import("@ipab/testlab").CommandResult} CommandResult
 * @typedef {import("@ipab/testlab").AssertionContext} AssertionContext
 */

const paths = [
  "docs/design",
  "docs/design/entry.json",
  "docs/design/notes.txt",
  "docs/design/sub",
  "docs/design/sub/spec",
  "docs/design/sub/spec/entry.json",
];

/** @param {CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function object(value) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {unknown} value @returns {string} */
function text(value) {
  assert.equal(typeof value, "string");
  return /** @type {string} */ (value);
}

/** @param {CommandResult} actual @returns {Record<string, unknown>[]} */
function jsonLines(actual) {
  succeeds(actual);
  const rows = actual.stdout.trim().split("\n").filter(Boolean);
  assert.ok(rows.length > 0, "Expected JSON output on stdout");
  return rows.map((row) => object(JSON.parse(row)));
}

/** @param {CommandResult} actual @returns {Record<string, unknown>} */
function singleJson(actual) {
  const rows = jsonLines(actual);
  assert.equal(rows.length, 1, actual.stdout);
  return first(rows);
}

/** @param {CommandResult} actual @returns {SearchResult} */
function asSearch(actual) {
  return /** @type {SearchResult} */ (
    /** @type {unknown} */ (singleJson(actual))
  );
}

/** @param {AssertionContext} context @param {string} stepId @returns {Record<string, unknown>} */
function stepJson(context, stepId) {
  const prior = context.steps[stepId];
  assert.ok(prior, `Missing prior step "${stepId}"`);
  return singleJson(prior);
}

/** @param {unknown} value */
const cid = (value) => assert.match(text(value), /^baf[ky][a-z2-7]+$/);

/** @param {AssertionContext} context @param {string} stepId @returns {string} */
function statusRoot(context, stepId) {
  const root = text(stepJson(context, stepId).root);
  cid(root);
  return root;
}

/** @template T @param {T[]} values @returns {T} */
function first(values) {
  const value = values[0];
  assert.ok(value !== undefined);
  return value;
}

/** @param {SearchResult} value @param {string[]} expected @param {string} expectedHead */
function result(value, expected, expectedHead) {
  assert.equal(value.swarms.length, 1);
  const meta = first(value.swarms);
  cid(meta.headCid);
  assert.equal(meta.headCid, meta.root);
  assert.equal(meta.headCid, expectedHead);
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

/** @param {CommandResult} actual @param {boolean} pivot @param {number} interval */
function checkConfig(actual, pivot, interval) {
  const rows = jsonLines(actual);
  assert.equal(rows.length, 2, actual.stdout);
  const [pivotRow, intervalRow] = rows;
  assert.ok(pivotRow && intervalRow);
  assert.equal(pivotRow.key, "swarm.pivot");
  assert.equal(pivotRow.value, pivot);
  assert.equal(intervalRow.key, "swarm.syncInterval");
  assert.equal(intervalRow.value, interval);
}

/** @param {CommandResult} actual */
export function pivotConfigured(actual) {
  checkConfig(actual, true, 2);
}

/** @param {CommandResult} actual */
export function memberConfigured(actual) {
  checkConfig(actual, false, 86400);
}

/** @param {CommandResult} actual */
export function created(actual) {
  const value = singleJson(actual);
  assert.match(text(value.configUrl), /^https:\/\/variables\.test:8787\/v1\//);
}

/** @param {CommandResult} actual */
export function registered(actual) {
  const value = singleJson(actual);
  assert.equal(value.alias, "work");
  assert.match(text(value.configUrl), /^https:\/\/variables\.test:8787\/v1\//);
}

/** @param {CommandResult} actual */
export function requested(actual) {
  const value = singleJson(actual);
  assert.ok(text(value.member).length > 10);
  assert.ok(text(value.signature).length > 10);
}

/** @param {CommandResult} actual */
export function approved(actual) {
  const value = singleJson(actual);
  assert.match(text(value.configUrl), /^https:\/\/variables\.test:8787\/v1\//);
}

/** @param {CommandResult} actual */
export function swarmStatus(actual) {
  cid(singleJson(actual).root);
}

/** @param {CommandResult} actual @param {AssertionContext} context @param {string} priorStepId */
function headAdvanced(actual, context, priorStepId) {
  const head = text(singleJson(actual).root);
  cid(head);
  assert.notEqual(head, statusRoot(context, priorStepId));
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function headAdvancedFromInitial(actual, context) {
  headAdvanced(actual, context, "status-initial");
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function headAdvancedFromPublished(actual, context) {
  headAdvanced(actual, context, "status-published");
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function headAdvancedFromUpdated(actual, context) {
  headAdvanced(actual, context, "status-updated");
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function emptyAtInitialHead(actual, context) {
  result(asSearch(actual), [], statusRoot(context, "status-initial"));
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function emptySearch(actual, context) {
  result(asSearch(actual), [], statusRoot(context, "status-published"));
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function emptyAtUpdatedHead(actual, context) {
  result(asSearch(actual), [], statusRoot(context, "status-updated"));
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function emptyAtPrunedHead(actual, context) {
  result(asSearch(actual), [], statusRoot(context, "status-pruned"));
}

/** @param {CommandResult} actual */
export function builtBundle(actual) {
  const value = singleJson(actual);
  assert.equal(value.kind, "content-bundle");
  cid(value.cid);
  cid(value.schemaCid);
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function publishedDesign(actual, context) {
  const value = singleJson(actual);
  const built = stepJson(context, "build-design");
  assert.equal(value.cid, built.cid);
  assert.equal(Object.hasOwn(value, "contentCid"), false);
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function templateSet(actual, context) {
  const value = singleJson(actual);
  const built = stepJson(context, "build-template");
  assert.ok(text(value.name).endsWith("/prune/only"));
  cid(value.targetCid);
  assert.equal(value.templateCid, built.cid);
  assert.equal(value.typeCid, built.schemaCid);
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function initialDesign(actual, context) {
  const all = asSearch(actual);
  const built = stepJson(context, "build-design");
  result(all, paths, statusRoot(context, "status-published"));
  assert.deepEqual(
    all.matches.map((match) => [match.name, match.kind]),
    [
      ["docs/design", "bundle"],
      ["docs/design/entry.json", "file"],
      ["docs/design/notes.txt", "file"],
      ["docs/design/sub", "dir"],
      ["docs/design/sub/spec", "bundle"],
      ["docs/design/sub/spec/entry.json", "file"],
    ],
  );
  assert.equal(first(all.matches).targetCid, built.cid);
  const bundles = all.matches.filter((m) => m.kind === "bundle");
  assert.deepEqual(bundles.map((m) => m.bundle.title).sort(), [
    "Design Overview",
    "Nested Specification",
  ]);
  for (const bundle of bundles) {
    assert.equal(bundle.bundle.schemaCid, built.schemaCid);
  }
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function initialPrune(actual, context) {
  result(
    asSearch(actual),
    [
      "ipab/templates/prune",
      "ipab/templates/prune/only",
      "ipab/templates/prune/only/entry.json",
    ],
    statusRoot(context, "status-published"),
  );
}

/** @param {CommandResult} actual @param {AssertionContext} context @param {number} index @returns {SearchResult} */
function checkPage(actual, context, index) {
  const page = asSearch(actual);
  assert.equal(page.swarms.length, 1);
  const meta = first(page.swarms);
  const expectedHead = statusRoot(context, "status-published");
  assert.equal(meta.headCid, expectedHead);
  assert.equal(meta.headCid, meta.root);
  assert.equal(meta.total, 6);
  assert.equal(meta.limit, 2);
  assert.equal(meta.offset, index * 2);
  assert.equal(meta.hasMore, index < 2);
  assert.equal(meta.nextOffset, index < 2 ? (index + 1) * 2 : null);
  assert.equal(page.matches.length, 2);
  return page;
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function page1(actual, context) {
  checkPage(actual, context, 0);
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function page2(actual, context) {
  checkPage(actual, context, 1);
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function page3(actual, context) {
  const p1 = /** @type {SearchResult} */ (
    /** @type {unknown} */ (stepJson(context, "search-page-1"))
  );
  const p2 = /** @type {SearchResult} */ (
    /** @type {unknown} */ (stepJson(context, "search-page-2"))
  );
  const p3 = checkPage(actual, context, 2);
  assert.deepEqual(
    [...p1.matches, ...p2.matches, ...p3.matches].map((m) => m.name),
    [...paths].sort(),
  );
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function filteredBundles(actual, context) {
  const bundles = asSearch(actual);
  const built = stepJson(context, "build-design");
  result(
    bundles,
    ["docs/design", "docs/design/sub/spec"],
    statusRoot(context, "status-published"),
  );
  for (const match of bundles.matches) {
    assert.equal(match.kind, "bundle");
    cid(match.bundle.schemaCid);
    assert.equal(match.bundle.schemaCid, built.schemaCid);
  }
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function filteredDirs(actual, context) {
  const dirs = asSearch(actual);
  result(dirs, ["docs/design/sub"], statusRoot(context, "status-published"));
  assert.equal(first(dirs.matches).kind, "dir");
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function filteredFiles(actual, context) {
  const files = asSearch(actual);
  result(
    files,
    ["docs/design/sub/spec/entry.json"],
    statusRoot(context, "status-published"),
  );
  assert.equal(first(files.matches).kind, "file");
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function updatedPublish(actual, context) {
  const published = singleJson(actual);
  const initial = stepJson(context, "publish-design");
  cid(published.cid);
  cid(published.contentCid);
  assert.notEqual(published.cid, published.contentCid);
  assert.notEqual(published.cid, initial.cid);
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function updatedSearch(actual, context) {
  const all = asSearch(actual);
  const published = stepJson(context, "update-design");
  result(
    all,
    ["docs/design", "docs/design/entry.json"],
    statusRoot(context, "status-updated"),
  );
  assert.equal(
    first(all.matches.filter((m) => m.name === "docs/design")).targetCid,
    published.cid,
  );
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function updatedGet(actual, context) {
  const got = singleJson(actual);
  const published = stepJson(context, "update-design");
  assert.equal(got.cid, published.contentCid);
  assert.equal(got.targetCid, published.cid);
}

/** @param {CommandResult} actual */
export function updatedContent(actual) {
  succeeds(actual);
  assert.equal(actual.stdout, "updated search content\n");
}

/** @param {CommandResult} actual */
export function templateRemoved(actual) {
  const removed = object(singleJson(actual).removed);
  assert.ok(text(removed.name).endsWith("/prune/only"));
}

/** @param {CommandResult} actual @param {AssertionContext} context */
export function retainedDesign(actual, context) {
  result(
    asSearch(actual),
    ["docs/design", "docs/design/entry.json"],
    statusRoot(context, "status-pruned"),
  );
}

/** @param {CommandResult} actual */
export function disabled(actual) {
  const value = singleJson(actual);
  assert.equal(value.key, "swarm.pivot");
  assert.equal(value.value, false);
}

/** @param {CommandResult} actual */
export function unavailable(actual) {
  assert.notEqual(actual.exitCode, 0);
  const combined = actual.stderr + "\n" + actual.stdout;
  assert.match(combined, /No Pivot search service is available/);
  assert.ok(!combined.includes('"matches"'));
}
