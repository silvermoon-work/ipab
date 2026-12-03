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
  { tags: ["unit"], timeout: 30_000 },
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

    it("covers checkIdeaFolder error paths and checkStage synchronization", async () => {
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
      await writeFile(
        eventsPath,
        [
          jcs({
            at: fixture.createdAt,
            type: "created",
            idea: fixture.ideaId,
            eventSchemaCid,
          }),
          jcs({
            at: "2026-05-01T10:00:01.000Z",
            type: "setAlias",
            alias: "demo-alias",
          }),
        ].join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add alias"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      const repoRes = await checkRepository(input, makeContext("repository"));
      if (!repoRes.pass) throw new Error("expected repo pass");
      const repoOut = repoRes.output as RepositoryOutput;
      const folderRes = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", { repository: repoOut }),
      );
      if (!folderRes.pass) throw new Error("expected folder pass");
      const folderOut = folderRes.output as SilvermoonFolderOutput;
      const branchRes = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      if (!branchRes.pass) throw new Error("expected branch pass");
      const branchOut = branchRes.output as BranchOutput;
      const prevTip = branchOut.observed.tip;

      // Unknown idea -> idea-folder-data-valid
      const unknownIdea = await checkIdeaFolder(
        { repoRoot: fixture.repoRoot, idea: "no-such-alias" },
        makeContext("idea-folder", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
          branch: branchOut,
        }),
      );
      expect(unknownIdea.pass).toBe(false);
      if (!unknownIdea.pass) {
        expect(unknownIdea.problems[0].code).toBe("idea-folder-data-valid");
      }

      // History mismatch -> idea-folder-event-history-append-only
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
          "silvermoon-folder": folderOut,
          branch: {
            ...branchOut,
            observed: { ...branchOut.observed, head: truncHead, tip: prevTip },
          },
        }),
      );
      expect(histMismatch.pass).toBe(false);
      if (!histMismatch.pass) {
        expect(histMismatch.problems[0].code).toBe(
          "idea-folder-event-history-append-only",
        );
      }

      // Identity mismatch -> idea-folder-identity-immutable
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
          "silvermoon-folder": folderOut,
          branch: {
            ...branchOut,
            observed: {
              ...branchOut.observed,
              head: mutatedHead,
              tip: prevTip,
            },
          },
        }),
      );
      expect(idMismatch.pass).toBe(false);
      if (!idMismatch.pass) {
        expect(idMismatch.problems[0].code).toBe(
          "idea-folder-identity-immutable",
        );
      }

      // Legacy idea.json rethrows migration-required; invalid JSON returns idea-folder-data-valid
      await runGit(fixture.repoRoot, ["reset", "--hard", prevTip]);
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
            "silvermoon-folder": folderOut,
            branch: {
              ...branchOut,
              observed: {
                ...branchOut.observed,
                head: legacyHead,
                tip: prevTip,
              },
            },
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
          "silvermoon-folder": folderOut,
          branch: {
            ...branchOut,
            observed: {
              ...branchOut.observed,
              head: badJsonHead,
              tip: prevTip,
            },
          },
        }),
      );
      expect(badJsonIdea.pass).toBe(false);
      if (!badJsonIdea.pass) {
        expect(badJsonIdea.problems[0].code).toBe("idea-folder-data-valid");
      }

      // checkStage synchronization failure path
      await runGit(fixture.repoRoot, ["reset", "--hard", prevTip]);
      const syncRes = checkStage(
        input,
        makeContext("requirements", {
          "idea-folder": {
            state: { level: "requirements", step: "synchronization" },
            brief: { idea: fixture.ideaId },
          },
        }),
      );
      expect(syncRes).toMatchObject({
        pass: false,
        problems: [{ code: "requirements-synchronized" }],
      });
    });
  },
);
