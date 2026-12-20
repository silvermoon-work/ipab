export const DEFAULT_PHASE_BUDGETS = Object.freeze({
  prepare: 15_000,
  run: 45_000,
  verify: 20_000,
  cleanup: 15_000,
});

export class PhaseTimeoutError extends Error {
  constructor(phase, timeoutMs) {
    super(`Scenario phase "${phase}" timed out after ${timeoutMs}ms`);
    this.name = "PhaseTimeoutError";
    this.phase = phase;
    this.timeoutMs = timeoutMs;
  }
}

export class ScenarioExecutionError extends Error {
  constructor(report, options = {}) {
    super(formatFailureReport(report), options);
    this.name = "ScenarioExecutionError";
    this.report = report;
  }
}

export function truncateOutput(text, maxBytes = 2048) {
  if (typeof text !== "string" || text.length === 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  const sliced = buf.subarray(buf.byteLength - maxBytes).toString("utf8");
  return `...[truncated ${buf.byteLength - maxBytes} bytes]...\n${sliced}`;
}

export async function runWithTimeout(
  phase,
  timeoutMs,
  fn,
  { settleGraceMs = 3_000 } = {},
) {
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  let timeoutErr = null;

  const taskPromise = Promise.resolve().then(() => fn(controller.signal));
  // Prevent unhandled rejection if the task rejects after timeout wins the race.
  taskPromise.catch(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      timeoutErr = new PhaseTimeoutError(phase, timeoutMs);
      controller.abort(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);
    timer.unref();
  });

  try {
    return await Promise.race([taskPromise, timeoutPromise]);
  } catch (err) {
    if (timedOut) {
      let settleTimer = null;
      const settleWindow = new Promise((resolve) => {
        settleTimer = setTimeout(resolve, Math.max(0, settleGraceMs));
        settleTimer.unref();
      });
      try {
        await Promise.race([
          taskPromise.then(
            () => {},
            () => {},
          ),
          settleWindow,
        ]);
      } finally {
        if (settleTimer) clearTimeout(settleTimer);
      }
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function errorMessage(err) {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

export function formatFailureReport(report) {
  const lines = [
    `[Scenario Failed] id=${report.scenarioId} phase=${report.failedPhase} classification=${report.classification}`,
    `  phaseDurationsMs: ${JSON.stringify(report.phaseDurationsMs)}`,
  ];
  if (report.lastAction) {
    lines.push(`  lastAction: ${report.lastAction}`);
  }
  if (report.businessError) {
    lines.push(`  businessError: ${errorMessage(report.businessError)}`);
  }
  if (report.cleanupError) {
    lines.push(`  cleanupError: ${errorMessage(report.cleanupError)}`);
  }
  if (report.cleanupResult) {
    lines.push(`  cleanupResult: ${JSON.stringify(report.cleanupResult)}`);
  }
  if (report.stdoutSummary) {
    lines.push(`  stdoutSummary:\n${report.stdoutSummary}`);
  }
  if (report.stderrSummary) {
    lines.push(`  stderrSummary:\n${report.stderrSummary}`);
  }
  return lines.join("\n");
}

/**
 * Execute a full scenario lifecycle with independent per-phase timeouts and
 * strict failure semantics:
 * - cleanup ALWAYS runs with its own independent timeout budget.
 * - business pass + cleanup failure => overall scenario FAILS.
 * - business failure + cleanup failure => preserves BOTH errors (never swallows
 *   the original business error and never hides the cleanup failure).
 */
export async function executeScenarioLifecycle({
  scenarioId,
  budgets = {},
  settleGraceMs = 3_000,
  prepare,
  run,
  observe,
  invariants,
  cleanup,
}) {
  const effectiveBudgets = {
    prepare: budgets.prepare ?? DEFAULT_PHASE_BUDGETS.prepare,
    run: budgets.run ?? DEFAULT_PHASE_BUDGETS.run,
    verify: budgets.verify ?? DEFAULT_PHASE_BUDGETS.verify,
    cleanup: budgets.cleanup ?? DEFAULT_PHASE_BUDGETS.cleanup,
  };

  const phaseDurationsMs = {};
  let lastAction = "init";
  let lastStdout = "";
  let lastStderr = "";
  let failedPhase = null;
  let businessError = null;
  let cleanupError = null;
  let cleanupResult = null;
  let context = null;
  let observation = null;

  const recorder = {
    setLastAction(action) {
      lastAction = action;
    },
    recordCommandOutput(result) {
      if (result && typeof result.stdout === "string") {
        lastStdout = result.stdout;
      }
      if (result && typeof result.stderr === "string") {
        lastStderr = result.stderr;
      }
    },
  };

  async function timedPhase(phase, budgetMs, fn) {
    const start = Date.now();
    try {
      return await runWithTimeout(phase, budgetMs, fn, { settleGraceMs });
    } catch (err) {
      if (failedPhase === null) {
        failedPhase = phase;
      }
      throw err;
    } finally {
      phaseDurationsMs[phase] = Date.now() - start;
    }
  }

  try {
    lastAction = "prepare";
    context = await timedPhase("prepare", effectiveBudgets.prepare, (signal) =>
      prepare({ signal, recorder }),
    );

    lastAction = "run";
    await timedPhase("run", effectiveBudgets.run, (signal) =>
      run(context, { signal, recorder }),
    );

    const verifyStart = Date.now();
    lastAction = "observe";
    observation = await timedPhase("observe", effectiveBudgets.verify, (sig) =>
      observe(context, { signal: sig, recorder }),
    );

    const remainingVerifyMs = Math.max(
      Math.min(1_000, effectiveBudgets.verify),
      effectiveBudgets.verify - (Date.now() - verifyStart),
    );
    lastAction = "invariants";
    await timedPhase("invariants", remainingVerifyMs, (signal) =>
      invariants(observation, context, { signal, recorder }),
    );
  } catch (err) {
    businessError = err;
  } finally {
    const cleanupStart = Date.now();
    try {
      if (typeof cleanup === "function") {
        cleanupResult = await runWithTimeout(
          "cleanup",
          effectiveBudgets.cleanup,
          (signal) => cleanup(context, { signal, recorder }),
          { settleGraceMs },
        );
        if (cleanupResult && cleanupResult.ok === false) {
          cleanupError = new Error(
            `Cleanup reported failure: ${JSON.stringify(cleanupResult.errors ?? cleanupResult)}`,
          );
        }
      }
    } catch (err) {
      cleanupError = err;
      if (err && typeof err === "object" && "details" in err) {
        cleanupResult = err.details;
      }
    } finally {
      phaseDurationsMs.cleanup = Date.now() - cleanupStart;
    }
  }

  if (businessError || cleanupError) {
    const effectiveFailedPhase = businessError
      ? (failedPhase ?? "run")
      : "cleanup";
    let classification = "business_failure";
    if (!businessError && cleanupError) {
      classification = "cleanup_failure";
    } else if (businessError instanceof PhaseTimeoutError) {
      classification = "timeout";
    } else if (effectiveFailedPhase === "prepare") {
      classification = "environment_failure";
    }

    const report = {
      scenarioId,
      failedPhase: effectiveFailedPhase,
      classification,
      phaseDurationsMs,
      lastAction,
      stdoutSummary: truncateOutput(lastStdout),
      stderrSummary: truncateOutput(lastStderr),
      businessError,
      cleanupError,
      cleanupResult,
    };

    throw new ScenarioExecutionError(report, {
      cause: businessError ?? cleanupError,
    });
  }

  return {
    ok: true,
    scenarioId,
    phaseDurationsMs,
    observation,
    cleanupResult,
  };
}
