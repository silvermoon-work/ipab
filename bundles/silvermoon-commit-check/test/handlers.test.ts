import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CheckpointHandlerContext } from "@ipab/check-spec/bundle";
import { jcs } from "../src/domain.js";
import { directoryTree, eventSchemaCid } from "../src/flat.js";
import {
  checkCommitHistory,
  checkCommitSnapshot,
  STAGE_IDS,
  type CommitCheckInput,
  type CommitSnapshotOutput,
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

interface CommitFixture {
  readonly repoRoot: string;
  readonly ideaId: string;
  readonly createdAt: string;
  readonly revisions: Record<StageId, string>;
  readonly initialCommit: string;
}

interface CommitFixtureTemplate extends CommitFixture {
  readonly root: string;
}

let baseTemplate: CommitFixtureTemplate | undefined;

async function buildBaseCommitTemplate(): Promise<CommitFixtureTemplate> {
  await mkdir(testWorkRoot, { recursive: true });
  const root = await mkdtemp(join(testWorkRoot, "commit-template-"));
  const repoRoot = join(root, "repo");
  await mkdir(repoRoot, { recursive: true });
  await runGit(repoRoot, ["init", "--initial-branch=main"]);

  await mkdir(join(repoRoot, ".silvermoon"), { recursive: true });
  await writeFile(
    join(repoRoot, ".silvermoon", "config.yaml"),
    [
      "version: 2",
      "primaryRepository: example/project",
      "primaryBranch: main",
      "preferredLanguage: zh-CN",
      "",
    ].join("\n"),
  );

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
    {
      at: "2026-05-01T10:00:01.000Z",
      type: "submit",
      object: "requirements",
      revision: revisions.requirements,
      upstream: null,
    },
  ];
  await writeFile(
    join(ideaDir, "events.jsonl"),
    events.map((event) => jcs(event)).join("\n") + "\n",
  );

  await runGit(repoRoot, ["add", "."]);
  await runGit(repoRoot, ["commit", "-m", "initial idea"]);
  const initialCommit = await runGit(repoRoot, ["rev-parse", "HEAD"]);

  return { root, repoRoot, ideaId, createdAt, revisions, initialCommit };
}

async function createCommitFixture(): Promise<CommitFixture> {
  if (!baseTemplate) {
    baseTemplate = await buildBaseCommitTemplate();
  }
  const root = await makeTempDir("commit-fixture-");
  const repoRoot = join(root, "repo");
  await cp(baseTemplate.repoRoot, repoRoot, { recursive: true });

  return {
    repoRoot,
    ideaId: baseTemplate.ideaId,
    createdAt: baseTemplate.createdAt,
    revisions: baseTemplate.revisions,
    initialCommit: baseTemplate.initialCommit,
  };
}

beforeAll(async () => {
  baseTemplate = await buildBaseCommitTemplate();
}, 30_000);

