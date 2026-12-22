import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { L1EndpointError } from "./l1-endpoint.js";

const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = 1_000;
const MAX_STDERR_CHARS = 4_096;

const WIN_ACL_WORKER_PS = `
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::SetIn((New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8NoBom)))
$outWriter = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8NoBom)
$outWriter.AutoFlush = $true
[Console]::SetOut($outWriter)

function Assert-IpabSecureDirectory {
  param([string]$targetPath)
  $attrs = [System.IO.File]::GetAttributes($targetPath)
  if (($attrs -band [System.IO.FileAttributes]::Directory) -eq 0) { throw "NOT_DIRECTORY" }
  if ($attrs -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_REJECTED" }
  $acl = [System.IO.Directory]::GetAccessControl($targetPath)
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

function Ensure-IpabSecureDirectory {
  param(
    [string]$anchorDir,
    [object[]]$segments,
    [string]$targetPath
  )
  if (-not ([System.IO.Directory]::Exists($anchorDir) -or [System.IO.File]::Exists($anchorDir))) { throw "MISSING_ROOT_ANCHOR" }
  $anchorAttrs = [System.IO.File]::GetAttributes($anchorDir)
  if (($anchorAttrs -band [System.IO.FileAttributes]::Directory) -eq 0) { throw "NOT_DIRECTORY" }
  if ($anchorAttrs -band [System.IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_REJECTED" }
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
  if ($null -ne $segments) {
    foreach ($seg in $segments) {
      if ([string]::IsNullOrEmpty([string]$seg)) { continue }
      if (-not ([System.IO.Directory]::Exists($seg) -or [System.IO.File]::Exists($seg))) {
        [void][System.IO.Directory]::CreateDirectory($seg, $sec)
      }
      Assert-IpabSecureDirectory $seg
    }
  }
  Assert-IpabSecureDirectory $targetPath
}

function Invoke-IpabAclRequest {
  param([object]$req)
  switch ([string]$req.op) {
    'verify' { Assert-IpabSecureDirectory ([string]$req.dirPath) }
    'ensure' { Ensure-IpabSecureDirectory ([string]$req.anchorDir) @($req.segments) ([string]$req.dirPath) }
    default { throw "UNKNOWN_OP:$($req.op)" }
  }
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line.Length -eq 0) { continue }
  try {
    $req = $line | ConvertFrom-Json
    Invoke-IpabAclRequest $req
    [Console]::Out.WriteLine((@{ ok = $true } | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
}
`;

export type WindowsAclWorkerRequest =
  | { readonly op: "verify"; readonly dirPath: string }
  | {
      readonly op: "ensure";
      readonly anchorDir: string;
      readonly segments: readonly string[];
      readonly dirPath: string;
    };

export interface WindowsAclWorkerOptions {
  readonly requestTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly closeGraceMs?: number;
  readonly spawnWorker?: () => ChildProcessWithoutNullStreams;
}

interface PendingRequest {
  readonly payload: string;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

interface Refable {
  ref?: () => void;
  unref?: () => void;
}

function setChildRef(
  child: ChildProcessWithoutNullStreams,
  ref: boolean,
): void {
  const handles: ReadonlyArray<Refable> = [
    child,
    child.stdin as unknown as Refable,
    child.stdout as unknown as Refable,
    child.stderr as unknown as Refable,
  ];
  for (const h of handles) {
    if (ref) {
      h.ref?.();
    } else {
      h.unref?.();
    }
  }
}

export function resolveWindowsSystemExecutable(
  relativeFromSystem32: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let systemRoot: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (
      key.toLowerCase() === "systemroot" &&
      typeof value === "string" &&
      value.trim().length > 0
    ) {
      systemRoot = value.trim();
      break;
    }
  }
  const root = systemRoot ?? "C:\\Windows";
  return path.win32.join(root, "System32", relativeFromSystem32);
}

export function buildWindowsPowerShellEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // Strip PSModulePath so PowerShell 7 (pwsh) parent shells do not break
    // Windows PowerShell 5.1 module resolution.
    if (key.toLowerCase() === "psmodulepath") continue;
    env[key] = value;
  }
  return env;
}

function defaultSpawnAclWorker(): ChildProcessWithoutNullStreams {
  return spawn(
    resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      WIN_ACL_WORKER_PS,
    ],
    {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildWindowsPowerShellEnv(),
    },
  );
}

export class WindowsAclWorker {
  private readonly requestTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly closeGraceMs: number;
  private readonly spawnWorker: () => ChildProcessWithoutNullStreams;

