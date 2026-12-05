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
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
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
        ["--state-dir", stateDir, "--json", "doctor"],
        env,
      );
      expect([0, 1]).toContain(doctorRes.code);
      expect(existsSync(endpointPath)).toBe(false);
      expect(await daemonClientEndpoint(stateDir)).toBeNull();

      // 2. Non-exempt local command auto-starts background daemon and succeeds.
      const configRes = await runDistCli(
        ["--state-dir", stateDir, "--json", "config", "get", "history.limit"],
        env,
      );
      expect(configRes.code, configRes.stderr).toBe(0);
      const parsedConfig = JSON.parse(configRes.stdout) as {
        items: { key: string; value: number }[];
      };
      expect(parsedConfig.items).toHaveLength(1);
      expect(parsedConfig.items[0]?.key).toBe("history.limit");

      expect(existsSync(endpointPath)).toBe(true);
      const live = await daemonClientEndpoint(stateDir);
      expect(live).not.toBeNull();
      spawnedPids.push(live!.pid);

      // 3. `daemon ui` connects to the same running daemon and emits its loopback URL.
      const uiRes = await runDistCli(
        ["--state-dir", stateDir, "--json", "daemon", "ui"],
        env,
      );
      expect(uiRes.code, uiRes.stderr).toBe(0);
      expect(JSON.parse(uiRes.stdout)).toEqual({
        pid: live!.pid,
        port: live!.port,
        url: live!.url,
        stateDir: live!.stateDir,
        opened: false,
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

    it("auto-starts background daemon when invoking `daemon ui` on a fresh stateDir", async () => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        IPAB_DAEMON_IDLE_TIMEOUT_MS: "30000",
      };
      delete env.VITEST;

      const endpointPath = join(stateDir, "swarm-daemon", "endpoint.json");
      expect(existsSync(endpointPath)).toBe(false);

      const uiRes = await runDistCli(
        ["--state-dir", stateDir, "--json", "daemon", "ui"],
        env,
      );
      expect(uiRes.code, uiRes.stderr).toBe(0);
      const ui = JSON.parse(uiRes.stdout) as {
        pid: number;
        port: number;
        url: string;
        stateDir: string;
        opened: boolean;
      };
      spawnedPids.push(ui.pid);
      expect(ui.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      expect(ui.opened).toBe(false);
      expect(existsSync(endpointPath)).toBe(true);

      const live = await daemonClientEndpoint(stateDir);
      expect(live).not.toBeNull();
      expect(live!.pid).toBe(ui.pid);

      const client = new DaemonClient({
        stateDir,
        endpoint: live!,
        autoStart: false,
      });
      expect(await client.daemon.shutdown()).toEqual({ ok: true });
      await waitForDaemonExit(stateDir, live!.pid);
      expect(existsSync(endpointPath)).toBe(false);
    }, 30_000);
  },
);
