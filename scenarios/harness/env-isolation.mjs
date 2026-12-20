import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
 * Inherits the vitest.setup.ts contract (TASK_CONTENT_CONFIG + IPAB_STATE_DIR)
 * and isolates HOME / USERPROFILE / XDG_* with an explicit host-env whitelist.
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
  } = {},
) {
  if (signal?.aborted) {
    return Promise.reject(toAbortError(signal));
  }

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [cliBinPath, ...args], {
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
    let killTimer = null;

    const killChildWithFallback = () => {
      try {
        child.kill(process.platform === "win32" ? undefined : "SIGTERM");
      } catch {
        // Ignore if already exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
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
      killChildWithFallback();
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
            killChildWithFallback();
          }, timeoutMs)
        : null;
    timer?.unref();

    const cleanupListeners = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    child.once("error", (err) => {
      cleanupListeners();
      reject(aborted ? toAbortError(signal) : err);
    });

    child.once("close", (exitCode, closeSignal) => {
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
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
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
 * State machine for tracking the temporary root directory created during
 * `prepare`. If `onRootCreated(dir)` arrives after `cleanup` has already
 * started or finished (for example after a prepare timeout settle window),
 * immediately performs compensating deletion and records a cleanup error.
 */
export function createTempRootTracker({ removeRootFn } = {}) {
  let rootDir = null;
  let cleanupStarted = false;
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

    const compensation = removeDir(dir)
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
    pendingCompensations.add(compensation);
  }

  function markCleanupStarted() {
    cleanupStarted = true;
    return rootDir;
  }

  async function waitForCompensations() {
    while (pendingCompensations.size > 0) {
      await Promise.all([...pendingCompensations]);
    }
    return [...lateErrors];
  }

  return {
    onRootCreated,
    markCleanupStarted,
    waitForCompensations,
    getRootDir: () => rootDir,
    isCleanupStarted: () => cleanupStarted,
    getLateRoots: () => [...lateRoots],
    getLateErrors: () => [...lateErrors],
  };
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
