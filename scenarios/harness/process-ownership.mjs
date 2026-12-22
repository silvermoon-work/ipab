import { access, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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

async function readLockPid(stateDir, filename = "l1-host.lock") {
  try {
    const raw = await readFile(path.join(stateDir, filename), "utf8");
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return parsed.pid;
    }
  } catch {
    // Lock file absent or already removed.
  }
  return null;
}

async function readKernelPidFiles(stateDir) {
  const results = [];
  let entries;
  try {
    entries = await readdir(stateDir);
  } catch {
    return results;
  }

  for (const entry of entries) {
    const perPidMatch = /^l1-kernel-(\d+)\.pid$/.exec(entry);
    if (!perPidMatch && entry !== "l1-kernel.pid") {
      continue;
    }

    try {
      const raw = (await readFile(path.join(stateDir, entry), "utf8")).trim();
      if (/^\d+$/.test(raw)) {
        const pid = Number.parseInt(raw, 10);
        if (Number.isInteger(pid) && pid > 0) {
          results.push({ pid, source: entry });
          continue;
        }
      }
    } catch {
      // PID file absent or removed concurrently.
    }

    if (perPidMatch) {
      const fallbackPid = Number.parseInt(perPidMatch[1], 10);
      if (Number.isInteger(fallbackPid) && fallbackPid > 0) {
        results.push({ pid: fallbackPid, source: entry });
      }
    }
  }

  return results;
}

async function readSqliteKernelPid(stateDir) {
  const dbPath = path.join(stateDir, "l1-host.sqlite");
  try {
    await access(dbPath);
  } catch {
    return { pid: null, error: null };
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare(
        "SELECT kernel_pid FROM workspace WHERE kernel_pid IS NOT NULL LIMIT 1",
      )
      .get();
    const pid =
      row && typeof row.kernel_pid === "number" ? row.kernel_pid : null;
    if (pid !== null && Number.isInteger(pid) && pid > 0) {
      return { pid, error: null };
    }
    return { pid: null, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such table:\s*workspace/i.test(msg)) {
      return { pid: null, error: null };
    }
    return {
      pid: null,
      error: `Failed to read kernel_pid from ${dbPath}: ${msg}`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

function isHostNotRunningResult(res) {
  if (!res || res.timedOut) return false;
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  return (
    /\bHOST_NOT_RUNNING\b/.test(combined) ||
    /L1 host is not running/i.test(combined)
  );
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
    const discoveryErrors = [];
    if (!stateDir) return discoveryErrors;

    const lockPid = await readLockPid(stateDir, "l1-host.lock");
    if (lockPid !== null) {
      trackPid(lockPid, "l1-host.lock");
    }

    const workbenchLockPid = await readLockPid(stateDir, "l1-workbench.lock");
    if (workbenchLockPid !== null) {
      trackPid(workbenchLockPid, "l1-workbench.lock");
    }

    const kernelPidFiles = await readKernelPidFiles(stateDir);
    for (const { pid, source } of kernelPidFiles) {
      trackPid(pid, source);
    }

    const sqliteRes = await readSqliteKernelPid(stateDir);
    if (sqliteRes.pid !== null) {
      trackPid(sqliteRes.pid, "l1-host.sqlite:kernel_pid");
    }
    if (sqliteRes.error) {
      discoveryErrors.push(sqliteRes.error);
    }

    // Query running host status to learn managed kernel PID before requesting
    // graceful shutdown. Distinguish confirmed HOST_NOT_RUNNING from timeout /
    // unexpected failure so we never silently assume zero residuals.
    try {
      const statusRes = await execFn(
        ["--state-dir", stateDir, "host", "status", "--json"],
        {
          cwd: rootDir,
          env,
          cliBinPath,
          timeoutMs: process.platform === "win32" ? 10_000 : 3_000,
        },
      );
      if (statusRes.timedOut) {
        discoveryErrors.push(
          "host status timed out while discovering managed processes",
        );
      } else if (statusRes.exitCode === 0) {
        const trimmed = (statusRes.stdout ?? "").trim();
        if (trimmed.length === 0) {
          discoveryErrors.push("host status returned empty stdout");
        } else {
          try {
            const parsed = JSON.parse(trimmed);
            const kernelPid = parsed?.watchdog?.pid;
            if (
              typeof kernelPid === "number" &&
              Number.isInteger(kernelPid) &&
              kernelPid > 0
            ) {
              trackPid(kernelPid, "ipab-kernel");
            }
          } catch (parseErr) {
            discoveryErrors.push(
              `host status returned invalid JSON: ${
                parseErr instanceof Error ? parseErr.message : String(parseErr)
              }`,
            );
          }
        }
      } else if (!isHostNotRunningResult(statusRes)) {
        const detail = (statusRes.stderr || statusRes.stdout || "").trim();
        discoveryErrors.push(
          `host status failed with exitCode=${String(statusRes.exitCode)}${
            detail ? `: ${detail}` : ""
          }`,
        );
      }
    } catch (err) {
      discoveryErrors.push(
        `host status threw during discovery: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    return discoveryErrors;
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
    const discoveryErrors = await discoverStateDirPids();
    errors.push(...discoveryErrors);

    // 2. Prefer graceful product shutdown via `ipab --state-dir <dir> host stop --json`.
    if (stateDir) {
      hostStopAttempted = true;
      try {
        if (typeof stopHostFn === "function") {
          await stopHostFn({ stateDir, env, timeoutMs: graceMs });
          hostStopExitCode = 0;
        } else {
          const stopRes = await execFn(
            ["--state-dir", stateDir, "host", "stop", "--json"],
            {
              cwd: rootDir,
              env,
              cliBinPath,
              timeoutMs: Math.min(
                process.platform === "win32" ? 10_000 : 5_000,
                timeoutMs,
              ),
            },
          );
          hostStopExitCode = stopRes.exitCode;
          if (stopRes.timedOut) {
            errors.push("host stop timed out during cleanup");
          } else if (
            stopRes.exitCode !== 0 &&
            !isHostNotRunningResult(stopRes)
          ) {
            const detail = (stopRes.stderr || stopRes.stdout || "").trim();
            errors.push(
              `host stop failed with exitCode=${String(stopRes.exitCode)}${
                detail ? `: ${detail}` : ""
              }`,
            );
          }
        }
      } catch (err) {
        errors.push(
          `host stop failed: ${err instanceof Error ? err.message : String(err)}`,
        );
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
    // Skip ChildProcess instances already reaped by Node (exitCode/signalCode set)
    // to avoid false positives from aggressive OS PID reuse on Windows.
    const residualPids = [];
    for (const [pid, label] of trackedPids.entries()) {
      const childEntry = trackedChildren.get(pid);
      if (
        childEntry &&
        (childEntry.child.exitCode !== null ||
          childEntry.child.signalCode !== null)
      ) {
        continue;
      }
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
