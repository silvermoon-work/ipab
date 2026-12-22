import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { daemonClientEndpoint } from "../src/daemon.js";
import { DaemonClient } from "../src/daemon-client.js";
import { resolveWindowsSystemRoot } from "../src/state-storage-windows.js";

const mainPath = fileURLToPath(new URL("../dist/main.js", import.meta.url));

function runDistCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [mainPath, ...args], {
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      accept({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function waitForDaemonExit(
  stateDir: string,
  pid: number,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    const endpointExists = existsSync(
      join(stateDir, "swarm-daemon", "endpoint.json"),
    );
    if (!alive && !endpointExists) return;
    await delay(50);
  }
}

describe(
  "daemon auto-start and exemption boundary (TC-API-05)",
  { tags: ["unit"] },
  () => {
    let workDir: string;
    let stateDir: string;
    let spawnedPids: number[];

    beforeEach(async () => {
      spawnedPids = [];
      workDir = resolve(".test-work", `daemon-autostart-${randomUUID()}`);
      stateDir = join(workDir, "state");
      await mkdir(workDir, { recursive: true, mode: 0o700 });
    });

    afterEach(async () => {
      const live = await daemonClientEndpoint(stateDir).catch(() => null);
      if (live) {
        const client = new DaemonClient({
          stateDir,
          endpoint: live,
          autoStart: false,
        });
        await client.daemon.shutdown().catch(() => {});
        await waitForDaemonExit(stateDir, live.pid, 5000);
      }
      for (const pid of spawnedPids) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* Already exited. */
        }
      }
      await rm(workDir, { recursive: true, force: true });
    });

    it("does not start a daemon for --help, --version, or doctor, then auto-starts on config get and reuses on daemon ui", async () => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        IPAB_DAEMON_IDLE_TIMEOUT_MS: "30000",
      };
      delete env.VITEST;

      const endpointPath = join(stateDir, "swarm-daemon", "endpoint.json");
      expect(existsSync(endpointPath)).toBe(false);

      // 1. Exempt commands must NOT start a background daemon.
      const helpRes = await runDistCli(["--help"], env);
      expect(helpRes.code, helpRes.stderr).toBe(0);
      expect(helpRes.stdout).toContain("Usage:");
      expect(existsSync(endpointPath)).toBe(false);

      const versionRes = await runDistCli(["--version"], env);
      expect(versionRes.code, versionRes.stderr).toBe(0);
      expect(versionRes.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
      expect(existsSync(endpointPath)).toBe(false);

      const doctorRes = await runDistCli(
        ["--state-dir", stateDir, "doctor", "--json"],
        env,
      );
      expect([0, 1]).toContain(doctorRes.code);
      expect(existsSync(endpointPath)).toBe(false);
      expect(await daemonClientEndpoint(stateDir)).toBeNull();

      // 2. Non-exempt local command auto-starts background daemon and succeeds.
      // First-time autostart notice must go to stderr, never polluting --json stdout.
      const configRes = await runDistCli(
        ["--state-dir", stateDir, "config", "get", "history.limit", "--json"],
        env,
      );
      expect(configRes.code, configRes.stderr).toBe(0);
      expect(configRes.stderr).toContain("IPAB daemon is running");
      const parsedConfig = JSON.parse(configRes.stdout) as {
        items: { key: string; value: number }[];
      };
      expect(parsedConfig.items).toHaveLength(1);
      expect(parsedConfig.items[0]?.key).toBe("history.limit");

      expect(existsSync(endpointPath)).toBe(true);
      const live = await daemonClientEndpoint(stateDir);
      expect(live).not.toBeNull();
      spawnedPids.push(live!.pid);

      // 3. `daemon status` connects to the same running daemon, while removed `daemon ui` exits 2.
      const removedUi = await runDistCli(
        ["--state-dir", stateDir, "daemon", "ui", "--json"],
        env,
      );
      expect(removedUi.code).toBe(2);

      const statusRes = await runDistCli(
        ["--state-dir", stateDir, "daemon", "status", "--json"],
        env,
      );
      expect(statusRes.code, statusRes.stderr).toBe(0);
      expect(JSON.parse(statusRes.stdout)).toMatchObject({
        running: true,
        pid: live!.pid,
        port: live!.port,
        stateDir: live!.stateDir,
      });

      // 4. Authenticated POST /v1/daemon/shutdown cleanly stops the daemon and removes endpoint.json.
      const client = new DaemonClient({
        stateDir,
        endpoint: live!,
        autoStart: false,
      });
      const shutdownRes = await client.daemon.shutdown();
      expect(shutdownRes).toEqual({ ok: true });
      await waitForDaemonExit(stateDir, live!.pid);

      expect(existsSync(endpointPath)).toBe(false);
      expect(await daemonClientEndpoint(stateDir)).toBeNull();
    }, 30_000);

    it("starts background daemon when invoking `daemon start` on a fresh stateDir", async () => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        IPAB_DAEMON_IDLE_TIMEOUT_MS: "30000",
      };
      delete env.VITEST;

      const endpointPath = join(stateDir, "swarm-daemon", "endpoint.json");
      expect(existsSync(endpointPath)).toBe(false);

      const startRes = await runDistCli(
        ["--state-dir", stateDir, "daemon", "start", "--json"],
        env,
      );
      expect(startRes.code, startRes.stderr).toBe(0);
      const started = JSON.parse(startRes.stdout) as {
        status: string;
        pid: number;
        port: number;
        stateDir: string;
      };
      spawnedPids.push(started.pid);
      expect(started.status).toBe("started");
      expect(started.port).toBeGreaterThan(0);
      expect(existsSync(endpointPath)).toBe(true);

      const live = await daemonClientEndpoint(stateDir);
      expect(live).not.toBeNull();
      expect(live!.pid).toBe(started.pid);

      const client = new DaemonClient({
        stateDir,
        endpoint: live!,
        autoStart: false,
      });
      expect(await client.daemon.shutdown()).toEqual({ ok: true });
      await waitForDaemonExit(stateDir, live!.pid);
      expect(existsSync(endpointPath)).toBe(false);
    }, 30_000);

    it("propagates --store-data-dir to auto-started daemon and attaches daemon.log tail on startup failure (ARCH-070)", async () => {
      const isolatedStore = join(workDir, "isolated-store");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        IPAB_DAEMON_IDLE_TIMEOUT_MS: "30000",
      };
      delete env.VITEST;

      // Trigger daemon startup failure via invalid IPAB_STORE_GATEWAY so daemon exits early and writes to daemon.log
      const failedStart = await runDistCli(
        [
          "--state-dir",
          stateDir,
          "--store-data-dir",
          isolatedStore,
          "daemon",
          "start",
        ],
        { ...env, IPAB_STORE_GATEWAY: "not-a-valid-url" },
      );
      expect(failedStart.code).toBe(1);
      expect(failedStart.stderr).toContain("daemon.log");
      expect(failedStart.stderr).toContain("Recent daemon.log output:");

      // Clean start with --store-data-dir isolates blocks into isolatedStore
      const cleanStart = await runDistCli(
        [
          "--state-dir",
          stateDir,
          "--store-data-dir",
          isolatedStore,
          "daemon",
          "start",
          "--json",
        ],
        env,
      );
      expect(cleanStart.code, cleanStart.stderr).toBe(0);
      const started = JSON.parse(cleanStart.stdout) as { pid: number };
      spawnedPids.push(started.pid);

      const usage = await runDistCli(
        [
          "--state-dir",
          stateDir,
          "--store-data-dir",
          isolatedStore,
          "store",
          "usage",
          "--json",
        ],
        env,
      );
      expect(usage.code, usage.stderr).toBe(0);
      expect(existsSync(isolatedStore)).toBe(true);
    }, 30_000);

    it.skipIf(process.platform !== "win32")(
      "Start-Process -Wait -RedirectStandardOutput does not hang after `daemon start --json` on Windows",
      async () => {
        const outFile = join(workDir, "start-out.txt");
        const errFile = join(workDir, "start-err.txt");
        const systemRoot = resolveWindowsSystemRoot(process.env);
        const env: NodeJS.ProcessEnv = {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) => key.toLowerCase() !== "psmodulepath",
            ),
          ),
          PSModulePath: join(
            systemRoot,
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "Modules",
          ),
          IPAB_DAEMON_IDLE_TIMEOUT_MS: "30000",
        };
        delete env.VITEST;

        const psExe = join(
          systemRoot,
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        );
        const psCommand = [
          "$p = Microsoft.PowerShell.Management\\Start-Process",
          `'${process.execPath.replace(/'/g, "''")}'`,
          `-ArgumentList @('${mainPath.replace(/'/g, "''")}', '--state-dir', '${stateDir.replace(/'/g, "''")}', 'daemon', 'start', '--json')`,
          "-PassThru",
          "-Wait",
          `-RedirectStandardOutput '${outFile.replace(/'/g, "''")}'`,
          `-RedirectStandardError '${errFile.replace(/'/g, "''")}'`,
          "-WindowStyle Hidden;",
          "exit $p.ExitCode",
        ].join(" ");

        const psRes = await new Promise<{
          code: number | null;
          timedOut: boolean;
          stdout: string;
          stderr: string;
        }>((accept, reject) => {
          const ps = spawn(
            psExe,
            [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-InputFormat",
              "None",
              "-EncodedCommand",
              Buffer.from(psCommand, "utf16le").toString("base64"),
            ],
            {
              env,
              cwd: systemRoot,
              shell: false,
              windowsHide: true,
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          const out: Buffer[] = [];
          const err: Buffer[] = [];
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            ps.kill();
          }, 30_000);
          ps.stdout.on("data", (chunk: Buffer) => out.push(chunk));
          ps.stderr.on("data", (chunk: Buffer) => err.push(chunk));
          ps.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          ps.once("close", (code) => {
            clearTimeout(timer);
            accept({
              code,
              timedOut,
              stdout: Buffer.concat(out).toString("utf8"),
              stderr: Buffer.concat(err).toString("utf8"),
            });
          });
        });

        const { readFile } = await import("node:fs/promises");
        const outText = await readFile(outFile, "utf8").catch((e: unknown) =>
          e instanceof Error ? `<read err: ${e.message}>` : "",
        );
        const errText = await readFile(errFile, "utf8").catch((e: unknown) =>
          e instanceof Error ? `<read err: ${e.message}>` : "",
        );
        const daemonLog = await readFile(
          join(stateDir, "swarm-daemon", "daemon.log"),
          "utf8",
        ).catch(() => "");
        const endpointExists = existsSync(
          join(stateDir, "swarm-daemon", "endpoint.json"),
        );
        expect(
          psRes.timedOut,
          `Start-Process hung (>30s): endpointExists=${String(endpointExists)} psStdout=${psRes.stdout} psStderr=${psRes.stderr} childStdout=${outText} childStderr=${errText} daemonLog=${daemonLog}`,
        ).toBe(false);
        expect(
          psRes.code,
          `daemon start failed: psStderr=${psRes.stderr} childStderr=${errText} childStdout=${outText} daemonLog=${daemonLog}`,
        ).toBe(0);

        const started = JSON.parse(outText) as {
          status: string;
          pid: number;
          port: number;
        };
        spawnedPids.push(started.pid);
        expect(started.status).toBe("started");
        expect(started.port).toBeGreaterThan(0);

        const live = await daemonClientEndpoint(stateDir);
        expect(live).not.toBeNull();
        expect(live!.pid).toBe(started.pid);

        const client = new DaemonClient({
          stateDir,
          endpoint: live!,
          autoStart: false,
        });
        expect(await client.daemon.shutdown()).toEqual({ ok: true });
        await waitForDaemonExit(stateDir, live!.pid);
      },
      45_000,
    );
  },
);
