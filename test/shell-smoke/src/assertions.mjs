import assert from "node:assert/strict";

/** @param {import("@ipab/testlab").CommandResult} actual */
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}

/** @param {import("@ipab/testlab").CommandResult} actual */
export function retained(actual) {
  succeeds(actual);
  assert.equal(actual.stdout, "IPAB shell smoke\n/home/lab");
  assert.equal(actual.stderr, "");
}
