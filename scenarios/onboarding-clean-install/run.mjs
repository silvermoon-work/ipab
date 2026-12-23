import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseJsonStdout, REPO_ROOT } from "../harness/env-isolation.mjs";
import { isPidAlive } from "../harness/process-ownership.mjs";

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
  // 0. Counterexample 10: verify clean initial stateDir & homeDir (zero pre-installed remnants)
  //    and record explicit artifact provenance (workspace-dist + candidate version summary).
  const initialStateEntries = await readdir(ctx.stateDir);
  assert.deepEqual(
    initialStateEntries,
    [],
    `Expected completely clean initial stateDir, found remnants: ${initialStateEntries.join(", ")}`,
  );
  const initialHomeEntries = await readdir(ctx.homeDir);
  assert.deepEqual(
    initialHomeEntries,
    [],
    `Expected completely clean initial homeDir, found remnants: ${initialHomeEntries.join(", ")}`,
  );

  const cliPkgRaw = await readFile(
    path.join(REPO_ROOT, "apps/cli/package.json"),
    "utf8",
  );
  const cliPkg = JSON.parse(cliPkgRaw);

  const preStatusRes = await ctx.execIpab(["host", "status", "--json"]);
  assert.notEqual(
    preStatusRes.exitCode,
    0,
    "host status must fail before first host start in a clean environment",
  );
  assert.match(
    `${preStatusRes.stdout}\n${preStatusRes.stderr}`,
    /HOST_NOT_RUNNING|not running/i,
    `Expected HOST_NOT_RUNNING before start, got: ${preStatusRes.stdout}\n${preStatusRes.stderr}`,
  );

  // 1. Confirm CLI version
  const versionRes = await ctx.execIpab(["--version"]);
  assert.equal(
    versionRes.exitCode,
    0,
    `ipab --version failed: ${versionRes.stderr || versionRes.stdout}`,
  );
  const cliVersion = versionRes.stdout.trim();
  assert.match(
    cliVersion,
    /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/,
    `Expected semver from --version, got: ${cliVersion}`,
  );
  assert.equal(
    cliVersion,
    cliPkg.version,
    `CLI --version (${cliVersion}) should match apps/cli/package.json (${cliPkg.version})`,
  );

  ctx.state.artifactProvenance = {
    source: "workspace-dist",
    cliBinPath: ctx.cliBinPath,
    packageName: cliPkg.name,
    packageVersion: cliPkg.version,
    cliVersion,
    cleanStateVerified: true,
  };

  // 2. Inspect read-only OS supervisor spec (`host service-spec`)
  const specRes = await ctx.execIpab(["host", "service-spec", "--json"]);
  assert.equal(
    specRes.exitCode,
    0,
    `host service-spec failed: ${specRes.stderr || specRes.stdout}`,
  );
  const spec = parseJsonStdout(specRes, "host service-spec");
  assert.equal(spec.platform, process.platform);
  assert.equal(spec.managesIndividualApps, false);
  assert.ok(
    typeof spec.manager === "string" && spec.manager.length > 0,
    "host service-spec must return a non-empty manager",
  );
  assert.ok(
    typeof spec.content === "string" &&
      spec.content.includes("host") &&
      spec.content.includes("run"),
    "host service-spec content must describe `host run`",
  );

  // 3. Run `ipab doctor --json` on the clean uninitialized state directory.
  //    Trust is not yet initialized, so doctor must report ready=false (exit 1)
  //    with trust.status="missing" while all non-trust checks remain ok.
  const doctorRes = await ctx.execIpab(["doctor", "--json"]);
  assert.equal(
    doctorRes.exitCode,
    1,
    `ipab doctor on uninitialized state-dir must exit 1: ${doctorRes.stderr || doctorRes.stdout}`,
  );
  const doctor = parseJsonStdout(doctorRes, "doctor");
  assert.equal(
    doctor.ready,
    false,
    `doctor on uninitialized state-dir must report ready=false: ${doctorRes.stdout}`,
  );
  assert.ok(
    Array.isArray(doctor.checks),
    `doctor must return checks array: ${doctorRes.stdout}`,
  );
  const trustCheck = doctor.checks.find((check) => check.id === "trust");
  assert.equal(
    trustCheck?.status,
    "missing",
    `doctor trust check must be missing on clean state-dir: ${doctorRes.stdout}`,
  );
  for (const check of doctor.checks) {
    if (check.id === "trust") continue;
    assert.equal(
      check.status,
      "ok",
      `non-trust doctor check "${String(check.id)}" must be ok: ${doctorRes.stdout}`,
    );
  }

  // 4. First launch of L1 Host & verify `host status`
  const { child: hostChild, startedStatus } = await startHostRun(ctx);
  ctx.state.hostPid = hostChild.pid ?? null;
  ctx.state.kernelPid = startedStatus?.watchdog?.pid ?? null;

  assert.ok(
    typeof startedStatus.deviceId === "string" &&
      startedStatus.deviceId.length > 0,
    "host run startup must return a non-empty deviceId",
  );
  assert.equal(startedStatus.watchdog?.state, "healthy");

  const statusRes = await ctx.execIpab(["host", "status", "--json"]);
  assert.equal(
    statusRes.exitCode,
    0,
    `host status failed while host running: ${statusRes.stderr || statusRes.stdout}`,
  );
  const status = parseJsonStdout(statusRes, "host status");
  assert.equal(status.deviceId, startedStatus.deviceId);
  assert.equal(status.watchdog?.state, "healthy");
  assert.equal(status.gateway?.listening, false);
  assert.equal(status.shutdownFence, false);

  // 5. Publish first Content Bundle & verify read-back
  const welcomeBundleDir = path.join(ctx.workDir, "welcome-bundle");
  const expectedReadme = await readFile(
    path.join(welcomeBundleDir, "README.md"),
    "utf8",
  );

  const setRes = await ctx.execIpab([
    "fs",
    "set",
    "/onboarding/welcome",
    welcomeBundleDir,
    "--json",
  ]);
  assert.equal(
    setRes.exitCode,
    0,
    `fs set /onboarding/welcome failed: ${setRes.stderr || setRes.stdout}`,
  );
  const setJson = parseJsonStdout(setRes, "fs set /onboarding/welcome");
  assert.equal(setJson.path, "/onboarding/welcome");
  assert.match(setJson.cid, /^bafy/);

  const statRes = await ctx.execIpab([
    "fs",
    "stat",
    "/onboarding/welcome",
    "--json",
  ]);
  assert.equal(
    statRes.exitCode,
    0,
    `fs stat /onboarding/welcome failed: ${statRes.stderr || statRes.stdout}`,
  );
  const statJson = parseJsonStdout(statRes, "fs stat /onboarding/welcome");
  assert.equal(statJson.kind, "bundle");
  assert.equal(statJson.isBundle, true);
  assert.equal(statJson.cid, setJson.cid);

  const catRes = await ctx.execIpab([
    "fs",
    "cat",
    "/onboarding/welcome",
    "--entry",
  ]);
  assert.equal(
    catRes.exitCode,
    0,
    `fs cat /onboarding/welcome --entry failed: ${catRes.stderr || catRes.stdout}`,
  );
  assert.equal(catRes.stdout, expectedReadme);

  // Collect pre-stop business evidence while Host is running
  const lsRes = await ctx.execIpab(["fs", "ls", "/", "--recursive", "--json"]);
  const inspectRes = await ctx.execIpab([
    "bundle",
    "inspect",
    "/onboarding/welcome",
    "--json",
  ]);
  ctx.state.preStopObservation = {
    lsExitCode: lsRes.exitCode,
    entries:
      lsRes.exitCode === 0
        ? parseJsonStdout(lsRes, "pre-stop fs ls").entries
        : [],
    statExitCode: statRes.exitCode,
    stat: statJson,
    catExitCode: catRes.exitCode,
    entryContent: catRes.stdout,
    inspectExitCode: inspectRes.exitCode,
    inspect:
      inspectRes.exitCode === 0
        ? parseJsonStdout(inspectRes, "pre-stop welcome inspect")
        : null,
  };

  // 6. Clean `host stop` & verify zero residual host/kernel processes
  const stopRes = await ctx.execIpab(["host", "stop", "--json"]);
  assert.equal(
    stopRes.exitCode,
    0,
    `host stop failed: ${stopRes.stderr || stopRes.stdout}`,
  );

  if (typeof hostChild.pid === "number") {
    const hostExited = await waitForPidExit(hostChild.pid, 8_000, ctx.signal);
    assert.equal(
      hostExited,
      true,
      `L1 host process (pid=${hostChild.pid}) did not exit cleanly after host stop`,
    );
  }
  if (typeof ctx.state.kernelPid === "number") {
    const kernelExited = await waitForPidExit(
      ctx.state.kernelPid,
      8_000,
      ctx.signal,
    );
    assert.equal(
      kernelExited,
      true,
      `ipab-kernel process (pid=${ctx.state.kernelPid}) did not exit cleanly after host stop`,
    );
  }

  const postStopStatusRes = await ctx.execIpab(["host", "status", "--json"]);
  assert.notEqual(
    postStopStatusRes.exitCode,
    0,
    "host status must report not running after host stop",
  );
  assert.match(
    `${postStopStatusRes.stdout}\n${postStopStatusRes.stderr}`,
    /HOST_NOT_RUNNING|not running/i,
  );
}
