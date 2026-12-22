import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { chmod, lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import type { UnixEndpointOptions } from "./host-types.js";
import {
  buildWindowsPowerShellEnv,
  ensureWindowsSecureDirectory,
  resolveWindowsSystemExecutable,
  verifyWindowsDirectoryAcl,
} from "./l1-windows-acl.js";

const WIN_KERNEL_PIPE_PATTERN =
  /^\\\\\.\\pipe\\ipab-([0-9a-f]{64})-([0-9a-f]{32})$/;
const WIN_VOLUME_GUID_PREFIX = /^\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\$/;
const WIN_VOLUME_GUID_PATH = /^\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\.*$/;
const WIN_DRIVE_PATH_PATTERN = /^(?:\\\\\?\\)?([A-Za-z]:\\)(.*)$/;
const WIN_WHOAMI_CSV_SID_PATTERN = /^"[^"]*","(S-1-[0-9-]+)"$/;
const POSIX_DIR_MODE = 0o700;

let cachedWindowsUserSid: string | null = null;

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
  readonly geteuid?: (() => number) | undefined;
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

export function parseWhoamiCsvSid(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const match = WIN_WHOAMI_CSV_SID_PATTERN.exec(firstLine);
  return match?.[1] ?? null;
}

export function formatWindowsVolumeCanonicalPath(
  realPath: string,
  resolveDriveVolume: (driveRoot: string) => string | null,
): string | null {
  if (WIN_VOLUME_GUID_PATH.test(realPath)) {
    return realPath.endsWith("\\") && !realPath.endsWith("}\\")
      ? realPath.replace(/\\+$/, "")
      : realPath;
  }
  const match = WIN_DRIVE_PATH_PATTERN.exec(realPath);
  if (!match) return null;
  const driveRoot = match[1]!.toUpperCase();
  const volumeGuid = resolveDriveVolume(driveRoot);
  if (!volumeGuid || !WIN_VOLUME_GUID_PREFIX.test(volumeGuid)) return null;
  const rest = match[2]!.replace(/\\+$/, "");
  return rest.length > 0 ? `${volumeGuid}${rest}` : volumeGuid;
}

function queryWindowsUserSidFast(): string | null {
  if (cachedWindowsUserSid) return cachedWindowsUserSid;
  try {
    const stdout = execFileSync(
      resolveWindowsSystemExecutable("whoami.exe"),
      ["/user", "/fo", "csv", "/nh"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const sid = parseWhoamiCsvSid(stdout);
    if (sid) cachedWindowsUserSid = sid;
    return sid;
  } catch {
    return null;
  }
}

export function resolveWindowsDriveVolumeFast(
  driveRoot: string,
  execMountvol: (file: string, args: readonly string[]) => string = (
    file,
    args,
  ) =>
    execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }),
): string | null {
  try {
    const vol = execMountvol(resolveWindowsSystemExecutable("mountvol.exe"), [
      driveRoot,
      "/L",
    ]).trim();
    return WIN_VOLUME_GUID_PREFIX.test(vol) ? vol : null;
  } catch {
    return null;
  }
}

