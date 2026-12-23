import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  doctorDevice,
  doctorText,
  formatWindowsAclFailure,
} from "../src/doctor.js";
import {
  defaultVerifyWindowsDirectoryAcl,
  L1EndpointError,
} from "../src/l1-endpoint.js";

const execFileAsync = promisify(execFile);
const WIN_ACL_TIMEOUT = process.platform === "win32" ? 60_000 : 15_000;

describe(
  "doctorDevice state directory permission validation",
  { tags: ["unit"] },
  () => {
    it.skipIf(process.platform === "win32")(
      "reports overly broad 0755 state directory as not ready and repairs it to 0700 with fix=true",
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-perm-"));
        const stateDir = path.join(root, "state");
        try {
          await mkdir(stateDir, { recursive: true });
          await chmod(stateDir, 0o755);

          const before = await doctorDevice(stateDir, process.env);
          expect(before.ready).toBe(false);
          const beforeCheck = before.checks.find((c) => c.id === "state-dir");
          expect(beforeCheck?.status).toBe("invalid");
          expect(beforeCheck?.summary).toContain("0755");
          expect(beforeCheck?.summary).toContain("0700");
          expect(beforeCheck?.detail).toContain("chmod 0700");
          expect(beforeCheck?.detail).toContain("ipab doctor --fix");
          expect(doctorText(before)).toContain("NOT READY");

          const fixed = await doctorDevice(stateDir, process.env, {
            fix: true,
          });
          expect(fixed.ready).toBe(true);
          const fixedCheck = fixed.checks.find((c) => c.id === "state-dir");
          expect(fixedCheck?.status).toBe("ok");
          expect(fixedCheck?.summary).toContain("0700");

          const st = await stat(stateDir);
          expect(st.mode & 0o777).toBe(0o700);

          const after = await doctorDevice(stateDir, process.env);
          expect(after.ready).toBe(true);
          expect(after.checks.find((c) => c.id === "state-dir")?.status).toBe(
            "ok",
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "rejects 0600 state directory missing execute bit and repairs it to 0700 with fix=true",
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-0600-"));
        const stateDir = path.join(root, "state-0600");
        try {
          await mkdir(stateDir, { recursive: true });
          await chmod(stateDir, 0o600);

          const before = await doctorDevice(stateDir, process.env);
          expect(before.ready).toBe(false);
          const beforeCheck = before.checks.find((c) => c.id === "state-dir");
          expect(beforeCheck?.status).toBe("invalid");
          expect(beforeCheck?.summary).toContain("0600");
          expect(beforeCheck?.summary).toContain("0700");

          const fixed = await doctorDevice(stateDir, process.env, {
            fix: true,
          });
          expect(fixed.ready).toBe(true);
          const fixedCheck = fixed.checks.find((c) => c.id === "state-dir");
          expect(fixedCheck?.status).toBe("ok");

          const st = await stat(stateDir);
          expect(st.mode & 0o777).toBe(0o700);
        } finally {
          await chmod(stateDir, 0o700).catch(() => {});
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "rejects a regular file at stateDir and never chmods it even with fix=true",
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-file-"));
        const filePath = path.join(root, "not-a-dir");
        try {
          await writeFile(filePath, "regular file\n", "utf8");
          await chmod(filePath, 0o644);

          const before = await doctorDevice(filePath, process.env);
          expect(before.ready).toBe(false);
          const beforeCheck = before.checks.find((c) => c.id === "state-dir");
          expect(beforeCheck?.status).toBe("invalid");
          expect(beforeCheck?.summary).toMatch(/not a directory/i);

          const afterFix = await doctorDevice(filePath, process.env, {
            fix: true,
          });
          expect(afterFix.ready).toBe(false);
          const afterFixCheck = afterFix.checks.find(
            (c) => c.id === "state-dir",
          );
          expect(afterFixCheck?.status).toBe("invalid");

          const st = await lstat(filePath);
          expect(st.isFile()).toBe(true);
          expect(st.mode & 0o777).toBe(0o644);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "rejects a symbolic link at stateDir and never chmods its target even with fix=true",
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-link-"));
        const targetDir = path.join(root, "real-target");
        const linkPath = path.join(root, "state-link");
        try {
          await mkdir(targetDir, { recursive: true });
          await chmod(targetDir, 0o755);
          await symlink(targetDir, linkPath);

          const before = await doctorDevice(linkPath, process.env);
          expect(before.ready).toBe(false);
          const beforeCheck = before.checks.find((c) => c.id === "state-dir");
          expect(beforeCheck?.status).toBe("invalid");
          expect(beforeCheck?.summary).toMatch(/symbolic link/i);

          const afterFix = await doctorDevice(linkPath, process.env, {
            fix: true,
          });
          expect(afterFix.ready).toBe(false);
          const afterFixCheck = afterFix.checks.find(
            (c) => c.id === "state-dir",
          );
          expect(afterFixCheck?.status).toBe("invalid");

          const linkSt = await lstat(linkPath);
          expect(linkSt.isSymbolicLink()).toBe(true);
          const targetSt = await stat(targetDir);
          expect(targetSt.mode & 0o777).toBe(0o755);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "creates a missing state directory with 0700 permissions when fix=true",
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-create-"));
        const stateDir = path.join(root, "fresh-state");
        try {
          const res = await doctorDevice(stateDir, process.env, { fix: true });
          expect(res.ready).toBe(true);
          const st = await stat(stateDir);
          expect(st.mode & 0o777).toBe(0o700);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it("formats Windows ACL failure guidance for symlink, owner mismatch, and other principal ACEs", () => {
      const stateDir = "C:\\Users\\Alice\\.ipab-lab";

      const symlinkResult = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "SYMLINK_REJECTED",
          `Directory must not be a symbolic link or reparse point: ${stateDir}`,
        ),
        { USERNAME: "Alice" },
      );
      expect(symlinkResult.summary).toMatch(/symbolic link|reparse point/i);
      expect(symlinkResult.detail).toContain("ipab doctor --fix");

      const ownerMismatch = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${stateDir}: OWNER_MISMATCH:S-1-5-18`,
        ),
        { USERNAME: "Alice" },
      );
      expect(ownerMismatch.summary).toContain("Windows ACL");
      expect(ownerMismatch.detail).toContain(
        `icacls "${stateDir}" /setowner "Alice"`,
      );
      expect(ownerMismatch.detail).toContain(`icacls "${stateDir}" /reset`);
      expect(ownerMismatch.detail).toContain(
        `icacls "${stateDir}" /inheritance:r /grant:r "Alice:(OI)(CI)F"`,
      );

      const otherPrincipal = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${stateDir}: OTHER_PRINCIPAL_ACE:S-1-5-18`,
        ),
        {},
      );
      expect(otherPrincipal.summary).toContain("Windows ACL");
      expect(otherPrincipal.detail).not.toContain("/setowner");
      expect(otherPrincipal.detail).toContain("OTHER_PRINCIPAL_ACE:S-1-5-18");
      expect(otherPrincipal.detail).toContain("icacls");
    });

    it.skipIf(process.platform !== "win32")(
      "rejects a manually created Windows directory with inherited ACLs and provides icacls remediation without implicit mutation",
      { timeout: WIN_ACL_TIMEOUT },
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-win-acl-"));
        const stateDir = path.join(root, "manual-state");
        try {
          await mkdir(stateDir, { recursive: true });

          const before = await doctorDevice(stateDir, process.env);
          expect(before.ready).toBe(false);
          const beforeCheck = before.checks.find((c) => c.id === "state-dir");
          expect(beforeCheck?.status).toBe("invalid");
          expect(beforeCheck?.summary).toContain("Windows ACL");
          expect(beforeCheck?.detail).toMatch(/OTHER_PRINCIPAL_ACE:/);
          expect(beforeCheck?.detail).toContain("icacls");
          expect(beforeCheck?.detail).toContain("ipab doctor --fix");
          expect(doctorText(before)).toContain("NOT READY");

          // Existing non-compliant Windows directory must not be implicitly repaired even with fix=true.
          const afterFix = await doctorDevice(stateDir, process.env, {
            fix: true,
          });
          expect(afterFix.ready).toBe(false);
          const afterFixCheck = afterFix.checks.find(
            (c) => c.id === "state-dir",
          );
          expect(afterFixCheck?.status).toBe("invalid");
          expect(afterFixCheck?.detail).toMatch(/OTHER_PRINCIPAL_ACE:/);
          await expect(
            defaultVerifyWindowsDirectoryAcl(stateDir),
          ).rejects.toThrow(/OTHER_PRINCIPAL_ACE:/);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== "win32")(
      "creates a missing Windows state directory with L1-compliant ACL when fix=true",
      { timeout: WIN_ACL_TIMEOUT },
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-win-fix-"));
        const stateDir = path.join(root, "fresh-state");
        try {
          const missing = await doctorDevice(stateDir, process.env);
          expect(missing.ready).toBe(false);
          expect(missing.checks.find((c) => c.id === "state-dir")?.status).toBe(
            "missing",
          );

          const fixed = await doctorDevice(stateDir, process.env, {
            fix: true,
          });
          const fixedCheck = fixed.checks.find((c) => c.id === "state-dir");
          expect(fixedCheck?.status).toBe("ok");
          const binaryOk =
            fixed.checks.find((c) => c.id === "kernel-binary")?.status === "ok";
          expect(fixed.ready).toBe(binaryOk);

          await expect(
            defaultVerifyWindowsDirectoryAcl(stateDir),
          ).resolves.toBeUndefined();

          const after = await doctorDevice(stateDir, process.env);
          expect(after.checks.find((c) => c.id === "state-dir")?.status).toBe(
            "ok",
          );
          expect(after.ready).toBe(binaryOk);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== "win32")(
      "accepts a Windows directory after applying the recommended icacls remediation",
      { timeout: WIN_ACL_TIMEOUT },
      async () => {
        const root = await mkdtemp(
          path.join(tmpdir(), "ipab-doctor-win-icacls-"),
        );
        const stateDir = path.join(root, "remediated-state");
        try {
          await mkdir(stateDir, { recursive: true });
          const before = await doctorDevice(stateDir, process.env);
          expect(before.ready).toBe(false);

          const icaclsExe = path.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "icacls.exe",
          );
          const user = userInfo().username;
          await execFileAsync(icaclsExe, [stateDir, "/reset"], {
            windowsHide: true,
          });
          await execFileAsync(
            icaclsExe,
            [stateDir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`],
            { windowsHide: true },
          );

          await expect(
            defaultVerifyWindowsDirectoryAcl(stateDir),
          ).resolves.toBeUndefined();

          const after = await doctorDevice(stateDir, process.env);
          expect(after.checks.find((c) => c.id === "state-dir")?.status).toBe(
            "ok",
          );
          const binaryOk =
            after.checks.find((c) => c.id === "kernel-binary")?.status === "ok";
          expect(after.ready).toBe(binaryOk);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== "win32")(
      "rejects a regular file at stateDir on Windows even with fix=true",
      { timeout: WIN_ACL_TIMEOUT },
      async () => {
        const root = await mkdtemp(
          path.join(tmpdir(), "ipab-doctor-win-file-"),
        );
        const filePath = path.join(root, "not-a-dir");
        try {
          await writeFile(filePath, "regular file\n", "utf8");

          const before = await doctorDevice(filePath, process.env);
          expect(before.ready).toBe(false);
          expect(before.checks.find((c) => c.id === "state-dir")?.status).toBe(
            "invalid",
          );

          const afterFix = await doctorDevice(filePath, process.env, {
            fix: true,
          });
          expect(afterFix.ready).toBe(false);
          expect(
            afterFix.checks.find((c) => c.id === "state-dir")?.status,
          ).toBe("invalid");
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);
