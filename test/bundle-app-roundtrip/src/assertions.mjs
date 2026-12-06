import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const payloadUrl = [
  new URL("./fixtures/content/input.json", import.meta.url),
  new URL("../fixtures/content/input.json", import.meta.url),
].find((url) => existsSync(url));
assert.ok(payloadUrl, "expected fixtures/content/input.json");
const payload = readFileSync(payloadUrl, "utf8");

const cidPattern = /^bafybei[a-z2-7]{52}$/;
const schemaCidPattern = /^bafyrei[a-z2-7]{52}$/;

/** @param {unknown} value */
export function object(value) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return /** @type {Record<string, unknown>} */ (value);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function result(actual) {
  succeeds(actual);
  return object(JSON.parse(actual.stdout));
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function jsonLines(actual) {
  succeeds(actual);
  const lines = actual.stdout
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  assert.ok(lines.length > 0, "expected JSON output");
  return lines.map((line) => object(JSON.parse(line)));
}
/**
 * @param {import("@ipab/testlab").AssertionContext} context
 * @param {string} stepId
 */
function stepResult(context, stepId) {
  const previous = context.steps[stepId];
  assert.ok(previous, `expected completed step ${stepId}`);
  return result(previous);
}
/** @param {import("@ipab/testlab").AssertionContext} context */
function publishedHead(context) {
  const previous = context.steps["publish"];
  assert.ok(previous, "expected completed step publish");
  const lines = jsonLines(previous);
  assert.equal(lines.length, 4);
  const head = String(object(lines[3]).root);
  assert.match(head, cidPattern);
  return head;
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function created(actual) {
  const value = result(actual);
  assert.deepEqual(Object.keys(value), ["configUrl"]);
  assert.match(
    String(value.configUrl),
    /^https:\/\/variables\.test:8787\/v1\/[\w-]+\/[\w-]+$/,
  );
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function pivotReady(actual) {
  const value = result(actual);
  const networking = object(value.networking);
  const daemon = object(networking.daemon);
  assert.equal(daemon.status, "current");
  assert.equal(daemon.error, null);
  assert.ok(Number.isFinite(Date.parse(String(daemon.verifiedAt))));
  assert.ok(Array.isArray(networking.pivots));
  const selfPivot = networking.pivots.find((entry) => {
    const item = object(entry);
    return item.pivot === true && item.localStatus === "self";
  });
  assert.ok(selfPivot, "expected active self Pivot entry");
  const addresses = object(selfPivot).addresses;
  assert.ok(Array.isArray(addresses) && addresses.length > 0);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {string} output
 */
function builtBundle(actual, output) {
  const value = result(actual);
  assert.equal(value.kind, "content-bundle");
  assert.match(String(value.cid), cidPattern);
  assert.match(String(value.schemaCid), schemaCidPattern);
  assert.equal(value.output, output);
  assert.ok(typeof value.bytes === "number" && value.bytes > 0);
  return value;
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function builtContent(actual) {
  builtBundle(actual, "/home/lab/content.car");
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function builtApp(actual, context) {
  const app = builtBundle(actual, "/home/lab/app.car");
  const content = stepResult(context, "build-content");
  assert.notEqual(app.cid, content.cid);
  assert.notEqual(app.schemaCid, content.schemaCid);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function published(actual, context) {
  const lines = jsonLines(actual);
  assert.equal(lines.length, 4);
  const [app, content, registry, head] = lines;
  const appBuild = stepResult(context, "build-app");
  const contentBuild = stepResult(context, "build-content");
  for (const { publication, cid } of [
    { publication: object(app), cid: appBuild.cid },
    { publication: object(content), cid: contentBuild.cid },
  ]) {
    assert.equal(publication.cid, cid);
    assert.equal(Object.hasOwn(publication, "contentCid"), false);
    assert.notEqual(object(head).root, cid);
  }
  const swarms = object(registry).swarms;
  assert.ok(Array.isArray(swarms) && swarms.length === 1);
  const association = object(object(swarms[0]).association);
  assert.equal(association.schemaCid, contentBuild.schemaCid);
  assert.equal(association.appCid, appBuild.cid);
  assert.deepEqual(association.argv, ["%"]);
  assert.match(String(object(head).root), cidPattern);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function indexReady(actual, context) {
  const search = result(actual);
  const appCid = stepResult(context, "build-app").cid;
  const head = publishedHead(context);
  assert.ok(Array.isArray(search.swarms) && search.swarms.length === 1);
  const swarm = object(search.swarms[0]);
  assert.equal(swarm.headCid, head);
  assert.equal(swarm.headCid, swarm.root);
  assert.ok(Number.isFinite(Date.parse(String(swarm.indexedAt))));
  assert.ok(Array.isArray(search.matches) && search.matches.length === 1);
  const match = object(search.matches[0]);
  assert.equal(match.name, "apps/calculator");
  assert.equal(match.targetCid, appCid);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function discovered(actual, context) {
  const lines = jsonLines(actual);
  assert.equal(lines.length, 2);
  const [search, head] = lines;
  const url = stepResult(context, "create").configUrl;
  const appCid = stepResult(context, "build-app").cid;
  const expectedHead = publishedHead(context);
  assert.ok(Array.isArray(object(search).matches));
  const matches = /** @type {unknown[]} */ (object(search).matches);
  assert.equal(matches.length, 1);
  const match = object(matches[0]);
  assert.equal(match.swarm, url);
  assert.equal(match.name, "apps/calculator");
  assert.equal(match.kind, "bundle");
  assert.equal(match.targetCid, appCid);
  assert.equal(
    match.reference,
    `ipab://${encodeURIComponent(String(url))}/apps/calculator`,
  );
  assert.ok(Array.isArray(object(search).swarms));
  const swarms = /** @type {unknown[]} */ (object(search).swarms);
  assert.equal(swarms.length, 1);
  assert.equal(object(swarms[0]).headCid, object(head).root);
  assert.equal(object(head).root, expectedHead);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function downloaded(actual, context) {
  succeeds(actual);
  const newline = actual.stdout.indexOf("\n");
  assert.ok(newline > 0, "expected JSON line followed by payload");
  const get = object(JSON.parse(actual.stdout.slice(0, newline)));
  const rawPayload = actual.stdout.slice(newline + 1);
  const contentCid = stepResult(context, "build-content").cid;
  assert.equal(get.cid, contentCid);
  assert.equal(get.targetCid, contentCid);
  assert.equal(get.directory, "/home/lab/input");
  assert.equal(rawPayload, payload);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 * @param {boolean} explicit
 */
function execution(actual, context, explicit) {
  const value = result(actual);
  const contentCid = stepResult(context, "build-content").cid;
  assert.deepEqual(value, {
    inputCid: contentCid,
    message: JSON.parse(payload).message,
    sum: 31,
    mode: "headless",
    browserOpened: false,
    argv: [contentCid, ...(explicit ? ["--no-open"] : [])],
    outputCid: contentCid,
  });
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function executed(actual, context) {
  execution(actual, context, true);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function opened(actual, context) {
  execution(actual, context, false);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function history(actual, context) {
  const [list, ...details] = jsonLines(actual);
  const items = object(list).items;
  assert.ok(Array.isArray(items));
  assert.equal(items.length, 2);
  assert.equal(details.length, 2);
  assert.deepEqual(
    details.map((item) => object(item).id).sort(),
    items.map((item) => object(item).id).sort(),
  );
  const appCid = stepResult(context, "build-app").cid;
  const contentCid = stepResult(context, "build-content").cid;
  assert.deepEqual(details.map((item) => object(item).origin).sort(), [
    "exec",
    "open",
  ]);
  for (const entry of details) {
    const run = object(entry);
    assert.equal(run.appCid, appCid);
    assert.equal(run.outputCid, contentCid);
    assert.equal(run.status, "succeeded");
    assert.equal(run.appExitCode, 0);
    assert.equal(run.error, null);
    assert.equal(object(run.retention).state, "retained");
  }
}
