import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const DEFAULT_STATE_DIRECTORIES = [
  "runtime",
  "logs",
  "swarm-daemon",
  "hub",
  "hub-cache",
] as const;

const WORKER_BUFFER_BYTES = 65_536;
const WORKER_REQUEST_TIMEOUT_MS = 15_000;
const WORKER_IDLE_TTL_MS = 15_000;
const STATUS_PENDING = 0;
const STATUS_OK = 1;
const STATUS_RETRY = 3;

export function resolveWindowsSystemRoot(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = (env.SystemRoot || env.windir || "").trim();
  if (/^[A-Za-z]:\\/.test(candidate)) return candidate;
  return "C:\\Windows";
}

// Persistent hidden PowerShell worker reused across preflights. Use framework
// APIs directly: loading PowerShell's filesystem/ACL cmdlets dominates startup.
// Never invoke Add-Type / csc.exe so enterprise AppLocker / WDAC policies do not block repairs.
// Paths are transmitted strictly as base64 frames over stdin, never interpolated into command text.
const script = `
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$elevatedAdmin = [bool]($identity.Owner -and $identity.Owner.Value -eq 'S-1-5-32-544')
$accountName = $identity.Name
$sidType = [Security.Principal.SecurityIdentifier]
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
function Invoke-CaclsReplace($systemRoot, $targetPath, $answer) {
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
function Check-Path($path, $ctx) {
  try {
    $attrs = [IO.File]::GetAttributes($path)
    if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid state path' }
    $dir = [bool]($attrs -band [IO.FileAttributes]::Directory)
    $leaf = [IO.Path]::GetFileName($path)
    $isDir = $path -eq $ctx.root -or ($ctx.allowedDirs -contains $leaf)
    if ($dir -ne $isDir) { throw 'Invalid state type' }
    if ($dir) { $acl = [IO.Directory]::GetAccessControl($path) }
    else { $acl = [IO.File]::GetAccessControl($path) }
  }
  catch [IO.FileNotFoundException] {
    if ($path -match '(?:state|console-diagnostics)\\.sqlite-(?:wal|shm|journal)$') { return }
    throw
  }
  $curOwner = $acl.GetOwner($sidType).Value
  $needsOwnerFix = $false
  if ($curOwner -ne $sid.Value) {
    if ($ctx.repair -and $elevatedAdmin -and $curOwner -eq 'S-1-5-32-544') {
      $needsOwnerFix = $true
    } else {
      throw 'Invalid owner'
    }
  }
  if ($ctx.action -eq 'owners') { return }
  $private = $false
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace.AceType -ne 'AccessAllowed' -or $ace.SecurityIdentifier.Value -ne $sid.Value) { $private = $false; break }
    $flags = [int]$ace.AceFlags
    if ($ace.AccessMask -eq [int][Security.AccessControl.FileSystemRights]::FullControl -and !($flags -band 8) -and (!$dir -or ($flags -band 15) -eq 3)) { $private = $true }
  }
  if ($needsOwnerFix -or !$private -or ($path -eq $ctx.root -and !$acl.AreAccessRulesProtected)) {
    if (!$ctx.repair -or (!$ctx.managed -and !$private)) { throw 'Not account-only' }
    return @{path=$path; dir=$dir; setOwner=$needsOwnerFix}
  }
  if ($dir -and $path -ne $ctx.root -and ($ctx.allowedDirs -contains $leaf) -and (Test-InheritablePrivateDir $path $attrs $acl)) {
    [void]$ctx.verifiedPrivateDirs.Add($leaf)
  }
}
function Set-DirectoryAclNoPropagate($targetPath, $acl, $ctx) {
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
  $res = Invoke-CaclsReplace $ctx.systemRoot $targetPath 'y'
  if ($res.exitCode -ne 0) { throw ('cacls failed: ' + $res.stderr) }
  if (Check-Path $targetPath $ctx) {
    $m = [Text.RegularExpressions.Regex]::Match($res.stdout, '\\(([^/()]+)/[^/()]+\\)\\?')
    if ($m.Success -and $m.Groups[1].Value -and $m.Groups[1].Value.ToLowerInvariant() -ne 'y') {
      $retry = Invoke-CaclsReplace $ctx.systemRoot $targetPath $m.Groups[1].Value
      if ($retry.exitCode -ne 0) { throw ('cacls failed: ' + $retry.stderr) }
    }
  }
}
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq '') { continue }
  try {
    $parts = $line.Split([char]9)
    if ($parts.Length -ne 6) { throw 'Invalid state ACL request' }
    $systemRoot = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[0]))
    if (!$systemRoot) { $systemRoot = 'C:\\Windows' }
    $root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]))
    $entriesRaw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[2]))
    $dirsRaw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[3]))
    $action = $parts[4]
    $managed = $parts[5] -eq '1'
    if ($action -eq 'normalize-owner') {
      if (!$elevatedAdmin) {
        [Console]::Out.WriteLine('OK' + [char]9 + '0' + [char]9)
        [Console]::Out.Flush()
        continue
      }
      $attrs = [IO.File]::GetAttributes($root)
      if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'Path must be a regular file or directory' }
      $isDir = [bool]($attrs -band [IO.FileAttributes]::Directory)
      if ($isDir -ne $managed) { throw 'Path type mismatch' }
      $acl = if ($isDir) { [IO.Directory]::GetAccessControl($root) } else { [IO.File]::GetAccessControl($root) }
      $curOwner = $acl.GetOwner($sidType).Value
      if ($curOwner -eq 'S-1-5-32-544') {
        $ownerOnly = if ($isDir) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
        $ownerOnly.SetOwner($sid)
        if ($isDir) { [IO.Directory]::SetAccessControl($root, $ownerOnly) }
        else { [IO.File]::SetAccessControl($root, $ownerOnly) }
      } elseif ($curOwner -ne $sid.Value) {
        throw 'Path must belong to the current OS account'
      }
      [Console]::Out.WriteLine('OK' + [char]9 + '1' + [char]9)
      [Console]::Out.Flush()
      continue
    }
    $repair = $action -eq 'prepare'
    $allowedDirs = @($dirsRaw.Split('|',[StringSplitOptions]::RemoveEmptyEntries))
    $ctx = @{
      systemRoot = $systemRoot
      root = $root
      allowedDirs = $allowedDirs
      action = $action
      repair = $repair
      managed = $managed
      verifiedPrivateDirs = [Collections.Generic.HashSet[string]]::new()
    }
    if ($repair -and ![IO.Directory]::Exists($root)) {
      $new = New-PrivateAcl $true
      $new.SetOwner($sid)
      [void][IO.Directory]::CreateDirectory($root,$new)
    }
    $changes = @()
    $paths = @($root)
    foreach ($name in $entriesRaw.Split('|',[StringSplitOptions]::RemoveEmptyEntries)) {
      $paths += [IO.Path]::Combine($root,$name)
    }
    foreach ($path in $paths) { $change = Check-Path $path $ctx; if ($change) { $changes += $change } }
    $wasSealed = $false
    foreach ($c in $changes) {
      $acl = New-PrivateAcl $c.dir
      if ($c.setOwner) { $acl.SetOwner($sid) }
      if ($c.dir) {
        if ($c.setOwner) {
          $ownerOnly = [Security.AccessControl.DirectorySecurity]::new()
          $ownerOnly.SetOwner($sid)
          [IO.Directory]::SetAccessControl($c.path,$ownerOnly)
        }
        Set-DirectoryAclNoPropagate $c.path $acl $ctx
      } else {
        [IO.File]::SetAccessControl($c.path,$acl)
      }
      if (Check-Path $c.path $ctx) { throw 'ACL did not persist' }
      if ($c.path -eq $root) { $wasSealed = $true; break }
    }
    if ($wasSealed) {
      [Console]::Out.WriteLine('OK' + [char]9 + '1' + [char]9)
    } else {
      $encoded = @()
      if ($action -ne 'owners') {
        foreach ($v in $ctx.verifiedPrivateDirs) {
          $encoded += [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))
        }
      }
      [Console]::Out.WriteLine('OK' + [char]9 + '0' + [char]9 + ($encoded -join ','))
    }
  } catch {
    $msg = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { 'Windows state ACL check failed' }
    $errB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($msg))
    [Console]::Out.WriteLine('ERR' + [char]9 + $errB64)
  }
  [Console]::Out.Flush()
}
`;

