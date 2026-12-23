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

const SERVICE_ID = "svc-echo";
const CRASH_SERVICE_ID = "svc-crash";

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

function assertTrustDenied(result, label) {
  assert.notEqual(result.exitCode, 0, `${label}: expected non-zero exit code`);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.match(
    combined,
    /TRUST_DENIED/,
    `${label}: expected TRUST_DENIED error, got: ${combined}`,
  );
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

async function waitForCircuitOpen(ctx, serviceId, timeoutMs = 60_000) {
  ctx.signal?.throwIfAborted();
  const deadline = Date.now() + timeoutMs;
  let lastView = null;
  while (Date.now() < deadline) {
    const res = await ctx.execIpab(["service", "inspect", serviceId, "--json"]);
    assert.equal(
      res.exitCode,
      0,
      `service inspect ${serviceId} failed while polling circuit breaker: ${res.stderr || res.stdout}`,
    );
    lastView = parseJsonStdout(res, `service inspect ${serviceId}`);
    if (lastView?.runtime?.status === "failed") {
      return lastView;
    }
    await delay(
      1_000,
      undefined,
      ctx.signal ? { signal: ctx.signal } : undefined,
    );
    ctx.signal?.throwIfAborted();
  }
  throw new Error(
    `Timed out waiting for ${serviceId} to enter failed circuit-open state; last inspect: ${JSON.stringify(lastView)}`,
  );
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

    // 2. Import echo App Bundle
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
    const echoCid = parseJsonStdout(importRes, "bundle import echo-app").cid;
    assert.match(echoCid, /^bafy/);

    // 3. Register resident service (defaults to disabled/stopped)
    const regRes = await ctx.execIpab([
      "service",
      "register",
      SERVICE_ID,
      echoCid,
      "--restart-policy",
      "on-failure",
      "--json",
    ]);
    assert.equal(
      regRes.exitCode,
      0,
      `service register failed: ${regRes.stderr || regRes.stdout}`,
    );
    const registered = parseJsonStdout(regRes, "service register");
    assert.equal(registered.service.serviceId, SERVICE_ID);
    assert.equal(registered.service.enabled, false);
    assert.equal(registered.service.desired, "stopped");
    assert.equal(registered.runtime.status, "stopped");

    // 4. Before trust/authorization: service enable and service start MUST be denied (TRUST_DENIED)
    assertTrustDenied(
      await ctx.execIpab(["service", "enable", SERVICE_ID, "--json"]),
      "service enable before trust",
    );
    assertTrustDenied(
      await ctx.execIpab(["service", "start", SERVICE_ID, "--json"]),
      "service start before trust",
    );

    // 5. Install roster & approve echo App via CLI trust install / trust apply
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
    assert.equal(evalBeforeRes.exitCode, 0);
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

    // Still missing explicit service launch grant -> enable and start still rejected with TRUST_DENIED
    assertTrustDenied(
      await ctx.execIpab(["service", "enable", SERVICE_ID, "--json"]),
      "service enable before service authorize",
    );
    assertTrustDenied(
      await ctx.execIpab(["service", "start", SERVICE_ID, "--json"]),
      "service start before service authorize",
    );

    // 6. Authorize, enable, and start service
    const authRes = await ctx.execIpab([
      "service",
      "authorize",
      SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      authRes.exitCode,
      0,
      `service authorize failed: ${authRes.stderr || authRes.stdout}`,
    );

    const enableRes = await ctx.execIpab([
      "service",
      "enable",
      SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      enableRes.exitCode,
      0,
      `service enable failed: ${enableRes.stderr || enableRes.stdout}`,
    );

    const startRes = await ctx.execIpab([
      "service",
      "start",
      SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      startRes.exitCode,
      0,
      `service start failed: ${startRes.stderr || startRes.stdout}`,
    );

    // 7. Inspect service and confirm running
    const inspectRes = await ctx.execIpab([
      "service",
      "inspect",
      SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      inspectRes.exitCode,
      0,
      `service inspect failed: ${inspectRes.stderr || inspectRes.stdout}`,
    );
    const inspected = parseJsonStdout(inspectRes, "service inspect");
    assert.equal(inspected.service.enabled, true);
    assert.equal(inspected.service.desired, "running");
    assert.equal(inspected.runtime.status, "running");
    assert.ok(inspected.activeGrant !== null, "Expected non-null activeGrant");
    assert.ok(inspected.activeRun !== null, "Expected non-null activeRun");

    // 8. Stop and remove service
    const stopSvcRes = await ctx.execIpab([
      "service",
      "stop",
      SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      stopSvcRes.exitCode,
      0,
      `service stop failed: ${stopSvcRes.stderr || stopSvcRes.stdout}`,
    );
    const stoppedSvc = parseJsonStdout(stopSvcRes, "service stop");
    assert.equal(stoppedSvc.service.desired, "stopped");
    assert.equal(stoppedSvc.runtime.status, "stopped");

    const removeRes = await ctx.execIpab([
      "service",
      "remove",
      SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      removeRes.exitCode,
      0,
      `service remove failed: ${removeRes.stderr || removeRes.stdout}`,
    );
    const removed = parseJsonStdout(removeRes, "service remove");
    assert.equal(removed.removed, true);

    // 9. Real crash-looping App: import -> approve -> register -> authorize -> enable -> start
    //    -> automatic retries trip circuit breaker (`failed`, stopped retrying)
    //    -> subsequent `service start` rejected with CIRCUIT_OPEN
    //    -> `service reset-failed` resets to `stopped` with consecutiveFailures === 0
    const crashAppDir = path.join(ctx.workDir, "crash-app");
    const crashImportRes = await ctx.execIpab([
      "bundle",
      "import",
      crashAppDir,
      "--json",
    ]);
    assert.equal(
      crashImportRes.exitCode,
      0,
      `bundle import crash-app failed: ${crashImportRes.stderr || crashImportRes.stdout}`,
    );
    const crashCid = parseJsonStdout(
      crashImportRes,
      "bundle import crash-app",
    ).cid;
    assert.match(crashCid, /^bafy/);

    const crashEvalBeforeRes = await ctx.execIpab([
      "trust",
      "evaluate",
      crashCid,
      "--json",
    ]);
    assert.equal(crashEvalBeforeRes.exitCode, 0);
    const crashEvalBefore = parseJsonStdout(
      crashEvalBeforeRes,
      "trust evaluate crash-app before",
    );
    assert.equal(crashEvalBefore.trusted, false);

    const approveCrashPath = path.join(ctx.workDir, "approve-crash.jws");
    await writeFile(
      approveCrashPath,
      signApprove(
        deviceKey,
        root.keyId,
        "1",
        crashCid,
        null,
        "2",
        crashEvalBefore.barrier,
      ),
      "utf8",
    );
    const applyCrashRes = await ctx.execIpab([
      "trust",
      "apply",
      approveCrashPath,
      "--json",
    ]);
    assert.equal(
      applyCrashRes.exitCode,
      0,
      `trust apply crash-app failed: ${applyCrashRes.stderr || applyCrashRes.stdout}`,
    );

    const regCrashRes = await ctx.execIpab([
      "service",
      "register",
      CRASH_SERVICE_ID,
      crashCid,
      "--restart-policy",
      "on-failure",
      "--json",
    ]);
    assert.equal(
      regCrashRes.exitCode,
      0,
      `service register ${CRASH_SERVICE_ID} failed: ${regCrashRes.stderr || regCrashRes.stdout}`,
    );

    const authCrashRes = await ctx.execIpab([
      "service",
      "authorize",
      CRASH_SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      authCrashRes.exitCode,
      0,
      `service authorize ${CRASH_SERVICE_ID} failed: ${authCrashRes.stderr || authCrashRes.stdout}`,
    );

    const enableCrashRes = await ctx.execIpab([
      "service",
      "enable",
      CRASH_SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      enableCrashRes.exitCode,
      0,
      `service enable ${CRASH_SERVICE_ID} failed: ${enableCrashRes.stderr || enableCrashRes.stdout}`,
    );

    const startCrashRes = await ctx.execIpab([
      "service",
      "start",
      CRASH_SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      startCrashRes.exitCode,
      0,
      `service start ${CRASH_SERVICE_ID} failed: ${startCrashRes.stderr || startCrashRes.stdout}`,
    );

    const failedView = await waitForCircuitOpen(ctx, CRASH_SERVICE_ID, 60_000);
    assert.equal(failedView.runtime.status, "failed");
    assert.ok(
      failedView.runtime.consecutiveFailures >= 5,
      `Expected >= 5 consecutive failures to open circuit, got ${String(failedView.runtime.consecutiveFailures)}`,
    );
    assert.equal(
      failedView.runtime.nextRetryAt,
      null,
      "Circuit-open service must clear nextRetryAt and stop retrying",
    );
    assert.equal(
      failedView.activeRun,
      null,
      "Circuit-open service must have no activeRun",
    );

    // Confirm service has truly stopped retrying (failure count stays flat)
    await delay(
      1_500,
      undefined,
      ctx.signal ? { signal: ctx.signal } : undefined,
    );
    const recheckRes = await ctx.execIpab([
      "service",
      "inspect",
      CRASH_SERVICE_ID,
      "--json",
    ]);
    assert.equal(recheckRes.exitCode, 0);
    const rechecked = parseJsonStdout(recheckRes, "service inspect recheck");
    assert.equal(rechecked.runtime.status, "failed");
    assert.equal(
      rechecked.runtime.consecutiveFailures,
      failedView.runtime.consecutiveFailures,
      "Circuit-open service must not keep retrying",
    );

    // Starting while circuit is open MUST fail with CIRCUIT_OPEN
    const startWhileOpenRes = await ctx.execIpab([
      "service",
      "start",
      CRASH_SERVICE_ID,
      "--json",
    ]);
    assert.notEqual(
      startWhileOpenRes.exitCode,
      0,
      "service start must reject while circuit is open",
    );
    assert.match(
      `${startWhileOpenRes.stdout}\n${startWhileOpenRes.stderr}`,
      /CIRCUIT_OPEN/,
      `Expected CIRCUIT_OPEN error on start while failed, got: ${startWhileOpenRes.stdout}\n${startWhileOpenRes.stderr}`,
    );

    // `service reset-failed` resets to stopped with consecutiveFailures === 0
    const resetRes = await ctx.execIpab([
      "service",
      "reset-failed",
      CRASH_SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      resetRes.exitCode,
      0,
      `service reset-failed failed: ${resetRes.stderr || resetRes.stdout}`,
    );
    const resetView = parseJsonStdout(resetRes, "service reset-failed");
    assert.equal(resetView.runtime.status, "stopped");
    assert.equal(resetView.runtime.consecutiveFailures, 0);
    assert.equal(resetView.runtime.nextRetryAt, null);

    const removeCrashRes = await ctx.execIpab([
      "service",
      "remove",
      CRASH_SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      removeCrashRes.exitCode,
      0,
      `service remove ${CRASH_SERVICE_ID} failed: ${removeCrashRes.stderr || removeCrashRes.stdout}`,
    );
    assert.equal(
      parseJsonStdout(removeCrashRes, "service remove crash").removed,
      true,
    );

    // Collect pre-stop business evidence while Host is running
    const listPreStopRes = await ctx.execIpab(["service", "list", "--json"]);
    const inspectPreStopRes = await ctx.execIpab([
      "service",
      "inspect",
      SERVICE_ID,
      "--json",
    ]);
    ctx.state.preStopObservation = {
      serviceListExitCode: listPreStopRes.exitCode,
      services:
        listPreStopRes.exitCode === 0
          ? (parseJsonStdout(listPreStopRes, "pre-stop service list")
              .services ?? [])
          : [],
      serviceInspectExitCode: inspectPreStopRes.exitCode,
      serviceInspectOutput: `${inspectPreStopRes.stdout}\n${inspectPreStopRes.stderr}`,
    };

    // 10. Clean host stop & zero residual processes
    const hostStopRes = await ctx.execIpab(["host", "stop", "--json"]);
    assert.equal(
      hostStopRes.exitCode,
      0,
      `host stop failed: ${hostStopRes.stderr || hostStopRes.stdout}`,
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
