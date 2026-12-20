import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const cliBin = resolve("dist/main.js");

function runBuiltCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs = 30_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [cliBin, ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, timeoutMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      accept({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

describe(
  "template render parameter argument classification E2E (BUG-028)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "rejects unknown/invalid template parameters with exit 2 without creating output or running hooks, while nonempty destination stays exit 1",
      { timeout: 60_000 },
      async () => {
        const root = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-tpl-args-e2e-"),
        );
        const stateDir = join(root, "state");
        const storeDir = join(root, "store");
        const homeDir = join(root, "home");
        const workDir = join(root, "work");
        await mkdir(homeDir, { recursive: true });
        await mkdir(workDir, { recursive: true });

        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          IPAB_STATE_DIR: stateDir,
          IPAB_STORE_DIR: storeDir,
          IPAB_DAEMON_AUTOSTART: "1",
          IPAB_NO_OPEN_BROWSER: "1",
        };
        delete env.VITEST;
        const baseFlags = [
          "--state-dir",
          stateDir,
          "--store-data-dir",
          storeDir,
        ];

        try {
          // Ensure local Swarm is seeded and web-app is available
          const listRes = await runBuiltCli(
            [...baseFlags, "template", "list", "--json"],
            env,
            workDir,
          );
          expect(listRes.code, listRes.stderr).toBe(0);
          expect(listRes.stdout).toContain("web-app");

          const sentinelPath = join(workDir, "sentinel.txt");
          await writeFile(sentinelPath, "untouched");

          // 1. Unknown parameter (--json) -> exit 2 / INVALID_ARGUMENT / arguments, no output dir created
          const jsonRes = await runBuiltCli(
            [
              ...baseFlags,
              "template",
              "render",
              "web-app",
              "valid",
              "--param",
              "unknown=1",
              "--json",
            ],
            env,
            workDir,
          );
          expect(jsonRes.code, jsonRes.stderr).toBe(2);
          expect(JSON.parse(jsonRes.stdout)).toEqual({
            error: "Unknown template parameter: unknown.",
            code: "INVALID_ARGUMENT",
            exitCode: 2,
            phase: "arguments",
          });
          expect(jsonRes.stderr).toContain("unknown");
          await expect(stat(join(workDir, "valid"))).rejects.toThrow();
          expect(await readFile(sentinelPath, "utf8")).toBe("untouched");

          // 2. Unknown parameter (human stderr) -> exit 2, no output dir created
          const humanRes = await runBuiltCli(
            [
              ...baseFlags,
              "template",
              "render",
              "web-app",
              "valid-human",
              "--param",
              "unknown=1",
            ],
            env,
            workDir,
          );
          expect(humanRes.code).toBe(2);
          expect(humanRes.stderr).toContain(
            "Unknown template parameter: unknown.",
          );
          await expect(stat(join(workDir, "valid-human"))).rejects.toThrow();

          // 3. Reserved/duplicate parameter -> exit 2 / INVALID_ARGUMENT / arguments
          const dupNameRes = await runBuiltCli(
            [
              ...baseFlags,
              "template",
              "render",
              "web-app",
              "valid-dup",
              "--param",
              "name=override",
              "--json",
            ],
            env,
            workDir,
          );
          expect(dupNameRes.code).toBe(2);
          expect(JSON.parse(dupNameRes.stdout)).toMatchObject({
            code: "INVALID_ARGUMENT",
            exitCode: 2,
            phase: "arguments",
          });
          await expect(stat(join(workDir, "valid-dup"))).rejects.toThrow();

          // 4. Valid render succeeds with exit 0
          const okOut = join(workDir, "rendered-ok");
          const okRes = await runBuiltCli(
            [
              ...baseFlags,
              "template",
              "render",
              "web-app",
              "my-web-app",
              "--description",
              "Demo web app",
              "-o",
              okOut,
              "--json",
            ],
            env,
            workDir,
          );
          expect(okRes.code, okRes.stderr).toBe(0);
          expect((await stat(join(okOut, "package.json"))).isFile()).toBe(true);

          // 5. Nonempty destination control remains operational exit 1 (not exit 2), preserving sentinel
          const nonemptyDir = join(workDir, "nonempty");
          await mkdir(nonemptyDir, { recursive: true });
          const existingFile = join(nonemptyDir, "keep.txt");
          await writeFile(existingFile, "keep-me");
          const nonemptyRes = await runBuiltCli(
            [
              ...baseFlags,
              "template",
              "render",
              "web-app",
              "my-web-app",
              "-o",
              nonemptyDir,
              "--json",
            ],
            env,
            workDir,
          );
          expect(nonemptyRes.code).toBe(1);
          expect(JSON.parse(nonemptyRes.stdout)).toMatchObject({
            exitCode: 1,
            code: "OPERATION_FAILED",
          });
          expect(await readFile(existingFile, "utf8")).toBe("keep-me");
        } finally {
          await runBuiltCli(
            [...baseFlags, "daemon", "stop", "--force"],
            env,
            workDir,
          ).catch(() => {});
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);
