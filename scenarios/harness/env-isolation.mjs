import { execFile, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const HARNESS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HARNESS_DIR, "../..");
export const CLI_BIN_PATH = path.join(REPO_ROOT, "apps/cli/dist/main.js");

const ENV_WHITELIST = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "WINDIR",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "TMP",
  "TEMP",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/**
 * Build a strictly isolated environment for a scenario run.
 * Inherits the vitest.setup.ts contract (TASK_CONTENT_CONFIG + IPAB_STATE_DIR),
 * isolates HOME / USERPROFILE / XDG_* with an explicit host-env whitelist, and
 * sets IPAB_NO_BROWSER=1 so headless scenarios never spawn detached system
 * browsers that retain file handles inside the isolated HOME directory.
 */
export function buildIsolatedEnv({
  homeDir,
  stateDir,
  storeConfigPath,
  baseEnv = process.env,
  extraEnv = {},
}) {
  const isolated = {};
  for (const key of ENV_WHITELIST) {
    const value = baseEnv[key];
    if (typeof value === "string") {
      isolated[key] = value;
    }
  }

  isolated.HOME = homeDir;
  isolated.USERPROFILE = homeDir;
  isolated.XDG_CONFIG_HOME = path.join(homeDir, ".config");
  isolated.XDG_DATA_HOME = path.join(homeDir, ".local", "share");
  isolated.XDG_CACHE_HOME = path.join(homeDir, ".cache");
  isolated.IPAB_STATE_DIR = stateDir;
  isolated.TASK_CONTENT_CONFIG = storeConfigPath;
  isolated.IPAB_NO_BROWSER = "1";
  isolated.NO_COLOR = "1";
  isolated.FORCE_COLOR = "0";

  for (const [key, value] of Object.entries(extraEnv)) {
    if (typeof value === "string") {
      isolated[key] = value;
    }
  }

  return isolated;
}

async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

function toAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(
    signal?.reason ? String(signal.reason) : "Operation aborted",
  );
  err.name = "AbortError";
  return err;
}

/**
 * Execute the built `apps/cli/dist/main.js` binary as a real black-box child process.
 */
export function execIpab(
  args,
  {
    cwd,
    env,
    cliBinPath = CLI_BIN_PATH,
    timeoutMs = 30_000,
    stdin,
    trackChild,
    signal,
    spawnFn = spawn,
    exitCloseDrainMs = 500,
  } = {},
) {
  if (signal?.aborted) {
    return Promise.reject(toAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawnFn(process.execPath, [cliBinPath, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    if (typeof trackChild === "function") {
      trackChild(child, `ipab ${args.join(" ")}`);
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exited = false;
    let exitOutcome = null;
    let killTimer = null;
    let exitCloseTimer = null;

    const cleanupListeners = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (exitCloseTimer) clearTimeout(exitCloseTimer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (exitCode, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (aborted) {
        reject(toAbortError(signal));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      resolve({
        args: [...args],
        exitCode: exitCode ?? -1,
        signal: closeSignal,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    };

    const armPostExitDrain = () => {
      if (settled || !exited || exitCloseTimer || (!timedOut && !aborted)) {
        return;
      }
      // On Windows, inherited stdio handles can delay or prevent `close` after
      // child exit. Bound post-exit drain so timeout/abort never hangs,
      // regardless of whether `exit` occurred before or after timeout/abort.
      exitCloseTimer = setTimeout(
        () => {
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // Ignore stream teardown errors.
          }
          finish(
            exitOutcome?.exitCode ?? null,
            exitOutcome?.exitSignal ?? null,
          );
        },
        Math.max(0, exitCloseDrainMs),
      );
      exitCloseTimer.unref();
    };

    const killChildWithFallback = () => {
      if (exited) return;
      try {
        child.kill(process.platform === "win32" ? undefined : "SIGTERM");
      } catch {
        // Ignore if already exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (!exited && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore if already exited.
            }
          }
        }, 2_000);
        killTimer.unref();
      }
    };

    const onAbort = () => {
      aborted = true;
      if (!exited) {
        killChildWithFallback();
      }
      armPostExitDrain();
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            if (!exited) {
              killChildWithFallback();
            }
            armPostExitDrain();
          }, timeoutMs)
        : null;
    timer?.unref();

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(aborted ? toAbortError(signal) : err);
    });

    child.once("exit", (exitCode, exitSignal) => {
      exited = true;
      exitOutcome = { exitCode, exitSignal };
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      armPostExitDrain();
    });

    child.once("close", (exitCode, closeSignal) => {
      finish(exitCode, closeSignal);
    });

    if (stdin !== undefined) {
      child.stdin.end(stdin);
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Parse stdout of an `execIpab` call as JSON, throwing a clear error on failure.
 */
export function parseJsonStdout(result, label = "ipab command") {
  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to parse JSON stdout from ${label} (exit=${result.exitCode}): ${detail}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      { cause: err },
    );
  }
}

async function createPrivateStateDir(stateDir) {
  if (process.platform !== "win32") {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    return;
  }
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$sec = New-Object System.Security.AccessControl.DirectorySecurity",
    "$sec.SetOwner($sid)",
    "$sec.SetAccessRuleProtection($true, $false)",
    "$inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit",
    "$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)",
    "$sec.AddAccessRule($rule)",
    "[void][System.IO.Directory]::CreateDirectory($env:IPAB_SCENARIO_STATE_DIR, $sec)",
  ].join("\n");
  const systemRoot =
    process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
  const powershellExe = path.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() === "psmodulepath") continue;
    if (value !== undefined) env[key] = value;
  }
  env.IPAB_SCENARIO_STATE_DIR = stateDir;
  await execFileAsync(
    powershellExe,
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    {
      windowsHide: true,
      env,
    },
  );
}

