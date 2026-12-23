import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

export async function invariants(observation, ctx) {
  // Post-stop verification: HOST_NOT_RUNNING, PID exit, and zero leaks
  assert.equal(
    observation.hostNotRunning,
    true,
    `Expected HOST_NOT_RUNNING after stop (exit=${String(observation.hostStatusExitCode)})`,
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

  const expectedNote = await readFile(
    path.join(ctx.workDir, "note-v2.txt"),
    "utf8",
  );
  const expectedGuideEntry = await readFile(
    path.join(ctx.workDir, "guide-bundle", "README.md"),
    "utf8",
  );
  const expectedGuideAsset = await readFile(
    path.join(ctx.workDir, "guide-bundle", "assets", "detail.txt"),
    "utf8",
  );

  // Final file state (collected pre-stop)
  assert.equal(pre.noteStatExitCode, 0, "note stat must succeed");
  assert.equal(pre.noteStat?.kind, "file");
  assert.equal(pre.noteCatExitCode, 0, "note cat must succeed");
  assert.equal(pre.noteContent, expectedNote);

  // Final bundle state (collected pre-stop)
  assert.equal(pre.guideStatExitCode, 0, "guide stat must succeed");
  assert.equal(pre.guideStat?.kind, "bundle");
  assert.equal(pre.guideStat?.isBundle, true);
  assert.equal(pre.guideStat?.manifest?.title, "Scenario Guide");
  assert.equal(pre.guideStat?.manifest?.entry, "README.md");
  assert.equal(pre.guideEntryExitCode, 0, "guide entry cat must succeed");
  assert.equal(pre.guideEntryContent, expectedGuideEntry);
  assert.equal(pre.guideAssetExitCode, 0, "guide asset cat must succeed");
  assert.equal(pre.guideAssetContent, expectedGuideAsset);
  assert.equal(pre.bundleInspectExitCode, 0, "bundle inspect must succeed");

  // No unexpected stray entries in the content tree
  assert.equal(pre.lsExitCode, 0, "root recursive ls must succeed");
  const entryPaths = pre.entries.map((e) => e.path);
  assert.ok(entryPaths.includes("notes/hello.txt"));
  assert.ok(entryPaths.includes("docs/guide"));

  const allowedPrefixes = ["notes", "docs"];
  for (const p of entryPaths) {
    const top = p.split("/")[0];
    assert.ok(
      allowedPrefixes.includes(top),
      `Unexpected stray entry in content tree: ${p}`,
    );
  }
}
