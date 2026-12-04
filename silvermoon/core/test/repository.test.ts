import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CheckpointHandlerContext } from "@ipab/check-spec/bundle";
import { chmod } from "node:fs/promises";
import { SilvermoonError, jcs } from "../src/domain.js";
import {
  directoryTree,
  eventSchemaCid,
  flatIdea,
  legacyEventSchemaCid,
} from "../src/flat.js";
import { verifyIdeaHistory } from "../src/repository.js";
import {
  checkBranch,
  checkPreCommit,
  checkRepository,
  checkSilvermoonFolder,
  PRE_COMMIT_PREFIX,
  selectIdea,
  snapshotDigest,
  STAGE_IDS,
  type BranchOutput,
  type RepositoryOutput,
  type SilvermoonFolderOutput,
  type SilvermoonInput,
  type StageId,
} from "../src/index.js";
import {
  absent,
  observeRepository,
  protectedPath,
  readIdeaProject,
  readProject,
  readRepository,
} from "../src/repository.js";

const execFileAsync = promisify(execFile);
const testWorkRoot = fileURLToPath(new URL("../.test-work", import.meta.url));
const createdDirs: string[] = [];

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

interface IdeaFixture {
  readonly bareRemote: string;
  readonly repoRoot: string;
  readonly ideaId: string;
  readonly revisions: Record<StageId, string>;
  readonly createdAt: string;
}

interface IdeaFixtureTemplate {
  readonly root: string;
  readonly bareRemote: string;
  readonly repoRoot: string;
  readonly ideaId: string;
  readonly revisions: Record<StageId, string>;
  readonly createdAt: string;
}

let baseTemplate: IdeaFixtureTemplate | undefined;

async function buildBaseIdeaTemplate(): Promise<IdeaFixtureTemplate> {
  await mkdir(testWorkRoot, { recursive: true });
  const root = await mkdtemp(join(testWorkRoot, "idea-template-"));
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

  const createdAt = "2026-05-01T10:00:00.000Z";
  const ideaId = "202605011000abcd";
  const ideaDir = join(repoRoot, ".silvermoon", "i", ideaId);
  const revisions = {} as Record<StageId, string>;

  for (const stage of STAGE_IDS) {
    const stageDir = join(ideaDir, stage);
    await mkdir(stageDir, { recursive: true });
    const content = `# ${stage}\n`;
    await writeFile(join(stageDir, "Spec.md"), content);
    revisions[stage] = directoryTree(
      new Map([["Spec.md", Buffer.from(content, "utf8")]]),
    );
  }

  const events: Record<string, unknown>[] = [
    { at: createdAt, type: "created", idea: ideaId, eventSchemaCid },
  ];
  const eventSource = events.map((event) => jcs(event)).join("\n") + "\n";
  await writeFile(join(ideaDir, "events.jsonl"), eventSource);

  await runGit(repoRoot, ["add", "."]);
  await runGit(repoRoot, ["commit", "-m", "initial idea"]);
  await runGit(repoRoot, ["push", "-u", "origin", "main"]);

  return { root, bareRemote, repoRoot, ideaId, revisions, createdAt };
}

async function createIdeaFixture(): Promise<IdeaFixture> {
  if (!baseTemplate) {
    baseTemplate = await buildBaseIdeaTemplate();
  }
  const root = await makeTempDir("idea-fixture-");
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

  return {
    bareRemote,
    repoRoot,
    ideaId: baseTemplate.ideaId,
    revisions: baseTemplate.revisions,
    createdAt: baseTemplate.createdAt,
  };
}

