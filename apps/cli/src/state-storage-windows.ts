import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_STATE_DIRECTORIES = [
  "runtime",
  "logs",
  "swarm-daemon",
  "hub",
  "hub-cache",
] as const;

export function resolveWindowsSystemRoot(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = (env.SystemRoot || env.windir || "").trim();
  if (/^[A-Za-z]:\\/.test(candidate)) return candidate;
  return "C:\\Windows";
}

// One process per preflight, not one per path or SQL statement. Use framework
// APIs directly: loading PowerShell's filesystem/ACL cmdlets dominates startup.
// Never invoke Add-Type / csc.exe so enterprise AppLocker / WDAC policies do not block repairs.
const script = `
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$accountName = $identity.Name
$sidType = [Security.Principal.SecurityIdentifier]
$root = $env:IPAB_STATE_ROOT
$systemRoot = if ($env:IPAB_SYSTEM_ROOT) { $env:IPAB_SYSTEM_ROOT } else { 'C:\\Windows' }
$repair = $env:IPAB_STATE_ACTION -eq 'prepare'
$managed = $env:IPAB_STATE_MANAGED -eq '1'
$allowedDirs = @(([string]$env:IPAB_STATE_DIRS).Split('|',[StringSplitOptions]::RemoveEmptyEntries))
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
function Invoke-CaclsReplace($targetPath, $answer) {
  $psi = [Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine($systemRoot,'System32','cacls.exe'))
  $escapedPath = $targetPath.Replace('"','\\"')
  $escapedAccount = $accountName.Replace('"','\\"')
  $psi.Arguments = '"' + $escapedPath + '" /P "' + $escapedAccount + ':F"'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $proc = [Diagnostics.Process]::Start($psi)
  try {
    $proc.StandardInput.WriteLine($answer)
    $proc.StandardInput.Close()
    $stdout = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    return @{ exitCode = $proc.ExitCode; stdout = $stdout; stderr = $stderr }
  } finally {
    $proc.Dispose()
  }
}
function Set-DirectoryAclNoPropagate($targetPath, $acl) {
  $hasChildren = $false
  foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($targetPath)) {
    $hasChildren = $true
    break
  }
  if (!$hasChildren) {
    [IO.Directory]::SetAccessControl($targetPath,$acl)
    return
  }
  # SetAccessControl propagates inheritable ACEs through existing, uninspected children.
  # cacls.exe /P calls SetFileSecurity directly on the target directory without propagation
  # and avoids dynamic C# compilation.
  $res = Invoke-CaclsReplace $targetPath 'y'
  if ($res.exitCode -ne 0) { throw ('cacls failed: ' + $res.stderr) }
  if (Check-Path $targetPath) {
    $m = [Text.RegularExpressions.Regex]::Match($res.stdout, '\\(([^/()]+)/[^/()]+\\)\\?')
    if ($m.Success -and $m.Groups[1].Value -and $m.Groups[1].Value.ToLowerInvariant() -ne 'y') {
      $retry = Invoke-CaclsReplace $targetPath $m.Groups[1].Value
      if ($retry.exitCode -ne 0) { throw ('cacls failed: ' + $retry.stderr) }
    }
  }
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
    $isDir = $path -eq $root -or ($allowedDirs -contains $leaf)
    if ($dir -ne $isDir) { throw 'Invalid state type' }
    if ($dir) { $acl = [IO.Directory]::GetAccessControl($path) }
    else { $acl = [IO.File]::GetAccessControl($path) }
  }
  catch [IO.FileNotFoundException] {
    if ($path -match '(?:state|console-diagnostics)\\.sqlite-(?:wal|shm|journal)$') { return }
    throw
  }
  if ($acl.GetOwner($sidType).Value -ne $sid.Value) { throw 'Invalid owner' }
  if ($env:IPAB_STATE_ACTION -eq 'owners') { return }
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
  if ($dir -and $path -ne $root -and ($allowedDirs -contains $leaf) -and (Test-InheritablePrivateDir $path $attrs $acl)) {
    $script:verifiedPrivateDirs += $leaf
  }
}
foreach ($path in $paths) { $change = Check-Path $path; if ($change) { $changes += $change } }
$wasSealed = $false
foreach ($c in $changes) {
  $acl = New-PrivateAcl $c.dir
  if ($c.dir) {
    Set-DirectoryAclNoPropagate $c.path $acl
  } else {
    [IO.File]::SetAccessControl($c.path,$acl)
  }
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
  allowedDirectories: readonly string[] = DEFAULT_STATE_DIRECTORIES,
): boolean {
  const systemRoot = resolveWindowsSystemRoot(process.env);
  const result = execFileSync(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      windowsHide: true,
      cwd: systemRoot || tmpdir(),
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => key.toLowerCase() !== "psmodulepath",
          ),
        ),
        IPAB_SYSTEM_ROOT: systemRoot,
        IPAB_STATE_ROOT: root,
        IPAB_STATE_ENTRIES: entries.join("|"),
        IPAB_STATE_DIRS: allowedDirectories.join("|"),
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

const protectPrivateFilesScript = `
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$sidType = [Security.Principal.SecurityIdentifier]
$entries = @(([string]$env:IPAB_PRIVATE_FILES).Split('|',[StringSplitOptions]::RemoveEmptyEntries))
foreach ($b64 in $entries) {
  $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
  if (![IO.File]::Exists($path)) { continue }
  $attrs = [IO.File]::GetAttributes($path)
  if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid diagnostics path' }
  if ($attrs -band [IO.FileAttributes]::Directory) { throw 'Invalid diagnostics type' }
  $acl = [IO.File]::GetAccessControl($path)
  $ok = $acl.GetOwner($sidType).Value -eq $sid.Value -and $acl.AreAccessRulesProtected
  if ($ok) {
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
    $hasFull = $false
    foreach ($ace in $raw.DiscretionaryAcl) {
      if ($ace.AceType -ne 'AccessAllowed' -or $ace.SecurityIdentifier.Value -ne $sid.Value) { $ok = $false; break }
      if ($ace.AccessMask -eq [int][Security.AccessControl.FileSystemRights]::FullControl) { $hasFull = $true }
    }
    if (!$hasFull) { $ok = $false }
  }
  if (!$ok) {
    $next = [Security.AccessControl.FileSecurity]::new()
    $next.SetAccessRuleProtection($true,$false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow')
    $next.AddAccessRule($rule)
    [IO.File]::SetAccessControl($path,$next)
  }
}
`;

const ENCODED_PROTECT_FILES_SCRIPT = Buffer.from(
  protectPrivateFilesScript,
  "utf16le",
).toString("base64");

export function protectWindowsPrivateFiles(paths: readonly string[]): void {
  if (process.platform !== "win32" || paths.length === 0) return;
  const systemRoot = resolveWindowsSystemRoot(process.env);
  const encodedPaths = paths
    .map((target) => Buffer.from(target, "utf8").toString("base64"))
    .join("|");
  execFileSync(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      ENCODED_PROTECT_FILES_SCRIPT,
    ],
    {
      windowsHide: true,
      cwd: systemRoot || tmpdir(),
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => key.toLowerCase() !== "psmodulepath",
          ),
        ),
        IPAB_PRIVATE_FILES: encodedPaths,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}
