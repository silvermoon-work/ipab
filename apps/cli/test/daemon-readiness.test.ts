import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DAEMON_LAUNCH_LOCK_ATTEMPTS,
  DAEMON_READINESS_TIMEOUT_MS,
  ensureDaemon,
  waitForDaemonReadiness,
  type DaemonClientEndpointInfo,
  type DaemonProbeOutcome,
} from "../src/daemon.js";
import { DaemonClient } from "../src/daemon-client.js";
import { HostError } from "../src/host-error.js";
import type * as Identity from "../src/identity.js";

vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof Identity>();
  return {
    ...identity,
    secureNew: identity.protectedPath,
    verifyAccountOnlyPaths: () => Promise.resolve(),
  };
});

// Synthetic PID above OS pid_max and odd on Windows so cleanup mocks never touch a real OS PID.
const SYNTHETIC_PID = 999_999_997;

function makeEndpoint(
  stateDir: string,
  port = 43210,
  pid = SYNTHETIC_PID,
): DaemonClientEndpointInfo {
  return {
    pid,
    port,
    url: `http://127.0.0.1:${String(port)}/`,
    stateDir,
    token: "a".repeat(64),
  };
}

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function makeFakeChild(pid = SYNTHETIC_PID) {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    unref: vi.fn(),
    kill: vi.fn(() => true),
  });
}

