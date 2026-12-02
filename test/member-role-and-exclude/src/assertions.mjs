import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";

/**
 * @typedef {{v:number,requestedAt:string,configUrl:string,owner:string,member:string,role:string,signature:string}} Request
 * @typedef {{publicKey:string,role:string}} Member
 * @typedef {{v:number,owner:string,root:string,epoch:number,headId:string,members:Member[],networking:{pivots:unknown[]}}} Config
 * @typedef {{configUrl:string,member:string,file:string,pivot:boolean,cid:string,contentCid:string,targetCid:string,directory:string,completed:boolean,exitCode:number,stderr:string}} Result
 * @typedef {{kind:string,result:Result,request:Request,config:Config,before:Config,after:Config,swarm:{running:boolean,role:string,receiptRpc:{active:boolean},sync:{lastSuccessAt:string}},published:Result,build:Result,head:Config,member:string,reason:"no-pivot"|"owner"|"excluded",rebuilt:Result,content:string,state:{v:number,configUrl:string},configUrl:string,warm:{root:string},stoppedPid:number,daemonStopped:boolean}} Evidence
 */
/** @param {unknown} value */
function record(value) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value;
}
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
/** @param {import("@ipab/testlab").CommandResult} actual */
export function evidence(actual) {
  succeeds(actual);
  const e = /** @type {Evidence} */ (record(JSON.parse(actual.stdout)));
  switch (e.kind) {
    case "created":
      assert.match(e.result.configUrl, /^https:\/\/variables\.test:8787\/v1\//);
      break;
    case "request":
      signed(e.request);
      assert.equal(e.result.member, e.request.member);
      assert.equal(
        e.result.file,
        `/home/lab/${e.request.role === "pivot" ? "excluded" : "writer"}-request.json`,
      );
      break;
    case "approval": {
      signed(e.request);
      const m = e.config.members.find((m) => m.publicKey === e.request.member);
      assert.ok(m);
      assert.equal(m.role, e.request.role);
      assert.equal(e.config.v, 3);
      assert.equal(e.result.configUrl, e.request.configUrl);
      break;
    }
    case "profile":
      assert.equal(e.result.pivot, true);
      break;
    case "ready":
      assert.equal(e.swarm.running, true);
      assert.equal(e.swarm.role, "pivot");
      assert.equal(e.swarm.receiptRpc.active, true);
      assert.ok(Number.isFinite(Date.parse(e.swarm.sync.lastSuccessAt)));
      break;
    case "activated":
      assert.equal(cid(e.result.cid), e.result.targetCid);
      assert.equal(e.result.directory, "/home/lab/root");
      break;
    case "warm":
      assert.equal(cid(e.result.cid), cid(e.before.root));
      assert.equal(e.result.targetCid, e.before.root);
      assert.equal(e.rebuilt.cid, e.before.root);
      assert.equal(e.after.root, e.before.root);
      assert.equal(e.result.directory, "/home/lab/warm-root");
      assert.equal(e.state.v, 7);
      assert.equal(e.state.configUrl, e.configUrl);
      break;
    case "disabled":
      assert.equal(e.result.pivot, false);
      assert.equal(e.config.v, 3);
      assert.equal(e.config.members.length, 2);
      assert.ok(e.config.members.some((m) => m.publicKey === e.config.owner));
      assert.ok(e.config.members.every((m) => m.role === "ordinary"));
      assert.equal(e.daemonStopped, true);
      assert.ok(Number.isSafeInteger(e.stoppedPid) && e.stoppedPid > 0);
      assert.equal(cid(e.before.root), cid(e.after.root));
      assert.equal(e.before.headId, e.after.headId);
      assert.equal(e.before.epoch, e.after.epoch);
      break;
    case "published":
      assert.equal(e.result.exitCode, 0);
      assert.equal(cid(e.published.cid), cid(e.build.cid));
      assert.equal(e.published.contentCid, e.build.cid);
      assert.notEqual(cid(e.head.root), e.build.cid);
      assert.match(e.result.stderr, /Received HEAD write receipt from Pivot/);
      break;
    case "rotated":
      assert.equal(e.result.completed, true);
      assert.equal(e.after.epoch, e.before.epoch + 1);
      assert.notEqual(e.after.headId, e.before.headId);
      assert.equal(e.after.members.length, e.before.members.length - 1);
      assert.ok(e.before.members.some((m) => m.publicKey === e.member));
      assert.ok(!e.after.members.some((m) => m.publicKey === e.member));
      break;
    case "denied":
      assert.notEqual(e.result.exitCode, 0);
      assert.equal(cid(e.before.root), cid(e.after.root));
      assert.ok(["no-pivot", "owner", "excluded"].includes(e.reason));
      if (e.reason === "no-pivot") {
        assert.equal(e.before.root, cid(e.warm.root));
        assert.deepEqual(e.before.networking.pivots, []);
        assert.deepEqual(e.after.networking.pivots, []);
      }
      assert.match(
        e.result.stderr,
        {
          "no-pivot": /No Pivot nodes/,
          owner: /Only the pinned Owner/,
          excluded:
            /membership removed|identity was removed|not.*member|No approved package/,
        }[/** @type {"no-pivot"|"owner"|"excluded"} */ (e.reason)],
      );
      break;
    case "download":
      assert.equal(cid(e.result.cid), cid(e.build.cid));
      assert.equal(e.result.targetCid, e.build.cid);
      assert.equal(e.rebuilt.cid, e.build.cid);
      assert.equal(e.content, "member role boundary — exact bytes\n");
      break;
    default:
      assert.fail("Unknown evidence kind");
  }
}
