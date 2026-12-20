import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalizeStateDir,
  computeSidHash,
  computeStateHash,
  deriveL1Endpoint,
  deriveL1UnixEndpoint,
  deriveL1WindowsEndpoint,
  ensureL1SocketDirectory,
  ensureSecureDirectory,
  L1EndpointError,
  resolveKernelStateDir,
} from "../src/index.js";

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

    it("canonicalizes existing directories and rejects invalid paths", async () => {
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
    });

    it("derives Unix and Windows L1 endpoints across platforms and enforces sun_path limit", async () => {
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
        expect(linuxTmp).toMatch(/^\/tmp\/ipab-1000\/[0-9a-f]{32}-host\.sock$/);

        const otherUnix = deriveL1UnixEndpoint("/tmp/state", {
          platform: "freebsd",
          euid: 42,
          runUserExists: false,
        });
        expect(otherUnix).toMatch(/^\/tmp\/ipab-42\/[0-9a-f]{32}-host\.sock$/);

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

        // deriveL1Endpoint on unix (both default pathExists and injected pathExists)
        const linuxInfo = deriveL1Endpoint(dir, {
          platform: "linux",
          geteuid: () => 1000,
          pathExists: () => true,
        });
        expect(linuxInfo.endpoint).toMatch(/^\/run\/user\/1000\/ipab\//);

        const linuxDefaultPath = deriveL1Endpoint(dir, {
          platform: "linux",
          geteuid: () => 999_998,
        });
        expect(linuxDefaultPath.endpoint).toMatch(/^\/tmp\/ipab-999998\//);

        const nativeInfo = deriveL1Endpoint(dir);
        expect(nativeInfo.stateHash).toBe(
          computeStateHash(nativeInfo.canonicalDir),
        );

        expect(() =>
          deriveL1Endpoint(dir, {
            platform: "linux",
            geteuid: undefined as unknown as () => number,
          }),
        ).toThrow(L1EndpointError);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("enforces ensureSecureDirectory and ensureL1SocketDirectory checks", async () => {
      const base = await mkdtemp(path.join(tmpdir(), "ipab-hc-sec-"));
      try {
        const target = path.join(base, "nested", "state");
        const created = await ensureSecureDirectory(target);
        expect(created).toBe(target);

        // Re-verifying existing 0700 directory succeeds
        await expect(ensureSecureDirectory(target)).resolves.toBe(target);

        // Symlink rejected
        const linkPath = path.join(base, "link");
        await symlink(target, linkPath);
        await expect(ensureSecureDirectory(linkPath)).rejects.toMatchObject({
          code: "SYMLINK_REJECTED",
        });

        // Regular file rejected
        const filePath = path.join(base, "not-a-dir");
        await writeFile(filePath, "x");
        await expect(ensureSecureDirectory(filePath)).rejects.toMatchObject({
          code: "INSECURE_DIRECTORY",
        });

        // UID mismatch rejected (POSIX)
        if (process.platform !== "win32") {
          await expect(
            ensureSecureDirectory(target, { geteuid: () => 999_999 }),
          ).rejects.toMatchObject({ code: "INSECURE_DIRECTORY" });

          // Broad mode rejected
          await chmod(target, 0o755);
          await expect(ensureSecureDirectory(target)).rejects.toMatchObject({
            code: "INSECURE_DIRECTORY",
          });
          await chmod(target, 0o700);
        }

        // Windows ACL delegation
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
    });
  },
);
