import assert from "node:assert/strict";

const EXPECTED_NOTE_V1 = "Handoff v1: initial analysis ready";
const EXPECTED_NOTE_V2 = "Handoff v2: review complete and ready for merge";

export function invariants(observation) {
  // Zero residual host/kernel processes
  assert.equal(
    observation.hostNotRunning,
    true,
    `Expected HOST_NOT_RUNNING after stop (exit=${String(observation.hostStatusExitCode)})`,
  );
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
  assert.equal(
    observation.lockPidAlive,
    false,
    `Residual lock PID still alive: pid=${String(observation.lockPid)}`,
  );
  assert.deepEqual(
    observation.aliveKernelPids,
    [],
    `Residual kernel PIDs still alive: ${JSON.stringify(observation.aliveKernelPids)}`,
  );

  const pre = observation.preStop;
  assert.ok(
    pre,
    "Expected pre-stop business observation collected before Host stop",
  );

  // Persisted activity state (collected pre-stop)
  assert.equal(pre.listExitCode, 0, "session list must succeed");
  assert.ok(
    pre.activityId && pre.activity,
    "Expected at least one persisted activity for handoff collaboration",
  );
  assert.notEqual(
    pre.activity.processState,
    "running",
    `Expected activity process not to remain running, got: ${String(pre.activity.processState)}`,
  );
  assert.ok(
    pre.activity.lifecycle === "suspended" ||
      pre.activity.lifecycle === "stopped",
    `Expected suspended or stopped activity lifecycle, got: ${String(pre.activity.lifecycle)}`,
  );

  // Final Handoff Note state
  assert.equal(pre.noteGetExitCode, 0, "session note get must succeed");
  assert.ok(pre.note, "Observed note must be non-null");
  assert.ok(
    typeof pre.note.version === "number" && pre.note.version >= 2,
    `Expected final note version >= 2, got: ${String(pre.note.version)}`,
  );
  assert.equal(pre.note.text, EXPECTED_NOTE_V2);

  // Append-only Handoff Note history integrity
  assert.equal(pre.noteHistoryExitCode, 0, "session note history must succeed");
  const entries = pre.noteHistory?.entries ?? [];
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
  assert.equal(latest.version, pre.note.version);
  assert.equal(latest.text, pre.note.text);
}
