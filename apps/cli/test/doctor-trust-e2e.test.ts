import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { L1Host } from "@ipab/host";
import { describe, expect, it } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import { localTrustDirPath } from "../src/cli/local-trust-store.js";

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

          // 2. doctor --fix creates stateDir ONLY; never implicitly runs trust init or creates local-trust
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
          await expect(stat(localTrustDirPath(stateDir))).rejects.toThrow();

          // 3. trust init -> doctor reports missing with exact host run --trust-root ... --init-trust command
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

          const afterInit = await runDoctorJson(stateDir);
          expect(afterInit.code).toBe(1);
          expect(afterInit.output.ready).toBe(false);
          const afterInitTrust = afterInit.output.checks.find(
            (c) => c.id === "trust",
          );
          expect(afterInitTrust?.status).toBe("missing");
          expect(afterInitTrust?.detail).toContain(initData.nextCommand);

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
  },
);
