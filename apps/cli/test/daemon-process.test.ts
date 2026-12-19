import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  daemonClientEndpoint,
  daemonResponsive,
  ensureDaemon,
} from "../src/daemon.js";
import {
  startInProcessManagedApp,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { isProcessAlive } from "../src/process-kill.js";
import { readPrivate } from "../src/swarm-files.js";
import { State } from "../src/state.js";
import { nodeError } from "../src/authoring.js";

const distMainPath = fileURLToPath(new URL("../dist/main.js", import.meta.url));

function runBuiltCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 75_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [distMainPath, ...args], {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(
        new Error(
          `Built CLI timed out after ${String(timeoutMs)}ms: ${args.join(" ")}`,
        ),
      );
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", (cause) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(cause);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      accept({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function stopDaemon(stateDir: string, pid: number) {
  try {
    process.kill(pid, "SIGTERM");
  } catch (cause) {
    if (!nodeError(cause, "ESRCH")) throw cause;
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!(await daemonResponsive(stateDir))) break;
    await delay(50);
  }
  expect(await daemonResponsive(stateDir)).toBe(false);
}

describe("real background daemon", { tags: ["release-e2e"] }, () => {
  it(
    "starts the installed entry, responds after launch returns and reuses the same process",
    { timeout: 30_000 },
    async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-daemon-"),
      );
      const home = join(root, "home");
      const stateDir = join(root, "state");
      let pid: number | undefined;
      await mkdir(home);
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      const state = new State(stateDir, env);
      state.close();
      try {
        await ensureDaemon(stateDir, env);
        expect(await daemonResponsive(stateDir)).toBe(true);
        const endpoint = (await readPrivate<{ pid: number }>(
          join(stateDir, "swarm-daemon"),
          "endpoint.json",
        ))!;
        pid = endpoint.pid;
        expect(pid).not.toBe(process.pid);
        await ensureDaemon(stateDir, env);
        expect(
          await readPrivate(join(stateDir, "swarm-daemon"), "endpoint.json"),
        ).toEqual(endpoint);
      } finally {
        if (pid) await stopDaemon(stateDir, pid);
        await rm(root, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    },
  );

  it(
    "cold-starts from absent state and store via built CLI for concurrent config/list, standalone list, independent states, and clean stop/restart",
    { timeout: 120_000 },
    async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-cold-cli-"),
      );
      const home = join(root, "home");
      const state1 = join(root, "state-1");
      const store1 = join(root, "store-1");
      const state2 = join(root, "state-2");
      const store2 = join(root, "store-2");
      await mkdir(home, { recursive: true, mode: 0o700 });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        IPAB_DAEMON_IDLE_TIMEOUT_MS: "60000",
      };
      delete env.VITEST;

      const trackedPids = new Set<number>();
      try {
        // 1. Concurrent cold config + swarm list on completely absent state1 & store1.
        const [cfgRes, listRes] = await Promise.all([
          runBuiltCli(
            [
              "--state-dir",
              state1,
              "--store-data-dir",
              store1,
              "config",
              "get",
              "history.limit",
              "--json",
            ],
            env,
          ),
          runBuiltCli(
            [
              "--state-dir",
              state1,
              "--store-data-dir",
              store1,
              "swarm",
              "list",
              "--json",
            ],
            env,
          ),
        ]);
        expect(cfgRes.code, cfgRes.stderr).toBe(0);
        expect(listRes.code, listRes.stderr).toBe(0);
        expect(cfgRes.stderr).not.toContain("Could not start background");
        expect(listRes.stderr).not.toContain("Could not start background");
        const listJson = JSON.parse(listRes.stdout) as {
          swarms: Array<{ alias: string }>;
        };
        expect(listJson.swarms.some((s) => s.alias === "local")).toBe(true);

        const ep1 = await daemonClientEndpoint(state1);
        expect(ep1).not.toBeNull();
        trackedPids.add(ep1!.pid);

        // Verify boot phase timing diagnostics were written to daemon.log without leaking tokens.
        const log1 = await readFile(
          join(state1, "swarm-daemon", "daemon.log"),
          "utf8",
        );
        expect(log1).toContain("[daemon-boot]");
        expect(log1).toContain("phase=listen_publish_done");
        expect(log1).not.toContain(ep1!.token);

        // 2. Standalone cold swarm list on absent state2 & store2 spawns an independent daemon PID.
        const list2Res = await runBuiltCli(
          [
            "--state-dir",
            state2,
            "--store-data-dir",
            store2,
            "swarm",
            "list",
            "--json",
          ],
          env,
        );
        expect(list2Res.code, list2Res.stderr).toBe(0);
        const list2Json = JSON.parse(list2Res.stdout) as {
          swarms: Array<{ alias: string }>;
        };
        expect(list2Json.swarms.some((s) => s.alias === "local")).toBe(true);
        const ep2 = await daemonClientEndpoint(state2);
        expect(ep2).not.toBeNull();
        expect(ep2!.pid).not.toBe(ep1!.pid);
        trackedPids.add(ep2!.pid);

        // 3. Verified stop & restart on state1 rotates PID and leaves old PID dead.
        const stop1 = await runBuiltCli(
          ["--state-dir", state1, "daemon", "stop", "--force", "--json"],
          env,
        );
        expect(stop1.code, stop1.stderr).toBe(0);
        expect(JSON.parse(stop1.stdout)).toMatchObject({
          running: false,
          stopped: true,
          pid: ep1!.pid,
        });
        expect(await daemonClientEndpoint(state1)).toBeNull();
        expect(isProcessAlive(ep1!.pid)).toBe(false);
        trackedPids.delete(ep1!.pid);

        const restart1 = await runBuiltCli(
          [
            "--state-dir",
            state1,
            "--store-data-dir",
            store1,
            "swarm",
            "list",
            "--json",
          ],
          env,
        );
        expect(restart1.code, restart1.stderr).toBe(0);
        const ep1Restarted = await daemonClientEndpoint(state1);
        expect(ep1Restarted).not.toBeNull();
        expect(ep1Restarted!.pid).not.toBe(ep1!.pid);
        expect(ep1Restarted!.token).not.toBe(ep1!.token);
        trackedPids.add(ep1Restarted!.pid);

        // Stop both live daemons cleanly and verify zero surviving PIDs.
        for (const [dir, livePid] of [
          [state1, ep1Restarted!.pid],
          [state2, ep2!.pid],
        ] as const) {
          const stopped = await runBuiltCli(
            ["--state-dir", dir, "daemon", "stop", "--force", "--json"],
            env,
          );
          expect(stopped.code, stopped.stderr).toBe(0);
          expect(isProcessAlive(livePid)).toBe(false);
          trackedPids.delete(livePid);
        }
      } finally {
        for (const dir of [state1, state2]) {
          const live = await daemonClientEndpoint(dir).catch(() => null);
          if (live) {
            await stopDaemon(dir, live.pid).catch(() => {});
            trackedPids.delete(live.pid);
          }
        }
        for (const pid of trackedPids) {
          if (isProcessAlive(pid)) {
            try {
              process.kill(pid, "SIGTERM");
            } catch {
              // Best effort.
            }
          }
        }
        await rm(root, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    },
  );
});

