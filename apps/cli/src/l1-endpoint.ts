import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import {
  canonicalizeStateDir,
  computeSidHash,
  computeStateHash,
  defaultVerifyWindowsDirectoryAcl,
  deriveL1Endpoint,
  deriveL1UnixEndpoint,
  deriveL1WindowsEndpoint,
  ensureL1SocketDirectory,
  ensureSecureDirectory,
  L1EndpointError,
  resolveKernelStateDir,
  type DeriveL1EndpointDeps,
  type L1EndpointErrorCode,
  type L1EndpointInfo,
  type SecureDirectoryDeps,
} from "@ipab/host-client";

export {
  canonicalizeStateDir,
  computeSidHash,
  computeStateHash,
  defaultVerifyWindowsDirectoryAcl,
  deriveL1Endpoint,
  deriveL1UnixEndpoint,
  deriveL1WindowsEndpoint,
  ensureL1SocketDirectory,
  ensureSecureDirectory,
  L1EndpointError,
  resolveKernelStateDir,
  type DeriveL1EndpointDeps,
  type L1EndpointErrorCode,
  type L1EndpointInfo,
  type SecureDirectoryDeps,
};

const L1_LOCK_FILENAME = "l1-host.lock";
const POSIX_LOCK_MODE = 0o600;

export interface WorkbenchLockMetadata {
  readonly pid: number;
  readonly workbenchRunId: string;
  readonly acquiredAt: string;
}

export interface WorkbenchLockHandle {
  readonly lockPath: string;
  readonly workbenchRunId: string;
  readonly pid: number;
  readonly acquiredAt: string;
  release: () => Promise<void>;
}

export interface AcquireWorkbenchLockOptions {
  readonly workbenchRunId?: string;
  readonly pid?: number;
  readonly reclaimStale?: boolean;
  readonly verifyDirectory?: boolean;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly now?: () => string;
  readonly directoryDeps?: SecureDirectoryDeps;
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to another privilege context.
    return code === "EPERM";
  }
}

export function getWorkbenchLockPath(stateDir: string): string {
  return path.join(resolveKernelStateDir(stateDir), L1_LOCK_FILENAME);
}

function parseLockMetadata(raw: string): WorkbenchLockMetadata | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.workbenchRunId === "string" &&
      parsed.workbenchRunId.length > 0 &&
      typeof parsed.acquiredAt === "string"
    ) {
      return {
        pid: parsed.pid,
        workbenchRunId: parsed.workbenchRunId,
        acquiredAt: parsed.acquiredAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Acquire the exclusive L1 workbench lock (`l1-host.lock`), strictly separate from L0's lock file.
 * Uses atomic `O_CREAT | O_EXCL` (`wx`) and reclaims stale locks only when the owning PID is confirmed dead.
 */
export async function acquireWorkbenchLock(
  stateDirInput: string,
  options: AcquireWorkbenchLockOptions = {},
): Promise<WorkbenchLockHandle> {
  const stateDir = resolveKernelStateDir(stateDirInput);
  if (options.verifyDirectory !== false) {
    await ensureSecureDirectory(stateDir, options.directoryDeps);
  } else {
    await mkdir(stateDir, { recursive: true });
  }

  const lockPath = getWorkbenchLockPath(stateDir);
  const workbenchRunId = options.workbenchRunId ?? randomUUID();
  const pid = options.pid ?? process.pid;
  const acquiredAt = (options.now ?? (() => new Date().toISOString()))();
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const reclaimStale = options.reclaimStale ?? true;

  const metadata: WorkbenchLockMetadata = { pid, workbenchRunId, acquiredAt };
  const payload = `${JSON.stringify(metadata)}\n`;

  const tryCreate = async (): Promise<boolean> => {
    try {
      const handle = await open(lockPath, "wx", POSIX_LOCK_MODE);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw err;
    }
  };

  if (!(await tryCreate())) {
    let existing: WorkbenchLockMetadata | null = null;
    try {
      const raw = await readFile(lockPath, "utf8");
      existing = parseLockMetadata(raw);
    } catch {
      // Unreadable lock file is treated as unknown owner.
    }

    if (
      reclaimStale &&
      existing !== null &&
      existing.pid !== pid &&
      !isProcessAlive(existing.pid)
    ) {
      try {
        await unlink(lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new L1EndpointError(
            "LOCK_HELD",
            `Failed to clear stale L1 workbench lock at ${lockPath}.`,
          );
        }
      }
      if (!(await tryCreate())) {
        throw new L1EndpointError(
          "LOCK_HELD",
          `L1 workbench lock at ${lockPath} was claimed concurrently.`,
        );
      }
    } else {
      const ownerDesc = existing
        ? `pid ${String(existing.pid)} (run ${existing.workbenchRunId})`
        : "unknown owner";
      throw new L1EndpointError(
        "LOCK_HELD",
        `L1 workbench lock at ${lockPath} is already held by ${ownerDesc}.`,
      );
    }
  }

  let released = false;
  return {
    lockPath,
    workbenchRunId,
    pid,
    acquiredAt,
    release: async () => {
      if (released) return;
      released = true;
      try {
        const raw = await readFile(lockPath, "utf8");
        const current = parseLockMetadata(raw);
        if (current && current.workbenchRunId === workbenchRunId) {
          await unlink(lockPath);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
    },
  };
}
