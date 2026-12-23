import { spawn } from "node:child_process";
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

export async function startHostRun(ctx, extraArgs = []) {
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

  return { child, startedStatus };
}

export async function stopHostRun(ctx, child) {
  try {
    await ctx.execIpab(["host", "stop", "--json"], { timeoutMs: 15_000 });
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
}

/**
 * Ensures an L1 Host is running for read-only observation queries.
 * If the Host is already running, reuses it without stopping it.
 * If the Host is stopped (the normal post-run state), starts an explicit
 * `ipab host run` for the observation window and stops it cleanly in `finally`.
 */
export async function withObservationHost(ctx, fn, extraArgs = []) {
  const probe = await ctx.execIpab(["host", "status", "--json"]);
  if (probe.exitCode === 0) {
    return await fn({ hostWasRunning: true });
  }
  const { child } = await startHostRun(ctx, extraArgs);
  try {
    return await fn({ hostWasRunning: false });
  } finally {
    await stopHostRun(ctx, child);
  }
}
