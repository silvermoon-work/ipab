import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";

/**
 * @typedef {{cid:string,contentCid:string,targetCid:string,directory:string,configUrl:string,member:string}} Result
 * @typedef {{exitCode:number,stdout:string,stderr:string}} Command
 * @typedef {Command & {started:number,ended:number,build:Result}} Race
 * @typedef {{v:number,requestedAt:string,configUrl:string,owner:string,member:string,role:string,signature:string}} Request
 * @typedef {{kind:string,result:Result,request:Request,swarm:{running:boolean,receiptRpc:{active:boolean},sync:{lastSuccessAt:string}},build:Result,gate:{at:number},pid:number,cid:string,race:Race,a:Race,b:Race,head:{root:string},content:string,old:string,before:{root:string},after:{root:string},get:Result,replacement:{result:Result,head:{root:string}},history:{build:Result,result:Result},probe:Command,absent:boolean}} Evidence
 */
/** @param {unknown} value */
function cid(value) {
  assert.match(String(value), /^bafybei[a-z2-7]{52}$/);
  return value;
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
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
/** @param {import("@ipab/testlab").CommandResult} actual */
export function evidence(actual) {
  succeeds(actual);
  const e = /** @type {Evidence} */ (JSON.parse(actual.stdout));
  switch (e.kind) {
    case "created":
      assert.match(e.result.configUrl, /^https:\/\/variables\.test:8787\/v1\//);
      break;
    case "request":
    case "approved":
      signed(e.request);
      assert.equal(
        e.result.configUrl ?? e.request.configUrl,
        e.request.configUrl,
      );
      if (e.kind === "request") assert.equal(e.result.member, e.request.member);
      break;
    case "activated":
      assert.equal(cid(e.result.cid), e.result.targetCid);
      assert.equal(e.result.directory, "/home/lab/root");
      break;
    case "ready":
      assert.equal(e.swarm.running, true);
      assert.equal(e.swarm.receiptRpc.active, true);
      assert.ok(Number.isFinite(Date.parse(e.swarm.sync.lastSuccessAt)));
      break;
    case "built":
      cid(e.build.cid);
      break;
    case "history":
      assert.equal(cid(e.result.contentCid), cid(e.build.cid));
      assert.notEqual(cid(e.result.cid), e.build.cid);
      break;
    case "unavailable":
      assert.equal(e.absent, true);
      cid(e.history.build.cid);
      assert.notEqual(e.probe.exitCode, 0);
      assert.ok(e.probe.stderr.length > 0);
      break;
    case "gate":
      assert.ok(Number.isSafeInteger(e.gate.at) && e.gate.at > 0);
      break;
    case "launched":
      assert.ok(Number.isSafeInteger(e.pid) && e.pid > 0);
      assert.ok(Number.isSafeInteger(e.gate) && Number(e.gate) > 0);
      cid(e.cid);
      break;
    case "collected":
      assert.ok(e.race.ended >= e.race.started);
      assert.ok([0, 3].includes(e.race.exitCode), JSON.stringify(e.race));
      break;
    case "saved":
      break;
    case "race": {
      assert.ok(
        Math.max(e.a.started, e.b.started) < Math.min(e.a.ended, e.b.ended),
        "publications did not overlap",
      );
      const races = [e.a, e.b],
        winners = races.filter((r) => r.exitCode === 0),
        losers = races.filter((r) => r.exitCode !== 0);
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 1);
      const winner = winners[0],
        loser = losers[0];
      assert.ok(winner && loser);
      assert.equal(loser.exitCode, 3);
      assert.match(loser.stderr, /Edit conflict for notes\/race/);
      assert.match(loser.stderr, /exact|EXACT_OLD_CID/i);
      const result = /** @type {Result} */ (JSON.parse(winner.stdout));
      assert.equal(cid(result.cid), cid(winner.build.cid));
      assert.equal(e.result.cid, winner.build.cid);
      assert.equal(e.result.targetCid, winner.build.cid);
      assert.notEqual(cid(e.head.root), winner.build.cid);
      assert.notEqual(e.a.build.cid, e.b.build.cid);
      assert.equal(
        e.content,
        `CAS contender ${winner === e.a ? "a" : "b"} — exact bytes\n`,
      );
      break;
    }
    case "replaced":
      assert.equal(cid(e.result.contentCid), cid(e.build.cid));
      assert.notEqual(cid(e.result.cid), cid(e.old));
      assert.notEqual(cid(e.head.root), e.result.cid);
      break;
    case "stale": {
      const command = /** @type {Command} */ (
        /** @type {unknown} */ (e.result)
      );
      assert.equal(command.exitCode, 3);
      assert.match(command.stderr, /Edit conflict for notes\/race/);
      assert.equal(cid(e.before.root), cid(e.after.root));
      assert.equal(e.after.root, e.replacement.head.root);
      assert.equal(e.get.targetCid, e.replacement.result.cid);
      assert.equal(e.get.cid, e.replacement.result.contentCid);
      assert.equal(e.content, "CAS contender a — exact bytes\n");
      break;
    }
    default:
      assert.fail("Unknown evidence kind");
  }
}
