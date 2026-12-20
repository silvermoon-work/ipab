import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { chmod, lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  canonicalizeStateDir,
  computeSidHash,
  computeStateHash,
  deriveEndpoint,
  type UnixEndpointOptions,
} from "@ipab/kernel-client";
import { resolveKernelStateDir } from "./kernel-host.js";

const execFileAsync = promisify(execFile);

const WIN_KERNEL_PIPE_PATTERN =
  /^\\\\\.\\pipe\\ipab-([0-9a-f]{64})-([0-9a-f]{32})$/;
const L1_LOCK_FILENAME = "l1-host.lock";
const POSIX_DIR_MODE = 0o700;
const POSIX_LOCK_MODE = 0o600;

export type L1EndpointErrorCode =
  | "INVALID_PATH"
  | "INSECURE_DIRECTORY"
  | "SYMLINK_REJECTED"
  | "ACL_VIOLATION"
  | "LOCK_HELD"
  | "ENDPOINT_TOO_LONG";

export class L1EndpointError extends Error {
  readonly code: L1EndpointErrorCode;

  constructor(code: L1EndpointErrorCode, message: string) {
    super(message);
    this.name = "L1EndpointError";
    this.code = code;
  }
}

export interface L1EndpointInfo {
  readonly stateDir: string;
  readonly canonicalDir: string;
  readonly stateHash: string;
  readonly endpoint: string;
}

export interface DeriveL1EndpointDeps {
  readonly platform?: NodeJS.Platform;
  readonly geteuid?: () => number;
  readonly canonicalize?: (stateDir: string) => string;
  readonly deriveKernelEndpointFn?: (stateDir: string) => string;
  readonly pathExists?: (p: string) => boolean;
}

export interface SecureDirectoryDeps {
  readonly platform?: NodeJS.Platform;
  readonly geteuid?: () => number;
  readonly verifyWindowsAcl?: (dirPath: string) => Promise<void>;
}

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

/**
 * Pure deterministic Unix Domain Socket endpoint derivation for L1 host shell.
 * Separate from L0 (`<stateHash>.sock`) by using `<stateHash>-host.sock`.
 */
export function deriveL1UnixEndpoint(
  canonicalDir: string,
  options: UnixEndpointOptions,
): string {
  const stateHash = computeStateHash(canonicalDir);
  let sockPath: string;
  let maxLen: number;

  if (options.platform === "darwin") {
    sockPath = `/private/tmp/ipab-${String(options.euid)}/${stateHash}-host.sock`;
    maxLen = 104;
  } else if (options.platform === "linux") {
    const base = options.runUserExists
      ? `/run/user/${String(options.euid)}/ipab`
      : `/tmp/ipab-${String(options.euid)}`;
    sockPath = `${base}/${stateHash}-host.sock`;
    maxLen = 108;
  } else {
    sockPath = `/tmp/ipab-${String(options.euid)}/${stateHash}-host.sock`;
    maxLen = 104;
  }

  if (Buffer.byteLength(sockPath, "utf8") + 1 > maxLen) {
    throw new L1EndpointError(
      "ENDPOINT_TOO_LONG",
      `Derived L1 Unix socket path exceeds platform sun_path limit (${String(maxLen)} bytes): ${sockPath}`,
    );
  }
  return sockPath;
}

/**
 * Pure deterministic Windows Named Pipe endpoint derivation for L1 host shell.
 * Format: `\\.\pipe\ipab-host-<sidHash>-<stateHash>` (distinct from L0 `ipab-<sidHash>-<stateHash>`).
 */
export function deriveL1WindowsEndpoint(
  canonicalDir: string,
  userSid: string,
): string {
  const stateHash = computeStateHash(canonicalDir);
  const sidHash = computeSidHash(userSid);
  return `\\\\.\\pipe\\ipab-host-${sidHash}-${stateHash}`;
}

function defaultPathExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    throw new L1EndpointError(
      "INSECURE_DIRECTORY",
      `Runtime directory inaccessible (${p}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Derive the deterministic L1 host shell endpoint and `stateHash` for an existing `stateDir`.
 */
export function deriveL1Endpoint(
  stateDirInput: string,
  deps: DeriveL1EndpointDeps = {},
): L1EndpointInfo {
  const stateDir = resolveKernelStateDir(stateDirInput);
  const platform = deps.platform ?? process.platform;

  if (platform === "win32") {
    const kernelEndpoint = (deps.deriveKernelEndpointFn ?? deriveEndpoint)(
      stateDir,
    );
    const match = WIN_KERNEL_PIPE_PATTERN.exec(kernelEndpoint);
    if (!match) {
      throw new L1EndpointError(
        "INVALID_PATH",
        `Unexpected Windows kernel endpoint format: ${kernelEndpoint}`,
      );
    }
    const sidHash = match[1]!;
    const stateHash = match[2]!;
    const canonicalDir = deps.canonicalize
      ? deps.canonicalize(stateDir)
      : stateDir;
    return {
      stateDir,
      canonicalDir,
      stateHash,
      endpoint: `\\\\.\\pipe\\ipab-host-${sidHash}-${stateHash}`,
    };
  }

  const canonicalDir = (deps.canonicalize ?? canonicalizeStateDir)(stateDir);
  const geteuid = "geteuid" in deps ? deps.geteuid : process.geteuid;
  if (typeof geteuid !== "function") {
    throw new L1EndpointError(
      "INVALID_PATH",
      "process.geteuid() is unavailable on this Unix platform.",
    );
  }
  const euid = geteuid();
  const pathExists = deps.pathExists ?? defaultPathExists;
  const runUserExists =
    platform === "linux" ? pathExists(`/run/user/${String(euid)}`) : false;
  const stateHash = computeStateHash(canonicalDir);
  const endpoint = deriveL1UnixEndpoint(canonicalDir, {
    platform,
    euid,
    runUserExists,
  });

  return {
    stateDir,
    canonicalDir,
    stateHash,
    endpoint,
  };
}

/**
 * Verify Windows directory ownership and DACL via PowerShell `Get-Acl`.
 * Rejects reparse points/symlinks and ensures the owner matches the current user SID.
 */
export async function defaultVerifyWindowsDirectoryAcl(
  dirPath: string,
): Promise<void> {
  const psScript = `
$ErrorActionPreference = 'Stop'
$dir = $env:IPAB_L1_DIR
$item = Get-Item -LiteralPath $dir -Force
if (-not $item.PSIsContainer) { throw "NOT_DIRECTORY" }
if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_REJECTED" }
$acl = Get-Acl -LiteralPath $dir
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
if ($ownerSid -ne $currentSid) { throw "OWNER_MISMATCH:$ownerSid" }
$hasCurrentFull = $false
foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
  if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) {
    $sid = $rule.IdentityReference.Value
    if ($sid -eq $currentSid -and ($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl)) {
      $hasCurrentFull = $true
    }
    if ($sid -eq 'S-1-1-0' -or $sid -eq 'S-1-5-11' -or $sid -eq 'S-1-5-32-545') {
      if ($rule.FileSystemRights -band ([System.Security.AccessControl.FileSystemRights]::Write -bor [System.Security.AccessControl.FileSystemRights]::Modify -bor [System.Security.AccessControl.FileSystemRights]::FullControl)) {
        throw "BROAD_WRITE_ACE:$sid"
      }
    }
  }
}
if (-not $hasCurrentFull) { throw "MISSING_OWNER_FULL_CONTROL" }
`;
  try {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      {
        windowsHide: true,
        env: { ...process.env, IPAB_L1_DIR: dirPath },
      },
    );
  } catch (err) {
    const stderr =
      typeof err === "object" &&
      err !== null &&
      "stderr" in err &&
      typeof (err as { stderr?: unknown }).stderr === "string"
        ? (err as { stderr: string }).stderr
        : err instanceof Error
          ? err.message
          : String(err);
    if (stderr.includes("SYMLINK_REJECTED")) {
      throw new L1EndpointError(
        "SYMLINK_REJECTED",
        `Refusing reparse point / symlink directory: ${dirPath}`,
      );
    }
    throw new L1EndpointError(
      "ACL_VIOLATION",
      `Windows directory ACL check failed for ${dirPath}: ${stderr.trim()}`,
    );
  }
}

/**
 * Create (if missing) and verify a private directory for L1 host state or Unix socket.
 * - POSIX: rejects symlinks, verifies owner === euid, verifies mode 0700 (no group/other bits).
 * - Windows: verifies non-reparse directory owned by current user without broad write ACEs.
 */
export async function ensureSecureDirectory(
  dirPathInput: string,
  deps: SecureDirectoryDeps = {},
): Promise<string> {
  const dirPath = resolveKernelStateDir(dirPathInput);
  const platform = deps.platform ?? process.platform;

  let existed = true;
  try {
    await lstat(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      existed = false;
    } else {
      throw new L1EndpointError(
        "INSECURE_DIRECTORY",
        `Cannot inspect directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!existed) {
    await mkdir(dirPath, {
      recursive: true,
      mode: platform === "win32" ? undefined : POSIX_DIR_MODE,
    });
    if (platform !== "win32") {
      await chmod(dirPath, POSIX_DIR_MODE);
    }
  }

  const stat = await lstat(dirPath);
  if (stat.isSymbolicLink()) {
    throw new L1EndpointError(
      "SYMLINK_REJECTED",
      `Refusing symlink directory: ${dirPath}`,
    );
  }
  if (!stat.isDirectory()) {
    throw new L1EndpointError(
      "INSECURE_DIRECTORY",
      `Expected a directory at ${dirPath}.`,
    );
  }

  if (platform === "win32") {
    const verifyWindowsAcl =
      deps.verifyWindowsAcl ?? defaultVerifyWindowsDirectoryAcl;
    await verifyWindowsAcl(dirPath);
    return dirPath;
  }

  const geteuid = deps.geteuid ?? process.geteuid;
  if (typeof geteuid === "function" && stat.uid !== geteuid()) {
    throw new L1EndpointError(
      "INSECURE_DIRECTORY",
      `Directory ${dirPath} is owned by uid ${String(stat.uid)}, expected ${String(geteuid())}.`,
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new L1EndpointError(
      "INSECURE_DIRECTORY",
      `Directory ${dirPath} has overly broad permissions (${(stat.mode & 0o777).toString(8)}); expected 0700.`,
    );
  }
  return dirPath;
}

/**
 * Ensure the parent directory of a POSIX L1 socket path is private (`0700`).
 * On Windows named pipes (`\\.\pipe\...`), this is a no-op.
 */
export async function ensureL1SocketDirectory(
  endpoint: string,
  deps: SecureDirectoryDeps = {},
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32" || endpoint.startsWith("\\\\.\\pipe\\")) {
    return;
  }
  const parentDir = path.dirname(endpoint);
  await ensureSecureDirectory(parentDir, deps);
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