/**
 * Create an isolated temporary root for one scenario run and copy immutable
 * fixtures into a writable workDir.
 */
export async function createScenarioEnvironment({
  scenarioId,
  fixturesDir,
  baseDir = path.join(REPO_ROOT, ".test-work", "scenarios"),
  cliBinPath = CLI_BIN_PATH,
  extraEnv = {},
  trackChild,
  signal,
  onRootCreated,
}) {
  if (signal?.aborted) {
    throw toAbortError(signal);
  }

  const safeId = scenarioId.replace(/[^a-zA-Z0-9._-]/g, "-");
  await mkdir(baseDir, { recursive: true });
  if (signal?.aborted) {
    throw toAbortError(signal);
  }

  const rootDir = await mkdtemp(path.join(baseDir, `${safeId}-`));
  if (typeof onRootCreated === "function") {
    onRootCreated(rootDir);
  }
  if (signal?.aborted) {
    throw toAbortError(signal);
  }

  const homeDir = path.join(rootDir, "home");
  const stateDir = path.join(rootDir, "state");
  const workDir = path.join(rootDir, "work");
  const blocksDir = path.join(rootDir, "blocks");
  const storeConfigPath = path.join(rootDir, "store.json");

  await mkdir(homeDir, { recursive: true });
  await createPrivateStateDir(stateDir);
  await mkdir(workDir, { recursive: true });
  await mkdir(blocksDir, { recursive: true });

  await writeFile(
    storeConfigPath,
    JSON.stringify({ backend: "local", dataDir: blocksDir }),
    "utf8",
  );

  if (signal?.aborted) {
    throw toAbortError(signal);
  }

  if (fixturesDir && (await pathExists(fixturesDir))) {
    await cp(fixturesDir, workDir, { recursive: true });
  }

  const env = buildIsolatedEnv({
    homeDir,
    stateDir,
    storeConfigPath,
    extraEnv,
  });

  const runIpab = (args, opts = {}) =>
    execIpab(args, {
      cwd: opts.cwd ?? workDir,
      env: opts.env ?? env,
      cliBinPath,
      timeoutMs: opts.timeoutMs ?? 30_000,
      stdin: opts.stdin,
      trackChild: opts.trackChild ?? trackChild,
      signal: opts.signal,
    });

  return {
    scenarioId,
    rootDir,
    homeDir,
    stateDir,
    workDir,
    blocksDir,
    storeConfigPath,
    env,
    cliBinPath,
    execIpab: runIpab,
  };
}

/**
 * State machine for tracking the temporary root directory and in-flight
 * `prepare` Promise for a scenario run.
 * - `trackPrepare(...)` records the active `prepare` Promise so cleanup can
 *   wait for an unfinished `prepare` within the independent cleanup budget.
 * - If `onRootCreated(dir)` arrives after `cleanup` has already started or
 *   finished (for example after a prepare timeout settle window), immediately
 *   performs compensating deletion and records a cleanup error.
 */