beforeAll(async () => {
  baseTemplate = await buildBaseIdeaTemplate();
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
  "silvermoon-core repository and prerequisites",
  { tags: ["unit"], timeout: 60_000 },
  () => {
    it("covers repository/branch/silvermoon-folder/idea-folder error paths and worktree/staged/alias reads", async () => {
      // Missing, non-existent, non-git, subdirectory, dirty, detached repoRoot
      expect(
        (await checkRepository({ repoRoot: "" }, makeContext("repository")))
          .pass,
      ).toBe(false);
      expect(
        (
          await checkRepository(
            {
              repoRoot: join(testWorkRoot, "missing-silvermoon-check"),
            },
            makeContext("repository"),
          )
        ).pass,
      ).toBe(false);
      const nonGit = await makeTempDir("non-git-sc-");
      expect(
        (await checkRepository({ repoRoot: nonGit }, makeContext("repository")))
          .pass,
      ).toBe(false);

      const fixture = await createIdeaFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
      const input: SilvermoonInput = {
        repoRoot: fixture.repoRoot,
        idea: fixture.ideaId,
      };

      expect(
        (
          await checkRepository(
            {
              repoRoot: join(fixture.repoRoot, ".silvermoon"),
            },
            makeContext("repository"),
          )
        ).pass,
      ).toBe(false);

      await writeFile(join(fixture.repoRoot, "dirty.txt"), "x\n");
      const dirtyRes = await checkRepository(input, makeContext("repository"));
      expect(dirtyRes.pass).toBe(true);
      await rm(join(fixture.repoRoot, "dirty.txt"));

      const headSha = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
      await runGit(fixture.repoRoot, ["checkout", "--detach", headSha]);
      const detachedRes = await checkRepository(
        input,
        makeContext("repository"),
      );
      expect(detachedRes.pass).toBe(false);
      await runGit(fixture.repoRoot, ["checkout", "main"]);

      // Add alias event, commit & push so we can test alias selection and worktree/staged/HEAD readProject
      const eventsPath = join(
        fixture.repoRoot,
        ".silvermoon",
        "i",
        fixture.ideaId,
        "events.jsonl",
      );
      await writeFile(
        eventsPath,
        [
          {
            at: fixture.createdAt,
            type: "created",
            idea: fixture.ideaId,
            eventSchemaCid,
          },
          {
            at: "2026-05-01T10:00:01.000Z",
            type: "setAlias",
            alias: "demo-alias",
          },
        ]
          .map((e) => jcs(e))
          .join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add alias"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      // readProject worktree (with & without ids), staged, HEAD, readIdeaProject by alias
      const wtAll = await readProject(fixture.repoRoot, "worktree");
      expect(wtAll.ideas.has(fixture.ideaId)).toBe(true);
      const wtOne = await readProject(
        fixture.repoRoot,
        "worktree",
        undefined,
        new Set([fixture.ideaId]),
      );
      expect(wtOne.ideas.has(fixture.ideaId)).toBe(true);
      const stagedAll = await readProject(fixture.repoRoot, "staged");
      expect(stagedAll.ideas.has(fixture.ideaId)).toBe(true);
      const headAll = await readProject(fixture.repoRoot, "HEAD");
      expect(headAll.ideas.has(fixture.ideaId)).toBe(true);
      const byAlias = await readIdeaProject(
        fixture.repoRoot,
        "demo-alias",
        "worktree",
      );
      expect(byAlias.ideas.has(fixture.ideaId)).toBe(true);
      const headRepo = await readRepository(fixture.repoRoot, "HEAD");
      expect(headRepo.config.primaryBranch).toBe("main");
      await expect(
        protectedPath(fixture.repoRoot, join(fixture.repoRoot, "..", "out")),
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

      const repoRes = await checkRepository(input, makeContext("repository"));
      if (!repoRes.pass) throw new Error("expected repo pass");
      const repoOut = repoRes.output as RepositoryOutput;

      // SILVERMOON_CHECK_REFRESH=0
      process.env.SILVERMOON_CHECK_REFRESH = "0";
      const folderRes = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", { repository: repoOut }),
      );
      expect(folderRes.pass).toBe(true);
      if (!folderRes.pass) throw new Error("expected folder pass");
      const folderOut = folderRes.output as SilvermoonFolderOutput;
      const branchNoRefresh = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      expect(branchNoRefresh.pass).toBe(true);
      delete process.env.SILVERMOON_CHECK_REFRESH;
      if (!branchNoRefresh.pass) throw new Error("expected branch pass");
      expect((branchNoRefresh.output as BranchOutput).observed.head).toBe(
        repoOut.head,
      );
    });

    it("covers branch, remote, and silvermoon-folder error paths", async () => {
      const fixture = await createIdeaFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
      const input: SilvermoonInput = {
        repoRoot: fixture.repoRoot,
        idea: fixture.ideaId,
      };
      const headRepo = await readRepository(fixture.repoRoot, "HEAD");
      const repoRes = await checkRepository(input, makeContext("repository"));
      if (!repoRes.pass) throw new Error("expected repo pass");
      const repoOut = repoRes.output as RepositoryOutput;
      process.env.SILVERMOON_CHECK_REFRESH = "0";
      const folderInit = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", { repository: repoOut }),
      );
      if (!folderInit.pass) throw new Error("expected folder pass");
      const folderOut = folderInit.output as SilvermoonFolderOutput;
      const branchNoRefresh = await checkBranch(
        input,
        makeContext("branch", {
          "silvermoon-folder": folderOut,
          repository: repoOut,
        }),
      );
      delete process.env.SILVERMOON_CHECK_REFRESH;
      if (!branchNoRefresh.pass) throw new Error("expected branch pass");
      const branchOut = branchNoRefresh.output as BranchOutput;

      // SSH_AUTH_SOCK branch in inGit
      const savedSock = process.env.SSH_AUTH_SOCK;
      process.env.SSH_AUTH_SOCK = join(fixture.repoRoot, "agent.sock");
      try {
        expect(
          (await checkRepository(input, makeContext("repository"))).pass,
        ).toBe(true);
      } finally {
        if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK;
        else process.env.SSH_AUTH_SOCK = savedSock;
      }

      // Staged rename fails repository-worktree-clean in checkBranch and throws git-status in observeRepository
      await writeFile(join(fixture.repoRoot, "ren-a.txt"), "same\n");
      await runGit(fixture.repoRoot, ["add", "ren-a.txt"]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add ren-a"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);
      const afterRen = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
      await runGit(fixture.repoRoot, ["mv", "ren-a.txt", "ren-b.txt"]);
      const dirtyBranch = await checkBranch(
        input,
        makeContext("branch", {
          "silvermoon-folder": folderOut,
          repository: { root: fixture.repoRoot, head: afterRen },
        }),
      );
      expect(dirtyBranch.pass).toBe(false);
      await expect(
        observeRepository(headRepo, {
          fetch: false,
          localRemote: fixture.bareRemote,
        }),
      ).rejects.toThrow(/Renames, conflicts/);
      await runGit(fixture.repoRoot, ["reset", "--hard", "HEAD"]);

      // Non-existent remote URL triggers non-SilvermoonError rethrow in checkBranch
      const brokenRemote = join(testWorkRoot, "missing-sc-remote.git");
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
            "silvermoon-folder": folderOut,
            repository: { root: fixture.repoRoot, head: afterRen },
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

      // Update repoOut head to afterRen for remaining branch checks
      const curRepoOut: RepositoryOutput = {
        root: fixture.repoRoot,
        head: afterRen,
      };

      // Wrong remote URL -> branch-upstream-aligned
      delete process.env.SILVERMOON_CHECK_LOCAL_REMOTE;
      const wrongRemote = await checkBranch(
        input,
        makeContext("branch", {
          "silvermoon-folder": folderOut,
          repository: curRepoOut,
        }),
      );
      expect(wrongRemote.pass).toBe(false);
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;

      // Missing remote primary branch -> branch-primary-present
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
        makeContext("branch", {
          "silvermoon-folder": folderOut,
          repository: curRepoOut,
        }),
      );
      expect(missingPrimary.pass).toBe(false);
      if (!missingPrimary.pass) {
        expect(missingPrimary.problems[0].code).toBe("branch-primary-present");
      }
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);
      await runGit(fixture.bareRemote, [
        "--git-dir=.",
        "symbolic-ref",
        "HEAD",
        "refs/heads/main",
      ]);

      // Stale head during observeRepository -> concurrent-edit
      await expect(
        checkBranch(
          input,
          makeContext("branch", {
            "silvermoon-folder": folderOut,
            repository: { root: fixture.repoRoot, head: "0".repeat(40) },
          }),
        ),
      ).rejects.toThrow(/Repository changed/);

      // Dirty worktree observed directly
      await writeFile(join(fixture.repoRoot, "c.txt"), "dirty\n");
      const obs = await observeRepository(headRepo, {
        fetch: false,
        localRemote: fixture.bareRemote,
      });
      expect(obs.changes).toContain("c.txt");
      await rm(join(fixture.repoRoot, "c.txt"));

      // Exercise checkBranch with localRemote unset (SILVERMOON_CHECK_REFRESH=0)
      const savedLocalRemote = process.env.SILVERMOON_CHECK_LOCAL_REMOTE;
      delete process.env.SILVERMOON_CHECK_LOCAL_REMOTE;
      process.env.SILVERMOON_CHECK_REFRESH = "0";
      try {
        expect(
          (
            await checkBranch(
              input,
              makeContext("branch", {
                "silvermoon-folder": folderOut,
                repository: curRepoOut,
              }),
            )
          ).pass,
        ).toBe(false);
      } finally {
        process.env.SILVERMOON_CHECK_LOCAL_REMOTE = savedLocalRemote;
        delete process.env.SILVERMOON_CHECK_REFRESH;
      }

      // Unset upstream -> branch-upstream-aligned
      await runGit(fixture.repoRoot, ["branch", "--unset-upstream"]);
      const noUpstream = await checkBranch(
        input,
        makeContext("branch", {
          "silvermoon-folder": folderOut,
          repository: curRepoOut,
        }),
      );
      expect(noUpstream.pass).toBe(false);

      // Invalid config.yaml, non-UTF8 config.yaml, missing config.yaml, absent .silvermoon/i, missing .silvermoon
      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        "version: 1\n",
      );
      expect(
        (
          await checkSilvermoonFolder(
            input,
            makeContext("silvermoon-folder", { repository: curRepoOut }),
          )
        ).pass,
      ).toBe(false);

      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        new Uint8Array([0xff, 0xfe]),
      );
      expect(
        (
          await checkSilvermoonFolder(
            input,
            makeContext("silvermoon-folder", { repository: curRepoOut }),
          )
        ).pass,
      ).toBe(false);

      await rm(join(fixture.repoRoot, ".silvermoon", "config.yaml"));
      expect(
        (
          await checkSilvermoonFolder(
            input,
            makeContext("silvermoon-folder", {
              repository: curRepoOut,
            }),
          )
        ).pass,
      ).toBe(false);

      await rm(join(fixture.repoRoot, ".silvermoon"), {
        recursive: true,
        force: true,
      });
      expect(
        (
          await checkSilvermoonFolder(
            input,
            makeContext("silvermoon-folder", {
              repository: curRepoOut,
              branch: branchOut,
            }),
          )
        ).pass,
      ).toBe(false);

      await writeFile(join(fixture.repoRoot, ".silvermoon"), "file\n");
      expect(
        (
          await checkSilvermoonFolder(
            input,
            makeContext("silvermoon-folder", {
              repository: curRepoOut,
              branch: branchOut,
            }),
          )
        ).pass,
      ).toBe(false);
      await rm(join(fixture.repoRoot, ".silvermoon"));

      // .silvermoon without i/ passes checkSilvermoonFolder and readProject worktree
      await mkdir(join(fixture.repoRoot, ".silvermoon"), { recursive: true });
      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        "version: 2\nprimaryRepository: example/project\nprimaryBranch: main\n",
      );
      expect(
        (
          await checkSilvermoonFolder(
            input,
            makeContext("silvermoon-folder", {
              repository: curRepoOut,
              branch: branchOut,
            }),
          )
        ).pass,
      ).toBe(true);
      const emptyWt = await readProject(fixture.repoRoot, "worktree");
      expect(emptyWt.ideas.size).toBe(0);

      // .silvermoon/i as file fails silvermoon-folder-ideas-directory-valid
      await writeFile(join(fixture.repoRoot, ".silvermoon", "i"), "file\n");
      const badIdeas = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: curRepoOut,
          branch: branchOut,
        }),
      );
      expect(badIdeas.pass).toBe(false);
      if (!badIdeas.pass) {
        expect(badIdeas.problems[0].code).toBe(
          "silvermoon-folder-ideas-directory-valid",
        );
      }

      // checkPreCommit covers missing, directory (path error), non-UTF8 (TypeError), weak, valid, and core.hooksPath
      const hookFile = join(fixture.repoRoot, ".git", "hooks", "pre-commit");
      expect(
        (
          await checkPreCommit(
            input,
            makeContext("pre-commit", {
              repository: curRepoOut,
              "silvermoon-folder": folderOut,
            }),
          )
        ).pass,
      ).toBe(false);
      await mkdir(hookFile, { recursive: true });
      expect(
        (
          await checkPreCommit(
            input,
            makeContext("pre-commit", {
              repository: curRepoOut,
              "silvermoon-folder": folderOut,
            }),
          )
        ).pass,
      ).toBe(false);
      await rm(hookFile, { recursive: true, force: true });
      await writeFile(hookFile, new Uint8Array([0xff, 0xfe]));
      expect(
        (
          await checkPreCommit(
            input,
            makeContext("pre-commit", {
              repository: curRepoOut,
              "silvermoon-folder": folderOut,
            }),
          )
        ).pass,
      ).toBe(false);
      await writeFile(
        hookFile,
        "#!/bin/sh\nsilvermoon check-changes --staged || true\n",
      );
      if (process.platform !== "win32") await chmod(hookFile, 0o755);
      expect(
        (
          await checkPreCommit(
            input,
            makeContext("pre-commit", {
              repository: curRepoOut,
              "silvermoon-folder": folderOut,
            }),
          )
        ).pass,
      ).toBe(false);
      await writeFile(
        hookFile,
        (PRE_COMMIT_PREFIX + "echo ok\n").replaceAll(
          "\n",
          process.platform === "win32" ? "\r\n" : "\n",
        ),
      );
      if (process.platform !== "win32") {
        await chmod(hookFile, 0o644);
        expect(
          (
            await checkPreCommit(
              input,
              makeContext("pre-commit", {
                repository: curRepoOut,
                "silvermoon-folder": folderOut,
              }),
            )
          ).pass,
        ).toBe(false);
        await chmod(hookFile, 0o755);
      }
      expect(
        (
          await checkPreCommit(
            input,
            makeContext("pre-commit", {
              repository: curRepoOut,
              "silvermoon-folder": folderOut,
            }),
          )
        ).pass,
      ).toBe(true);

      // Exercise readRepository(worktree), readProject(worktree + ids, HEAD, staged, ids), readIdeaProject, selectIdea, and snapshotDigest
      await rm(join(fixture.repoRoot, ".silvermoon", "i"), { force: true });
      const wtRepo = await readRepository(fixture.repoRoot, "worktree");
      expect(wtRepo.config.version).toBe(2);
      const wtFiltered = await readProject(
        fixture.repoRoot,
        "worktree",
        undefined,
        new Set([fixture.ideaId]),
      );
      expect(wtFiltered.ideas.has(fixture.ideaId)).toBe(false);
      const headProj = await readProject(fixture.repoRoot, "HEAD");
      expect(headProj.ideas.has(fixture.ideaId)).toBe(true);
      const stagedProj = await readProject(
        fixture.repoRoot,
        "staged",
        undefined,
        new Set([fixture.ideaId]),
      );
      expect(stagedProj.ideas.has(fixture.ideaId)).toBe(true);
      expect(
        snapshotDigest({
          root: headProj.root,
          files: headProj.files,
          config: headProj.config,
          ideas: headProj.ideas,
        }),
      ).toMatch(/^sha256:/);
      const byId = await readIdeaProject(
        fixture.repoRoot,
        fixture.ideaId,
        "HEAD",
      );
      expect(selectIdea(byId, fixture.ideaId).bootstrap.id).toBe(
        fixture.ideaId,
      );
      expect(() => selectIdea(byId, "no-such-idea")).toThrow(/No matching/);

      // Empty repoRoot, missing repoRoot, and aborted signal paths in prerequisites
      expect(
        (await checkRepository({ repoRoot: "" }, makeContext("repository")))
          .pass,
      ).toBe(false);
      expect(
        (
          await checkRepository(
            { repoRoot: join(testWorkRoot, "does-not-exist-core-repo") },
            makeContext("repository"),
          )
        ).pass,
      ).toBe(false);
      const aborted = new AbortController();
      aborted.abort(new Error("aborted"));
      const abortedCtx = (
        id: string,
        outputs: Record<string, unknown> = {},
      ) => ({
        signal: aborted.signal,
        checkpoint: { id },
        outputOf<T>(key: string): T {
          return outputs[key] as T;
        },
      });
      await expect(
        checkRepository(input, abortedCtx("repository")),
      ).rejects.toThrow(/aborted/);
      await expect(
        checkPreCommit(
          input,
          abortedCtx("pre-commit", {
            repository: curRepoOut,
            "silvermoon-folder": folderOut,
          }),
        ),
      ).rejects.toThrow(/aborted/);
      await expect(
        checkBranch(
          input,
          abortedCtx("branch", {
            repository: curRepoOut,
            "silvermoon-folder": folderOut,
          }),
        ),
      ).rejects.toThrow(/aborted/);

      // checkSilvermoonFolder with config.yaml as a directory -> silvermoon-folder-config-file-valid
      await rm(join(fixture.repoRoot, ".silvermoon", "config.yaml"), {
        force: true,
      });
      await mkdir(join(fixture.repoRoot, ".silvermoon", "config.yaml"), {
        recursive: true,
      });
      const dirConfigRes = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", { repository: curRepoOut }),
      );
      expect(dirConfigRes.pass).toBe(false);
      if (!dirConfigRes.pass) {
        expect(dirConfigRes.problems[0].code).toBe(
          "silvermoon-folder-config-file-valid",
        );
      }
    });

    it("preserves append-only prefix and v1 bootstrap identity across upgradeEventSchema (TC-02.7)", () => {
      const ideaId = "202612031120fc2f";
      const createdAt = "2026-12-03T11:20:00.000Z";
      const makeFiles = (events: readonly Record<string, unknown>[]) => {
        const files = new Map<string, Uint8Array>([
          [
            "events.jsonl",
            Buffer.from(events.map((e) => jcs(e)).join("\n") + "\n", "utf8"),
          ],
        ]);
        for (const stage of STAGE_IDS) {
          files.set(`${stage}/Spec.md`, Buffer.from(`# ${stage}\n`, "utf8"));
        }
        return files;
      };

      const prevEvents = [
        {
          at: createdAt,
          type: "created",
          idea: ideaId,
          eventSchemaCid: legacyEventSchemaCid,
        },
        {
          at: "2026-12-03T11:21:00.000Z",
          type: "setAlias",
          alias: "legacy-idea",
        },
      ];
      const prevFiles = makeFiles(prevEvents);
      const previous = flatIdea(prevFiles, ideaId);

      const currEvents = [
        ...prevEvents,
        {
          at: "2026-12-03T11:25:00.000Z",
          type: "upgradeEventSchema",
          fromEventSchemaCid: legacyEventSchemaCid,
          eventSchemaCid,
        },
        {
          at: "2026-12-03T11:26:00.000Z",
          type: "setCheckpointAcceptance",
          object: "technical-spec",
          mode: "delegated",
        },
      ];
      const currFiles = makeFiles(currEvents);
      const current = flatIdea(currFiles, ideaId);

      expect(() => {
        verifyIdeaHistory(current, previous);
      }).not.toThrow();
      expect(current.bootstrap.eventSchemaCid).toBe(legacyEventSchemaCid);
      expect(previous.bootstrap.eventSchemaCid).toBe(legacyEventSchemaCid);
      expect(current.activeEventSchemaCid).toBe(eventSchemaCid);

      const prevBytes = prevFiles.get("events.jsonl")!;
      const currBytes = currFiles.get("events.jsonl")!;
      expect(
        Buffer.compare(currBytes.subarray(0, prevBytes.length), prevBytes),
      ).toBe(0);

      const tamperedFiles = makeFiles([
        {
          at: createdAt,
          type: "created",
          idea: ideaId,
          eventSchemaCid,
        },
        prevEvents[1]!,
      ]);
      const tampered = flatIdea(tamperedFiles, ideaId);
      let caught: unknown;
      try {
        verifyIdeaHistory(tampered, previous);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SilvermoonError);
      expect((caught as SilvermoonError).code).toBe("identity");
    });
  },
);