const ENCODED_SCRIPT = Buffer.from(script, "utf16le").toString("base64");

const BRIDGE_WORKER_SOURCE = String.raw`
import { parentPort, workerData } from "node:worker_threads";
import { spawn } from "node:child_process";

const alive = new Int32Array(workerData.aliveSab, 0, 2);
const child = spawn(workerData.executable, workerData.args, {
  windowsHide: true,
  cwd: workerData.cwd,
  env: workerData.env,
  stdio: ["pipe", "pipe", "pipe"],
});
Atomics.store(alive, 1, child.pid || 0);
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");

let buffer = "";
let stderrText = "";
let ready = false;
let current = null;
const pending = [];
let idleTimer = null;
let closed = false;

function setChildRef(referenced) {
  const fn = referenced ? "ref" : "unref";
  child[fn]?.();
  child.stdin?.[fn]?.();
  child.stdout?.[fn]?.();
  child.stderr?.[fn]?.();
}

function finish(sab, status, text) {
  const ctrl = new Int32Array(sab, 0, 2);
  const bytes = Buffer.from(text, "utf8");
  const out = new Uint8Array(sab, 8);
  const len = Math.min(bytes.length, out.length);
  out.set(bytes.subarray(0, len));
  Atomics.store(ctrl, 1, len);
  Atomics.store(ctrl, 0, status);
  Atomics.notify(ctrl, 0, 1);
}

function clearIdle() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function shutdown(errorMessage) {
  if (closed) return;
  closed = true;
  Atomics.store(alive, 0, 0);
  Atomics.store(alive, 1, 0);
  clearIdle();
  const reason = errorMessage || stderrText.trim() || "Windows state ACL worker exited unexpectedly";
  if (current) {
    const job = current;
    current = null;
    finish(job.sab, 2, reason);
  }
  while (pending.length > 0) {
    finish(pending.shift().sab, 2, reason);
  }
  try {
    child.stdin?.end();
    child.kill();
  } catch {
    // Ignore teardown errors.
  }
  parentPort?.close();
}

function scheduleIdle() {
  clearIdle();
  if (closed || current || pending.length > 0) return;
  setChildRef(false);
  idleTimer = setTimeout(() => {
    if (current || pending.length > 0) return;
    Atomics.store(alive, 0, 0);
    shutdown("idle");
  }, workerData.idleTimeoutMs);
  idleTimer.unref?.();
}

function dispatchNext() {
  if (closed || !ready || current || pending.length === 0) return;
  clearIdle();
  setChildRef(true);
  current = pending.shift();
  child.stdin.write(current.frame + "\n", (error) => {
    if (error) shutdown(error.message);
  });
}

child.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl === -1) break;
    const line = buffer.slice(0, nl).replace(/\r$/, "");
    buffer = buffer.slice(nl + 1);
    if (!ready) {
      if (line === "READY") {
        ready = true;
        dispatchNext();
      } else {
        shutdown("Unexpected Windows state ACL worker banner: " + line);
      }
      continue;
    }
    const job = current;
    current = null;
    if (job) finish(job.sab, 1, line);
    if (pending.length > 0) dispatchNext();
    else scheduleIdle();
  }
});

child.stderr.on("data", (chunk) => {
  if (stderrText.length < 4096) stderrText += chunk;
});

child.on("error", (error) => {
  shutdown(error.message);
});

child.on("exit", (code, signal) => {
  Atomics.store(alive, 1, 0);
  shutdown(
    stderrText.trim() ||
      "Windows state ACL worker exited (code=" +
        String(code) +
        ", signal=" +
        String(signal) +
        ")",
  );
});

parentPort?.on("message", (msg) => {
  if (closed || Atomics.load(alive, 0) !== 1) {
    finish(msg.sab, 3, "");
    return;
  }
  clearIdle();
  pending.push(msg);
  dispatchNext();
});
`;

