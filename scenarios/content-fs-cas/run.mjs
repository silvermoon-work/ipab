import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseJsonStdout } from "../harness/env-isolation.mjs";
import { startHostRun, stopHostRun } from "../harness/host-lifecycle.mjs";

const WRONG_CID = "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";

function assertConflictOutput(result, label) {
  assert.notEqual(
    result.exitCode,
    0,
    `${label}: expected non-zero exit code on CAS conflict`,
  );
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.match(
    combined,
    /CONFLICT|conflict|already exists|expected/i,
    `${label}: expected CONFLICT semantics in output, got: ${combined}`,
  );
}

export async function run(ctx) {
  const noteV1Path = path.join(ctx.workDir, "note-v1.txt");
  const noteV2Path = path.join(ctx.workDir, "note-v2.txt");
  const bundleDir = path.join(ctx.workDir, "guide-bundle");
  const noteV1Content = await readFile(noteV1Path, "utf8");
  const guideReadme = await readFile(path.join(bundleDir, "README.md"), "utf8");
  const guideAsset = await readFile(
    path.join(bundleDir, "assets", "detail.txt"),
    "utf8",
  );

  // 0. Explicitly start the local L1 Host (no implicit cold auto-start)
  const { child: hostChild } = await startHostRun(ctx);
  try {
    // 1. Single file: fs set
    const setV1Res = await ctx.execIpab([
      "fs",
      "set",
      "/notes/hello.txt",
      noteV1Path,
      "--json",
    ]);
    assert.equal(
      setV1Res.exitCode,
      0,
      `fs set v1 failed: ${setV1Res.stderr || setV1Res.stdout}`,
    );
    const setV1 = parseJsonStdout(setV1Res, "fs set v1");
    assert.equal(setV1.path, "/notes/hello.txt");
    assert.match(setV1.cid, /^bafy/);

    // 2. Content Bundle: fs set
    const setBundleRes = await ctx.execIpab([
      "fs",
      "set",
      "/docs/guide",
      bundleDir,
      "--json",
    ]);
    assert.equal(
      setBundleRes.exitCode,
      0,
      `fs set bundle failed: ${setBundleRes.stderr || setBundleRes.stdout}`,
    );
    const setBundle = parseJsonStdout(setBundleRes, "fs set bundle");
    assert.equal(setBundle.path, "/docs/guide");
    assert.match(setBundle.cid, /^bafy/);

    // 3. fs ls / --recursive --json
    const lsRes = await ctx.execIpab([
      "fs",
      "ls",
      "/",
      "--recursive",
      "--json",
    ]);
    assert.equal(lsRes.exitCode, 0, `fs ls failed: ${lsRes.stderr}`);
    const lsJson = parseJsonStdout(lsRes, "fs ls");
    const paths = lsJson.entries.map((entry) => entry.path);
    assert.ok(
      paths.includes("notes/hello.txt"),
      "notes/hello.txt missing in ls",
    );
    assert.ok(paths.includes("docs/guide"), "docs/guide missing in ls");

    // 4. fs stat on file and bundle
    const statFileRes = await ctx.execIpab([
      "fs",
      "stat",
      "/notes/hello.txt",
      "--json",
    ]);
    assert.equal(
      statFileRes.exitCode,
      0,
      `fs stat file failed: ${statFileRes.stderr}`,
    );
    const statFile = parseJsonStdout(statFileRes, "fs stat file");
    assert.equal(statFile.kind, "file");
    assert.equal(statFile.cid, setV1.cid);

    const statBundleRes = await ctx.execIpab([
      "fs",
      "stat",
      "/docs/guide",
      "--json",
    ]);
    assert.equal(
      statBundleRes.exitCode,
      0,
      `fs stat bundle failed: ${statBundleRes.stderr}`,
    );
    const statBundle = parseJsonStdout(statBundleRes, "fs stat bundle");
    assert.equal(statBundle.kind, "bundle");
    assert.equal(statBundle.isBundle, true);
    assert.equal(statBundle.cid, setBundle.cid);

    // 5. fs cat on file and bundle --entry
    const catFileRes = await ctx.execIpab(["fs", "cat", "/notes/hello.txt"]);
    assert.equal(
      catFileRes.exitCode,
      0,
      `fs cat file failed: ${catFileRes.stderr}`,
    );
    assert.equal(catFileRes.stdout, noteV1Content);

    const catEntryRes = await ctx.execIpab([
      "fs",
      "cat",
      "/docs/guide",
      "--entry",
    ]);
    assert.equal(
      catEntryRes.exitCode,
      0,
      `fs cat --entry failed: ${catEntryRes.stderr}`,
    );
    assert.equal(catEntryRes.stdout, guideReadme);

    // 6. fs get on file and bundle
    const downloadedFile = path.join(ctx.workDir, "downloaded-note.txt");
    const getFileRes = await ctx.execIpab([
      "fs",
      "get",
      "/notes/hello.txt",
      "-o",
      downloadedFile,
      "--json",
    ]);
    assert.equal(
      getFileRes.exitCode,
      0,
      `fs get file failed: ${getFileRes.stderr}`,
    );
    assert.equal(await readFile(downloadedFile, "utf8"), noteV1Content);

    const downloadedBundle = path.join(ctx.workDir, "downloaded-guide");
    const getBundleRes = await ctx.execIpab([
      "fs",
      "get",
      "/docs/guide",
      "-o",
      downloadedBundle,
      "--json",
    ]);
    assert.equal(
      getBundleRes.exitCode,
      0,
      `fs get bundle failed: ${getBundleRes.stderr}`,
    );
    assert.equal(
      await readFile(path.join(downloadedBundle, "README.md"), "utf8"),
      guideReadme,
    );
    assert.equal(
      await readFile(
        path.join(downloadedBundle, "assets", "detail.txt"),
        "utf8",
      ),
      guideAsset,
    );

    // 7. Process/CAS conflict assertions: duplicate write without --replace/--expect
    const dupRes = await ctx.execIpab([
      "fs",
      "set",
      "/notes/hello.txt",
      noteV2Path,
      "--json",
    ]);
    assertConflictOutput(dupRes, "duplicate fs set without --replace/--expect");

    // 8. Process/CAS conflict assertions: wrong --expect CID
    const wrongExpectRes = await ctx.execIpab([
      "fs",
      "set",
      "/notes/hello.txt",
      noteV2Path,
      "--expect",
      WRONG_CID,
      "--json",
    ]);
    assertConflictOutput(wrongExpectRes, "fs set with wrong --expect CID");

    // 9. Valid CAS update with matching --expect CID
    const updateRes = await ctx.execIpab([
      "fs",
      "set",
      "/notes/hello.txt",
      noteV2Path,
      "--expect",
      setV1.cid,
      "--json",
    ]);
    assert.equal(
      updateRes.exitCode,
      0,
      `CAS update failed: ${updateRes.stderr || updateRes.stdout}`,
    );
    const setV2 = parseJsonStdout(updateRes, "fs set v2 CAS");
    assert.equal(setV2.path, "/notes/hello.txt");
    assert.notEqual(setV2.cid, setV1.cid);

    // 10. Collect pre-stop business evidence while Host is running
    const preStopLsRes = await ctx.execIpab([
      "fs",
      "ls",
      "/",
      "--recursive",
      "--json",
    ]);
    const noteStatRes = await ctx.execIpab([
      "fs",
      "stat",
      "/notes/hello.txt",
      "--json",
    ]);
    const noteCatRes = await ctx.execIpab(["fs", "cat", "/notes/hello.txt"]);
    const guideStatRes = await ctx.execIpab([
      "fs",
      "stat",
      "/docs/guide",
      "--json",
    ]);
    const guideEntryRes = await ctx.execIpab([
      "fs",
      "cat",
      "/docs/guide",
      "--entry",
    ]);
    const guideAssetRes = await ctx.execIpab([
      "fs",
      "cat",
      "/docs/guide/assets/detail.txt",
    ]);
    const bundleInspectRes = await ctx.execIpab([
      "bundle",
      "inspect",
      "/docs/guide",
      "--json",
    ]);
    ctx.state.preStopObservation = {
      lsExitCode: preStopLsRes.exitCode,
      entries:
        preStopLsRes.exitCode === 0
          ? parseJsonStdout(preStopLsRes, "pre-stop fs ls").entries
          : [],
      noteStatExitCode: noteStatRes.exitCode,
      noteStat:
        noteStatRes.exitCode === 0
          ? parseJsonStdout(noteStatRes, "pre-stop note stat")
          : null,
      noteCatExitCode: noteCatRes.exitCode,
      noteContent: noteCatRes.stdout,
      guideStatExitCode: guideStatRes.exitCode,
      guideStat:
        guideStatRes.exitCode === 0
          ? parseJsonStdout(guideStatRes, "pre-stop guide stat")
          : null,
      guideEntryExitCode: guideEntryRes.exitCode,
      guideEntryContent: guideEntryRes.stdout,
      guideAssetExitCode: guideAssetRes.exitCode,
      guideAssetContent: guideAssetRes.stdout,
      bundleInspectExitCode: bundleInspectRes.exitCode,
      bundleInspect:
        bundleInspectRes.exitCode === 0
          ? parseJsonStdout(bundleInspectRes, "pre-stop bundle inspect")
          : null,
    };
  } finally {
    await stopHostRun(ctx, hostChild);
  }
}
