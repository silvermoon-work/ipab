import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  executeScenarioLifecycle,
  ScenarioExecutionError,
} from "../../scenarios/harness/diagnostics.mjs";
import {
  bindPhaseContext,
  buildIsolatedEnv,
  createScenarioEnvironment,
  createTempRootTracker,
  execIpab,
  runTrackedScenarioCleanup,
} from "../../scenarios/harness/env-isolation.mjs";
import {
  CleanupError,
  createProcessOwnership,
  isPidAlive,
} from "../../scenarios/harness/process-ownership.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const TEST_WORK_BASE = path.join(REPO_ROOT, ".test-work", "harness-unit");

async function makeTempRoot(prefix) {
  await mkdir(TEST_WORK_BASE, { recursive: true });
  return mkdtemp(path.join(TEST_WORK_BASE, prefix));
}

function makeHostNotRunningExecFn() {
  return async (args) => ({
    args: [...args],
    exitCode: 1,
    signal: null,
    stdout: JSON.stringify({
      error: {
        code: "HOST_NOT_RUNNING",
        message: "L1 host is not running.",
      },
    }),
    stderr: "",
    timedOut: false,
    durationMs: 1,
  });
}

test("counterexample 7: business error still executes independent cleanup and kills tracked child + removes temp dir", async () => {
  const rootDir = await makeTempRoot("ce7-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  let spawnedPid = null;
  let cleanupCalled = false;

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
    stopHostFn: async () => {},
  });

  await assert.rejects(
    () =>
      executeScenarioLifecycle({
        scenarioId: "ce7-business-throw",
        budgets: { prepare: 5_000, run: 5_000, verify: 5_000, cleanup: 5_000 },
        prepare: async () => ({ rootDir, stateDir, ownership }),
        run: async (ctx) => {
          const sleeper = spawn(process.execPath, [
            "-e",
            "setInterval(() => {}, 1000);",
          ]);
          spawnedPid = sleeper.pid ?? null;
          ctx.ownership.trackChild(sleeper, "sleeper");
          assert.ok(spawnedPid !== null && isPidAlive(spawnedPid));
          throw new Error("simulated-business-failure");
        },
        observe: async () => {
          throw new Error("observe should not run after run failure");
        },
        invariants: () => {
          throw new Error("invariants should not run after run failure");
        },
        cleanup: async (ctx) => {
          cleanupCalled = true;
          return ctx.ownership.cleanup({ timeoutMs: 5_000 });
        },
      }),
    (err) => {
      assert.ok(err instanceof ScenarioExecutionError);
      assert.equal(err.report.failedPhase, "run");
      assert.equal(err.report.classification, "business_failure");
      assert.match(
        String(err.report.businessError),
        /simulated-business-failure/,
      );
      assert.equal(err.report.cleanupError, null);
      assert.equal(err.report.cleanupResult?.ok, true);
      return true;
    },
  );

  assert.equal(cleanupCalled, true, "cleanup must run even when run throws");
  assert.ok(spawnedPid !== null);
  assert.equal(
    isPidAlive(spawnedPid),
    false,
    "tracked child process must be terminated during cleanup",
  );
  await assert.rejects(() => access(rootDir), /ENOENT/);
});

test("counterexample 7 (timeout): run timeout still triggers independent cleanup budget", async () => {
  const rootDir = await makeTempRoot("ce7-timeout-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  let cleanupCalled = false;
  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
    stopHostFn: async () => {},
  });

  await assert.rejects(
    () =>
      executeScenarioLifecycle({
        scenarioId: "ce7-run-timeout",
        budgets: { prepare: 5_000, run: 80, verify: 5_000, cleanup: 5_000 },
        prepare: async () => ({ rootDir, stateDir, ownership }),
        run: async () => {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        },
        observe: async () => ({}),
        invariants: () => {},
        cleanup: async (ctx) => {
          cleanupCalled = true;
          return ctx.ownership.cleanup({ timeoutMs: 5_000 });
        },
      }),
    (err) => {
      assert.ok(err instanceof ScenarioExecutionError);
      assert.equal(err.report.failedPhase, "run");
      assert.equal(err.report.classification, "timeout");
      assert.equal(err.report.cleanupError, null);
      return true;
    },
  );

  assert.equal(cleanupCalled, true);
  await assert.rejects(() => access(rootDir), /ENOENT/);
});

