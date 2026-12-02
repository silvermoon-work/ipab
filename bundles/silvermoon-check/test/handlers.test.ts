import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { CheckpointHandlerContext } from "@ipab/check-spec/bundle";
import { jcs } from "../src/domain.js";
import { directoryTree, eventSchemaCid } from "../src/flat.js";
import {
  checkBranch,
  checkGlobal,
  checkIdeaFolder,
  checkRepository,
  checkSilvermoonFolder,
  checkStage,
  STAGE_IDS,
  type BranchOutput,
  type GlobalOutput,
  type IdeaFolderOutput,
  type RepositoryOutput,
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
  const { stdout } = await execFileAsync("git", [...args], {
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
  });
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
  readonly userHome: string;
  readonly bareRemote: string;
  readonly repoRoot: string;
  readonly ideaId: string;
  readonly revisions: Record<StageId, string>;
  readonly createdAt: string;
}

async function createIdeaFixture(options?: {
  extraEvents?: readonly Record<string, unknown>[];
  customConfig?: string;
}): Promise<IdeaFixture> {
  const root = await makeTempDir("idea-fixture-");
  const userHome = join(root, "home");
  const bareRemote = join(root, "remote.git");
  const repoRoot = join(root, "repo");
  await mkdir(userHome, { recursive: true });
  await mkdir(bareRemote, { recursive: true });
  await mkdir(repoRoot, { recursive: true });

  await runGit(bareRemote, ["init", "--bare", "--initial-branch=main"]);
  await runGit(repoRoot, ["init", "--initial-branch=main"]);
  await runGit(repoRoot, ["remote", "add", "origin", bareRemote]);

  const configText =
    options?.customConfig ??
    [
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
    ...(options?.extraEvents ?? []),
  ];
  const eventSource = events.map((event) => jcs(event)).join("\n") + "\n";
  await writeFile(join(ideaDir, "events.jsonl"), eventSource);

  await runGit(repoRoot, ["add", "."]);
  await runGit(repoRoot, ["commit", "-m", "initial idea"]);
  await runGit(repoRoot, ["push", "-u", "origin", "main"]);

  return { userHome, bareRemote, repoRoot, ideaId, revisions, createdAt };
}

