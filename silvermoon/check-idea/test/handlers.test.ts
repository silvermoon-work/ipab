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
  legacyEventSchemaCid,
} from "@silvermoon-work/silvermoon-core";
import {
  checkBranch,
  checkIdeaFolder,
  checkRepository,
  checkSilvermoonFolder,
  checkStage,
  formatStageDiagnosticMessage,
  STAGE_IDS,
  type BranchOutput,
  type IdeaBrief,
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

    it("ignores uncommitted worktree policy edits and checks only committed synced state (TC-07.1)", async () => {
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
      const baseEvents: Record<string, unknown>[] = [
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
        baseEvents.map((e) => jcs(e)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, [
        "commit",
        "-m",
        "submit and delegate accept",
      ]);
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
      const branchClean = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      if (!branchClean.pass) throw new Error("expected clean branch pass");
      const branchOut = branchClean.output as BranchOutput;

      // Modify uncommitted worktree events.jsonl & config.yaml to relax requirements
      await writeFile(
        eventsPath,
        [
          ...baseEvents,
          {
            at: "2026-05-01T10:00:03.000Z",
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          },
          {
            at: "2026-05-01T10:00:04.000Z",
            type: "accept",
            object: "requirements",
            revision: fixture.revisions.requirements,
            upstream: null,
            authority: "delegate",
          },
        ]
          .map((e) => jcs(e))
          .join("\n") + "\n",
      );
      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        [
          "version: 2",
          "primaryRepository: example/project",
          "primaryBranch: main",
          "checkpointAcceptance:",
          "  requirements: delegated",
          "",
        ].join("\n"),
      );

      // checkBranch rejects dirty worktree
      const dirtyBranch = await checkBranch(
        input,
        makeContext("branch", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
        }),
      );
      expect(dirtyBranch.pass).toBe(false);

      // checkIdeaFolder / checkStage read HEAD snapshot only, ignoring uncommitted edits
      const ideaRes = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: repoOut,
          "silvermoon-folder": folderOut,
          branch: branchOut,
        }),
      );
      expect(ideaRes.pass).toBe(true);
      if (!ideaRes.pass) throw new Error("expected idea pass");
      const ideaOut = ideaRes.output as IdeaFolderOutput;
      expect(ideaOut.brief.acceptanceModes.requirements).toBe("consensus");
      expect(ideaOut.brief.acceptanceSources.requirements).toBe("default");
      const stageRes = await checkStage(
        input,
        makeContext("requirements", { "idea-folder": ideaOut }),
      );
      expect(stageRes.pass).toBe(false);
    });

    it("outputs structured acceptanceSources, diagnostic, and readable message in checkStage (TC-07.2)", async () => {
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

      const runUpToIdea = async () => {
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
        const ideaRes = await checkIdeaFolder(
          input,
          makeContext("idea-folder", {
            repository: repoOut,
            "silvermoon-folder": folderOut,
            branch: branchOut,
          }),
        );
        if (!ideaRes.pass) throw new Error("expected idea pass");
        return ideaRes.output as IdeaFolderOutput;
      };

      // Prefix: requirements + research-scope accepted
      const prefixEvents: Record<string, unknown>[] = [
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
          authority: "user",
        },
        {
          at: "2026-05-01T10:00:03.000Z",
          type: "submit",
          object: "research-scope",
          revision: fixture.revisions["research-scope"],
          upstream: fixture.revisions.requirements,
        },
        {
          at: "2026-05-01T10:00:04.000Z",
          type: "accept",
          object: "research-scope",
          revision: fixture.revisions["research-scope"],
          upstream: fixture.revisions.requirements,
          authority: "user",
        },
      ];

      // Scenario 1: technical-spec awaiting acceptance under delegated (idea)
      const s1Events = [
        ...prefixEvents,
        {
          at: "2026-05-01T10:00:05.000Z",
          type: "setCheckpointAcceptance",
          object: "technical-spec",
          mode: "delegated",
        },
        {
          at: "2026-05-01T10:00:06.000Z",
          type: "submit",
          object: "technical-spec",
          revision: fixture.revisions["technical-spec"],
          upstream: fixture.revisions["research-scope"],
        },
      ];
      await writeFile(
        eventsPath,
        s1Events.map((e) => jcs(e)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "scenario 1"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      const s1Out = await runUpToIdea();
      expect(s1Out.brief.acceptanceModes["technical-spec"]).toBe("delegated");
      expect(s1Out.brief.acceptanceSources["technical-spec"]).toBe("idea");
      expect(s1Out.brief.diagnostic).toEqual({
        kind: "accept-missing",
        currentMode: "delegated",
        currentSource: "idea",
      });
      const s1Stage = await checkStage(
        input,
        makeContext("technical-spec", { "idea-folder": s1Out }),
      );
      expect(s1Stage.pass).toBe(false);
      if (!s1Stage.pass) {
        const ctx = s1Stage.problems[0].context as IdeaBrief & {
          message: string;
        };
        expect(ctx.message).toContain("technical-spec");
        expect(ctx.message).toContain("delegated");
        expect(ctx.message).toContain("source: idea");
      }

      // Scenario 2: D2 Scenario B on technical-spec (delegate under consensus, then relax to delegated)
      const s2Fixture = await createIdeaFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = s2Fixture.bareRemote;
      const s2Input: SilvermoonInput = {
        repoRoot: s2Fixture.repoRoot,
        idea: s2Fixture.ideaId,
      };
      const s2EventsPath = join(
        s2Fixture.repoRoot,
        ".silvermoon",
        "i",
        s2Fixture.ideaId,
        "events.jsonl",
      );
      const s2Events = [
        ...prefixEvents,
        {
          at: "2026-05-01T10:00:05.000Z",
          type: "submit",
          object: "technical-spec",
          revision: s2Fixture.revisions["technical-spec"],
          upstream: s2Fixture.revisions["research-scope"],
        },
        {
          at: "2026-05-01T10:00:06.000Z",
          type: "accept",
          object: "technical-spec",
          revision: s2Fixture.revisions["technical-spec"],
          upstream: s2Fixture.revisions["research-scope"],
          authority: "delegate",
        },
        {
          at: "2026-05-01T10:00:07.000Z",
          type: "setCheckpointAcceptance",
          object: "technical-spec",
          mode: "delegated",
        },
      ];
      await writeFile(
        s2EventsPath,
        s2Events.map((e) => jcs(e)).join("\n") + "\n",
      );
      await runGit(s2Fixture.repoRoot, ["add", "."]);
      await runGit(s2Fixture.repoRoot, ["commit", "-m", "scenario 2"]);
      await runGit(s2Fixture.repoRoot, ["push", "origin", "main"]);

      const r2 = await checkRepository(s2Input, makeContext("repository"));
      if (!r2.pass) throw new Error("expected r2 pass");
      const f2 = await checkSilvermoonFolder(
        s2Input,
        makeContext("silvermoon-folder", {
          repository: r2.output as RepositoryOutput,
        }),
      );
      if (!f2.pass) throw new Error("expected f2 pass");
      const b2 = await checkBranch(
        s2Input,
        makeContext("branch", {
          repository: r2.output as RepositoryOutput,
          "silvermoon-folder": f2.output as SilvermoonFolderOutput,
        }),
      );
      if (!b2.pass) throw new Error("expected b2 pass");
      const i2 = await checkIdeaFolder(
        s2Input,
        makeContext("idea-folder", {
          repository: r2.output as RepositoryOutput,
          "silvermoon-folder": f2.output as SilvermoonFolderOutput,
          branch: b2.output as BranchOutput,
        }),
      );
      if (!i2.pass) throw new Error("expected i2 pass");
      const s2Stage = await checkStage(
        s2Input,
        makeContext("technical-spec", { "idea-folder": i2.output }),
      );
      expect(s2Stage.pass).toBe(false);
      if (!s2Stage.pass) {
        const ctx = s2Stage.problems[0].context as IdeaBrief & {
          message: string;
        };
        expect(ctx.diagnostic?.kind).toBe("accept-insufficient-authority");
        expect(ctx.message).toContain("consensus (source: default)");
        expect(ctx.message).toContain("cannot be revived retroactively");
        expect(ctx.message).toContain("delegated (source: idea)");
      }

      // Scenario 3: technical-spec directory modified without re-submit -> submit-stale (revision-changed)
      await writeFile(
        join(
          s2Fixture.repoRoot,
          ".silvermoon",
          "i",
          s2Fixture.ideaId,
          "technical-spec",
          "Spec.md",
        ),
        "# technical-spec updated\n",
      );
      await runGit(s2Fixture.repoRoot, ["add", "."]);
      await runGit(s2Fixture.repoRoot, ["commit", "-m", "scenario 3"]);
      await runGit(s2Fixture.repoRoot, ["push", "origin", "main"]);

      const r3 = await checkRepository(s2Input, makeContext("repository"));
      if (!r3.pass) throw new Error("expected r3 pass");
      const f3 = await checkSilvermoonFolder(
        s2Input,
        makeContext("silvermoon-folder", {
          repository: r3.output as RepositoryOutput,
        }),
      );
      if (!f3.pass) throw new Error("expected f3 pass");
      const b3 = await checkBranch(
        s2Input,
        makeContext("branch", {
          repository: r3.output as RepositoryOutput,
          "silvermoon-folder": f3.output as SilvermoonFolderOutput,
        }),
      );
      if (!b3.pass) throw new Error("expected b3 pass");
      const i3 = await checkIdeaFolder(
        s2Input,
        makeContext("idea-folder", {
          repository: r3.output as RepositoryOutput,
          "silvermoon-folder": f3.output as SilvermoonFolderOutput,
          branch: b3.output as BranchOutput,
        }),
      );
      if (!i3.pass) throw new Error("expected i3 pass");
      const s3Stage = await checkStage(
        s2Input,
        makeContext("technical-spec", { "idea-folder": i3.output }),
      );
      expect(s3Stage.pass).toBe(false);
      if (!s3Stage.pass) {
        const ctx = s3Stage.problems[0].context as IdeaBrief & {
          message: string;
        };
        expect(ctx.diagnostic?.kind).toBe("submit-stale");
        expect(ctx.message).toContain("revision-changed");
        expect(ctx.message).toContain("re-submit");
      }

      // Also verify formatStageDiagnosticMessage handles synchronization-pending
      const syncMsg = formatStageDiagnosticMessage("requirements", {
        ...(i3.output as IdeaFolderOutput).brief,
        diagnostic: {
          kind: "synchronization-pending",
          reason: "accept-unsynchronized",
        },
      });
      expect(syncMsg).toContain("accept-unsynchronized");
    });

    it("supports legacy v1 Idea regression and explicit v1 -> v2 upgrade progression (TC-07.3)", async () => {
      const fixture = await createIdeaFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
      const v1IdeaId = "2026050110051111";
      const v1CreatedAt = "2026-05-01T10:05:00.000Z";
      const v1Dir = join(fixture.repoRoot, ".silvermoon", "i", v1IdeaId);
      const revisions = {} as Record<StageId, string>;
      for (const stage of STAGE_IDS) {
        await mkdir(join(v1Dir, stage), { recursive: true });
        const content = `# v1 ${stage}\n`;
        await writeFile(join(v1Dir, stage, "Spec.md"), content);
        revisions[stage] = directoryTree(
          new Map([["Spec.md", Buffer.from(content, "utf8")]]),
        );
      }
      const v1Events: Record<string, unknown>[] = [
        {
          at: v1CreatedAt,
          type: "created",
          idea: v1IdeaId,
          eventSchemaCid: legacyEventSchemaCid,
        },
        {
          at: "2026-05-01T10:05:01.000Z",
          type: "submit",
          object: "requirements",
          revision: revisions.requirements,
          upstream: null,
        },
        {
          at: "2026-05-01T10:05:02.000Z",
          type: "accept",
          object: "requirements",
          revision: revisions.requirements,
          upstream: null,
          authority: "user",
        },
      ];
      await writeFile(
        join(v1Dir, "events.jsonl"),
        v1Events.map((e) => jcs(e)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add legacy v1 idea"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      const input: SilvermoonInput = {
        repoRoot: fixture.repoRoot,
        idea: v1IdeaId,
      };
      const r1 = await checkRepository(input, makeContext("repository"));
      if (!r1.pass) throw new Error("expected r1 pass");
      const f1 = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: r1.output as RepositoryOutput,
        }),
      );
      if (!f1.pass) throw new Error("expected f1 pass");
      const b1 = await checkBranch(
        input,
        makeContext("branch", {
          repository: r1.output as RepositoryOutput,
          "silvermoon-folder": f1.output as SilvermoonFolderOutput,
        }),
      );
      if (!b1.pass) throw new Error("expected b1 pass");
      const i1 = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: r1.output as RepositoryOutput,
          "silvermoon-folder": f1.output as SilvermoonFolderOutput,
          branch: b1.output as BranchOutput,
        }),
      );
      expect(i1.pass).toBe(true);
      if (!i1.pass) throw new Error("expected i1 pass");
      expect(
        (
          await checkStage(
            input,
            makeContext("requirements", { "idea-folder": i1.output }),
          )
        ).pass,
      ).toBe(true);

      // Fixture B: append upgradeEventSchema(v1 -> v2) + setCheckpointAcceptance(research-scope, delegated) + delegate accept
      const upgradedEvents = [
        ...v1Events,
        {
          at: "2026-05-01T10:06:00.000Z",
          type: "upgradeEventSchema",
          fromEventSchemaCid: legacyEventSchemaCid,
          eventSchemaCid,
        },
        {
          at: "2026-05-01T10:06:01.000Z",
          type: "setCheckpointAcceptance",
          object: "research-scope",
          mode: "delegated",
        },
        {
          at: "2026-05-01T10:06:02.000Z",
          type: "submit",
          object: "research-scope",
          revision: revisions["research-scope"],
          upstream: revisions.requirements,
        },
        {
          at: "2026-05-01T10:06:03.000Z",
          type: "accept",
          object: "research-scope",
          revision: revisions["research-scope"],
          upstream: revisions.requirements,
          authority: "delegate",
        },
      ];
      await writeFile(
        join(v1Dir, "events.jsonl"),
        upgradedEvents.map((e) => jcs(e)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, [
        "commit",
        "-m",
        "upgrade v1 to v2 and delegate research-scope",
      ]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      const r2 = await checkRepository(input, makeContext("repository"));
      if (!r2.pass) throw new Error("expected r2 pass");
      const f2 = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: r2.output as RepositoryOutput,
        }),
      );
      if (!f2.pass) throw new Error("expected f2 pass");
      const b2 = await checkBranch(
        input,
        makeContext("branch", {
          repository: r2.output as RepositoryOutput,
          "silvermoon-folder": f2.output as SilvermoonFolderOutput,
        }),
      );
      if (!b2.pass) throw new Error("expected b2 pass");
      const i2 = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: r2.output as RepositoryOutput,
          "silvermoon-folder": f2.output as SilvermoonFolderOutput,
          branch: b2.output as BranchOutput,
        }),
      );
      expect(i2.pass).toBe(true);
      if (!i2.pass) throw new Error("expected i2 pass");
      expect(
        (
          await checkStage(
            input,
            makeContext("research-scope", { "idea-folder": i2.output }),
          )
        ).pass,
      ).toBe(true);
      expect((i2.output as IdeaFolderOutput).state.level).toBe(
        "technical-spec",
      );
    });

    it("supports delegated deployment acceptance and blocks tightened/consensus deployment (TC-07.4)", async () => {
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

      const firstSixEvents: Record<string, unknown>[] = [
        {
          at: fixture.createdAt,
          type: "created",
          idea: fixture.ideaId,
          eventSchemaCid,
        },
      ];
      let sec = 1;
      let upstream: string | null = null;
      for (const stage of STAGE_IDS.slice(0, 6)) {
        const rev = fixture.revisions[stage];
        firstSixEvents.push(
          {
            at: `2026-05-01T10:00:${String(sec++).padStart(2, "0")}.000Z`,
            type: "submit",
            object: stage,
            revision: rev,
            upstream,
          },
          {
            at: `2026-05-01T10:00:${String(sec++).padStart(2, "0")}.000Z`,
            type: "accept",
            object: stage,
            revision: rev,
            upstream,
            authority:
              stage === "test-spec" || stage === "implementation"
                ? "delegate"
                : "user",
          },
        );
        upstream = rev;
      }

      // Fixture A: delegate deployment
      const delegatedDeployEvents = [
        ...firstSixEvents,
        {
          at: `2026-05-01T10:00:${String(sec++).padStart(2, "0")}.000Z`,
          type: "setCheckpointAcceptance",
          object: "deployment",
          mode: "delegated",
        },
        {
          at: `2026-05-01T10:00:${String(sec++).padStart(2, "0")}.000Z`,
          type: "submit",
          object: "deployment",
          revision: fixture.revisions.deployment,
          upstream,
        },
        {
          at: `2026-05-01T10:00:${String(sec).padStart(2, "0")}.000Z`,
          type: "accept",
          object: "deployment",
          revision: fixture.revisions.deployment,
          upstream,
          authority: "delegate",
        },
      ];
      await writeFile(
        eventsPath,
        delegatedDeployEvents.map((e) => jcs(e)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "delegated deployment"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      const rA = await checkRepository(input, makeContext("repository"));
      if (!rA.pass) throw new Error("expected rA pass");
      const fA = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: rA.output as RepositoryOutput,
        }),
      );
      if (!fA.pass) throw new Error("expected fA pass");
      const bA = await checkBranch(
        input,
        makeContext("branch", {
          repository: rA.output as RepositoryOutput,
          "silvermoon-folder": fA.output as SilvermoonFolderOutput,
        }),
      );
      if (!bA.pass) throw new Error("expected bA pass");
      const iA = await checkIdeaFolder(
        input,
        makeContext("idea-folder", {
          repository: rA.output as RepositoryOutput,
          "silvermoon-folder": fA.output as SilvermoonFolderOutput,
          branch: bA.output as BranchOutput,
        }),
      );
      if (!iA.pass) throw new Error("expected iA pass");
      expect((iA.output as IdeaFolderOutput).state.level).toBe("completed");
      expect(
        (
          await checkStage(
            input,
            makeContext("deployment", { "idea-folder": iA.output }),
          )
        ).pass,
      ).toBe(true);

      // Fixture B: consensus deployment rejects delegate accept
      const fixtureB = await createIdeaFixture();
      process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixtureB.bareRemote;
      const inputB: SilvermoonInput = {
        repoRoot: fixtureB.repoRoot,
        idea: fixtureB.ideaId,
      };
      const eventsPathB = join(
        fixtureB.repoRoot,
        ".silvermoon",
        "i",
        fixtureB.ideaId,
        "events.jsonl",
      );
      const consensusDeployEvents = [
        ...firstSixEvents,
        {
          at: "2026-05-01T10:00:30.000Z",
          type: "submit",
          object: "deployment",
          revision: fixtureB.revisions.deployment,
          upstream,
        },
        {
          at: "2026-05-01T10:00:31.000Z",
          type: "accept",
          object: "deployment",
          revision: fixtureB.revisions.deployment,
          upstream,
          authority: "delegate",
        },
      ];
      await writeFile(
        eventsPathB,
        consensusDeployEvents.map((e) => jcs(e)).join("\n") + "\n",
      );
      await runGit(fixtureB.repoRoot, ["add", "."]);
      await runGit(fixtureB.repoRoot, ["commit", "-m", "consensus deployment"]);
      await runGit(fixtureB.repoRoot, ["push", "origin", "main"]);

      const rB = await checkRepository(inputB, makeContext("repository"));
      if (!rB.pass) throw new Error("expected rB pass");
      const fB = await checkSilvermoonFolder(
        inputB,
        makeContext("silvermoon-folder", {
          repository: rB.output as RepositoryOutput,
        }),
      );
      if (!fB.pass) throw new Error("expected fB pass");
      const bB = await checkBranch(
        inputB,
        makeContext("branch", {
          repository: rB.output as RepositoryOutput,
          "silvermoon-folder": fB.output as SilvermoonFolderOutput,
        }),
      );
      if (!bB.pass) throw new Error("expected bB pass");
      const iB = await checkIdeaFolder(
        inputB,
        makeContext("idea-folder", {
          repository: rB.output as RepositoryOutput,
          "silvermoon-folder": fB.output as SilvermoonFolderOutput,
          branch: bB.output as BranchOutput,
        }),
      );
      if (!iB.pass) throw new Error("expected iB pass");
      const deployB = await checkStage(
        inputB,
        makeContext("deployment", { "idea-folder": iB.output }),
      );
      expect(deployB.pass).toBe(false);
      if (!deployB.pass) {
        expect(deployB.problems[0].code).toBe("deployment-acceptance-valid");
        expect(
          (deployB.problems[0].context as IdeaBrief).diagnostic?.kind,
        ).toBe("accept-insufficient-authority");
      }
    });

    it("maps schema-trust, unupgraded v1 policy, identity tamper, prefix rewrite, and null project config to exact problem codes (TC-07.5)", async () => {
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

      // Start with a valid v1 idea in primary
      const v1Id = "2026050110052222";
      const v1CreatedAt = "2026-05-01T10:05:00.000Z";
      const v1Dir = join(fixture.repoRoot, ".silvermoon", "i", v1Id);
      for (const stage of STAGE_IDS) {
        await mkdir(join(v1Dir, stage), { recursive: true });
        await writeFile(join(v1Dir, stage, "Spec.md"), `# ${stage}\n`);
      }
      const v1Created = {
        at: v1CreatedAt,
        type: "created",
        idea: v1Id,
        eventSchemaCid: legacyEventSchemaCid,
      };
      await writeFile(join(v1Dir, "events.jsonl"), `${jcs(v1Created)}\n`);
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add v1 baseline"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);

      const r0 = await checkRepository(input, makeContext("repository"));
      if (!r0.pass) throw new Error("expected r0 pass");
      const f0 = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: r0.output as RepositoryOutput,
        }),
      );
      if (!f0.pass) throw new Error("expected f0 pass");
      const b0 = await checkBranch(
        input,
        makeContext("branch", {
          repository: r0.output as RepositoryOutput,
          "silvermoon-folder": f0.output as SilvermoonFolderOutput,
        }),
      );
      if (!b0.pass) throw new Error("expected b0 pass");
      const baseBranch = b0.output as BranchOutput;
      const baseTip = baseBranch.observed.tip;

      const checkAgainstBase = async (targetIdea: string) => {
        const head = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
        return checkIdeaFolder(
          { repoRoot: fixture.repoRoot, idea: targetIdea },
          makeContext("idea-folder", {
            repository: { root: fixture.repoRoot, head },
            "silvermoon-folder": f0.output as SilvermoonFolderOutput,
            branch: {
              ...baseBranch,
              observed: { ...baseBranch.observed, head, tip: baseTip },
            },
          }),
        );
      };

      // 1. Unknown eventSchemaCid -> idea-folder-data-valid
      await writeFile(
        eventsPath,
        `${jcs({ at: fixture.createdAt, type: "created", idea: fixture.ideaId, eventSchemaCid: "bwrongcid" })}\n`,
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "unknown cid"]);
      const res1 = await checkAgainstBase(fixture.ideaId);
      expect(res1.pass).toBe(false);
      if (!res1.pass) {
        expect(res1.problems[0].code).toBe("idea-folder-data-valid");
      }

      // 2. Unupgraded v1 appending setCheckpointAcceptance -> idea-folder-data-valid
      await runGit(fixture.repoRoot, ["reset", "--hard", baseTip]);
      await writeFile(
        join(v1Dir, "events.jsonl"),
        [
          jcs(v1Created),
          jcs({
            at: "2026-05-01T10:05:05.000Z",
            type: "setCheckpointAcceptance",
            object: "requirements",
            mode: "delegated",
          }),
        ].join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "unupgraded v1 policy"]);
      const res2 = await checkAgainstBase(v1Id);
      expect(res2.pass).toBe(false);
      if (!res2.pass) {
        expect(res2.problems[0].code).toBe("idea-folder-data-valid");
      }

      // 3. Tampering created.eventSchemaCid (v1 -> v2) -> idea-folder-identity-immutable
      await runGit(fixture.repoRoot, ["reset", "--hard", baseTip]);
      await writeFile(
        join(v1Dir, "events.jsonl"),
        `${jcs({ ...v1Created, eventSchemaCid })}\n`,
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "tamper schema cid"]);
      const res3 = await checkAgainstBase(v1Id);
      expect(res3.pass).toBe(false);
      if (!res3.pass) {
        expect(res3.problems[0].code).toBe("idea-folder-identity-immutable");
      }

      // 4. Rewriting/truncating events.jsonl prefix -> idea-folder-event-history-append-only
      await runGit(fixture.repoRoot, ["reset", "--hard", baseTip]);
      await writeFile(
        join(v1Dir, "events.jsonl"),
        [
          jcs(v1Created),
          jcs({
            at: "2026-05-01T10:05:01.000Z",
            type: "setAlias",
            alias: "v1-a",
          }),
        ].join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "append alias"]);
      await runGit(fixture.repoRoot, ["push", "origin", "main"]);
      const tipWithAlias = await runGit(fixture.repoRoot, [
        "rev-parse",
        "HEAD",
      ]);
      await writeFile(
        join(v1Dir, "events.jsonl"),
        [
          jcs(v1Created),
          jcs({
            at: "2026-05-01T10:05:01.000Z",
            type: "setAlias",
            alias: "v1-b",
          }),
        ].join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "rewrite alias"]);
      const rewrittenHead = await runGit(fixture.repoRoot, [
        "rev-parse",
        "HEAD",
      ]);
      const res4 = await checkIdeaFolder(
        { repoRoot: fixture.repoRoot, idea: v1Id },
        makeContext("idea-folder", {
          repository: { root: fixture.repoRoot, head: rewrittenHead },
          "silvermoon-folder": f0.output as SilvermoonFolderOutput,
          branch: {
            ...baseBranch,
            observed: {
              ...baseBranch.observed,
              head: rewrittenHead,
              tip: tipWithAlias,
            },
          },
        }),
      );
      expect(res4.pass).toBe(false);
      if (!res4.pass) {
        expect(res4.problems[0].code).toBe(
          "idea-folder-event-history-append-only",
        );
      }

      // 5. Project config with null in checkpointAcceptance -> silvermoon-folder-config-valid
      await runGit(fixture.repoRoot, ["reset", "--hard", tipWithAlias]);
      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        [
          "version: 2",
          "primaryRepository: example/project",
          "primaryBranch: main",
          "checkpointAcceptance:",
          "  technical-spec: null",
          "",
        ].join("\n"),
      );
      const res5 = await checkSilvermoonFolder(
        input,
        makeContext("silvermoon-folder", {
          repository: { root: fixture.repoRoot, head: tipWithAlias },
        }),
      );
      expect(res5.pass).toBe(false);
      if (!res5.pass) {
        expect(res5.problems[0].code).toBe("silvermoon-folder-config-valid");
      }
    });
  },
);
