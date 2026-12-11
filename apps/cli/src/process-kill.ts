import { spawnSync, type ChildProcess } from "node:child_process";

export interface KillProcessTreeResult {
  readonly killed: boolean;
  readonly method: "taskkill" | "pgroup" | "pid" | "already_exited";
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

export function killProcessTree(
  pid: number,
  child?: Pick<ChildProcess, "kill">,
): KillProcessTreeResult {
  if (!isProcessAlive(pid)) {
    return { killed: false, method: "already_exited" };
  }

  if (process.platform === "win32") {
    const res = spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 3000,
    });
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
