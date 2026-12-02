import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { encodeSchema } from "@ipab/bundle/data";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { swarmRootSchema, swarmRootType } from "@ipab/bundle/swarm-state";
import { content, manifest, name, type } from "./fixtures.mjs";

/** @param {unknown} value */
function object(value) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return /** @type {Record<string, unknown>} */ (value);
}
/** @param {unknown} value */
function text(value) {
  assert.equal(typeof value, "string");
  return /** @type {string} */ (value);
}
/** @param {unknown} value */
function cid(value) {
  assert.match(text(value), /^bafybei[a-z2-7]{52}$/);
  return text(value);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {number} count
 * @returns {[Record<string, unknown>, Record<string, unknown>]}
 */
function lines(actual, count) {
  succeeds(actual);
  const rows = actual.stdout.trimEnd().split("\n");
  assert.equal(rows.length, count, actual.stdout);
  assert.ok(count === 1 || count === 2);
  return [
    object(JSON.parse(text(rows[0]))),
    count === 2 ? object(JSON.parse(text(rows[1]))) : {},
  ];
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function configured(actual) {
  const [pivot, interval] = lines(actual, 2);
  assert.equal(pivot.key, "swarm.pivot");
  assert.equal(typeof pivot.value, "boolean");
  assert.equal(pivot.source, "user");
  assert.equal(interval.key, "swarm.syncInterval");
  assert.equal(interval.value, 1);
}
/** @param {unknown} value */
function configUrl(value) {
  assert.match(
    text(value),
    /^https:\/\/variables\.test:8787\/v1\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/,
  );
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function created(actual) {
  const [value] = lines(actual, 1);
  assert.deepEqual(Object.keys(value), ["configUrl"]);
  configUrl(value.configUrl);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function registered(actual) {
  const [value] = lines(actual, 1);
  configUrl(value.configUrl);
  assert.equal(value.alias, "work");
  assert.equal(value.savedCurrent, value.configUrl);
}
/** @param {unknown} value */
function signedRequest(value) {
  const request = object(value);
  assert.deepEqual(Object.keys(request).sort(), [
    "configUrl",
    "member",
    "owner",
    "requestedAt",
    "role",
    "signature",
    "v",
  ]);
  assert.equal(request.v, 2);
  configUrl(request.configUrl);
  assert.equal(request.role, "ordinary");
  assert.notEqual(request.member, request.owner);
  assert.ok(Number.isFinite(Date.parse(text(request.requestedAt))));
  for (const key of [request.member, request.owner]) {
    assert.match(text(key), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(text(key), "base64url").length, 32);
  }
  const body = {
    v: 2,
    requestedAt: request.requestedAt,
    configUrl: request.configUrl,
    owner: request.owner,
    member: request.member,
    role: request.role,
  };
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: text(request.member) },
    format: "jwk",
  });
  assert.ok(
    verify(
      null,
      Buffer.from(JSON.stringify(["IPAB-REQUEST/2", body])),
      key,
      Buffer.from(text(request.signature), "base64url"),
    ),
    "invalid Request signature",
  );
  return request;
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function requested(actual) {
  const [result, raw] = lines(actual, 2);
  const request = signedRequest(raw);
  assert.equal(result.file, "/home/lab/request.json");
  assert.equal(result.member, request.member);
  assert.ok(text(result.ownerFingerprint).length > 20);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function approved(actual) {
  const [result, envelope] = lines(actual, 2);
  const request = signedRequest(envelope.request);
  assert.deepEqual(result, envelope.approval);
  assert.equal(result.configUrl, object(envelope.creation).configUrl);
  assert.equal(result.configUrl, request.configUrl);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function v7Root(actual) {
  const [result, envelope] = lines(actual, 2);
  assert.deepEqual(result, envelope.get);
  assert.equal(cid(result.cid), result.targetCid);
  assert.equal(result.directory, "/home/lab/initial-root");
  const inspect = object(envelope.inspect);
  assert.equal(inspect.kind, "content-bundle");
  assert.equal(inspect.schemaCid, swarmRootSchema.cid.toString());
  assert.deepEqual(inspect.type, swarmRootType);
  const state = object(envelope.state);
  assert.equal(state.v, 7);
  configUrl(state.configUrl);
  assert.equal(state.templatePath, "ipab/templates");
  assert.equal(state.registryPath, "ipab/registry");
  assert.equal(state.skillPath, "ipab/skills");
  assert.equal(Object.hasOwn(state, "names"), false);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {boolean} pivot
 */
function ready(actual, pivot) {
  const [status] = lines(actual, 1);
  assert.equal(status.v, 1);
  assert.ok(Array.isArray(status.swarms));
  assert.equal(status.swarms.length, 1);
  const swarm = object(status.swarms[0]);
  assert.equal(swarm.alias, "work");
  assert.equal(swarm.role, pivot ? "pivot" : "member");
  assert.equal(swarm.running, true);
  const rpc = object(swarm.receiptRpc);
  assert.equal(rpc.active, pivot);
  assert.equal(rpc.protocol, "/x/ipab-pivot/1.0.0");
  assert.ok(
    Number.isFinite(Date.parse(text(object(swarm.sync).lastSuccessAt))),
  );
  if (!pivot) {
    const peers = object(swarm.connections).peers;
    assert.ok(Array.isArray(peers) && peers.length > 0);
  }
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function pivotReady(actual) {
  ready(actual, true);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function memberReady(actual) {
  ready(actual, false);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function indexReady(actual) {
  const [envelope] = lines(actual, 1);
  pivotReady({ ...actual, stdout: JSON.stringify(envelope.status) + "\n" });
  const swarms = object(envelope.status).swarms;
  assert.ok(Array.isArray(swarms));
  assert.equal(
    object(object(swarms[0]).sync).headCid,
    cid(object(object(envelope.publish).status).root),
  );
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function contentCreated(actual) {
  succeeds(actual);
  assert.equal(actual.stdout, "content-created\n");
  assert.equal(actual.stderr, "");
}
/** @param {unknown} value */
async function buildResult(value) {
  const build = object(value);
  cid(build.cid);
  const expected = await encodeBundleCar(
    memoryTree(
      new Map([
        [".bundle.yaml", Buffer.from(JSON.stringify(manifest) + "\n")],
        [".bundle-type.yaml", Buffer.from(JSON.stringify(type) + "\n")],
        ["note.json", Buffer.from(content)],
      ]),
    ),
  );
  try {
    assert.equal(build.cid, expected.cid.toString());
  } finally {
    await expected.close();
  }
  assert.equal(build.kind, "content-bundle");
  assert.equal(build.schemaCid, (await encodeSchema(type)).cid.toString());
  return build;
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function built(actual) {
  const [value] = lines(actual, 1);
  await buildResult(value);
  assert.equal(value.output, "/home/lab/note.car");
}
/** @param {Record<string, unknown>} envelope */
async function publication(envelope) {
  const build = await buildResult(envelope.build);
  const published = object(envelope.publish);
  assert.equal(published.cid, build.cid);
  assert.equal(published.contentCid, build.cid);
  const head = cid(object(envelope.status).root);
  assert.notEqual(head, build.cid);
  return { build, published, head };
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function published(actual) {
  const [result, envelope] = lines(actual, 2);
  const checked = await publication(envelope);
  assert.deepEqual(result, checked.published);
  assert.match(actual.stderr, /Requesting Pivot-signed HEAD write receipt/);
  assert.match(actual.stderr, /Received HEAD write receipt from Pivot/);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function searched(actual) {
  const [envelope] = lines(actual, 1);
  const { build, head } = await publication(envelope);
  const search = object(envelope.search);
  const url = object(envelope.creation).configUrl;
  configUrl(url);
  assert.deepEqual(search.matches, [
    {
      swarm: url,
      alias: "work",
      name,
      reference: `ipab://${encodeURIComponent(text(url))}/${name}`,
      targetCid: build.cid,
      kind: "bundle",
      bundle: {
        title: manifest.title,
        description: manifest.description,
        schemaCid: build.schemaCid,
      },
    },
  ]);
  assert.ok(Array.isArray(search.swarms));
  assert.equal(search.swarms.length, 1);
  const swarm = object(search.swarms[0]);
  assert.equal(swarm.configUrl, url);
  assert.equal(swarm.headCid, head);
  assert.equal(swarm.root, head);
  assert.equal(swarm.total, 1);
  assert.equal(swarm.offset, 0);
  assert.equal(swarm.hasMore, false);
  assert.equal(swarm.nextOffset, null);
  assert.ok(Number.isFinite(Date.parse(text(swarm.indexedAt))));
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function downloaded(actual) {
  const [result, envelope] = lines(actual, 2);
  const { build } = await publication(envelope);
  const get = object(envelope.get);
  assert.deepEqual(result, get);
  assert.equal(get.cid, build.cid);
  assert.equal(get.targetCid, build.cid);
  assert.equal(get.directory, "/home/lab/received");
  const inspect = object(envelope.inspect);
  assert.equal(inspect.schemaCid, build.schemaCid);
  assert.deepEqual(inspect.type, type);
  assert.deepEqual(inspect.manifest, manifest);
  const rebuilt = await buildResult(envelope.rebuilt);
  assert.equal(rebuilt.cid, build.cid);
  assert.deepEqual(envelope.files, {
    ".bundle-type.yaml": JSON.stringify(type) + "\n",
    ".bundle.yaml": JSON.stringify(manifest) + "\n",
    "note.json": content,
  });
}
