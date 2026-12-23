import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

export async function invariants(observation, ctx) {
  const expectedReadme = await readFile(
    path.join(ctx.workDir, "welcome-bundle", "README.md"),
    "utf8",
  );

  // Clean shutdown & zero residual processes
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

  // Published first Bundle persisted and readable (collected pre-stop)
  assert.equal(pre.statExitCode, 0, "welcome bundle stat must succeed");
  assert.equal(pre.stat?.kind, "bundle");
  assert.equal(pre.stat?.isBundle, true);
  assert.equal(pre.stat?.manifest?.title, "First Onboarding Bundle");
  assert.equal(pre.stat?.manifest?.entry, "README.md");

  assert.equal(pre.catExitCode, 0, "welcome bundle entry cat must succeed");
  assert.equal(pre.entryContent, expectedReadme);

  assert.equal(pre.inspectExitCode, 0, "welcome bundle inspect must succeed");

  // No unexpected stray entries in content tree
  assert.equal(pre.lsExitCode, 0, "root recursive ls must succeed");
  const entryPaths = pre.entries.map((entry) => entry.path);
  assert.ok(
    entryPaths.includes("onboarding/welcome"),
    `Expected onboarding/welcome in tree, got: ${entryPaths.join(", ")}`,
  );
  for (const p of entryPaths) {
    const top = p.split("/")[0];
    assert.equal(
      top,
      "onboarding",
      `Unexpected stray entry outside /onboarding: ${p}`,
    );
  }
}
