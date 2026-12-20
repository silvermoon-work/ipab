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

async function waitForPidExit(pid, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(50);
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

    const timer = setTimeout(() => {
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
    }, 15_000);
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

    // 9. Clean host stop & zero residual processes
    const hostStopRes = await ctx.execIpab(["host", "stop", "--json"]);
    assert.equal(
      hostStopRes.exitCode,
      0,
      `host stop failed: ${hostStopRes.stderr || hostStopRes.stdout}`,
    );
    if (typeof hostChild.pid === "number") {
      assert.equal(
        await waitForPidExit(hostChild.pid, 8_000),
        true,
        `L1 host process (pid=${hostChild.pid}) did not exit cleanly`,
      );
    }
    if (typeof ctx.state.kernelPid === "number") {
      assert.equal(
        await waitForPidExit(ctx.state.kernelPid, 8_000),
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