const BRIDGE_WORKER_URL = new URL(
  `data:text/javascript;base64,${Buffer.from(BRIDGE_WORKER_SOURCE, "utf8").toString("base64")}`,
);

interface ActiveWorker {
  readonly systemRoot: string;
  readonly worker: Worker;
  readonly alive: Int32Array;
  readonly sab: SharedArrayBuffer;
  readonly ctrl: Int32Array;
  readonly payload: Uint8Array;
  readonly onExit: () => void;
}

let activeWorker: ActiveWorker | null = null;

function killPid(pid: number): void {
  if (pid <= 0) return;
  try {
    process.kill(pid);
  } catch {
    // Process already exited.
  }
}

export function closeWindowsStateWorker(): void {
  const handle = activeWorker;
  if (!handle) return;
  activeWorker = null;
  Atomics.store(handle.alive, 0, 0);
  process.off("exit", handle.onExit);
  killPid(Atomics.exchange(handle.alive, 1, 0));
  void handle.worker.terminate();
}

const WINDOWS_NULL_PROFILE = "\\\\.\\NUL";

const STRIPPED_POWERSHELL_ENV_KEYS = new Set([
  "psmodulepath",
  "home",
  "userprofile",
  "appdata",
  "localappdata",
]);

function sanitizeWindowsPowerShellEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(
        ([key]) => !STRIPPED_POWERSHELL_ENV_KEYS.has(key.toLowerCase()),
      ),
    ),
    // Redirect profile roots to the Windows null device so libuv does not
    // re-inject USERPROFILE and PowerShell never creates AppData under HOME.
    HOME: WINDOWS_NULL_PROFILE,
    USERPROFILE: WINDOWS_NULL_PROFILE,
    APPDATA: WINDOWS_NULL_PROFILE,
    LOCALAPPDATA: WINDOWS_NULL_PROFILE,
  };
}

