import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

export async function invariants(observation, ctx) {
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

  // Final file state
  assert.equal(observation.noteStatExitCode, 0, "note stat must succeed");
  assert.equal(observation.noteStat?.kind, "file");
  assert.equal(observation.noteCatExitCode, 0, "note cat must succeed");
  assert.equal(observation.noteContent, expectedNote);

  // Final bundle state
  assert.equal(observation.guideStatExitCode, 0, "guide stat must succeed");
  assert.equal(observation.guideStat?.kind, "bundle");
  assert.equal(observation.guideStat?.isBundle, true);
  assert.equal(observation.guideStat?.manifest?.title, "Scenario Guide");
  assert.equal(observation.guideStat?.manifest?.entry, "README.md");
  assert.equal(
    observation.guideEntryExitCode,
    0,
    "guide entry cat must succeed",
  );
  assert.equal(observation.guideEntryContent, expectedGuideEntry);
  assert.equal(
    observation.guideAssetExitCode,
    0,
    "guide asset cat must succeed",
  );
  assert.equal(observation.guideAssetContent, expectedGuideAsset);
  assert.equal(
    observation.bundleInspectExitCode,
    0,
    "bundle inspect must succeed",
  );

  // No unexpected stray entries in the content tree
  assert.equal(observation.lsExitCode, 0, "root recursive ls must succeed");
  const entryPaths = observation.entries.map((e) => e.path);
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
