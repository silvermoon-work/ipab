import { access, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CLI_BIN_PATH, execIpab } from "./env-isolation.mjs";

export class CleanupError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "CleanupError";
    this.details = details;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      return err.code === "EPERM";
    }
    return false;
  }
}

async function waitForPidExit(pid, timeoutMs, pollMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }
  return !isPidAlive(pid);
}

async function terminateChild(child, graceMs) {
  if (
    child.pid === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  ) {
    return { pid: child.pid ?? null, killed: false };
  }

  const pid = child.pid;
  try {
    child.kill(process.platform === "win32" ? undefined : "SIGTERM");
  } catch {
    // Ignore if already exited.
  }

  const exitedGracefully = await waitForPidExit(pid, graceMs);
  if (exitedGracefully) {
    return { pid, killed: false };
  }

  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore if already exited.
  }
  await waitForPidExit(pid, 2_000);
  return { pid, killed: true };
}

async function terminatePid(pid, graceMs) {
  if (!isPidAlive(pid)) return { pid, killed: false };

  try {
    process.kill(pid, process.platform === "win32" ? "SIGKILL" : "SIGTERM");
  } catch {
    return { pid, killed: false };
  }

  if (await waitForPidExit(pid, graceMs)) {
    return { pid, killed: false };
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Ignore if already exited.
  }
  await waitForPidExit(pid, 2_000);
  return { pid, killed: true };
}

async function readLockPid(stateDir) {
  try {
    const raw = await readFile(path.join(stateDir, "l1-host.lock"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid)) {
      return parsed.pid;
    }
  } catch {
    // Lock file absent or already removed.
  }
  return null;
}

/**
 * Track every child process and detached L1Host / ipab-kernel process owned by
 * a scenario run, and enforce orderly shutdown + bounded fallback kill + temp
 * directory removal + zero-residual verification.
 */
export function createProcessOwnership({
  stateDir,
  rootDir,
  env,
  cliBinPath = CLI_BIN_PATH,
  execFn = execIpab,
  stopHostFn,
  removeRootFn,
  isPidAliveFn = isPidAlive,
}) {
  const trackedChildren = new Map();
  const trackedPids = new Map();

  function trackChild(child, label = "child") {
    if (!child || child.pid === undefined) return;
    trackedChildren.set(child.pid, { child, label });
    trackedPids.set(child.pid, label);
  }

  function trackPid(pid, label = "detached") {
    if (!Number.isInteger(pid) || pid <= 0) return;
    trackedPids.set(pid, label);
  }

  async function discoverStateDirPids() {
    if (!stateDir) return;
    const lockPid = await readLockPid(stateDir);
    if (lockPid !== null) {
      trackPid(lockPid, "l1-host.lock");
    }

    // Best-effort query of running host status to learn managed kernel PID
    // before requesting graceful shutdown.
    try {
      const statusRes = await execFn(
        ["--state-dir", stateDir, "host", "status", "--json"],
        {
          cwd: rootDir,
          env,
          cliBinPath,
          timeoutMs: 3_000,
        },
      );
      if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
        const parsed = JSON.parse(statusRes.stdout);
        const kernelPid = parsed?.watchdog?.pid;
        if (typeof kernelPid === "number" && Number.isInteger(kernelPid)) {
          trackPid(kernelPid, "ipab-kernel");
        }
      }
    } catch {
      // Host may not be running — nothing to discover.
    }
  }

  async function cleanup({ timeoutMs = 15_000 } = {}) {
    const startedAt = Date.now();
    const errors = [];
    const stoppedPids = [];
    const killedPids = [];
    let hostStopAttempted = false;
    let hostStopExitCode = null;
    let removedRootDir = false;

    const graceMs = Math.max(500, Math.min(3_000, Math.floor(timeoutMs / 4)));

    // 1. Discover any detached L1Host / ipab-kernel PIDs bound to stateDir.
    await discoverStateDirPids();

    // 2. Prefer graceful product shutdown via `ipab --state-dir <dir> host stop`.
    if (stateDir) {
      hostStopAttempted = true;
      try {
        if (typeof stopHostFn === "function") {
          await stopHostFn({ stateDir, env, timeoutMs: graceMs });
          hostStopExitCode = 0;
        } else {
          const stopRes = await execFn(
            ["--state-dir", stateDir, "host", "stop"],
            {
              cwd: rootDir,
              env,
              cliBinPath,
              timeoutMs: Math.min(5_000, timeoutMs),
            },
          );
          hostStopExitCode = stopRes.exitCode;
        }
      } catch (err) {
        // Record error only if injected stopHostFn explicitly fails; CLI host
        // stop returning non-zero when no host was started is expected.
        if (typeof stopHostFn === "function") {
          errors.push(
            `host stop failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    // 3. Terminate tracked ChildProcess instances (graceful then SIGKILL).
    for (const [pid, entry] of trackedChildren.entries()) {
      const outcome = await terminateChild(entry.child, graceMs);
      if (outcome.killed) {
        killedPids.push(pid);
      } else {
        stoppedPids.push(pid);
      }
    }

    // 4. Wait for and terminate any remaining discovered/detached PIDs.
    for (const pid of trackedPids.keys()) {
      if (trackedChildren.has(pid)) continue;
      if (!isPidAliveFn(pid)) {
        stoppedPids.push(pid);
        continue;
      }
      const outcome = await terminatePid(pid, graceMs);
      if (outcome.killed) {
        killedPids.push(pid);
      } else {
        stoppedPids.push(pid);
      }
    }

    // 5. Verify zero residual processes among tracked/discovered PIDs.
    const residualPids = [];
    for (const [pid, label] of trackedPids.entries()) {
      if (isPidAliveFn(pid)) {
        residualPids.push({ pid, label });
      }
    }
    if (residualPids.length > 0) {
      errors.push(
        `Residual processes still alive after cleanup: ${residualPids
          .map((r) => `${r.pid}(${r.label})`)
          .join(", ")}`,
      );
    }

    // 6. Remove isolated temporary root directory and confirm removal.
    if (rootDir) {
      try {
        if (typeof removeRootFn === "function") {
          await removeRootFn(rootDir);
        } else {
          await rm(rootDir, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 50,
          });
        }
        let stillExists = false;
        try {
          await access(rootDir);
          stillExists = true;
        } catch {
          stillExists = false;
        }
        if (stillExists) {
          errors.push(`Temporary root directory still exists: ${rootDir}`);
        } else {
          removedRootDir = true;
        }
      } catch (err) {
        errors.push(
          `Failed to remove temporary root directory ${rootDir}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const result = {
      ok: errors.length === 0,
      errors,
      hostStopAttempted,
      hostStopExitCode,
      stoppedPids,
      killedPids,
      residualPids,
      removedRootDir,
      durationMs: Date.now() - startedAt,
    };

    if (!result.ok) {
      throw new CleanupError(
        `Scenario cleanup failed: ${errors.join("; ")}`,
        result,
      );
    }

    return result;
  }

  return {
    trackChild,
    trackPid,
    discoverStateDirPids,
    cleanup,
    getTrackedPids: () => [...trackedPids.keys()],
  };
}
