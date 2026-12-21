import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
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
          expect(st.mode & 0o077).toBe(0);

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
      "creates a missing state directory with 0700 permissions when fix=true",
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-create-"));
        const stateDir = path.join(root, "fresh-state");
        try {
          const res = await doctorDevice(stateDir, process.env, { fix: true });
          expect(res.ready).toBe(true);
          const st = await stat(stateDir);
          expect(st.mode & 0o077).toBe(0);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);
