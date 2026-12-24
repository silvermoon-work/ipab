import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  HostError,
  buildWindowsPowerShellEnv,
  ensureSecureDirectory,
  resolveWindowsSystemExecutable,
  type SecureDirectoryDeps,
} from "@ipab/host-client";
import {
  computeEd25519KeyId,
  derivePublicJwkFromPrivate,
  formatU64,
  generateEd25519Keypair,
  parseEd25519PrivateJwk,
  parseEd25519PublicJwk,
  parseU64,
  type Ed25519PrivateJwk,
  type Ed25519PublicJwk,
} from "./local-trust-crypto.js";

export const LOCAL_TRUST_DIRNAME = "local-trust";
export const ROOT_PUBLIC_FILENAME = "root.jwk.json";
export const ROOT_PRIVATE_FILENAME = "root.private.jwk.json";
export const HOT_PRIVATE_FILENAME = "hot.private.jwk.json";
export const COUNTERS_FILENAME = "counters.json";
export const DECISION_LOCK_FILENAME = "decision.lock";

const POSIX_DIR_MODE = 0o700;
const POSIX_PRIVATE_FILE_MODE = 0o600;
const POSIX_PUBLIC_ROOT_MODE = 0o400;
const WINDOWS_ACL_TIMEOUT_MS = 30_000;

const WIN_FILE_ACL_PS = `
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::SetIn((New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8NoBom)))
$outWriter = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8NoBom)
$outWriter.AutoFlush = $true
[Console]::SetOut($outWriter)

function Assert-IpabSecureFile {
  param([string]$targetPath)
  if (-not [System.IO.File]::Exists($targetPath)) { throw "FILE_MISSING" }
  $attrs = [System.IO.File]::GetAttributes($targetPath)
  if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) { throw "NOT_FILE" }
  if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "SYMLINK_REJECTED" }
  $acl = [System.IO.File]::GetAccessControl($targetPath)
  if (-not $acl.AreAccessRulesProtected) { throw "INHERITANCE_ENABLED" }
  $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $ownerObj = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
  if ($null -eq $ownerObj) { throw "OWNER_MISSING" }
  if ($ownerObj.Value -ne $currentSid) { throw "OWNER_MISMATCH" }
  $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
  if ($null -eq $rules -or $rules.Count -eq 0) { throw "EMPTY_DACL" }
  $hasCurrentAllow = $false
  foreach ($rule in $rules) {
    $sid = $rule.IdentityReference.Value
    if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny) {
      throw "DENY_ACE"
    }
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
      throw "UNEXPECTED_ACE_TYPE"
    }
    if ($sid -ne $currentSid) {
      throw "OTHER_PRINCIPAL_ACE"
    }
    $hasCurrentAllow = $true
  }
  if (-not $hasCurrentAllow) { throw "MISSING_OWNER_ACE" }
}

function Protect-IpabSecureFile {
  param([string]$targetPath)
  if (-not [System.IO.File]::Exists($targetPath)) { throw "FILE_MISSING" }
  $attrs = [System.IO.File]::GetAttributes($targetPath)
  if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) { throw "NOT_FILE" }
  if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "SYMLINK_REJECTED" }
  $currentSidObj = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $sec = New-Object System.Security.AccessControl.FileSecurity
  $sec.SetOwner($currentSidObj)
  $sec.SetAccessRuleProtection($true, $false)
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
    $currentSidObj,
    [System.Security.AccessControl.FileSystemRights]::FullControl,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
  $sec.AddAccessRule($rule)
  [System.IO.File]::SetAccessControl($targetPath, $sec)
  Assert-IpabSecureFile $targetPath
}

function Protect-IpabSecureDirectory {
  param([string]$targetPath)
  if (-not [System.IO.Directory]::Exists($targetPath)) { throw "DIR_MISSING" }
  $attrs = [System.IO.File]::GetAttributes($targetPath)
  if (($attrs -band [System.IO.FileAttributes]::Directory) -eq 0) { throw "NOT_DIRECTORY" }
  if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "SYMLINK_REJECTED" }
  $currentSidObj = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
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
  [System.IO.Directory]::SetAccessControl($targetPath, $sec)
}

try {
  $raw = [Console]::In.ReadToEnd()
  $req = $raw | ConvertFrom-Json
  switch ([string]$req.op) {
    'protect' { Protect-IpabSecureFile ([string]$req.filePath) }
    'verify' { Assert-IpabSecureFile ([string]$req.filePath) }
    'protect-dir' { Protect-IpabSecureDirectory ([string]$req.filePath) }
    default { throw "UNKNOWN_OP" }
  }
  [Console]::Out.WriteLine((@{ ok = $true } | ConvertTo-Json -Compress))
} catch {
  [Console]::Out.WriteLine((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
}
`;