function getWindowsStateWorker(systemRoot: string): ActiveWorker {
  if (
    activeWorker &&
    activeWorker.systemRoot === systemRoot &&
    Atomics.load(activeWorker.alive, 0) === 1
  ) {
    return activeWorker;
  }
  closeWindowsStateWorker();
  const aliveSab = new SharedArrayBuffer(8);
  const alive = new Int32Array(aliveSab, 0, 2);
  Atomics.store(alive, 0, 1);
  const worker = new Worker(BRIDGE_WORKER_URL, {
    workerData: {
      executable: join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        ENCODED_SCRIPT,
      ],
      cwd: systemRoot,
      env: sanitizeWindowsPowerShellEnv(process.env),
      aliveSab,
      idleTimeoutMs: WORKER_IDLE_TTL_MS,
    },
  });
  worker.unref();
  const onExit = () => {
    killPid(Atomics.exchange(alive, 1, 0));
  };
  process.once("exit", onExit);
  const sab = new SharedArrayBuffer(WORKER_BUFFER_BYTES);
  const handle: ActiveWorker = {
    systemRoot,
    worker,
    alive,
    sab,
    ctrl: new Int32Array(sab, 0, 2),
    payload: new Uint8Array(sab, 8),
    onExit,
  };
  worker.on("exit", () => {
    if (activeWorker === handle) {
      activeWorker = null;
      process.off("exit", onExit);
    }
  });
  activeWorker = handle;
  return handle;
}

function sendWorkerRequest(systemRoot: string, frame: string): string {
  for (let attempt = 0; attempt < 2; attempt++) {
    const handle = getWindowsStateWorker(systemRoot);
    Atomics.store(handle.ctrl, 0, STATUS_PENDING);
    handle.worker.postMessage({ frame, sab: handle.sab });
    const waited = Atomics.wait(
      handle.ctrl,
      0,
      STATUS_PENDING,
      WORKER_REQUEST_TIMEOUT_MS,
    );
    if (waited === "timed-out") {
      closeWindowsStateWorker();
      throw new Error(
        `Windows state ACL worker timed out after ${String(WORKER_REQUEST_TIMEOUT_MS)}ms.`,
      );
    }
    const status = Atomics.load(handle.ctrl, 0);
    const length = Atomics.load(handle.ctrl, 1);
    const text = Buffer.from(handle.payload.subarray(0, length)).toString(
      "utf8",
    );
    if (status === STATUS_RETRY) {
      closeWindowsStateWorker();
      continue;
    }
    if (status === STATUS_OK) return text;
    closeWindowsStateWorker();
    throw new Error(text || "Windows state ACL worker failed");
  }
  throw new Error("Windows state ACL worker unavailable");
}

