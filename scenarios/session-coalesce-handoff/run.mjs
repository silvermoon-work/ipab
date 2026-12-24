import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
} from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseJsonStdout } from "../harness/env-isolation.mjs";
import { isPidAlive } from "../harness/process-ownership.mjs";

export const NOTE_V1 = "Handoff v1: initial analysis ready";
export const NOTE_V2 = "Handoff v2: review complete and ready for merge";

function generateEd25519Identity() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const publicJwk = { kty: "OKP", crv: "Ed25519", x: jwk.x };
  const canonical = JSON.stringify({
    crv: "Ed25519",
    kty: "OKP",
    x: publicJwk.x,
  });
  const keyId = createHash("sha256").update(canonical).digest("base64url");
  return { publicJwk, privateKey, keyId };
}

function signJws(signer, typ, payload) {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: "EdDSA", kid: signer.keyId, typ }),
    "utf8",
  ).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
  const sigB64 = cryptoSign(null, signingInput, signer.privateKey).toString(
    "base64url",
  );
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

function signRoster(root, generation, epoch, members) {
  const sorted = [...members].sort((a, b) =>
    a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0,
  );
  return signJws(root, "ipab-roster-v1+jws", {
    root: root.keyId,
    generation,
    epoch,
    members: sorted,
  });
}

function signApprove(
  issuer,
  rootKeyId,
  epoch,
  appCid,
  deviceId,
  counter,
  barrier,
) {
  return signJws(issuer, "ipab-decision-v1+jws", {
    root: rootKeyId,
    epoch,
    appCid,
    deviceId,
    action: "approve",
    counter,
    barrier,
  });
}

async function waitForPidExit(pid, timeoutMs = 8_000, signal) {
  signal?.throwIfAborted();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(50, undefined, signal ? { signal } : undefined);
    signal?.throwIfAborted();
  }
  return !isPidAlive(pid);
}

async function startHostRun(ctx, extraArgs = []) {
  ctx.signal?.throwIfAborted();
  const args = [
    ctx.cliBinPath,
    "--state-dir",
    ctx.stateDir,
    "host",
    "run",
    ...extraArgs,
    "--json",
  ];
  const child = spawn(process.execPath, args, {
    cwd: ctx.workDir,
    env: ctx.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  ctx.ownership.trackChild(child, "ipab-host-run");

  let stdoutBuf = "";
  let stderrBuf = "";
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
  });

  const startedStatus = await new Promise((resolve, reject) => {
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if already exited.
      }
      reject(ctx.signal?.reason ?? new Error("Aborted while starting L1 host"));
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(
      () => {
        ctx.signal?.removeEventListener("abort", onAbort);
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore if already exited.
        }
        reject(
          new Error(
            `Timed out waiting for ipab host run startup JSON.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`,
          ),
        );
      },
      process.platform === "win32" ? 30_000 : 15_000,
    );
    timer.unref();

    const onData = (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const newlineIdx = stdoutBuf.indexOf("\n");
      if (newlineIdx === -1) return;
      const firstLine = stdoutBuf.slice(0, newlineIdx).trim();
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      try {
        resolve(JSON.parse(firstLine));
      } catch (err) {
        reject(
          new Error(
            `Failed to parse ipab host run startup JSON: ${firstLine}\nstderr: ${stderrBuf}`,
            { cause: err },
          ),
        );
      }
    };

    const onExit = (code, sig) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      child.stdout.off("data", onData);
      reject(
        new Error(
          `ipab host run exited before ready (code=${String(code)}, signal=${String(sig)}).\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`,
        ),
      );
    };

    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });

  if (
    typeof startedStatus?.watchdog?.pid === "number" &&
    startedStatus.watchdog.pid > 0
  ) {
    ctx.ownership.trackPid(startedStatus.watchdog.pid, "ipab-kernel");
  }

  return { child, startedStatus };
}

