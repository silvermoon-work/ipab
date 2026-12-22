import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { chmod, lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { UnixEndpointOptions } from "./host-types.js";

const execFileAsync = promisify(execFile);

const WIN_KERNEL_PIPE_PATTERN =
  /^\\\\\.\\pipe\\ipab-([0-9a-f]{64})-([0-9a-f]{32})$/;
const POSIX_DIR_MODE = 0o700;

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

export function resolveKernelStateDir(stateDir: string): string {
  if (stateDir.trim().length === 0) {
    throw new Error("State directory path must not be empty.");
  }
  if (stateDir.includes("\0")) {
    throw new Error("State directory path must not contain NUL bytes.");
  }
  return path.resolve(stateDir);
}

/**
 * Compute `stateHash = lowerHex(SHA-256(UTF8(canonicalDir)))[0:32]` (128-bit prefix),
 * matching L0 ABI §2.1 byte-for-byte.
 */
export function computeStateHash(canonicalDir: string): string {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(canonicalDir, "utf8"))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Compute `sidHash = lowerHex(SHA-256(UTF8(userSid)))` (full 64-char SHA-256 hex),
 * matching L0 ABI §2.1 byte-for-byte.
 */
export function computeSidHash(userSid: string): string {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(userSid, "utf8"))
    .digest("hex");
}

function queryWindowsCanonicalAndSid(stateDir: string): {
  canonical: string;
  sid: string;
} {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false, $true)",
    'Add-Type -TypeDefinition @"',
    "using System; using System.Runtime.InteropServices; using System.Text;",
    "public static class IpabWin32 {",
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern uint GetFinalPathNameByHandleW(IntPtr hFile, StringBuilder lpszFilePath, uint cchFilePath, uint dwFlags);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);',
    "}",
    '"@',
    "$h = [IpabWin32]::CreateFileW($env:IPAB_STATE_DIR_INPUT, 0x120089, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)",
    "if ($h -eq [IntPtr](-1)) { throw 'Failed to open Windows state directory handle' }",
    "try {",
    "  $need = [IpabWin32]::GetFinalPathNameByHandleW($h, $null, 0, 1)",
    "  if ($need -eq 0) { throw 'GetFinalPathNameByHandleW failed' }",
    "  $sb = New-Object System.Text.StringBuilder ([int]$need)",
    "  $written = [IpabWin32]::GetFinalPathNameByHandleW($h, $sb, $need, 1)",
    "  $canon = $sb.ToString(0, [int]$written)",
    "  if ($canon.EndsWith('\\') -and -not $canon.EndsWith('}\\')) { $canon = $canon.TrimEnd('\\') }",
    "  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    '  [Console]::WriteLine($canon + "`n" + $sid)',
    "} finally { [void][IpabWin32]::CloseHandle($h) }",
  ].join("\n");
  const stdout = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, IPAB_STATE_DIR_INPUT: stateDir },
    },
  ).trim();
  const [canonical, sid] = stdout.split(/\r?\n/);
  if (!canonical || !sid) {
    throw new Error(
      "Failed to derive Windows canonical state directory and user SID",
    );
  }
  return { canonical, sid };
}

/**
 * Canonicalize an existing state directory path per ABI §2.1.
 */
export function canonicalizeStateDir(stateDir: string): string {
  if (stateDir.includes("\0")) {
    throw new Error("State directory path must not contain NUL bytes");
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(stateDir);
  } catch (err) {
    throw new Error(
      `State directory does not exist or is inaccessible: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!stat.isDirectory()) {
    throw new Error(`State directory path is not a directory: ${stateDir}`);
  }
  if (process.platform === "win32") {
    return queryWindowsCanonicalAndSid(stateDir).canonical;
  }
  const real = new TextDecoder("utf-8", { fatal: true }).decode(
    fs.realpathSync.native(stateDir, { encoding: "buffer" }),
  );
  return real.length > 1 ? real.replace(/\/+$/, "") : real;
}

