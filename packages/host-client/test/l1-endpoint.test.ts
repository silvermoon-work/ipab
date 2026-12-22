import { execFile } from "node:child_process";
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
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalizeStateDir,
  computeSidHash,
  computeStateHash,
  defaultVerifyWindowsDirectoryAcl,
  deriveL1Endpoint,
  deriveL1UnixEndpoint,
  deriveL1WindowsEndpoint,
  ensureL1SocketDirectory,
  ensureSecureDirectory,
  L1EndpointError,
  resolveKernelStateDir,
} from "../src/index.js";
import { ensureWindowsSecureDirectorySegments } from "../src/l1-windows-acl.js";

const execFileAsync = promisify(execFile);
const WIN_PS_TIMEOUT = process.platform === "win32" ? 120_000 : 30_000;

const RESTORE_OWNER_FULL_CONTROL_PS = `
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
[System.IO.Directory]::SetAccessControl($env:IPAB_TEST_DIR, $acl)
`;

async function runHiddenPowershell(
  script: string,
  envExtra: Record<string, string>,
): Promise<string> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      windowsHide: true,
      env: { ...process.env, ...envExtra },
    },
  );
  return stdout.trim();
}

async function getWindowsSddl(dirPath: string): Promise<string> {
  return runHiddenPowershell(
    "$ErrorActionPreference = 'Stop'; (Get-Acl -LiteralPath $env:IPAB_TEST_DIR).Sddl",
    { IPAB_TEST_DIR: dirPath },
  );
}

async function mutateAndGetWindowsSddl(
  dirPath: string,
  psMutate: string,
): Promise<string> {
  return runHiddenPowershell(
    `$ErrorActionPreference = 'Stop'\n${psMutate}\n(Get-Acl -LiteralPath $env:IPAB_TEST_DIR).Sddl`,
    { IPAB_TEST_DIR: dirPath },
  );
}

async function getWindowsSddlAndRestoreOwnerFullControl(
  dirPath: string,
): Promise<string> {
  return runHiddenPowershell(
    `$ErrorActionPreference = 'Stop'\n$sddl = (Get-Acl -LiteralPath $env:IPAB_TEST_DIR).Sddl\n${RESTORE_OWNER_FULL_CONTROL_PS}\n$sddl`,
    { IPAB_TEST_DIR: dirPath },
  );
}

describe(
  "l1-endpoint derivation and directory security",
  { tags: ["unit"] },
  () => {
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
          const cases: Array<{ name: string; psMutate: string }> = [
            {
              name: "other-principal",
              psMutate: `
                $acl = [System.IO.Directory]::GetAccessControl($env:IPAB_TEST_DIR, [System.Security.AccessControl.AccessControlSections]::Access)
                $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
                  (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-545')),
                  [System.Security.AccessControl.FileSystemRights]::ReadAndExecute,
                  ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
                  [System.Security.AccessControl.PropagationFlags]::None,
                  [System.Security.AccessControl.AccessControlType]::Allow
                )
                $acl.AddAccessRule($rule)
                [System.IO.Directory]::SetAccessControl($env:IPAB_TEST_DIR, $acl)
              `,
            },
            {
              name: "partial-rights",
              psMutate: `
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
                [System.IO.Directory]::SetAccessControl($env:IPAB_TEST_DIR, $acl)
              `,
            },
            {
              name: "missing-object-inherit",
              psMutate: `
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
                [System.IO.Directory]::SetAccessControl($env:IPAB_TEST_DIR, $acl)
              `,
            },
            {
              name: "inherit-only-propagation",
              psMutate: `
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
                [System.IO.Directory]::SetAccessControl($env:IPAB_TEST_DIR, $acl)
              `,
            },
            {
              name: "deny-ace",
              psMutate: `
                $acl = [System.IO.Directory]::GetAccessControl($env:IPAB_TEST_DIR, [System.Security.AccessControl.AccessControlSections]::Access)
                $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
                  (New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')),
                  [System.Security.AccessControl.FileSystemRights]::Write,
                  [System.Security.AccessControl.InheritanceFlags]::None,
                  [System.Security.AccessControl.PropagationFlags]::None,
                  [System.Security.AccessControl.AccessControlType]::Deny
                )
                $acl.AddAccessRule($rule)
                [System.IO.Directory]::SetAccessControl($env:IPAB_TEST_DIR, $acl)
              `,
            },
          ];

          for (const c of cases) {
            const badDir = path.join(base, `bad-${c.name}`);
            await ensureSecureDirectory(badDir);
            let restored = false;
            try {
              const badSddlBefore = await mutateAndGetWindowsSddl(
                badDir,
                c.psMutate,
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
                await runHiddenPowershell(
                  `$ErrorActionPreference = 'Stop'\n${RESTORE_OWNER_FULL_CONTROL_PS}`,
                  { IPAB_TEST_DIR: badDir },
                ).catch(() => {});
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
  },
);
