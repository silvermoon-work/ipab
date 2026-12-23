import assert from "node:assert/strict";

export function invariants(observation) {
  assert.equal(
    observation.postStop?.hostStatusExitCode !== 0,
    true,
    "Post-stop host status must fail with HOST_NOT_RUNNING",
  );
  assert.equal(
    observation.postStop?.hostNotRunning,
    true,
    "Post-stop host status must report HOST_NOT_RUNNING",
  );
  assert.equal(
    observation.postStop?.hostStopped,
    true,
    "Post-stop observation must confirm Host is completely stopped with zero leaks",
  );
  assert.equal(
    observation.postStop?.hostPidAlive,
    false,
    `Expected Host PID ${String(observation.postStop?.hostPid)} to have exited`,
  );
  assert.equal(
    observation.postStop?.kernelPidAlive,
    false,
    `Expected Kernel PID ${String(observation.postStop?.kernelPid)} to have exited`,
  );
  assert.equal(
    observation.postStop?.lockFilePresent,
    false,
    "Post-stop l1-host.lock must not remain leaked",
  );
  assert.equal(
    observation.postStop?.lockPidAlive,
    false,
    "Post-stop lock PID must not remain alive",
  );
  assert.deepEqual(
    observation.postStop?.aliveKernelPids,
    [],
    "Post-stop aliveKernelPids must be empty",
  );
  assert.equal(
    observation.mcpPidAlive,
    false,
    `Expected zero residual MCP process, but pid ${String(observation.mcpPid)} is still alive`,
  );

  const preStop = observation.preStop;
  assert.ok(
    preStop,
    "Pre-stop online observation must be recorded before stopping Host",
  );
  assert.equal(
    preStop.seedStatExitCode,
    0,
    "Seeded file /mcp-seed/hello.txt must remain readable before Host stop",
  );
  assert.equal(preStop.seedStat?.kind, "file");

  assert.equal(preStop.trustedContinuity?.sameHostPid, true);
  assert.equal(preStop.trustedContinuity?.sameWorkbenchRunId, true);
  assert.equal(preStop.trustedContinuity?.sameKernelPid, true);
  assert.equal(preStop.trustedContinuity?.serviceStillRunning, true);
  assert.equal(preStop.trustedContinuity?.serviceActiveRunUnchanged, true);
  assert.equal(preStop.trustedContinuity?.launchCountUnchanged, true);

  assert.equal(
    preStop.stoppedEnabledServiceColdZeroWrite?.coldHostStatusFailed,
    true,
  );
  assert.equal(
    preStop.stoppedEnabledServiceColdZeroWrite?.coldServiceListFailed,
    true,
  );
  assert.equal(
    preStop.stoppedEnabledServiceColdZeroWrite?.coldMcpOfflineCleanEof,
    true,
  );
  assert.equal(
    preStop.stoppedEnabledServiceColdZeroWrite?.filesIdentical,
    true,
  );
  assert.equal(
    preStop.stoppedEnabledServiceColdZeroWrite?.zeroReconciliation,
    true,
  );
}
