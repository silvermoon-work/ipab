import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  canonicalizeStateDir,
  computeSidHash,
  computeStateHash,
  defaultVerifyWindowsDirectoryAcl,
  deriveKernelWindowsEndpoint,
  deriveL1Endpoint,
  deriveL1UnixEndpoint,
  deriveL1WindowsEndpoint,
  deriveWindowsKernelEndpoint,
  ensureL1SocketDirectory,
  ensureSecureDirectory,
  L1EndpointError,
  resolveKernelStateDir,
} from "../src/index.js";
import {
  formatWindowsVolumeCanonicalPath,
  parseWhoamiCsvSid,
  queryWindowsCanonicalAndSid,
  resolveWindowsDriveVolumeFast,
} from "../src/l1-endpoint.js";
import {
  buildWindowsPowerShellEnv,
  closeWindowsAclWorker,
  ensureWindowsSecureDirectorySegments,
  mapWindowsAclError,
  resolveWindowsSystemExecutable,
  WindowsAclWorker,
} from "../src/l1-windows-acl.js";

const WIN_PS_TIMEOUT = process.platform === "win32" ? 120_000 : 30_000;

const WIN_FIXTURE_WORKER_PS = `
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::SetIn((New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8NoBom)))
$outWriter = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8NoBom)
$outWriter.AutoFlush = $true
[Console]::SetOut($outWriter)

function Restore-IpabTestOwnerFullControl {
  param([string]$dirPath)
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
    $sid,
    [System.Security.AccessControl.FileSystemRights]::FullControl,
    ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
    [System.Security.AccessControl.PropagationFlags]::None,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
  $acl.AddAccessRule($rule)
  [System.IO.Directory]::SetAccessControl($dirPath, $acl)
}

function Invoke-IpabTestFixture {
  param([object]$req)
  $dirPath = [string]$req.dirPath
  switch ([string]$req.op) {
    'getSddl' {
      return (Get-Acl -LiteralPath $dirPath).Sddl
    }
    'mutateAndGetSddl' {
      switch ([string]$req.mutation) {
        'other-principal' {
          $acl = [System.IO.Directory]::GetAccessControl($dirPath, [System.Security.AccessControl.AccessControlSections]::Access)
          $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-545')),
            [System.Security.AccessControl.FileSystemRights]::ReadAndExecute,
            ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow
          )
          $acl.AddAccessRule($rule)
          [System.IO.Directory]::SetAccessControl($dirPath, $acl)
        }
        'partial-rights' {
          $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
          $acl = New-Object System.Security.AccessControl.DirectorySecurity
          $acl.SetAccessRuleProtection($true, $false)
          $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $sid,
            [System.Security.AccessControl.FileSystemRights]::Modify,
            ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow
          )
          $acl.AddAccessRule($rule)
          [System.IO.Directory]::SetAccessControl($dirPath, $acl)
        }
        'missing-object-inherit' {
          $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
          $acl = New-Object System.Security.AccessControl.DirectorySecurity
          $acl.SetAccessRuleProtection($true, $false)
          $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $sid,
            [System.Security.AccessControl.FileSystemRights]::FullControl,
            [System.Security.AccessControl.InheritanceFlags]::ContainerInherit,
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow
          )
          $acl.AddAccessRule($rule)
          [System.IO.Directory]::SetAccessControl($dirPath, $acl)
        }
        'inherit-only-propagation' {
          $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
          $acl = New-Object System.Security.AccessControl.DirectorySecurity
          $acl.SetAccessRuleProtection($true, $false)
          $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $sid,
            [System.Security.AccessControl.FileSystemRights]::FullControl,
            ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
            [System.Security.AccessControl.PropagationFlags]::InheritOnly,
            [System.Security.AccessControl.AccessControlType]::Allow
          )
          $acl.AddAccessRule($rule)
          [System.IO.Directory]::SetAccessControl($dirPath, $acl)
        }
        'deny-ace' {
          $acl = [System.IO.Directory]::GetAccessControl($dirPath, [System.Security.AccessControl.AccessControlSections]::Access)
          $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            (New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')),
            [System.Security.AccessControl.FileSystemRights]::Write,
            [System.Security.AccessControl.InheritanceFlags]::None,
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Deny
          )
          $acl.AddAccessRule($rule)
          [System.IO.Directory]::SetAccessControl($dirPath, $acl)
        }
        default { throw "UNKNOWN_MUTATION:$($req.mutation)" }
      }
      return (Get-Acl -LiteralPath $dirPath).Sddl
    }
    'getSddlAndRestore' {
      $sddl = (Get-Acl -LiteralPath $dirPath).Sddl
      Restore-IpabTestOwnerFullControl $dirPath
      return $sddl
    }
    'restore' {
      Restore-IpabTestOwnerFullControl $dirPath
      return ''
    }
    default { throw "UNKNOWN_FIXTURE_OP:$($req.op)" }
  }
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line.Length -eq 0) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $val = Invoke-IpabTestFixture $req
    [Console]::Out.WriteLine((@{ ok = $true; value = [string]$val } | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
}
`;

class WindowsFixtureWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private inFlight: {
    resolve: (value: string) => void;
    reject: (err: Error) => void;
  } | null = null;

  send(request: Record<string, string>): Promise<string> {
    if (!this.child) {
      const child = spawn(
        resolveWindowsSystemExecutable(
          "WindowsPowerShell\\v1.0\\powershell.exe",
        ),
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          WIN_FIXTURE_WORKER_PS,
        ],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
          env: buildWindowsPowerShellEnv(),
        },
      );
      this.child = child;
      this.stdoutBuffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (this.child !== child) return;
        this.stdoutBuffer += chunk;
        for (;;) {
          const nl = this.stdoutBuffer.indexOf("\n");
          if (nl === -1) break;
          const line = this.stdoutBuffer.slice(0, nl).replace(/\r$/, "").trim();
          this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
          if (!line || !this.inFlight) continue;
          const active = this.inFlight;
          this.inFlight = null;
          const parsed = JSON.parse(line) as {
            ok: boolean;
            value?: string;
            error?: string;
          };
          if (parsed.ok) {
            active.resolve(parsed.value ?? "");
          } else {
            active.reject(new Error(parsed.error ?? "Fixture worker error"));
          }
        }
      });
      child.on("exit", (code) => {
        if (this.child !== child) return;
        this.child = null;
        if (this.inFlight) {
          const active = this.inFlight;
          this.inFlight = null;
          active.reject(
            new Error(`Fixture worker exited unexpectedly: ${String(code)}`),
          );
        }
      });
    }

    const child = this.child;
    return new Promise<string>((resolve, reject) => {
      this.inFlight = { resolve, reject };
      child.stdin.write(`${JSON.stringify(request)}\n`, "utf8", (err) => {
        if (err && this.inFlight) {
          const active = this.inFlight;
          this.inFlight = null;
          active.reject(err);
        }
      });
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.stdoutBuffer = "";
    if (!child) return;
    const waitExit =
      child.exitCode === null && child.signalCode === null
        ? new Promise<void>((resolve) => {
            const forceKill = setTimeout(() => {
              child.kill();
              resolve();
            }, 1_000);
            forceKill.unref();
            child.once("exit", () => {
              clearTimeout(forceKill);
              resolve();
            });
          })
        : Promise.resolve();
    child.stdin.end();
    await waitExit;
  }
}

const fixtureWorker = new WindowsFixtureWorker();

async function getWindowsSddl(dirPath: string): Promise<string> {
  return fixtureWorker.send({ op: "getSddl", dirPath });
}

async function mutateAndGetWindowsSddl(
  dirPath: string,
  mutation: string,
): Promise<string> {
  return fixtureWorker.send({ op: "mutateAndGetSddl", dirPath, mutation });
}

async function getWindowsSddlAndRestoreOwnerFullControl(
  dirPath: string,
): Promise<string> {
  return fixtureWorker.send({ op: "getSddlAndRestore", dirPath });
}

async function restoreWindowsOwnerFullControl(dirPath: string): Promise<void> {
  await fixtureWorker.send({ op: "restore", dirPath });
}

