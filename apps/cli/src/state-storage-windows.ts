import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

// One process per preflight, not one per path or SQL statement. Use framework
// APIs directly: loading PowerShell's filesystem/ACL cmdlets dominates startup.
const script = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sidType = [Security.Principal.SecurityIdentifier]
$root = $env:IPAB_STATE_ROOT
$repair = $env:IPAB_STATE_ACTION -eq 'prepare'
$managed = $env:IPAB_STATE_MANAGED -eq '1'
function New-PrivateAcl($dir) {
  if ($dir) {
    $a = [Security.AccessControl.DirectorySecurity]::new()
    $r = [Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
  } else {
    $a = [Security.AccessControl.FileSecurity]::new()
    $r = [Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow')
  }
  $a.SetAccessRuleProtection($true,$false)
  $a.AddAccessRule($r)
  return $a
}
if ($repair -and ![IO.Directory]::Exists($root)) {
  $new = New-PrivateAcl $true
  $new.SetOwner($sid)
  [void][IO.Directory]::CreateDirectory($root,$new)
}
$changes = @()
$verifiedPrivateDirs = @()
$paths = @($root)
foreach ($name in ([string]$env:IPAB_STATE_ENTRIES).Split('|',[StringSplitOptions]::RemoveEmptyEntries)) {
  $paths += [IO.Path]::Combine($root,$name)
}
function Test-InheritablePrivateDir($path, $attrs, $acl) {
  if ($attrs -band [IO.FileAttributes]::ReparsePoint) { return $false }
  if (!($attrs -band [IO.FileAttributes]::Directory)) { return $false }
  if ($acl.GetOwner($sidType).Value -ne $sid.Value) { return $false }
  $rules = $acl.GetAccessRules($true, $true, $sidType)
  $inheritable = $false
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -eq 'Allow' -and
        $rule.IdentityReference.Value -eq $sid.Value -and
        ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl -and
        [int]$rule.InheritanceFlags -eq 3 -and [int]$rule.PropagationFlags -eq 0) {
      $inheritable = $true
    } else {
      return $false
    }
  }
  return $inheritable
}
function Check-Path($path) {
  try {
    $attrs = [IO.File]::GetAttributes($path)
    if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid state path' }
    $dir = [bool]($attrs -band [IO.FileAttributes]::Directory)
    $leaf = [IO.Path]::GetFileName($path)
    $isDir = $path -eq $root -or $leaf -in 'runtime','logs','kubo-bin','kubo-cache','swarm-nodes','swarm-credentials','swarm-daemon','swarm-inspections','swarm-observations','hub','hub-cache'
    if ($dir -ne $isDir) { throw 'Invalid state type' }
    if ($dir) { $acl = [IO.Directory]::GetAccessControl($path) }
    else { $acl = [IO.File]::GetAccessControl($path) }
  }
  catch [IO.FileNotFoundException] {
    if ($path -match 'state\\.sqlite-(wal|shm|journal)$') { return }
    throw
  }
  if ($acl.GetOwner($sidType).Value -ne $sid.Value) { throw 'Invalid owner' }
  if ($env:IPAB_STATE_ACTION -eq 'owners') { return }
  if ($dir -and $path -ne $root -and $leaf -notin 'runtime','logs') {
    if ($leaf -eq 'swarm-daemon' -and (Test-InheritablePrivateDir $path $attrs $acl)) {
      $script:verifiedPrivateDirs += $leaf
    }
    return
  }
  $private = $false
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace.AceType -ne 'AccessAllowed' -or $ace.SecurityIdentifier.Value -ne $sid.Value) { $private = $false; break }
    $flags = [int]$ace.AceFlags
    if ($ace.AccessMask -eq [int][Security.AccessControl.FileSystemRights]::FullControl -and !($flags -band 8) -and (!$dir -or ($flags -band 15) -eq 3)) { $private = $true }
  }
  if (!$private -or ($path -eq $root -and !$acl.AreAccessRulesProtected)) {
    if (!$repair -or (!$managed -and !$private)) { throw 'Not account-only' }
    return @{path=$path; dir=$dir}
  }
  if ($dir -and $path -ne $root -and $leaf -in 'runtime','logs' -and (Test-InheritablePrivateDir $path $attrs $acl)) {
    $script:verifiedPrivateDirs += $leaf
  }
}
foreach ($path in $paths) { $change = Check-Path $path; if ($change) { $changes += $change } }
$wasSealed = $false
foreach ($c in $changes) {
  $acl = New-PrivateAcl $c.dir
  if ($c.dir) {
    # SetKernelObjectSecurity only updates this directory; SetAccessControl
    # would propagate inheritable ACEs through existing, uninspected children.
    if (!('IpabDirectoryAcl' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class IpabDirectoryAcl {
  [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("advapi32", SetLastError=true)]
  static extern bool SetKernelObjectSecurity(SafeFileHandle h, uint i, byte[] sd);
  public static void Set(string p, byte[] sd) {
    using (var h = CreateFile(p, 0x40000, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (h.IsInvalid || !SetKernelObjectSecurity(h, 0x80000004, sd)) throw new System.ComponentModel.Win32Exception();
    }
  }
}
'@
    }
    [IpabDirectoryAcl]::Set($c.path,$acl.GetSecurityDescriptorBinaryForm())
  } else { [IO.File]::SetAccessControl($c.path,$acl) }
  if (Check-Path $c.path) { throw 'ACL did not persist' }
  if ($c.path -eq $root) { 'sealed'; $wasSealed = $true; break }
}
if (!$wasSealed -and $env:IPAB_STATE_ACTION -ne 'owners') {
  foreach ($v in ($verifiedPrivateDirs | Select-Object -Unique)) {
    'verified-dir:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))
  }
}
`;

const VERIFIED_DIR_PREFIX = "verified-dir:";

export function windowsStateAccess(
  root: string,
  entries: string[],
  action: "owners" | "prepare" | "verify",
  managed: boolean,
  onVerifiedPrivateDirs?: (names: readonly string[]) => void,
): boolean {
  const result = execFileSync(
    join(
      process.env.SystemRoot!,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      windowsHide: true,
      cwd: process.env.SystemRoot || tmpdir(),
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => key.toLowerCase() !== "psmodulepath",
          ),
        ),
        IPAB_STATE_ROOT: root,
        IPAB_STATE_ENTRIES: entries.join("|"),
        IPAB_STATE_ACTION: action,
        IPAB_STATE_MANAGED: managed ? "1" : "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const lines = result
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.includes("sealed")) return true;
  if (onVerifiedPrivateDirs) {
    const verified: string[] = [];
    for (const line of lines) {
      if (line.startsWith(VERIFIED_DIR_PREFIX)) {
        const decoded = Buffer.from(
          line.slice(VERIFIED_DIR_PREFIX.length),
          "base64",
        ).toString("utf8");
        if (decoded) verified.push(decoded);
      }
    }
    if (verified.length > 0) onVerifiedPrivateDirs(verified);
  }
  return false;
}
