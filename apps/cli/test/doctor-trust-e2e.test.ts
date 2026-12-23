import { createHash } from "node:crypto";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { L1Host } from "@ipab/host";
import { describe, expect, it } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import {
  ROSTER_JWS_TYP,
  generateEd25519Keypair,
  signEd25519Jws,
} from "../src/cli/local-trust-crypto.js";
import {
  initLocalTrustStore,
  localTrustDirPath,
  readLocalTrustPublicRoot,
  readLocalTrustRootPrivate,
} from "../src/cli/local-trust-store.js";

async function snapshotDirTree(
  rootDir: string,
): Promise<
  ReadonlyArray<{ readonly relPath: string; readonly sha256: string }>
> {
  const entries: Array<{ readonly relPath: string; readonly sha256: string }> =
    [];
  async function walk(current: string): Promise<void> {
    const items = await readdir(current, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const fullPath = path.join(current, item.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      if (item.isDirectory()) {
        entries.push({ relPath: `${relPath}/`, sha256: "dir" });
        await walk(fullPath);
      } else {
        const bytes = await readFile(fullPath);
        entries.push({
          relPath,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
      }
    }
  }
  await walk(rootDir);
  return entries;
}

function createMemoryIO(): {
  readonly io: IO;
  readonly stdout: string[];
  readonly stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      out: (text: string) => stdout.push(text),
      err: (text: string) => stderr.push(text),
      tty: false,
      stdoutIsTty: false,
      confirm: () => Promise.resolve(false),
    },
    stdout,
    stderr,
  };
}

interface DoctorJsonOutput {
  readonly stateDir: string;
  readonly ready: boolean;
  readonly checks: ReadonlyArray<{
    readonly id: string;
    readonly status: "ok" | "missing" | "invalid";
    readonly summary: string;
    readonly detail?: string;
  }>;
}

async function runDoctorJson(
  stateDir: string,
  extraArgs: readonly string[] = [],
): Promise<{ readonly code: number; readonly output: DoctorJsonOutput }> {
  const mem = createMemoryIO();
  const code = await runCli(
    ["--state-dir", stateDir, "--json", "doctor", ...extraArgs],
    mem.io,
    process.env,
  );
  const output = JSON.parse(mem.stdout.join("")) as DoctorJsonOutput;
  return { code, output };
}

describe(
  "ipab doctor trust readiness real CLI end-to-end flow",
  { tags: ["release-e2e"] },
  () => {
    it(
      "walks through uninitialized -> --fix (no implicit trust init) -> trust init -> host without trust -> host with trust -> enroll -> ready",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-doctor-trust-e2e-"),
        );
        const stateDir = path.join(workDir, "state");

        try {
          // 1. Fresh non-existent stateDir: doctor reports state-dir missing & skips trust, never creates local-trust
          const fresh = await runDoctorJson(stateDir);
          expect(fresh.code).toBe(1);
          expect(fresh.output.ready).toBe(false);
          const freshTrust = fresh.output.checks.find((c) => c.id === "trust");
          expect(freshTrust?.status).toBe("invalid");
          await expect(stat(localTrustDirPath(stateDir))).rejects.toThrow();

          // 2. AC-7: doctor --fix creates stateDir ONLY; file tree is empty, no local-trust, no Host started
          const fixed = await runDoctorJson(stateDir, ["--fix"]);
          expect(fixed.code).toBe(1);
          expect(fixed.output.ready).toBe(false);
          const fixedStateDir = fixed.output.checks.find(
            (c) => c.id === "state-dir",
          );
          expect(fixedStateDir?.status).toBe("ok");
          const fixedTrust = fixed.output.checks.find((c) => c.id === "trust");
          expect(fixedTrust?.status).toBe("missing");
          expect(fixedTrust?.detail).toContain("trust init");
          expect(fixedTrust?.detail).toContain("trust install <roster.jws>");
          expect(await snapshotDirTree(stateDir)).toEqual([]);
          await expect(stat(localTrustDirPath(stateDir))).rejects.toThrow();

          // 3. trust init -> doctor --fix preserves existing local-trust file tree & key bytes and does not start Host
          const initIo = createMemoryIO();
          const initCode = await runCli(
            ["--state-dir", stateDir, "--json", "trust", "init"],
            initIo.io,
            process.env,
          );
          expect(initCode).toBe(0);
          const initData = JSON.parse(initIo.stdout.join("")) as {
            trustRoot: string;
            rootKeyId: string;
            nextCommand: string;
          };

          const treeBeforeFixWithKeys = await snapshotDirTree(stateDir);
          expect(treeBeforeFixWithKeys.length).toBeGreaterThan(0);

          const fixWithKeys = await runDoctorJson(stateDir, ["--fix"]);
          expect(fixWithKeys.code).toBe(1);
          expect(fixWithKeys.output.ready).toBe(false);
          const fixWithKeysTrust = fixWithKeys.output.checks.find(
            (c) => c.id === "trust",
          );
          expect(fixWithKeysTrust?.status).toBe("missing");
          expect(fixWithKeysTrust?.summary).toContain("L1 host is not running");
          expect(fixWithKeysTrust?.detail).toContain(initData.nextCommand);
          expect(await snapshotDirTree(stateDir)).toEqual(
            treeBeforeFixWithKeys,
          );

          // 4. Start L1Host WITHOUT --trust-root -> doctor reports trust missing (host running without trust authority)
          const hostNoTrust = new L1Host({ stateDir });
          await hostNoTrust.start();
          try {
            const noTrust = await runDoctorJson(stateDir);
            expect(noTrust.code).toBe(1);
            expect(noTrust.output.ready).toBe(false);
            const noTrustCheck = noTrust.output.checks.find(
              (c) => c.id === "trust",
            );
            expect(noTrustCheck?.status).toBe("missing");
            expect(noTrustCheck?.summary).toContain(
              "without an active trust authority",
            );
          } finally {
            await hostNoTrust.stop();
          }

          // 5. Start L1Host WITH --trust-root --init-trust -> before enroll, doctor reports missing + trust enroll
          const hostWithTrust = new L1Host({
            stateDir,
            trustRoot: initData.trustRoot,
            initTrust: true,
          });
          await hostWithTrust.start();
          try {
            const preEnroll = await runDoctorJson(stateDir);
            expect(preEnroll.code).toBe(1);
            expect(preEnroll.output.ready).toBe(false);
            const preEnrollTrust = preEnroll.output.checks.find(
              (c) => c.id === "trust",
            );
            expect(preEnrollTrust?.status).toBe("missing");
            expect(preEnrollTrust?.detail).toContain("trust enroll");

            // 6. Run ipab trust enroll -> doctor reports trust ok and ready=true (exit 0)
            const enrollIo = createMemoryIO();
            const enrollCode = await runCli(
              ["--state-dir", stateDir, "--json", "trust", "enroll"],
              enrollIo.io,
              process.env,
            );
            expect(enrollCode).toBe(0);

            const readyJson = await runDoctorJson(stateDir);
            expect(readyJson.code).toBe(0);
            expect(readyJson.output.ready).toBe(true);
            const readyTrust = readyJson.output.checks.find(
              (c) => c.id === "trust",
            );
            expect(readyTrust?.status).toBe("ok");
            expect(readyTrust?.summary).toContain(initData.rootKeyId);

            // Also verify human-readable output contains the trust check and Ready: yes
            const humanIo = createMemoryIO();
            const humanCode = await runCli(
              ["--state-dir", stateDir, "doctor"],
              humanIo.io,
              process.env,
            );
            expect(humanCode).toBe(0);
            const humanText = humanIo.stdout.join("\n");
            expect(humanText).toContain("[OK] trust:");
            expect(humanText).toContain("IPAB Doctor: READY");
          } finally {
            await hostWithTrust.stop();
          }
        } finally {
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );

    it(
      "AC-6: external trust root without local-trust becomes READY (text & JSON, exit 0) after real ipab trust install",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-doctor-ext-trust-e2e-"),
        );
        const adminDir = path.join(workDir, "external-admin");
        const stateDir = path.join(workDir, "external state");
        const externalRosterPath = path.join(workDir, "external-roster.jws");

        try {
          // Initialize external administrator keys completely outside stateDir
          const adminInit = await initLocalTrustStore(adminDir);
          const adminPub = await readLocalTrustPublicRoot(adminDir);
          const adminPriv = await readLocalTrustRootPrivate(adminDir, adminPub);

          const host = new L1Host({
            stateDir,
            trustRoot: adminInit.trustRoot,
            initTrust: true,
          });
          await host.start();
          try {
            // Confirm no local-trust directory exists under stateDir
            await expect(stat(localTrustDirPath(stateDir))).rejects.toThrow();

            // Before roster install: doctor reports NOT READY (exit 1) and guides trust install
            const preInstall = await runDoctorJson(stateDir);
            expect(preInstall.code).toBe(1);
            expect(preInstall.output.ready).toBe(false);
            const preTrust = preInstall.output.checks.find(
              (c) => c.id === "trust",
            );
            expect(preTrust?.status).toBe("missing");
            expect(preTrust?.detail).toContain("trust install <roster.jws>");

            // Query actual deviceId from the running Host via CLI
            const statusIo = createMemoryIO();
            const statusCode = await runCli(
              ["--state-dir", stateDir, "--json", "host", "status"],
              statusIo.io,
              process.env,
            );
            expect(statusCode).toBe(0);
            const statusData = JSON.parse(statusIo.stdout.join("")) as {
              deviceId: string;
            };
            expect(statusData.deviceId).toBeTruthy();

            // External administrator signs a roster including this deviceId and installs it via real CLI
            const memberHot = generateEd25519Keypair();
            const rosterJws = signEd25519Jws(
              ROSTER_JWS_TYP,
              adminPriv.keyId,
              adminPriv.privateJwk,
              {
                root: adminPriv.keyId,
                generation: "1",
                epoch: "1",
                members: [
                  {
                    deviceId: statusData.deviceId,
                    key: memberHot.publicJwk,
                  },
                ],
              },
            );
            await writeFile(externalRosterPath, rosterJws, "utf8");

            const installIo = createMemoryIO();
            const installCode = await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "trust",
                "install",
                externalRosterPath,
              ],
              installIo.io,
              process.env,
            );
            expect(
              installCode,
              `stdout=${installIo.stdout.join("\n")} stderr=${installIo.stderr.join("\n")}`,
            ).toBe(0);

            // Still no local-trust directory under stateDir
            await expect(stat(localTrustDirPath(stateDir))).rejects.toThrow();

            // JSON doctor reports READY (exit 0)
            const readyJson = await runDoctorJson(stateDir);
            expect(readyJson.code).toBe(0);
            expect(readyJson.output.ready).toBe(true);
            const readyTrust = readyJson.output.checks.find(
              (c) => c.id === "trust",
            );
            expect(readyTrust?.status).toBe("ok");
            expect(readyTrust?.summary).toContain(
              `external root ${adminInit.rootKeyId}`,
            );
            expect(readyTrust?.summary).toContain(statusData.deviceId);

            // Human-readable doctor reports READY (exit 0)
            const humanIo = createMemoryIO();
            const humanCode = await runCli(
              ["--state-dir", stateDir, "doctor"],
              humanIo.io,
              process.env,
            );
            expect(humanCode).toBe(0);
            const humanText = humanIo.stdout.join("\n");
            expect(humanText).toContain("[OK] trust:");
            expect(humanText).toContain(`external root ${adminInit.rootKeyId}`);
            expect(humanText).toContain("IPAB Doctor: READY");
          } finally {
            await host.stop();
          }
        } finally {
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );
  },
);
