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

  // Published first Bundle persisted and readable
  assert.equal(observation.statExitCode, 0, "welcome bundle stat must succeed");
  assert.equal(observation.stat?.kind, "bundle");
  assert.equal(observation.stat?.isBundle, true);
  assert.equal(observation.stat?.manifest?.title, "First Onboarding Bundle");
  assert.equal(observation.stat?.manifest?.entry, "README.md");

  assert.equal(
    observation.catExitCode,
    0,
    "welcome bundle entry cat must succeed",
  );
  assert.equal(observation.entryContent, expectedReadme);

  assert.equal(
    observation.inspectExitCode,
    0,
    "welcome bundle inspect must succeed",
  );

  // No unexpected stray entries in content tree
  assert.equal(observation.lsExitCode, 0, "root recursive ls must succeed");
  const entryPaths = observation.entries.map((entry) => entry.path);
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