afterEach(async () => {
  delete process.env.SILVERMOON_CHECK_LOCAL_REMOTE;
  delete process.env.SILVERMOON_CHECK_REFRESH;
  delete process.env.SILVERMOON_ENTRY;
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("silvermoon-check handlers", { tags: ["unit"] }, () => {
  it("validates global installation, personal skill link, and user configuration", async () => {
    const root = await makeTempDir("global-");
    const userHome = join(root, "home");
    const installRoot = join(root, "pkg");
    const binDir = join(root, "bin");
    await mkdir(join(userHome, ".config", "silvermoon"), { recursive: true });
    await mkdir(join(userHome, ".copilot", "skills"), { recursive: true });
    await mkdir(join(installRoot, "dist"), { recursive: true });
    await mkdir(join(installRoot, "skills", "silvermoon"), { recursive: true });
    await mkdir(binDir, { recursive: true });

    const entryFile = join(installRoot, "dist", "bin.js");
    await writeFile(entryFile, "#!/usr/bin/env node\n");
    await writeFile(
      join(installRoot, "package.json"),
      JSON.stringify({
        name: "@silvermoon-work/silvermoon",
        bin: { silvermoon: "./dist/bin.js" },
      }),
    );
    await writeFile(
      join(userHome, ".config", "silvermoon", "config.yaml"),
      "version: 1\npreferredLanguage: zh-CN\n",
    );

    const shimPath =
      process.platform === "win32"
        ? join(binDir, "silvermoon.cmd")
        : join(binDir, "silvermoon");
    if (process.platform === "win32") {
      await writeFile(shimPath, `@node "${entryFile}" %*\r\n`);
    } else {
      await symlink(entryFile, shimPath);
    }

    const skillLink = join(userHome, ".copilot", "skills", "silvermoon");
    await symlink(
      join(installRoot, "skills", "silvermoon"),
      skillLink,
      process.platform === "win32" ? "junction" : "dir",
    );

    const savedPath = process.env.PATH;
    try {
      process.env.PATH = `${binDir}${delimiter}${savedPath ?? ""}`;
      const input: SilvermoonInput = {
        userHome,
        repoRoot: root,
        idea: "202605011000abcd",
      };

      const passResult = await checkGlobal(input, makeContext("global"));
      expect(passResult).toEqual({
        pass: true,
        output: { userLanguage: "zh-CN" },
      });

      // Invalid user config fails global-configuration-valid
      await writeFile(
        join(userHome, ".config", "silvermoon", "config.yaml"),
        "version: 99\n",
      );
      const badConfig = await checkGlobal(input, makeContext("global"));
      expect(badConfig.pass).toBe(false);
      if (!badConfig.pass) {
        expect(badConfig.problems.map((p) => p.code)).toContain(
          "global-configuration-valid",
        );
      }

      // Missing silvermoon on PATH fails global-runtime-ready
      await writeFile(
        join(userHome, ".config", "silvermoon", "config.yaml"),
        "version: 1\n",
      );
      process.env.PATH = root;
      const missingBin = await checkGlobal(input, makeContext("global"));
      expect(missingBin.pass).toBe(false);
      if (!missingBin.pass) {
        expect(missingBin.problems.map((p) => p.code)).toContain(
          "global-runtime-ready",
        );
      }
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it("checks repository root, attached branch, and clean worktree", async () => {
    const fixture = await createIdeaFixture();
    const input: SilvermoonInput = {
      userHome: fixture.userHome,
      repoRoot: fixture.repoRoot,
      idea: fixture.ideaId,
    };
    const globalOut: GlobalOutput = { userLanguage: undefined };

    const ok = await checkRepository(
      input,
      makeContext("repository", { global: globalOut }),
    );
    expect(ok.pass).toBe(true);

    // Dirty worktree fails repository-worktree-clean
    await writeFile(join(fixture.repoRoot, "dirty.txt"), "x\n");
    const dirty = await checkRepository(
      input,
      makeContext("repository", { global: globalOut }),
    );
    expect(dirty.pass).toBe(false);
    if (!dirty.pass) {
      expect(dirty.problems[0].code).toBe("repository-worktree-clean");
    }
    await rm(join(fixture.repoRoot, "dirty.txt"));

    // Detached HEAD fails repository-branch-attached
    const head = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
    await runGit(fixture.repoRoot, ["checkout", "--detach", head]);
    const detached = await checkRepository(
      input,
      makeContext("repository", { global: globalOut }),
    );
    expect(detached.pass).toBe(false);
    if (!detached.pass) {
      expect(detached.problems[0].code).toBe("repository-branch-attached");
    }

    // Subdirectory fails repository-root-valid
    const subdir = await checkRepository(
      { ...input, repoRoot: join(fixture.repoRoot, ".silvermoon") },
      makeContext("repository", { global: globalOut }),
    );
    expect(subdir.pass).toBe(false);
    if (!subdir.pass) {
      expect(subdir.problems[0].code).toBe("repository-root-valid");
    }
  });

  it("checks branch, silvermoon-folder, idea-folder, and all 7 stages through completion", async () => {
    const fixture = await createIdeaFixture();
    process.env.SILVERMOON_CHECK_LOCAL_REMOTE = fixture.bareRemote;
    const input: SilvermoonInput = {
      userHome: fixture.userHome,
      repoRoot: fixture.repoRoot,
      idea: fixture.ideaId,
    };
    const globalOut: GlobalOutput = { userLanguage: "zh-CN" };

    const repoRes = await checkRepository(
      input,
      makeContext("repository", { global: globalOut }),
    );
    expect(repoRes.pass).toBe(true);
    if (!repoRes.pass) throw new Error("expected repository pass");
    const repoOut = repoRes.output as RepositoryOutput;

    const branchRes = await checkBranch(
      input,
      makeContext("branch", { global: globalOut, repository: repoOut }),
    );
    expect(branchRes.pass).toBe(true);
    if (!branchRes.pass) throw new Error("expected branch pass");
    const branchOut = branchRes.output as BranchOutput;

    const folderRes = await checkSilvermoonFolder(
      input,
      makeContext("silvermoon-folder", {
        global: globalOut,
        repository: repoOut,
        branch: branchOut,
      }),
    );
    expect(folderRes.pass).toBe(true);

    const ideaRes = await checkIdeaFolder(
      input,
      makeContext("idea-folder", {
        global: globalOut,
        repository: repoOut,
        branch: branchOut,
        "silvermoon-folder": undefined,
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
      expect(reqStage.problems[0].code).toBe("requirements-submission-current");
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
    const repo2 = await checkRepository(
      input,
      makeContext("repository", { global: globalOut }),
    );
    expect(repo2.pass).toBe(true);
    if (!repo2.pass) throw new Error("expected repo2 pass");
    const unsynced = await checkBranch(
      input,
      makeContext("branch", {
        global: globalOut,
        repository: repo2.output as RepositoryOutput,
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
        global: globalOut,
        repository: repo2.output as RepositoryOutput,
      }),
    );
    expect(branch2.pass).toBe(true);
    if (!branch2.pass) throw new Error("expected branch2 pass");

    const idea2 = await checkIdeaFolder(
      input,
      makeContext("idea-folder", {
        global: globalOut,
        repository: repo2.output as RepositoryOutput,
        branch: branch2.output as BranchOutput,
        "silvermoon-folder": undefined,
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
      userHome: fixture.userHome,
      repoRoot: fixture.repoRoot,
      idea: fixture.ideaId,
    };
    const globalOut: GlobalOutput = { userLanguage: undefined };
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

    const repoRes = await checkRepository(
      input,
      makeContext("repository", { global: globalOut }),
    );
    if (!repoRes.pass) throw new Error("expected repo pass");
    const branchRes = await checkBranch(
      input,
      makeContext("branch", {
        global: globalOut,
        repository: repoRes.output as RepositoryOutput,
      }),
    );
    if (!branchRes.pass) throw new Error("expected branch pass");
    const ideaRes = await checkIdeaFolder(
      input,
      makeContext("idea-folder", {
        global: globalOut,
        repository: repoRes.output as RepositoryOutput,
        branch: branchRes.output as BranchOutput,
        "silvermoon-folder": undefined,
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

    const repo2 = await checkRepository(
      input,
      makeContext("repository", { global: globalOut }),
    );
    if (!repo2.pass) throw new Error("expected repo2 pass");
    const branch2 = await checkBranch(
      input,
      makeContext("branch", {
        global: globalOut,
        repository: repo2.output as RepositoryOutput,
      }),
    );
    if (!branch2.pass) throw new Error("expected branch2 pass");
    const abandoned = await checkIdeaFolder(
      input,
      makeContext("idea-folder", {
        global: globalOut,
        repository: repo2.output as RepositoryOutput,
        branch: branch2.output as BranchOutput,
        "silvermoon-folder": undefined,
      }),
    );
    expect(abandoned.pass).toBe(false);
    if (!abandoned.pass) {
      expect(abandoned.problems[0].code).toBe("idea-folder-active");
    }
  });
});
