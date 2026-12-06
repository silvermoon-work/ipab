import assert from "node:assert/strict";

/**
 * @typedef {{
 *   step?: { client?: string };
 *   steps?: Readonly<Record<string, import("@ipab/testlab").CommandResult>>;
 * }} StepContext
 */

/** @param {import("@ipab/testlab").CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}

/**
 * @param {string} text
 * @param {string} marker
 * @returns {[string, string]}
 */
function splitOnce(text, marker) {
  const index = text.indexOf(marker);
  assert.notEqual(index, -1, `Missing section marker ${marker}`);
  return [text.slice(0, index), text.slice(index + marker.length)];
}

/** @param {string} text */
function parseJson(text) {
  return JSON.parse(text.trim());
}

/**
 * @param {StepContext | undefined} context
 * @param {string} stepId
 */
function stepJson(context, stepId) {
  const prior = context?.steps?.[stepId];
  assert.ok(prior, `Missing prior step output: ${stepId}`);
  return parseJson(prior.stdout);
}

/** @param {unknown} value */
function cid(value) {
  assert.equal(typeof value, "string");
  assert.match(/** @type {string} */ (value), /^b[a-z2-7]{20,}$/);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function networkShape(actual, context) {
  succeeds(actual);
  const client = context?.step?.client;
  assert.ok(client === "a" || client === "b" || client === "pivot");
  const [addrRaw, afterRoutes] = splitOnce(actual.stdout, "\n---ROUTES---\n");
  const [routesRaw, forwardingRaw] = splitOnce(
    afterRoutes,
    "\n---FORWARDING---\n",
  );
  const interfaces = parseJson(addrRaw).flatMap(
    /** @param {{ ifname?: string; addr_info?: Array<{ family?: string; scope?: string; local?: string }> }} entry */
    (entry) =>
      entry.ifname === "lo"
        ? []
        : (entry.addr_info ?? [])
            .filter(
              (address) =>
                address.family === "inet" &&
                address.scope !== "host" &&
                typeof address.local === "string",
            )
            .map((address) => address.local),
  );
  assert.equal(interfaces.length, client === "pivot" ? 3 : 2);
  assert.equal(new Set(interfaces).size, interfaces.length);
  const routes = parseJson(routesRaw);
  assert.ok(Array.isArray(routes));
  assert.equal(
    routes.some(
      /** @param {{ dst?: string }} route */ (route) => route.dst === "default",
    ),
    false,
  );
  const forwarding = forwardingRaw
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
  assert.deepEqual(forwarding, ["0", "0"]);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function isolated(actual, context) {
  succeeds(actual);
  const client = context?.step?.client;
  assert.ok(client === "a" || client === "b");
  const [pivotPing, remoteSection] = splitOnce(
    actual.stdout,
    "\n---ISOLATION---\n",
  );
  assert.match(pivotPing, /\b1 received\b/);
  assert.match(remoteSection, /^remote=\d+\.\d+\.\d+\.\d+$/m);
  assert.doesNotMatch(remoteSection, /\b1 received\b/);
  assert.match(
    remoteSection,
    /Network is unreachable|Host Unreachable|0 received|100% packet loss/i,
  );
  assert.match(remoteSection, /^isolated=true$/m);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function swarmCreated(actual) {
  succeeds(actual);
  const creation = parseJson(actual.stdout);
  assert.match(creation.configUrl, /^https:\/\/variables\.test:8787\/v1\//);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function gotCid(actual) {
  succeeds(actual);
  cid(parseJson(actual.stdout).cid);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function v7Entry(actual, context) {
  succeeds(actual);
  const creation = stepJson(context, "create-swarm");
  const entry = parseJson(actual.stdout);
  assert.equal(entry.v, 7);
  assert.equal(entry.configUrl, creation.configUrl);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function pivotReady(actual, context) {
  succeeds(actual);
  const creation = stepJson(context, "create-swarm");
  const status = parseJson(actual.stdout);
  assert.equal(status.configUrl, creation.configUrl);
  cid(status.root);
  assert.equal(status.networking.daemon.status, "current");
  assert.ok(status.networking.daemon.updatedAt);
  assert.equal(status.networking.daemon.error, null);
  assert.equal(status.networking.pivots.length, 1);
  assert.equal(status.networking.pivots[0].localStatus, "self");
  assert.equal(status.networking.pivots[0].publicKey, status.owner);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function signedRequest(actual, context) {
  succeeds(actual);
  const creation = stepJson(context, "create-swarm");
  const value = parseJson(actual.stdout);
  assert.equal(value.v, 2);
  assert.equal(value.role, "ordinary");
  assert.equal(typeof value.signature, "string");
  assert.ok(value.signature.length > 40);
  assert.notEqual(value.member, value.owner);
  assert.equal(value.configUrl, creation.configUrl);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function joined(actual, context) {
  succeeds(actual);
  const creation = stepJson(context, "create-swarm");
  const status = parseJson(actual.stdout);
  assert.equal(status.configUrl, creation.configUrl);
  assert.equal(status.networking.daemon.status, "current");
  assert.equal(status.networking.connections.freshness, "current");
  assert.ok(status.networking.connections.observedAt);
  assert.equal(status.networking.pivots.length, 1);
  assert.equal(status.networking.pivots[0].localStatus, "selected");
  assert.equal(status.networking.pivots[0].selected, true);
  assert.equal(status.networking.pivots[0].probe.result, "success");
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function published(actual, context) {
  succeeds(actual);
  const built = stepJson(context, "build-a");
  const publishedResult = parseJson(actual.stdout);
  cid(built.cid);
  cid(publishedResult.cid);
  assert.equal(Object.hasOwn(publishedResult, "contentCid"), false);
  assert.equal(publishedResult.cid, built.cid);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function receiptPublished(actual, context) {
  succeeds(actual);
  const status = parseJson(actual.stdout);
  const request = stepJson(context, "request-a");
  assert.equal(status.lastWriter.subject, status.owner);
  assert.notEqual(request.member, status.owner);
  assert.notEqual(status.lastWriter.subject, request.member);
  cid(status.root);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function pivotStatusAfter(actual, context) {
  succeeds(actual);
  const status = parseJson(actual.stdout);
  const publishedStatus = stepJson(context, "status-after-publish-a");
  cid(status.root);
  assert.equal(status.root, publishedStatus.root);
  assert.equal(status.configUrl, publishedStatus.configUrl);
  assert.equal(status.networking.pivots.length, 1);
  assert.equal(status.networking.pivots[0].localStatus, "self");
  assert.equal(status.lastWriter.subject, status.owner);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function memberStatusAfter(actual, context) {
  succeeds(actual);
  const status = parseJson(actual.stdout);
  const publishedStatus = stepJson(context, "status-after-publish-a");
  cid(status.root);
  assert.equal(status.root, publishedStatus.root);
  assert.equal(status.configUrl, publishedStatus.configUrl);
  assert.equal(status.networking.daemon.status, "current");
  assert.equal(status.networking.pivots.length, 1);
  assert.equal(status.networking.pivots[0].localStatus, "selected");
  assert.equal(status.networking.pivots[0].selected, true);
}

/**
 * @param {{
 *   matches: Array<{ name: string; kind: string; targetCid: string; bundle: { title: string } }>;
 *   swarms: Array<{ headCid: string; configUrl: string; total: number }>;
 * }} search
 * @param {{ root: string; configUrl: string }} status
 */
function verifySearchMatch(search, status) {
  assert.equal(search.matches.length, 1);
  assert.equal(search.swarms.length, 1);
  const match = search.matches[0];
  const swarm = search.swarms[0];
  assert.ok(match);
  assert.ok(swarm);
  assert.equal(match.name, "notes/overlap");
  assert.equal(match.kind, "bundle");
  assert.equal(match.bundle.title, "Overlap bridge evidence");
  cid(match.targetCid);
  cid(swarm.headCid);
  assert.equal(swarm.headCid, status.root);
  assert.equal(swarm.configUrl, status.configUrl);
  assert.equal(swarm.total, 1);
  return match;
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function searched(actual, context) {
  succeeds(actual);
  const client = context?.step?.client;
  assert.ok(client === "pivot" || client === "b");
  const statusStep =
    client === "pivot" ? "pivot-status-after" : "status-b-after";
  const search = parseJson(actual.stdout);
  const status = stepJson(context, statusStep);
  const built = stepJson(context, "build-a");
  const match = verifySearchMatch(search, status);
  assert.equal(match.targetCid, built.cid);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function matchesBuiltCid(actual, context) {
  succeeds(actual);
  const received = parseJson(actual.stdout);
  const built = stepJson(context, "build-a");
  cid(received.cid);
  assert.equal(received.cid, built.cid);
}

/**
 * @param {import("@ipab/testlab").CommandResult} actual
 * @param {StepContext} [context]
 */
export function rebuiltMatchesBuiltCid(actual, context) {
  succeeds(actual);
  const rebuilt = parseJson(actual.stdout);
  const built = stepJson(context, "build-a");
  const received = stepJson(context, "get-b");
  const search = stepJson(context, "remote-search-b");
  cid(rebuilt.cid);
  assert.equal(rebuilt.imported, false);
  assert.equal(rebuilt.cid, built.cid);
  assert.equal(rebuilt.cid, received.cid);
  assert.equal(rebuilt.cid, search.matches[0].targetCid);
}