function queryWindowsCanonicalAndSidViaPowerShell(stateDir: string): {
  canonical: string;
  sid: string;
} {
  // Fallback for UNC paths or non-drive-letter mount points where mountvol.exe
  // cannot map a DOS drive root to a Volume GUID.
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false, $true)",
    "$ab = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'IpabWin32Asm'), [Reflection.Emit.AssemblyBuilderAccess]::Run)",
    "$mb = $ab.DefineDynamicModule('IpabWin32Mod')",
    "$tb = $mb.DefineType('IpabWin32', 'Public, Abstract, Sealed')",
    "$ma = [Reflection.MethodAttributes]'Public, Static, PinvokeImpl'",
    "$cc = [Runtime.InteropServices.CallingConvention]::Winapi",
    "$cs = [Runtime.InteropServices.CharSet]::Unicode",
    "$ps = [Reflection.MethodImplAttributes]::PreserveSig",
    "$tb.DefinePInvokeMethod('CreateFileW', 'kernel32.dll', $ma, 'Standard', [IntPtr], @([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr]), $cc, $cs).SetImplementationFlags($ps)",
    "$tb.DefinePInvokeMethod('GetFinalPathNameByHandleW', 'kernel32.dll', $ma, 'Standard', [uint32], @([IntPtr], [Text.StringBuilder], [uint32], [uint32]), $cc, $cs).SetImplementationFlags($ps)",
    "$tb.DefinePInvokeMethod('CloseHandle', 'kernel32.dll', $ma, 'Standard', [bool], @([IntPtr]), $cc, $cs).SetImplementationFlags($ps)",
    "$t = $tb.CreateType()",
    "$h = $t::CreateFileW($env:IPAB_STATE_DIR_INPUT, [uint32]0x120089, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x02000000, [IntPtr]::Zero)",
    "if ($h -eq [IntPtr](-1)) { throw 'Failed to open Windows state directory handle' }",
    "try {",
    "  $need = $t::GetFinalPathNameByHandleW($h, $null, [uint32]0, [uint32]1)",
    "  if ($need -eq 0) { throw 'GetFinalPathNameByHandleW failed' }",
    "  $sb = New-Object System.Text.StringBuilder ([int]$need)",
    "  $written = $t::GetFinalPathNameByHandleW($h, $sb, $need, [uint32]1)",
    "  $canon = $sb.ToString(0, [int]$written)",
    "  if ($canon.EndsWith('\\') -and -not $canon.EndsWith('}\\')) { $canon = $canon.TrimEnd('\\') }",
    "  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    '  [Console]::WriteLine($canon + "`n" + $sid)',
    "} finally { [void]$t::CloseHandle($h) }",
  ].join("\n");
  const stdout = execFileSync(
    resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...buildWindowsPowerShellEnv(), IPAB_STATE_DIR_INPUT: stateDir },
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

export interface WindowsCanonicalAndSidDeps {
  readonly realpathSyncNative?: (path: string) => string;
  readonly resolveVolume?: (driveLetter: string) => string | null;
  readonly queryUserSid?: () => string | null;
  readonly fallback?: (stateDir: string) => {
    canonical: string;
    sid: string;
  };
}

export function queryWindowsCanonicalAndSid(
  stateDir: string,
  deps?: WindowsCanonicalAndSidDeps,
): {
  canonical: string;
  sid: string;
} {
  const realpathSyncNative =
    deps?.realpathSyncNative ?? ((p: string) => fs.realpathSync.native(p));
  const resolveVolume = deps?.resolveVolume ?? resolveWindowsDriveVolumeFast;
  const queryUserSid = deps?.queryUserSid ?? queryWindowsUserSidFast;
  const fallback = deps?.fallback ?? queryWindowsCanonicalAndSidViaPowerShell;
  try {
    const real = realpathSyncNative(stateDir);
    const canonical = formatWindowsVolumeCanonicalPath(real, resolveVolume);
    const sid = canonical ? queryUserSid() : null;
    if (canonical && sid) {
      return { canonical, sid };
    }
  } catch {
    // Fall back to PowerShell Reflection.Emit P/Invoke below.
  }
  return fallback(stateDir);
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
 * Pure deterministic Windows Named Pipe endpoint derivation for L0 kernel.
 * Format: `\\.\pipe\ipab-<sidHash>-<stateHash>`, matching `ipab-kernel` ABI §2.1.
 */
export function deriveKernelWindowsEndpoint(
  canonicalDir: string,
  userSid: string,
): string {
  const stateHash = computeStateHash(canonicalDir);
  const sidHash = computeSidHash(userSid);
  return `\\\\.\\pipe\\ipab-${sidHash}-${stateHash}`;
}

/**
 * Derive the deterministic L0 kernel Windows Named Pipe endpoint for an existing `stateDir`
 * without invoking PowerShell `Add-Type` / `csc.exe` compilation.
 */
export function deriveWindowsKernelEndpoint(
  stateDirInput: string,
  deps?: WindowsCanonicalAndSidDeps,
): string {
  const stateDir = resolveKernelStateDir(stateDirInput);
  if (!fs.statSync(stateDir).isDirectory()) {
    throw new Error(`State directory path is not a directory: ${stateDir}`);
  }
  const { canonical, sid } = queryWindowsCanonicalAndSid(stateDir, deps);
  return deriveKernelWindowsEndpoint(canonical, sid);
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

/**
 * Verify Windows directory ownership and DACL via PowerShell `Get-Acl`.
 * Rejects reparse points/symlinks, verifies owner equals the current user SID,
 * and requires exclusive inheritable FullControl (OI|CI, PropagationFlags=None)
 * for the current user with no other principals or Deny ACEs.
 */
export async function defaultVerifyWindowsDirectoryAcl(
  dirPath: string,
): Promise<void> {
  await verifyWindowsDirectoryAcl(dirPath);
}

async function defaultEnsureWindowsSecureDirectory(
  dirPath: string,
): Promise<void> {
  await ensureWindowsSecureDirectory(dirPath);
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
