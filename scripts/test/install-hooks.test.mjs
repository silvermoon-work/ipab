import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { installPrePushHook, PRE_PUSH_LAUNCHER } from "../install-hooks.mjs";
import { runPrepare } from "../prepare.mjs";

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
  const dir = await mkdtemp(join(tmpdir(), "ipab-hooks-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function initGitRepo(cwd) {
  execFileSync("git", ["init", "--quiet"], {
    cwd,
    stdio: "ignore",
    windowsHide: true,
  });
}

describe("scripts/install-hooks.mjs and scripts/prepare.mjs", () => {
  test("installs pre-push launcher in a standard git repository and is idempotent", async () => {
    await withTempDir(async (repoDir) => {
      initGitRepo(repoDir);
      const logger = createCaptureLogger();

      const first = await runPrepare({ root: repoDir, env: {}, logger });
      assert.equal(first.status, "installed");
      const hookPath = join(repoDir, ".git", "hooks", "pre-push");
      assert.equal(await readFile(hookPath, "utf8"), PRE_PUSH_LAUNCHER);

      const second = await installPrePushHook({
        root: repoDir,
        soft: false,
        logger,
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
        stdio: "ignore",
        windowsHide: true,
      });

      const logger = createCaptureLogger();
      const softResult = await runPrepare({ root: repoDir, env: {}, logger });
      assert.equal(softResult.status, "skipped");
      assert.equal(softResult.reason, "custom-hooks-path");
      assert.equal(softResult.hooksPath, ".custom-hooks");
      assert.equal(logger.warnings.length, 1);
      assert.match(logger.warnings[0], /core\.hooksPath/);

      await assert.rejects(
        () => installPrePushHook({ root: repoDir, soft: false, logger }),
        /core\.hooksPath/,
      );
    });
  });

  test("soft-skips and preserves existing third-party pre-push hook during prepare, fails closed on explicit install-hooks", async () => {
    await withTempDir(async (repoDir) => {
      initGitRepo(repoDir);
      const hooksDir = join(repoDir, ".git", "hooks");
      const hookPath = join(hooksDir, "pre-push");
      const customContent = "#!/bin/sh\necho custom-hook\n";
      await mkdir(hooksDir, { recursive: true });
      await writeFile(hookPath, customContent, "utf8");

      const logger = createCaptureLogger();
      const softResult = await runPrepare({ root: repoDir, env: {}, logger });
      assert.equal(softResult.status, "skipped");
      assert.equal(softResult.reason, "existing-hook");
      assert.equal(await readFile(hookPath, "utf8"), customContent);
      assert.equal(logger.warnings.length, 1);
      assert.match(logger.warnings[0], /existing pre-push hook/i);

      await assert.rejects(
        () => installPrePushHook({ root: repoDir, soft: false, logger }),
        /existing pre-push hook/i,
      );
      assert.equal(await readFile(hookPath, "utf8"), customContent);
    });
  });

  test("soft-skips in non-git directory during prepare, fails closed on explicit install-hooks", async () => {
    await withTempDir(async (nonGitDir) => {
      const logger = createCaptureLogger();
      const softResult = await runPrepare({
        root: nonGitDir,
        env: {},
        logger,
      });
      assert.equal(softResult.status, "skipped");
      assert.equal(softResult.reason, "not-a-git-repo");
      assert.equal(logger.warnings.length, 1);

      await assert.rejects(
        () => installPrePushHook({ root: nonGitDir, soft: false, logger }),
        /not a Git working tree/i,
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
      { encoding: "utf8", shell: false, windowsHide: true },
    );
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /Usage: pnpm install-hooks/);

    const ciRes = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "prepare.mjs")],
      {
        encoding: "utf8",
        shell: false,
        env: { ...process.env, CI: "1" },
        windowsHide: true,
      },
    );
    assert.equal(ciRes.status, 0, ciRes.stderr);
    assert.match(ciRes.stdout, /Skipping Git hook installation in CI/);
  });
});
