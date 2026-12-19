import { spawn, type ChildProcess } from "node:child_process";
import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runtime } from "./node-runtime.js";

const WORKER_IDLE_TTL_MS = 15_000;
const WORKER_BOOT_TIMEOUT_MS = 15_000;
const WORKER_REQUEST_TIMEOUT_MS = 10_000;

// Paths are passed as base64 frames over stdin, never interpolated into shell code.
const ACL_WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$elevatedAdmin = [bool]($identity.Owner -and $identity.Owner.Value -eq 'S-1-5-32-544')
$sidType = [System.Security.Principal.SecurityIdentifier]
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq '') { continue }
  $parts = $line.Split([char]9)
  $op = $parts[0]
  try {
    if ($op -eq 'protect') {
      if ($parts.Length -ne 2) { throw 'Invalid protect request' }
      $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]))
      $directory = [IO.Directory]::Exists($path)
      if ($directory) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      } else {
        $acl = [Security.AccessControl.FileSecurity]::new()
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow')
      }
      $cur = if ($directory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
      $curOwner = $cur.GetOwner($sidType).Value
      if ($curOwner -ne $sid.Value -and !($elevatedAdmin -and $curOwner -eq 'S-1-5-32-544')) {
        throw 'Path must belong to the current OS account'
      }
      $acl.SetAccessRuleProtection($true, $false)
      $acl.AddAccessRule($rule)
      if ($curOwner -eq 'S-1-5-32-544') {
        $acl.SetOwner($sid)
      }
      if ($directory) {
        [System.IO.Directory]::SetAccessControl($path, $acl)
      } else {
        [System.IO.File]::SetAccessControl($path, $acl)
      }
      [Console]::Out.WriteLine('OK')
    } elseif ($op -eq 'check') {
      if ($parts.Length -lt 3) { throw 'Invalid check request' }
      $inherit = $parts[1] -eq '1'
      for ($i = 2; $i -lt $parts.Length; $i++) {
        $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[$i]))
        if ([IO.Directory]::Exists($path)) { $acl = [IO.Directory]::GetAccessControl($path) }
        else { $acl = [IO.File]::GetAccessControl($path) }
        if ($acl.GetOwner($sidType).Value -ne $sid.Value) {
          throw 'Path must belong to the current OS account'
        }
        $rules = $acl.GetAccessRules($true, $true, $sidType)
        foreach ($rule in $rules) {
          if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -ne $sid.Value) {
            throw 'File must be accessible only by the current OS account'
          }
        }
        if ($inherit) {
          $inheritable = $false
          foreach ($rule in $rules) {
            if ($rule.AccessControlType -eq 'Allow' -and
                $rule.IdentityReference.Value -eq $sid.Value -and
                ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl -and
                [int]$rule.InheritanceFlags -eq 3 -and [int]$rule.PropagationFlags -eq 0) {
              $inheritable = $true
            } else {
              throw 'Directory must inherit account-only FullControl'
            }
          }
          if (!$inheritable) { throw 'Directory must inherit account-only FullControl' }
        }
      }
      [Console]::Out.WriteLine('OK')
    } else {
      throw 'Unknown ACL worker operation'
    }
  } catch {
    $msg = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { 'Windows ACL operation failed' }
    $errB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($msg))
    [Console]::Out.WriteLine('ERR' + [char]9 + $errB64)
  }
  [Console]::Out.Flush()
}
`;

const ENCODED_WORKER_SCRIPT = Buffer.from(
  ACL_WORKER_SCRIPT,
  "utf16le",
).toString("base64");

function encodePath(path: string): string {
  return Buffer.from(path, "utf8").toString("base64");
}

function powershellExecutable(): string {
  const candidate = (
    runtime.process.env.SystemRoot ||
    runtime.process.env.windir ||
    ""
  ).trim();
  const systemRoot = /^[A-Za-z]:\\/.test(candidate) ? candidate : "C:\\Windows";
  return join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function workerCwd(): string {
  return runtime.process.env.SystemRoot || tmpdir();
}

// Redirect PowerShell profile roots to the Windows null device so libuv does
// not re-inject the parent USERPROFILE and PowerShell never creates AppData
// directories inside an isolated/empty HOME (even under elevated accounts).
const WINDOWS_NULL_PROFILE = "\\\\.\\NUL";

const ISOLATED_POWERSHELL_PROFILE_ENV = {
  HOME: WINDOWS_NULL_PROFILE,
  USERPROFILE: WINDOWS_NULL_PROFILE,
  APPDATA: WINDOWS_NULL_PROFILE,
  LOCALAPPDATA: WINDOWS_NULL_PROFILE,
} as const;

const STRIPPED_POWERSHELL_ENV_KEYS = new Set([
  "psmodulepath",
  "home",
  "userprofile",
  "appdata",
  "localappdata",
]);

function sanitizedEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(runtime.process.env).filter(
        ([key]) => !STRIPPED_POWERSHELL_ENV_KEYS.has(key.toLowerCase()),
      ),
    ),
    ...ISOLATED_POWERSHELL_PROFILE_ENV,
  };
}

function setHandleRef(target: unknown, ref: boolean): void {
  if (!target || typeof target !== "object") return;
  const handle = target as { ref?: () => void; unref?: () => void };
  if (ref) handle.ref?.();
  else handle.unref?.();
}

interface PendingLine {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class WindowsAclWorker {
  private readonly child: ChildProcess;
  private readonly ready: Promise<void>;
  private readonly onProcessExit: () => void;
  private buffer = "";
  private stderrText = "";
  private activeLine: PendingLine | null = null;
  private queue: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(private readonly onDispose: (worker: WindowsAclWorker) => void) {
    this.child = spawn(
      powershellExecutable(),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        ENCODED_WORKER_SCRIPT,
      ],
      {
        windowsHide: true,
        cwd: workerCwd(),
        env: sanitizedEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    this.onProcessExit = () => {
      try {
        this.child.kill();
      } catch {
        // Ignore teardown errors during process exit.
      }
    };
    if (typeof process !== "undefined" && typeof process.once === "function") {
      process.once("exit", this.onProcessExit);
    }

    this.child.stdout?.setEncoding("utf8");
    this.child.stderr?.setEncoding("utf8");

    this.child.stdout?.on("data", (chunk: string | Buffer) => {
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (;;) {
        const nl = this.buffer.indexOf("\n");
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).replace(/\r$/, "");
        this.buffer = this.buffer.slice(nl + 1);
        const pending = this.activeLine;
        if (!pending) {
          this.fail(new Error("Unexpected output from Windows ACL worker."));
          return;
        }
        this.activeLine = null;
        clearTimeout(pending.timer);
        pending.resolve(line);
      }
    });

    this.child.stderr?.on("data", (chunk: string | Buffer) => {
      if (this.stderrText.length < 4096) {
        this.stderrText +=
          typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    this.child.on("error", (error: Error) => {
      this.fail(error);
    });
    this.child.on("exit", (code, signal) => {
      if (!this.disposed) {
        const detail = this.stderrText.trim();
        this.fail(
          new Error(
            detail ||
              `Windows ACL worker exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`,
          ),
        );
      }
    });

    this.ready = this.readLine(WORKER_BOOT_TIMEOUT_MS).then((line) => {
      if (line !== "READY") {
        throw new Error(`Unexpected Windows ACL worker banner: ${line}`);
      }
    });
    this.ready.catch(() => {
      // Errors are surfaced to callers awaiting this.ready.
    });
  }

  private setReferenced(referenced: boolean): void {
    setHandleRef(this.child, referenced);
    setHandleRef(this.child.stdin, referenced);
    setHandleRef(this.child.stdout, referenced);
    setHandleRef(this.child.stderr, referenced);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.disposed || this.inFlight > 0) return;
    this.setReferenced(false);
    this.idleTimer = setTimeout(() => {
      this.close();
    }, WORKER_IDLE_TTL_MS);
    this.idleTimer.unref();
  }

  private readLine(timeoutMs: number): Promise<string> {
    if (this.disposed) {
      return Promise.reject(new Error("Windows ACL worker is closed."));
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.activeLine?.timer === timer) {
          this.activeLine = null;
          const error = new Error(
            `Windows ACL worker timed out after ${String(timeoutMs)}ms.`,
          );
          this.fail(error);
          reject(error);
        }
      }, timeoutMs);
      this.activeLine = { resolve, reject, timer };
    });
  }

  private fail(error: Error): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    if (typeof process !== "undefined" && typeof process.off === "function") {
      process.off("exit", this.onProcessExit);
    }
    this.onDispose(this);
    const pending = this.activeLine;
    if (pending) {
      this.activeLine = null;
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    try {
      this.child.kill();
    } catch {
      // Ignore kill errors when worker already exited.
    }
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    if (typeof process !== "undefined" && typeof process.off === "function") {
      process.off("exit", this.onProcessExit);
    }
    this.onDispose(this);
    const pending = this.activeLine;
    if (pending) {
      this.activeLine = null;
      clearTimeout(pending.timer);
      pending.reject(new Error("Windows ACL worker was closed."));
    }
    try {
      this.child.stdin?.end();
      this.child.kill();
    } catch {
      // Ignore close errors.
    }
  }

  request(frame: string): Promise<void> {
    this.inFlight++;
    this.clearIdleTimer();
    this.setReferenced(true);

    const run = async (): Promise<void> => {
      await this.ready;
      if (this.disposed || !this.child.stdin) {
        throw new Error("Windows ACL worker stdin is unavailable.");
      }
      const linePromise = this.readLine(WORKER_REQUEST_TIMEOUT_MS);
      const written = new Promise<void>((resolve, reject) => {
        this.child.stdin!.write(`${frame}\n`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await written;
      const line = await linePromise;
      if (line === "OK") return;
      if (line.startsWith("ERR\t")) {
        const message = Buffer.from(line.slice(4), "base64").toString("utf8");
        throw new Error(message || "Windows ACL check failed");
      }
      const protocolError = new Error(
        `Unexpected Windows ACL worker response: ${line}`,
      );
      this.fail(protocolError);
      throw protocolError;
    };

    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next.finally(() => {
      this.inFlight--;
      if (this.inFlight === 0 && !this.disposed) {
        this.scheduleIdleShutdown();
      }
    });
  }
}

let activeWindowsAclWorker: WindowsAclWorker | null = null;

function getWindowsAclWorker(): WindowsAclWorker {
  if (!activeWindowsAclWorker) {
    activeWindowsAclWorker = new WindowsAclWorker((worker) => {
      if (activeWindowsAclWorker === worker) {
        activeWindowsAclWorker = null;
      }
    });
  }
  return activeWindowsAclWorker;
}

export function closeWindowsAclWorker(): void {
  activeWindowsAclWorker?.close();
  activeWindowsAclWorker = null;
}

export interface FileAccessIO {
  platform: string;
  uid: number | undefined;
  inspect: (path: string) => Promise<{
    mode: number;
    uid: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }>;
  acl: (path: string, protect: boolean, inherit?: boolean) => Promise<void>;
  aclMany?: (paths: string[]) => Promise<void>;
}
const accessIO = (): FileAccessIO => ({
  platform: runtime.process.platform,
  uid: runtime.process.getuid?.(),
  inspect: lstat,
  aclMany: async (paths) => {
    if (paths.length === 0) return;
    const frame = `check\t0\t${paths.map(encodePath).join("\t")}`;
    await getWindowsAclWorker().request(frame);
  },
  acl: async (path, protect, inherit = false) => {
    const frame = protect
      ? `protect\t${encodePath(path)}`
      : `check\t${inherit ? "1" : "0"}\t${encodePath(path)}`;
    await getWindowsAclWorker().request(frame);
  },
});
export async function requireAccountOnly(
  path: string,
  io = accessIO(),
): Promise<void> {
  const info = await io.inspect(path);
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
    throw new Error("secret path must be a regular file or directory");
  if (io.platform === "win32") await io.acl(path, false);
  else if ((info.mode & 0o077) !== 0 || info.uid !== io.uid)
    throw new Error(
      "secret path must be accessible only by the current OS account (chmod 600 file / 700 directory)",
    );
}
export async function readProtected(path: string): Promise<string> {
  await requireAccountOnly(path);
  return readFile(path, "utf8");
}
export async function requireAccountOnlyDirectory(
  path: string,
  io = accessIO(),
): Promise<void> {
  const info = await io.inspect(path);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error("secret parent must be a regular directory");
  if (io.platform === "win32") await io.acl(path, false, true);
  else if ((info.mode & 0o077) !== 0 || info.uid !== io.uid)
    throw new Error(
      "secret parent must be accessible only by the current OS account",
    );
}
export async function requireAccountOnlyMany(
  paths: string[],
  io = accessIO(),
): Promise<void> {
  for (const path of paths) {
    const info = await io.inspect(path);
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
      throw new Error("secret path must be a regular file or directory");
    if (
      io.platform !== "win32" &&
      ((info.mode & 0o077) !== 0 || info.uid !== io.uid)
    )
      throw new Error(
        "secret path must be accessible only by the current OS account",
      );
  }
  if (io.platform === "win32") {
    if (io.aclMany) await io.aclMany(paths);
    else for (const path of paths) await io.acl(path, false);
  }
}
export async function protectAccountOnly(
  path: string,
  io = accessIO(),
): Promise<void> {
  const info = await io.inspect(path);
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
    throw new Error("secret path must be a regular file or directory");
  if (io.platform === "win32") {
    await io.acl(path, true);
    return;
  } else {
    if (info.uid !== io.uid)
      throw new Error("secret path must belong to the current account");
    await chmod(path, info.isDirectory() ? 0o700 : 0o600);
  }
  await requireAccountOnly(path, io);
}
export async function saveProtected(path: string, text: string): Promise<void> {
  const dir = dirname(path),
    created = await mkdir(dir, { recursive: true, mode: 0o700 });
  if (created && runtime.process.platform === "win32")
    await accessIO().acl(dir, true);
  await requireAccountOnlyDirectory(dir);
  await writeFile(path, text, { mode: 0o600, flag: "wx" });
  if (runtime.process.platform === "win32") await accessIO().acl(path, true);
}
