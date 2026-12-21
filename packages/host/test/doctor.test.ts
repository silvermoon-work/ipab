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
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { doctorDevice, doctorText } from "../src/doctor.js";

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
  },
);