export interface LocalTrustStoreDeps {
  readonly platform?: NodeJS.Platform;
  readonly geteuid?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  readonly ensureSecureDir?: (
    dirPath: string,
    deps?: SecureDirectoryDeps,
  ) => Promise<string>;
  readonly protectWindowsDirAcl?: (dirPath: string) => Promise<void>;
  readonly verifyWindowsDirAcl?: (dirPath: string) => Promise<void>;
  readonly protectWindowsFileAcl?: (filePath: string) => Promise<void>;
  readonly verifyWindowsFileAcl?: (filePath: string) => Promise<void>;
  readonly unlink?: (filePath: string) => Promise<void>;
  readonly rmdir?: (dirPath: string) => Promise<void>;
}

export interface LocalTrustRollbackFailure {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly code?: string;
}

export interface LocalTrustInitResult {
  readonly trustRoot: string;
  readonly rootKeyId: string;
  readonly hotKeyId: string;
}

export interface LoadedLocalTrustPublicRoot {
  readonly trustRootPath: string;
  readonly rootPublicJwk: Ed25519PublicJwk;
  readonly rootKeyId: string;
}

export interface LoadedLocalTrustKeypair {
  readonly publicJwk: Ed25519PublicJwk;
  readonly privateJwk: Ed25519PrivateJwk;
  readonly keyId: string;
}

interface CounterFileSchema {
  readonly version: 1;
  readonly counters: Record<string, string>;
}

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

async function runWindowsFileAclOp(
  op: "protect" | "verify" | "protect-dir",
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const errorCode =
    op === "protect-dir"
      ? "LOCAL_TRUST_INSECURE_DIR"
      : "LOCAL_TRUST_INSECURE_FILE";
  const psExe = resolveWindowsSystemExecutable(
    "WindowsPowerShell\\v1.0\\powershell.exe",
    env,
  );
  const psEnv = buildWindowsPowerShellEnv(env);
  const payload = JSON.stringify({ op, filePath });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(
      psExe,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        WIN_FILE_ACL_PS,
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: psEnv,
        windowsHide: true,
      },
    );

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(
        new HostError(
          `Timed out while verifying Windows ACL for local trust ${op === "protect-dir" ? "directory" : "file"}.`,
          1,
          errorCode,
          "state",
        ),
      );
    }, WINDOWS_ACL_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 2048) {
        stderr += chunk;
      }
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(
        new HostError(
          `Failed to run Windows ACL helper: ${err.message}`,
          1,
          errorCode,
          "state",
        ),
      );
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const line = stdout.trim().split(/\r?\n/u).pop() ?? "";
      try {
        const parsed = JSON.parse(line) as { ok?: boolean; error?: string };
        if (parsed.ok === true) {
          resolvePromise();
          return;
        }
        rejectPromise(
          new HostError(
            `Local trust ${op === "protect-dir" ? "directory" : "file"} failed Windows ACL check (${parsed.error ?? "ACL_ERROR"}).`,
            1,
            errorCode,
            "state",
          ),
        );
      } catch {
        rejectPromise(
          new HostError(
            `Windows ACL helper exited unexpectedly (code=${String(code)}).`,
            1,
            errorCode,
            "state",
          ),
        );
      }
    });

    child.stdin.end(payload, "utf8");
  });
}

