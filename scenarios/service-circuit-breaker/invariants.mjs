import assert from "node:assert/strict";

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

  // Service fully removed with zero residual registry entries
  assert.equal(observation.serviceListExitCode, 0, "service list must succeed");
  assert.deepEqual(
    observation.services,
    [],
    `Expected zero registered services after removal, got: ${JSON.stringify(observation.services)}`,
  );
  assert.notEqual(
    observation.serviceInspectExitCode,
    0,
    "service inspect on removed service must fail",
  );
  assert.match(
    observation.serviceInspectOutput,
    /SERVICE_NOT_FOUND|not found/i,
    `Expected SERVICE_NOT_FOUND on removed service, got: ${observation.serviceInspectOutput}`,
  );
}
