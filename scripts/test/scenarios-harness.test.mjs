import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  executeScenarioLifecycle,
  ScenarioExecutionError,
} from "../../scenarios/harness/diagnostics.mjs";
import {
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

test("counterexample 7: business error still executes independent cleanup and kills tracked child + removes temp dir", async () => {
  const rootDir = await makeTempRoot("ce7-");
  const stateDir = path.join(rootDir, "state");
  await mkdir(stateDir, { recursive: true });

  let spawnedPid = null;
  let cleanupCalled = false;

  const ownership = createProcessOwnership({
    stateDir,
    rootDir,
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
