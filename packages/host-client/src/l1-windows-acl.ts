import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { L1EndpointError } from "./l1-endpoint.js";

const execFileAsync = promisify(execFile);

const WIN_VERIFY_ACL_PS_FN = `
function Assert-IpabSecureDirectory {
  param([string]$targetPath)
  $item = Get-Item -LiteralPath $targetPath -Force
  if (-not $item.PSIsContainer) { throw "NOT_DIRECTORY" }
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_REJECTED" }
  $acl = Get-Acl -LiteralPath $targetPath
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
}
`;

export function mapWindowsAclError(
  dirPath: string,
  err: unknown,
): L1EndpointError {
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

export async function verifyWindowsDirectoryAcl(
  dirPath: string,
): Promise<void> {
  const psScript = `$ErrorActionPreference = 'Stop'\n${WIN_VERIFY_ACL_PS_FN}\nAssert-IpabSecureDirectory $env:IPAB_L1_DIR`;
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

export async function ensureWindowsSecureDirectorySegments(
  anchorDir: string,
  segmentsToCreate: readonly string[],
  dirPath: string,
): Promise<void> {
  const psScript = `
$ErrorActionPreference = 'Stop'
${WIN_VERIFY_ACL_PS_FN}
$anchorItem = Get-Item -LiteralPath $env:IPAB_L1_ANCHOR -Force -ErrorAction SilentlyContinue
if ($null -eq $anchorItem) { throw "MISSING_ROOT_ANCHOR" }
if (-not $anchorItem.PSIsContainer) { throw "NOT_DIRECTORY" }
if ($anchorItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_REJECTED" }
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
$segments = @($env:IPAB_L1_SEGMENTS -split "\`n" | Where-Object { $_.Length -gt 0 })
foreach ($seg in $segments) {
  $segItem = Get-Item -LiteralPath $seg -Force -ErrorAction SilentlyContinue
  if ($null -eq $segItem) {
    [void][System.IO.Directory]::CreateDirectory($seg, $sec)
  }
  Assert-IpabSecureDirectory $seg
}
Assert-IpabSecureDirectory $env:IPAB_L1_DIR
`;
  try {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      {
        windowsHide: true,
        env: {
          ...process.env,
          IPAB_L1_ANCHOR: anchorDir,
          IPAB_L1_SEGMENTS: segmentsToCreate.join("\n"),
          IPAB_L1_DIR: dirPath,
        },
      },
    );
  } catch (err) {
    throw mapWindowsAclError(dirPath, err);
  }
}

export async function ensureWindowsSecureDirectory(
  dirPath: string,
): Promise<void> {
  const segments: string[] = [];
  let cursor = dirPath;
  for (;;) {
    try {
      await lstat(cursor);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new L1EndpointError(
          "INSECURE_DIRECTORY",
          `Cannot inspect directory ${cursor}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      segments.push(cursor);
      const parent = path.dirname(cursor);
      if (!parent || parent === cursor) {
        throw new L1EndpointError(
          "INSECURE_DIRECTORY",
          `Missing root anchor for directory ${dirPath}.`,
        );
      }
      cursor = parent;
    }
  }
  segments.reverse();
  await ensureWindowsSecureDirectorySegments(cursor, segments, dirPath);
}