afterEach(async () => {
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
  "silvermoon-commit-check handlers",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    it("validates worktree append-only events and rejects history rewrite or identity mutation", async () => {
      const fixture = await createCommitFixture();
      const eventsPath = join(
        fixture.repoRoot,
        ".silvermoon",
        "i",
        fixture.ideaId,
        "events.jsonl",
      );
      const input: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: "worktree",
      };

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
      ];

      // Valid append-only accept event passes both checkpoints
      const appended = [
        ...baseEvents,
        {
          at: "2026-05-01T10:00:02.000Z",
          type: "accept",
          object: "requirements",
          revision: fixture.revisions.requirements,
          upstream: null,
          authority: "user",
        },
      ];
      await writeFile(
        eventsPath,
        appended.map((event) => jcs(event)).join("\n") + "\n",
      );

      const snapOk = await checkCommitSnapshot(
        input,
        makeContext("commit-snapshot"),
      );
      expect(snapOk.pass).toBe(true);
      if (!snapOk.pass) throw new Error("expected commit-snapshot pass");

      const histOk = await checkCommitHistory(
        input,
        makeContext("commit-history", {
          "commit-snapshot": snapOk.output as CommitSnapshotOutput,
        }),
      );
      expect(histOk).toEqual({ pass: true, output: undefined });

      // Truncating previous submit event fails commit-history-event-history-append-only
      await writeFile(eventsPath, jcs(baseEvents[0]) + "\n");
      const snapTrunc = await checkCommitSnapshot(
        input,
        makeContext("commit-snapshot"),
      );
      expect(snapTrunc.pass).toBe(true);
      if (!snapTrunc.pass) throw new Error("expected commit-snapshot pass");

      const histTrunc = await checkCommitHistory(
        input,
        makeContext("commit-history", {
          "commit-snapshot": snapTrunc.output as CommitSnapshotOutput,
        }),
      );
      expect(histTrunc.pass).toBe(false);
      if (!histTrunc.pass) {
        expect(histTrunc.problems[0].code).toBe(
          "commit-history-event-history-append-only",
        );
      }

      // Mutating created timestamp (same UTC minute) fails commit-history-idea-identity-immutable
      const mutatedIdentity = [
        {
          at: "2026-05-01T10:00:30.000Z",
          type: "created",
          idea: fixture.ideaId,
          eventSchemaCid,
        },
        baseEvents[1],
      ];
      await writeFile(
        eventsPath,
        mutatedIdentity.map((event) => jcs(event)).join("\n") + "\n",
      );
      const snapId = await checkCommitSnapshot(
        input,
        makeContext("commit-snapshot"),
      );
      expect(snapId.pass).toBe(true);
      if (!snapId.pass) throw new Error("expected commit-snapshot pass");

      const histId = await checkCommitHistory(
        input,
        makeContext("commit-history", {
          "commit-snapshot": snapId.output as CommitSnapshotOutput,
        }),
      );
      expect(histId.pass).toBe(false);
      if (!histId.pass) {
        expect(histId.problems[0].code).toBe(
          "commit-history-idea-identity-immutable",
        );
      }
    });

    it("reads only Git index for staged snapshot and validates committed snapshots", async () => {
      const fixture = await createCommitFixture();
      const eventsPath = join(
        fixture.repoRoot,
        ".silvermoon",
        "i",
        fixture.ideaId,
        "events.jsonl",
      );

      const validAppended = [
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
          type: "setAlias",
          alias: "demo-idea",
        },
      ];
      await writeFile(
        eventsPath,
        validAppended.map((event) => jcs(event)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);

      // Corrupt worktree without staging -> staged snapshot must still pass!
      await writeFile(eventsPath, "not-json\n");
      const stagedInput: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: "staged",
      };
      const stagedSnap = await checkCommitSnapshot(
        stagedInput,
        makeContext("commit-snapshot"),
      );
      expect(stagedSnap.pass).toBe(true);
      if (!stagedSnap.pass) throw new Error("expected staged snapshot pass");
      const stagedHist = await checkCommitHistory(
        stagedInput,
        makeContext("commit-history", {
          "commit-snapshot": stagedSnap.output as CommitSnapshotOutput,
        }),
      );
      expect(stagedHist).toEqual({ pass: true, output: undefined });

      // Commit staged changes and validate by exact 40-hex commit SHA
      await runGit(fixture.repoRoot, ["commit", "-m", "set alias"]);
      const commitSha = await runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);

      const commitInput: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: commitSha,
      };
      const commitSnap = await checkCommitSnapshot(
        commitInput,
        makeContext("commit-snapshot"),
      );
      expect(commitSnap.pass).toBe(true);
      if (!commitSnap.pass) throw new Error("expected commit snapshot pass");
      const commitHist = await checkCommitHistory(
        commitInput,
        makeContext("commit-history", {
          "commit-snapshot": commitSnap.output as CommitSnapshotOutput,
        }),
      );
      expect(commitHist).toEqual({ pass: true, output: undefined });

      // Root commit (no prior Silvermoon baseline) passes with previous === undefined
      const rootSnap = await checkCommitSnapshot(
        { repoRoot: fixture.repoRoot, snapshot: fixture.initialCommit },
        makeContext("commit-snapshot"),
      );
      expect(rootSnap.pass).toBe(true);
      if (!rootSnap.pass) throw new Error("expected root commit snapshot pass");
      expect(
        (rootSnap.output as CommitSnapshotOutput).previous,
      ).toBeUndefined();
    });

    it("enforces allowDelete rules for whole-Idea deletion and rejects invalid snapshots", async () => {
      const fixture = await createCommitFixture();

      // allowDelete on an Idea that is NOT deleted fails commit-snapshot-valid
      const unusedAllowDelete = await checkCommitSnapshot(
        {
          repoRoot: fixture.repoRoot,
          snapshot: "worktree",
          allowDelete: [fixture.ideaId],
        },
        makeContext("commit-snapshot"),
      );
      expect(unusedAllowDelete.pass).toBe(false);
      if (!unusedAllowDelete.pass) {
        expect(unusedAllowDelete.problems[0].code).toBe(
          "commit-snapshot-valid",
        );
      }

      // Delete the whole Idea in worktree
      await rm(join(fixture.repoRoot, ".silvermoon", "i", fixture.ideaId), {
        recursive: true,
        force: true,
      });

      // Without allowDelete -> snapshot passes, history fails commit-history-idea-identity-immutable
      const delWithoutFlag: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: "worktree",
      };
      const snapDel = await checkCommitSnapshot(
        delWithoutFlag,
        makeContext("commit-snapshot"),
      );
      expect(snapDel.pass).toBe(true);
      if (!snapDel.pass) throw new Error("expected deletion snapshot pass");
      const histDelDenied = await checkCommitHistory(
        delWithoutFlag,
        makeContext("commit-history", {
          "commit-snapshot": snapDel.output as CommitSnapshotOutput,
        }),
      );
      expect(histDelDenied.pass).toBe(false);
      if (!histDelDenied.pass) {
        expect(histDelDenied.problems[0].code).toBe(
          "commit-history-idea-identity-immutable",
        );
      }

      // With allowDelete: [ideaId] -> both checkpoints pass
      const delWithFlag: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: "worktree",
        allowDelete: [fixture.ideaId],
      };
      const snapAllowed = await checkCommitSnapshot(
        delWithFlag,
        makeContext("commit-snapshot"),
      );
      expect(snapAllowed.pass).toBe(true);
      if (!snapAllowed.pass) throw new Error("expected allowed deletion pass");
      const histAllowed = await checkCommitHistory(
        delWithFlag,
        makeContext("commit-history", {
          "commit-snapshot": snapAllowed.output as CommitSnapshotOutput,
        }),
      );
      expect(histAllowed).toEqual({ pass: true, output: undefined });

      // Invalid snapshot selector fails commit-snapshot-valid
      const badSnap = await checkCommitSnapshot(
        { repoRoot: fixture.repoRoot, snapshot: "main" },
        makeContext("commit-snapshot"),
      );
      expect(badSnap.pass).toBe(false);
      if (!badSnap.pass) {
        expect(badSnap.problems[0].code).toBe("commit-snapshot-valid");
      }

      // Invalid repoRoot (subdirectory) fails commit-snapshot-valid
      const badRoot = await checkCommitSnapshot(
        {
          repoRoot: join(fixture.repoRoot, ".silvermoon"),
          snapshot: "worktree",
        },
        makeContext("commit-snapshot"),
      );
      expect(badRoot.pass).toBe(false);
      if (!badRoot.pass) {
        expect(badRoot.problems[0].code).toBe("commit-snapshot-valid");
      }
    });
  },
);
