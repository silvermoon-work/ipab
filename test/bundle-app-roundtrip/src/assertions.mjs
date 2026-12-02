import assert from "node:assert/strict";
import { fixtures, payload } from "./fixtures.mjs";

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
  assert.equal(value.v, 1);
  assert.ok(Array.isArray(value.swarms));
  assert.equal(value.swarms.length, 1);
  const swarm = object(value.swarms[0]);
  assert.equal(swarm.running, true);
  assert.equal(swarm.role, "pivot");
  assert.equal(object(swarm.receiptRpc).active, true);
  assert.ok(
    Number.isFinite(Date.parse(String(object(swarm.sync).lastSuccessAt))),
  );
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function published(actual) {
  const value = result(actual);
  const expected = await fixtures();
  for (const [key, cid] of [
    ["app", expected.app.cid],
    ["content", expected.content.cid],
  ]) {
    const publication = object(value[String(key)]);
    assert.equal(publication.cid, cid);
    assert.equal(publication.contentCid, cid);
    assert.notEqual(object(value.head).root, cid);
  }
  assert.match(String(object(value.head).root), /^bafybei[a-z2-7]{52}$/);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function discovered(actual) {
  const value = result(actual);
  const expected = await fixtures();
  const search = object(value.search);
  assert.ok(Array.isArray(search.matches));
  assert.equal(search.matches.length, 1);
  const match = object(search.matches[0]);
  const url = object(value.creation).configUrl;
  assert.equal(match.swarm, url);
  assert.equal(match.name, "apps/calculator");
  assert.equal(match.kind, "bundle");
  assert.equal(match.targetCid, expected.app.cid);
  assert.equal(
    match.reference,
    `ipab://${encodeURIComponent(String(url))}/apps/calculator`,
  );
  assert.ok(Array.isArray(search.swarms));
  assert.equal(search.swarms.length, 1);
  assert.equal(object(search.swarms[0]).headCid, object(value.head).root);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function downloaded(actual) {
  const value = result(actual);
  const expected = await fixtures();
  assert.equal(object(value.get).cid, expected.content.cid);
  assert.equal(object(value.get).targetCid, expected.content.cid);
  assert.equal(object(value.get).directory, "/home/lab/input");
  assert.equal(value.payload, payload);
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {boolean} explicit */
async function execution(actual, explicit) {
  const value = result(actual);
  const expected = await fixtures();
  assert.deepEqual(value, {
    inputCid: expected.content.cid,
    message: JSON.parse(payload).message,
    sum: 31,
    mode: "headless",
    browserOpened: false,
    argv: [expected.content.cid, ...(explicit ? ["--no-open"] : [])],
    outputCid: expected.content.cid,
  });
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function executed(actual) {
  await execution(actual, true);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function opened(actual) {
  await execution(actual, false);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function history(actual) {
  const value = result(actual);
  assert.ok(Array.isArray(value.items));
  assert.equal(value.items.length, 2);
  assert.ok(Array.isArray(value.details));
  assert.equal(value.details.length, 2);
  assert.deepEqual(
    value.details.map((item) => object(item).id).sort(),
    value.items.map((item) => object(item).id).sort(),
  );
  const expected = await fixtures();
  assert.deepEqual(value.details.map((item) => object(item).origin).sort(), [
    "exec",
    "open",
  ]);
  for (const entry of value.details) {
    const run = object(entry);
    assert.equal(run.appCid, expected.app.cid);
    assert.equal(run.outputCid, expected.content.cid);
    assert.equal(run.status, "succeeded");
    assert.equal(run.appExitCode, 0);
    assert.equal(run.error, null);
    assert.equal(object(run.retention).state, "retained");
  }
}
