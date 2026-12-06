import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";

/**
 * @typedef {import("@ipab/testlab").CommandResult} CommandResult
 * @typedef {import("@ipab/testlab").AssertionContext} AssertionContext
 * @typedef {{cid:string,contentCid:string,targetCid:string,directory:string,configUrl:string,member:string}} Result
 * @typedef {{started:number,ended:number,exitCode:number,stdout:string,stderr:string,build:Result}} Race
 * @typedef {{v:number,requestedAt:string,configUrl:string,owner:string,member:string,role:string,signature:string}} Request
 * @typedef {{root:string,networking:{daemon:{status:string,verifiedAt:string,error:string|null},pivots:Array<{pivot:boolean,localStatus:string}>}}} SwarmStatus
 * @typedef {{Ref?:string,Err?:string,Error?:string}} KuboRef
 */

/** @param {unknown} value */
function cid(value) {
  assert.match(String(value), /^bafybei[a-z2-7]{52}$/);
  return String(value);
}

/** @param {CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}

/** @param {string} stdout */
function parseJson(stdout) {
  return JSON.parse(stdout.trim());
}

/**
 * @param {AssertionContext} context
 * @param {string} id
 * @returns {CommandResult}
 */
function stepResult(context, id) {
  const result = context.steps[id];
  assert.ok(result, `Missing prior step result: ${id}`);
  return result;
}

/**
 * @param {AssertionContext} context
 * @param {string} id
 */
function stepJson(context, id) {
  return parseJson(stepResult(context, id).stdout);
}

/**
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parseKeyValues(text) {
  /** @type {Record<string, string>} */
  const map = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    assert.ok(eq > 0, `Invalid key=value line: ${line}`);
    map[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return map;
}

/**
 * @param {string} text
 * @returns {{started:number,ended:number,exitCode:number}}
 */
function parseRaceMeta(text) {
  const meta = parseKeyValues(text);
  const started = Number(meta.started);
  const ended = Number(meta.ended);
  const exitCode = Number(meta.exitCode);
  assert.ok(Number.isSafeInteger(started) && started > 0);
  assert.ok(Number.isSafeInteger(ended) && ended > 0);
  assert.ok(Number.isSafeInteger(exitCode));
  return { started, ended, exitCode };
}

/**
 * @param {AssertionContext} context
 * @param {string} client
 * @returns {Race}
 */
function readRace(context, client) {
  const meta = parseRaceMeta(stepResult(context, `collect-${client}`).stdout);
  const build = /** @type {Result} */ (stepJson(context, `content-${client}`));
  cid(build.cid);
  return {
    ...meta,
    stdout: stepResult(context, `race-stdout-${client}`).stdout.trim(),
    stderr: stepResult(context, `race-stderr-${client}`).stdout,
    build,
  };
}

/** @param {Request} request */
function signed(request) {
  assert.equal(request.v, 2);
  assert.equal(request.role, "ordinary");
  assert.match(
    request.configUrl,
    /^https:\/\/variables\.test:8787\/v1\/[a-z0-9]+\/[a-z0-9]+$/,
  );
  assert.notEqual(request.member, request.owner);
  const body = {
    v: 2,
    requestedAt: request.requestedAt,
    configUrl: request.configUrl,
    owner: request.owner,
    member: request.member,
    role: request.role,
  };
  assert.ok(
    verify(
      null,
      Buffer.from(JSON.stringify(["IPAB-REQUEST/2", body])),
      createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: request.member },
        format: "jwk",
      }),
      Buffer.from(request.signature, "base64url"),
    ),
  );
}