test("counterexample 8: business assertions pass but cleanup fails => overall scenario FAILS", async () => {
  const rootDir = await makeTempRoot("ce8-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
    stopHostFn: async () => {},
    // Simulate a failed directory removal (directory still exists on disk)
    removeRootFn: async () => {
      throw new Error("EBUSY: simulated locked temp directory");
    },
  });

  try {
    await assert.rejects(
      () =>
        executeScenarioLifecycle({
          scenarioId: "ce8-cleanup-fail",
          budgets: {
            prepare: 5_000,
            run: 5_000,
            verify: 5_000,
            cleanup: 5_000,
          },
          prepare: async () => ({ rootDir, stateDir, ownership }),
          run: async () => {},
          observe: async () => ({ ok: true }),
          invariants: (obs) => {
            assert.equal(obs.ok, true);
          },
          cleanup: async (ctx) => ctx.ownership.cleanup({ timeoutMs: 5_000 }),
        }),
      (err) => {
        assert.ok(err instanceof ScenarioExecutionError);
        assert.equal(err.report.failedPhase, "cleanup");
        assert.equal(err.report.classification, "cleanup_failure");
        assert.equal(err.report.businessError, null);
        assert.match(
          String(err.report.cleanupError),
          /EBUSY: simulated locked temp directory/,
        );
        return true;
      },
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("counterexample 7+8 combined: cleanup failure does NOT swallow original business error", async () => {
  const rootDir = await makeTempRoot("ce78-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
    stopHostFn: async () => {},
    removeRootFn: async () => {
      throw new Error("simulated-cleanup-failure");
    },
  });

  try {
    await assert.rejects(
      () =>
        executeScenarioLifecycle({
          scenarioId: "ce78-both-fail",
          budgets: {
            prepare: 5_000,
            run: 5_000,
            verify: 5_000,
            cleanup: 5_000,
          },
          prepare: async () => ({ rootDir, stateDir, ownership }),
          run: async () => {
            throw new Error("original-business-assertion-error");
          },
          observe: async () => ({}),
          invariants: () => {},
          cleanup: async (ctx) => ctx.ownership.cleanup({ timeoutMs: 5_000 }),
        }),
      (err) => {
        assert.ok(err instanceof ScenarioExecutionError);
        assert.equal(err.report.failedPhase, "run");
        assert.match(
          String(err.report.businessError),
          /original-business-assertion-error/,
        );
        assert.match(
          String(err.report.cleanupError),
          /simulated-cleanup-failure/,
        );
        return true;
      },
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("blocking 2: host status and host stop timeouts must fail cleanup with ok=false and non-empty errors", async () => {
  const rootDir = await makeTempRoot("b2-timeout-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: async (args) => ({
      args: [...args],
      exitCode: -1,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      timedOut: true,
      durationMs: 3_000,
    }),
  });

  try {
    await assert.rejects(
      () => ownership.cleanup({ timeoutMs: 2_000 }),
      (err) => {
        assert.ok(err instanceof CleanupError);
        assert.equal(err.details.ok, false);
        assert.ok(err.details.errors.length >= 2);
        assert.ok(
          err.details.errors.some((msg) => /host status timed out/i.test(msg)),
          `Expected host status timeout error, got: ${JSON.stringify(err.details.errors)}`,
        );
        assert.ok(
          err.details.errors.some((msg) => /host stop timed out/i.test(msg)),
          `Expected host stop timeout error, got: ${JSON.stringify(err.details.errors)}`,
        );
        return true;
      },
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("blocking 2: discovers and terminates detached kernel_pid from l1-host.sqlite even when host is dead", async () => {
  const rootDir = await makeTempRoot("b2-sqlite-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const detachedKernel = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000);"],
    { detached: true, stdio: "ignore" },
  );
  detachedKernel.unref();
  const kernelPid = detachedKernel.pid;
  assert.ok(typeof kernelPid === "number" && isPidAlive(kernelPid));

  // Persist workspace.kernel_pid in l1-host.sqlite without registering it via trackChild/trackPid
  const dbPath = path.join(stateDir, "l1-host.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE workspace (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        kernel_pid INTEGER
      );
    `);
    db.prepare("INSERT INTO workspace (id, kernel_pid) VALUES (1, ?)").run(
      kernelPid,
    );
  } finally {
    db.close();
  }

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
  });

  try {
    const result = await ownership.cleanup({ timeoutMs: 5_000 });
    assert.equal(result.ok, true);
    assert.equal(result.residualPids.length, 0);
    assert.ok(
      result.stoppedPids.includes(kernelPid) ||
        result.killedPids.includes(kernelPid),
      `Expected sqlite kernel_pid ${String(kernelPid)} to be terminated, got: ${JSON.stringify(result)}`,
    );
    assert.equal(isPidAlive(kernelPid), false);
    await assert.rejects(() => access(rootDir), /ENOENT/);
  } finally {
    if (isPidAlive(kernelPid)) {
      try {
        process.kill(kernelPid, "SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    }
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("blocking 3: run timeout aborts in-flight execIpab, rejects new spawns after abort, and waits before cleanup", async () => {
  const rootDir = await makeTempRoot("b3-abort-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const fakeCliPath = path.join(rootDir, "fake-cli.mjs");
  await writeFile(fakeCliPath, "setInterval(() => {}, 1000);\n", "utf8");

  let inFlightPid = null;
  let postAbortSpawnRejected = false;
  let spawnedCount = 0;
  let inFlightAliveWhenCleanupStarted = null;

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
  });

  await assert.rejects(
    () =>
      executeScenarioLifecycle({
        scenarioId: "b3-abort-propagation",
        budgets: { prepare: 5_000, run: 120, verify: 5_000, cleanup: 5_000 },
        prepare: async () => ({ rootDir, stateDir, ownership }),
        run: async (_ctx, { signal }) => {
          try {
            await execIpab([], {
              cwd: rootDir,
              cliBinPath: fakeCliPath,
              signal,
              trackChild: (child) => {
                spawnedCount += 1;
                inFlightPid = child.pid ?? null;
                ownership.trackChild(child, "fake-cli");
              },
            });
          } catch {
            // Expected abort error on timeout; verify a late follow-up execIpab is rejected without spawning.
            try {
              await execIpab([], {
                cwd: rootDir,
                cliBinPath: fakeCliPath,
                signal,
                trackChild: () => {
                  spawnedCount += 1;
                },
              });
            } catch {
              postAbortSpawnRejected = true;
            }
          }
        },
        observe: async () => ({}),
        invariants: () => {},
        cleanup: async (ctx) => {
          inFlightAliveWhenCleanupStarted =
            inFlightPid !== null ? isPidAlive(inFlightPid) : null;
          return ctx.ownership.cleanup({ timeoutMs: 5_000 });
        },
      }),
    (err) => {
      assert.ok(err instanceof ScenarioExecutionError);
      assert.equal(err.report.failedPhase, "run");
      assert.equal(err.report.classification, "timeout");
      assert.equal(err.report.cleanupError, null);
      return true;
    },
  );

  assert.equal(
    spawnedCount,
    1,
    "No new child process may be spawned after abort",
  );
  assert.equal(postAbortSpawnRejected, true);
  assert.equal(
    inFlightAliveWhenCleanupStarted,
    false,
    "In-flight child must exit before cleanup begins",
  );
  assert.ok(inFlightPid !== null && !isPidAlive(inFlightPid));
  await assert.rejects(() => access(rootDir), /ENOENT/);
});

test("blocking 3: prepare failure after temp root creation still cleans up created directory", async () => {
  let createdRootDir = null;
  let cleanupCalled = false;

  await assert.rejects(
    () =>
      executeScenarioLifecycle({
        scenarioId: "b3-prepare-partial-fail",
        budgets: { prepare: 5_000, run: 5_000, verify: 5_000, cleanup: 5_000 },
        prepare: async ({ signal }) => {
          await createScenarioEnvironment({
            scenarioId: "b3-prepare-partial-fail",
            baseDir: TEST_WORK_BASE,
            signal,
            onRootCreated: (dir) => {
              createdRootDir = dir;
            },
          });
          throw new Error("simulated-prepare-failure-after-mkdtemp");
        },
        run: async () => {
          throw new Error("run must not execute after prepare failure");
        },
        observe: async () => ({}),
        invariants: () => {},
        cleanup: async (ctx) => {
          cleanupCalled = true;
          assert.equal(ctx, null);
          assert.ok(createdRootDir !== null);
          const fallbackOwnership = createProcessOwnership({
            rootDir: createdRootDir,
          });
          return fallbackOwnership.cleanup({ timeoutMs: 5_000 });
        },
      }),
    (err) => {
      assert.ok(err instanceof ScenarioExecutionError);
      assert.equal(err.report.failedPhase, "prepare");
      assert.equal(err.report.classification, "environment_failure");
      assert.match(
        String(err.report.businessError),
        /simulated-prepare-failure-after-mkdtemp/,
      );
      assert.equal(err.report.cleanupError, null);
      return true;
    },
  );

  assert.equal(cleanupCalled, true);
  assert.ok(createdRootDir !== null);
  await assert.rejects(() => access(createdRootDir), /ENOENT/);
});

test("blocking 2 (first-startup window): discovers and terminates detached kernels via per-PID l1-kernel-<pid>.pid and legacy l1-kernel.pid without l1-host.sqlite", async () => {
  const rootDir = await makeTempRoot("b2-pidfile-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const spawnDetachedSleeper = () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000);"],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    return child;
  };

  const perPidKernelA = spawnDetachedSleeper();
  const perPidKernelB = spawnDetachedSleeper();
  const legacyKernel = spawnDetachedSleeper();
  const pidA = perPidKernelA.pid;
  const pidB = perPidKernelB.pid;
  const legacyPid = legacyKernel.pid;
  assert.ok(typeof pidA === "number" && isPidAlive(pidA));
  assert.ok(typeof pidB === "number" && isPidAlive(pidB));
  assert.ok(typeof legacyPid === "number" && isPidAlive(legacyPid));

  // Simulate first-startup interruption with concurrent per-PID files and legacy l1-kernel.pid:
  // no l1-host.sqlite, host is dead.
  await writeFile(
    path.join(stateDir, `l1-kernel-${String(pidA)}.pid`),
    `${String(pidA)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(stateDir, `l1-kernel-${String(pidB)}.pid`),
    `${String(pidB)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(stateDir, "l1-kernel.pid"),
    `${String(legacyPid)}\n`,
    "utf8",
  );

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
  });

  try {
    const result = await ownership.cleanup({ timeoutMs: 5_000 });
    assert.equal(result.ok, true);
    assert.equal(result.residualPids.length, 0);
    for (const pid of [pidA, pidB, legacyPid]) {
      assert.ok(
        result.stoppedPids.includes(pid) || result.killedPids.includes(pid),
        `Expected kernel PID ${String(pid)} to be terminated, got: ${JSON.stringify(result)}`,
      );
      assert.equal(isPidAlive(pid), false);
    }
    await assert.rejects(() => access(rootDir), /ENOENT/);
  } finally {
    for (const pid of [pidA, pidB, legacyPid]) {
      if (typeof pid === "number" && isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Ignore if already exited.
        }
      }
    }
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("blocking 3a: in-flight prepare tracked across cleanup budget surfaces late compensation, timeout, and rm errors directly in report.cleanupError", async () => {
  const lateDirInBudget = await makeTempRoot("b3a-in-budget-");
  const lateDirPastBudget = await makeTempRoot("b3a-past-budget-");
  const lateDirRmFail = await makeTempRoot("b3a-rm-fail-");

  try {
    // 1) prepare settles inside cleanup budget and triggers late root compensation:
    //    report.cleanupError must be non-null and lateDirInBudget already deleted.
    const trackerInBudget = createTempRootTracker();
    await assert.rejects(
      () =>
        executeScenarioLifecycle({
          scenarioId: "b3a-late-root-in-cleanup-budget",
          budgets: { prepare: 30, run: 5_000, verify: 5_000, cleanup: 500 },
          settleGraceMs: 20,
          prepare: () =>
            trackerInBudget.trackPrepare(async () => {
              await new Promise((resolve) => setTimeout(resolve, 90));
              trackerInBudget.onRootCreated(lateDirInBudget);
              return {};
            }),
          run: async () => {},
          observe: async () => ({}),
          invariants: () => {},
          cleanup: (ctx, { signal }) =>
            runTrackedScenarioCleanup({
              ctx,
              rootTracker: trackerInBudget,
              cleanupBudgetMs: 500,
              signal,
              createCleanupError: (msg, details) =>
                new CleanupError(msg, details),
            }),
        }),
      (err) => {
        assert.ok(err instanceof ScenarioExecutionError);
        assert.equal(err.report.failedPhase, "prepare");
        assert.ok(err.report.cleanupError !== null);
        assert.match(
          String(err.report.cleanupError),
          /Late temporary root directory created after cleanup started/i,
        );
        return true;
      },
    );
    await assert.rejects(() => access(lateDirInBudget), /ENOENT/);

    // 2) prepare still unsettled when cleanup budget expires:
    //    report.cleanupError must explicitly record the unsettled prepare,
    //    while background compensation still removes lateDirPastBudget once prepare finishes.
    const trackerPastBudget = createTempRootTracker();
    let releaseSlowPrepare = null;
    const slowPrepareDone = new Promise((resolve) => {
      releaseSlowPrepare = resolve;
    });
    await assert.rejects(
      () =>
        executeScenarioLifecycle({
          scenarioId: "b3a-prepare-exceeds-cleanup-budget",
          budgets: { prepare: 30, run: 5_000, verify: 5_000, cleanup: 100 },
          settleGraceMs: 20,
          prepare: () =>
            trackerPastBudget.trackPrepare(async () => {
              await slowPrepareDone;
              trackerPastBudget.onRootCreated(lateDirPastBudget);
              return {};
            }),
          run: async () => {},
          observe: async () => ({}),
          invariants: () => {},
          cleanup: (ctx, { signal }) =>
            runTrackedScenarioCleanup({
              ctx,
              rootTracker: trackerPastBudget,
              cleanupBudgetMs: 100,
              signal,
              createCleanupError: (msg, details) =>
                new CleanupError(msg, details),
            }),
        }),
      (err) => {
        assert.ok(err instanceof ScenarioExecutionError);
        assert.equal(err.report.failedPhase, "prepare");
        assert.ok(err.report.cleanupError !== null);
        assert.match(
          String(err.report.cleanupError),
          /In-flight prepare did not settle within cleanup budget/i,
        );
        return true;
      },
    );

    // Release slow prepare after lifecycle exit and verify background compensation prevents leaks.
    releaseSlowPrepare();
    const bgDeadline = Date.now() + 2_000;
    let removedInBackground = false;
    while (Date.now() < bgDeadline) {
      try {
        await access(lateDirPastBudget);
        await new Promise((resolve) => setTimeout(resolve, 20));
      } catch {
        removedInBackground = true;
        break;
      }
    }
    assert.equal(
      removedInBackground,
      true,
      "Background compensation must still remove late temporary root directory to prevent leaks",
    );

    // 3) compensating deletion throws error: surfaced directly in report.cleanupError.
    const trackerRmFail = createTempRootTracker({
      removeRootFn: async () => {
        throw new Error("EACCES simulated rm failure");
      },
    });
    await assert.rejects(
      () =>
        executeScenarioLifecycle({
          scenarioId: "b3a-compensation-rm-throws",
          budgets: { prepare: 30, run: 5_000, verify: 5_000, cleanup: 500 },
          settleGraceMs: 20,
          prepare: () =>
            trackerRmFail.trackPrepare(async () => {
              await new Promise((resolve) => setTimeout(resolve, 90));
              trackerRmFail.onRootCreated(lateDirRmFail);
              return {};
            }),
          run: async () => {},
          observe: async () => ({}),
          invariants: () => {},
          cleanup: (ctx, { signal }) =>
            runTrackedScenarioCleanup({
              ctx,
              rootTracker: trackerRmFail,
              cleanupBudgetMs: 500,
              signal,
              createCleanupError: (msg, details) =>
                new CleanupError(msg, details),
            }),
        }),
      (err) => {
        assert.ok(err instanceof ScenarioExecutionError);
        assert.equal(err.report.failedPhase, "prepare");
        assert.ok(err.report.cleanupError !== null);
        assert.match(
          String(err.report.cleanupError),
          /Failed to compensate late temporary root directory.*EACCES simulated rm failure/i,
        );
        return true;
      },
    );
  } finally {
    await rm(lateDirInBudget, { recursive: true, force: true });
    await rm(lateDirPastBudget, { recursive: true, force: true });
    await rm(lateDirRmFail, { recursive: true, force: true });
  }
});

test("blocking 3a-order: cleanup waits for in-flight prepare to settle before deleting registered rootDir so late mkdir cannot recreate it", async () => {
  const registeredDirInBudget = await makeTempRoot("b3a-late-mkdir-in-budget-");
  const registeredDirPastBudget = await makeTempRoot(
    "b3a-late-mkdir-past-budget-",
  );

  try {
    // 1) Root is registered BEFORE cleanup starts; prepare later executes mkdir + writeFile
    //    inside cleanup budget. runTrackedScenarioCleanup must wait for prepare to settle
    //    BEFORE deleting the registered rootDir so no recreated directory remains.
    const trackerInBudget = createTempRootTracker();
    const order = [];
    await assert.rejects(
      () =>
        executeScenarioLifecycle({
          scenarioId: "b3a-late-mkdir-after-register-in-budget",
          budgets: { prepare: 30, run: 5_000, verify: 5_000, cleanup: 500 },
          settleGraceMs: 20,
          prepare: () =>
            trackerInBudget.trackPrepare(async () => {
              trackerInBudget.onRootCreated(registeredDirInBudget);
              await new Promise((resolve) => setTimeout(resolve, 90));
              const lateSubdir = path.join(
                registeredDirInBudget,
                "late-subdir",
              );
              await mkdir(lateSubdir, { recursive: true });
              await writeFile(
                path.join(lateSubdir, "marker.txt"),
                "late-write\n",
                "utf8",
              );
              order.push("prepare-late-mkdir-done");
              return {};
            }),
          run: async () => {},
          observe: async () => ({}),
          invariants: () => {},
          cleanup: (ctx, { signal }) =>
            runTrackedScenarioCleanup({
              ctx,
              rootTracker: trackerInBudget,
              cleanupBudgetMs: 500,
              signal,
              createFallbackOwnership: (dir) => {
                const ownership = createProcessOwnership({
                  stateDir: path.join(dir, "state"),
                  rootDir: dir,
                  execFn: makeHostNotRunningExecFn(),
                });
                return {
                  cleanup: async (opts) => {
                    order.push("primary-cleanup-delete");
                    return ownership.cleanup(opts);
                  },
                };
              },
              createCleanupError: (msg, details) =>
                new CleanupError(msg, details),
            }),
        }),
      (err) => {
        assert.ok(err instanceof ScenarioExecutionError);
        assert.equal(err.report.failedPhase, "prepare");
        assert.equal(err.report.cleanupError, null);
        return true;
      },
    );
    assert.deepEqual(order, [
      "prepare-late-mkdir-done",
      "primary-cleanup-delete",
    ]);
    await assert.rejects(() => access(registeredDirInBudget), /ENOENT/);

    // 2) Root is registered BEFORE cleanup starts; prepare exceeds cleanup budget and
    //    executes mkdir + writeFile AFTER primary cleanup exits. Deterministic barriers
    //    prove the late directory & marker genuinely exist on disk before prepare settles,
    //    and that background compensation deletes them completely afterwards.
    const trackerPastBudget = createTempRootTracker();
    let releaseLateWrite = null;
    const allowLateWrite = new Promise((resolve) => {
      releaseLateWrite = resolve;
    });
    let notifyLateWriteDone = null;
    const lateWriteDone = new Promise((resolve) => {
      notifyLateWriteDone = resolve;
    });
    let releasePrepareFinish = null;
    const allowPrepareFinish = new Promise((resolve) => {
      releasePrepareFinish = resolve;
    });
    const lateSubdir = path.join(registeredDirPastBudget, "very-late-subdir");
    const lateMarker = path.join(lateSubdir, "marker.txt");

    try {
      await assert.rejects(
        () =>
          executeScenarioLifecycle({
            scenarioId: "b3a-late-mkdir-after-register-past-budget",
            budgets: { prepare: 30, run: 5_000, verify: 5_000, cleanup: 120 },
            settleGraceMs: 20,
            prepare: () =>
              trackerPastBudget.trackPrepare(async () => {
                trackerPastBudget.onRootCreated(registeredDirPastBudget);
                await allowLateWrite;
                await mkdir(lateSubdir, { recursive: true });
                await writeFile(
                  lateMarker,
                  "recreated-after-cleanup\n",
                  "utf8",
                );
                notifyLateWriteDone();
                await allowPrepareFinish;
                return {};
              }),
            run: async () => {},
            observe: async () => ({}),
            invariants: () => {},
            cleanup: (ctx, { signal }) =>
              runTrackedScenarioCleanup({
                ctx,
                rootTracker: trackerPastBudget,
                cleanupBudgetMs: 120,
                signal,
                createFallbackOwnership: (dir) =>
                  createProcessOwnership({
                    stateDir: path.join(dir, "state"),
                    rootDir: dir,
                    execFn: makeHostNotRunningExecFn(),
                  }),
                createCleanupError: (msg, details) =>
                  new CleanupError(msg, details),
              }),
          }),
        (err) => {
          assert.ok(err instanceof ScenarioExecutionError);
          assert.equal(err.report.failedPhase, "prepare");
          assert.ok(err.report.cleanupError !== null);
          assert.match(
            String(err.report.cleanupError),
            /In-flight prepare did not settle within cleanup budget/i,
          );
          return true;
        },
      );

      // Step 1: Primary cleanup has completed and deleted registeredDirPastBudget.
      await assert.rejects(() => access(registeredDirPastBudget), /ENOENT/);

      // Step 2: Release prepare to recreate the late directory and marker file, then
      // await the barrier and assert both genuinely exist on disk before prepare settles.
      releaseLateWrite();
      await lateWriteDone;
      await access(lateSubdir);
      await access(lateMarker);

      // Step 3: Release prepare to settle, then verify background compensation removes
      // the recreated directory and marker file completely.
      releasePrepareFinish();
      const bgDeadline = Date.now() + 2_000;
      let removedInBackground = false;
      while (Date.now() < bgDeadline) {
        try {
          await access(registeredDirPastBudget);
          await new Promise((resolve) => setTimeout(resolve, 20));
        } catch {
          removedInBackground = true;
          break;
        }
      }
      assert.equal(
        removedInBackground,
        true,
        "Background compensation must delete recreated rootDir after late prepare settles",
      );
      await assert.rejects(() => access(lateMarker), /ENOENT/);
    } finally {
      releaseLateWrite?.();
      releasePrepareFinish?.();
    }
  } finally {
    await rm(registeredDirInBudget, { recursive: true, force: true });
    await rm(registeredDirPastBudget, { recursive: true, force: true });
  }
});

test("blocking 3b: invariants phase binds AbortSignal to ctx.execIpab so post-timeout calls reject without spawning", async () => {
  const rootDir = await makeTempRoot("b3b-invariants-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const fakeCliPath = path.join(rootDir, "fake-cli.mjs");
  await writeFile(fakeCliPath, "setInterval(() => {}, 1000);\n", "utf8");

  let spawnedCount = 0;
  let postTimeoutRejected = false;
  let abortObserved = false;

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
  });

  await assert.rejects(
    () =>
      executeScenarioLifecycle({
        scenarioId: "b3b-invariants-abort-binding",
        budgets: { prepare: 5_000, run: 5_000, verify: 80, cleanup: 5_000 },
        prepare: async () => ({
          rootDir,
          stateDir,
          ownership,
          execIpab: (args, opts = {}) =>
            execIpab(args, {
              cwd: rootDir,
              cliBinPath: fakeCliPath,
              signal: opts.signal,
              trackChild: (child) => {
                spawnedCount += 1;
                ownership.trackChild(child, "unexpected-spawn");
              },
            }),
        }),
        run: async () => {},
        observe: async () => ({ ok: true }),
        invariants: async (_obs, ctx, helpers) => {
          const wrappedCtx = bindPhaseContext(ctx, "invariants", helpers);
          await new Promise((resolve) => {
            if (wrappedCtx.signal?.aborted) {
              resolve();
              return;
            }
            wrappedCtx.signal?.addEventListener("abort", resolve, {
              once: true,
            });
          });
          abortObserved = true;
          try {
            // Deliberately omit opts.signal — wrapper must enforce phase AbortSignal.
            await wrappedCtx.execIpab(["host", "status", "--json"]);
          } catch {
            postTimeoutRejected = true;
          }
        },
        cleanup: async (ctx) => ctx.ownership.cleanup({ timeoutMs: 5_000 }),
      }),
    (err) => {
      assert.ok(err instanceof ScenarioExecutionError);
      assert.equal(err.report.failedPhase, "invariants");
      assert.equal(err.report.classification, "timeout");
      assert.equal(err.report.cleanupError, null);
      return true;
    },
  );

  assert.equal(abortObserved, true);
  assert.equal(
    postTimeoutRejected,
    true,
    "ctx.execIpab without explicit opts.signal must reject after invariants timeout",
  );
  assert.equal(
    spawnedCount,
    0,
    "No child process may be spawned after invariants phase abort",
  );
  await assert.rejects(() => access(rootDir), /ENOENT/);
});

test("STAB-31: skips redundant host stop spawn when host status confirms HOST_NOT_RUNNING and no live lock PID exists", async () => {
  const rootDir = await makeTempRoot("stab31-skip-stop-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const calls = [];
  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: async (args, opts) => {
      calls.push({ args: [...args], timeoutMs: opts?.timeoutMs });
      return {
        args: [...args],
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: JSON.stringify({ error: { code: "HOST_NOT_RUNNING" } }),
        timedOut: false,
        durationMs: 1,
      };
    },
  });

  try {
    const result = await ownership.cleanup({ timeoutMs: 5_000 });
    assert.equal(result.ok, true);
    assert.equal(result.hostStopAttempted, false);
    assert.equal(result.removedRootDir, true);
    assert.equal(
      calls.length,
      1,
      `Expected only host status to run, got: ${JSON.stringify(calls)}`,
    );
    assert.ok(calls[0].args.includes("status"));
    assert.ok(
      calls[0].timeoutMs <= 1_500,
      `Expected status timeout bounded to <=30% of 5000ms budget, got ${String(calls[0].timeoutMs)}`,
    );
    await assert.rejects(() => access(rootDir), /ENOENT/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("STAB-31: propagates cleanup AbortSignal through runTrackedScenarioCleanup into owner.cleanup", async () => {
  const rootDir = await makeTempRoot("stab31-signal-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  let observedSignal = null;
  let abortedInExec = false;

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: async (_args, opts) => {
      observedSignal = opts?.signal ?? null;
      await new Promise((_resolve, reject) => {
        if (opts?.signal?.aborted) {
          abortedInExec = true;
          reject(new Error("aborted"));
          return;
        }
        opts?.signal?.addEventListener(
          "abort",
          () => {
            abortedInExec = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
      return {
        args: [],
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 0,
      };
    },
  });

  const tracker = createTempRootTracker();
  tracker.onRootCreated(rootDir);

  try {
    const startedAt = Date.now();
    await assert.rejects(
      () =>
        executeScenarioLifecycle({
          scenarioId: "stab31-cleanup-signal",
          budgets: { prepare: 5_000, run: 5_000, verify: 5_000, cleanup: 100 },
          settleGraceMs: 2_000,
          prepare: async () => ({ rootDir, stateDir, ownership }),
          run: async () => {},
          observe: async () => ({ ok: true }),
          invariants: () => {},
          cleanup: (ctx, { signal }) =>
            runTrackedScenarioCleanup({
              ctx,
              rootTracker: tracker,
              cleanupBudgetMs: 100,
              signal,
              createCleanupError: (msg, details) =>
                new CleanupError(msg, details),
            }),
        }),
      (err) => {
        assert.ok(err instanceof ScenarioExecutionError);
        assert.equal(err.report.failedPhase, "cleanup");
        return true;
      },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(observedSignal !== null, "Expected AbortSignal passed to execFn");
    assert.equal(
      abortedInExec,
      true,
      "Expected in-flight execFn to observe abort",
    );
    assert.ok(
      elapsedMs < 1_500,
      `Expected cleanup to settle promptly after abort rather than burning full settleGraceMs, elapsed=${String(elapsedMs)}ms`,
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("STAB-31: terminates multiple detached PIDs in parallel within a single grace window", async () => {
  const rootDir = await makeTempRoot("stab31-parallel-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  const sleepers = [0, 1, 2].map(() => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000);"],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.unref();
    return child;
  });
  const pids = sleepers.map((c) => c.pid);
  for (const pid of pids) {
    assert.ok(typeof pid === "number" && isPidAlive(pid));
  }

  // Simulate each PID taking 350ms to finish exiting after first poll:
  // serial execution would require >= 1050ms, whereas parallel execution
  // overlaps all three waits and completes within a single ~350-450ms window.
  const firstPolledAt = new Map();
  const perPidDelayMs = 350;
  const delayedIsPidAlive = (pid) => {
    if (!pids.includes(pid)) {
      return isPidAlive(pid);
    }
    const now = Date.now();
    let seenAt = firstPolledAt.get(pid);
    if (seenAt === undefined) {
      seenAt = now;
      firstPolledAt.set(pid, seenAt);
    }
    if (now - seenAt < perPidDelayMs) {
      return true;
    }
    return isPidAlive(pid);
  };

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
    execFn: makeHostNotRunningExecFn(),
    isPidAliveFn: delayedIsPidAlive,
  });
  for (const [idx, pid] of pids.entries()) {
    ownership.trackPid(pid, `sleeper-${String(idx)}`);
  }

  try {
    const startedAt = Date.now();
    const result = await ownership.cleanup({ timeoutMs: 5_000 });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.ok, true);
    assert.equal(result.residualPids.length, 0);
    for (const pid of pids) {
      assert.equal(isPidAlive(pid), false);
    }
    const pollTimes = pids.map((pid) => firstPolledAt.get(pid));
    assert.ok(
      pollTimes.every((t) => typeof t === "number"),
      "Expected all tracked PIDs to be polled",
    );
    const pollSpreadMs = Math.max(...pollTimes) - Math.min(...pollTimes);
    assert.ok(
      pollSpreadMs < 150,
      `Expected all PIDs to start terminating concurrently, spread=${String(pollSpreadMs)}ms`,
    );
    assert.ok(
      elapsedMs < perPidDelayMs * 2.5,
      `Expected parallel termination (< ${String(perPidDelayMs * 2.5)}ms vs >= ${String(perPidDelayMs * pids.length)}ms serial), elapsed=${String(elapsedMs)}ms`,
    );
    await assert.rejects(() => access(rootDir), /ENOENT/);
  } finally {
    for (const pid of pids) {
      if (typeof pid === "number" && isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Ignore if already exited.
        }
      }
    }
    await rm(rootDir, { recursive: true, force: true });
  }
});

function createSimulatedChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killCalls = [];
  child.kill = (sig) => {
    child.killCalls.push(sig);
    return true;
  };
  return child;
}

test("STAB-31: execIpab retains exit outcome and arms single bounded drain when exit precedes timeout/abort without close, while preserving normal output", async () => {
  // Simulated EventEmitter children have no OS handles, and execIpab unrefs its
  // internal timers; keep a ref'd handle alive during this unit test so Node 22's
  // event loop does not exit prematurely before unref'd drain timers fire.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    // 1) Exit(0) before timeout with no close: retains exitCode=0, collects output
    //    arriving before drain expires, and resolves with timedOut=true.
    {
      const child = createSimulatedChild();
      const startedAt = Date.now();
      const promise = execIpab(["host", "status", "--json"], {
        timeoutMs: 80,
        exitCloseDrainMs: 80,
        spawnFn: () => child,
      });
      child.stdout.write("normal-before-exit\n");
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.stdout.write("normal-after-exit\n");

      const res = await promise;
      const elapsedMs = Date.now() - startedAt;
      assert.equal(res.exitCode, 0);
      assert.equal(res.signal, null);
      assert.equal(res.timedOut, true);
      assert.equal(res.stdout, "normal-before-exit\nnormal-after-exit\n");
      assert.equal(child.killCalls.length, 0);
      assert.ok(
        elapsedMs < 600,
        `Expected bounded drain to settle promptly, elapsed=${String(elapsedMs)}ms`,
      );
    }

    // 2) Exact rejection repro: exit(0), then timeout at 60ms, then abort at 100ms,
    //    with no close ever emitted — must reject with AbortError on the single
    //    bounded drain rather than hanging indefinitely.
    {
      const child = createSimulatedChild();
      const ac = new AbortController();
      const startedAt = Date.now();
      const promise = execIpab(["host", "stop", "--json"], {
        timeoutMs: 60,
        exitCloseDrainMs: 120,
        signal: ac.signal,
        spawnFn: () => child,
      });
      child.exitCode = 0;
      child.emit("exit", 0, null);
      const abortTimer = setTimeout(() => ac.abort(), 100);
      try {
        await assert.rejects(() => promise, { name: "AbortError" });
      } finally {
        clearTimeout(abortTimer);
      }
      const elapsedMs = Date.now() - startedAt;
      assert.ok(
        elapsedMs < 600,
        `Expected single bounded drain to reject with AbortError promptly, elapsed=${String(elapsedMs)}ms`,
      );
    }

    // 3) Exit(0) before abort (no timeout) with no close: abort arms the bounded
    //    drain and rejects with AbortError without needing close.
    {
      const child = createSimulatedChild();
      const ac = new AbortController();
      const startedAt = Date.now();
      const promise = execIpab(["host", "stop", "--json"], {
        timeoutMs: 10_000,
        exitCloseDrainMs: 80,
        signal: ac.signal,
        spawnFn: () => child,
      });
      child.exitCode = 0;
      child.emit("exit", 0, null);
      const abortTimer = setTimeout(() => ac.abort(), 50);
      try {
        await assert.rejects(() => promise, { name: "AbortError" });
      } finally {
        clearTimeout(abortTimer);
      }
      const elapsedMs = Date.now() - startedAt;
      assert.ok(
        elapsedMs < 600,
        `Expected abort after exit to arm bounded drain, elapsed=${String(elapsedMs)}ms`,
      );
    }

    // 4) Normal exit followed by delayed stdout and close (no timeout/abort):
    //    drain must NOT arm early, so normal output after exit is preserved intact.
    {
      const child = createSimulatedChild();
      const promise = execIpab(["host", "status", "--json"], {
        timeoutMs: 5_000,
        exitCloseDrainMs: 20,
        spawnFn: () => child,
      });
      child.stdout.write('{"part":1,');
      child.exitCode = 0;
      child.emit("exit", 0, null);
      setTimeout(() => {
        child.stdout.write('"part2":true}');
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0, null);
      }, 60);

      const res = await promise;
      assert.equal(res.exitCode, 0);
      assert.equal(res.timedOut, false);
      assert.equal(res.stdout, '{"part":1,"part2":true}');
    }

    // 5) Timeout before exit with no close: timeout kills child, subsequent exit
    //    arms the single bounded drain and settles with retained signal outcome.
    {
      const child = createSimulatedChild();
      const startedAt = Date.now();
      const promise = execIpab(["host", "status", "--json"], {
        timeoutMs: 60,
        exitCloseDrainMs: 80,
        spawnFn: () => child,
      });
      const exitTimer = setTimeout(() => {
        child.signalCode = "SIGTERM";
        child.emit("exit", null, "SIGTERM");
      }, 100);
      try {
        const res = await promise;
        const elapsedMs = Date.now() - startedAt;
        assert.equal(res.exitCode, -1);
        assert.equal(res.signal, "SIGTERM");
        assert.equal(res.timedOut, true);
        assert.ok(child.killCalls.length >= 1);
        assert.ok(
          elapsedMs < 600,
          `Expected timeout-before-exit drain to settle promptly, elapsed=${String(elapsedMs)}ms`,
        );
      } finally {
        clearTimeout(exitTimer);
      }
    }
  } finally {
    clearInterval(keepAlive);
  }
});

test("STAB-31: buildIsolatedEnv and createScenarioEnvironment enforce IPAB_NO_BROWSER=1 baseline by default", async () => {
  const defaultEnv = buildIsolatedEnv({
    homeDir: "/tmp/h",
    stateDir: "/tmp/s",
    storeConfigPath: "/tmp/store.json",
    baseEnv: { PATH: "/usr/bin" },
  });
  assert.equal(defaultEnv.IPAB_NO_BROWSER, "1");

  const overriddenEnv = buildIsolatedEnv({
    homeDir: "/tmp/h",
    stateDir: "/tmp/s",
    storeConfigPath: "/tmp/store.json",
    baseEnv: { PATH: "/usr/bin" },
    extraEnv: { IPAB_NO_BROWSER: "0" },
  });
  assert.equal(overriddenEnv.IPAB_NO_BROWSER, "0");

  const baseDir = await makeTempRoot("no-browser-env-");
  try {
    const scenarioEnv = await createScenarioEnvironment({
      scenarioId: "stab31-no-browser-baseline",
      baseDir,
    });
    assert.equal(scenarioEnv.env.IPAB_NO_BROWSER, "1");
    await rm(scenarioEnv.rootDir, { recursive: true, force: true });
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});
