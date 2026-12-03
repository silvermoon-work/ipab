import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { encodeSchema } from "@ipab/bundle/data";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { swarmRootSchema, swarmRootType } from "@ipab/bundle/swarm-state";
import { content, manifest, name, type } from "./fixtures.mjs";

const EXPECTED_FILES = [".bundle-type.yaml", ".bundle.yaml", "note.json"];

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
 * Parse a sequence of concatenated JSON objects (single-line or pretty-printed).
 * @param {string} source
 * @param {number} count
 * @returns {Record<string, unknown>[]}
 */
function parseJsonObjects(source, count) {
  /** @type {Record<string, unknown>[]} */
  const items = [];
  let index = 0;
  while (index < source.length) {
    while (index < source.length && /\s/.test(source[index] ?? "")) index++;
    if (index >= source.length) break;
    assert.equal(source[index], "{", source);
    const start = index;
    let depth = 0;
    let inString = false;
    let escaped = false;
    while (index < source.length) {
      const ch = source[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          index++;
          break;
        }
      }
      index++;
    }
    assert.equal(depth, 0, source);
    items.push(object(JSON.parse(source.slice(start, index))));
  }
  assert.equal(items.length, count, source);
  return items;
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {number} count
 * @returns {Record<string, unknown>[]}
 */
function jsonStream(actual, count) {
  succeeds(actual);
  return parseJsonObjects(actual.stdout, count);
}
/**
 * @param {import("@ipab/testlab").AssertionContext} context
 * @param {string} id
 * @param {number} [count]
 * @returns {Record<string, unknown>[]}
 */
