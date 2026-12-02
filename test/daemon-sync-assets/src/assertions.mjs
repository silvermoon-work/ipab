import assert from "node:assert/strict";
import { encodeSchema } from "@ipab/bundle/data";
import { appSchema } from "@ipab/cli/devtools";
import {
  fixtures,
  skillEntry,
  skillName,
  skillType,
  templateType,
} from "./fixtures.mjs";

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
export function installer(actual) {
  const value = result(actual);
  assert.equal(value.home, "/home/lab");
  assert.match(
    String(value.entry),
    /^\/workspace\/.*\/skills\/dist\/index\.mjs$/,
  );
  assert.equal(value.version, "1.9.1");
  assert.equal(value.code, 0, String(value.stderr));
  assert.equal(value.error, null);
  assert.match(String(value.stdout), /1\.9\.1/);
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {boolean} pivot */
function ready(actual, pivot) {
  const status = result(actual);
  assert.equal(status.v, 1);
  assert.ok(Array.isArray(status.swarms));
  assert.equal(status.swarms.length, 1);
  const swarm = object(status.swarms[0]);
  assert.equal(swarm.alias, "work");
  assert.equal(swarm.role, pivot ? "pivot" : "member");
  assert.equal(swarm.running, true);
  assert.equal(object(swarm.receiptRpc).active, pivot);
  assert.ok(
    Number.isFinite(Date.parse(String(object(swarm.sync).lastSuccessAt))),
  );
  return object(swarm.sync);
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
export function assetsReady(actual) {
  const sync = ready(actual, false);
  assert.equal(sync.status, "ok");
  for (const [key, count] of [
    ["templates", 5],
    ["registry", 1],
    ["skills", 2],
  ]) {
    const section = object(sync[String(key)]);
    assert.equal(section.status, "ok", String(section.error));
    assert.ok(Number(section.count) >= Number(count));
    assert.equal(section.error, null);
  }
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function published(actual) {
  const value = result(actual);
  const expected = await fixtures();
  for (const [key, cid] of [
    ["template", expected.template.cid],
    ["app", expected.app.cid],
    ["skill", expected.skill.cid],
  ]) {
    const publication = object(value[String(key)]);
    assert.equal(publication.cid, cid);
    assert.equal(publication.contentCid, cid);
    assert.notEqual(object(value.head).root, cid);
  }
  assert.match(String(object(value.head).root), /^bafybei[a-z2-7]{52}$/);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function retained(actual) {
  const value = result(actual);
  const expected = await fixtures();
  assetsReady({ ...actual, stdout: JSON.stringify(value.sync) });
  const swarms = object(value.sync).swarms;
  assert.ok(Array.isArray(swarms));
  assert.equal(object(object(swarms[0]).sync).headCid, object(value.head).root);
  for (const [key, cid, type] of [
    ["template", expected.template.cid, templateType],
    ["app", expected.app.cid, appSchema],
    ["skill", expected.skill.cid, skillType],
  ]) {
    const inspect = object(value[String(key)]);
    assert.equal(inspect.cid, cid);
    assert.equal(inspect.kind, "content-bundle");
    assert.equal(inspect.sourceKind, "cid");
    assert.equal(inspect.schemaCid, (await encodeSchema(type)).cid.toString());
    assert.deepEqual(inspect.type, type);
    assert.equal(object(inspect.validation).storage, "verified");
  }
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function rendered(actual) {
  succeeds(actual);
  const rows = actual.stdout.trimEnd().split("\n");
  assert.equal(rows.length, 2);
  const output = object(JSON.parse(String(rows[0])));
  const value = object(JSON.parse(String(rows[1])));
  assert.deepEqual(output, value.render);
  assert.equal(output.templateCid, (await fixtures()).template.cid);
  assert.equal(output.directory, "/home/lab/rendered");
  assert.equal(value.text, "synchronized|periodic\n");
  assert.equal(value.hookRan, false);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export async function installed(actual) {
  const value = result(actual);
  const expected = await fixtures();
  assert.equal(value.home, "/home/lab");
  const path = `/home/lab/.agents/skills/${skillName}`;
  assert.equal(value.path, path);
  assert.equal(value.entry, skillEntry);
  assert.equal(value.hook, "#!/bin/sh\ntouch /home/lab/skill-hook-ran\n");
  assert.equal(value.hookRan, false);
  assert.equal(value.templateHookRan, false);
  const ledger = object(value.ledger);
  assert.equal(ledger.v, 1);
  const installation = object(object(ledger.installations)[path]);
  assert.equal(installation.cid, expected.skill.cid);
  assert.equal(installation.identity, skillName);
  assert.equal(installation.name, `ipab/skills/${skillName}`);
  assert.equal(installation.path, path);
  assert.deepEqual(installation.agents, ["universal"]);
  assert.equal(installation.pending, undefined);
  assert.match(
    String(installation.swarm),
    /^https:\/\/variables\.test:8787\/v1\/[\w-]+\/[\w-]+$/,
  );
}
