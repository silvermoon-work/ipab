import assert from "node:assert/strict";

/** @param {import("@ipab/testlab").CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
function json(actual) {
  succeeds(actual);
  return JSON.parse(actual.stdout);
}

/** @param {unknown} value */
function cid(value) {
  assert.equal(typeof value, "string");
  assert.match(/** @type {string} */ (value), /^b[a-z2-7]{20,}$/);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function networkShape(actual) {
  const value = json(actual);
  assert.ok(["a", "b", "pivot"].includes(value.client));
  assert.equal(value.interfaces.length, value.client === "pivot" ? 3 : 2);
  assert.equal(new Set(value.interfaces).size, value.interfaces.length);
  assert.equal(value.ipv4Forwarding, 0);
  assert.equal(value.ipv6Forwarding, 0);
  assert.equal(value.defaultRoute, false);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function isolated(actual) {
  const value = json(actual);
  assert.ok(["a", "b"].includes(value.client));
  assert.equal(value.pivotReachable, true);
  assert.match(value.remote, /^\d+\.\d+\.\d+\.\d+$/);
  assert.ok(["ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH"].includes(value.code));
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function signedRequest(actual) {
  const value = json(actual);
  assert.equal(value.v, 2);
  assert.equal(value.role, "ordinary");
  assert.equal(typeof value.signature, "string");
  assert.ok(value.signature.length > 40);
  assert.notEqual(value.member, value.owner);
  assert.match(value.configUrl, /^https:\/\/variables\.test:8787\/v1\//);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function created(actual) {
  const value = json(actual);
  assert.equal(value.entry.v, 7);
  assert.equal(value.entry.configUrl, value.creation.configUrl);
  assert.equal(value.daemon.role, "pivot");
  assert.equal(value.daemon.running, true);
  assert.equal(value.daemon.receiptRpc.active, true);
  assert.ok(value.daemon.sync.lastSuccessAt);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function joined(actual) {
  const value = json(actual);
  assert.equal(value.entry.v, 7);
  assert.equal(value.entry.configUrl, value.status.configUrl);
  assert.equal(value.daemon.role, "member");
  assert.equal(value.daemon.running, true);
  assert.equal(value.daemon.receiptRpc.active, false);
  assert.ok(value.daemon.sync.lastSuccessAt);
  assert.ok(
    value.daemon.pivots.some(
      /** @param {{probe:string}} pivot */ (pivot) => pivot.probe === "success",
    ),
  );
  cid(value.root.cid);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function published(actual) {
  const value = json(actual);
  cid(value.built.cid);
  cid(value.published.cid);
  assert.equal(value.built.cid, value.published.contentCid);
  assert.equal(value.status.lastWriter.subject, value.status.owner);
  assert.notEqual(value.request.member, value.status.owner);
  assert.equal(value.published.cid, value.built.cid);
  cid(value.status.root);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
function searchMatch(actual) {
  const value = json(actual);
  assert.equal(value.search.matches.length, 1);
  assert.equal(value.search.swarms.length, 1);
  const match = value.search.matches[0];
  assert.equal(match.name, "notes/overlap");
  assert.equal(match.kind, "bundle");
  assert.equal(match.bundle.title, "Overlap bridge evidence");
  cid(match.targetCid);
  cid(value.search.swarms[0].headCid);
  assert.equal(value.search.swarms[0].headCid, value.status.root);
  assert.equal(value.search.swarms[0].configUrl, value.status.configUrl);
  assert.equal(value.search.swarms[0].total, 1);
  return value;
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function persisted(actual) {
  const value = searchMatch(actual);
  assert.equal(value.cid, value.search.matches[0].targetCid);
  assert.ok(
    value.pin.Type === "recursive" ||
      value.pin.Type === `indirect through ${value.status.root}`,
  );
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function searched(actual) {
  const value = searchMatch(actual);
  assert.equal(value.daemon.role, "member");
  assert.equal(value.daemon.receiptRpc.active, false);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function exported(actual) {
  const value = json(actual);
  const match = value.search.matches[0];
  cid(match.targetCid);
  assert.equal(value.received.cid, match.targetCid);
  assert.equal(value.rebuilt.cid, match.targetCid);
  assert.equal(value.actualPayload, value.expectedPayload);
  assert.equal(
    value.expectedPayload,
    JSON.stringify({
      message: "Across isolated LANs — 经 Pivot",
      configUrl: value.search.swarms[0].configUrl,
    }) + "\n",
  );
  assert.deepEqual(value.files, [
    ".bundle-type.yaml",
    ".bundle.yaml",
    "entry.json",
  ]);
}
