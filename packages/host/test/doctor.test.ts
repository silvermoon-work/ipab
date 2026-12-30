import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  doctorDevice,
  doctorText,
  formatWindowsAclFailure,
} from "../src/doctor.js";
import { deriveKernelEndpoint } from "../src/kernel-host.js";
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

    it("formats Windows ACL failure guidance for custom paths without icacls /reset", () => {
      const stateDir = "C:\\Users\\O'Brien\\Custom State\\.ipab-lab";
      const escapedPsPath = "'C:\\Users\\O''Brien\\Custom State\\.ipab-lab'";
      const expectedVerifyCmd = `ipab --state-dir ${escapedPsPath} doctor`;
      const expectedFixCmd = `ipab --state-dir ${escapedPsPath} doctor --fix`;

      const symlinkResult = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "SYMLINK_REJECTED",
          `Directory must not be a symbolic link or reparse point: ${stateDir}`,
        ),
      );
      expect(symlinkResult.summary).toMatch(/symbolic link|reparse point/i);
      expect(symlinkResult.detail).toContain(expectedFixCmd);
      expect(symlinkResult.detail).not.toContain("`ipab doctor --fix`");
      expect(symlinkResult.detail).not.toContain("/reset");

      const notDirResult = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "INSECURE_DIRECTORY",
          `Path is not a directory: ${stateDir}`,
        ),
      );
      expect(notDirResult.summary).toMatch(/not a directory/i);
      expect(notDirResult.detail).toContain(expectedFixCmd);
      expect(notDirResult.detail).not.toContain("SetAccessControl");
      expect(notDirResult.detail).not.toContain("/reset");

      const ownerMismatch = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${stateDir}: OWNER_MISMATCH:S-1-5-18`,
        ),
      );
      expect(ownerMismatch.summary).toContain("Windows ACL");
      expect(ownerMismatch.detail).not.toMatch(/icacls|\/reset/i);
      expect(ownerMismatch.detail).toContain(expectedFixCmd);
      expect(ownerMismatch.detail).toContain(`\`${expectedVerifyCmd}\``);
      expect(ownerMismatch.detail).toContain(
        "[Security.Principal.WindowsIdentity]::GetCurrent().User",
      );
      expect(ownerMismatch.detail).toContain("$sec.SetOwner($sid);");
      expect(ownerMismatch.detail).toContain(
        "$sec.SetAccessRuleProtection($true, $false)",
      );
      expect(ownerMismatch.detail).toContain(
        `[IO.Directory]::SetAccessControl(${escapedPsPath}, $sec)`,
      );

      const ownerMissing = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${stateDir}: OWNER_MISSING`,
        ),
      );
      expect(ownerMissing.detail).toContain("$sec.SetOwner($sid);");
      expect(ownerMissing.detail).not.toMatch(/icacls|\/reset/i);

      for (const token of [
        "OTHER_PRINCIPAL_ACE:S-1-5-18",
        "DENY_ACE:S-1-5-32-546",
        "EMPTY_DACL",
        "UNEXPECTED_ACE_TYPE:S-1-5-18",
        "MISSING_OWNER_FULL_CONTROL",
      ]) {
        const policyFailure = formatWindowsAclFailure(
          stateDir,
          new L1EndpointError(
            "ACL_VIOLATION",
            `Windows directory ACL check failed for ${stateDir}: ${token}`,
          ),
        );
        expect(policyFailure.summary).toContain("Windows ACL");
        expect(policyFailure.detail).toContain(token);
        expect(policyFailure.detail).not.toContain("SetOwner");
        expect(policyFailure.detail).not.toMatch(/icacls|\/reset/i);
        expect(policyFailure.detail).toContain(expectedFixCmd);
        expect(policyFailure.detail).toContain(`\`${expectedVerifyCmd}\``);
        expect(policyFailure.detail).toContain(
          "$sec.SetAccessRuleProtection($true, $false)",
        );
      }
    });

    it("does not recommend ACL changes for generic Windows ACL verifier errors", () => {
      const stateDir = "C:\\Users\\Alice\\Custom State\\.ipab-lab";
      const expectedVerifyCmd = `ipab --state-dir '${stateDir}' doctor`;

      for (const verifierMessage of [
        `Windows directory ACL check failed for ${stateDir}: Windows ACL helper timed out after 10000ms`,
        `Windows directory ACL check failed for ${stateDir}: Failed to spawn Windows ACL helper: ENOENT`,
        `Windows directory ACL check failed for ${stateDir}: Windows ACL helper exited unexpectedly (code=1)`,
        `Windows directory ACL check failed for ${stateDir}: Access to the path '${stateDir}' is denied.`,
        "Unexpected verifier error without standard prefix",
      ]) {
        const result = formatWindowsAclFailure(
          stateDir,
          new L1EndpointError("ACL_VIOLATION", verifierMessage),
        );
        expect(result.summary).toContain("Could not verify Windows ACL");
        expect(result.detail).toContain(verifierMessage);
        expect(result.detail).toContain(expectedVerifyCmd);
        expect(result.detail).not.toContain("SetAccessControl");
        expect(result.detail).not.toContain("SetAccessRuleProtection");
        expect(result.detail).not.toContain("doctor --fix");
        expect(result.detail).not.toMatch(/icacls|\/reset/i);
      }
    });

    it("matches only the actual verifier reason when the stateDir path contains policy or owner tokens", () => {
      const emptyDaclDir = "C:\\Data\\EMPTY_DACL";
      const timeoutResult = formatWindowsAclFailure(
        emptyDaclDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${emptyDaclDir}: Windows ACL worker request timed out after 30000ms`,
        ),
      );
      expect(timeoutResult.summary).toContain("Could not verify Windows ACL");
      expect(timeoutResult.detail).not.toContain("SetAccessControl");
      expect(timeoutResult.detail).not.toContain("SetAccessRuleProtection");
      expect(timeoutResult.detail).not.toContain("doctor --fix");
      expect(timeoutResult.detail).toContain(
        `\`ipab --state-dir '${emptyDaclDir}' doctor\``,
      );

      const accessDeniedResult = formatWindowsAclFailure(
        emptyDaclDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${emptyDaclDir}: Access to the path '${emptyDaclDir}' is denied.`,
        ),
      );
      expect(accessDeniedResult.summary).toContain(
        "Could not verify Windows ACL",
      );
      expect(accessDeniedResult.detail).not.toContain("SetAccessControl");
      expect(accessDeniedResult.detail).not.toContain("doctor --fix");

      const ownerTokenDir = "C:\\Data\\OWNER_MISSING";
      const nonOwnerPolicyResult = formatWindowsAclFailure(
        ownerTokenDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${ownerTokenDir}: OTHER_PRINCIPAL_ACE:S-1-5-18`,
        ),
      );
      expect(nonOwnerPolicyResult.summary).toContain(
        "failed Windows ACL verification",
      );
      expect(nonOwnerPolicyResult.detail).toContain("SetAccessControl");
      expect(nonOwnerPolicyResult.detail).not.toContain("SetOwner");
    });

    it("uses PowerShell literal single quotes for doctor and doctor --fix commands when stateDir contains $", () => {
      const stateDir = "C:\\Data\\$Archive";
      const expectedVerifyCmd = `ipab --state-dir '${stateDir}' doctor`;
      const expectedFixCmd = `ipab --state-dir '${stateDir}' doctor --fix`;

      const policyResult = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${stateDir}: OTHER_PRINCIPAL_ACE:S-1-5-18`,
        ),
      );
      expect(policyResult.detail).toContain(`\`${expectedFixCmd}\``);
      expect(policyResult.detail).toContain(`\`${expectedVerifyCmd}\``);
      expect(policyResult.detail).toContain(
        `[IO.Directory]::SetAccessControl('${stateDir}', $sec)`,
      );
      expect(policyResult.detail).not.toContain(`"${stateDir}"`);

      const verifierResult = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "ACL_VIOLATION",
          `Windows directory ACL check failed for ${stateDir}: Windows ACL worker request timed out after 30000ms`,
        ),
      );
      expect(verifierResult.detail).toContain(`\`${expectedVerifyCmd}\``);
      expect(verifierResult.detail).not.toContain(`"${stateDir}"`);

      const symlinkResult = formatWindowsAclFailure(
        stateDir,
        new L1EndpointError(
          "SYMLINK_REJECTED",
          `Refusing reparse point / symlink directory: ${stateDir}`,
        ),
      );
      expect(symlinkResult.detail).toContain(`\`${expectedFixCmd}\``);
      expect(symlinkResult.detail).not.toContain(`"${stateDir}"`);
    });

    it.skipIf(process.platform !== "win32")(
      "rejects a manually created Windows directory with inherited ACLs and preserves --state-dir without icacls /reset or implicit mutation",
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
          expect(beforeCheck?.detail).toMatch(
            /OTHER_PRINCIPAL_ACE:|OWNER_MISMATCH:/,
          );
          expect(beforeCheck?.detail).not.toMatch(/icacls|\/reset/i);
          expect(beforeCheck?.detail).toContain(
            `ipab --state-dir '${stateDir}' doctor --fix`,
          );
          expect(beforeCheck?.detail).toContain(
            `\`ipab --state-dir '${stateDir}' doctor\``,
          );
          expect(beforeCheck?.detail).toContain(
            "$sec.SetAccessRuleProtection($true, $false)",
          );
          expect(beforeCheck?.detail).toContain(
            "[Security.Principal.WindowsIdentity]::GetCurrent().User",
          );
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
          expect(afterFixCheck?.detail).toMatch(
            /OTHER_PRINCIPAL_ACE:|OWNER_MISMATCH:/,
          );
          await expect(
            defaultVerifyWindowsDirectoryAcl(stateDir),
          ).rejects.toThrow(/OTHER_PRINCIPAL_ACE:|OWNER_MISMATCH:/);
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
      "accepts a populated Windows directory after applying the emitted protected current-SID-only ACL command",
      { timeout: WIN_ACL_TIMEOUT },
      async () => {
        const root = await mkdtemp(
          path.join(tmpdir(), "ipab-doctor-win-remediate-"),
        );
        const stateDir = path.join(root, "remediated-state");
        const sentinelFile = path.join(stateDir, "existing-data.txt");
        try {
          await mkdir(stateDir, { recursive: true });
          await writeFile(sentinelFile, "keep-me\n", "utf8");

          const icaclsExe = path.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "icacls.exe",
          );
          await execFileAsync(
            icaclsExe,
            [stateDir, "/grant", "BUILTIN\\Users:(OI)(CI)R"],
            { windowsHide: true },
          );
          await execFileAsync(
            icaclsExe,
            [stateDir, "/deny", "BUILTIN\\Guests:(OI)(CI)R"],
            { windowsHide: true },
          );

          const before = await doctorDevice(stateDir, process.env);
          expect(before.ready).toBe(false);
          const beforeDetail =
            before.checks.find((c) => c.id === "state-dir")?.detail ?? "";
          expect(beforeDetail).not.toMatch(/icacls|\/reset/i);

          const cmdMatch = /`(\$sid = [^`]+)`/.exec(beforeDetail);
          const remediationCmd = cmdMatch?.[1];
          expect(remediationCmd).toBeTruthy();
          if (!remediationCmd) {
            throw new Error(
              `Expected PowerShell remediation command in detail: ${beforeDetail}`,
            );
          }

          const powershellExe = path.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          );
          await execFileAsync(
            powershellExe,
            ["-NoProfile", "-NonInteractive", "-Command", remediationCmd],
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
          await expect(readFile(sentinelFile, "utf8")).resolves.toBe(
            "keep-me\n",
          );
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

async function listenOnEndpoint(
  server: {
    listen: (path: string, cb: () => void) => unknown;
    once: (event: string, listener: (err: Error) => void) => unknown;
  },
  endpoint: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      resolve();
    });
  });
}

async function closeServer(server: {
  close: (cb: (err?: Error) => void) => unknown;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

describe("doctorDevice kernel-daemon probe", { tags: ["unit"] }, () => {
  it(
    "reports idle (not running) ipab-kernel as status ok without warning",
    { timeout: WIN_ACL_TIMEOUT },
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-idle-"));
      const stateDir = path.join(root, "state");
      try {
        const result = await doctorDevice(stateDir, process.env, {
          fix: true,
        });
        const kernelCheck = result.checks.find((c) => c.id === "kernel-daemon");
        expect(kernelCheck?.status).toBe("ok");
        expect(kernelCheck?.summary).toBe(
          `ipab-kernel is idle (will start on demand at ${result.endpoint}).`,
        );
        const text = doctorText(result);
        expect(text).toContain("[OK] kernel-daemon: ipab-kernel is idle");
        expect(text).not.toContain("[WARNING] kernel-daemon");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it(
    "reports running ipab-kernel as status ok with abi, version, and device details",
    { timeout: WIN_ACL_TIMEOUT },
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-run-"));
      const stateDir = path.join(root, "state");
      const server = createHttpServer((req, res) => {
        const cursor = "11111111-1111-4111-8111-111111111111:0";
        const response =
          req.url === "/v2/kernel/inspect"
            ? {
                cursor,
                abiVersion: "2.0.0",
                deviceId: "11111111-1111-4111-8111-111111111111",
                implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
              }
            : req.url === "/v2/root/inspect"
              ? {
                  rootId: "main",
                  expiresAt: null,
                  headCid:
                    "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
                  cursor,
                }
              : null;
        if (response) {
          const bytes = Buffer.from(JSON.stringify(response));
          res.writeHead(200, {
            "content-type": "application/json",
            "content-length": bytes.length,
          });
          res.end(bytes);
          return;
        }
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
      });
      try {
        await doctorDevice(stateDir, process.env, { fix: true });
        const endpoint = deriveKernelEndpoint(stateDir);
        await listenOnEndpoint(server, endpoint);

        const result = await doctorDevice(stateDir, process.env);
        const kernelCheck = result.checks.find((c) => c.id === "kernel-daemon");
        expect(kernelCheck?.status).toBe("ok");
        expect(kernelCheck?.summary).toBe(
          "ipab-kernel is running (abi 2.0.0, version 0.4.0-rc.1, device 11111111-1111-4111-8111-111111111111)",
        );
      } finally {
        if (server.listening) {
          await closeServer(server);
        }
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it(
    "rejects a v1-only kernel without falling back",
    { timeout: WIN_ACL_TIMEOUT },
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-proto-"));
      const stateDir = path.join(root, "state");
      const requested: (string | undefined)[] = [];
      const server = createHttpServer((req, res) => {
        requested.push(req.url);
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not an ipab-kernel endpoint");
      });
      try {
        await doctorDevice(stateDir, process.env, { fix: true });
        const endpoint = deriveKernelEndpoint(stateDir);
        await listenOnEndpoint(server, endpoint);

        const result = await doctorDevice(stateDir, process.env);
        const kernelCheck = result.checks.find((c) => c.id === "kernel-daemon");
        expect(result.ready).toBe(false);
        expect(requested).toEqual(["/v2/kernel/inspect"]);
        expect(kernelCheck?.status).toBe("invalid");
        expect(kernelCheck?.summary).toContain(
          "Replace the incompatible ipab-kernel",
        );
        expect(kernelCheck?.detail).toBeTruthy();
      } finally {
        if (server.listening) {
          await closeServer(server);
        }
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it(
    "reports a valid kernel error without diagnosing an ABI mismatch",
    { timeout: WIN_ACL_TIMEOUT },
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-apierr-"));
      const stateDir = path.join(root, "state");
      const server = createHttpServer((_req, res) => {
        const bytes = Buffer.from(
          JSON.stringify({
            error: {
              code: "kernel.internalError",
              message: "incompatible backend",
              detail: null,
            },
          }),
        );
        res.writeHead(500, {
          "content-type": "application/json",
          "content-length": bytes.length,
        });
        res.end(bytes);
      });
      try {
        await doctorDevice(stateDir, process.env, { fix: true });
        const endpoint = deriveKernelEndpoint(stateDir);
        await listenOnEndpoint(server, endpoint);

        const result = await doctorDevice(stateDir, process.env);
        const kernelCheck = result.checks.find((c) => c.id === "kernel-daemon");
        expect(result.ready).toBe(false);
        expect(kernelCheck?.status).toBe("invalid");
        expect(kernelCheck?.summary).toContain(
          "Could not probe ipab-kernel endpoint.",
        );
        expect(kernelCheck?.detail).toContain("incompatible backend");
      } finally {
        if (server.listening) {
          await closeServer(server);
        }
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it(
    "reports not ready when probing the kernel fails with a transport error",
    { timeout: WIN_ACL_TIMEOUT },
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-doctor-probe-"));
      const stateDir = path.join(root, "state");
      const server = createNetServer((socket) => {
        socket.destroy();
      });
      try {
        await doctorDevice(stateDir, process.env, { fix: true });
        const endpoint = deriveKernelEndpoint(stateDir);
        await listenOnEndpoint(server, endpoint);

        const result = await doctorDevice(stateDir, process.env);
        const kernelCheck = result.checks.find((c) => c.id === "kernel-daemon");
        expect(result.ready).toBe(false);
        expect(kernelCheck?.status).toBe("invalid");
        expect(kernelCheck?.summary).toBe(
          "Could not probe ipab-kernel endpoint.",
        );
        expect(kernelCheck?.detail).toBeTruthy();
      } finally {
        if (server.listening) {
          await closeServer(server);
        }
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