export function createTempRootTracker({ removeRootFn } = {}) {
  let rootDir = null;
  let cleanupStarted = false;
  let preparePromise = null;
  let prepareSettled = false;
  let postPrepareCompensationScheduled = false;
  const lateRoots = [];
  const lateErrors = [];
  const pendingCompensations = new Set();

  const removeDir = async (dir) => {
    if (typeof removeRootFn === "function") {
      await removeRootFn(dir);
    } else {
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  };

  function trackPrepare(fnOrPromise) {
    prepareSettled = false;
    postPrepareCompensationScheduled = false;
    const rawPromise =
      typeof fnOrPromise === "function"
        ? Promise.resolve().then(() => fnOrPromise())
        : Promise.resolve(fnOrPromise);
    preparePromise = rawPromise.then(
      () => {
        prepareSettled = true;
      },
      () => {
        prepareSettled = true;
      },
    );
    return rawPromise;
  }

  function schedulePostPrepareBackgroundCompensation() {
    if (
      postPrepareCompensationScheduled ||
      preparePromise === null ||
      prepareSettled
    ) {
      return;
    }
    postPrepareCompensationScheduled = true;
    preparePromise.finally(() => {
      const dirsToClean = new Set(lateRoots);
      if (rootDir !== null) {
        dirsToClean.add(rootDir);
      }
      for (const dir of dirsToClean) {
        void removeDir(dir).catch(() => {
          // Best-effort background compensation after cleanup budget already failed.
        });
      }
    });
  }

  function onRootCreated(dir) {
    if (typeof dir !== "string" || dir.length === 0) return;
    if (!cleanupStarted) {
      rootDir = dir;
      return;
    }

    lateRoots.push(dir);
    lateErrors.push(
      `Late temporary root directory created after cleanup started (compensated): ${dir}`,
    );

    const runCompensation = () =>
      removeDir(dir)
        .catch((err) => {
          lateErrors.push(
            `Failed to compensate late temporary root directory ${dir}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        })
        .finally(() => {
          pendingCompensations.delete(compensation);
        });

    const compensation =
      preparePromise !== null && !prepareSettled
        ? preparePromise.then(runCompensation)
        : runCompensation();
    pendingCompensations.add(compensation);
  }

  function markCleanupStarted() {
    cleanupStarted = true;
    return rootDir;
  }

  async function waitWithBudget(waitFn, { timeoutMs, signal } = {}) {
    if (signal?.aborted) {
      return false;
    }
    if (timeoutMs === undefined && !signal) {
      await waitFn();
      return true;
    }
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      return false;
    }

    let timer = null;
    let onAbort = null;
    let timedOut = false;

    const budgetPromise = new Promise((resolve) => {
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          resolve("timeout");
        }, timeoutMs);
      }
      if (signal) {
        onAbort = () => {
          timedOut = true;
          resolve("abort");
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    try {
      const outcome = await Promise.race([
        waitFn().then(() => "done"),
        budgetPromise,
      ]);
      return outcome === "done" && !timedOut;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async function waitForPrepare({ timeoutMs, signal } = {}) {
    const budgetErrors = [];
    if (preparePromise !== null && !prepareSettled) {
      const settled = await waitWithBudget(() => preparePromise, {
        timeoutMs,
        signal,
      });
      if (!settled && !prepareSettled) {
        schedulePostPrepareBackgroundCompensation();
        const budgetLabel =
          timeoutMs !== undefined ? `${String(timeoutMs)}ms` : "cleanup";
        budgetErrors.push(
          `In-flight prepare did not settle within cleanup budget (${budgetLabel}); any registered or late temporary root directory will be compensated in background once prepare finishes`,
        );
      }
    }
    return budgetErrors;
  }

  async function waitForCompensations({
    timeoutMs,
    signal,
    skipPrepareWait = false,
  } = {}) {
    const startMs = Date.now();
    const budgetErrors = [];

    const remainingTimeout = () => {
      if (timeoutMs === undefined) return undefined;
      return Math.max(0, timeoutMs - (Date.now() - startMs));
    };

    if (!skipPrepareWait && preparePromise !== null && !prepareSettled) {
      const prepareBudgetErrors = await waitForPrepare({
        timeoutMs: remainingTimeout(),
        signal,
      });
      budgetErrors.push(...prepareBudgetErrors);
    }

    if (pendingCompensations.size > 0) {
      const drained = await waitWithBudget(
        async () => {
          while (pendingCompensations.size > 0) {
            await Promise.all([...pendingCompensations]);
          }
        },
        {
          timeoutMs: remainingTimeout(),
          signal,
        },
      );
      if (!drained && pendingCompensations.size > 0) {
        const budgetLabel =
          timeoutMs !== undefined ? `${String(timeoutMs)}ms` : "cleanup";
        budgetErrors.push(
          `Compensating deletion for late temporary root directory did not finish within cleanup budget (${budgetLabel})`,
        );
      }
    }

    return [...lateErrors, ...budgetErrors];
  }

  return {
    trackPrepare,
    onRootCreated,
    markCleanupStarted,
    waitForPrepare,
    waitForCompensations,
    getRootDir: () => rootDir,
    isCleanupStarted: () => cleanupStarted,
    isPreparePending: () => preparePromise !== null && !prepareSettled,
    getLateRoots: () => [...lateRoots],
    getLateErrors: () => [...lateErrors],
  };
}

/**
 * Execute tracked scenario cleanup within its independent budget:
 * 1. Marks cleanup started and waits FIRST (within cleanup budget) for any
 *    still-in-flight `prepare` Promise to converge so late `mkdir`/writes into
 *    an already-registered rootDir cannot recreate the directory after deletion.
 * 2. Performs final deletion via primary ownership or fallback rootDir.
 * 3. Drains any late-root compensating deletions within the remaining cleanup
 *    budget.
 * 4. Throws a structured CleanupError whenever `prepare` fails to converge
 *    within budget (after registering background compensation), late roots occur,
 *    or compensation fails — never returning `ok: true`.
 */
export async function runTrackedScenarioCleanup({
  ctx = null,
  ownershipRef = null,
  rootTracker,
  cleanupBudgetMs = 15_000,
  signal,
  createFallbackOwnership,
  createCleanupError,
}) {
  const cleanupStart = Date.now();
  const createdRootDir = rootTracker.markCleanupStarted();

  const prepareSafetyMarginMs = Math.min(
    200,
    Math.floor(cleanupBudgetMs * 0.25),
  );
  const prepareWaitBudgetMs = Math.max(
    0,
    cleanupBudgetMs - prepareSafetyMarginMs,
  );
  const prepareErrors = await rootTracker.waitForPrepare({
    timeoutMs: prepareWaitBudgetMs,
    signal,
  });

  const owner = ctx?.ownership ?? ownershipRef;
  const elapsedAfterPrepareMs = Date.now() - cleanupStart;
  const primaryBudgetMs = Math.max(1, cleanupBudgetMs - elapsedAfterPrepareMs);
  let result = null;
  let primaryError = null;

  try {
    if (owner) {
      result = await owner.cleanup({ timeoutMs: primaryBudgetMs, signal });
    } else if (
      createdRootDir &&
      typeof createFallbackOwnership === "function"
    ) {
      const fallbackOwnership = createFallbackOwnership(createdRootDir);
      result = await fallbackOwnership.cleanup({
        timeoutMs: primaryBudgetMs,
        signal,
      });
    }
  } catch (err) {
    primaryError = err instanceof Error ? err : new Error(String(err));
    if (err && typeof err === "object" && "details" in err) {
      result = err.details;
    }
  }

  const elapsedMs = Date.now() - cleanupStart;
  const safetyMarginMs = Math.min(50, Math.floor(cleanupBudgetMs * 0.1));
  const remainingMs = Math.max(0, cleanupBudgetMs - elapsedMs - safetyMarginMs);
  const compensationErrors = await rootTracker.waitForCompensations({
    timeoutMs: remainingMs,
    signal,
    skipPrepareWait: true,
  });
  const lateErrors = [...prepareErrors, ...compensationErrors];

  if (lateErrors.length > 0) {
    const mergedErrors = [
      ...(result?.errors ?? (primaryError ? [primaryError.message] : [])),
      ...lateErrors,
    ];
    const details = {
      ok: false,
      errors: mergedErrors,
      hostStopAttempted: result?.hostStopAttempted ?? false,
      hostStopExitCode: result?.hostStopExitCode ?? null,
      stoppedPids: result?.stoppedPids ?? [],
      killedPids: result?.killedPids ?? [],
      residualPids: result?.residualPids ?? [],
      removedRootDir: result?.removedRootDir ?? false,
      durationMs: Date.now() - cleanupStart,
    };
    const message = `Scenario cleanup failed: ${mergedErrors.join("; ")}`;
    if (typeof createCleanupError === "function") {
      throw createCleanupError(message, details);
    }
    const err = new Error(message);
    err.name = "CleanupError";
    err.details = details;
    throw err;
  }

  if (primaryError !== null) {
    throw primaryError;
  }
  return result;
}

/**
 * Bind a phase `AbortSignal` and `recorder` to a scenario context so every
 * business phase (`run`, `observe`, `invariants`) uniformly enforces the phase
 * abort signal on `ctx.execIpab(...)` even when callers omit `opts.signal`.
 */
export function bindPhaseContext(ctx, phaseLabel, { signal, recorder } = {}) {
  return {
    ...ctx,
    signal,
    execIpab: async (args, opts = {}) => {
      const combinedSignal =
        signal && opts?.signal
          ? AbortSignal.any([signal, opts.signal])
          : (signal ?? opts?.signal);
      recorder?.setLastAction(
        phaseLabel
          ? `${phaseLabel}: ipab ${args.join(" ")}`
          : `ipab ${args.join(" ")}`,
      );
      const res = await ctx.execIpab(args, {
        ...opts,
        signal: combinedSignal,
      });
      recorder?.recordCommandOutput(res);
      return res;
    },
  };
}
