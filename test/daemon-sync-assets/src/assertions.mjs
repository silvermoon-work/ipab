import assert from "node:assert/strict";

const skillName = "daemon-sync-proof";
const skillEntry = `---
name: ${skillName}
description:
  Proves isolated daemon synchronization without running downloaded hooks.
---

This inert Skill is a test fixture. Never execute scripts/hook.sh.
`;
const bundleCid = /^bafybei[a-z2-7]{52}$/;
const schemaCid = /^bafyrei[a-z2-7]{52}$/;
const swarmUrl = /^https:\/\/variables\.test:8787\/v1\/[\w-]+\/[\w-]+$/;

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
/** @param {import("@ipab/testlab").CommandResult} actual @param {number} count */
function jsonLines(actual, count) {
  succeeds(actual);
  const lines = actual.stdout.trimEnd().split("\n");
  assert.equal(lines.length, count);
  return lines.map((line) => object(JSON.parse(line)));
}
/** @param {import("@ipab/testlab").AssertionContext} context @param {string} id */
function stepResult(context, id) {
  const prior = context.steps[id];
  assert.ok(prior, `Missing prior step: ${id}`);
  return result(prior);
}
/** @param {import("@ipab/testlab").AssertionContext} context @param {string} id @param {number} count */
function stepJsonLines(context, id, count) {
  const prior = context.steps[id];
  assert.ok(prior, `Missing prior step: ${id}`);
  return jsonLines(prior, count);
}
/** @param {import("@ipab/testlab").AssertionContext} context */
function builtFixtures(context) {
  const template = stepResult(context, "build-template");
  const [rawSchema, rawApp] = stepJsonLines(context, "build-app", 2);
  const schema = object(rawSchema);
  const app = object(rawApp);
  const skill = stepResult(context, "build-skill");
  return {
    template: {
      cid: String(template.cid),
      schemaCid: String(template.schemaCid),
    },
    schema: { cid: String(schema.cid) },
    app: { cid: String(app.cid), schemaCid: String(app.schemaCid) },
    skill: { cid: String(skill.cid), schemaCid: String(skill.schemaCid) },
  };
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function created(actual) {
  const value = result(actual);
  assert.deepEqual(Object.keys(value), ["configUrl"]);
  assert.match(String(value.configUrl), swarmUrl);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function installer(actual) {
  succeeds(actual);
  const lines = actual.stdout.trimEnd().split("\n");
  assert.ok(lines.length >= 3);
  assert.equal(lines[0], "HOME=/home/lab");
  assert.match(
    String(lines[1]),
    /^ENTRY=\/workspace\/.*\/skills\/dist\/index\.mjs$/,
  );
  assert.match(lines.slice(2).join("\n"), /1\.9\.1/);
}
/** @param {Record<string, unknown>} status */
function readyStatus(status) {
  assert.match(String(status.configUrl), swarmUrl);
  assert.match(String(status.root), bundleCid);
  const networking = object(status.networking);
  const daemon = object(networking.daemon);
  assert.equal(daemon.status, "current");
  assert.equal(daemon.error, null);
  const pivots = networking.pivots;
  assert.ok(Array.isArray(pivots));
  assert.ok(
    pivots.some((entry) => {
      const pivot = object(entry);
      return pivot.pivot === true && object(pivot.connection).status === "self";
    }),
  );
  return status;
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function pivotReady(actual) {
  readyStatus(result(actual));
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function builtBundle(actual) {
  const value = result(actual);
  assert.equal(value.kind, "content-bundle");
  assert.match(String(value.cid), bundleCid);
  assert.match(String(value.schemaCid), schemaCid);
}
/** @param {import("@ipab/testlab").CommandResult} actual */
export function builtApp(actual) {
  const [rawSchema, rawApp] = jsonLines(actual, 2);
  const schema = object(rawSchema);
  const app = object(rawApp);
  assert.equal(schema.kind, "bundle-schema");
  assert.match(String(schema.cid), schemaCid);
  assert.equal(app.kind, "content-bundle");
  assert.match(String(app.cid), bundleCid);
  assert.match(String(app.schemaCid), schemaCid);
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {import("@ipab/testlab").AssertionContext} context */
export function published(actual, context) {
  const [template, app, skill, registration, rawHead] = jsonLines(actual, 5);
  assert.ok(registration);
  const head = object(rawHead);
  const built = builtFixtures(context);
  for (const [publication, cid] of [
    [template, built.template.cid],
    [app, built.app.cid],
    [skill, built.skill.cid],
  ]) {
    const item = object(publication);
    assert.equal(item.cid, cid);
    assert.equal(Object.hasOwn(item, "contentCid"), false);
    assert.notEqual(head.root, cid);
  }
  assert.match(String(head.root), bundleCid);
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {import("@ipab/testlab").AssertionContext} context */
export function syncedStatus(actual, context) {
  const base = readyStatus(stepResult(context, "baseline"));
  const synced = readyStatus(result(actual));
  const publishedHead = object(stepJsonLines(context, "publish", 5)[4]);
  assert.notEqual(synced.root, base.root);
  assert.equal(synced.root, publishedHead.root);
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {import("@ipab/testlab").AssertionContext} context */
export function syncedTemplates(actual, context) {
  const built = builtFixtures(context);
  const items = result(actual).items;
  assert.ok(Array.isArray(items));
  assert.ok(items.length >= 5);
  assert.ok(
    items.some((item) => {
      const entry = object(item);
      return (
        entry.selector === "sync-proof" &&
        entry.templateCid === built.template.cid
      );
    }),
  );
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {import("@ipab/testlab").AssertionContext} context */
export function syncedRegistry(actual, context) {
  const built = builtFixtures(context);
  const swarms = result(actual).swarms;
  assert.ok(Array.isArray(swarms));
  assert.equal(swarms.length, 1);
  const items = object(swarms[0]).items;
  assert.ok(Array.isArray(items));
  assert.ok(
    items.some((item) => {
      const association = object(item);
      return (
        association.schemaCid === built.schema.cid &&
        association.appCid === built.app.cid
      );
    }),
  );
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {import("@ipab/testlab").AssertionContext} context */
export function syncedSkills(actual, context) {
  const built = builtFixtures(context);
  const value = result(actual);
  assert.equal(value.ok, true);
  assert.ok(Array.isArray(value.items));
  assert.ok(value.items.length >= 2);
  assert.ok(Array.isArray(value.typeSkills));
  assert.ok(
    value.items.some((item) => {
      const skill = object(item);
      return (
        skill.name === `ipab/skills/global/${skillName}` &&
        skill.cid === built.skill.cid &&
        skill.identity === skillName &&
        skill.status === "current"
      );
    }),
  );
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {import("@ipab/testlab").AssertionContext} context */
export function retained(actual, context) {
  const [gc, template, app, skill, rawHead] = jsonLines(actual, 5);
  assert.ok(gc);
  const head = object(rawHead);
  const synced = readyStatus(stepResult(context, "sync-status"));
  assert.equal(synced.root, head.root);
  const built = builtFixtures(context);
  /** @type {Array<[unknown, { cid: string; schemaCid: string }]>} */
  const checks = [
    [template, built.template],
    [app, built.app],
    [skill, built.skill],
  ];
  for (const [inspect, expected] of checks) {
    const item = object(inspect);
    assert.equal(item.cid, expected.cid);
    assert.equal(item.kind, "content-bundle");
    assert.equal(item.sourceKind, "cid");
    assert.equal(item.schemaCid, expected.schemaCid);
    assert.equal(object(item.validation).storage, "verified");
  }
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {import("@ipab/testlab").AssertionContext} context */
export function rendered(actual, context) {
  succeeds(actual);
  const newline = actual.stdout.indexOf("\n");
  assert.ok(newline > 0);
  const output = object(JSON.parse(actual.stdout.slice(0, newline)));
  const text = actual.stdout.slice(newline + 1);
  assert.equal(output.templateCid, builtFixtures(context).template.cid);
  assert.equal(output.directory, "/home/lab/rendered");
  assert.equal(text, "synchronized|periodic\n");
}
/** @param {import("@ipab/testlab").CommandResult} actual @param {import("@ipab/testlab").AssertionContext} context */
export function installed(actual, context) {
  succeeds(actual);
  const ledgerMarker = "=== LEDGER ===\n";
  const skillMarker = "\n=== SKILL ===\n";
  const hookMarker = "=== HOOK ===\n";
  const ledgerIndex = actual.stdout.indexOf(ledgerMarker);
  const skillIndex = actual.stdout.indexOf(skillMarker, ledgerIndex);
  const hookIndex = actual.stdout.indexOf(hookMarker, skillIndex);
  assert.ok(
    ledgerIndex > 0 && skillIndex > ledgerIndex && hookIndex > skillIndex,
  );
  assert.equal(actual.stdout.slice(0, ledgerIndex), "HOME=/home/lab\n");
  const ledger = object(
    JSON.parse(
      actual.stdout.slice(ledgerIndex + ledgerMarker.length, skillIndex).trim(),
    ),
  );
  const entry = actual.stdout.slice(skillIndex + skillMarker.length, hookIndex);
  const hook = actual.stdout.slice(hookIndex + hookMarker.length);
  const built = builtFixtures(context);
  const path = `/home/lab/.agents/skills/${skillName}`;
  assert.equal(entry, skillEntry);
  assert.equal(hook, "#!/bin/sh\ntouch /home/lab/skill-hook-ran\n");
  assert.equal(ledger.v, 1);
  const installation = object(object(ledger.installations)[path]);
  assert.equal(installation.cid, built.skill.cid);
  assert.equal(installation.identity, skillName);
  assert.equal(installation.name, `ipab/skills/global/${skillName}`);
  assert.equal(installation.path, path);
  assert.deepEqual(installation.agents, ["universal"]);
  assert.equal(installation.pending, undefined);
  assert.match(String(installation.swarm), swarmUrl);
}
