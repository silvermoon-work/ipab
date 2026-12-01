import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { daemonResponsive } from "../src/daemon.js";
import { ensureDaemon } from "../dist/daemon.js";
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
