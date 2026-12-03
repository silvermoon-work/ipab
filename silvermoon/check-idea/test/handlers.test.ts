import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CheckpointHandlerContext } from "@ipab/check-spec/bundle";
import {
  directoryTree,
  eventSchemaCid,
  jcs,
} from "@silvermoon-work/silvermoon-core";
import {
  checkBranch,
  checkIdeaFolder,
  checkRepository,
  checkSilvermoonFolder,
  checkStage,
  STAGE_IDS,
  type BranchOutput,
  type IdeaFolderOutput,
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
  "silvermoon-check handlers",
  { tags: ["unit"], timeout: 60_000 },
  () => {
    it("checks repository root and attached branch before worktree cleanliness", async () => {
      const fixture = await createIdeaFixture();
      const input: SilvermoonInput = {
        repoRoot: fixture.repoRoot,
        idea: fixture.ideaId,
      };

      const ok = await checkRepository(input, makeContext("repository"));
      expect(ok.pass).toBe(true);

      // Dirty worktree passes repository and is checked in branch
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
        { ...input, repoRoot: join(fixture.repoRoot, ".silvermoon") },
        makeContext("repository"),
      );
      expect(subdir.pass).toBe(false);
      if (!subdir.pass) {
        expect(subdir.problems[0].code).toBe("repository-root-valid");
      }
    });

    it("checks silvermoon-folder, branch, idea-folder, and all 7 stages through completion", async () => {
      const fixture = await createIdeaFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
      const input: SilvermoonInput = {
        repoRoot: fixture.repoRoot,
        idea: fixture.ideaId,
      };

      const repoRes = await checkRepository(input, makeContext("repository"));
      expect(repoRes.pass).toBe(true);
      if (!repoRes.pass) throw new Error("expected repository pass");
      const repoOut = repoRes.output as RepositoryOutput;

      const folderRes = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repoOut,
        }),
      );
      expect(folderRes.pass).toBe(true);
      if (!folderRes.pass) throw new Error("expected silvermoon-folder pass");
      const folderOut = folderRes.output as SilvermoonFolderOutput;

      const branchRes = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      expect(branchRes.pass).toBe(true);
      if (!branchRes.pass) throw new Error("expected branch pass");
      const branchOut = branchRes.output as BranchOutput;

      const ideaRes = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
          branch: branchOut,
        }),
      );
      expect(ideaRes.pass).toBe(true);
      if (!ideaRes.pass) throw new Error("expected idea-folder pass");
      const ideaOut = ideaRes.output as IdeaFolderOutput;
      expect(ideaOut.state.level).toBe("requirements");
      expect(ideaOut.state.step).toBe("submit");

      // Stage 1 fails with requirements-submission-current
      const reqStage = await checkStage(
        input,
        makeContext("requirements", { "idea-folder": ideaOut }),
      );
      expect(reqStage.pass).toBe(false);
      if (!reqStage.pass) {
        expect(reqStage.problems[0].code).toBe(
          "requirements-submission-current",
        );
      }

      // Later stages pass when level is still requirements
      const deployStage = await checkStage(
        input,
        makeContext("deployment", { "idea-folder": ideaOut }),
      );
      expect(deployStage.pass).toBe(true);

      // Advance all 7 stages (submit + accept), commit & push, and verify all 7 pass
      const extraEvents: Record<string, unknown>[] = [];
      let seconds = 1;
      let prevRevision: string | null = null;
      for (const stage of STAGE_IDS) {
        const revision = fixture.revisions[stage];
        const submitAt = `2026-05-01T10:00:${String(seconds++).padStart(2, "0")}.000Z`;
        const acceptAt = `2026-05-01T10:00:${String(seconds++).padStart(2, "0")}.000Z`;
        extraEvents.push({
          at: submitAt,
          type: "submit",
          object: stage,
          revision,
          upstream: prevRevision,
        });
        extraEvents.push({
          at: acceptAt,
          type: "accept",
          object: stage,
          revision,
          upstream: prevRevision,
          authority:
            stage === "test-spec" || stage === "implementation"
              ? "delegate"
              : "user",
        });
        prevRevision = revision;
      }

      const eventsPath = join(
        fixture.repoRoot,
        ".silvermoon",
        "i",
        fixture.ideaId,
        "events.jsonl",
      );
      const allEvents = [
        {
          at: fixture.createdAt,
          type: "created",
          idea: fixture.ideaId,
          eventSchemaCid,
        },
        ...extraEvents,
      ];
      await writeFile(
        eventsPath,
        allEvents.map((event) => jcs(event)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "complete all stages"]);

      // Before pushing, branch fails branch-primary-synchronized
      const repo2 = await checkRepository(input, makeContext("repository"));
      expect(repo2.pass).toBe(true);
      if (!repo2.pass) throw new Error("expected repo2 pass");
      const folder2 = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repo2.output as RepositoryOutput,
        }),
      );
      expect(folder2.pass).toBe(true);
      if (!folder2.pass) throw new Error("expected folder2 pass");
      const unsynced = await checkBranch(
        input,
        makeContext("branch", {
          repository: repo2.output as RepositoryOutput,
          "silvermoon-folder": folder2.output as SilvermoonFolderOutput,
        }),
      );
      expect(unsynced.pass).toBe(false);
      if (!unsynced.pass) {
        expect(unsynced.problems[0].code).toBe("branch-primary-synchronized");
      }

      // Push and re-verify full chain
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);
      const branch2 = await checkBranch(
        input,
        makeContext("branch", {
          repository: repo2.output as RepositoryOutput,
          "silvermoon-folder": folder2.output as SilvermoonFolderOutput,
        }),
      );
      expect(branch2.pass).toBe(true);
      if (!branch2.pass) throw new Error("expected branch2 pass");

      const idea2 = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: repo2.output as RepositoryOutput,
          "silvermoon-folder": folder2.output as SilvermoonFolderOutput,
          branch: branch2.output as BranchOutput,
        }),
      );
      expect(idea2.pass).toBe(true);
      if (!idea2.pass) throw new Error("expected idea2 pass");
      const idea2Out = idea2.output as IdeaFolderOutput;
      expect(idea2Out.state.level).toBe("completed");

      for (const stage of STAGE_IDS) {
        const stageRes = await checkStage(
          input,
          makeContext(stage, { "idea-folder": idea2Out }),
        );
        expect(stageRes.pass).toBe(true);
      }
    });

    it("rejects consensus stage accepted only by delegate and rejects abandoned idea", async () => {
      const fixture = await createIdeaFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
      const input: SilvermoonInput = {
        repoRoot: fixture.repoRoot,
        idea: fixture.ideaId,
      };
      const eventsPath = join(
        fixture.repoRoot,
        ".silvermoon",
        "i",
        fixture.ideaId,
        "events.jsonl",
      );

      // Submit requirements and accept with delegate (consensus stage!)
      const events: Record<string, unknown>[] = [
        {
          at: fixture.createdAt,
          type: "created",
          idea: fixture.ideaId,
          eventSchemaCid,
        },
        {
          at: "2026-05-01T10:00:01.000Z",
          type: "submit",
          object: "requirements",
          revision: fixture.revisions.requirements,
          upstream: null,
        },
        {
          at: "2026-05-01T10:00:02.000Z",
          type: "accept",
          object: "requirements",
          revision: fixture.revisions.requirements,
          upstream: null,
          authority: "delegate",
        },
      ];
      await writeFile(
        eventsPath,
        events.map((event) => jcs(event)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "delegate accept"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      const repoRes = await checkRepository(input, makeContext("repository"));
      if (!repoRes.pass) throw new Error("expected repo pass");
      const folderRes = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repoRes.output as RepositoryOutput,
        }),
      );
      if (!folderRes.pass) throw new Error("expected folder pass");
      const branchRes = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoRes.output as RepositoryOutput,
          "silvermoon-folder": folderRes.output as SilvermoonFolderOutput,
        }),
      );
      if (!branchRes.pass) throw new Error("expected branch pass");
      const ideaRes = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: repoRes.output as RepositoryOutput,
          "silvermoon-folder": folderRes.output as SilvermoonFolderOutput,
          branch: branchRes.output as BranchOutput,
        }),
      );
      expect(ideaRes.pass).toBe(true);
      if (!ideaRes.pass) throw new Error("expected idea pass");

      const reqRes = await checkStage(
        input,
        makeContext("requirements", { "idea-folder": ideaRes.output }),
      );
      expect(reqRes.pass).toBe(false);
      if (!reqRes.pass) {
        expect(reqRes.problems[0].code).toBe("requirements-acceptance-valid");
      }

      // Abandon the idea -> idea-folder fails with idea-folder-active
      events.push({
        at: "2026-05-01T10:00:03.000Z",
        type: "abandon",
        reason: "no longer needed",
      });
      await writeFile(
        eventsPath,
        events.map((event) => jcs(event)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "abandon idea"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      const repo2 = await checkRepository(input, makeContext("repository"));
      if (!repo2.pass) throw new Error("expected repo2 pass");
      const folder2 = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: repo2.output as RepositoryOutput,
        }),
      );
      if (!folder2.pass) throw new Error("expected folder2 pass");
      const branch2 = await checkBranch(
        input,
        makeContext("branch", {
          repository: repo2.output as RepositoryOutput,
          "silvermoon-folder": folder2.output as SilvermoonFolderOutput,
        }),
      );
      if (!branch2.pass) throw new Error("expected branch2 pass");
      const abandoned = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: repo2.output as RepositoryOutput,
          "silvermoon-folder": folder2.output as SilvermoonFolderOutput,
          branch: branch2.output as BranchOutput,
        }),
      );
      expect(abandoned.pass).toBe(false);
      if (!abandoned.pass) {
        expect(abandoned.problems[0].code).toBe("idea-folder-active");
      }
    });

    it("covers repository/branch/silvermoon-folder/idea-folder error paths and worktree/staged/alias reads", async () => {
      // Missing, non-existent, non-git, subdirectory, dirty, detached repoRoot
      expect(
        (
          await checkRepository(
            { repoRoot: "", idea: "202605011000abcd" },
            makeContext("repository"),
          )
        ).pass,
      ).toBe(false);
      expect(
        (
          await checkRepository(
            {
              repoRoot: join(testWorkRoot, "missing-silvermoon-check"),
              idea: "202605011000abcd",
            },
            makeContext("repository"),
          )
        ).pass,
      ).toBe(false);
      const nonGit = await makeTempDir("non-git-sc-");
      expect(
        (
          await checkRepository(
            { repoRoot: nonGit, idea: "202605011000abcd" },
            makeContext("repository"),
          )
        ).pass,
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
              idea: fixture.ideaId,
            },
            makeContext("repository"),
          )
        ).pass,
      ).toBe(false);

      await writeFile(join(fixture.repoRoot, "dirty.txt"), "x\n");
      const dirtyRes = await checkRepository(input, makeContext("repository"));
      expect(dirtyRes.pass).toBe(false);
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
      const branchNoRefresh = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
      );
      expect(branchNoRefresh.pass).toBe(true);
      delete process.env.SILVERMOON_CHECK_REFRESH;
      if (!branchNoRefresh.pass) throw new Error("expected branch pass");
      const branchOut = branchNoRefresh.output as BranchOutput;

      // checkIdeaFolder by alias passes; unknown idea fails idea-folder-data-valid
      const aliasCheck = await checkIdeaFolder(
        { repoRoot: fixture.repoRoot, idea: "demo-alias" },
        makeContext("idea-folder", {
          repository: repoOut,
          branch: branchOut,
          "silvermoon-folder": undefined,
        }),
      );
      expect(aliasCheck.pass).toBe(true);
      const unknownIdea = await checkIdeaFolder(
        { repoRoot: fixture.repoRoot, idea: "no-such-alias" },
        makeContext("idea-folder", {
          repository: repoOut,
          branch: branchOut,
          "silvermoon-folder": undefined,
        }),
      );
      expect(unknownIdea.pass).toBe(false);
      if (!unknownIdea.pass) {
        expect(unknownIdea.problems[0].code).toBe("idea-folder-data-valid");
      }

      // checkIdeaFolder history mismatch (head has truncated events vs primary tip)
      const prevTip = branchOut.observed.tip;
      await writeFile(
        eventsPath,
        jcs({
          at: fixture.createdAt,
          type: "created",
          idea: fixture.ideaId,
          eventSchemaCid,
        }) + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "truncate events"]);
      const truncHead = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
      const histMismatch = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: { root: fixture.repoRoot, head: truncHead },
          branch: {
            ...branchOut,
            observed: { ...branchOut.observed, head: truncHead, tip: prevTip },
          },
          "silvermoon-folder": undefined,
        }),
      );
      expect(histMismatch.pass).toBe(false);
      if (!histMismatch.pass) {
        expect(histMismatch.problems[0].code).toBe(
          "idea-folder-event-history-append-only",
        );
      }

      // checkIdeaFolder identity mismatch (head has mutated created.at vs primary tip)
      await writeFile(
        eventsPath,
        jcs({
          at: "2026-05-01T10:00:30.000Z",
          type: "created",
          idea: fixture.ideaId,
          eventSchemaCid,
        }) + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "mutate created at"]);
      const mutatedHead = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
      const idMismatch = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: { root: fixture.repoRoot, head: mutatedHead },
          branch: {
            ...branchOut,
            observed: {
              ...branchOut.observed,
              head: mutatedHead,
              tip: prevTip,
            },
          },
          "silvermoon-folder": undefined,
        }),
      );
      expect(idMismatch.pass).toBe(false);
      if (!idMismatch.pass) {
        expect(idMismatch.problems[0].code).toBe(
          "idea-folder-identity-immutable",
        );
      }

      // Reset to prevTip for branch & folder error checks
      await runGit(fixture.repoRoot, ["reset", "--hard", prevTip]);

      // checkIdeaFolder with idea.json rethrows migration-required; invalid JSON returns idea-folder-data-valid
      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "i", fixture.ideaId, "idea.json"),
        "{}\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "legacy idea.json"]);
      const legacyHead = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
      await expect(
        checkIdeaFolder(
          input,
          makeContext("idea-folder", {
            repository: { root: fixture.repoRoot, head: legacyHead },
            branch: {
              ...branchOut,
              observed: {
                ...branchOut.observed,
                head: legacyHead,
                tip: prevTip,
              },
            },
            "silvermoon-folder": undefined,
          }),
        ),
      ).rejects.toThrow(/migration/);
      await runGit(fixture.repoRoot, ["reset", "--hard", prevTip]);

      await writeFile(eventsPath, "{bad-json\n");
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "bad json"]);
      const badJsonHead = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
      const badJsonIdea = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: { root: fixture.repoRoot, head: badJsonHead },
          branch: {
            ...branchOut,
            observed: {
              ...branchOut.observed,
              head: badJsonHead,
              tip: prevTip,
            },
          },
          "silvermoon-folder": undefined,
        }),
      );
      expect(badJsonIdea.pass).toBe(false);
      if (!badJsonIdea.pass) {
        expect(badJsonIdea.problems[0].code).toBe("idea-folder-data-valid");
      }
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
      const branchNoRefresh = await checkBranch(
        input,
        makeContext("branch", { repository: repoOut }),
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

      // Staged rename triggers SilvermoonError("git-status") rethrow in checkBranch
      await writeFile(join(fixture.repoRoot, "ren-a.txt"), "same\n");
      await runGit(fixture.repoRoot, ["add", "ren-a.txt"]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add ren-a"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);
      const afterRen = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
      await runGit(fixture.repoRoot, ["mv", "ren-a.txt", "ren-b.txt"]);
      await expect(
        checkBranch(
          input,
          makeContext("branch", {
            repository: { root: fixture.repoRoot, head: afterRen },
          }),
        ),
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
        makeContext("branch", { repository: curRepoOut }),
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
        makeContext("branch", { repository: curRepoOut }),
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

      // Dirty worktree during observeRepository -> concurrent-edit
      await writeFile(join(fixture.repoRoot, "c.txt"), "dirty\n");
      await expect(
        checkBranch(input, makeContext("branch", { repository: curRepoOut })),
      ).rejects.toThrow(/Repository changed/);
      const obs = await observeRepository(headRepo, {
        fetch: false,
        localRemote: fixture.bareRemote,
      });
      expect(obs.changes).toContain("c.txt");
      await rm(join(fixture.repoRoot, "c.txt"));

      // Unset upstream -> branch-upstream-aligned
      await runGit(fixture.repoRoot, ["branch", "--unset-upstream"]);
      const noUpstream = await checkBranch(
        input,
        makeContext("branch", { repository: curRepoOut }),
      );
      expect(noUpstream.pass).toBe(false);

      // Invalid config.yaml, non-UTF8 config.yaml, missing config.yaml, absent .silvermoon/i, missing .silvermoon
      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        "version: 1\n",
      );
      expect(
        (
          await checkBranch(
            input,
            makeContext("branch", { repository: curRepoOut }),
          )
        ).pass,
      ).toBe(false);

      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        new Uint8Array([0xff, 0xfe]),
      );
      expect(
        (
          await checkBranch(
            input,
            makeContext("branch", { repository: curRepoOut }),
          )
        ).pass,
      ).toBe(false);

      await rm(join(fixture.repoRoot, ".silvermoon", "config.yaml"));
      expect(
        (
          await checkBranch(
            input,
            makeContext("branch", { repository: curRepoOut }),
          )
        ).pass,
      ).toBe(false);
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

      // Relative root rethrows in checkBranch
      await expect(
        checkBranch(
          input,
          makeContext("branch", {
            repository: { root: "relative/path", head: repoOut.head },
          }),
        ),
      ).rejects.toThrow(/absolute normalized path/);
    });
  },
);