  private child: ChildProcessWithoutNullStreams | null = null;
  private warmedUp = false;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private inFlight: PendingRequest | null = null;
  private readonly queue: PendingRequest[] = [];
  private requestTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: WindowsAclWorkerOptions = {}) {
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.startupTimeoutMs =
      options.startupTimeoutMs ??
      options.requestTimeoutMs ??
      DEFAULT_STARTUP_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS;
    this.spawnWorker = options.spawnWorker ?? defaultSpawnAclWorker;
  }

  send(request: WindowsAclWorkerRequest): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.queue.push({
        payload: `${JSON.stringify(request)}\n`,
        resolve,
        reject,
      });
      this.drain();
    });
  }

  async close(): Promise<void> {
    this.clearTimers();
    const child = this.detachChild();
    this.rejectAll(new Error("Windows ACL worker closed"));
    if (!child) return;

    const waitExit =
      child.exitCode === null && child.signalCode === null
        ? new Promise<void>((resolve) => {
            const forceKill = setTimeout(() => {
              child.kill();
              resolve();
            }, this.closeGraceMs);
            forceKill.unref();
            const onDone = (): void => {
              clearTimeout(forceKill);
              child.removeListener("exit", onDone);
              child.removeListener("error", onDone);
              resolve();
            };
            child.once("exit", onDone);
            child.once("error", onDone);
          })
        : Promise.resolve();

    child.stdin.end();
    await waitExit;
  }

  private detachChild(): ChildProcessWithoutNullStreams | null {
    const child = this.child;
    this.child = null;
    this.warmedUp = false;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    if (child) {
      const noop = (): void => {};
      child.stdout.removeAllListeners("data");
      child.stderr.removeAllListeners("data");
      child.stdin.removeAllListeners("error");
      child.stdin.on("error", noop);
      child.removeAllListeners("error");
      child.on("error", noop);
      child.removeAllListeners("exit");
    }
    return child;
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const child = this.spawnWorker();
    this.child = child;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      this.handleStdout(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-MAX_STDERR_CHARS);
    });
    child.stdin.on("error", (err: Error) => {
      this.failWorker(
        new Error(`Windows ACL worker stdin error: ${err.message}`),
      );
    });
    child.on("error", (err: Error) => {
      this.failWorker(
        new Error(`Windows ACL worker spawn error: ${err.message}`),
      );
    });
    child.on("exit", (code, signal) => {
      const detail = this.stderrBuffer.trim();
      const suffix = detail ? `: ${detail}` : "";
      this.failWorker(
        new Error(
          `Windows ACL worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})${suffix}`,
        ),
      );
    });
    return child;
  }

  private drain(): void {
    if (this.inFlight || this.queue.length === 0) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    const child = this.ensureChild();
    setChildRef(child, true);
    const req = this.queue.shift()!;
    this.inFlight = req;

    const timeoutMs = this.warmedUp
      ? this.requestTimeoutMs
      : this.startupTimeoutMs;
    this.requestTimer = setTimeout(() => {
      this.failWorker(
        new Error(
          `Windows ACL worker request timed out after ${String(timeoutMs)}ms`,
        ),
      );
    }, timeoutMs);

    child.stdin.write(req.payload, "utf8");
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const nl = this.stdoutBuffer.indexOf("\n");
      if (nl === -1) break;
      const rawLine = this.stdoutBuffer.slice(0, nl).replace(/\r$/, "").trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      if (!rawLine) continue;

      if (!this.inFlight) {
        this.failWorker(
          new Error(`Unexpected output from Windows ACL worker: ${rawLine}`),
        );
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        this.failWorker(
          new Error(`Malformed response from Windows ACL worker: ${rawLine}`),
        );
        return;
      }

      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof (parsed as { ok?: unknown }).ok !== "boolean"
      ) {
        this.failWorker(
          new Error(`Invalid response from Windows ACL worker: ${rawLine}`),
        );
        return;
      }

      const response = parsed as { ok: boolean; error?: unknown };
      this.warmedUp = true;
      clearTimeout(this.requestTimer!);
      this.requestTimer = null;
      const req = this.inFlight;
      this.inFlight = null;

      if (response.ok) {
        req.resolve();
      } else {
        const msg =
          typeof response.error === "string" && response.error.length > 0
            ? response.error
            : "Unknown Windows ACL worker error";
        req.reject(new Error(msg));
      }

      if (this.queue.length > 0) {
        this.drain();
      } else {
        this.scheduleIdleReap();
      }
    }
  }

  private scheduleIdleReap(): void {
    if (!this.child) return;
    setChildRef(this.child, false);
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearTimers(): void {
    if (this.requestTimer) {
      clearTimeout(this.requestTimer);
      this.requestTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private rejectAll(err: Error): void {
    const active = this.inFlight;
    this.inFlight = null;
    if (active) active.reject(err);
    while (this.queue.length > 0) {
      this.queue.shift()!.reject(err);
    }
  }

  private failWorker(err: Error): void {
    this.clearTimers();
    const child = this.detachChild();
    if (child) {
      child.kill();
    }
    this.rejectAll(err);
  }
}

const sharedWindowsAclWorker = new WindowsAclWorker();

export async function closeWindowsAclWorker(): Promise<void> {
  await sharedWindowsAclWorker.close();
}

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
  try {
    await sharedWindowsAclWorker.send({ op: "verify", dirPath });
  } catch (err) {
    throw mapWindowsAclError(dirPath, err);
  }
}

export async function ensureWindowsSecureDirectorySegments(
  anchorDir: string,
  segmentsToCreate: readonly string[],
  dirPath: string,
): Promise<void> {
  try {
    await sharedWindowsAclWorker.send({
      op: "ensure",
      anchorDir,
      segments: segmentsToCreate,
      dirPath,
    });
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
