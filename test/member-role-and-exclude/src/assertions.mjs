import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";

/**
 * @typedef {import("@ipab/testlab").CommandResult} CommandResult
 * @typedef {import("@ipab/testlab").AssertionContext} AssertionContext
 * @typedef {{v:number,requestedAt:string,configUrl:string,owner:string,member:string,role:string,signature:string}} Request
 * @typedef {{publicKey:string,role:string,pivot:boolean,localStatus?:string|null}} MemberEntry
 * @typedef {{configUrl:string,members:MemberEntry[]}} MembersOutput
 * @typedef {{publicKey?:string,pivot?:boolean,localStatus?:string|null}} PivotEntry
 * @typedef {{configUrl:string,owner:string,root:string,epoch:number,headId:string,networking:{daemon:{status:string,verifiedAt:string|null,error:string|null},pivots:PivotEntry[]}}} StatusOutput
 * @typedef {{configUrl:string}} ConfigRef
 * @typedef {{file:string,member:string}} RequestOutput
 * @typedef {{pivot:boolean}} ProfileOutput
 * @typedef {{cid:string,targetCid:string,directory:string}} GetOutput
 * @typedef {{cid:string}} BuildOutput
 * @typedef {{cid:string,contentCid:string}} PublishOutput
 * @typedef {{completed:boolean}} ExcludeOutput
 */

/**
 * @param {string | undefined} text
 * @returns {unknown}
 */
