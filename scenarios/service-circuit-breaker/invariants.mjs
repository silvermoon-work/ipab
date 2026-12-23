import assert from "node:assert/strict";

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

  // Service fully removed with zero residual registry entries (collected pre-stop)
  assert.equal(pre.serviceListExitCode, 0, "service list must succeed");
  assert.deepEqual(
    pre.services,
    [],
    `Expected zero registered services after removal, got: ${JSON.stringify(pre.services)}`,
  );
  assert.notEqual(
    pre.serviceInspectExitCode,
    0,
    "service inspect on removed service must fail",
  );
  assert.match(
    pre.serviceInspectOutput,
    /SERVICE_NOT_FOUND|not found/i,
    `Expected SERVICE_NOT_FOUND on removed service, got: ${pre.serviceInspectOutput}`,
  );
}
