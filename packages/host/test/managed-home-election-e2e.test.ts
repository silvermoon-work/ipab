import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { L1IpcClient, managedLocations } from "@ipab/host-client";
import { describe, expect, it } from "vitest";
import {
  defaultIsProcessAlive,
  inspectWorkbenchLock,
} from "../src/l1-endpoint.js";
import { resolveKernelStateDir } from "../src/kernel-host.js";
import { connectHomeEndpoint } from "../src/managed-home-client.js";
import { fields, identity } from "../src/managed-home-protocol.js";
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
    it.each(["close", "kill", "takeover", "before", "after"])(
      "runs one shared L0 through election, interruption and exit (%s)",
      {
        timeout: 90_000,
      },
      async (mode) => {
        const account = await mkdtemp(
          path.join(await realpath(tmpdir()), "ipab-election-"),
        );
        const { defaultStateDir: stateDir, controlDir } =
          managedLocations(account);
        const children: ChildProcess[] = [];
        let orphanKernel: number | undefined;
        function launch(name: string, interruption = "", expected?: unknown) {
          const child = fork(
            new URL("./fixtures/managed-home-process.mjs", import.meta.url),
            [
              account,
              name,
              interruption,
              ...(expected ? [JSON.stringify(expected)] : []),
            ],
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
        async function expectSingleKernel(hostPid: number, pid: number | null) {
          expect(pid).toBeGreaterThan(0);
          const events = await readFile(
            path.join(account, "kernel-spawns.ndjson"),
            "utf8",
          );
          expect(
            events
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as unknown),
          ).toEqual([
            {
              hostPid,
              pid,
              stateDir: resolveKernelStateDir(await realpath(stateDir)),
            },
          ]);
        }
        async function expectSingleStore(cid: string) {
          const store = path.join(
            resolveKernelStateDir(await realpath(stateDir)),
            "content",
          );
          const layout = await readdir(account, { recursive: true });
          expect(
            layout.filter((entry) =>
              entry.endsWith(path.join("content", "metadata.db")),
            ),
          ).toEqual([path.relative(account, path.join(store, "metadata.db"))]);
          const copies = layout.filter(
            (entry) =>
              path.basename(entry).startsWith(`${cid}_`) &&
              entry.endsWith(".blk"),
          );
          expect(copies).toHaveLength(1);
          expect(
            copies.map((entry) =>
              path.dirname(path.dirname(path.resolve(account, entry))),
            ),
          ).toEqual([path.join(store, "blocks")]);
        }
        const intentPath = path.join(controlDir, "startup.json");
        async function startupIntent() {
          return fields(
            JSON.parse(await readFile(intentPath, "utf8")) as unknown,
            "pid",
            "launcherPid",
            "workbenchRunId",
            "stateHash",
          );
        }
        try {
          let interruptedHost: number | undefined;
          if (mode === "before" || mode === "after") {
            const interrupted = launch("interrupted", mode);
            const barrier = fields(
              await message(interrupted),
              "interruption",
              "hostPid",
            );
            expect(barrier).toMatchObject({ interruption: mode });
            if (typeof barrier.hostPid !== "number")
              throw new Error("Missing isolated Host PID at startup barrier.");
            const hostPid = barrier.hostPid;
            interruptedHost = hostPid;
            expect(await startupIntent()).toMatchObject({
              pid: hostPid,
              launcherPid: interrupted.pid,
            });
            if (mode === "before")
              expect((await inspectWorkbenchLock(stateDir)).status).toBe(
                "missing",
              );
            const exited = once(interrupted, "exit", {
              signal: AbortSignal.timeout(5_000),
            });
            interrupted.kill("SIGKILL");
            await exited;
          }
          const fault = mode === "takeover" ? "commit" : "";
          const a = launch("a", fault);
          const b = launch("b", fault);
          const [first, second] = await Promise.all([message(a), message(b)]);
          expect(first).toHaveProperty("identity.homeId", "a");
          expect(second).toHaveProperty("identity.homeId", "b");
          const main = new L1IpcClient({ stateDir });
          const startupRecord = await readFile(intentPath, "utf8");
          const intent = await startupIntent();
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
          if (lock.status !== "live")
            throw new Error("Missing live Host lock.");
          const hostPid = lock.metadata.pid;
          await expectSingleKernel(hostPid, before.watchdog.pid);
          if (mode === "before") expect(hostPid).not.toBe(interruptedHost);
          if (mode === "after") expect(hostPid).toBe(interruptedHost);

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
          await expectSingleStore(block.cid);
          if (mode === "before" || mode === "after") {
            await expectSingleKernel(hostPid, before.watchdog.pid);
            return;
          }
          if (mode === "takeover") {
            if (!before.watchdog.pid)
              throw new Error("Missing isolated kernel PID.");
            orphanKernel = before.watchdog.pid;
            const aIdentity = identity(fields(first, "identity").identity);
            const lost = message(a);
            a.send({ operation: "write", cid: block.cid, path: "/lost-ack" });
            await expect(lost).resolves.toMatchObject({
              code: "HOME_COMMIT_UNCERTAIN",
            });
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
            const adopted = await connectHomeEndpoint(after.endpoint, after);
            try {
              await expect(adopted.resume(aIdentity)).rejects.toMatchObject({
                code: "HOME_COMMIT_UNCERTAIN",
              });
            } finally {
              adopted.close();
            }
            await expectSingleKernel(hostPid, orphanKernel);
            await expectSingleStore(block.cid);
            await main.hostShutdown({
              expectedWorkbenchRunId: after.workbenchRunId,
            });
            await expect
              .poll(async () => (await inspectWorkbenchLock(stateDir)).status, {
                timeout: 15_000,
              })
              .toBe("missing");
            await expect
              .poll(() => defaultIsProcessAlive(orphanKernel!))
              .toBe(false);
            orphanKernel = undefined;
            const restored = launch("a", "", aIdentity);
            await expect(message(restored)).resolves.toEqual({
              identity: aIdentity,
            });
            const rebooted = await main.hostStatus();
            expect(
              rebooted.kernel && parseCursor(rebooted.kernel.cursor).boot,
            ).not.toBe(after.kernel && parseCursor(after.kernel.cursor).boot);
            const inspection = message(restored);
            restored.send({ operation: "inspect", path: "/lost-ack" });
            await expect(inspection).resolves.toMatchObject({
              inspection: { cid: block.cid },
            });
            await write(restored, "/new-boot");
            await expectSingleStore(block.cid);
            return;
          }
          expect([a.pid, b.pid]).toContain(intent.launcherPid);
          const launcher = intent.launcherPid === a.pid ? a : b;
          const survivor = launcher === a ? b : a;
          const exited = once(launcher, "exit");
          if (mode === "close") launcher.send({ operation: "close" });
          else launcher.kill("SIGKILL");
          await exited;
          if (mode === "kill") {
            const previous = identity(
              fields(launcher === a ? first : second, "identity").identity,
            );
            const successor = launch(previous.homeId, "", previous);
            await expect(message(successor)).resolves.toEqual({
              identity: previous,
            });
            await write(successor, "/same-key-after-eof");
            const successorExited = once(successor, "exit", {
              signal: AbortSignal.timeout(5_000),
            });
            successor.send({ operation: "close" });
            await successorExited;
          }
          await write(survivor, "/still-live");
          const after = await main.hostStatus();
          expect(after.workbenchRunId).toBe(before.workbenchRunId);
          expect(after.watchdog.pid).toBe(before.watchdog.pid);
          expect(after.kernel && parseCursor(after.kernel.cursor).boot).toBe(
            before.kernel && parseCursor(before.kernel.cursor).boot,
          );
          await expect(readFile(intentPath, "utf8")).resolves.toBe(
            startupRecord,
          );
          const survivorExited = once(survivor, "exit", {
            signal: AbortSignal.timeout(5_000),
          });
          survivor.send({ operation: "close" });
          await survivorExited;
          await expect(main.hostStatus()).resolves.toMatchObject({
            workbenchRunId: before.workbenchRunId,
            watchdog: { pid: before.watchdog.pid },
          });
          await expectSingleKernel(hostPid, before.watchdog.pid);
          await expectSingleStore(block.cid);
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