describe(
  "BUG-007: cold-start coordination and monotonic readiness",
  { tags: ["mock"] },
  () => {
    let stateDir: string;

    beforeEach(async () => {
      stateDir = resolve(".test-work", `daemon-readiness-${randomUUID()}`);
      await mkdir(stateDir, { recursive: true });
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await rm(stateDir, { recursive: true, force: true });
    });

    it("coalesces concurrent cold config/list requests into one start/probe sequence and one diagnostic", async () => {
      const endpoint = makeEndpoint(stateDir, 44101);
      const launchGate = deferred<void>();
      let started = false;
      const diagnostics: string[] = [];

      const probeEndpoint = vi.fn(() =>
        Promise.resolve(started ? endpoint : null),
      );
      const ensureDaemonMock = vi.fn(
        async (
          _dir: string,
          _env: NodeJS.ProcessEnv,
          onDiag?: (text: string) => void,
        ) => {
          await launchGate.promise;
          started = true;
          onDiag?.("IPAB daemon is running in the background. Log: /tmp/d.log");
        },
      );
      const fetcher = vi.fn((url: string | URL) => {
        const href = String(url);
        if (href.includes("/v1/host/config")) {
          return Promise.resolve(
            new Response(JSON.stringify({ items: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (href.includes("/v1/swarms")) {
          return Promise.resolve(
            new Response(JSON.stringify({ swarms: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response("{}", { status: 200 }));
      }) as unknown as typeof fetch;

      const client = new DaemonClient({
        stateDir,
        probeEndpoint,
        ensureDaemon: ensureDaemonMock,
        fetch: fetcher,
        onDiagnostic: (text) => diagnostics.push(text),
      });

      const reqA = client.host.getConfig();
      const reqB = client.swarms.list();
      launchGate.resolve();
      const [cfg, swarms] = await Promise.all([reqA, reqB]);

      expect(cfg).toEqual({ items: [] });
      expect(swarms).toEqual({ swarms: [] });
      expect(ensureDaemonMock).toHaveBeenCalledTimes(1);
      expect(probeEndpoint).toHaveBeenCalledTimes(2);
      expect(diagnostics).toEqual([
        "IPAB daemon is running in the background. Log: /tmp/d.log",
      ]);

      // Subsequent request uses cached endpoint with zero extra probes/starts.
      await client.swarms.list();
      expect(probeEndpoint).toHaveBeenCalledTimes(2);
      expect(ensureDaemonMock).toHaveBeenCalledTimes(1);
    });

    it("rejects both concurrent callers on first failure with no second launch, then allows a later independent retry", async () => {
      const endpoint = makeEndpoint(stateDir, 44102);
      const launchGate = deferred<void>();
      let attempt = 0;
      const diagnostics: string[] = [];

      const probeEndpoint = vi.fn(() =>
        Promise.resolve(attempt >= 2 ? endpoint : null),
      );
      const ensureDaemonMock = vi.fn(
        async (
          _dir: string,
          _env: NodeJS.ProcessEnv,
          onDiag?: (text: string) => void,
        ) => {
          attempt += 1;
          if (attempt === 1) {
            await launchGate.promise;
            throw new HostError(
              "Could not start background IPAB daemon. Timed out waiting for daemon readiness.",
            );
          }
          onDiag?.("IPAB daemon is running in the background.");
        },
      );

      const client = new DaemonClient({
        stateDir,
        probeEndpoint,
        ensureDaemon: ensureDaemonMock,
        onDiagnostic: (text) => diagnostics.push(text),
      });

      const p1 = client.resolveEndpoint();
      const p2 = client.resolveEndpoint();
      launchGate.resolve();
      const [r1, r2] = await Promise.allSettled([p1, p2]);

      expect(r1.status).toBe("rejected");
      expect(r2.status).toBe("rejected");
      expect(ensureDaemonMock).toHaveBeenCalledTimes(1);
      expect(diagnostics).toEqual([]);

      // Later independent call retries cleanly and succeeds.
      const resolved = await client.resolveEndpoint();
      expect(resolved).toEqual(endpoint);
      expect(ensureDaemonMock).toHaveBeenCalledTimes(2);
      expect(diagnostics).toHaveLength(1);
    });

    it("prevents an obsolete in-flight resolution from repopulating cache after invalidateEndpoint()", async () => {
      const oldEndpoint = makeEndpoint(stateDir, 44103, SYNTHETIC_PID);
      const newEndpoint = makeEndpoint(stateDir, 44104, SYNTHETIC_PID + 2);
      const firstProbe = deferred<DaemonClientEndpointInfo | null>();
      let probeCalls = 0;

      const probeEndpoint = vi.fn(() => {
        probeCalls += 1;
        if (probeCalls === 1) return firstProbe.promise;
        return Promise.resolve(newEndpoint);
      });

      const client = new DaemonClient({
        stateDir,
        probeEndpoint,
        ensureDaemon: vi.fn(() => Promise.resolve()),
      });

      const inFlight = client.resolveEndpoint();
      // Invalidate while first resolution is still pending.
      client.invalidateEndpoint();
      const fresh = await client.resolveEndpoint();
      expect(fresh).toEqual(newEndpoint);

      // Now complete the stale first resolution; cache must remain on newEndpoint.
      firstProbe.resolve(oldEndpoint);
      await expect(inFlight).resolves.toEqual(oldEndpoint);
      await expect(client.resolveEndpoint()).resolves.toEqual(newEndpoint);
    });

    it("respects autoStart: false and isolates resolution across distinct DaemonClient instances", async () => {
      const ensureA = vi.fn(() => Promise.resolve());
      const clientNoStart = new DaemonClient({
        stateDir,
        autoStart: false,
        probeEndpoint: vi.fn(() => Promise.resolve(null)),
        ensureDaemon: ensureA,
      });
      await expect(clientNoStart.resolveEndpoint()).rejects.toMatchObject({
        code: "DAEMON_UNAVAILABLE",
      });
      expect(ensureA).not.toHaveBeenCalled();

      const epA = makeEndpoint(stateDir, 44105);
      const epB = makeEndpoint(stateDir, 44106);
      const probeA = vi.fn(() => Promise.resolve(epA));
      const probeB = vi.fn(() => Promise.resolve(epB));
      const clientA = new DaemonClient({ stateDir, probeEndpoint: probeA });
      const clientB = new DaemonClient({ stateDir, probeEndpoint: probeB });

      const [resA, resB] = await Promise.all([
        clientA.resolveEndpoint(),
        clientB.resolveEndpoint(),
      ]);
      expect(resA.port).toBe(44105);
      expect(resB.port).toBe(44106);
      expect(probeA).toHaveBeenCalledTimes(1);
      expect(probeB).toHaveBeenCalledTimes(1);
    });

    it("succeeds on delayed readiness beyond 15s and on the exact 30s deadline tick", async () => {
      // 1. Delayed readiness at 18,500ms (past old 15s ceiling, within new 30s ceiling).
      let nowMs = 1_000;
      const endpoint = makeEndpoint(stateDir, 44110);
      const resDelayed = await waitForDaemonReadiness({
        timeoutMs: DAEMON_READINESS_TIMEOUT_MS,
        pollIntervalMs: 100,
        now: () => nowMs,
        sleep: (ms) => {
          nowMs += ms;
          return Promise.resolve();
        },
        probe: () =>
          Promise.resolve<DaemonProbeOutcome>(
            nowMs - 1_000 >= 18_500
              ? { endpoint }
              : { endpoint: null, category: "endpoint_missing" },
          ),
      });
      expect(resDelayed.endpoint).toEqual(endpoint);
      expect(resDelayed.elapsedMs).toBe(18_500);

      // 2. Last-tick readiness at exactly 30,000ms (final authenticated probe at deadline).
      let tickNow = 0;
      let probesAtDeadline = 0;
      const resLastTick = await waitForDaemonReadiness({
        timeoutMs: DAEMON_READINESS_TIMEOUT_MS,
        pollIntervalMs: 100,
        now: () => tickNow,
        sleep: (ms) => {
          tickNow += ms;
          return Promise.resolve();
        },
        probe: () => {
          if (tickNow === DAEMON_READINESS_TIMEOUT_MS) {
            probesAtDeadline += 1;
            return Promise.resolve<DaemonProbeOutcome>({ endpoint });
          }
          return Promise.resolve<DaemonProbeOutcome>({
            endpoint: null,
            category: "health_unreachable",
          });
        },
      });
      expect(resLastTick.endpoint).toEqual(endpoint);
      expect(resLastTick.elapsedMs).toBe(DAEMON_READINESS_TIMEOUT_MS);
      expect(probesAtDeadline).toBe(1);
    });

    it("fails fast on version mismatch, invalid protected state, child exit, and spawn error", async () => {
      // Version mismatch fails immediately on first probe.
      const sleepSpy = vi.fn(() => Promise.resolve());
      await expect(
        waitForDaemonReadiness({
          now: () => 0,
          sleep: sleepSpy,
          probe: () =>
            Promise.reject(
              new HostError(
                "An older IPAB daemon is running.",
                1,
                "DAEMON_VERSION_MISMATCH",
                "daemon",
              ),
            ),
        }),
      ).rejects.toMatchObject({ code: "DAEMON_VERSION_MISMATCH" });
      expect(sleepSpy).not.toHaveBeenCalled();

      // Invalid protected state fails fast in ensureDaemon without launching.
      const spawnChild = vi.fn();
      await expect(
        ensureDaemon(stateDir, {}, undefined, {
          probe: () =>
            Promise.reject(
              new HostError(
                "Invalid daemon endpoint; inspect before retrying.",
              ),
            ),
          spawnChild: spawnChild as unknown as typeof spawn,
        }),
      ).rejects.toThrow("Invalid daemon endpoint");
      expect(spawnChild).not.toHaveBeenCalled();

      // Spawn error fails fast (at tick 1, not 30s), redacts secret, and cleans up child.
      const errChild = makeFakeChild(SYNTHETIC_PID);
      const killTree = vi.fn(() =>
        Promise.resolve({
          killed: true,
          method: "pid" as const,
        }),
      );
      let clock = 0;
      await expect(
        ensureDaemon(stateDir, {}, undefined, {
          platform: "linux",
          now: () => clock,
          sleep: (ms) => {
            clock += ms;
            if (clock === 100) {
              errChild.emit(
                "error",
                new Error(
                  "spawn failed Authorization: Bearer super-secret-tok-12345",
                ),
              );
            }
            return Promise.resolve();
          },
          probe: () =>
            Promise.resolve({ endpoint: null, category: "endpoint_missing" }),
          spawnChild: (() =>
            errChild as unknown as ChildProcess) as unknown as typeof spawn,
          isAlive: () => false,
          killProcessTree: killTree,
        }),
      ).rejects.toThrow(/Bearer \[REDACTED\].*branch=spawn.*elapsedMs=100/);
      expect(clock).toBe(100);
      expect(errChild.kill).toHaveBeenCalledOnce();

      // Spawn child exit fails fast at tick 1.
      const exitChild = makeFakeChild(SYNTHETIC_PID);
      let exitClock = 0;
      await expect(
        ensureDaemon(stateDir, {}, undefined, {
          platform: "linux",
          now: () => exitClock,
          sleep: (ms) => {
            exitClock += ms;
            if (exitClock === 100) {
              exitChild.emit("exit", 42);
            }
            return Promise.resolve();
          },
          probe: () =>
            Promise.resolve({ endpoint: null, category: "endpoint_missing" }),
          spawnChild: (() =>
            exitChild as unknown as ChildProcess) as unknown as typeof spawn,
          isAlive: () => false,
          killProcessTree: killTree,
        }),
      ).rejects.toThrow(
        /Daemon exited before readiness \(exit 42\).*branch=spawn.*elapsedMs=100/,
      );
      expect(exitClock).toBe(100);
    });

    it("covers both spawn and windows-wmi launch branches for delayed success, permanent timeout, auth/identity probe categories, cleanup, and log redaction", async () => {
      expect(DAEMON_LAUNCH_LOCK_ATTEMPTS).toBeGreaterThanOrEqual(600);

      // 1. windows-wmi branch succeeds after 18s (beyond old 15s timeout).
      let wmiNow = 0;
      const wmiEndpoint = makeEndpoint(stateDir, 44120, SYNTHETIC_PID);
      const wmiDiag: string[] = [];
      await ensureDaemon(stateDir, {}, (text) => wmiDiag.push(text), {
        platform: "win32",
        now: () => wmiNow,
        sleep: (ms) => {
          wmiNow += ms;
          return Promise.resolve();
        },
        probe: () =>
          Promise.resolve<DaemonProbeOutcome>(
            wmiNow >= 18_000
              ? { endpoint: wmiEndpoint }
              : { endpoint: null, category: "health_identity_mismatch" },
          ),
        launchWindowsDetached: () => SYNTHETIC_PID,
        isAlive: () => true,
      });
      expect(wmiDiag).toHaveLength(1);
      expect(wmiDiag[0]).toContain("IPAB daemon is running in the background");

      // 2. windows-wmi branch permanently unauthorized -> times out at 30s, kills exact PID, records redacted diagnostic.
      const logfile = join(stateDir, "swarm-daemon", "daemon.log");
      await writeFile(
        logfile,
        "http://127.0.0.1:44120/?token=secret-query-token-9999\n",
        "utf8",
      );
      let failNow = 0;
      const killTreeWmi = vi.fn(() =>
        Promise.resolve({
          killed: true,
          method: "taskkill" as const,
        }),
      );
      let wmiError = "";
      try {
        await ensureDaemon(stateDir, {}, undefined, {
          platform: "win32",
          now: () => failNow,
          sleep: (ms) => {
            failNow += ms;
            return Promise.resolve();
          },
          probe: () =>
            Promise.resolve<DaemonProbeOutcome>({
              endpoint: null,
              category: "health_unauthorized",
              statusCode: 403,
            }),
          launchWindowsDetached: () => SYNTHETIC_PID,
          isAlive: () => true,
          killProcessTree: killTreeWmi,
        });
      } catch (cause) {
        wmiError = cause instanceof Error ? cause.message : String(cause);
      }
      expect(wmiError).toContain("Timed out waiting for daemon readiness.");
      expect(wmiError).toContain("branch=windows-wmi");
      expect(wmiError).toContain(`pid=${String(SYNTHETIC_PID)}`);
      expect(wmiError).toContain("elapsedMs=30000");
      expect(wmiError).toContain("lastProbe=health_unauthorized(403)");
      expect(wmiError).not.toContain("secret-query-token-9999");
      expect(wmiError).toContain("[REDACTED]");
      expect(killTreeWmi).toHaveBeenCalledWith(SYNTHETIC_PID);

      const savedLog = await readFile(logfile, "utf8");
      expect(savedLog).toContain("[daemon-launch] failed branch=windows-wmi");
      expect(savedLog).toContain("lastProbe=health_unauthorized(403)");

      // 3. windows-wmi branch child exits early -> fails fast without waiting 30s or killing dead PID.
      const killDead = vi.fn(() =>
        Promise.resolve({
          killed: true,
          method: "pid" as const,
        }),
      );
      let exitNow = 0;
      await expect(
        ensureDaemon(stateDir, {}, undefined, {
          platform: "win32",
          now: () => exitNow,
          sleep: (ms) => {
            exitNow += ms;
            return Promise.resolve();
          },
          probe: () =>
            Promise.resolve<DaemonProbeOutcome>({
              endpoint: null,
              category: "health_identity_mismatch",
            }),
          launchWindowsDetached: () => SYNTHETIC_PID,
          isAlive: () => false,
          killProcessTree: killDead,
        }),
      ).rejects.toThrow(
        /Daemon exited before readiness.*branch=windows-wmi.*lastProbe=health_identity_mismatch/,
      );
      expect(exitNow).toBe(0);
      expect(killDead).not.toHaveBeenCalled();

      // 4. spawn branch permanent timeout -> kills owned child tree and reports elapsed + category.
      const spawnChild = makeFakeChild(SYNTHETIC_PID);
      const killSpawn = vi.fn(() =>
        Promise.resolve({
          killed: true,
          method: "pid" as const,
        }),
      );
      let spawnNow = 0;
      await expect(
        ensureDaemon(stateDir, {}, undefined, {
          platform: "linux",
          now: () => spawnNow,
          sleep: (ms) => {
            spawnNow += ms;
            return Promise.resolve();
          },
          probe: () =>
            Promise.resolve<DaemonProbeOutcome>({
              endpoint: null,
              category: "health_unreachable",
            }),
          spawnChild: (() =>
            spawnChild as unknown as ChildProcess) as unknown as typeof spawn,
          isAlive: () => true,
          killProcessTree: killSpawn,
        }),
      ).rejects.toThrow(
        /Timed out waiting for daemon readiness.*branch=spawn.*elapsedMs=30000.*lastProbe=health_unreachable/,
      );
      expect(killSpawn).toHaveBeenCalledWith(SYNTHETIC_PID, spawnChild);
    });

    it("BUG-036: WMI PID suppresses spawn fallback, while undefined selects one hidden detached unref'd fallback with no inherited handles", async () => {
      // 1. When WMI returns a PID, fallback spawnChild must NEVER be invoked even if readiness times out.
      let wmiNow = 0;
      const fallbackSpy = vi.fn();
      const killWmi = vi.fn(() =>
        Promise.resolve({ killed: true, method: "taskkill" as const }),
      );
      await expect(
        ensureDaemon(stateDir, {}, undefined, {
          platform: "win32",
          now: () => wmiNow,
          sleep: (ms) => {
            wmiNow += ms;
            return Promise.resolve();
          },
          probe: () =>
            Promise.resolve<DaemonProbeOutcome>({
              endpoint: null,
              category: "endpoint_missing",
            }),
          launchWindowsDetached: () => SYNTHETIC_PID,
          spawnChild: fallbackSpy as unknown as typeof spawn,
          isAlive: () => true,
          killProcessTree: killWmi,
        }),
      ).rejects.toThrow(
        /Timed out waiting for daemon readiness.*branch=windows-wmi/,
      );
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(killWmi).toHaveBeenCalledWith(SYNTHETIC_PID);

      // 2. When WMI returns undefined, ensureDaemon falls back to exactly one hidden detached unref'd spawn with stdio:"ignore".
      let fbNow = 0;
      const fbChild = makeFakeChild(SYNTHETIC_PID);
      const killFb = vi.fn(() =>
        Promise.resolve({ killed: true, method: "taskkill" as const }),
      );
      const spawnCalls: Array<{
        cmd: string;
        args: readonly string[];
        opts: Record<string, unknown>;
      }> = [];
      await expect(
        ensureDaemon(stateDir, { CUSTOM_VAR: "ok" }, undefined, {
          platform: "win32",
          now: () => fbNow,
          sleep: (ms) => {
            fbNow += ms;
            return Promise.resolve();
          },
          probe: () =>
            Promise.resolve<DaemonProbeOutcome>({
              endpoint: null,
              category: "health_unreachable",
            }),
          launchWindowsDetached: () => undefined,
          spawnChild: ((
            cmd: string,
            args: readonly string[],
            opts: Record<string, unknown>,
          ) => {
            spawnCalls.push({ cmd, args, opts });
            return fbChild as unknown as ChildProcess;
          }) as unknown as typeof spawn,
          isAlive: () => true,
          killProcessTree: killFb,
        }),
      ).rejects.toThrow(/Timed out waiting for daemon readiness.*branch=spawn/);
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0]?.opts).toMatchObject({
        detached: true,
        windowsHide: true,
        shell: false,
        stdio: "ignore",
      });
      expect(
        (spawnCalls[0]?.opts.env as Record<string, string | undefined>)
          .IPAB_DAEMON_LOG_FILE,
      ).toContain("daemon.log");
      expect(fbChild.unref).toHaveBeenCalledOnce();
      expect(killFb).toHaveBeenCalledWith(SYNTHETIC_PID, fbChild);
    });
  },
);