function encodeBase64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

let elevatedWindowsAdmin: boolean | null = null;

export function normalizeElevatedWindowsOwner(
  path: string,
  directory = false,
): void {
  if (process.platform !== "win32" || elevatedWindowsAdmin === false) return;
  const systemRoot = resolveWindowsSystemRoot(process.env);
  const frame = [
    encodeBase64(systemRoot),
    encodeBase64(path),
    "",
    "",
    "normalize-owner",
    directory ? "1" : "0",
  ].join("\t");
  const line = sendWorkerRequest(systemRoot, frame);
  if (line.startsWith("ERR\t")) {
    const message = Buffer.from(line.slice(4), "base64").toString("utf8");
    throw new Error(message || "Windows owner normalization failed");
  }
  if (!line.startsWith("OK\t")) {
    closeWindowsStateWorker();
    throw new Error(`Unexpected Windows state ACL worker response: ${line}`);
  }
  const [, elevatedFlag = "0"] = line.split("\t");
  elevatedWindowsAdmin = elevatedFlag === "1";
}

export function windowsStateAccess(
  root: string,
  entries: string[],
  action: "owners" | "prepare" | "verify",
  managed: boolean,
  onVerifiedPrivateDirs?: (names: readonly string[]) => void,
  allowedDirectories: readonly string[] = DEFAULT_STATE_DIRECTORIES,
): boolean {
  const systemRoot = resolveWindowsSystemRoot(process.env);
  const frame = [
    encodeBase64(systemRoot),
    encodeBase64(root),
    encodeBase64(entries.join("|")),
    encodeBase64(allowedDirectories.join("|")),
    action,
    managed ? "1" : "0",
  ].join("\t");
  const line = sendWorkerRequest(systemRoot, frame);
  if (line.startsWith("ERR\t")) {
    const message = Buffer.from(line.slice(4), "base64").toString("utf8");
    throw new Error(message || "Windows state ACL check failed");
  }
  if (!line.startsWith("OK\t")) {
    closeWindowsStateWorker();
    throw new Error(`Unexpected Windows state ACL worker response: ${line}`);
  }
  const [, sealedFlag = "0", verifiedField = ""] = line.split("\t");
  if (sealedFlag === "1") return true;
  if (onVerifiedPrivateDirs && verifiedField) {
    const verified = verifiedField
      .split(",")
      .map((item) => Buffer.from(item, "base64").toString("utf8"))
      .filter((item) => item.length > 0);
    if (verified.length > 0) onVerifiedPrivateDirs(verified);
  }
  return false;
}

const protectPrivateFilesScript = `
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$elevatedAdmin = [bool]($identity.Owner -and $identity.Owner.Value -eq 'S-1-5-32-544')
$sidType = [Security.Principal.SecurityIdentifier]
$entries = @(([string]$env:IPAB_PRIVATE_FILES).Split('|',[StringSplitOptions]::RemoveEmptyEntries))
foreach ($b64 in $entries) {
  $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
  if (![IO.File]::Exists($path)) { continue }
  $attrs = [IO.File]::GetAttributes($path)
  if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid diagnostics path' }
  if ($attrs -band [IO.FileAttributes]::Directory) { throw 'Invalid diagnostics type' }
  $acl = [IO.File]::GetAccessControl($path)
  $curOwner = $acl.GetOwner($sidType).Value
  if ($curOwner -ne $sid.Value -and !($elevatedAdmin -and $curOwner -eq 'S-1-5-32-544')) {
    throw 'Invalid owner'
  }
  $ok = $curOwner -eq $sid.Value -and $acl.AreAccessRulesProtected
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
    if ($curOwner -eq 'S-1-5-32-544') {
      $next.SetOwner($sid)
    }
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
        ...sanitizeWindowsPowerShellEnv(process.env),
        IPAB_PRIVATE_FILES: encodedPaths,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}
