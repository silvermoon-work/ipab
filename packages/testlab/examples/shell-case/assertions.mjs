import assert from "node:assert/strict";

export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}
export function retained(actual) {
  succeeds(actual);
  assert.equal(actual.stdout, "原生 shell value\n/home/lab/case");
}
export function independent(actual) {
  succeeds(actual);
  assert.equal(actual.stdout, "unset:/home/lab");
}
export function received(actual) {
  succeeds(actual);
  assert.equal(actual.stdout, "原生 shell value");
}
export function nonzero(actual) {
  assert.equal(actual.exitCode, 1);
  assert.equal(actual.stderr, "diagnostic");
}
