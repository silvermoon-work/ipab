import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  acquireWorkbenchLock,
  defaultIsProcessAlive,
  defaultVerifyWindowsDirectoryAcl,
  deriveL1Endpoint,
  deriveL1UnixEndpoint,
  deriveL1WindowsEndpoint,
  ensureL1SocketDirectory,
  ensureSecureDirectory,
  getWorkbenchLockPath,
  inspectWorkbenchLock,
  L1EndpointError,
} from "../src/l1-endpoint.js";

describe(
  "l1-endpoint derivation, directory security, and lock",
  { tags: ["unit"] },
  () => {
    it("derives deterministic Linux, macOS, and Windows L1 endpoints distinct from L0", () => {
      const canonical = "/var/lib/ipab/state";
      const linuxRunUser = deriveL1UnixEndpoint(canonical, {
        platform: "linux",
        euid: 1000,
        runUserExists: true,
      });
      expect(linuxRunUser).toMatch(
        /^\/run\/user\/1000\/ipab\/[0-9a-f]{32}-host\.sock$/,
      );

      const linuxFallback = deriveL1UnixEndpoint(canonical, {
        platform: "linux",
        euid: 1000,
        runUserExists: false,
      });
      expect(linuxFallback).toMatch(
        /^\/tmp\/ipab-1000\/[0-9a-f]{32}-host\.sock$/,
      );

      const macos = deriveL1UnixEndpoint(canonical, {
        platform: "darwin",
        euid: 501,
        runUserExists: false,
      });
      expect(macos).toMatch(
        /^\/private\/tmp\/ipab-501\/[0-9a-f]{32}-host\.sock$/,
      );

      const otherUnix = deriveL1UnixEndpoint(canonical, {
        platform: "freebsd",
        euid: 1000,
        runUserExists: false,
      });
      expect(otherUnix).toMatch(/^\/tmp\/ipab-1000\/[0-9a-f]{32}-host\.sock$/);

      const win = deriveL1WindowsEndpoint(
        "\\\\?\\Volume{00000000-0000-0000-0000-000000000001}\\ipab",
        "S-1-5-21-1000-2000-3000-1001",
      );
      expect(win).toMatch(
        /^\\\\\.\\pipe\\ipab-host-[0-9a-f]{64}-[0-9a-f]{32}$/,
      );
    });

    it("derives L1 endpoint via platform-specific deps and rejects malformed Windows kernel pipe", () => {
      const sidHash = "a".repeat(64);
      const stateHash = "b".repeat(32);
      const winInfo = deriveL1Endpoint("C:\\ipab-state", {
        platform: "win32",
        deriveKernelEndpointFn: () =>
          `\\\\.\\pipe\\ipab-${sidHash}-${stateHash}`,
        canonicalize: (dir) => dir,
      });
      expect(winInfo.stateHash).toBe(stateHash);
      expect(winInfo.endpoint).toBe(
        `\\\\.\\pipe\\ipab-host-${sidHash}-${stateHash}`,
      );

      expect(() =>
        deriveL1Endpoint("C:\\ipab-state", {
          platform: "win32",
          deriveKernelEndpointFn: () => "\\\\.\\pipe\\invalid",
        }),
      ).toThrow(L1EndpointError);

      const linuxInfo = deriveL1Endpoint("/tmp/state", {
        platform: "linux",
        geteuid: () => 1000,
        canonicalize: () => "/tmp/state",
        pathExists: () => true,
      });
      expect(linuxInfo.endpoint).toBe(
        `/run/user/1000/ipab/${linuxInfo.stateHash}-host.sock`,
      );

      const macInfo = deriveL1Endpoint("/tmp/state", {
        platform: "darwin",
        geteuid: () => 501,
        canonicalize: () => "/private/tmp/state",
      });
      expect(macInfo.endpoint).toBe(
        `/private/tmp/ipab-501/${macInfo.stateHash}-host.sock`,
      );
    });

    it("verifies secure directories and rejects non-directories or ACL violations", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-l1-dir-"));
      try {
        const targetDir = path.join(root, "state");
        const verifyWindowsAcl = vi.fn(() => Promise.resolve());
        const created = await ensureSecureDirectory(targetDir, {
          platform: "win32",
          verifyWindowsAcl,
        });
        expect(created).toBe(path.resolve(targetDir));
        expect(verifyWindowsAcl).toHaveBeenCalledWith(path.resolve(targetDir));

        const filePath = path.join(root, "not-a-dir");
        await writeFile(filePath, "x", "utf8");
        await expect(
          ensureSecureDirectory(filePath, {
            platform: "win32",
            verifyWindowsAcl,
          }),
        ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });

        await expect(
          ensureSecureDirectory(targetDir, {
            platform: "win32",
            verifyWindowsAcl: () =>
              Promise.reject(new L1EndpointError("ACL_VIOLATION", "bad acl")),
          }),
        ).rejects.toMatchObject({ code: "ACL_VIOLATION" });

        // ensureL1SocketDirectory is a no-op for Windows named pipes
        await expect(
          ensureL1SocketDirectory(
            `\\\\.\\pipe\\ipab-host-${"a".repeat(64)}-${"b".repeat(32)}`,
            {
              platform: "win32",
              verifyWindowsAcl,
            },
          ),
        ).resolves.toBeUndefined();

        if (process.platform !== "win32") {
          const linkPath = path.join(root, "link-dir");
          await symlink(targetDir, linkPath);
          await expect(ensureSecureDirectory(linkPath)).rejects.toMatchObject({
            code: "SYMLINK_REJECTED",
          });
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("allows concurrent readers during publication and reclaims an interrupted publication under the gate", async () => {
      const state = await mkdtemp(path.join(tmpdir(), "ipab-lock-publish-"));
      try {
        const lockPath = getWorkbenchLockPath(state);
        const staging = `${lockPath}.${randomUUID()}.tmp`;
        await writeFile(
          staging,
          JSON.stringify({
            pid: 12345,
            workbenchRunId: "interrupted",
            acquiredAt: new Date().toISOString(),
          }),
          { mode: 0o600 },
        );
        await link(staging, lockPath);
        const readers = await Promise.all(
          Array.from({ length: 8 }, () =>
            inspectWorkbenchLock(state, {
              isProcessAlive: () => true,
            }),
          ),
        );
        expect(readers.map(({ status }) => status)).toEqual(
          Array(8).fill("live"),
        );
        expect((await lstat(lockPath)).nlink).toBe(2);
        const contenders = await Promise.allSettled(
          [23456, 34567].map((pid) =>
            acquireWorkbenchLock(state, {
              pid,
              serialize: true,
              verifyDirectory: false,
              isProcessAlive: (candidate) => candidate !== 12345,
            }),
          ),
        );
        const winners = contenders.filter(
          (result) => result.status === "fulfilled",
        );
        expect(winners).toHaveLength(1);
        expect(
          contenders.find((result) => result.status === "rejected"),
        ).toMatchObject({
          reason: { code: "LOCK_HELD" },
        });
        await expect(lstat(staging)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await lstat(lockPath)).nlink).toBe(1);
        await winners[0]?.value.release();
      } finally {
        await rm(state, { recursive: true, force: true });
      }
    });

    it("refuses an unrelated hard link even when the recorded PID is dead", async () => {
      const state = await mkdtemp(path.join(tmpdir(), "ipab-lock-linked-"));
      try {
        const lockPath = getWorkbenchLockPath(state);
        await writeFile(
          lockPath,
          JSON.stringify({
            pid: 12345,
            workbenchRunId: "linked",
            acquiredAt: new Date().toISOString(),
          }),
          { mode: 0o600 },
        );
        await link(lockPath, path.join(state, "unrelated"));
        const isProcessAlive = () => false;
        await expect(
          inspectWorkbenchLock(state, { isProcessAlive }),
        ).resolves.toMatchObject({
          status: "unreadable",
        });
        await expect(
          acquireWorkbenchLock(state, {
            serialize: true,
            verifyDirectory: false,
            isProcessAlive,
          }),
        ).rejects.toMatchObject({ code: "LOCK_HELD" });
        expect((await lstat(lockPath)).nlink).toBe(2);
      } finally {
        await rm(state, { recursive: true, force: true });
      }
    });
    it("acquires exclusive workbench lock, rejects live contention, and reclaims stale dead-PID locks", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-l1-lock-"));
      try {
        const lock1 = await acquireWorkbenchLock(root, {
          verifyDirectory: false,
          workbenchRunId: "run-1",
          pid: 11111,
          isProcessAlive: (pid) => pid === 11111,
        });
        expect(lock1.lockPath).toBe(getWorkbenchLockPath(root));

        // Live lock must not be stolen
        await expect(
          acquireWorkbenchLock(root, {
            verifyDirectory: false,
            workbenchRunId: "run-2",
            pid: 22222,
            isProcessAlive: (pid) => pid === 11111,
          }),
        ).rejects.toMatchObject({ code: "LOCK_HELD" });

        // Dead PID lock is reclaimed cleanly
        const lock2 = await acquireWorkbenchLock(root, {
          verifyDirectory: false,
          workbenchRunId: "run-2",
          pid: 22222,
          isProcessAlive: () => false,
        });
        expect(lock2.workbenchRunId).toBe("run-2");

        // Releasing superseded lock1 must NOT remove lock2's lock file
        await lock1.release();
        await expect(
          acquireWorkbenchLock(root, {
            verifyDirectory: false,
            workbenchRunId: "run-3",
            pid: 33333,
            isProcessAlive: (pid) => pid === 22222,
          }),
        ).rejects.toMatchObject({ code: "LOCK_HELD" });

        // Releasing lock2 frees the lock cleanly (and second release is idempotent)
        await lock2.release();
        await lock2.release();

        const lock3 = await acquireWorkbenchLock(root, {
          verifyDirectory: false,
          workbenchRunId: "run-3",
          pid: 33333,
        });
        await lock3.release();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("inspects workbench lock read-only across missing, live, stale, malformed, and unreadable states", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-l1-inspect-lock-"));
      try {
        // Missing lock file (and never creates stateDir)
        const missingDir = path.join(root, "does-not-exist");
        expect(await inspectWorkbenchLock(missingDir)).toEqual({
          status: "missing",
          lockPath: getWorkbenchLockPath(missingDir),
        });

        // Live lock
        const liveDir = path.join(root, "live");
        const lock = await acquireWorkbenchLock(liveDir, {
          verifyDirectory: false,
          workbenchRunId: "wb-live",
          pid: 42424,
          isProcessAlive: () => true,
        });
        const liveInfo = await inspectWorkbenchLock(liveDir, {
          isProcessAlive: (pid) => pid === 42424,
        });
        expect(liveInfo).toMatchObject({
          status: "live",
          lockPath: lock.lockPath,
          metadata: { pid: 42424, workbenchRunId: "wb-live" },
        });

        // Stale lock (dead PID) is reported read-only without deleting the lock file
        const staleInfo = await inspectWorkbenchLock(liveDir, {
          isProcessAlive: () => false,
        });
        expect(staleInfo).toMatchObject({
          status: "stale",
          lockPath: lock.lockPath,
          metadata: { pid: 42424, workbenchRunId: "wb-live" },
        });
        await lock.release();

        // Malformed lock (invalid JSON and missing/invalid fields)
        const malformedDir = path.join(root, "malformed");
        await mkdir(malformedDir, { recursive: true });
        await writeFile(getWorkbenchLockPath(malformedDir), "{bad-json", {
          encoding: "utf8",
          mode: 0o600,
        });
        expect(await inspectWorkbenchLock(malformedDir)).toMatchObject({
          status: "malformed",
          lockPath: getWorkbenchLockPath(malformedDir),
        });
        await writeFile(
          getWorkbenchLockPath(malformedDir),
          JSON.stringify({ pid: -1, workbenchRunId: "", startedAt: "" }),
          "utf8",
        );
        expect(await inspectWorkbenchLock(malformedDir)).toMatchObject({
          status: "malformed",
          lockPath: getWorkbenchLockPath(malformedDir),
        });

        // Unreadable lock (directory at lock path triggers EISDIR)
        const unreadableDir = path.join(root, "unreadable");
        await mkdir(getWorkbenchLockPath(unreadableDir), { recursive: true });
        expect(await inspectWorkbenchLock(unreadableDir)).toMatchObject({
          status: "unreadable",
          lockPath: getWorkbenchLockPath(unreadableDir),
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it(
      "covers sun_path length overflow, POSIX uid/mode validation, and defaultIsProcessAlive",
      { timeout: process.platform === "win32" ? 180_000 : 10_000 },
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-l1-edge-"));
        try {
          // Oversized sun_path on darwin (max 104)
          expect(() =>
            deriveL1UnixEndpoint("/state", {
              platform: "darwin",
              euid: "9".repeat(50) as unknown as number,
              runUserExists: false,
            }),
          ).toThrow(/sun_path limit/);

          // Missing geteuid on Unix
          expect(() =>
            deriveL1Endpoint("/tmp/state", {
              platform: "linux",
              canonicalize: () => "/tmp/state",
              geteuid: undefined as unknown as () => number,
            }),
          ).toThrow();

          // Linux fallback when /run/user/<euid> does not exist
          const linuxFallback = deriveL1Endpoint("/tmp/state", {
            platform: "linux",
            geteuid: () => 1000,
            canonicalize: () => "/tmp/state",
            pathExists: () => false,
          });
          expect(linuxFallback.endpoint).toMatch(
            /^\/tmp\/ipab-1000\/[0-9a-f]{32}-host\.sock$/,
          );

          // POSIX uid mismatch check (simulated on any platform)
          await expect(
            ensureSecureDirectory(root, {
              platform: "linux",
              geteuid: () => 999999,
            }),
          ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });

          // ensureL1SocketDirectory on POSIX calls ensureSecureDirectory on parent
          const subDir = path.join(root, "sockdir");
          await expect(
            ensureL1SocketDirectory(path.join(subDir, "abc-host.sock"), {
              platform: "win32",
              verifyWindowsAcl: () => Promise.resolve(),
            }),
          ).resolves.toBeUndefined();

          // Lock with verifyDirectory: true using injected Windows ACL verifier
          const lock = await acquireWorkbenchLock(
            path.join(root, "verified-state"),
            {
              verifyDirectory: true,
              directoryDeps: {
                platform: "win32",
                verifyWindowsAcl: () => Promise.resolve(),
              },
              workbenchRunId: "wb-verified",
              pid: process.pid,
            },
          );
          await lock.release();

          // Corrupted lock file cannot be reclaimed and throws LOCK_HELD
          const corruptDir = path.join(root, "corrupt-lock");
          await ensureSecureDirectory(corruptDir, {
            platform: "win32",
            verifyWindowsAcl: () => Promise.resolve(),
          });
          await writeFile(getWorkbenchLockPath(corruptDir), "not-json", "utf8");
          await expect(
            acquireWorkbenchLock(corruptDir, { verifyDirectory: false }),
          ).rejects.toMatchObject({ code: "LOCK_HELD" });

          // defaultIsProcessAlive covers current PID, invalid PID, and non-existent PID
          expect(defaultIsProcessAlive(process.pid)).toBe(true);
          expect(defaultIsProcessAlive(0)).toBe(false);
          expect(defaultIsProcessAlive(-5)).toBe(false);
          expect(defaultIsProcessAlive(999_999_999)).toBe(false);

          // ensureL1SocketDirectory on non-pipe Unix path checks parent directory
          await expect(
            ensureL1SocketDirectory(
              path.join(root, "unix-sock-dir", "abc-host.sock"),
              {
                platform: "linux",
                geteuid: () => 999999,
              },
            ),
          ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });

          // Real platform deriveL1Endpoint on existing directory
          const realInfo = deriveL1Endpoint(root);
          expect(realInfo.stateHash).toMatch(/^[0-9a-f]{32}$/);
          expect(realInfo.endpoint.length).toBeGreaterThan(0);

          // reclaimStale: false refuses even when existing PID is dead
          const noReclaimDir = path.join(root, "no-reclaim");
          const deadLock = await acquireWorkbenchLock(noReclaimDir, {
            verifyDirectory: false,
            workbenchRunId: "wb-dead",
            pid: 88888,
          });
          await expect(
            acquireWorkbenchLock(noReclaimDir, {
              verifyDirectory: false,
              workbenchRunId: "wb-new",
              pid: 99999,
              reclaimStale: false,
              isProcessAlive: () => false,
            }),
          ).rejects.toMatchObject({ code: "LOCK_HELD" });
          await deadLock.release();

          // deriveL1Endpoint on win32 without canonicalize dep falls back to stateDir
          const winNoCanon = deriveL1Endpoint("C:\\ipab-state", {
            platform: "win32",
            deriveKernelEndpointFn: () =>
              `\\\\.\\pipe\\ipab-${"c".repeat(64)}-${"d".repeat(32)}`,
          });
          expect(winNoCanon.stateHash).toBe("d".repeat(32));

          if (process.platform === "win32") {
            await expect(
              defaultVerifyWindowsDirectoryAcl(
                path.join(root, "does-not-exist"),
              ),
            ).rejects.toMatchObject({ code: "ACL_VIOLATION" });

            // Also test defaultPathExists on a non-existent path via deriveL1Endpoint
            const linuxDefaultExists = deriveL1Endpoint(root, {
              platform: "linux",
              geteuid: () => 999999,
              canonicalize: () => "/tmp/nonexistent-state",
            });
            expect(linuxDefaultExists.endpoint).toMatch(
              /^\/tmp\/ipab-999999\/[0-9a-f]{32}-host\.sock$/,
            );

            // Real ensureSecureDirectory with default deps (Windows) on fresh dir
            const freshDir = path.join(root, "fresh-win-dir");
            await expect(ensureSecureDirectory(freshDir)).resolves.toBe(
              freshDir,
            );
            await expect(ensureSecureDirectory(freshDir)).resolves.toBe(
              freshDir,
            );
          }
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);
