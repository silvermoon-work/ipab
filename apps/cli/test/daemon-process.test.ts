import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { daemonResponsive, ensureDaemon } from "../src/daemon.js";
import {
  startInProcessManagedApp,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { readPrivate } from "../src/swarm-files.js";
import { State } from "../src/state.js";
import { nodeError } from "../src/authoring.js";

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
      const state = new State(stateDir, [], env);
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
