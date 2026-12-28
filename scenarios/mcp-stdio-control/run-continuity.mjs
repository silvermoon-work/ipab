import assert from "node:assert/strict";

function parseUpdatedAt(value, label) {
  const timestamp = typeof value === "string" ? Date.parse(value) : NaN;
  assert.ok(
    Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value,
    `${label} updatedAt must be an ISO timestamp`,
  );
  return timestamp;
}

export function assertActiveRunContinuity(actual, initial, label) {
  assert.ok(actual, `${label} must have an activeRun`);
  assert.ok(initial, "Initial service must have an activeRun");
  const { updatedAt: initialUpdatedAt, ...initialRun } = initial;
  const { updatedAt, ...currentRun } = actual;

  assert.deepEqual(currentRun, initialRun, `${label} activeRun changed`);

  // Reconciliation can refresh the record without changing the running instance.
  const before = parseUpdatedAt(initialUpdatedAt, "Initial activeRun");
  const after = parseUpdatedAt(updatedAt, `${label} activeRun`);
  assert.ok(after >= before, `${label} activeRun updatedAt moved backwards`);
}
