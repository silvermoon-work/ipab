import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { L1Host, L1IpcClient } from "@ipab/host";
import { describe, expect, it } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import { bundleImportKernel } from "../src/kernel-content.js";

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

const ECHO_APP_SCRIPT = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.kind === "request") {
    const text = Buffer.from(msg.payload.data, "base64url").toString("utf8");
    const reply = Buffer.from("echo:" + text, "utf8").toString("base64url");
    process.stdout.write(JSON.stringify({ kind: "response", id: msg.id, payload: { data: reply } }) + "\\n");
  } else if (msg.kind === "stop") {
    process.exit(0);
  }
});
`;

async function buildAndImportAppBundle(
  workDir: string,
  name: string,
  script: string,
  host: L1Host,
): Promise<string> {
  const appDir = path.join(workDir, `bundle-${name}`);
  await mkdir(appDir, { recursive: true });
  await writeFile(
    path.join(appDir, ".bundle.yaml"),
    `title: ${name}\ndescription: Real E2E ${name}\nentry: index.mjs\ntype: type.yaml\n`,
    "utf8",
  );
  await writeFile(
    path.join(appDir, "type.yaml"),
    "contentType: text/javascript\n",
    "utf8",
  );
  await writeFile(path.join(appDir, "index.mjs"), script, "utf8");
  const imported = await bundleImportKernel(host.getKernelClient(), appDir);
  return imported.cid;
}

describe(
  "L0 + L1 local trust CLI end-to-end flow",
  { tags: ["release-e2e"] },
  () => {
    it(
      "enforces --init-trust fail-fast and runs trust init -> host run -> enroll -> approve (by name) -> run app -> revoke (by CID) -> re-approve",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-local-trust-e2e-"),
        );
        // Use a non-existent child directory so Windows ACL protection applies cleanly.
        const stateDir = path.join(workDir, "state");

        try {
          // 1. Fail-fast when --init-trust is given without --trust-root (must not create stateDir)
          const failFastIo = createMemoryIO();
          const failFastCode = await runCli(
            ["host", "run", "--state-dir", stateDir, "--init-trust", "--json"],
            failFastIo.io,
            {},
          );
          expect(failFastCode).toBe(2);
          const failFastPayload = JSON.parse(failFastIo.stdout.join("")) as {
            error: { code: string; message: string };
          };
          expect(failFastPayload.error.code).toBe("INVALID_ARGUMENT");
          expect(failFastPayload.error.message).toContain("--trust-root");
          await expect(stat(stateDir)).rejects.toThrow();

          // 2. Initialize local trust material with real OS permissions/ACLs
          const initIo = createMemoryIO();
          const initCode = await runCli(
            ["--state-dir", stateDir, "trust", "init", "--json"],
            initIo.io,
            {},
          );
          expect(initCode).toBe(0);
          const initResult = JSON.parse(initIo.stdout.join("")) as {
            trustRoot: string;
            rootKeyId: string;
            hotKeyId: string;
            nextCommand: string;
          };
          expect(initResult.trustRoot).toBe(
            path.join(stateDir, "local-trust", "root.jwk.json"),
          );
          expect(initResult.nextCommand).toContain("--trust-root");
          expect(initResult.nextCommand).toContain("--init-trust");

          // 3. Boot real L1Host with the generated trustRoot + initTrust
          const host = new L1Host({
            stateDir,
            trustRoot: initResult.trustRoot,
            initTrust: true,
            verifyDirectory: false,
            maintenanceIntervalMs: 500,
          });

          try {
            const status = await host.start();
            expect(status.trustUnavailable).toBe(false);
            const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });

            // 4. Enroll current device (first call installs roster; second call is idempotent)
            const enroll1Io = createMemoryIO();
            const enroll1Code = await runCli(
              ["--state-dir", stateDir, "trust", "enroll", "--json"],
              enroll1Io.io,
              {},
            );
            expect(enroll1Code).toBe(0);
            expect(JSON.parse(enroll1Io.stdout.join(""))).toEqual({
              deviceId: status.deviceId,
              generation: "1",
              epoch: "1",
              changed: true,
            });

            const enroll2Io = createMemoryIO();
            const enroll2Code = await runCli(
              ["--state-dir", stateDir, "trust", "enroll", "--json"],
              enroll2Io.io,
              {},
            );
            expect(enroll2Code).toBe(0);
            expect(JSON.parse(enroll2Io.stdout.join(""))).toEqual({
              deviceId: status.deviceId,
              generation: "1",
              epoch: "1",
              changed: false,
            });

            // 5. Import a real App bundle and bind it under /ipab/apps/echo
            const echoCid = await buildAndImportAppBundle(
              workDir,
              "echo",
              ECHO_APP_SCRIPT,
              host,
            );
            const appSetIo = createMemoryIO();
            const appSetCode = await runCli(
              ["--state-dir", stateDir, "app", "set", "echo", echoCid],
              appSetIo.io,
              {},
            );
            expect(appSetCode).toBe(0);

            // Before approval: untrusted and activityOpen is refused
            const preEval = await ipc.trustEvaluate({ appCid: echoCid });
            expect(preEval.trusted).toBe(false);
            await expect(
              ipc.activityOpen({
                appCid: echoCid,
                targetId: "/docs/echo.md",
                participantId: "e2e-1",
              }),
            ).rejects.toThrow();

            // 6. Approve by App name ("echo")
            const approveIo = createMemoryIO();
            const approveCode = await runCli(
              ["--state-dir", stateDir, "trust", "approve", "echo", "--json"],
              approveIo.io,
              {},
            );
            expect(approveCode).toBe(0);
            expect(JSON.parse(approveIo.stdout.join(""))).toMatchObject({
              appCid: echoCid,
              action: "approve",
              counter: "1",
              epoch: "1",
              trusted: true,
            });

            // Real App execution now succeeds!
            const act = await ipc.activityOpen({
              appCid: echoCid,
              targetId: "/docs/echo.md",
              participantId: "e2e-1",
            });
            expect(act.disposition).toBe("created");
            const reply = await ipc.activityRequest({
              activityId: act.activityId,
              payload: {
                data: Buffer.from("hello-trust", "utf8").toString("base64url"),
              },
            });
            expect(Buffer.from(reply.data, "base64url").toString("utf8")).toBe(
              "echo:hello-trust",
            );
            await ipc.activitySuspend(act.activityId);

            // 7. Revoke by raw CID
            const revokeIo = createMemoryIO();
            const revokeCode = await runCli(
              ["--state-dir", stateDir, "trust", "revoke", echoCid, "--json"],
              revokeIo.io,
              {},
            );
            expect(revokeCode).toBe(0);
            expect(JSON.parse(revokeIo.stdout.join(""))).toMatchObject({
              appCid: echoCid,
              action: "revoke",
              counter: "2",
              epoch: "1",
              trusted: false,
            });

            const afterRevoke = await ipc.trustEvaluate({ appCid: echoCid });
            expect(afterRevoke.trusted).toBe(false);
            await expect(
              ipc.activityOpen({
                appCid: echoCid,
                targetId: "/docs/echo.md",
                participantId: "e2e-2",
              }),
            ).rejects.toThrow();

            // 8. Re-approve by raw CID (counter increments to 3)
            const reapproveIo = createMemoryIO();
            const reapproveCode = await runCli(
              ["--state-dir", stateDir, "trust", "approve", echoCid, "--json"],
              reapproveIo.io,
              {},
            );
            expect(reapproveCode).toBe(0);
            expect(JSON.parse(reapproveIo.stdout.join(""))).toMatchObject({
              appCid: echoCid,
              action: "approve",
              counter: "3",
              epoch: "1",
              trusted: true,
            });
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
