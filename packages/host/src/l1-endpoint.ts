import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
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
import { withLocalStartGate } from "./local-start-gate.js";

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
  readonly serialize?: boolean;
  readonly beforeReclaim?: () => Promise<void>;
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to another privilege context.
    return code !== "ESRCH";
  }
}

export function getWorkbenchLockPath(stateDir: string): string {
  return path.join(resolveKernelStateDir(stateDir), L1_LOCK_FILENAME);
}

export type WorkbenchLockInspection =
  | { readonly status: "missing"; readonly lockPath: string }
  | {
      readonly status: "live";
      readonly lockPath: string;
      readonly metadata: WorkbenchLockMetadata;
    }
  | {
      readonly status: "stale";
      readonly lockPath: string;
      readonly metadata: WorkbenchLockMetadata;
    }
  | {
      readonly status: "malformed";
      readonly lockPath: string;
      readonly reason: string;
    }
  | {
      readonly status: "unreadable";
      readonly lockPath: string;
      readonly code?: string;
      readonly reason: string;
    };

export function parseWorkbenchLockMetadata(
  raw: string,
): WorkbenchLockMetadata | null {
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
 * Read-only diagnostic inspection of `l1-host.lock` and its owning PID liveness.
 * Never creates, modifies, or reclaims the lock file.
 * A `"live"` result is only a candidate signal (PID reuse or socket race is still possible),
 * never proof that the Host IPC endpoint is healthy.
 */
export async function inspectWorkbenchLock(
  stateDirInput: string,
  options?: { readonly isProcessAlive?: (pid: number) => boolean },
): Promise<WorkbenchLockInspection> {
  const lockPath = getWorkbenchLockPath(stateDirInput);
  const isProcessAlive = options?.isProcessAlive ?? defaultIsProcessAlive;
  let raw: string;
  try {
    const stat = await lstat(lockPath);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.platform !== "win32" &&
        (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0))
    ) {
      return {
        status: "unreadable",
        lockPath,
        reason: "Lock is not a private regular file.",
      };
    }
    raw = await readFile(lockPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing", lockPath };
    }
    return {
      status: "unreadable",
      lockPath,
      ...(code ? { code } : {}),
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  const metadata = parseWorkbenchLockMetadata(raw);
  if (!metadata) {
    return {
      status: "malformed",
      lockPath,
      reason: "Lock file does not contain valid WorkbenchLockMetadata JSON.",
    };
  }
  return isProcessAlive(metadata.pid)
    ? { status: "live", lockPath, metadata }
    : { status: "stale", lockPath, metadata };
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
  const gate = path.join(stateDir, "l1-lock-gate.sqlite");
  if (!options.serialize) return claimWorkbenchLock(stateDir, options);
  const lock = await withLocalStartGate(gate, () =>
    claimWorkbenchLock(stateDir, options),
  );
  return {
    ...lock,
    release: () => withLocalStartGate(gate, lock.release),
  };
}

async function claimWorkbenchLock(
  stateDir: string,
  options: AcquireWorkbenchLockOptions,
): Promise<WorkbenchLockHandle> {
  const lockPath = getWorkbenchLockPath(stateDir);
  const workbenchRunId = options.workbenchRunId ?? randomUUID();
  const pid = options.pid ?? process.pid;
  const acquiredAt = (options.now ?? (() => new Date().toISOString()))();
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const reclaimStale = options.reclaimStale ?? true;

  const metadata: WorkbenchLockMetadata = { pid, workbenchRunId, acquiredAt };
  const payload = `${JSON.stringify(metadata)}\n`;

  const tryCreate = async (): Promise<boolean> => {
    const temp = options.serialize
      ? `${lockPath}.${randomUUID()}.tmp`
      : lockPath;
    try {
      const handle = await open(temp, "wx", POSIX_LOCK_MODE);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (options.serialize) await link(temp, lockPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw err;
    } finally {
      if (options.serialize)
        await unlink(temp).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
    }
  };

  if (!(await tryCreate())) {
    const inspection = await inspectWorkbenchLock(stateDir, { isProcessAlive });
    const existing = "metadata" in inspection ? inspection.metadata : null;

    if (
      reclaimStale &&
      inspection.status === "stale" &&
      inspection.metadata.pid !== pid
    ) {
      await options.beforeReclaim?.();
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
        const current = parseWorkbenchLockMetadata(raw);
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
