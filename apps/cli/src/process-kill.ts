import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";

export interface KillProcessTreeResult {
  readonly killed: boolean;
  readonly method: "taskkill" | "pgroup" | "pid" | "already_exited";
}

export interface KillProcessTreeOptions {
  readonly timeoutMs?: number;
  readonly pollTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

const DEFAULT_TASKKILL_TIMEOUT_MS = 3000;
const DEFAULT_EXIT_POLL_TIMEOUT_MS = 500;
const DEFAULT_EXIT_POLL_INTERVAL_MS = 25;

export function windowsTaskkillPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const root = env.SystemRoot || env.WINDIR || "C:\\Windows";
  return join(root, "System32", "taskkill.exe");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function waitForProcessExit(
  pid: number,
  timeoutMs = DEFAULT_EXIT_POLL_TIMEOUT_MS,
  intervalMs = DEFAULT_EXIT_POLL_INTERVAL_MS,
  checkAlive: (pid: number) => boolean = isProcessAlive,
): Promise<boolean> {
  if (!checkAlive(pid)) return true;
  if (timeoutMs <= 0) return false;
  const deadline = Date.now() + timeoutMs;
  const step = Math.max(5, Math.min(intervalMs, timeoutMs));
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, step);
      timer.unref();
    });
    if (!checkAlive(pid)) return true;
  }
  return !checkAlive(pid);
}

function runTaskkillAsync(pid: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let helper: ChildProcess;
    try {
      helper = spawn(windowsTaskkillPath(), ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        helper.kill("SIGKILL");
      } catch {
        // Helper already exited.
      }
      finish(false);
    }, timeoutMs);
    timer.unref();
    helper.once("error", () => {
      finish(false);
    });
    helper.once("close", (code) => {
      finish(code === 0);
    });
  });
}

export async function killProcessTreeAsync(
  pid: number,
  child?: Pick<ChildProcess, "kill">,
  options: KillProcessTreeOptions = {},
): Promise<KillProcessTreeResult> {
  if (!isProcessAlive(pid)) {
    return { killed: false, method: "already_exited" };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TASKKILL_TIMEOUT_MS;
  const pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_EXIT_POLL_TIMEOUT_MS;
  const pollIntervalMs =
    options.pollIntervalMs ?? DEFAULT_EXIT_POLL_INTERVAL_MS;

  if (process.platform === "win32") {
    const taskkillOk = await runTaskkillAsync(pid, timeoutMs);
    if (!taskkillOk || isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    }
    try {
      child?.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
    await waitForProcessExit(pid, pollTimeoutMs, pollIntervalMs);
    return { killed: true, method: "taskkill" };
  }

  let method: "pgroup" | "pid" = "pgroup";
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EPERM") {
      method = "pid";
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    } else {
      throw error;
    }
  }
  try {
    child?.kill("SIGKILL");
  } catch {
    // Child already exited.
  }
  await waitForProcessExit(pid, pollTimeoutMs, pollIntervalMs);
  return { killed: true, method };
}

export function killProcessTree(
  pid: number,
  child?: Pick<ChildProcess, "kill">,
): KillProcessTreeResult {
  if (!isProcessAlive(pid)) {
    return { killed: false, method: "already_exited" };
  }

  if (process.platform === "win32") {
    const res = spawnSync(
      windowsTaskkillPath(),
      ["/PID", String(pid), "/T", "/F"],
      {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
        timeout: DEFAULT_TASKKILL_TIMEOUT_MS,
      },
    );
    if (res.error || res.status !== 0 || isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    }
    try {
      child?.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
    return { killed: true, method: "taskkill" };
  }

  let method: "pgroup" | "pid" = "pgroup";
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EPERM") {
      method = "pid";
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    } else {
      throw error;
    }
  }
  try {
    child?.kill("SIGKILL");
  } catch {
    // Child already exited.
  }
  return { killed: true, method };
}
