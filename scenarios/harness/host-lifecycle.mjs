import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isPidAlive } from "./process-ownership.mjs";

export async function waitForPidExit(pid, timeoutMs = 8_000, signal) {
  signal?.throwIfAborted();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(50, undefined, signal ? { signal } : undefined);
    signal?.throwIfAborted();
  }
  return !isPidAlive(pid);
}

export async function startHostRun(ctx, extraArgs = [], options = {}) {
  ctx.signal?.throwIfAborted();
  const stateDir = options.stateDir ?? ctx.stateDir;
  const args = [
    ctx.cliBinPath,
    "--state-dir",
    stateDir,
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
  ctx.ownership.trackChild(child, options.label ?? "ipab-host-run");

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
      reject(
        new Error(
          `ipab host run exited before ready (code=${String(code)}, signal=${String(sig)}).\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`,
        ),
      );
    };

    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });

  if (typeof startedStatus?.watchdog?.pid === "number") {
    ctx.ownership.trackPid(startedStatus.watchdog.pid, "ipab-kernel");
  }
  if (stateDir === ctx.stateDir) {
    if (typeof child.pid === "number") {
      ctx.state.hostPid = child.pid;
    }
    if (typeof startedStatus?.watchdog?.pid === "number") {
      ctx.state.kernelPid = startedStatus.watchdog.pid;
    }
  }

  return { child, startedStatus };
}

export async function stopHostRun(ctx, child, options = {}) {
  const stateDir = options.stateDir ?? ctx.stateDir;
  const stopArgs =
    stateDir === ctx.stateDir
      ? ["host", "stop", "--json"]
      : ["--state-dir", stateDir, "host", "stop", "--json"];
  try {
    await ctx.execIpab(stopArgs, { timeoutMs: 15_000 });
  } catch {
    // Fallback to direct signal below.
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    const pid = child.pid;
    if (typeof pid === "number") {
      const exited = await waitForPidExit(pid, 8_000, ctx.signal).catch(
        () => false,
      );
      if (!exited && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore if already exited.
        }
        await waitForPidExit(pid, 3_000).catch(() => false);
      }
    }
  }
  const kernelPid =
    options.kernelPid ??
    (stateDir === ctx.stateDir ? ctx.state.kernelPid : undefined);
  if (typeof kernelPid === "number") {
    await waitForPidExit(kernelPid, 8_000, ctx.signal).catch(() => false);
  }
}

/**
 * Post-stop read-only observation of a stopped L1 Host.
 * Never starts or restarts a Host; independently verifies HOST_NOT_RUNNING,
 * PID disappearance, and absence of live lock/kernel process leaks.
 */
export async function observeHostStopped(ctx) {
  const statusRes = await ctx.execIpab(["host", "status", "--json"]);
  const combined = `${statusRes.stdout ?? ""}\n${statusRes.stderr ?? ""}`;
  const hostNotRunning =
    statusRes.exitCode !== 0 &&
    (/\bHOST_NOT_RUNNING\b/.test(combined) ||
      /L1 host is not running|host is not running/i.test(combined));

  let lockFilePresent = false;
  let lockPid = null;
  try {
    const raw = await readFile(path.join(ctx.stateDir, "l1-host.lock"), "utf8");
    lockFilePresent = true;
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      lockPid = parsed.pid;
    }
  } catch {
    // Lock file absent after clean stop.
  }

  const aliveKernelPids = [];
  try {
    const entries = await readdir(ctx.stateDir);
    for (const entry of entries) {
      const match = /^l1-kernel-(\d+)\.pid$/.exec(entry);
      if (!match && entry !== "l1-kernel.pid") continue;
      let pid = null;
      try {
        const raw = (
          await readFile(path.join(ctx.stateDir, entry), "utf8")
        ).trim();
        if (/^\d+$/.test(raw)) {
          pid = Number.parseInt(raw, 10);
        }
      } catch {
        // Ignore concurrently removed PID file.
      }
      if (pid === null && match) {
        pid = Number.parseInt(match[1], 10);
      }
      if (pid !== null && isPidAlive(pid)) {
        aliveKernelPids.push(pid);
      }
    }
  } catch {
    // stateDir unreadable or absent.
  }

  const hostPid =
    typeof ctx.state.hostPid === "number" ? ctx.state.hostPid : null;
  const kernelPid =
    typeof ctx.state.kernelPid === "number" ? ctx.state.kernelPid : null;
  const hostPidAlive = hostPid !== null ? isPidAlive(hostPid) : false;
  const kernelPidAlive = kernelPid !== null ? isPidAlive(kernelPid) : false;
  const lockPidAlive = lockPid !== null ? isPidAlive(lockPid) : false;

  return {
    hostStatusExitCode: statusRes.exitCode,
    hostNotRunning,
    hostStopped:
      hostNotRunning &&
      !hostPidAlive &&
      !kernelPidAlive &&
      !lockPidAlive &&
      aliveKernelPids.length === 0,
    hostPid,
    hostPidAlive,
    kernelPid,
    kernelPidAlive,
    lockFilePresent,
    lockPid,
    lockPidAlive,
    aliveKernelPids,
  };
}