export function localTrustDirPath(stateDir: string): string {
  return path.join(path.resolve(stateDir), LOCAL_TRUST_DIRNAME);
}

function getPlatform(deps: LocalTrustStoreDeps): NodeJS.Platform {
  return deps.platform ?? process.platform;
}

function getPosixEuid(deps: LocalTrustStoreDeps): number | undefined {
  const fn = deps.geteuid ?? process.geteuid;
  return typeof fn === "function" ? fn() : undefined;
}

async function verifyExistingLocalTrustDir(
  dirPath: string,
  deps: LocalTrustStoreDeps,
): Promise<void> {
  const platform = getPlatform(deps);
  let stat;
  try {
    stat = await lstat(dirPath);
  } catch (err) {
    if (getErrnoCode(err) === "ENOENT") {
      throw new HostError(
        `Local trust directory not initialized at ${dirPath}. Run "ipab trust init" first.`,
        1,
        "LOCAL_TRUST_NOT_INITIALIZED",
        "state",
      );
    }
    throw new HostError(
      `Cannot inspect local trust directory at ${dirPath}.`,
      1,
      "LOCAL_TRUST_INSECURE_DIR",
      "state",
    );
  }

  if (stat.isSymbolicLink()) {
    throw new HostError(
      `Refusing symlink at local trust directory ${dirPath}.`,
      1,
      "LOCAL_TRUST_INSECURE_DIR",
      "state",
    );
  }
  if (!stat.isDirectory()) {
    throw new HostError(
      `Expected a directory at ${dirPath}.`,
      1,
      "LOCAL_TRUST_INSECURE_DIR",
      "state",
    );
  }

  if (platform === "win32") {
    if (deps.verifyWindowsDirAcl) {
      await deps.verifyWindowsDirAcl(dirPath);
    } else {
      const ensure = deps.ensureSecureDir ?? ensureSecureDirectory;
      await ensure(dirPath, { platform: "win32" });
    }
    return;
  }

  const euid = getPosixEuid(deps);
  if (euid !== undefined && stat.uid !== euid) {
    throw new HostError(
      `Local trust directory ${dirPath} is owned by uid ${String(stat.uid)}, expected ${String(euid)}.`,
      1,
      "LOCAL_TRUST_INSECURE_DIR",
      "state",
    );
  }
  const mode = stat.mode & 0o777;
  if (mode !== POSIX_DIR_MODE) {
    throw new HostError(
      `Local trust directory ${dirPath} has insecure permissions (${mode.toString(8)}); expected 700.`,
      1,
      "LOCAL_TRUST_INSECURE_DIR",
      "state",
    );
  }
}

