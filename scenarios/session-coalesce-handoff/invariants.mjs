import assert from "node:assert/strict";

const EXPECTED_NOTE_V1 = "Handoff v1: initial analysis ready";
const EXPECTED_NOTE_V2 = "Handoff v2: review complete and ready for merge";

export function invariants(observation) {
  // Zero residual host/kernel processes
  assert.equal(
    observation.hostStopped,
    true,
    `Expected L1 host to be cleanly stopped (exit=${String(observation.hostStatusExitCode)})`,
  );
  assert.equal(
    observation.hostPidAlive,
    false,
    `Residual L1 host process still alive: pid=${String(observation.hostPid)}`,
  );
  assert.equal(
    observation.kernelPidAlive,
    false,
    `Residual ipab-kernel process still alive: pid=${String(observation.kernelPid)}`,
  );

  // Persisted activity state
  assert.equal(observation.listExitCode, 0, "session list must succeed");
  assert.ok(
    observation.activityId && observation.activity,
    "Expected at least one persisted activity for handoff collaboration",
  );
  assert.notEqual(
    observation.activity.processState,
    "running",
    `Expected activity process not to remain running, got: ${String(observation.activity.processState)}`,
  );
  assert.ok(
    observation.activity.lifecycle === "suspended" ||
      observation.activity.lifecycle === "stopped",
    `Expected suspended or stopped activity lifecycle, got: ${String(observation.activity.lifecycle)}`,
  );

  // Final Handoff Note state
  assert.equal(observation.noteGetExitCode, 0, "session note get must succeed");
  assert.ok(observation.note, "Observed note must be non-null");
  assert.ok(
    typeof observation.note.version === "number" &&
      observation.note.version >= 2,
    `Expected final note version >= 2, got: ${String(observation.note.version)}`,
  );
  assert.equal(observation.note.text, EXPECTED_NOTE_V2);

  // Append-only Handoff Note history integrity
  assert.equal(
    observation.noteHistoryExitCode,
    0,
    "session note history must succeed",
  );
  const entries = observation.noteHistory?.entries ?? [];
  assert.ok(
    entries.length >= 2,
    `Expected at least 2 append-only history entries, got ${String(entries.length)}`,
  );

  // Versions must be strictly increasing
  for (let i = 1; i < entries.length; i += 1) {
    assert.ok(
      entries[i].version > entries[i - 1].version,
      `History versions must be strictly increasing: ${JSON.stringify(entries)}`,
    );
  }

  const v1Index = entries.findIndex((e) => e.text === EXPECTED_NOTE_V1);
  const v2Index = entries.findIndex((e) => e.text === EXPECTED_NOTE_V2);
  assert.ok(v1Index >= 0, "History must preserve v1 handoff note text");
  assert.ok(v2Index > v1Index, "History must record v2 after v1");

  const latest = entries[entries.length - 1];
  assert.equal(latest.version, observation.note.version);
  assert.equal(latest.text, observation.note.text);
}