function defaultDeriveWindowsEndpointInfo(stateDir: string): {
  canonical: string;
  sid: string;
} {
  if (!fs.statSync(stateDir).isDirectory()) {
    throw new Error(`State directory path is not a directory: ${stateDir}`);
  }
  return queryWindowsCanonicalAndSid(stateDir);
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
    if (deps.deriveKernelEndpointFn) {
      const kernelEndpoint = deps.deriveKernelEndpointFn(stateDir);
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

    const { canonical, sid } = defaultDeriveWindowsEndpointInfo(stateDir);
    const stateHash = computeStateHash(canonical);
    const endpoint = deriveL1WindowsEndpoint(canonical, sid);
    return {
      stateDir,
      canonicalDir: deps.canonicalize ? deps.canonicalize(stateDir) : canonical,
      stateHash,
      endpoint,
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

const WIN_VERIFY_ACL_PS_BODY = `
$item = Get-Item -LiteralPath $dir -Force
if (-not $item.PSIsContainer) { throw "NOT_DIRECTORY" }
if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_REJECTED" }
$acl = Get-Acl -LiteralPath $dir
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ownerObj = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
if ($null -eq $ownerObj) { throw "OWNER_MISSING" }
$ownerSid = $ownerObj.Value
if ($ownerSid -ne $currentSid) { throw "OWNER_MISMATCH:$ownerSid" }
$rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
if ($null -eq $rules -or $rules.Count -eq 0) { throw "EMPTY_DACL" }
$fullMask = [int][System.Security.AccessControl.FileSystemRights]::FullControl
$bothInherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
$hasValidCurrentFull = $false
foreach ($rule in $rules) {
  $sid = $rule.IdentityReference.Value
  if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny) {
    throw "DENY_ACE:$sid"
  }
  if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
    throw "UNEXPECTED_ACE_TYPE:$sid"
  }
  if ($sid -ne $currentSid) {
    throw "OTHER_PRINCIPAL_ACE:$sid"
  }
  $rightsInt = [int]$rule.FileSystemRights
  $hasFull = (($rightsInt -band $fullMask) -eq $fullMask)
  $hasInherit = (($rule.InheritanceFlags -band $bothInherit) -eq $bothInherit)
  $noSpecialProp = ($rule.PropagationFlags -eq [System.Security.AccessControl.PropagationFlags]::None)
  if ($hasFull -and $hasInherit -and $noSpecialProp) {
    $hasValidCurrentFull = $true
  }
}
if (-not $hasValidCurrentFull) { throw "MISSING_OWNER_FULL_CONTROL" }
`;

function mapWindowsAclError(dirPath: string, err: unknown): L1EndpointError {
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
    return new L1EndpointError(
      "SYMLINK_REJECTED",
      `Refusing reparse point / symlink directory: ${dirPath}`,
    );
  }
  if (stderr.includes("NOT_DIRECTORY")) {
    return new L1EndpointError(
      "INSECURE_DIRECTORY",
      `Expected a directory at ${dirPath}.`,
    );
  }
  return new L1EndpointError(
    "ACL_VIOLATION",
    `Windows directory ACL check failed for ${dirPath}: ${stderr.trim()}`,
  );
}

/**
 * Verify Windows directory ownership and DACL via PowerShell `Get-Acl`.
 * Rejects reparse points/symlinks, verifies owner equals the current user SID,
 * and requires exclusive inheritable FullControl (OI|CI, PropagationFlags=None)
 * for the current user with no other principals or Deny ACEs.
 */
export async function defaultVerifyWindowsDirectoryAcl(
  dirPath: string,
): Promise<void> {
  const psScript = `$ErrorActionPreference = 'Stop'\n$dir = $env:IPAB_L1_DIR\n${WIN_VERIFY_ACL_PS_BODY}`;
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
    throw mapWindowsAclError(dirPath, err);
  }
}

async function defaultEnsureWindowsSecureDirectory(
  dirPath: string,
): Promise<void> {
  const psScript = `
$ErrorActionPreference = 'Stop'
$dir = $env:IPAB_L1_DIR
$currentSidObj = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$existingTarget = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
if ($null -eq $existingTarget) {
  $toCreate = New-Object System.Collections.Generic.List[string]
  $cursor = $dir
  while ($cursor -and $null -eq (Get-Item -LiteralPath $cursor -Force -ErrorAction SilentlyContinue)) {
    $toCreate.Add($cursor)
    $parent = Split-Path -Parent $cursor
    if (-not $parent -or $parent -eq $cursor) { break }
    $cursor = $parent
  }
  $anchorItem = if ($cursor) { Get-Item -LiteralPath $cursor -Force -ErrorAction SilentlyContinue } else { $null }
  if ($null -eq $anchorItem) { throw "MISSING_ROOT_ANCHOR" }
  if (-not $anchorItem.PSIsContainer) { throw "NOT_DIRECTORY" }
  if ($anchorItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_REJECTED" }
  $sec = New-Object System.Security.AccessControl.DirectorySecurity
  $sec.SetOwner($currentSidObj)
  $sec.SetAccessRuleProtection($true, $false)
  $bothInherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
    $currentSidObj,
    [System.Security.AccessControl.FileSystemRights]::FullControl,
    $bothInherit,
    [System.Security.AccessControl.PropagationFlags]::None,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
  $sec.AddAccessRule($rule)
  for ($i = $toCreate.Count - 1; $i -ge 0; $i--) {
    $seg = $toCreate[$i]
    $segItem = Get-Item -LiteralPath $seg -Force -ErrorAction SilentlyContinue
    if ($null -ne $segItem) {
      if (-not $segItem.PSIsContainer) { throw "NOT_DIRECTORY" }
      if ($segItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_REJECTED" }
      continue
    }
    [void][System.IO.Directory]::CreateDirectory($seg, $sec)
  }
}
${WIN_VERIFY_ACL_PS_BODY}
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
    throw mapWindowsAclError(dirPath, err);
  }
}

/**
 * Create (if missing) and verify a private directory for L1 host state or Unix socket.
 * - POSIX: rejects symlinks, verifies owner === euid, verifies mode 0700 (no group/other bits).
 * - Windows: atomically creates missing directories with a controlled current-user exclusive
 *   inheritable FullControl security descriptor, and verifies non-reparse ownership and DACL
 *   read-only on existing directories without implicitly repairing them.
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

  if (platform === "win32" && !deps.verifyWindowsAcl) {
    if (!existed) {
      await defaultEnsureWindowsSecureDirectory(dirPath);
      return dirPath;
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
    await defaultVerifyWindowsDirectoryAcl(dirPath);
    return dirPath;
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
    await deps.verifyWindowsAcl!(dirPath);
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
