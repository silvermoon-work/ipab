import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createKernelClient, deriveKernelEndpoint } from "@ipab/host";
import { acquireWorkbenchLock, deriveL1Endpoint } from "@ipab/host";
import { L1Reconciler, parseCursor } from "@ipab/host";
import { getL1StorePath, L1Store } from "@ipab/host";
import { L1TrustMonitor, verifyLaunchGates } from "@ipab/host";
import { L1KernelWatchdog } from "@ipab/host";

const execFileAsync = promisify(execFile);
const CLI_MAIN_JS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../dist/main.js",
);

const SAMPLE_UNTRUSTED_APP_CID =
  "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";

async function createReadOnlyTrustRoot(dir: string): Promise<string> {
  const { publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as {
    kty: string;
    crv: string;
    x: string;
  };
  const filePath = path.join(dir, "root.jwk.json");
  await writeFile(
    filePath,
    JSON.stringify({ kty: "OKP", crv: "Ed25519", x: jwk.x }),
    "utf8",
  );
  await chmod(filePath, 0o400);
  return filePath;
}

describe(
  "L1 host shell integration against real ipab-kernel binary",
  { tags: ["release-e2e"] },
  () => {
    it(
      "boots L0 via watchdog, binds L1 store, reconciles snapshot+cursor, verifies untrusted block, and shuts down cleanly",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(path.join(tmpdir(), "ipab-l1-host-e2e-"));
        const stateDir = path.join(workDir, "state");
        await mkdir(stateDir, { recursive: true });
        const trustRoot = await createReadOnlyTrustRoot(workDir);
        const store = new L1Store(getL1StorePath(stateDir));
        const lock = await acquireWorkbenchLock(stateDir, {
          verifyDirectory: false,
        });

        let shutdownFencePersisted = false;
        const watchdog = new L1KernelWatchdog({
          stateDir,
          trustRoot,
          initTrust: true,
          probeIntervalMs: 500,
          callbacks: {
            onShutdownFence: () => {
              if (store.getWorkspace()) {
                store.updateWorkspaceState({ shutdownFence: true });
                shutdownFencePersisted = true;
              }
            },
          },
        });

        let reconciler: L1Reconciler | null = null;
        let trustMonitor: L1TrustMonitor | null = null;

        try {
          const l0Endpoint = deriveKernelEndpoint(stateDir);
          const l1EndpointInfo = deriveL1Endpoint(stateDir);
          expect(l1EndpointInfo.endpoint).not.toBe(l0Endpoint);
          expect(l1EndpointInfo.stateHash).toMatch(/^[0-9a-f]{32}$/);

          // 1. Watchdog starts real ipab-kernel L0
          const info = await watchdog.start();
          expect(info.deviceId).toBeTruthy();
          expect(watchdog.getStatus().state).toBe("healthy");

          // 2. Bind L1 SQLite workspace to (stateHash, deviceId, kernelBoot)
          const boot = parseCursor(info.cursor).boot;
          const bound = store.bindWorkspace({
            stateHash: l1EndpointInfo.stateHash,
            deviceId: info.deviceId,
            workbenchRunId: lock.workbenchRunId,
            kernelBoot: boot,
          });
          expect(bound.deviceChanged).toBe(false);
          expect(bound.workspace.deviceId).toBe(info.deviceId);

          // 3. Reconciler performs Snapshot + Cursor reconciliation against real L0
          const client = watchdog.getClient();
          reconciler = new L1Reconciler({
            store,
            client,
            reconcileIntervalMs: 30_000,
          });
          const snapshot = await reconciler.start();
          expect(snapshot.boot).toBe(boot);
          expect(store.getWorkspace()?.kernelBoot).toBe(boot);
          expect(store.getWorkspace()?.lastCursor).toBe(snapshot.minCursor);

          // 4. Trust dual-gate & monitor verify untrusted app is blocked against real L0 trust.evaluate
          store.upsertService({
            serviceId: "untrusted-svc",
            appCid: SAMPLE_UNTRUSTED_APP_CID,
            argvTemplate: [],
            restartPolicy: "never",
            desired: "stopped",
          });
          store.createLaunchGrant({
            ownerKind: "service",
            ownerId: "untrusted-svc",
            deviceId: info.deviceId,
            appCid: SAMPLE_UNTRUSTED_APP_CID,
            argv: [],
            contractVersion: "1",
            approvedEpoch: "0",
            approvedBarrier: "test",
          });

          const gate = await verifyLaunchGates(store, client, {
            ownerKind: "service",
            ownerId: "untrusted-svc",
            deviceId: info.deviceId,
            appCid: SAMPLE_UNTRUSTED_APP_CID,
            argv: [],
          });
          expect(gate.allowed).toBe(false);
          if (!gate.allowed) {
            expect(["untrusted", "trust_unavailable"]).toContain(gate.reason);
          }

          trustMonitor = new L1TrustMonitor({
            store,
            client,
            deviceId: info.deviceId,
            fullSweepIntervalMs: 30_000,
          });
          const scan = await trustMonitor.scanOnce();
          expect(scan.evaluatedAppCids).toContain(SAMPLE_UNTRUSTED_APP_CID);

          // 5. Orderly shutdown with shutdown fence
          await reconciler.stop();
          reconciler = null;
          await trustMonitor.stop();
          trustMonitor = null;
          await watchdog.stop();

          expect(shutdownFencePersisted).toBe(true);
          expect(store.getWorkspace()?.shutdownFence).toBe(true);
          expect(watchdog.getStatus().state).toBe("stopped");
        } finally {
          await reconciler?.stop().catch(() => {});
          await trustMonitor?.stop().catch(() => {});
          await watchdog.stop().catch(() => {});
          store.close();
          await lock.release().catch(() => {});
          await rm(workDir, {
            recursive: true,
            force: true,
            maxRetries: 8,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "exits foreground host run with code 0 on host stop, propagates L1 errors in CLI, and keeps post-stop host status read-only (ISS-009, ISS-012, ISS-016)",
      { timeout: 60_000 },
      async () => {
        const rootDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-cli-host-e2e-"),
        );
        const stateDir = path.join(rootDir, "state");

        const runCliProc = async (
          args: string[],
        ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
          try {
            const { stdout, stderr } = await execFileAsync(
              process.execPath,
              [CLI_MAIN_JS, ...args],
              { timeout: 20_000 },
            );
            return { exitCode: 0, stdout, stderr };
          } catch (err) {
            const e = err as {
              code?: number | string;
              stdout?: string;
              stderr?: string;
            };
            return {
              exitCode: typeof e.code === "number" ? e.code : 1,
              stdout: e.stdout ?? "",
              stderr: e.stderr ?? "",
            };
          }
        };

        const trustRoot = await createReadOnlyTrustRoot(rootDir);

        const hostChild = spawn(
          process.execPath,
          [
            CLI_MAIN_JS,
            "--json",
            "--state-dir",
            stateDir,
            "host",
            "run",
            "--trust-root",
            trustRoot,
            "--init-trust",
          ],
          { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
        );

        let hostStdout = "";
        let hostStderr = "";
        hostChild.stdout.on("data", (chunk: Buffer) => {
          hostStdout += chunk.toString("utf8");
        });
        hostChild.stderr.on("data", (chunk: Buffer) => {
          hostStderr += chunk.toString("utf8");
        });

        const hostExited = new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve) => {
          hostChild.once("exit", (code, signal) => {
            resolve({ code, signal });
          });
        });

        try {
          // Wait until foreground host run prints its initial JSON status line
          const readyDeadline = Date.now() + 20_000;
          while (!hostStdout.includes("\n") && Date.now() < readyDeadline) {
            if (hostChild.exitCode !== null) {
              throw new Error(
                `host run exited prematurely (${String(hostChild.exitCode)}): ${hostStderr}`,
              );
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          expect(hostStdout.trim().length).toBeGreaterThan(0);

          // 1. Live host status succeeds
          const statusLive = await runCliProc([
            "--json",
            "--state-dir",
            stateDir,
            "host",
            "status",
          ]);
          expect(statusLive.exitCode).toBe(0);
          expect(
            (JSON.parse(statusLive.stdout) as { watchdog: { state: string } })
              .watchdog.state,
          ).toBe("healthy");

          // 2. ISS-009: L1 business error propagates with real error code (not OPERATION_FAILED / lock held)
          const svcErr = await runCliProc([
            "--json",
            "--state-dir",
            stateDir,
            "service",
            "start",
            "does-not-exist",
          ]);
          expect(svcErr.exitCode).toBe(1);
          const svcErrJson = JSON.parse(svcErr.stdout) as {
            error: { code: string; message: string };
          };
          expect(svcErrJson.error.code).toBe("SERVICE_NOT_FOUND");

          // 3. ISS-012: host stop cleanly shuts down foreground host run with exit code 0
          const stopRes = await runCliProc([
            "--json",
            "--state-dir",
            stateDir,
            "host",
            "stop",
          ]);
          expect(stopRes.exitCode).toBe(0);
          expect(JSON.parse(stopRes.stdout)).toEqual({ stopping: true });

          const exitInfo = await hostExited;
          expect(exitInfo.code).toBe(0);
          expect(hostStderr).not.toContain("unsettled top-level await");

          // 4. ISS-016: post-stop host status is strictly read-only, exits 1 with HOST_NOT_RUNNING,
          // and preserves shutdownFence=true without spawning a new host
          const statusAfterStop = await runCliProc([
            "--json",
            "--state-dir",
            stateDir,
            "host",
            "status",
          ]);
          expect(statusAfterStop.exitCode).toBe(1);
          expect(
            (
              JSON.parse(statusAfterStop.stdout) as {
                error: { code: string };
              }
            ).error.code,
          ).toBe("HOST_NOT_RUNNING");

          const store = new L1Store(getL1StorePath(stateDir));
          expect(store.getWorkspace()?.shutdownFence).toBe(true);
          store.close();
        } finally {
          if (hostChild.exitCode === null && hostChild.signalCode === null) {
            hostChild.kill();
            await hostExited;
          }
          await rm(rootDir, {
            recursive: true,
            force: true,
            maxRetries: 8,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "terminates attached managed L0 with zero residual processes on host stop after L1 crash-restart (ISS-018)",
      { timeout: 60_000 },
      async () => {
        const rootDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-attach-stop-e2e-"),
        );
        const stateDir = path.join(rootDir, "state");

        const runCliProc = async (
          args: string[],
        ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
          try {
            const { stdout, stderr } = await execFileAsync(
              process.execPath,
              [CLI_MAIN_JS, ...args],
              { timeout: 20_000 },
            );
            return { exitCode: 0, stdout, stderr };
          } catch (err) {
            const e = err as {
              code?: number | string;
              stdout?: string;
              stderr?: string;
            };
            return {
              exitCode: typeof e.code === "number" ? e.code : 1,
              stdout: e.stdout ?? "",
              stderr: e.stderr ?? "",
            };
          }
        };

        const trustRoot = await createReadOnlyTrustRoot(rootDir);

        const spawnForegroundHost = () => {
          const child = spawn(
            process.execPath,
            [
              CLI_MAIN_JS,
              "--json",
              "--state-dir",
              stateDir,
              "host",
              "run",
              "--trust-root",
              trustRoot,
              "--init-trust",
            ],
            { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          const exited = new Promise<{
            code: number | null;
            signal: NodeJS.Signals | null;
          }>((resolve) => {
            child.once("exit", (code, signal) => {
              resolve({ code, signal });
            });
          });
          const waitReady = async () => {
            const deadline = Date.now() + 20_000;
            while (!stdout.includes("\n") && Date.now() < deadline) {
              if (child.exitCode !== null) {
                throw new Error(
                  `host run exited prematurely (${String(child.exitCode)}): ${stderr}`,
                );
              }
              await new Promise((r) => setTimeout(r, 50));
            }
            const firstLine = stdout.split("\n")[0]?.trim() ?? "";
            return JSON.parse(firstLine) as {
              deviceId: string;
              kernel: { cursor: string };
              watchdog: { state: string; pid: number | null };
            };
          };
          return {
            child,
            exited,
            waitReady,
            getStderr: () => stderr,
          };
        };

        const host1 = spawnForegroundHost();
        let host2: ReturnType<typeof spawnForegroundHost> | null = null;
        let l0Pid: number | null = null;

        try {
          const status1 = await host1.waitReady();
          const boot1 = parseCursor(status1.kernel.cursor).boot;
          l0Pid = status1.watchdog.pid;
          expect(l0Pid).toBeTypeOf("number");
          expect(l0Pid!).toBeGreaterThan(0);

          // 1. Kill ONLY L1 host1 PID (simulate abrupt L1 crash) -> L0 must remain alive
          if (process.platform === "win32") {
            host1.child.kill();
          } else {
            host1.child.kill("SIGKILL");
          }
          await host1.exited;
          await new Promise((r) => setTimeout(r, 300));

          const directKernel = createKernelClient(stateDir);
          const inspectedAfterCrash = await directKernel.kernel.inspect({
            signal: AbortSignal.timeout(3_000),
          });
          expect(parseCursor(inspectedAfterCrash.cursor).boot).toBe(boot1);
          expect(inspectedAfterCrash.deviceId).toBe(status1.deviceId);

          // 2. Restart L1 on same stateDir -> attaches to same L0 boot & inherits managed L0 PID
          host2 = spawnForegroundHost();
          const status2 = await host2.waitReady();
          expect(parseCursor(status2.kernel.cursor).boot).toBe(boot1);
          expect(status2.watchdog.state).toBe("healthy");
          expect(status2.watchdog.pid).toBe(l0Pid);

          // 3. Normal host stop -> L1 exits 0 AND attached L0 is terminated with unreachable endpoint
          const stopRes = await runCliProc([
            "--json",
            "--state-dir",
            stateDir,
            "host",
            "stop",
          ]);
          expect(stopRes.exitCode).toBe(0);
          expect(JSON.parse(stopRes.stdout)).toEqual({ stopping: true });

          const host2Exit = await host2.exited;
          expect(host2Exit.code).toBe(0);
          expect(host2.getStderr()).not.toContain("unsettled top-level await");

          await expect(
            directKernel.kernel.ping({ signal: AbortSignal.timeout(1_500) }),
          ).rejects.toThrow();

          // Confirm original L0 OS PID has exited
          let pidStillAlive = false;
          try {
            process.kill(l0Pid!, 0);
            pidStillAlive = true;
          } catch {
            pidStillAlive = false;
          }
          expect(pidStillAlive).toBe(false);

          const store = new L1Store(getL1StorePath(stateDir));
          try {
            const ws = store.getWorkspace();
            expect(ws?.shutdownFence).toBe(true);
            expect(ws?.kernelPid).toBeNull();
          } finally {
            store.close();
          }
        } finally {
          if (
            host1.child.exitCode === null &&
            host1.child.signalCode === null
          ) {
            host1.child.kill();
            await host1.exited;
          }
          if (
            host2 &&
            host2.child.exitCode === null &&
            host2.child.signalCode === null
          ) {
            host2.child.kill();
            await host2.exited;
          }
          if (l0Pid !== null) {
            try {
              process.kill(l0Pid, 0);
              process.kill(l0Pid);
            } catch {
              // Already exited.
            }
          }
          await rm(rootDir, {
            recursive: true,
            force: true,
            maxRetries: 8,
            retryDelay: 100,
          });
        }
      },
    );
  },
);
