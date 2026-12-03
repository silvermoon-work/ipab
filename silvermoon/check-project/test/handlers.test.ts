import { execFile } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CheckpointHandlerContext } from "@ipab/check-spec/bundle";
import {
  checkBranch,
  checkPreCommit,
  checkRepository,
  checkSilvermoonFolder,
  type ProjectCheckInput,
  type RepositoryOutput,
  type SilvermoonFolderOutput,
} from "../src/index.js";
import {
  absent,
  observeRepository,
  protectedPath,
  readRepository,
} from "../src/repository.js";

const execFileAsync = promisify(execFile);
const testWorkRoot = fileURLToPath(new URL("../.test-work", import.meta.url));
const createdDirs: string[] = [];

const VALID_HOOK =
  "#!/bin/sh\n" +
  "# BEGIN Silvermoon check-changes\n" +
  "silvermoon check-changes --staged || exit $?\n" +
  "# END Silvermoon check-changes\n" +
  "echo existing-hook-logic\n";

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(testWorkRoot, { recursive: true });
  const dir = await mkdtemp(join(testWorkRoot, prefix));
  createdDirs.push(dir);
  return dir;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "gc.auto=0", "-c", "core.fsmonitor=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test User",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test User",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  return stdout.trimEnd();
}

function makeContext(
  checkpointId: string,
  outputs: Record<string, unknown> = {},
): CheckpointHandlerContext {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    checkpoint: { id: checkpointId },
    outputOf<T>(id: string): T {
      if (!(id in outputs)) {
        throw new Error(`Missing output for ${id}`);
      }
      return outputs[id] as T;
    },
  };
}

interface ProjectFixtureTemplate {
  readonly root: string;
  readonly bareRemote: string;
  readonly repoRoot: string;
}

let baseTemplate: ProjectFixtureTemplate | undefined;

async function buildBaseProjectTemplate(): Promise<ProjectFixtureTemplate> {
  await mkdir(testWorkRoot, { recursive: true });
  const root = await mkdtemp(join(testWorkRoot, "project-template-"));
  const bareRemote = join(root, "remote.git");
  const repoRoot = join(root, "repo");
  await mkdir(bareRemote, { recursive: true });
  await mkdir(repoRoot, { recursive: true });

  await Promise.all([
    runGit(bareRemote, ["init", "--bare", "--initial-branch=main"]),
    runGit(repoRoot, ["init", "--initial-branch=main"]),
  ]);
  await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);

  const configText = [
    "version: 2",
    "primaryRepository: example/project",
    "primaryBranch: main",
    "preferredLanguage: zh-CN",
    "",
  ].join("\n");
  await mkdir(join(repoRoot, ".silvermoon"), { recursive: true });
  await writeFile(join(repoRoot, ".silvermoon", "config.yaml"), configText);

  await runGit(repoRoot, ["add", "."]);
  await runGit(repoRoot, ["commit", "-m", "initial project"]);
  await runGit(repoRoot, ["push", "-u", "origin", "main"]);

  return { root, bareRemote, repoRoot };
}

async function createProjectFixture() {
  if (!baseTemplate) {
    baseTemplate = await buildBaseProjectTemplate();
  }
  const root = await makeTempDir("project-fixture-");
  const bareRemote = join(root, "remote.git");
  const repoRoot = join(root, "repo");
  await Promise.all([
    cp(baseTemplate.bareRemote, bareRemote, { recursive: true }),
    cp(baseTemplate.repoRoot, repoRoot, { recursive: true }),
  ]);
  const gitConfigPath = join(repoRoot, ".git", "config");
  const gitConfig = await readFile(gitConfigPath, "utf8");
  await writeFile(
    gitConfigPath,
    gitConfig.replace(
      /^\turl = .*$/m,
      `\turl = ${bareRemote.replaceAll("\\", "/")}`,
    ),
  );

  return { bareRemote, repoRoot };
}