/** @param {CommandResult} actual */
export function created(actual) {
  succeeds(actual);
  const result = /** @type {Result} */ (parseJson(actual.stdout));
  assert.match(result.configUrl, /^https:\/\/variables\.test:8787\/v1\//);
}

/** @param {CommandResult} actual */
export function pivotReady(actual) {
  succeeds(actual);
  const status = /** @type {SwarmStatus} */ (parseJson(actual.stdout));
  assert.equal(status.networking.daemon.status, "current");
  assert.equal(status.networking.daemon.error, null);
  assert.ok(Number.isFinite(Date.parse(status.networking.daemon.verifiedAt)));
  assert.ok(
    status.networking.pivots.some(
      (pivot) => pivot.pivot === true && pivot.localStatus === "self",
    ),
  );
  cid(status.root);
}

/** @param {CommandResult} actual */
export function built(actual) {
  succeeds(actual);
  const build = /** @type {Result} */ (parseJson(actual.stdout));
  cid(build.cid);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function historyPublished(actual, context) {
  succeeds(actual);
  const build = /** @type {Result} */ (stepJson(context, "history-content"));
  const result = /** @type {Result} */ (parseJson(actual.stdout));
  assert.equal(cid(result.contentCid), cid(build.cid));
  assert.notEqual(cid(result.cid), build.cid);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function historyEvicted(actual, context) {
  succeeds(actual);
  const build = /** @type {Result} */ (stepJson(context, "history-content"));
  const historyCid = cid(build.cid);
  const lines = actual.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(lines.length >= 1, "Expected Kubo refs/local rows");
  const refs = lines.map((line) => /** @type {KuboRef} */ (JSON.parse(line)));
  for (const row of refs) {
    assert.ok(!row.Error && !row.Err, JSON.stringify(row));
  }
  assert.ok(
    !refs.some((row) => row.Ref === historyCid),
    "historical payload still exists in Kubo",
  );
}

/** @param {CommandResult} actual */
export function historyUnavailable(actual) {
  assert.notEqual(actual.exitCode, 0);
  assert.ok(actual.stderr.length > 0);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function requested(actual, context) {
  succeeds(actual);
  assert.ok(context.step.id.startsWith("request-file-"));
  const client = context.step.id.slice("request-file-".length);
  const request = /** @type {Request} */ (parseJson(actual.stdout));
  const result = /** @type {Result} */ (stepJson(context, `request-${client}`));
  const swarm = /** @type {Result} */ (stepJson(context, "create"));
  signed(request);
  assert.equal(result.member, request.member);
  assert.equal(request.configUrl, swarm.configUrl);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function approved(actual, context) {
  succeeds(actual);
  assert.ok(context.step.id.startsWith("approve-"));
  const client = context.step.id.slice("approve-".length);
  const result = /** @type {Result} */ (parseJson(actual.stdout));
  const request = /** @type {Request} */ (
    stepJson(context, `request-file-${client}`)
  );
  signed(request);
  assert.equal(result.configUrl, request.configUrl);
}

/** @param {CommandResult} actual */
export function activated(actual) {
  succeeds(actual);
  const result = /** @type {Result} */ (parseJson(actual.stdout));
  assert.equal(cid(result.cid), result.targetCid);
  assert.equal(result.directory, "/home/lab/root");
}

/** @param {CommandResult} actual */
export function gateCreated(actual) {
  succeeds(actual);
  const at = Number(actual.stdout.trim());
  assert.ok(Number.isSafeInteger(at) && at > 0);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function launched(actual, context) {
  succeeds(actual);
  const meta = parseKeyValues(actual.stdout);
  const pid = Number(meta.pid);
  const gate = Number(meta.gate);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.ok(Number.isSafeInteger(gate) && gate > 0);
  assert.equal(gate, Number(stepResult(context, "race-gate").stdout.trim()));
}

/** @param {CommandResult} actual */
export function collected(actual) {
  succeeds(actual);
  const race = parseRaceMeta(actual.stdout);
  assert.ok(race.ended >= race.started);
  assert.ok([0, 3].includes(race.exitCode), JSON.stringify(race));
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function verifyConflict(actual, context) {
  succeeds(actual);
  const a = readRace(context, "a");
  const b = readRace(context, "b");
  const head = /** @type {{root:string}} */ (stepJson(context, "race-head"));
  const result = /** @type {Result} */ (stepJson(context, "race-winner"));

  assert.ok(
    Math.max(a.started, b.started) < Math.min(a.ended, b.ended),
    "publications did not overlap",
  );
  const races = [a, b];
  const winners = races.filter((race) => race.exitCode === 0);
  const losers = races.filter((race) => race.exitCode !== 0);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  const winner = /** @type {Race} */ (winners[0]);
  const loser = /** @type {Race} */ (losers[0]);
  assert.equal(loser.exitCode, 3);
  assert.match(loser.stderr, /Path "notes\/race" already exists with CID/);
  assert.match(loser.stderr, /use --expect /);
  const published = /** @type {Result} */ (parseJson(winner.stdout));
  assert.equal(cid(published.cid), cid(winner.build.cid));
  assert.equal(Object.hasOwn(published, "contentCid"), false);
  assert.equal(result.cid, winner.build.cid);
  assert.equal(result.targetCid, winner.build.cid);
  assert.notEqual(cid(head.root), winner.build.cid);
  assert.notEqual(a.build.cid, b.build.cid);
  assert.equal(
    actual.stdout,
    `CAS contender ${winner === a ? "a" : "b"} — exact bytes\n`,
  );
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function replaced(actual, context) {
  succeeds(actual);
  const winner = /** @type {Result} */ (stepJson(context, "race-winner"));
  const build = /** @type {Result} */ (stepJson(context, "content-a"));
  const result = /** @type {Result} */ (parseJson(actual.stdout));
  assert.equal(cid(result.contentCid), cid(build.cid));
  assert.notEqual(cid(result.cid), cid(winner.targetCid));
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function replacementHead(actual, context) {
  succeeds(actual);
  const result = /** @type {Result} */ (stepJson(context, "exact-old-cas"));
  const head = /** @type {{root:string}} */ (parseJson(actual.stdout));
  assert.notEqual(cid(head.root), cid(result.cid));
}

/** @param {CommandResult} actual */
export function staleConflict(actual) {
  assert.equal(actual.exitCode, 3);
  assert.match(actual.stderr, /Edit conflict for notes\/race/);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function stalePreserved(actual, context) {
  succeeds(actual);
  const before = /** @type {{root:string}} */ (
    stepJson(context, "before-stale-head")
  );
  const after = /** @type {{root:string}} */ (
    stepJson(context, "after-stale-head")
  );
  const head = /** @type {{root:string}} */ (
    stepJson(context, "replacement-head")
  );
  const replacementResult = /** @type {Result} */ (
    stepJson(context, "exact-old-cas")
  );
  const get = /** @type {Result} */ (stepJson(context, "after-stale-get"));

  assert.equal(cid(before.root), cid(after.root));
  assert.equal(after.root, head.root);
  assert.equal(get.targetCid, replacementResult.cid);
  assert.equal(get.cid, replacementResult.contentCid);
  assert.equal(actual.stdout, "CAS contender a — exact bytes\n");
}