async function writeExclusiveProtectedFile(
  filePath: string,
  content: string,
  posixMode: number,
  deps: LocalTrustStoreDeps,
  options: {
    readonly readOnlyOnWindows?: boolean;
    readonly onCreated?: () => void;
  } = {},
): Promise<void> {
  const platform = getPlatform(deps);
  const env = deps.env ?? process.env;

  if (platform === "win32") {
    let createFh;
    try {
      createFh = await open(
        filePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      );
    } catch (err) {
      if (getErrnoCode(err) === "EEXIST") {
        throw new HostError(
          `Local trust file ${path.basename(filePath)} already exists at ${filePath}. Refusing to overwrite existing local trust state.`,
          1,
          "LOCAL_TRUST_ALREADY_EXISTS",
          "state",
        );
      }
      throw err;
    }
    options.onCreated?.();
    await createFh.close();

    if (deps.protectWindowsFileAcl) {
      await deps.protectWindowsFileAcl(filePath);
    } else {
      await runWindowsFileAclOp("protect", filePath, env);
    }

    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      throw new HostError(
        `Local trust file ${path.basename(filePath)} failed integrity check before write.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }

    const writeFh = await open(filePath, "r+");
    try {
      await writeFh.truncate(0);
      await writeFh.writeFile(content, "utf8");
      await writeFh.sync();
    } finally {
      await writeFh.close();
    }

    if (options.readOnlyOnWindows) {
      await chmod(filePath, POSIX_PUBLIC_ROOT_MODE);
    }

    if (deps.verifyWindowsFileAcl) {
      await deps.verifyWindowsFileAcl(filePath);
    } else {
      await runWindowsFileAclOp("verify", filePath, env);
    }
    return;
  }

  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  const initialMode =
    posixMode === POSIX_PUBLIC_ROOT_MODE ? POSIX_PRIVATE_FILE_MODE : posixMode;
  let fh;
  try {
    fh = await open(filePath, openFlags, initialMode);
  } catch (err) {
    if (getErrnoCode(err) === "EEXIST") {
      throw new HostError(
        `Local trust file ${path.basename(filePath)} already exists at ${filePath}. Refusing to overwrite existing local trust state.`,
        1,
        "LOCAL_TRUST_ALREADY_EXISTS",
        "state",
      );
    }
    throw err;
  }
  options.onCreated?.();
  try {
    const st = await fh.stat();
    const euid = getPosixEuid(deps);
    if (!st.isFile() || st.nlink !== 1) {
      throw new HostError(
        `Local trust file ${path.basename(filePath)} is not an exclusive regular file.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
    if (euid !== undefined && st.uid !== euid) {
      throw new HostError(
        `Local trust file ${path.basename(filePath)} has unexpected owner.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
    await fh.chmod(initialMode);
    await fh.writeFile(content, "utf8");
    await fh.sync();
    if (posixMode !== initialMode) {
      await fh.chmod(posixMode);
    }
    const finalStat = await fh.stat();
    if ((finalStat.mode & 0o777) !== posixMode || finalStat.nlink !== 1) {
      throw new HostError(
        `Local trust file ${path.basename(filePath)} failed permission verification.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
  } finally {
    await fh.close();
  }
}

async function readVerifiedProtectedFile(
  filePath: string,
  expectedPosixMode: number,
  deps: LocalTrustStoreDeps,
  missingCode:
    | "LOCAL_TRUST_NOT_INITIALIZED"
    | "ENOENT_ALLOWED" = "LOCAL_TRUST_NOT_INITIALIZED",
): Promise<string | null> {
  const platform = getPlatform(deps);
  const env = deps.env ?? process.env;
  const label = path.basename(filePath);

  if (platform === "win32") {
    let st;
    try {
      st = await lstat(filePath);
    } catch (err) {
      if (getErrnoCode(err) === "ENOENT") {
        if (missingCode === "ENOENT_ALLOWED") return null;
        throw new HostError(
          `Local trust file ${label} is missing. Run "ipab trust init" first.`,
          1,
          "LOCAL_TRUST_NOT_INITIALIZED",
          "state",
        );
      }
      throw new HostError(
        `Cannot inspect local trust file ${label}.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      throw new HostError(
        `Local trust file ${label} failed file integrity check.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
    if (deps.verifyWindowsFileAcl) {
      await deps.verifyWindowsFileAcl(filePath);
    } else {
      await runWindowsFileAclOp("verify", filePath, env);
    }
    return await readFile(filePath, "utf8");
  }

  let fh;
  try {
    fh = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === "ENOENT") {
      if (missingCode === "ENOENT_ALLOWED") return null;
      throw new HostError(
        `Local trust file ${label} is missing. Run "ipab trust init" first.`,
        1,
        "LOCAL_TRUST_NOT_INITIALIZED",
        "state",
      );
    }
    if (code === "ELOOP") {
      throw new HostError(
        `Refusing symlink for local trust file ${label}.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
    throw new HostError(
      `Cannot open local trust file ${label}.`,
      1,
      "LOCAL_TRUST_INSECURE_FILE",
      "state",
    );
  }

  try {
    const st = await fh.stat();
    const euid = getPosixEuid(deps);
    if (!st.isFile() || st.nlink !== 1) {
      throw new HostError(
        `Local trust file ${label} must be a single-link regular file.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
    if (euid !== undefined && st.uid !== euid) {
      throw new HostError(
        `Local trust file ${label} is owned by uid ${String(st.uid)}, expected ${String(euid)}.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
    const mode = st.mode & 0o777;
    if (mode !== expectedPosixMode) {
      throw new HostError(
        `Local trust file ${label} has insecure permissions (${mode.toString(8)}); expected ${expectedPosixMode.toString(8)}.`,
        1,
        "LOCAL_TRUST_INSECURE_FILE",
        "state",
      );
    }
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

function safeParseJson(raw: string, errorCode: string, label: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HostError(
      `Failed to parse ${label}: file content is not valid JSON.`,
      1,
      errorCode,
      "state",
    );
  }
}

function formatRollbackWarning(
  failures: readonly LocalTrustRollbackFailure[],
): string {
  const entries = failures.map((failure) =>
    failure.code
      ? `${failure.kind} ${failure.path} (${failure.code})`
      : `${failure.kind} ${failure.path}`,
  );
  return `Rollback incomplete; leftover path(s) could not be removed: ${entries.join(", ")}. Inspect the local-trust directory or use a fresh --state-dir.`;
}

function attachRollbackWarning(
  err: unknown,
  failures: readonly LocalTrustRollbackFailure[],
): HostError {
  const warning = formatRollbackWarning(failures);
  const residualPaths = failures.map((failure) => failure.path);
  const rollbackDetails = {
    rollbackIncomplete: true,
    residualPaths,
    rollbackFailures: failures,
  };

  if (err instanceof HostError) {
    const wrapped = new HostError(
      `${err.message} ${warning}`,
      err.exitCode,
      err.code,
      err.phase,
      {
        ...err.details,
        ...rollbackDetails,
      },
    );
    wrapped.cause = err;
    return wrapped;
  }

  const originalMessage = err instanceof Error ? err.message : String(err);
  const wrapped = new HostError(
    `${originalMessage} ${warning}`,
    1,
    "OPERATION_FAILED",
    "state",
    rollbackDetails,
  );
  wrapped.cause = err;
  return wrapped;
}

export async function initLocalTrustStore(
  stateDir: string,
  deps: LocalTrustStoreDeps = {},
): Promise<LocalTrustInitResult> {
  const platform = getPlatform(deps);
  const ensure = deps.ensureSecureDir ?? ensureSecureDirectory;
  const secureStateDir = await ensure(stateDir, {
    platform,
    ...(deps.geteuid ? { geteuid: deps.geteuid } : {}),
    ...(deps.verifyWindowsDirAcl
      ? { verifyWindowsAcl: deps.verifyWindowsDirAcl }
      : {}),
  });
  const dirPath = path.join(secureStateDir, LOCAL_TRUST_DIRNAME);

  let alreadyExists = true;
  try {
    await lstat(dirPath);
  } catch (err) {
    if (getErrnoCode(err) === "ENOENT") {
      alreadyExists = false;
    } else {
      throw new HostError(
        `Cannot inspect local trust directory at ${dirPath}.`,
        1,
        "LOCAL_TRUST_INSECURE_DIR",
        "state",
      );
    }
  }
  if (alreadyExists) {
    throw new HostError(
      `Local trust directory already exists at ${dirPath}. Refusing to overwrite or rotate existing local trust keys.`,
      1,
      "LOCAL_TRUST_ALREADY_EXISTS",
      "state",
    );
  }

  const createdFiles: string[] = [];
  let createdDir = false;

  try {
    try {
      await mkdir(
        dirPath,
        platform === "win32" ? undefined : { mode: POSIX_DIR_MODE },
      );
    } catch (err) {
      if (getErrnoCode(err) === "EEXIST") {
        throw new HostError(
          `Local trust directory already exists at ${dirPath}. Refusing to overwrite or rotate existing local trust keys.`,
          1,
          "LOCAL_TRUST_ALREADY_EXISTS",
          "state",
        );
      }
      throw err;
    }
    createdDir = true;

    if (platform === "win32") {
      if (deps.protectWindowsDirAcl) {
        await deps.protectWindowsDirAcl(dirPath);
      } else if (!deps.ensureSecureDir && !deps.verifyWindowsDirAcl) {
        await runWindowsFileAclOp("protect-dir", dirPath, deps.env);
      }
      await ensure(dirPath, {
        platform: "win32",
        ...(deps.verifyWindowsDirAcl
          ? { verifyWindowsAcl: deps.verifyWindowsDirAcl }
          : {}),
      });
    } else {
      await chmod(dirPath, POSIX_DIR_MODE);
      await verifyExistingLocalTrustDir(dirPath, deps);
    }

    const rootPair = generateEd25519Keypair();
    const hotPair = generateEd25519Keypair();

    const rootPrivatePath = path.join(dirPath, ROOT_PRIVATE_FILENAME);
    const hotPrivatePath = path.join(dirPath, HOT_PRIVATE_FILENAME);
    const rootPublicPath = path.join(dirPath, ROOT_PUBLIC_FILENAME);

    await writeExclusiveProtectedFile(
      rootPrivatePath,
      `${JSON.stringify(rootPair.privateJwk, null, 2)}\n`,
      POSIX_PRIVATE_FILE_MODE,
      deps,
      {
        onCreated: () => {
          createdFiles.push(rootPrivatePath);
        },
      },
    );

    await writeExclusiveProtectedFile(
      hotPrivatePath,
      `${JSON.stringify(hotPair.privateJwk, null, 2)}\n`,
      POSIX_PRIVATE_FILE_MODE,
      deps,
      {
        onCreated: () => {
          createdFiles.push(hotPrivatePath);
        },
      },
    );

    // Publish root.jwk.json LAST as the readiness marker.
    await writeExclusiveProtectedFile(
      rootPublicPath,
      `${JSON.stringify(rootPair.publicJwk, null, 2)}\n`,
      POSIX_PUBLIC_ROOT_MODE,
      deps,
      {
        readOnlyOnWindows: true,
        onCreated: () => {
          createdFiles.push(rootPublicPath);
        },
      },
    );

    return {
      trustRoot: path.resolve(rootPublicPath),
      rootKeyId: rootPair.keyId,
      hotKeyId: hotPair.keyId,
    };
  } catch (err) {
    const unlinkFile = deps.unlink ?? unlink;
    const removeDir = deps.rmdir ?? rmdir;
    const rollbackFailures: LocalTrustRollbackFailure[] = [];

    // Clean up ONLY objects exclusively created by this call.
    for (const filePath of [...createdFiles].reverse()) {
      try {
        await chmod(filePath, POSIX_PRIVATE_FILE_MODE).catch(() => undefined);
        await unlinkFile(filePath);
      } catch (cleanupErr) {
        const code = getErrnoCode(cleanupErr);
        if (code !== "ENOENT") {
          rollbackFailures.push({
            path: filePath,
            kind: "file",
            ...(code ? { code } : {}),
          });
        }
      }
    }
    if (createdDir) {
      try {
        await removeDir(dirPath);
      } catch (cleanupErr) {
        const code = getErrnoCode(cleanupErr);
        if (code !== "ENOENT") {
          rollbackFailures.push({
            path: dirPath,
            kind: "directory",
            ...(code ? { code } : {}),
          });
        }
      }
    }

    if (rollbackFailures.length === 0) {
      throw err;
    }
    throw attachRollbackWarning(err, rollbackFailures);
  }
}

export async function readLocalTrustPublicRoot(
  stateDir: string,
  deps: LocalTrustStoreDeps = {},
): Promise<LoadedLocalTrustPublicRoot> {
  const dirPath = localTrustDirPath(stateDir);
  await verifyExistingLocalTrustDir(dirPath, deps);
  const rootPublicPath = path.join(dirPath, ROOT_PUBLIC_FILENAME);
  const raw = await readVerifiedProtectedFile(
    rootPublicPath,
    POSIX_PUBLIC_ROOT_MODE,
    deps,
  );
  const parsed = safeParseJson(
    raw!,
    "LOCAL_TRUST_INVALID_KEY",
    ROOT_PUBLIC_FILENAME,
  );
  const rootPublicJwk = parseEd25519PublicJwk(parsed, ROOT_PUBLIC_FILENAME);
  return {
    trustRootPath: path.resolve(rootPublicPath),
    rootPublicJwk,
    rootKeyId: computeEd25519KeyId(rootPublicJwk),
  };
}

export async function readLocalTrustRootPrivate(
  stateDir: string,
  expectedPublicRoot: LoadedLocalTrustPublicRoot,
  deps: LocalTrustStoreDeps = {},
): Promise<LoadedLocalTrustKeypair> {
  const dirPath = localTrustDirPath(stateDir);
  await verifyExistingLocalTrustDir(dirPath, deps);
  const rootPrivatePath = path.join(dirPath, ROOT_PRIVATE_FILENAME);
  const raw = await readVerifiedProtectedFile(
    rootPrivatePath,
    POSIX_PRIVATE_FILE_MODE,
    deps,
  );
  const parsed = safeParseJson(
    raw!,
    "LOCAL_TRUST_INVALID_KEY",
    ROOT_PRIVATE_FILENAME,
  );
  const privateJwk = parseEd25519PrivateJwk(parsed, ROOT_PRIVATE_FILENAME);
  const derivedPublic = derivePublicJwkFromPrivate(
    privateJwk,
    ROOT_PRIVATE_FILENAME,
  );
  const keyId = computeEd25519KeyId(derivedPublic);
  if (
    derivedPublic.x !== expectedPublicRoot.rootPublicJwk.x ||
    keyId !== expectedPublicRoot.rootKeyId
  ) {
    throw new HostError(
      "Local root private key does not match root.jwk.json.",
      1,
      "LOCAL_TRUST_KEY_MISMATCH",
      "state",
    );
  }
  return { publicJwk: derivedPublic, privateJwk, keyId };
}

export async function readLocalTrustHotPrivate(
  stateDir: string,
  deps: LocalTrustStoreDeps = {},
): Promise<LoadedLocalTrustKeypair> {
  const dirPath = localTrustDirPath(stateDir);
  await verifyExistingLocalTrustDir(dirPath, deps);
  const hotPrivatePath = path.join(dirPath, HOT_PRIVATE_FILENAME);
  const raw = await readVerifiedProtectedFile(
    hotPrivatePath,
    POSIX_PRIVATE_FILE_MODE,
    deps,
  );
  const parsed = safeParseJson(
    raw!,
    "LOCAL_TRUST_INVALID_KEY",
    HOT_PRIVATE_FILENAME,
  );
  const privateJwk = parseEd25519PrivateJwk(parsed, HOT_PRIVATE_FILENAME);
  const publicJwk = derivePublicJwkFromPrivate(
    privateJwk,
    HOT_PRIVATE_FILENAME,
  );
  return {
    publicJwk,
    privateJwk,
    keyId: computeEd25519KeyId(publicJwk),
  };
}

export async function withLocalTrustLock<T>(
  stateDir: string,
  fn: () => Promise<T>,
  deps: LocalTrustStoreDeps = {},
): Promise<T> {
  const dirPath = localTrustDirPath(stateDir);
  await verifyExistingLocalTrustDir(dirPath, deps);
  const lockPath = path.join(dirPath, DECISION_LOCK_FILENAME);
  const platform = getPlatform(deps);
  const noFollow = platform === "win32" ? 0 : fsConstants.O_NOFOLLOW;

  let fh;
  try {
    fh = await open(
      lockPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        noFollow,
      POSIX_PRIVATE_FILE_MODE,
    );
    await fh.writeFile(
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
      "utf8",
    );
    await fh.close();
    fh = undefined;
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
    if (getErrnoCode(err) === "EEXIST") {
      throw new HostError(
        "Another local trust decision is already in progress. Wait for it to finish and retry.",
        1,
        "LOCAL_TRUST_BUSY",
        "state",
      );
    }
    throw new HostError(
      `Failed to acquire local trust lock at ${lockPath}.`,
      1,
      "LOCAL_TRUST_LOCK_FAILED",
      "state",
    );
  }

  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}

function parseCounterFile(raw: string): CounterFileSchema {
  const parsed = safeParseJson(
    raw,
    "LOCAL_TRUST_CORRUPT_STATE",
    COUNTERS_FILENAME,
  );
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).version !== 1
  ) {
    throw new HostError(
      `Corrupted local trust counter state (${COUNTERS_FILENAME}).`,
      1,
      "LOCAL_TRUST_CORRUPT_STATE",
      "state",
    );
  }
  const rawCounters = (parsed as Record<string, unknown>).counters;
  if (
    typeof rawCounters !== "object" ||
    rawCounters === null ||
    Array.isArray(rawCounters)
  ) {
    throw new HostError(
      `Corrupted local trust counter state (${COUNTERS_FILENAME}).`,
      1,
      "LOCAL_TRUST_CORRUPT_STATE",
      "state",
    );
  }
  const counters: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawCounters as Record<string, unknown>)) {
    counters[k] = formatU64(parseU64(v, `counter[${k}]`), `counter[${k}]`);
  }
  return { version: 1, counters };
}

export function counterScopeKey(rootKeyId: string, hotKeyId: string): string {
  return `${rootKeyId}:${hotKeyId}`;
}

export async function readCounterHighWaterMark(
  stateDir: string,
  rootKeyId: string,
  hotKeyId: string,
  deps: LocalTrustStoreDeps = {},
): Promise<bigint> {
  const dirPath = localTrustDirPath(stateDir);
  await verifyExistingLocalTrustDir(dirPath, deps);
  const countersPath = path.join(dirPath, COUNTERS_FILENAME);
  const raw = await readVerifiedProtectedFile(
    countersPath,
    POSIX_PRIVATE_FILE_MODE,
    deps,
    "ENOENT_ALLOWED",
  );
  if (raw === null) {
    return 0n;
  }
  const state = parseCounterFile(raw);
  const val = state.counters[counterScopeKey(rootKeyId, hotKeyId)];
  return val === undefined ? 0n : parseU64(val, "persisted counter");
}

export async function writeCounterHighWaterMark(
  stateDir: string,
  rootKeyId: string,
  hotKeyId: string,
  nextCounter: bigint,
  deps: LocalTrustStoreDeps = {},
): Promise<void> {
  const dirPath = localTrustDirPath(stateDir);
  await verifyExistingLocalTrustDir(dirPath, deps);
  const countersPath = path.join(dirPath, COUNTERS_FILENAME);
  const existingRaw = await readVerifiedProtectedFile(
    countersPath,
    POSIX_PRIVATE_FILE_MODE,
    deps,
    "ENOENT_ALLOWED",
  );
  const existing = existingRaw
    ? parseCounterFile(existingRaw)
    : { version: 1 as const, counters: {} as Record<string, string> };

  const scope = counterScopeKey(rootKeyId, hotKeyId);
  const current =
    existing.counters[scope] !== undefined
      ? parseU64(existing.counters[scope], "persisted counter")
      : 0n;
  if (nextCounter < current) {
    throw new HostError(
      "Refusing to move local trust counter high-water mark backwards.",
      1,
      "LOCAL_TRUST_COUNTER_REGRESSION",
      "state",
    );
  }

  const updated: CounterFileSchema = {
    version: 1,
    counters: {
      ...existing.counters,
      [scope]: formatU64(nextCounter, "persisted counter"),
    },
  };

  const tmpName = `${COUNTERS_FILENAME}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dirPath, tmpName);
  const createdTmpFiles: string[] = [];
  try {
    await writeExclusiveProtectedFile(
      tmpPath,
      `${JSON.stringify(updated, null, 2)}\n`,
      POSIX_PRIVATE_FILE_MODE,
      deps,
      {
        onCreated: () => {
          createdTmpFiles.push(tmpPath);
        },
      },
    );
    await rename(tmpPath, countersPath);
  } catch (err) {
    for (const f of createdTmpFiles) {
      await unlink(f).catch(() => undefined);
    }
    throw err;
  }
}