describe(
  "l1-endpoint derivation and directory security",
  { tags: ["unit"] },
  () => {
    afterAll(async () => {
      await Promise.all([fixtureWorker.close(), closeWindowsAclWorker()]);
    });

    it("validates resolveKernelStateDir and computes deterministic hashes", () => {
      expect(() => resolveKernelStateDir("   ")).toThrow(/must not be empty/);
      expect(() => resolveKernelStateDir("/tmp/a\0b")).toThrow(/NUL bytes/);
      expect(resolveKernelStateDir(".")).toBe(path.resolve("."));

      const h = computeStateHash("/tmp/demo");
      expect(h).toMatch(/^[0-9a-f]{32}$/);
      expect(computeSidHash("S-1-5-21-1000")).toMatch(/^[0-9a-f]{64}$/);
    });

    it(
      "canonicalizes existing directories and rejects invalid paths",
      { timeout: WIN_PS_TIMEOUT },
      async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "ipab-hc-canon-"));
        try {
          const canon = canonicalizeStateDir(dir);
          expect(canon.length).toBeGreaterThan(0);
          expect(() => canonicalizeStateDir(`${dir}\0x`)).toThrow(/NUL/);
          expect(() =>
            canonicalizeStateDir(path.join(dir, "does-not-exist")),
          ).toThrow(/does not exist/);
          const file = path.join(dir, "file.txt");
          await writeFile(file, "hi");
          expect(() => canonicalizeStateDir(file)).toThrow(/not a directory/);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it(
      "derives Unix and Windows L1 endpoints across platforms and enforces sun_path limit",
      { timeout: WIN_PS_TIMEOUT },
      async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "ipab-hc-ep-"));
        try {
          const darwinSock = deriveL1UnixEndpoint("/tmp/state", {
            platform: "darwin",
            euid: 501,
            runUserExists: false,
          });
          expect(darwinSock).toMatch(
            /^\/private\/tmp\/ipab-501\/[0-9a-f]{32}-host\.sock$/,
          );

          const linuxRunUser = deriveL1UnixEndpoint("/tmp/state", {
            platform: "linux",
            euid: 1000,
            runUserExists: true,
          });
          expect(linuxRunUser).toMatch(
            /^\/run\/user\/1000\/ipab\/[0-9a-f]{32}-host\.sock$/,
          );

          const linuxTmp = deriveL1UnixEndpoint("/tmp/state", {
            platform: "linux",
            euid: 1000,
            runUserExists: false,
          });
          expect(linuxTmp).toMatch(
            /^\/tmp\/ipab-1000\/[0-9a-f]{32}-host\.sock$/,
          );

          const otherUnix = deriveL1UnixEndpoint("/tmp/state", {
            platform: "freebsd",
            euid: 42,
            runUserExists: false,
          });
          expect(otherUnix).toMatch(
            /^\/tmp\/ipab-42\/[0-9a-f]{32}-host\.sock$/,
          );

          expect(() =>
            deriveL1UnixEndpoint("/tmp/state", {
              platform: "darwin",
              euid: "9".repeat(60) as unknown as number,
              runUserExists: false,
            }),
          ).toThrow(L1EndpointError);

          const winPipe = deriveL1WindowsEndpoint("C:\\ipab", "S-1-5-21-1");
          expect(winPipe).toMatch(
            /^\\\\\.\\pipe\\ipab-host-[0-9a-f]{64}-[0-9a-f]{32}$/,
          );

          // deriveL1Endpoint on win32 (injected kernel endpoint)
          const sidHash = computeSidHash("S-1-5-21-1");
          const stateHash = computeStateHash(dir);
          const winInfo = deriveL1Endpoint(dir, {
            platform: "win32",
            deriveKernelEndpointFn: () =>
              `\\\\.\\pipe\\ipab-${sidHash}-${stateHash}`,
          });
          expect(winInfo.endpoint).toBe(
            `\\\\.\\pipe\\ipab-host-${sidHash}-${stateHash}`,
          );
          expect(winInfo.stateHash).toBe(stateHash);

          const winInfoCanon = deriveL1Endpoint(dir, {
            platform: "win32",
            canonicalize: (p) => `${p}-canon`,
            deriveKernelEndpointFn: () =>
              `\\\\.\\pipe\\ipab-${sidHash}-${stateHash}`,
          });
          expect(winInfoCanon.canonicalDir).toBe(`${dir}-canon`);

          expect(() =>
            deriveL1Endpoint(dir, {
              platform: "win32",
              deriveKernelEndpointFn: () => "\\\\.\\pipe\\bad",
            }),
          ).toThrow(L1EndpointError);

          // deriveL1Endpoint on unix (simulated with fixed POSIX canonical path)
          const linuxInfo = deriveL1Endpoint(dir, {
            platform: "linux",
            canonicalize: () => "/tmp/ipab-hc-state",
            geteuid: () => 1000,
            pathExists: () => true,
          });
          expect(linuxInfo.endpoint).toMatch(/^\/run\/user\/1000\/ipab\//);

          const linuxDefaultPath = deriveL1Endpoint(dir, {
            platform: "linux",
            canonicalize: () => "/tmp/ipab-hc-state",
            geteuid: () => 999_998,
          });
          expect(linuxDefaultPath.endpoint).toMatch(/^\/tmp\/ipab-999998\//);

          const nativeInfo = deriveL1Endpoint(dir);
          expect(nativeInfo.stateHash).toBe(
            computeStateHash(nativeInfo.canonicalDir),
          );
          if (process.platform === "win32") {
            expect(nativeInfo.endpoint).toMatch(
              new RegExp(
                `^\\\\\\\\\\.\\\\pipe\\\\ipab-host-[0-9a-f]{64}-${nativeInfo.stateHash}$`,
              ),
            );
            const sameDirWithTrailingSep = deriveL1Endpoint(
              `${dir}${path.sep}`,
            );
            expect(sameDirWithTrailingSep.canonicalDir).toBe(
              nativeInfo.canonicalDir,
            );
            expect(sameDirWithTrailingSep.stateHash).toBe(nativeInfo.stateHash);
            expect(sameDirWithTrailingSep.endpoint).toBe(nativeInfo.endpoint);

            const nativeWithCanonOverride = deriveL1Endpoint(dir, {
              canonicalize: (p) => `${p}-override`,
            });
            expect(nativeWithCanonOverride.canonicalDir).toBe(
              `${dir}-override`,
            );
            expect(nativeWithCanonOverride.stateHash).toBe(
              nativeInfo.stateHash,
            );
            expect(nativeWithCanonOverride.endpoint).toBe(nativeInfo.endpoint);
          }

          expect(() =>
            deriveL1Endpoint(dir, {
              platform: "linux",
              canonicalize: () => "/tmp/ipab-hc-state",
              geteuid: undefined as unknown as () => number,
            }),
          ).toThrow(L1EndpointError);

          // Cross-platform tests for queryWindowsCanonicalAndSid fast path & fallback
          const fallbackMock = vi.fn().mockReturnValue({
            canonical: "\\\\?\\Volume{fb}\\state",
            sid: "S-1-5-21-999",
          });
          expect(
            queryWindowsCanonicalAndSid("C:\\state", {
              realpathSyncNative: () => "C:\\state",
              resolveVolume: () => "\\\\?\\Volume{111}\\",
              queryUserSid: () => "S-1-5-21-1001",
              fallback: fallbackMock,
            }),
          ).toEqual({
            canonical: "\\\\?\\Volume{111}\\state",
            sid: "S-1-5-21-1001",
          });
          expect(fallbackMock).not.toHaveBeenCalled();

          // Canonical returns null (e.g. UNC path) -> falls back
          expect(
            queryWindowsCanonicalAndSid("\\\\server\\share\\state", {
              realpathSyncNative: () => "\\\\server\\share\\state",
              resolveVolume: () => null,
              queryUserSid: () => "S-1-5-21-1001",
              fallback: fallbackMock,
            }),
          ).toEqual({
            canonical: "\\\\?\\Volume{fb}\\state",
            sid: "S-1-5-21-999",
          });
          expect(fallbackMock).toHaveBeenCalledTimes(1);

          // SID returns null -> falls back
          expect(
            queryWindowsCanonicalAndSid("C:\\state", {
              realpathSyncNative: () => "C:\\state",
              resolveVolume: () => "\\\\?\\Volume{111}\\",
              queryUserSid: () => null,
              fallback: fallbackMock,
            }),
          ).toEqual({
            canonical: "\\\\?\\Volume{fb}\\state",
            sid: "S-1-5-21-999",
          });
          expect(fallbackMock).toHaveBeenCalledTimes(2);

          // realpathSyncNative throws -> falls back
          expect(
            queryWindowsCanonicalAndSid("C:\\state", {
              realpathSyncNative: () => {
                throw new Error("boom");
              },
              fallback: fallbackMock,
            }),
          ).toEqual({
            canonical: "\\\\?\\Volume{fb}\\state",
            sid: "S-1-5-21-999",
          });
          expect(fallbackMock).toHaveBeenCalledTimes(3);

          // deriveKernelWindowsEndpoint & deriveWindowsKernelEndpoint
          const kernelPipe = deriveKernelWindowsEndpoint(
            "\\\\?\\Volume{abc}\\state",
            "S-1-5-21-1",
          );
          const l1Pipe = deriveL1WindowsEndpoint(
            "\\\\?\\Volume{abc}\\state",
            "S-1-5-21-1",
          );
          expect(kernelPipe).toMatch(
            /^\\\\\.\\pipe\\ipab-[0-9a-f]{64}-[0-9a-f]{32}$/,
          );
          expect(kernelPipe).not.toBe(l1Pipe);
          expect(
            deriveWindowsKernelEndpoint(dir, {
              realpathSyncNative: () => "C:\\state",
              resolveVolume: () => "\\\\?\\Volume{abc}\\",
              queryUserSid: () => "S-1-5-21-1",
              fallback: fallbackMock,
            }),
          ).toBe(kernelPipe);
          const notADir = path.join(dir, "file.txt");
          await writeFile(notADir, "x", "utf8");
          expect(() => deriveWindowsKernelEndpoint(notADir)).toThrow(
            "not a directory",
          );
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it(
      "enforces ensureSecureDirectory and ensureL1SocketDirectory checks",
      { timeout: WIN_PS_TIMEOUT },
      async () => {
        const base = await mkdtemp(path.join(tmpdir(), "ipab-hc-sec-"));
        try {
          const target = path.join(base, "nested", "state");
          const created = await ensureSecureDirectory(target);
          expect(created).toBe(target);

          // Re-verifying existing secure directory succeeds without altering ACL
          const sddlBefore =
            process.platform === "win32" ? await getWindowsSddl(target) : null;
          await expect(ensureSecureDirectory(target)).resolves.toBe(target);
          if (process.platform === "win32") {
            expect(await getWindowsSddl(target)).toBe(sddlBefore);
          }

          // Symlink / Windows junction rejected
          const linkPath = path.join(base, "link");
          await symlink(
            target,
            linkPath,
            process.platform === "win32" ? "junction" : "dir",
          );
          await expect(ensureSecureDirectory(linkPath)).rejects.toMatchObject({
            code: "SYMLINK_REJECTED",
          });

          // Regular file rejected
          const filePath = path.join(base, "not-a-dir");
          await writeFile(filePath, "x");
          await expect(ensureSecureDirectory(filePath)).rejects.toMatchObject({
            code: "INSECURE_DIRECTORY",
          });

          // UID mismatch & broad mode rejected (POSIX)
          if (process.platform !== "win32") {
            await expect(
              ensureSecureDirectory(target, { geteuid: () => 999_999 }),
            ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });

            await chmod(target, 0o755);
            await expect(ensureSecureDirectory(target)).rejects.toMatchObject({
              code: "INSECURE_DIRECTORY",
            });
            await chmod(target, 0o700);
          }

          // Windows real ACL checks on non-exclusive inherited dir, file, junction & simulated POSIX
          if (process.platform === "win32") {
            // Default inherited temp dir (non-exclusive) is rejected without modification
            const plainDir = path.join(base, "plain-inherited");
            await mkdir(plainDir);
            const plainSddlBefore = await getWindowsSddl(plainDir);
            await expect(ensureSecureDirectory(plainDir)).rejects.toMatchObject(
              {
                code: "ACL_VIOLATION",
              },
            );
            expect(await getWindowsSddl(plainDir)).toBe(plainSddlBefore);

            // Direct defaultVerifyWindowsDirectoryAcl on file & junction + creating under junction/file
            await expect(
              defaultVerifyWindowsDirectoryAcl(filePath),
            ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });
            await expect(
              defaultVerifyWindowsDirectoryAcl(linkPath),
            ).rejects.toMatchObject({ code: "SYMLINK_REJECTED" });
            await expect(
              ensureSecureDirectory(path.join(linkPath, "child")),
            ).rejects.toMatchObject({ code: "SYMLINK_REJECTED" });
            await expect(
              ensureSecureDirectory(path.join(filePath, "child")),
            ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });

            // Simulated POSIX branch coverage on Windows (uid mismatch + symlink + file)
            await expect(
              ensureSecureDirectory(path.join(base, "posix-sim"), {
                platform: "linux",
                geteuid: () => 999_999,
              }),
            ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });
            await expect(
              ensureSecureDirectory(linkPath, {
                platform: "linux",
                geteuid: () => 0,
              }),
            ).rejects.toMatchObject({ code: "SYMLINK_REJECTED" });
            await expect(
              ensureSecureDirectory(filePath, {
                platform: "linux",
                geteuid: () => 0,
              }),
            ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });
          }

          // Windows ACL delegation (injected verifier branch)
          const verifyWindowsAcl = vi.fn().mockResolvedValue(undefined);
          await ensureSecureDirectory(target, {
            platform: "win32",
            verifyWindowsAcl,
          });
          expect(verifyWindowsAcl).toHaveBeenCalledWith(target);

          // ensureL1SocketDirectory: Windows named pipe is no-op, POSIX verifies parent
          await expect(
            ensureL1SocketDirectory("\\\\.\\pipe\\ipab-host-a-b"),
          ).resolves.toBeUndefined();
          const sockParent = path.join(base, "sockdir");
          await ensureL1SocketDirectory(path.join(sockParent, "x-host.sock"));
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      },
    );

    it(
      "rejects insecure Windows directory ACLs without mutating existing SDDL",
      { timeout: WIN_PS_TIMEOUT },
      async () => {
        if (process.platform !== "win32") return;
        const base = await mkdtemp(path.join(tmpdir(), "ipab-hc-acl-"));
        try {
          const cases = [
            "other-principal",
            "partial-rights",
            "missing-object-inherit",
            "inherit-only-propagation",
            "deny-ace",
          ] as const;

          for (const caseName of cases) {
            const badDir = path.join(base, `bad-${caseName}`);
            await ensureSecureDirectory(badDir);
            let restored = false;
            try {
              const badSddlBefore = await mutateAndGetWindowsSddl(
                badDir,
                caseName,
              );
              await expect(ensureSecureDirectory(badDir)).rejects.toMatchObject(
                {
                  code: "ACL_VIOLATION",
                },
              );
              // Rejection must never implicitly repair or alter the existing directory ACL
              const badSddlAfter =
                await getWindowsSddlAndRestoreOwnerFullControl(badDir);
              restored = true;
              expect(badSddlAfter).toBe(badSddlBefore);
            } finally {
              if (!restored) {
                // Restore current-user FullControl so temp fixture cleanup can remove InheritOnly/restricted dirs
                await restoreWindowsOwnerFullControl(badDir).catch(() => {});
              }
            }
          }
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      },
    );

    it(
      "verifies intermediate directory owner/DACL level-by-level including concurrent existence on Windows",
      { timeout: WIN_PS_TIMEOUT },
      async () => {
        if (process.platform !== "win32") return;
        const base = await mkdtemp(path.join(tmpdir(), "ipab-hc-mid-"));
        try {
          // Multi-level creation: every intermediate segment has verified exclusive current-user ACL
          const multiLvl1 = path.join(base, "multi-lvl1");
          const multiLvl2 = path.join(multiLvl1, "lvl2");
          const multiLeaf = path.join(multiLvl2, "state");
          await expect(ensureSecureDirectory(multiLeaf)).resolves.toBe(
            multiLeaf,
          );
          await expect(
            defaultVerifyWindowsDirectoryAcl(multiLvl1),
          ).resolves.toBeUndefined();
          await expect(
            defaultVerifyWindowsDirectoryAcl(multiLvl2),
          ).resolves.toBeUndefined();
          await expect(
            defaultVerifyWindowsDirectoryAcl(multiLeaf),
          ).resolves.toBeUndefined();

          // Concurrent-existence: insecure intermediate segment fails closed BEFORE descending
          const raceBadMid = path.join(base, "race-bad-mid");
          const raceBadChild = path.join(raceBadMid, "state");
          await mkdir(raceBadMid);
          const raceBadSddlBefore = await getWindowsSddl(raceBadMid);
          await expect(
            ensureWindowsSecureDirectorySegments(
              base,
              [raceBadMid, raceBadChild],
              raceBadChild,
            ),
          ).rejects.toMatchObject({ code: "ACL_VIOLATION" });
          expect(await getWindowsSddl(raceBadMid)).toBe(raceBadSddlBefore);
          await expect(access(raceBadChild)).rejects.toMatchObject({
            code: "ENOENT",
          });

          // Concurrent-existence: intermediate junction fails closed BEFORE descending
          const raceLinkMid = path.join(base, "race-link-mid");
          const raceLinkChild = path.join(raceLinkMid, "state");
          await symlink(multiLeaf, raceLinkMid, "junction");
          await expect(
            ensureWindowsSecureDirectorySegments(
              base,
              [raceLinkMid, raceLinkChild],
              raceLinkChild,
            ),
          ).rejects.toMatchObject({ code: "SYMLINK_REJECTED" });
          await expect(access(raceLinkChild)).rejects.toMatchObject({
            code: "ENOENT",
          });

          // Concurrent-existence: intermediate file fails closed BEFORE descending
          const raceFileMid = path.join(base, "race-file-mid");
          const raceFileChild = path.join(raceFileMid, "state");
          await writeFile(raceFileMid, "not-a-dir");
          await expect(
            ensureWindowsSecureDirectorySegments(
              base,
              [raceFileMid, raceFileChild],
              raceFileChild,
            ),
          ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });

          // Concurrent-existence: valid secure intermediate segment succeeds and creates child
          const raceGoodMid = path.join(base, "race-good-mid");
          const raceGoodChild = path.join(raceGoodMid, "state");
          await ensureSecureDirectory(raceGoodMid);
          await expect(
            ensureWindowsSecureDirectorySegments(
              base,
              [raceGoodMid, raceGoodChild],
              raceGoodChild,
            ),
          ).resolves.toBeUndefined();
          await expect(
            defaultVerifyWindowsDirectoryAcl(raceGoodChild),
          ).resolves.toBeUndefined();
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      },
    );

    it("serializes WindowsAclWorker requests, handles timeouts/crashes/malformed output, and reaps idle workers", async () => {
      interface FakeChild extends EventEmitter {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        killed: boolean;
        kill: ReturnType<typeof vi.fn>;
        ref: ReturnType<typeof vi.fn>;
        unref: ReturnType<typeof vi.fn>;
      }

      const spawned: FakeChild[] = [];
      const createFakeChild = (): FakeChild => {
        const ee = new EventEmitter() as FakeChild;
        ee.stdin = new PassThrough();
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.exitCode = null;
        ee.signalCode = null;
        ee.killed = false;
        ee.ref = vi.fn();
        ee.unref = vi.fn();
        ee.kill = vi.fn(() => {
          ee.killed = true;
          ee.exitCode = 1;
          ee.emit("exit", 1, null);
          return true;
        });
        ee.stdin.on("finish", () => {
          if (ee.exitCode === null) {
            ee.exitCode = 0;
            ee.emit("exit", 0, null);
          }
        });
        spawned.push(ee);
        return ee;
      };

      // 1. Serialized queue + error propagation + idle reap
      const receivedLines: string[] = [];
      const worker = new WindowsAclWorker({
        requestTimeoutMs: 200,
        idleTimeoutMs: 40,
        closeGraceMs: 30,
        spawnWorker: () => {
          const c = createFakeChild();
          let buf = "";
          c.stdin.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            for (;;) {
              const nl = buf.indexOf("\n");
              if (nl === -1) break;
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              receivedLines.push(line);
              const req = JSON.parse(line) as { dirPath: string };
              if (req.dirPath === "bad") {
                c.stdout.write(
                  `\n${JSON.stringify({ ok: false, error: "OWNER_MISMATCH:S-1-5-18" })}\n`,
                );
              } else if (req.dirPath === "bad-empty") {
                c.stdout.write(`${JSON.stringify({ ok: false })}\n`);
              } else if (req.dirPath === "hang") {
                // intentionally no response to trigger timeout
              } else if (req.dirPath === "malformed") {
                c.stdout.write("not-json\n");
              } else if (req.dirPath === "json-null") {
                c.stdout.write("null\n");
              } else if (req.dirPath === "json-array") {
                c.stdout.write("[]\n");
              } else if (req.dirPath === "bad-shape") {
                c.stdout.write(`${JSON.stringify({ ok: "yes" })}\n`);
              } else if (req.dirPath === "split-utf8") {
                const payload = Buffer.from(
                  `${JSON.stringify({ ok: false, error: "ACL_ERR:中文路径" })}\n`,
                  "utf8",
                );
                // Split right in the middle of the 3-byte UTF-8 sequence for '中'
                const splitAt = payload.indexOf(0xe4) + 1;
                c.stdout.write(payload.subarray(0, splitAt));
                c.stdout.write(payload.subarray(splitAt));
              } else if (req.dirPath === "close-then-enoent") {
                c.stdin.removeAllListeners("finish");
                setTimeout(() => {
                  c.stdin.emit("error", new Error("EPIPE"));
                  c.emit("error", new Error("spawn powershell.exe ENOENT"));
                }, 10);
              } else if (req.dirPath === "stdin-err") {
                setTimeout(() => c.stdin.emit("error", new Error("EPIPE")), 5);
              } else if (req.dirPath === "spawn-err") {
                setTimeout(() => c.emit("error", new Error("ENOENT")), 5);
              } else if (req.dirPath === "crash") {
                setTimeout(() => {
                  c.stderr.write("fatal boom");
                  c.exitCode = 2;
                  c.emit("exit", 2, null);
                }, 10);
              } else if (req.dirPath === "stuck-close") {
                c.stdin.removeAllListeners("finish");
                c.stdout.write(`${JSON.stringify({ ok: true })}\n`);
              } else {
                c.stdout.write(`${JSON.stringify({ ok: true })}\n`);
              }
            }
          });
          return c as unknown as ChildProcessWithoutNullStreams;
        },
      });

      const p1 = worker.send({ op: "verify", dirPath: "d1" });
      const p2 = worker.send({
        op: "ensure",
        anchorDir: "a",
        segments: ["d2"],
        dirPath: "d2",
      });
      await Promise.all([p1, p2]);
      expect(spawned).toHaveLength(1);
      expect(receivedLines).toHaveLength(2);

      await expect(
        worker.send({ op: "verify", dirPath: "bad" }),
      ).rejects.toThrow("OWNER_MISMATCH:S-1-5-18");
      await expect(
        worker.send({ op: "verify", dirPath: "bad-empty" }),
      ).rejects.toThrow("Unknown Windows ACL worker error");

      // Wait for idle auto-reap to close the worker cleanly
      await new Promise((r) => setTimeout(r, 90));
      expect(spawned[0]!.exitCode).toBe(0);

      // Next request lazily spawns a fresh worker
      await expect(
        worker.send({ op: "verify", dirPath: "d3" }),
      ).resolves.toBeUndefined();
      expect(spawned).toHaveLength(2);

      // Unexpected stdout while idle resets worker
      spawned[1]!.stdout.write("stray-output\n");
      expect(spawned[1]!.kill).toHaveBeenCalled();

      // Timeout kills & discards dead worker, next call respawns
      await expect(
        worker.send({ op: "verify", dirPath: "hang" }),
      ).rejects.toThrow(/timed out/);
      expect(spawned[2]!.kill).toHaveBeenCalled();

      // Crash rejects both in-flight and queued requests, then respawns cleanly
      const crashP1 = worker.send({ op: "verify", dirPath: "crash" });
      const crashP2 = worker.send({ op: "verify", dirPath: "queued-after" });
      await expect(crashP1).rejects.toThrow(/exited unexpectedly.*fatal boom/);
      await expect(crashP2).rejects.toThrow(/exited unexpectedly.*fatal boom/);

      // Stdin error, spawn error, malformed JSON, and invalid response shape fail & reset worker
      await expect(
        worker.send({ op: "verify", dirPath: "stdin-err" }),
      ).rejects.toThrow(/stdin error: EPIPE/);
      await expect(
        worker.send({ op: "verify", dirPath: "spawn-err" }),
      ).rejects.toThrow(/spawn error: ENOENT/);
      await expect(
        worker.send({ op: "verify", dirPath: "malformed" }),
      ).rejects.toThrow(/Malformed response/);
      await expect(
        worker.send({ op: "verify", dirPath: "json-null" }),
      ).rejects.toThrow(/Invalid response/);
      await expect(
        worker.send({ op: "verify", dirPath: "json-array" }),
      ).rejects.toThrow(/Invalid response/);
      await expect(
        worker.send({ op: "verify", dirPath: "bad-shape" }),
      ).rejects.toThrow(/Invalid response/);

      // Split multi-byte UTF-8 across stdout chunks decodes cleanly without corruption
      await expect(
        worker.send({ op: "verify", dirPath: "split-utf8" }),
      ).rejects.toThrow("ACL_ERR:中文路径");

      // Immediate close after spawn followed by async ENOENT/EPIPE never throws unhandled 'error'
      const pendingCloseAssertion = expect(
        worker.send({
          op: "verify",
          dirPath: "close-then-enoent",
        }),
      ).rejects.toThrow(/closed/);
      await worker.close();
      await pendingCloseAssertion;
      await new Promise((r) => setTimeout(r, 25));

      // Force-kill fallback when child ignores stdin EOF on close, plus idempotent close
      await expect(
        worker.send({ op: "verify", dirPath: "stuck-close" }),
      ).resolves.toBeUndefined();
      const stuckChild = spawned[spawned.length - 1]!;
      await worker.close();
      expect(stuckChild.kill).toHaveBeenCalled();
      await worker.close();

      // startupTimeoutMs applies to cold-start request, requestTimeoutMs applies once warmed up
      const tieredWorker = new WindowsAclWorker({
        startupTimeoutMs: 120,
        requestTimeoutMs: 40,
        spawnWorker: () => {
          const c = createFakeChild();
          let buf = "";
          c.stdin.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            for (;;) {
              const nl = buf.indexOf("\n");
              if (nl === -1) break;
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              const req = JSON.parse(line) as { dirPath: string };
              if (req.dirPath === "slow-boot") {
                setTimeout(() => {
                  c.stdout.write(`${JSON.stringify({ ok: true })}\n`);
                }, 60);
              }
            }
          });
          return c as unknown as ChildProcessWithoutNullStreams;
        },
      });
      await expect(
        tieredWorker.send({ op: "verify", dirPath: "slow-boot" }),
      ).resolves.toBeUndefined();
      await expect(
        tieredWorker.send({ op: "verify", dirPath: "warm-hang" }),
      ).rejects.toThrow(/timed out after 40ms/);
      await tieredWorker.close();

      // mapWindowsAclError preserves all error codes
      expect(
        mapWindowsAclError("C:\\x", new Error("SYMLINK_REJECTED")).code,
      ).toBe("SYMLINK_REJECTED");
      expect(mapWindowsAclError("C:\\x", new Error("NOT_DIRECTORY")).code).toBe(
        "INSECURE_DIRECTORY",
      );
      expect(
        mapWindowsAclError("C:\\x", { stderr: "OWNER_MISMATCH:S-1" }).code,
      ).toBe("ACL_VIOLATION");
      expect(mapWindowsAclError("C:\\x", "RAW_ERR").code).toBe("ACL_VIOLATION");
    });

    it("parses Windows whoami CSV SIDs, formats Volume GUID paths, and sanitizes PowerShell env", () => {
      expect(
        parseWhoamiCsvSid(
          '"DESKTOP-1\\alice","S-1-5-21-1000-2000-3000-1001"\r\n',
        ),
      ).toBe("S-1-5-21-1000-2000-3000-1001");
      expect(parseWhoamiCsvSid("")).toBeNull();
      expect(parseWhoamiCsvSid('"DESKTOP-1\\alice","not-a-sid"')).toBeNull();

      const guid = "\\\\?\\Volume{527d1310-7ac3-450d-8947-432c487cee00}\\";
      const resolveVol = (root: string) => (root === "D:\\" ? guid : null);
      expect(
        formatWindowsVolumeCanonicalPath("d:\\Code\\ipab\\", resolveVol),
      ).toBe(`${guid}Code\\ipab`);
      expect(
        formatWindowsVolumeCanonicalPath("\\\\?\\D:\\Code\\ipab", resolveVol),
      ).toBe(`${guid}Code\\ipab`);
      expect(formatWindowsVolumeCanonicalPath("D:\\", resolveVol)).toBe(guid);
      expect(
        formatWindowsVolumeCanonicalPath(`${guid}Code\\ipab\\`, resolveVol),
      ).toBe(`${guid}Code\\ipab`);
      expect(formatWindowsVolumeCanonicalPath(guid, resolveVol)).toBe(guid);
      expect(
        formatWindowsVolumeCanonicalPath("\\\\server\\share\\dir", resolveVol),
      ).toBeNull();
      expect(
        formatWindowsVolumeCanonicalPath("Z:\\missing", resolveVol),
      ).toBeNull();
      expect(
        formatWindowsVolumeCanonicalPath("D:\\bad-vol", () => "invalid-guid"),
      ).toBeNull();

      const cleaned = buildWindowsPowerShellEnv({
        PATH: "C:\\Windows",
        PSModulePath: "C:\\pwsh7\\Modules",
        psmodulepath: "C:\\other",
        PSMODULEPATH: "C:\\upper",
        KEEP_ME: "1",
      });
      expect(cleaned).toEqual({ PATH: "C:\\Windows", KEEP_ME: "1" });

      // Trusted Windows system executable resolution under SystemRoot
      expect(
        resolveWindowsSystemExecutable("mountvol.exe", {
          SystemRoot: "D:\\WinOS",
        }),
      ).toBe("D:\\WinOS\\System32\\mountvol.exe");
      expect(
        resolveWindowsSystemExecutable("whoami.exe", {
          SYSTEMROOT: "E:\\Windows",
        }),
      ).toBe("E:\\Windows\\System32\\whoami.exe");
      expect(
        resolveWindowsSystemExecutable(
          "WindowsPowerShell\\v1.0\\powershell.exe",
          { SystemRoot: "   " },
        ),
      ).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      expect(resolveWindowsSystemExecutable("mountvol.exe", {})).toBe(
        "C:\\Windows\\System32\\mountvol.exe",
      );
    });

    it("re-resolves Windows drive volume GUIDs when a drive letter is reassigned to a different volume", () => {
      const volA = "\\\\?\\Volume{11111111-1111-1111-1111-111111111111}\\";
      const volB = "\\\\?\\Volume{22222222-2222-2222-2222-222222222222}\\";
      const sid = "S-1-5-21-1000-2000-3000-1001";
      let currentVolume = volA;
      const mountvolCalls: Array<{ file: string; args: readonly string[] }> =
        [];
      const fakeExecMountvol = (
        file: string,
        args: readonly string[],
      ): string => {
        mountvolCalls.push({ file, args });
        return `    ${currentVolume}\r\n`;
      };

      const resolveVol = (driveRoot: string) =>
        resolveWindowsDriveVolumeFast(driveRoot, fakeExecMountvol);

      const first = queryWindowsCanonicalAndSid("E:\\state", {
        realpathSyncNative: () => "E:\\state",
        resolveVolume: resolveVol,
        queryUserSid: () => sid,
      });
      expect(first.canonical).toBe(`${volA}state`);
      const pipeA = deriveL1WindowsEndpoint(first.canonical, first.sid);

      // Simulate drive E: being reassigned to volume B while the client stays alive
      currentVolume = volB;
      const second = queryWindowsCanonicalAndSid("E:\\state", {
        realpathSyncNative: () => "E:\\state",
        resolveVolume: resolveVol,
        queryUserSid: () => sid,
      });
      expect(second.canonical).toBe(`${volB}state`);
      const pipeB = deriveL1WindowsEndpoint(second.canonical, second.sid);
      expect(pipeB).not.toBe(pipeA);
      expect(pipeB).toBe(deriveL1WindowsEndpoint(`${volB}state`, sid));

      // Both calls invoked mountvol.exe via its trusted absolute System32 path
      expect(mountvolCalls).toHaveLength(2);
      expect(mountvolCalls[0]!.file).toBe(
        resolveWindowsSystemExecutable("mountvol.exe"),
      );
      expect(mountvolCalls[0]!.args).toEqual(["E:\\", "/L"]);
      expect(mountvolCalls[1]!.file).toBe(
        resolveWindowsSystemExecutable("mountvol.exe"),
      );
      expect(mountvolCalls[1]!.args).toEqual(["E:\\", "/L"]);

      // Invalid output and thrown errors return null cleanly
      expect(resolveWindowsDriveVolumeFast("E:\\", () => "not-a-guid")).toBe(
        null,
      );
      expect(
        resolveWindowsDriveVolumeFast("E:\\", () => {
          throw new Error("mountvol failed");
        }),
      ).toBe(null);
    });

    it("covers cross-platform endpoint derivation and directory error branches", async () => {
      expect(() => resolveKernelStateDir("   ")).toThrow(/must not be empty/);
      expect(() => resolveKernelStateDir("bad\0path")).toThrow(/NUL bytes/);
      expect(() => canonicalizeStateDir("bad\0path")).toThrow(/NUL bytes/);

      const base = await mkdtemp(path.join(tmpdir(), "ipab-hc-branches-"));
      try {
        const missingDir = path.join(base, "does-not-exist");
        expect(() => canonicalizeStateDir(missingDir)).toThrow(
          /does not exist or is inaccessible/,
        );

        const filePath = path.join(base, "regular-file");
        await writeFile(filePath, "hello");
        expect(() => canonicalizeStateDir(filePath)).toThrow(
          /is not a directory/,
        );

        // Other Unix platform fallback + ENDPOINT_TOO_LONG
        const otherSock = deriveL1UnixEndpoint("/var/lib/ipab", {
          platform: "freebsd",
          euid: 1000,
          runUserExists: false,
        });
        expect(otherSock).toMatch(
          /^\/tmp\/ipab-1000\/[0-9a-f]{32}-host\.sock$/,
        );
        expect(() =>
          deriveL1UnixEndpoint("/var/lib/ipab", {
            platform: "darwin",
            euid: "9".repeat(60) as unknown as number,
            runUserExists: false,
          }),
        ).toThrow(L1EndpointError);

        // deriveL1Endpoint cross-platform branches
        const sidHash = computeSidHash("S-1-5-21-1-2-3-1001");
        const stateHash = computeStateHash("C:\\state");
        const winFromKernel = deriveL1Endpoint(base, {
          platform: "win32",
          deriveKernelEndpointFn: () =>
            `\\\\.\\pipe\\ipab-${sidHash}-${stateHash}`,
        });
        expect(winFromKernel.endpoint).toBe(
          `\\\\.\\pipe\\ipab-host-${sidHash}-${stateHash}`,
        );
        expect(winFromKernel.canonicalDir).toBe(path.resolve(base));

        const winFromKernelCanon = deriveL1Endpoint(base, {
          platform: "win32",
          deriveKernelEndpointFn: () =>
            `\\\\.\\pipe\\ipab-${sidHash}-${stateHash}`,
          canonicalize: () => "C:\\canon",
        });
        expect(winFromKernelCanon.canonicalDir).toBe("C:\\canon");

        expect(() =>
          deriveL1Endpoint(base, {
            platform: "win32",
            deriveKernelEndpointFn: () => "\\\\.\\pipe\\invalid",
          }),
        ).toThrow(L1EndpointError);

        expect(() =>
          deriveL1Endpoint(base, {
            platform: "linux",
            canonicalize: () => "/tmp/ipab-state",
            geteuid: undefined,
          }),
        ).toThrow(/geteuid\(\) is unavailable/);

        const darwinInfo = deriveL1Endpoint(base, {
          platform: "darwin",
          canonicalize: () => "/tmp/ipab-state",
          geteuid: () => 501,
        });
        expect(darwinInfo.endpoint).toMatch(/^\/private\/tmp\/ipab-501\//);

        // Exercises defaultPathExists ENOENT branch on all platforms
        const linuxDefaultExists = deriveL1Endpoint(base, {
          platform: "linux",
          canonicalize: () => "/tmp/ipab-state",
          geteuid: () => 999_998,
        });
        expect(linuxDefaultExists.endpoint).toMatch(/^\/tmp\/ipab-999998\//);

        // ensureSecureDirectory with injected verifyWindowsAcl for missing dir + file
        const winCreated = path.join(base, "win-injected", "sub");
        const verifyMock = vi.fn().mockResolvedValue(undefined);
        await expect(
          ensureSecureDirectory(winCreated, {
            platform: "win32",
            verifyWindowsAcl: verifyMock,
          }),
        ).resolves.toBe(winCreated);
        expect(verifyMock).toHaveBeenCalledWith(winCreated);

        await expect(
          ensureSecureDirectory(filePath, {
            platform: "win32",
            verifyWindowsAcl: verifyMock,
          }),
        ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });

        await expect(
          ensureL1SocketDirectory("/tmp/unused/a-host.sock", {
            platform: "win32",
          }),
        ).resolves.toBeUndefined();
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    });
  },
);
