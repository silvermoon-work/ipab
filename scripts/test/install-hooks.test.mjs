import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { installPrePushHook, PRE_PUSH_LAUNCHER } from "../install-hooks.mjs";
import { runPrepare } from "../prepare.mjs";
import {
  createBoundIsolatedGitRunner,
  createCleanGitEnv,
  GIT_ENV_VARS_TO_STRIP,
} from "./git-test-env.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function createCaptureLogger() {
  const logs = [];
  const warnings = [];
  return {
    logs,
    warnings,
    log(message) {
      logs.push(String(message));
    },
    warn(message) {
      warnings.push(String(message));
    },
  };
}

async function withTempDir(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ipab-hooks-test-")));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function initGitRepo(cwd) {
  execFileSync("git", ["init", "--quiet"], {
    cwd,
    env: createCleanGitEnv(dirname(cwd)),
    stdio: "ignore",
  });
}

describe("scripts/install-hooks.mjs and scripts/prepare.mjs", () => {
  test("installs pre-push launcher in a standard git repository and is idempotent", async () => {
    await withTempDir(async (repoDir) => {
      initGitRepo(repoDir);
      const gitRunner = createBoundIsolatedGitRunner(repoDir);
      const logger = createCaptureLogger();

      const first = await runPrepare({
        root: repoDir,
        env: {},
        logger,
        gitRunner,
      });
      assert.equal(first.status, "installed");
      const hookPath = join(repoDir, ".git", "hooks", "pre-push");
      assert.equal(await readFile(hookPath, "utf8"), PRE_PUSH_LAUNCHER);

      const second = await installPrePushHook({
        root: repoDir,
        soft: false,
        logger,
        gitRunner,
      });
      assert.equal(second.status, "installed");
      assert.equal(await readFile(hookPath, "utf8"), PRE_PUSH_LAUNCHER);
    });
  });

  test("soft-skips on custom core.hooksPath during prepare, fails closed on explicit install-hooks", async () => {
    await withTempDir(async (repoDir) => {
      initGitRepo(repoDir);
      execFileSync("git", ["config", "core.hooksPath", ".custom-hooks"], {
        cwd: repoDir,
        env: createCleanGitEnv(dirname(repoDir)),
        stdio: "ignore",
      });
      const gitRunner = createBoundIsolatedGitRunner(repoDir);

      const logger = createCaptureLogger();
      const softResult = await runPrepare({
        root: repoDir,
        env: {},
        logger,
        gitRunner,
      });
      assert.equal(softResult.status, "skipped");
      assert.equal(softResult.reason, "custom-hooks-path");
      assert.equal(softResult.hooksPath, ".custom-hooks");
      assert.equal(logger.warnings.length, 1);
      assert.match(logger.warnings[0], /core\.hooksPath/);

      await assert.rejects(
        () =>
          installPrePushHook({ root: repoDir, soft: false, logger, gitRunner }),
        /core\.hooksPath/,
      );
    });
  });

  test("soft-skips and preserves existing third-party pre-push hook during prepare, fails closed on explicit install-hooks", async () => {
    await withTempDir(async (repoDir) => {
      initGitRepo(repoDir);
      const gitRunner = createBoundIsolatedGitRunner(repoDir);
      const hooksDir = join(repoDir, ".git", "hooks");
      const hookPath = join(hooksDir, "pre-push");
      const customContent = "#!/bin/sh\necho custom-hook\n";
      await mkdir(hooksDir, { recursive: true });
      await writeFile(hookPath, customContent, "utf8");

      const logger = createCaptureLogger();
      const softResult = await runPrepare({
        root: repoDir,
        env: {},
        logger,
        gitRunner,
      });
      assert.equal(softResult.status, "skipped");
      assert.equal(softResult.reason, "existing-hook");
      assert.equal(await readFile(hookPath, "utf8"), customContent);
      assert.equal(logger.warnings.length, 1);
      assert.match(logger.warnings[0], /existing pre-push hook/i);

      await assert.rejects(
        () =>
          installPrePushHook({ root: repoDir, soft: false, logger, gitRunner }),
        /existing pre-push hook/i,
      );
      assert.equal(await readFile(hookPath, "utf8"), customContent);
    });
  });

  test("soft-skips in non-git directory during prepare, fails closed on explicit install-hooks", async () => {
    await withTempDir(async (nonGitDir) => {
      const gitRunner = createBoundIsolatedGitRunner(nonGitDir);
      const logger = createCaptureLogger();
      const softResult = await runPrepare({
        root: nonGitDir,
        env: {},
        logger,
        gitRunner,
      });
      assert.equal(softResult.status, "skipped");
      assert.equal(softResult.reason, "not-a-git-repo");
      assert.equal(logger.warnings.length, 1);

      await assert.rejects(
        () =>
          installPrePushHook({
            root: nonGitDir,
            soft: false,
            logger,
            gitRunner,
          }),
        /not a Git working tree/i,
      );
    });
  });

  test("isolates git environment from inherited hook GIT_* variables", async () => {
    await withTempDir(async (repoDir) => {
      initGitRepo(repoDir);
      const pollutedEnv = {
        ...process.env,
        GIT_DIR: join(REPO_ROOT, ".git"),
        GIT_WORK_TREE: REPO_ROOT,
        GIT_COMMON_DIR: join(REPO_ROOT, ".git"),
        GIT_INDEX_FILE: join(REPO_ROOT, ".git", "index"),
        GIT_OBJECT_DIRECTORY: join(REPO_ROOT, ".git", "objects"),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(REPO_ROOT, ".git", "objects"),
        GIT_PREFIX: "scripts/",
        GIT_SUPER_PREFIX: "super/",
        GIT_NAMESPACE: "leaked",
        GIT_CONFIG_PARAMETERS: "'core.hooksPath=.poisoned-hooks'",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: ".poisoned-hooks",
      };
      const cleaned = createCleanGitEnv(dirname(repoDir), pollutedEnv);
      for (const key of GIT_ENV_VARS_TO_STRIP) {
        assert.equal(cleaned[key], undefined);
      }
      assert.equal(cleaned.GIT_CONFIG_KEY_0, undefined);
      assert.equal(cleaned.GIT_CONFIG_VALUE_0, undefined);
      assert.equal(cleaned.GIT_CEILING_DIRECTORIES, dirname(repoDir));

      const gitRunner = createBoundIsolatedGitRunner(
        repoDir,
        dirname(repoDir),
        pollutedEnv,
      );
      const logger = createCaptureLogger();
      const result = await installPrePushHook({
        root: repoDir,
        soft: false,
        logger,
        gitRunner,
      });
      assert.equal(result.status, "installed");
      assert.equal(
        result.destination,
        join(repoDir, ".git", "hooks", "pre-push"),
      );
    });
  });

  test("skips hook installation when CI env is set", async () => {
    const logger = createCaptureLogger();
    const result = await runPrepare({ env: { CI: "true" }, logger });
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "ci");
    assert.match(logger.logs[0], /Skipping Git hook installation in CI/);
  });

  test("CLI entrypoints respond cleanly to --help and CI=1", () => {
    const helpRes = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "install-hooks.mjs"), "--help"],
      { encoding: "utf8", shell: false, env: createCleanGitEnv() },
    );
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /Usage: pnpm install-hooks/);

    const ciRes = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "prepare.mjs")],
      {
        encoding: "utf8",
        shell: false,
        env: { ...createCleanGitEnv(), CI: "1" },
      },
    );
    assert.equal(ciRes.status, 0, ciRes.stderr);
    assert.match(ciRes.stdout, /Skipping Git hook installation in CI/);
  });
});