function parseJson(text) {
  assert.ok(typeof text === "string");
  const value = JSON.parse(text.trim());
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function cid(value) {
  const text = String(value);
  assert.match(text, /^bafybei[a-z2-7]{52}$/);
  return text;
}

/**
 * @param {AssertionContext} context
 * @param {string} id
 * @returns {unknown}
 */
function priorJson(context, id) {
  const result = context.steps[id];
  assert.ok(result, `Missing prior step output: ${id}`);
  return parseJson(result.stdout);
}

/**
 * @param {AssertionContext} context
 * @returns {"writer" | "excluded"}
 */
function stepClient(context) {
  const suffix = context.step.id.split("-").at(-1);
  assert.ok(suffix === "writer" || suffix === "excluded");
  return suffix;
}

/** @param {Request} request */
function verifySignedRequest(request) {
  assert.equal(request.v, 2);
  assert.ok(["ordinary", "pivot"].includes(request.role));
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
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}

/** @param {CommandResult} actual */
export function created(actual) {
  succeeds(actual);
  const result = /** @type {ConfigRef} */ (parseJson(actual.stdout));
  assert.match(result.configUrl, /^https:\/\/variables\.test:8787\/v1\//);
}

/** @param {CommandResult} actual */
export function pivotReady(actual) {
  succeeds(actual);
  const status = /** @type {StatusOutput} */ (parseJson(actual.stdout));
  assert.equal(status.networking.daemon.status, "current");
  assert.equal(status.networking.daemon.error, null);
  assert.ok(
    status.networking.daemon.verifiedAt !== null &&
      Number.isFinite(Date.parse(status.networking.daemon.verifiedAt)),
  );
  assert.ok(
    status.networking.pivots.some(
      (pivot) => pivot.pivot === true && pivot.localStatus === "self",
    ),
  );
  cid(status.root);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function requestCreated(actual, context) {
  succeeds(actual);
  const client = stepClient(context);
  const result = /** @type {RequestOutput} */ (parseJson(actual.stdout));
  assert.ok(typeof result.member === "string" && result.member.length > 0);
  assert.equal(result.file, `/home/lab/${client}-request.json`);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function signedRequest(actual, context) {
  succeeds(actual);
  const client = stepClient(context);
  const request = /** @type {Request} */ (parseJson(actual.stdout));
  const create = /** @type {ConfigRef} */ (priorJson(context, "create"));
  const createdReq = /** @type {RequestOutput} */ (
    priorJson(context, `request-${client}`)
  );
  verifySignedRequest(request);
  assert.equal(request.configUrl, create.configUrl);
  assert.equal(request.member, createdReq.member);
  assert.equal(request.role, client === "excluded" ? "pivot" : "ordinary");
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function approvalSucceeded(actual, context) {
  succeeds(actual);
  const approval = /** @type {ConfigRef} */ (parseJson(actual.stdout));
  const create = /** @type {ConfigRef} */ (priorJson(context, "create"));
  assert.equal(approval.configUrl, create.configUrl);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function memberApproved(actual, context) {
  succeeds(actual);
  const client = stepClient(context);
  const members = /** @type {MembersOutput} */ (parseJson(actual.stdout));
  const request = /** @type {Request} */ (
    priorJson(context, `read-request-${client}`)
  );
  assert.equal(members.configUrl, request.configUrl);
  const member = members.members.find((m) => m.publicKey === request.member);
  assert.ok(member);
  assert.equal(member.role, "member");
  assert.equal(member.pivot, request.role === "pivot");
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function warmHeadFetched(actual, context) {
  succeeds(actual);
  const get = /** @type {GetOutput} */ (parseJson(actual.stdout));
  const initial = /** @type {StatusOutput} */ (
    priorJson(context, "owner-initial-ready")
  );
  assert.equal(cid(get.cid), cid(initial.root));
  assert.equal(get.targetCid, initial.root);
  assert.equal(get.directory, "/home/lab/warm-root");
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function warmHeadVerified(actual, context) {
  succeeds(actual);
  const rebuilt = /** @type {BuildOutput} */ (parseJson(actual.stdout));
  const warm = /** @type {GetOutput} */ (priorJson(context, "writer-warm-get"));
  assert.equal(cid(rebuilt.cid), cid(warm.targetCid));
}

/** @param {CommandResult} actual */
export function pivotProfileDisabled(actual) {
  succeeds(actual);
  const profile = /** @type {ProfileOutput} */ (parseJson(actual.stdout));
  assert.equal(profile.pivot, false);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function noPivotMembers(actual, context) {
  succeeds(actual);
  const members = /** @type {MembersOutput} */ (parseJson(actual.stdout));
  const initial = /** @type {StatusOutput} */ (
    priorJson(context, "owner-initial-ready")
  );
  assert.equal(members.members.length, 2);
  assert.ok(members.members.some((m) => m.publicKey === initial.owner));
  assert.ok(members.members.every((m) => m.pivot === false));
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function pivotDisabledStatus(actual, context) {
  succeeds(actual);
  const after = /** @type {StatusOutput} */ (parseJson(actual.stdout));
  const before = /** @type {StatusOutput} */ (
    priorJson(context, "owner-initial-ready")
  );
  assert.deepEqual(after.networking.pivots, []);
  assert.equal(cid(after.root), cid(before.root));
  assert.equal(after.headId, before.headId);
  assert.equal(after.epoch, before.epoch);
}

/** @param {CommandResult} actual */
export function noteBuilt(actual) {
  succeeds(actual);
  const build = /** @type {BuildOutput} */ (parseJson(actual.stdout));
  cid(build.cid);
}

/** @param {CommandResult} actual */
export function noPivotDenied(actual) {
  assert.notEqual(actual.exitCode, 0);
  assert.match(actual.stderr, /No Pivot nodes/);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function noPivotHeadUnchanged(actual, context) {
  succeeds(actual);
  const status = /** @type {StatusOutput} */ (parseJson(actual.stdout));
  const warm = /** @type {GetOutput} */ (priorJson(context, "writer-warm-get"));
  assert.equal(cid(status.root), cid(warm.targetCid));
  assert.deepEqual(status.networking.pivots, []);
}

/** @param {CommandResult} actual */
export function ownerOnlyGrantDenied(actual) {
  assert.notEqual(actual.exitCode, 0);
  assert.match(actual.stderr, /Only the pinned Owner/);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function grantHeadUnchanged(actual, context) {
  succeeds(actual);
  const after = /** @type {StatusOutput} */ (parseJson(actual.stdout));
  const before = /** @type {StatusOutput} */ (
    priorJson(context, "no-pivot-head-unchanged")
  );
  assert.equal(cid(after.root), cid(before.root));
}

/** @param {CommandResult} actual */
export function pivotProfileEnabled(actual) {
  succeeds(actual);
  const profile = /** @type {ProfileOutput} */ (parseJson(actual.stdout));
  assert.equal(profile.pivot, true);
}

/** @param {CommandResult} actual */
export function activated(actual) {
  succeeds(actual);
  const result = /** @type {GetOutput} */ (parseJson(actual.stdout));
  assert.equal(cid(result.cid), result.targetCid);
  assert.equal(result.directory, "/home/lab/root");
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function publishedViaReceipt(actual, context) {
  succeeds(actual);
  const published = /** @type {PublishOutput} */ (parseJson(actual.stdout));
  const build = /** @type {BuildOutput} */ (
    priorJson(context, "writer-build-note")
  );
  assert.equal(cid(published.cid), cid(build.cid));
  assert.equal(published.contentCid, build.cid);
  assert.match(actual.stderr, /Received HEAD write receipt from Pivot/);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function headDiffersFromPayload(actual, context) {
  succeeds(actual);
  const head = /** @type {StatusOutput} */ (parseJson(actual.stdout));
  const build = /** @type {BuildOutput} */ (
    priorJson(context, "writer-build-note")
  );
  assert.notEqual(cid(head.root), cid(build.cid));
}

/** @param {CommandResult} actual */
export function excludeCompleted(actual) {
  succeeds(actual);
  const excluded = /** @type {ExcludeOutput} */ (parseJson(actual.stdout));
  assert.equal(excluded.completed, true);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function epochAndHeadRotated(actual, context) {
  succeeds(actual);
  const after = /** @type {StatusOutput} */ (parseJson(actual.stdout));
  const before = /** @type {StatusOutput} */ (
    priorJson(context, "owner-ready")
  );
  assert.equal(after.epoch, before.epoch + 1);
  assert.notEqual(after.headId, before.headId);
  cid(after.root);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function excludedMemberRemoved(actual, context) {
  succeeds(actual);
  const afterMembers = /** @type {MembersOutput} */ (parseJson(actual.stdout));
  const beforeMembers = /** @type {MembersOutput} */ (
    priorJson(context, "members-after-excluded")
  );
  const request = /** @type {Request} */ (
    priorJson(context, "read-request-excluded")
  );
  assert.equal(afterMembers.members.length, beforeMembers.members.length - 1);
  assert.ok(beforeMembers.members.some((m) => m.publicKey === request.member));
  assert.ok(!afterMembers.members.some((m) => m.publicKey === request.member));
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function excludedSeesRotation(actual, context) {
  succeeds(actual);
  const status = /** @type {StatusOutput} */ (parseJson(actual.stdout));
  const rotation = /** @type {StatusOutput} */ (
    priorJson(context, "status-after-rotation")
  );
  assert.equal(status.epoch, rotation.epoch);
  assert.equal(status.headId, rotation.headId);
  cid(status.root);
}

/** @param {CommandResult} actual */
export function excludedPublishDenied(actual) {
  assert.notEqual(actual.exitCode, 0);
  assert.match(
    actual.stderr,
    /membership removed|identity was removed|not.*member|No approved package/,
  );
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function excludedHeadUnchanged(actual, context) {
  succeeds(actual);
  const after = /** @type {StatusOutput} */ (parseJson(actual.stdout));
  const before = /** @type {StatusOutput} */ (
    priorJson(context, "excluded-status-before")
  );
  assert.equal(cid(after.root), cid(before.root));
  assert.equal(after.epoch, before.epoch);
  assert.equal(after.headId, before.headId);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function postRotationFetched(actual, context) {
  succeeds(actual);
  const result = /** @type {GetOutput} */ (parseJson(actual.stdout));
  const build = /** @type {BuildOutput} */ (
    priorJson(context, "writer-build-note")
  );
  assert.equal(cid(result.cid), cid(build.cid));
  assert.equal(result.targetCid, build.cid);
}

/**
 * @param {CommandResult} actual
 * @param {AssertionContext} context
 */
export function postRotationCidMatches(actual, context) {
  succeeds(actual);
  const rebuilt = /** @type {BuildOutput} */ (parseJson(actual.stdout));
  const build = /** @type {BuildOutput} */ (
    priorJson(context, "writer-build-note")
  );
  assert.equal(cid(rebuilt.cid), cid(build.cid));
}
