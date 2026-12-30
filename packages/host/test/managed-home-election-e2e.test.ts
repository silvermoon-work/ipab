import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { L1IpcClient, managedLocations } from "@ipab/host-client";
import { describe, expect, it } from "vitest";
import {
  defaultIsProcessAlive,
  inspectWorkbenchLock,
} from "../src/l1-endpoint.js";
import { fields } from "../src/managed-home-protocol.js";
import { parseCursor } from "../src/l1-reconciler.js";

async function message(child: ChildProcess): Promise<unknown> {
  const signal = AbortSignal.timeout(35_000);
  const observation = new AbortController();
  const pending = AbortSignal.any([signal, observation.signal]);
  const finished = once(child, "exit", { signal: pending }).then(
    ([code, exitSignal]) => {
      throw new Error(
        `Managed Home fixture exited before replying (${String(code)}, ${String(exitSignal)}).`,
      );
    },
  );
  try {
    return await Promise.race([
      once(child, "message", { signal: pending }).then(
        ([value]: unknown[]) => value,
      ),
      finished,
    ]);
  } finally {
    observation.abort();
  }
}

async function stopOrphanKernel(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (
      !error ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ESRCH"
    )
      throw error;
  }
  await expect.poll(() => defaultIsProcessAlive(pid)).toBe(false);
}

describe(
  "cross-process managed Home election",
  { tags: ["release-e2e"] },
  () => {
    it.each(["close", "kill", "takeover"])(
      "preserves the shared L0 through Home exit or Host takeover (%s)",
      {
        timeout: 90_000,
      },
      async (mode) => {
        const account = await mkdtemp(path.join(tmpdir(), "ipab-election-"));
        const { defaultStateDir: stateDir, controlDir } =
          managedLocations(account);
        const children: ChildProcess[] = [];
        let orphanKernel: number | undefined;
        function launch(name: string) {
          const child = fork(
            new URL("./fixtures/managed-home-process.mjs", import.meta.url),
            [account, name],
            {
              execArgv: [],
              env: {
                ...process.env,
                HOME: path.join(account, name),
                IPAB_STATE_DIR: path.join(account, name),
              },
              stdio: ["ignore", "ignore", "inherit", "ipc"],
            },
          );
          children.push(child);
          return child;
        }
        try {
          const a = launch("a");
          const b = launch("b");
          const [first, second] = await Promise.all([message(a), message(b)]);
          expect(first).toHaveProperty("identity.homeId", "a");
          expect(second).toHaveProperty("identity.homeId", "b");
          const main = new L1IpcClient({ stateDir });
          const startupRecord = await readFile(
            path.join(controlDir, "startup.json"),
            "utf8",
          );
          const intent = fields(
            JSON.parse(startupRecord) as unknown,
            "pid",
            "launcherPid",
            "workbenchRunId",
            "stateHash",
          );
          const lock = await inspectWorkbenchLock(stateDir);
          expect(lock).toMatchObject({
            status: "live",
            metadata: {
              pid: intent.pid,
              workbenchRunId: intent.workbenchRunId,
            },
          });
          const before = await main.hostStatus();
          expect(before.watchdog).toMatchObject({ state: "healthy" });
          expect(before.watchdog.pid).toBeGreaterThan(0);
          expect(before.stateDir).toBe(await realpath(stateDir));

          const block = await main.uploadFile(
            Buffer.from("one physical upload"),
          );
          async function write(child: ChildProcess, target: string) {
            const reply = message(child);
            child.send({ operation: "write", cid: block.cid, path: target });
            await expect(reply).resolves.toMatchObject({
              inspection: { cid: block.cid },
            });
          }
          await Promise.all([write(a, "/shared"), write(b, "/shared")]);
          if (mode === "takeover") {
            if (lock.status !== "live" || !before.watchdog.pid)
              throw new Error("Missing isolated Host or kernel PID.");
            orphanKernel = before.watchdog.pid;
            process.kill(lock.metadata.pid, "SIGKILL");
            await expect
              .poll(async () => (await inspectWorkbenchLock(stateDir)).status)
              .toBe("stale");
            const c = launch("c");
            const d = launch("d");
            const [third, fourth] = await Promise.all([message(c), message(d)]);
            expect(third).toHaveProperty("identity.homeId", "c");
            expect(fourth).toHaveProperty("identity.homeId", "d");
            const after = await main.hostStatus();
            expect(after.workbenchRunId).not.toBe(before.workbenchRunId);
            expect(after.watchdog.pid).toBe(orphanKernel);
            expect(after.kernel && parseCursor(after.kernel.cursor).boot).toBe(
              before.kernel && parseCursor(before.kernel.cursor).boot,
            );
            await Promise.all([write(c, "/shared"), write(d, "/shared")]);
            return;
          }
          expect([a.pid, b.pid]).toContain(intent.launcherPid);
          const launcher = intent.launcherPid === a.pid ? a : b;
          const survivor = launcher === a ? b : a;
          const exited = once(launcher, "exit");
          if (mode === "close") launcher.send({ operation: "close" });
          else launcher.kill("SIGKILL");
          await exited;
          await write(survivor, "/still-live");
          const after = await main.hostStatus();
          expect(after.workbenchRunId).toBe(before.workbenchRunId);
          expect(after.watchdog.pid).toBe(before.watchdog.pid);
          expect(after.kernel && parseCursor(after.kernel.cursor).boot).toBe(
            before.kernel && parseCursor(before.kernel.cursor).boot,
          );
          await expect(
            readFile(path.join(controlDir, "startup.json"), "utf8"),
          ).resolves.toBe(startupRecord);
        } finally {
          for (const child of children) {
            if (child.exitCode !== null || child.signalCode !== null) continue;
            const exited = once(child, "exit", {
              signal: AbortSignal.timeout(5_000),
            });
            child.kill();
            await exited;
          }
          const lock = await inspectWorkbenchLock(stateDir);
          if (lock.status === "live") {
            const main = new L1IpcClient({ stateDir });
            await main.hostShutdown({
              expectedWorkbenchRunId: lock.metadata.workbenchRunId,
            });
            await expect
              .poll(async () => (await inspectWorkbenchLock(stateDir)).status, {
                timeout: 15_000,
              })
              .toBe("missing");
          } else if (orphanKernel !== undefined) {
            await stopOrphanKernel(orphanKernel);
          }
          await rm(account, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );
  },
);