function priorJson(context, id, count = 1) {
  const prior = context.steps[id];
  assert.ok(prior, `missing prior step result: ${id}`);
  return jsonStream(prior, count);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function configured(actual) {
  const [pivot, interval] = jsonStream(actual, 2);
  assert.equal(pivot?.key, "swarm.pivot");
  assert.equal(typeof pivot?.value, "boolean");
  assert.equal(pivot?.source, "user");
  assert.equal(interval?.key, "swarm.syncInterval");
  assert.equal(interval?.value, 1);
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
  const [value] = jsonStream(actual, 1);
  assert.deepEqual(Object.keys(object(value)), ["configUrl"]);
  configUrl(value?.configUrl);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function registered(actual, context) {
  const [value] = jsonStream(actual, 1);
  const [creation] = priorJson(context, "create");
  configUrl(value?.configUrl);
  assert.equal(value?.configUrl, creation?.configUrl);
  assert.equal(value?.alias, "work");
  assert.equal(value?.savedCurrent, value?.configUrl);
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
  const [result, raw] = jsonStream(actual, 2);
  const request = signedRequest(raw);
  assert.equal(result?.file, "/home/lab/request.json");
  assert.equal(result?.member, request.member);
  assert.ok(text(result?.ownerFingerprint).length > 20);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function approved(actual, context) {
  const [approval] = jsonStream(actual, 1);
  const [creation] = priorJson(context, "create");
  const [, rawRequest] = priorJson(context, "request", 2);
  const request = signedRequest(rawRequest);
  assert.equal(approval?.configUrl, creation?.configUrl);
  assert.equal(approval?.configUrl, request.configUrl);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function v7Root(actual, context) {
  const [result, inspect, state] = jsonStream(actual, 3);
  const [creation] = priorJson(context, "create");
  assert.equal(cid(result?.cid), result?.targetCid);
  assert.equal(result?.directory, "/home/lab/initial-root");
  assert.equal(inspect?.kind, "content-bundle");
  assert.equal(inspect?.schemaCid, swarmRootSchema.cid.toString());
  assert.deepEqual(inspect?.type, swarmRootType);
  assert.equal(object(inspect?.manifest).entry, "entry.json");
  assert.equal(state?.v, 7);
  configUrl(state?.configUrl);
  assert.equal(state?.configUrl, creation?.configUrl);
  assert.equal(state?.templatePath, "ipab/templates");
  assert.equal(state?.registryPath, "ipab/registry");
  assert.equal(state?.skillPath, "ipab/skills");
  assert.equal(Object.hasOwn(object(state), "names"), false);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {boolean} pivot
 */
function ready(actual, pivot) {
  const [status] = jsonStream(actual, 1);
  configUrl(status?.configUrl);
  cid(status?.root);
  const networking = object(status?.networking);
  const daemon = object(networking.daemon);
  assert.equal(daemon.status, "current");
  assert.equal(daemon.error, null);
  assert.ok(Number.isFinite(Date.parse(text(daemon.updatedAt))));
  assert.ok(Number.isFinite(Date.parse(text(daemon.verifiedAt))));
  const pivots = networking.pivots;
  assert.ok(Array.isArray(pivots) && pivots.length === 1);
  const entry = object(pivots[0]);
  assert.equal(entry.pivot, true);
  assert.equal(entry.publicKey, status?.owner);
  if (pivot) {
    assert.equal(entry.localStatus, "self");
    assert.equal(object(entry.connection).status, "self");
  } else {
    assert.equal(entry.localStatus, "selected");
    assert.equal(entry.selected, true);
    assert.equal(object(entry.probe).result, "success");
    assert.equal(object(entry.connection).status, "direct");
    const connections = object(networking.connections);
    assert.equal(connections.freshness, "current");
    assert.equal(connections.error, null);
    assert.ok(Array.isArray(connections.peers) && connections.peers.length > 0);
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
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function indexReady(actual, context) {
  const [search] = jsonStream(actual, 1);
  const [publishedStatus] = priorJson(context, "published-status");
  const head = cid(publishedStatus?.root);
  assert.ok(Array.isArray(search?.swarms) && search.swarms.length === 1);
  const swarm = object(search.swarms[0]);
  configUrl(swarm.configUrl);
  assert.equal(swarm.headCid, head);
  assert.equal(swarm.root, head);
  assert.equal(swarm.total, 1);
  assert.ok(Number.isFinite(Date.parse(text(swarm.indexedAt))));
  assert.ok(Array.isArray(search?.matches) && search.matches.length === 1);
  assert.equal(object(search.matches[0]).name, name);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function contentCreated(actual) {
  succeeds(actual);
  assert.equal(actual.stderr, "");
  assert.deepEqual(actual.stdout.trimEnd().split("\n").sort(), EXPECTED_FILES);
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
  const [value] = jsonStream(actual, 1);
  await buildResult(value);
  assert.equal(value?.output, "/home/lab/note.car");
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export async function published(actual, context) {
  const [rawPublish] = jsonStream(actual, 1);
  const [rawBuild] = priorJson(context, "build-content");
  const build = await buildResult(rawBuild);
  const pub = object(rawPublish);
  assert.equal(pub.cid, build.cid);
  assert.equal(pub.contentCid, build.cid);
  assert.match(actual.stderr, /Requesting Pivot-signed HEAD write receipt/);
  assert.match(actual.stderr, /Received HEAD write receipt from Pivot/);
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function publishedHead(actual, context) {
  const [rawStatus] = jsonStream(actual, 1);
  const [rawBuild] = priorJson(context, "build-content");
  const head = cid(rawStatus?.root);
  assert.notEqual(head, cid(rawBuild?.cid));
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export async function searched(actual, context) {
  const [rawSearch] = jsonStream(actual, 1);
  const [rawBuild] = priorJson(context, "build-content");
  const [rawStatus] = priorJson(context, "published-status");
  const [rawCreation] = priorJson(context, "create");
  const build = await buildResult(rawBuild);
  const head = cid(rawStatus?.root);
  assert.notEqual(head, build.cid);
  const search = object(rawSearch);
  const url = object(rawCreation).configUrl;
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
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export function downloaded(actual, context) {
  const [get] = jsonStream(actual, 1);
  const [rawBuild] = priorJson(context, "build-content");
  const buildCid = cid(rawBuild?.cid);
  assert.equal(get?.cid, buildCid);
  assert.equal(get?.targetCid, buildCid);
  assert.equal(get?.directory, "/home/lab/received");
}
/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {import("@ipab/testlab").AssertionContext} context
 */
export async function verifiedBundle(actual, context) {
  const [inspect, rawRebuilt] = jsonStream(actual, 2);
  const [rawBuild] = priorJson(context, "build-content");
  const build = await buildResult(rawBuild);
  assert.equal(inspect?.schemaCid, build.schemaCid);
  assert.deepEqual(inspect?.type, type);
  assert.deepEqual(inspect?.manifest, manifest);
  const rebuilt = await buildResult(rawRebuilt);
  assert.equal(rebuilt.cid, build.cid);
}