beforeAll(async () => {
  baseTemplate = await buildBaseProjectTemplate();
}, 30_000);

afterEach(async () => {
  delete process.env.SILVERMOON_CHECK_LOCAL_REMOTE;
  delete process.env.SILVERMOON_CHECK_REFRESH;
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

afterAll(async () => {
  if (baseTemplate) {
    await rm(baseTemplate.root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    baseTemplate = undefined;
  }
});

describe(
  "silvermoon-project-check handlers",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    it("checks repository root and attached branch before worktree cleanliness", async () => {
      const fixture = await createProjectFixture();
      const input: ProjectCheckInput = { repoRoot: fixture.repoRoot };

      const ok = await checkRepository(input, makeContext("repository"));
      expect(ok.pass).toBe(true);

      // Dirty worktree still passes repository so local config/hook can be pre-checked during onboarding
      await writeFile(join(fixture.repoRoot, "dirty.txt"), "x\n");
      const dirtyRepo = await checkRepository(input, makeContext("repository"));
      expect(dirtyRepo.pass).toBe(true);
      await rm(join(fixture.repoRoot, "dirty.txt"));

      // Detached HEAD fails repository-branch-attached
      const head = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
      await runGit(fixture.repoRoot, ["checkout", "--detach", head]);
      const detached = await checkRepository(input, makeContext("repository"));
      expect(detached.pass).toBe(false);
      if (!detached.pass) {
        expect(detached.problems[0].code).toBe("repository-branch-attached");
      }

      // Subdirectory fails repository-root-valid
      const subdir = await checkRepository(
        { repoRoot: join(fixture.repoRoot, ".silvermoon") },
        makeContext("repository"),
      );
      expect(subdir.pass).toBe(false);
      if (!subdir.pass) {
        expect(subdir.problems[0].code).toBe("repository-root-valid");
      }
    });

    it("checks silvermoon-folder, pre-commit hook, and branch synchronization in local-first order", async () => {
      const fixture = await createProjectFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
      const input: ProjectCheckInput = { repoRoot: fixture.repoRoot };

      const repoRes = await checkRepository(input, makeContext("repository"));
      expect(repoRes.pass).toBe(true);
      if (!repoRes.pass) throw new Error("expected repository pass");
      const repoOut = repoRes.output as RepositoryOutput;

      // silvermoon-folder passes even before .silvermoon/i exists
      const folderRes = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", { repository: repoOut }),
      );
      expect(folderRes.pass).toBe(true);
      if (!folderRes.pass) throw new Error("expected folder pass");
      const folderOut = folderRes.output as SilvermoonFolderOutput;

      // Missing pre-commit hook fails pre-commit-hook-configured
      const missingHook = await checkPreCommit(
        input,
        makeContext("pre-commit", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      expect(missingHook.pass).toBe(false);
      if (!missingHook.pass) {
        expect(missingHook.problems[0].code).toBe("pre-commit-hook-configured");
      }

      // Non-fail-closed hook (e.g. || true) fails pre-commit-hook-configured
      const hookFile = join(fixture.repoRoot, ".git", "hooks", "pre-commit");
      await writeFile(
        hookFile,
        "#!/bin/sh\nsilvermoon check-changes --staged || true\n",
      );
      if (process.platform !== "win32") await chmod(hookFile, 0o755);
      const weakHook = await checkPreCommit(
        input,
        makeContext("pre-commit", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      expect(weakHook.pass).toBe(false);
      if (!weakHook.pass) {
        expect(weakHook.problems[0].code).toBe("pre-commit-hook-configured");
      }

      // Valid fail-closed hook with preserved trailing logic passes
      await writeFile(hookFile, VALID_HOOK);
      if (process.platform !== "win32") await chmod(hookFile, 0o755);
      const validHook = await checkPreCommit(
        input,
        makeContext("pre-commit", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      expect(validHook).toEqual({ pass: true, output: undefined });

      // Dirty worktree fails repository-worktree-clean in branch checkpoint
      await writeFile(join(fixture.repoRoot, "dirty.txt"), "x\n");
      const dirtyBranch = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
          "pre-commit": undefined,
        }),
      );
      expect(dirtyBranch.pass).toBe(false);
      if (!dirtyBranch.pass) {
        expect(dirtyBranch.problems[0].code).toBe("repository-worktree-clean");
      }
      await rm(join(fixture.repoRoot, "dirty.txt"));

      const branchRes = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
          "pre-commit": undefined,
        }),
      );
      expect(branchRes.pass).toBe(true);

      // Respects core.hooksPath override
      const customHooksDir = join(fixture.repoRoot, ".githooks");
      await mkdir(customHooksDir, { recursive: true });
      await runGit(fixture.repoRoot, ["config", "core.hooksPath", ".githooks"]);
      const missingCustom = await checkPreCommit(
        input,
        makeContext("pre-commit", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      expect(missingCustom.pass).toBe(false);

      const customHookFile = join(customHooksDir, "pre-commit");
      await writeFile(
        customHookFile,
        process.platform === "win32"
          ? VALID_HOOK.replaceAll("\n", "\r\n")
          : VALID_HOOK,
      );
      if (process.platform !== "win32") await chmod(customHookFile, 0o755);
      const validCustom = await checkPreCommit(
        input,
        makeContext("pre-commit", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      expect(validCustom).toEqual({ pass: true, output: undefined });
    });

    it("rejects invalid silvermoon-folder ideas path and unsynchronized branch", async () => {
      const fixture = await createProjectFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
      const input: ProjectCheckInput = { repoRoot: fixture.repoRoot };

      // Create an unpushed commit -> branch fails branch-primary-synchronized
      await writeFile(join(fixture.repoRoot, "README.md"), "# hello\n");
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "local commit"]);

      const repoRes = await checkRepository(input, makeContext("repository"));
      expect(repoRes.pass).toBe(true);
      if (!repoRes.pass) throw new Error("expected repo pass");
      const repoOut = repoRes.output as RepositoryOutput;

      const folderRes = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", { repository: repoOut }),
      );
      expect(folderRes.pass).toBe(true);
      if (!folderRes.pass) throw new Error("expected folder pass");
      const folderOut = folderRes.output as SilvermoonFolderOutput;

      const unsynced = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
          "pre-commit": undefined,
        }),
      );
      expect(unsynced.pass).toBe(false);
      if (!unsynced.pass) {
        expect(unsynced.problems[0].code).toBe("branch-primary-synchronized");
      }

      // Push and then make .silvermoon/i a regular file -> fails silvermoon-folder-ideas-directory-valid
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);
      const branchRes = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
          "pre-commit": undefined,
        }),
      );
      expect(branchRes.pass).toBe(true);

      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "i"),
        "not-a-dir\n",
      );
      const badIdeas = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repoOut,
        }),
      );
      expect(badIdeas.pass).toBe(false);
      if (!badIdeas.pass) {
        expect(badIdeas.problems[0].code).toBe(
          "silvermoon-folder-ideas-directory-valid",
        );
      }
    });

    it("covers missing/invalid repoRoot, branch error paths, silvermoon-folder errors, and repository helpers", async () => {
      // Missing repoRoot
      const missingRoot = await checkRepository(
        { repoRoot: "" },
        makeContext("repository"),
      );
      expect(missingRoot.pass).toBe(false);
      if (!missingRoot.pass) {
        expect(missingRoot.problems[0].code).toBe("repository-root-valid");
      }

      // Non-existent repoRoot
      const nonExistent = await checkRepository(
        { repoRoot: join(testWorkRoot, "does-not-exist-xyz") },
        makeContext("repository"),
      );
      expect(nonExistent.pass).toBe(false);
      if (!nonExistent.pass) {
        expect(nonExistent.problems[0].code).toBe("repository-root-valid");
      }

      // Non-git directory
      const nonGit = await makeTempDir("non-git-");
      const nonGitRes = await checkRepository(
        { repoRoot: nonGit },
        makeContext("repository"),
      );
      expect(nonGitRes.pass).toBe(false);
      if (!nonGitRes.pass) {
        expect(nonGitRes.problems[0].code).toBe("repository-root-valid");
      }

      const fixture = await createProjectFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
      const input: ProjectCheckInput = { repoRoot: fixture.repoRoot };

      const repoRes = await checkRepository(input, makeContext("repository"));
      if (!repoRes.pass) throw new Error("expected repo pass");
      const repoOut = repoRes.output as RepositoryOutput;

      // SILVERMOON_CHECK_REFRESH=0 skips fetch
      process.env.SILVERMOON_CHECK_REFRESH = "0";
      const noRefreshRes = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
      );
      expect(noRefreshRes.pass).toBe(true);
      delete process.env.SILVERMOON_CHECK_REFRESH;

      // Repository helpers: staged, HEAD, invalid snapshot, protectedPath, absent
      const stagedRepo = await readRepository(fixture.repoRoot, "staged");
      expect(stagedRepo.config.primaryRepository).toBe("example/project");
      const headRepo = await readRepository(fixture.repoRoot, "HEAD");
      expect(headRepo.config.primaryBranch).toBe("main");
      await expect(
        readRepository(fixture.repoRoot, "invalid-ref"),
      ).rejects.toThrow(/Use HEAD/);
      await expect(
        protectedPath(fixture.repoRoot, join(fixture.repoRoot, "..", "escape")),
      ).rejects.toThrow(/escapes/);
      await expect(
        protectedPath(
          fixture.repoRoot,
          join(fixture.repoRoot, ".silvermoon", "missing.yaml"),
          true,
        ),
      ).resolves.toBeUndefined();
      expect(await absent(join(fixture.repoRoot, ".silvermoon", "nope"))).toBe(
        true,
      );
      expect(
        await absent(join(fixture.repoRoot, ".silvermoon", "config.yaml")),
      ).toBe(false);

      // Valid .silvermoon/i directory passes silvermoon-folder
      await mkdir(join(fixture.repoRoot, ".silvermoon", "i"), {
        recursive: true,
      });
      const validFolder = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repoOut,
          branch: noRefreshRes.pass ? noRefreshRes.output : undefined,
        }),
      );
      expect(validFolder.pass).toBe(true);

      // Non-UTF8 pre-commit hook and directory pre-commit hook fail pre-commit-hook-configured
      const hookFile = join(fixture.repoRoot, ".git", "hooks", "pre-commit");
      await writeFile(hookFile, new Uint8Array([0xff, 0xfe]));
      const nonUtf8Hook = await checkPreCommit(
        input,
        makeContext("pre-commit", {
          repository: repoOut,
          "silvermoon-folder": undefined,
        }),
      );
      expect(nonUtf8Hook.pass).toBe(false);
      await rm(hookFile);
      await mkdir(hookFile, { recursive: true });
      const dirHook = await checkPreCommit(
        input,
        makeContext("pre-commit", {
          repository: repoOut,
          "silvermoon-folder": undefined,
        }),
      );
      expect(dirHook.pass).toBe(false);
      await rm(hookFile, { recursive: true });

      // Wrong remote URL fails branch-upstream-aligned
      delete process.env.SILVERMOON_CHECK_LOCAL_REMOTE;
      const wrongRemote = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
      );
      expect(wrongRemote.pass).toBe(false);
      if (!wrongRemote.pass) {
        expect(wrongRemote.problems[0].code).toBe("branch-upstream-aligned");
      }
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;

      // Missing remote primary branch fails branch-primary-present
      await runGit(fixture.bareRemote, [
        "--git-dir=.",
        "symbolic-ref",
        "HEAD",
        "refs/heads/other",
      ]);
      await runGit(fixture.bareRemote, [
        "--git-dir=.",
        "update-ref",
        "-d",
        "refs/heads/main",
      ]);
      const missingPrimary = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
      );
      expect(missingPrimary.pass).toBe(false);
      if (!missingPrimary.pass) {
        expect(missingPrimary.problems[0].code).toBe("branch-primary-present");
      }

      // Restore remote primary branch, test concurrent-edit when worktree is dirty during observeRepository
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);
      await runGit(fixture.bareRemote, [
        "--git-dir=.",
        "symbolic-ref",
        "HEAD",
        "refs/heads/main",
      ]);
      await writeFile(join(fixture.repoRoot, "concurrent.txt"), "dirty\n");
      await expect(
        checkBranch(input, makeContext("branch", { repository: repoOut })),
      ).rejects.toThrow(/Repository changed/);
      const obs = await observeRepository(headRepo, {
        fetch: false,
        localRemote: fixture.bareRemote,
      });
      expect(obs.changes).toContain("concurrent.txt");
      await rm(join(fixture.repoRoot, "concurrent.txt"));

      // Staged rename hits SilvermoonError("git-status") rethrow in checkBranch
      await writeFile(join(fixture.repoRoot, "rename-a.txt"), "same content\n");
      await runGit(fixture.repoRoot, ["add", "rename-a.txt"]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add rename source"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);
      const afterRenameCommit = await runGit(fixture.repoRoot, [
        "rev-parse",
        "HEAD",
      ]);
      await runGit(fixture.repoRoot, ["mv", "rename-a.txt", "rename-b.txt"]);
      await expect(
        checkBranch(
          input,
          makeContext("branch", {
            repository: { root: fixture.repoRoot, head: afterRenameCommit },
          }),
        ),
      ).rejects.toThrow(/Renames, conflicts/);
      await runGit(fixture.repoRoot, ["reset", "--hard", "HEAD"]);

      // Non-existent local remote URL causes non-SilvermoonError rethrow in observeRepository/checkBranch
      const brokenRemote = join(testWorkRoot, "missing-bare-remote.git");
      await runGit(fixture.repoRoot, [
        "remote",
        "set-url",
        "origin",
        brokenRemote,
      ]);
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = brokenRemote;
      await expect(
        checkBranch(
          input,
          makeContext("branch", {
            repository: { root: fixture.repoRoot, head: afterRenameCommit },
          }),
        ),
      ).rejects.toThrow();
      await runGit(fixture.repoRoot, [
        "remote",
        "set-url",
        "origin",
        fixture.bareRemote,
      ]);
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;

      // Unset upstream fails branch-upstream-aligned
      await runGit(fixture.repoRoot, ["branch", "--unset-upstream"]);
      const noUpstream = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
      );
      expect(noUpstream.pass).toBe(false);
      if (!noUpstream.pass) {
        expect(noUpstream.problems[0].code).toBe("branch-upstream-aligned");
      }

      // Invalid config.yaml (bad YAML, non-UTF8, missing) fails branch-silvermoon-config-valid
      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        "version: 1\n",
      );
      const invalidCfg = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
      );
      expect(invalidCfg.pass).toBe(false);
      if (!invalidCfg.pass) {
        expect(invalidCfg.problems[0].code).toBe(
          "branch-silvermoon-config-valid",
        );
      }

      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        new Uint8Array([0xff, 0xfe]),
      );
      const nonUtf8Cfg = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
      );
      expect(nonUtf8Cfg.pass).toBe(false);
      if (!nonUtf8Cfg.pass) {
        expect(nonUtf8Cfg.problems[0].code).toBe(
          "branch-silvermoon-config-valid",
        );
      }

      await rm(join(fixture.repoRoot, ".silvermoon", "config.yaml"));
      const missingCfgBranch = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
      );
      expect(missingCfgBranch.pass).toBe(false);
      if (!missingCfgBranch.pass) {
        expect(missingCfgBranch.problems[0].code).toBe(
          "branch-silvermoon-config-valid",
        );
      }

      // Missing config.yaml fails silvermoon-folder-config-file-valid
      const missingCfgFolder = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repoOut,
          branch: noRefreshRes.pass ? noRefreshRes.output : undefined,
        }),
      );
      expect(missingCfgFolder.pass).toBe(false);
      if (!missingCfgFolder.pass) {
        expect(missingCfgFolder.problems[0].code).toBe(
          "silvermoon-folder-config-file-valid",
        );
      }

      // Missing .silvermoon directory fails silvermoon-folder-path-valid
      await rm(join(fixture.repoRoot, ".silvermoon"), {
        recursive: true,
        force: true,
      });
      const missingDirFolder = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repoOut,
          branch: noRefreshRes.pass ? noRefreshRes.output : undefined,
        }),
      );
      expect(missingDirFolder.pass).toBe(false);
      if (!missingDirFolder.pass) {
        expect(missingDirFolder.problems[0].code).toBe(
          "silvermoon-folder-path-valid",
        );
      }

      // .silvermoon as a regular file hits SilvermoonError branch in checkSilvermoonFolder
      await writeFile(join(fixture.repoRoot, ".silvermoon"), "not-a-dir\n");
      const fileSilvermoon = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repoOut,
          branch: noRefreshRes.pass ? noRefreshRes.output : undefined,
        }),
      );
      expect(fileSilvermoon.pass).toBe(false);
      if (!fileSilvermoon.pass) {
        expect(fileSilvermoon.problems[0].code).toBe(
          "silvermoon-folder-path-valid",
        );
      }
      await rm(join(fixture.repoRoot, ".silvermoon"));

      // .silvermoon/config.yaml as a directory hits SilvermoonError branch in checkSilvermoonFolder
      await mkdir(join(fixture.repoRoot, ".silvermoon", "config.yaml"), {
        recursive: true,
      });
      const dirConfigFolder = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repoOut,
          branch: noRefreshRes.pass ? noRefreshRes.output : undefined,
        }),
      );
      expect(dirConfigFolder.pass).toBe(false);
      if (!dirConfigFolder.pass) {
        expect(dirConfigFolder.problems[0].code).toBe(
          "silvermoon-folder-config-file-valid",
        );
      }

      // checkBranch rethrows SilvermoonError with code "root"
      await expect(
        checkBranch(
          input,
          makeContext("branch", {
            repository: { root: "relative/root", head: repoOut.head },
          }),
        ),
      ).rejects.toThrow(/absolute normalized path/);

      // Aborted signal rethrows in checkRepository and checkPreCommit
      const aborted = new AbortController();
      aborted.abort(new Error("aborted"));
      const abortedCtx = (
        id: string,
        outputs: Record<string, unknown> = {},
      ): CheckpointHandlerContext => ({
        signal: aborted.signal,
        checkpoint: { id },
        outputOf<T>(key: string): T {
          return outputs[key] as T;
        },
      });
      await expect(
        checkRepository(input, abortedCtx("repository")),
      ).rejects.toThrow();
      await expect(
        checkBranch(input, abortedCtx("branch", { repository: repoOut })),
      ).rejects.toThrow();
      await expect(
        checkPreCommit(
          input,
          abortedCtx("pre-commit", {
            repository: repoOut,
            "silvermoon-folder": undefined,
          }),
        ),
      ).rejects.toThrow();

      // SSH_AUTH_SOCK branch in inGit
      const savedSock = process.env.SSH_AUTH_SOCK;
      process.env.SSH_AUTH_SOCK = join(fixture.repoRoot, "agent.sock");
      try {
        const withSock = await checkRepository(
          input,
          makeContext("repository"),
        );
        expect(withSock.pass).toBe(false); // dirty due to config.yaml dir
      } finally {
        if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK;
        else process.env.SSH_AUTH_SOCK = savedSock;
      }
    });
  },
);