export async function run(ctx) {
  const root = generateEd25519Identity();
  const deviceKey = generateEd25519Identity();
  const rootPath = path.join(ctx.workDir, "root.jwk.json");
  await writeFile(rootPath, JSON.stringify(root.publicJwk), "utf8");
  await chmod(rootPath, 0o400);

  try {
    // 1. Start L1 Host with --trust-root and --init-trust
    const { child: hostChild, startedStatus } = await startHostRun(ctx, [
      "--trust-root",
      rootPath,
      "--init-trust",
    ]);
    ctx.state.hostPid = hostChild.pid ?? null;
    ctx.state.kernelPid = startedStatus?.watchdog?.pid ?? null;
    assert.equal(startedStatus.watchdog?.state, "healthy");
    assert.equal(startedStatus.trustUnavailable, false);

    // 2. Import real executable echo App Bundle
    const echoAppDir = path.join(ctx.workDir, "echo-app");
    const importRes = await ctx.execIpab([
      "bundle",
      "import",
      echoAppDir,
      "--json",
    ]);
    assert.equal(
      importRes.exitCode,
      0,
      `bundle import echo-app failed: ${importRes.stderr || importRes.stdout}`,
    );
    const imported = parseJsonStdout(importRes, "bundle import echo-app");
    const echoCid = imported.cid;
    assert.match(echoCid, /^bafy/);
    ctx.state.echoCid = echoCid;

    // 3. Install roster & approve echo App via CLI trust install / trust apply
    const rosterPath = path.join(ctx.workDir, "roster-g1-e1.jws");
    await writeFile(
      rosterPath,
      signRoster(root, "1", "1", [
        { deviceId: startedStatus.deviceId, key: deviceKey.publicJwk },
      ]),
      "utf8",
    );
    const installRes = await ctx.execIpab([
      "trust",
      "install",
      rosterPath,
      "--json",
    ]);
    assert.equal(
      installRes.exitCode,
      0,
      `trust install failed: ${installRes.stderr || installRes.stdout}`,
    );

    const evalBeforeRes = await ctx.execIpab([
      "trust",
      "evaluate",
      echoCid,
      "--json",
    ]);
    assert.equal(
      evalBeforeRes.exitCode,
      0,
      `trust evaluate (before) failed: ${evalBeforeRes.stderr || evalBeforeRes.stdout}`,
    );
    const evalBefore = parseJsonStdout(evalBeforeRes, "trust evaluate before");
    assert.equal(evalBefore.trusted, false);

    const approvePath = path.join(ctx.workDir, "approve-echo.jws");
    await writeFile(
      approvePath,
      signApprove(
        deviceKey,
        root.keyId,
        "1",
        echoCid,
        null,
        "1",
        evalBefore.barrier,
      ),
      "utf8",
    );
    const applyRes = await ctx.execIpab([
      "trust",
      "apply",
      approvePath,
      "--json",
    ]);
    assert.equal(
      applyRes.exitCode,
      0,
      `trust apply failed: ${applyRes.stderr || applyRes.stdout}`,
    );

    const evalAfterRes = await ctx.execIpab([
      "trust",
      "evaluate",
      echoCid,
      "--json",
    ]);
    assert.equal(evalAfterRes.exitCode, 0);
    const evalAfter = parseJsonStdout(evalAfterRes, "trust evaluate after");
    assert.equal(evalAfter.trusted, true);

    // 4. Publish target document & open interactive session (+ coalesce check)
    const docPath = path.join(ctx.workDir, "handoff-doc.md");
    const setDocRes = await ctx.execIpab([
      "fs",
      "set",
      "/docs/handoff.md",
      docPath,
      "--json",
    ]);
    assert.equal(
      setDocRes.exitCode,
      0,
      `fs set /docs/handoff.md failed: ${setDocRes.stderr || setDocRes.stdout}`,
    );

    const open1Res = await ctx.execIpab([
      "open",
      "/docs/handoff.md",
      "--app",
      echoCid,
      "--participant",
      "alice",
      "--lease-ttl-ms",
      "60000",
      "--no-browser",
      "--json",
    ]);
    assert.equal(
      open1Res.exitCode,
      0,
      `open (alice) failed: ${open1Res.stderr || open1Res.stdout}`,
    );
    const open1 = parseJsonStdout(open1Res, "open alice");
    assert.equal(open1.disposition, "created");
    assert.ok(
      typeof open1.activityId === "string" && open1.activityId.length > 0,
    );
    ctx.state.activityId = open1.activityId;

    const open2Res = await ctx.execIpab([
      "open",
      "/docs/handoff.md",
      "--app",
      echoCid,
      "--participant",
      "bob",
      "--lease-ttl-ms",
      "60000",
      "--no-browser",
      "--json",
    ]);
    assert.equal(
      open2Res.exitCode,
      0,
      `open (bob coalesce) failed: ${open2Res.stderr || open2Res.stdout}`,
    );
    const open2 = parseJsonStdout(open2Res, "open bob coalesce");
    assert.equal(open2.disposition, "reused");
    assert.equal(open2.activityId, open1.activityId);
    assert.equal(open2.sessionId, open1.sessionId);

    // Verify real echo App responds to session request
    const reqRes = await ctx.execIpab([
      "session",
      "request",
      open1.activityId,
      "ping-handoff",
      "--json",
    ]);
    assert.equal(
      reqRes.exitCode,
      0,
      `session request failed: ${reqRes.stderr || reqRes.stdout}`,
    );
    const reqJson = parseJsonStdout(reqRes, "session request");
    assert.equal(reqJson.text, "echo:ping-handoff");

    // 5. Handoff Note v1 (expected-version 0)
    const noteV1Res = await ctx.execIpab([
      "session",
      "note",
      "set",
      open1.activityId,
      NOTE_V1,
      "--expected-version",
      "0",
      "--author",
      "alice",
      "--json",
    ]);
    assert.equal(
      noteV1Res.exitCode,
      0,
      `session note set v1 failed: ${noteV1Res.stderr || noteV1Res.stdout}`,
    );
    const noteV1 = parseJsonStdout(noteV1Res, "session note set v1");
    assert.equal(noteV1.note.version, 1);
    assert.equal(noteV1.note.text, NOTE_V1);

    // 6. Trigger note_conflict with stale --expected-version 0
    const conflictRes = await ctx.execIpab([
      "session",
      "note",
      "set",
      open1.activityId,
      "Stale conflicting write",
      "--expected-version",
      "0",
      "--author",
      "mallory",
      "--json",
    ]);
    assert.notEqual(
      conflictRes.exitCode,
      0,
      "Expected non-zero exit code on stale --expected-version note_conflict",
    );
    assert.match(
      `${conflictRes.stdout}\n${conflictRes.stderr}`,
      /note_conflict/i,
      `Expected note_conflict error code, got: ${conflictRes.stdout}\n${conflictRes.stderr}`,
    );

    // 7. Update Handoff Note to v2 (--expected-version 1)
    const noteV2Res = await ctx.execIpab([
      "session",
      "note",
      "set",
      open1.activityId,
      NOTE_V2,
      "--expected-version",
      "1",
      "--author",
      "bob",
      "--json",
    ]);
    assert.equal(
      noteV2Res.exitCode,
      0,
      `session note set v2 failed: ${noteV2Res.stderr || noteV2Res.stdout}`,
    );
    const noteV2 = parseJsonStdout(noteV2Res, "session note set v2");
    assert.equal(noteV2.note.version, 2);
    assert.equal(noteV2.note.text, NOTE_V2);

    // 8. Verify append-only note history
    const histRes = await ctx.execIpab([
      "session",
      "note",
      "history",
      open1.activityId,
      "--json",
    ]);
    assert.equal(
      histRes.exitCode,
      0,
      `session note history failed: ${histRes.stderr || histRes.stdout}`,
    );
    const hist = parseJsonStdout(histRes, "session note history");
    assert.equal(hist.entries.length, 2);
    assert.equal(hist.entries[0].version, 1);
    assert.equal(hist.entries[0].text, NOTE_V1);
    assert.equal(hist.entries[1].version, 2);
    assert.equal(hist.entries[1].text, NOTE_V2);

    // 9. Suspend session
    const suspendRes = await ctx.execIpab([
      "session",
      "suspend",
      open1.activityId,
      "--json",
    ]);
    assert.equal(
      suspendRes.exitCode,
      0,
      `session suspend failed: ${suspendRes.stderr || suspendRes.stdout}`,
    );
    const suspended = parseJsonStdout(suspendRes, "session suspend");
    assert.equal(suspended.activity.lifecycle, "stopped");
    assert.equal(suspended.activity.processState, "exited");
    assert.equal(suspended.activeRun, null);

    // Collect pre-stop business evidence while Host is running.
    // Default `session list` hides cleanly stopped sessions; `--all` includes history.
    const defaultListPreStopRes = await ctx.execIpab([
      "session",
      "list",
      "--json",
    ]);
    assert.equal(
      defaultListPreStopRes.exitCode,
      0,
      `default session list failed: ${defaultListPreStopRes.stderr || defaultListPreStopRes.stdout}`,
    );
    const defaultActivitiesPreStop =
      parseJsonStdout(defaultListPreStopRes, "pre-stop default session list")
        .activities ?? [];
    assert.equal(
      defaultActivitiesPreStop.some(
        (entry) => entry.activity?.activityId === open1.activityId,
      ),
      false,
      `Expected cleanly stopped activity ${open1.activityId} to be hidden from default session list`,
    );

    const listPreStopRes = await ctx.execIpab([
      "session",
      "list",
      "--all",
      "--json",
    ]);
    const activitiesPreStop =
      listPreStopRes.exitCode === 0
        ? (parseJsonStdout(listPreStopRes, "pre-stop session list --all")
            .activities ?? [])
        : [];
    const targetPreStop =
      activitiesPreStop.find(
        (entry) => entry.activity?.activityId === open1.activityId,
      ) ?? null;
    const noteGetPreStopRes = await ctx.execIpab([
      "session",
      "note",
      "get",
      open1.activityId,
      "--json",
    ]);
    const noteHistPreStopRes = await ctx.execIpab([
      "session",
      "note",
      "history",
      open1.activityId,
      "--json",
    ]);
    ctx.state.preStopObservation = {
      listExitCode: listPreStopRes.exitCode,
      activityCount: activitiesPreStop.length,
      activityId: targetPreStop?.activity?.activityId ?? null,
      activity: targetPreStop?.activity ?? null,
      noteGetExitCode: noteGetPreStopRes.exitCode,
      note:
        noteGetPreStopRes.exitCode === 0
          ? parseJsonStdout(noteGetPreStopRes, "pre-stop session note get")
          : null,
      noteHistoryExitCode: noteHistPreStopRes.exitCode,
      noteHistory:
        noteHistPreStopRes.exitCode === 0
          ? parseJsonStdout(noteHistPreStopRes, "pre-stop session note history")
          : null,
    };

    // 10. Clean host stop & zero residual check
    const stopRes = await ctx.execIpab(["host", "stop", "--json"]);
    assert.equal(
      stopRes.exitCode,
      0,
      `host stop failed: ${stopRes.stderr || stopRes.stdout}`,
    );
    if (typeof hostChild.pid === "number") {
      assert.equal(
        await waitForPidExit(hostChild.pid, 8_000, ctx.signal),
        true,
        `L1 host process (pid=${hostChild.pid}) did not exit cleanly`,
      );
    }
    if (typeof ctx.state.kernelPid === "number") {
      assert.equal(
        await waitForPidExit(ctx.state.kernelPid, 8_000, ctx.signal),
        true,
        `ipab-kernel process (pid=${ctx.state.kernelPid}) did not exit cleanly`,
      );
    }
  } finally {
    if (process.platform === "win32") {
      await chmod(rootPath, 0o600).catch(() => {});
    }
  }
}