describe(
  "TC-17: startInProcessManagedApp close -> logChain -> finishRun ordering",
  { tags: ["unit", "mock"] },
  () => {
    it("flushes stdout/stderr logChain before calling runHost.finishRun on child close", async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-close-order-"),
      );
      try {
        const fakeChild = Object.assign(new EventEmitter(), {
          pid: 62001,
          connected: true,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          send: vi.fn((_frame: unknown, cb?: (err: Error | null) => void) => {
            cb?.(null);
            return true;
          }),
          kill: vi.fn(() => true),
        });

        let stdoutAtFinish = "";
        const runHost: SessionRunHost = {
          prepareRun: () => Promise.reject(new Error("unused")),
          runIpc: () => Promise.resolve(null),
          finishRun: async () => {
            stdoutAtFinish = await readFile(
              join(root, "logs", "run-order", "stdout.log"),
              "utf8",
            );
            return {
              exitCode: 0,
              record: { status: "succeeded", outputCid: null } as never,
            };
          },
          cancelRun: () =>
            Promise.resolve({
              exitCode: 137,
              record: { status: "cancelled", outputCid: null } as never,
            }),
        };

        const managed = startInProcessManagedApp(
          runHost,
          {
            runId: "run-order",
            origin: "exec",
            appCid:
              "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
            entryPath: join(root, "app.cjs"),
            argv: [],
            supportedSchemas: [],
            logConfig: { enabled: true, stateDir: root, runId: "run-order" },
          },
          {
            sessionId: "s-order",
            graceMs: 200,
            onDiagnostic: () => {},
            spawnChild: () => fakeChild as unknown as ChildProcess,
          },
        );

        // Emit stdout chunk and immediately emit close (testing logChain flush before finishRun)
        fakeChild.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              version: 1,
              appCid:
                "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
              bundleCid:
                "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
              interfaces: { web: { url: "http://127.0.0.1:4123/" } },
            }) + "\n",
          ),
        );
        fakeChild.stderr.emit("data", Buffer.from("final-stderr-line\n"));
        fakeChild.exitCode = 0;
        fakeChild.emit("close", 0, null);
        managed.ready.catch(() => {});

        const exit = await managed.exited;
        expect(exit.code).toBe(0);
        expect(stdoutAtFinish).toContain("http://127.0.0.1:4123/");
        const stderrSaved = await readFile(
          join(root, "logs", "run-order", "stderr.log"),
          "utf8",
        );
        expect(stderrSaved).toContain("final-stderr-line");
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      }
    });
  },
);
