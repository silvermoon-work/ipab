import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  readProject,
  reduceFlat,
  SilvermoonError,
} from "@silvermoon-work/silvermoon-core";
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

    it("covers HEAD snapshot, unborn repo, and error paths", async () => {
      const fixture = await createCommitFixture();

      const savedSock = process.env.SSH_AUTH_SOCK;
      process.env.SSH_AUTH_SOCK = join(fixture.repoRoot, "agent.sock");
      try {
        const headSnap = await checkCommitSnapshot(
          { repoRoot: fixture.repoRoot, snapshot: "HEAD" },
          makeContext("commit-snapshot"),
        );
        expect(headSnap.pass).toBe(true);
      } finally {
        if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK;
        else process.env.SSH_AUTH_SOCK = savedSock;
      }

      const fullHead = await readProject(fixture.repoRoot, "HEAD");
      expect(fullHead.ideas.has(fixture.ideaId)).toBe(true);
      const fullWorktree = await readProject(fixture.repoRoot, "worktree");
      expect(fullWorktree.ideas.has(fixture.ideaId)).toBe(true);

      await writeFile(
        join(
          fixture.repoRoot,
          ".silvermoon",
          "i",
          fixture.ideaId,
          "events.jsonl",
        ),
        "{not-json}\n",
      );
      const badJsonSnap = await checkCommitSnapshot(
        { repoRoot: fixture.repoRoot, snapshot: "worktree" },
        makeContext("commit-snapshot"),
      );
      expect(badJsonSnap.pass).toBe(false);
      if (!badJsonSnap.pass) {
        expect(badJsonSnap.problems[0].code).toBe("commit-snapshot-valid");
      }

      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        new Uint8Array([0xff, 0xfe]),
      );
      const badUtf8Snap = await checkCommitSnapshot(
        { repoRoot: fixture.repoRoot, snapshot: "worktree" },
        makeContext("commit-snapshot"),
      );
      expect(badUtf8Snap.pass).toBe(false);

      const missingRoot = await checkCommitSnapshot(
        {
          repoRoot: join(testWorkRoot, "does-not-exist-commit"),
          snapshot: "worktree",
        },
        makeContext("commit-snapshot"),
      );
      expect(missingRoot.pass).toBe(false);

      const unbornRoot = await makeTempDir("unborn-repo-");
      await runGit(unbornRoot, ["init", "--initial-branch=main"]);
      await mkdir(join(unbornRoot, ".silvermoon"), { recursive: true });
      await writeFile(
        join(unbornRoot, ".silvermoon", "config.yaml"),
        "version: 2\nprimaryRepository: example/project\nprimaryBranch: main\n",
      );
      const unbornWorktree = await checkCommitSnapshot(
        { repoRoot: unbornRoot, snapshot: "worktree" },
        makeContext("commit-snapshot"),
      );
      expect(unbornWorktree.pass).toBe(true);
      if (unbornWorktree.pass) {
        expect(unbornWorktree.output?.previous).toBeUndefined();
      }
      await runGit(unbornRoot, ["add", "."]);
      const unbornStaged = await checkCommitSnapshot(
        { repoRoot: unbornRoot, snapshot: "staged" },
        makeContext("commit-snapshot"),
      );
      expect(unbornStaged.pass).toBe(true);

      const noBaseRoot = await makeTempDir("no-base-repo-");
      await runGit(noBaseRoot, ["init", "--initial-branch=main"]);
      await writeFile(join(noBaseRoot, "README.md"), "# init\n");
      await runGit(noBaseRoot, ["add", "."]);
      await runGit(noBaseRoot, ["commit", "-m", "readme only"]);
      await mkdir(join(noBaseRoot, ".silvermoon"), { recursive: true });
      await writeFile(
        join(noBaseRoot, ".silvermoon", "config.yaml"),
        "version: 2\nprimaryRepository: example/project\nprimaryBranch: main\n",
      );
      await runGit(noBaseRoot, ["add", "."]);
      await runGit(noBaseRoot, ["commit", "-m", "add silvermoon config"]);
      const secondSnap = await checkCommitSnapshot(
        { repoRoot: noBaseRoot, snapshot: "HEAD" },
        makeContext("commit-snapshot"),
      );
      expect(secondSnap.pass).toBe(true);
      if (secondSnap.pass) {
        expect(secondSnap.output?.previous).toBeUndefined();
      }

      // Aborted signal rethrows instead of returning commit-snapshot-valid
      const aborted = new AbortController();
      aborted.abort(new Error("cancelled"));
      await expect(
        checkCommitSnapshot(
          { repoRoot: fixture.repoRoot, snapshot: "HEAD" },
          {
            signal: aborted.signal,
            checkpoint: { id: "commit-snapshot" },
            outputOf<T>(): T {
              throw new Error("unused");
            },
          },
        ),
      ).rejects.toThrow(/cancelled/);

      // Unexpected non-SilvermoonError and non-history SilvermoonError in checkCommitHistory rethrow
      expect(() =>
        checkCommitHistory(
          { repoRoot: fixture.repoRoot, snapshot: "HEAD" },
          makeContext("commit-history", {
            "commit-snapshot": {
              project: {
                ideas: {
                  has: () => true,
                  get: () => {
                    throw new Error("unexpected");
                  },
                },
              },
              previous: {
                ideas: new Map([[fixture.ideaId, {}]]),
              },
            },
          }),
        ),
      ).toThrow(/unexpected/);
      expect(() =>
        checkCommitHistory(
          { repoRoot: fixture.repoRoot, snapshot: "HEAD" },
          makeContext("commit-history", {
            "commit-snapshot": {
              project: {
                ideas: {
                  has: () => true,
                  get: () => {
                    throw new SilvermoonError("protocol", "bad protocol");
                  },
                },
              },
              previous: {
                ideas: new Map([[fixture.ideaId, {}]]),
              },
            },
          }),
        ),
      ).toThrow(/bad protocol/);
    });

    it("validates worktree, staged (ignoring dirty worktree), and committed candidate policy/upgrade changes (TC-07.6)", async () => {
      const fixture = await createCommitFixture();

      // Add a legacy v1 Idea alongside the default v2 Idea and commit
      const v1Id = "2026050110051111";
      const v1CreatedAt = "2026-05-01T10:05:00.000Z";
      const v1Dir = join(fixture.repoRoot, ".silvermoon", "i", v1Id);
      for (const stage of STAGE_IDS) {
        await mkdir(join(v1Dir, stage), { recursive: true });
        await writeFile(join(v1Dir, stage, "Spec.md"), `# ${stage}\n`);
      }
      const v1BaseEvents: Record<string, unknown>[] = [
        {
          at: v1CreatedAt,
          type: "created",
          idea: v1Id,
          eventSchemaCid: legacyEventSchemaCid,
        },
      ];
      await writeFile(
        join(v1Dir, "events.jsonl"),
        v1BaseEvents.map((e) => jcs(e)).join("\n") + "\n",
      );
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add v1 idea"]);

      const v2EventsPath = join(
        fixture.repoRoot,
        ".silvermoon",
        "i",
        fixture.ideaId,
        "events.jsonl",
      );
      const v2BaseEvents: Record<string, unknown>[] = [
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

      // 1. worktree: v2 appends setCheckpointAcceptance, v1 appends upgradeEventSchema + setCheckpointAcceptance
      const v2Updated = [
        ...v2BaseEvents,
        {
          at: "2026-05-01T10:00:05.000Z",
          type: "setCheckpointAcceptance",
          object: "technical-spec",
          mode: "delegated",
        },
      ];
      const v1Upgraded = [
        ...v1BaseEvents,
        {
          at: "2026-05-01T10:06:00.000Z",
          type: "upgradeEventSchema",
          fromEventSchemaCid: legacyEventSchemaCid,
          eventSchemaCid,
        },
        {
          at: "2026-05-01T10:06:01.000Z",
          type: "setCheckpointAcceptance",
          object: "requirements",
          mode: "delegated",
        },
      ];
      await writeFile(
        v2EventsPath,
        v2Updated.map((e) => jcs(e)).join("\n") + "\n",
      );
      await writeFile(
        join(v1Dir, "events.jsonl"),
        v1Upgraded.map((e) => jcs(e)).join("\n") + "\n",
      );

      const wtInput: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: "worktree",
      };
      const wtSnap = await checkCommitSnapshot(
        wtInput,
        makeContext("commit-snapshot"),
      );
      expect(wtSnap.pass).toBe(true);
      if (!wtSnap.pass) throw new Error("expected wtSnap pass");
      const wtHist = await checkCommitHistory(
        wtInput,
        makeContext("commit-history", {
          "commit-snapshot": wtSnap.output as CommitSnapshotOutput,
        }),
      );
      expect(wtHist).toEqual({ pass: true, output: undefined });

      // 2. staged: stage valid changes, then corrupt worktree file -> staged still passes
      await runGit(fixture.repoRoot, ["add", "."]);
      await writeFile(v2EventsPath, "{corrupt-worktree-only\n");

      const stagedInput: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: "staged",
      };
      const stagedSnap = await checkCommitSnapshot(
        stagedInput,
        makeContext("commit-snapshot"),
      );
      expect(stagedSnap.pass).toBe(true);
      if (!stagedSnap.pass) throw new Error("expected stagedSnap pass");
      const stagedHist = await checkCommitHistory(
        stagedInput,
        makeContext("commit-history", {
          "commit-snapshot": stagedSnap.output as CommitSnapshotOutput,
        }),
      );
      expect(stagedHist).toEqual({ pass: true, output: undefined });

      // 3. commit: commit staged changes and check commit SHA
      await runGit(fixture.repoRoot, ["commit", "-m", "policy and upgrade"]);
      await runGit(fixture.repoRoot, ["checkout", "--", "."]);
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
      if (!commitSnap.pass) throw new Error("expected commitSnap pass");
      const commitHist = await checkCommitHistory(
        commitInput,
        makeContext("commit-history", {
          "commit-snapshot": commitSnap.output as CommitSnapshotOutput,
        }),
      );
      expect(commitHist).toEqual({ pass: true, output: undefined });
    });

    it("rejects invalid candidate policy, unknown schema CID, identity tamper, prefix rewrite, and null project config (TC-07.7)", async () => {
      const fixture = await createCommitFixture();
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
      const v1EventsPath = join(v1Dir, "events.jsonl");
      await writeFile(v1EventsPath, `${jcs(v1Created)}\n`);
      await runGit(fixture.repoRoot, ["add", "."]);
      await runGit(fixture.repoRoot, ["commit", "-m", "add v1 baseline"]);

      const wtInput: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: "worktree",
      };

      // 1. Unupgraded v1 appends setCheckpointAcceptance -> commit-snapshot-valid
      await writeFile(
        v1EventsPath,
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
      const res1 = await checkCommitSnapshot(
        wtInput,
        makeContext("commit-snapshot"),
      );
      expect(res1.pass).toBe(false);
      if (!res1.pass) {
        expect(res1.problems[0].code).toBe("commit-snapshot-valid");
      }

      // 2. Unknown eventSchemaCid in upgradeEventSchema -> commit-snapshot-valid
      await writeFile(
        v1EventsPath,
        [
          jcs(v1Created),
          jcs({
            at: "2026-05-01T10:05:05.000Z",
            type: "upgradeEventSchema",
            fromEventSchemaCid: legacyEventSchemaCid,
            eventSchemaCid:
              "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          }),
        ].join("\n") + "\n",
      );
      const res2 = await checkCommitSnapshot(
        wtInput,
        makeContext("commit-snapshot"),
      );
      expect(res2.pass).toBe(false);
      if (!res2.pass) {
        expect(res2.problems[0].code).toBe("commit-snapshot-valid");
      }

      // 3. Tamper created.eventSchemaCid (v1 -> v2) -> commit-history-idea-identity-immutable
      await writeFile(
        v1EventsPath,
        `${jcs({ ...v1Created, eventSchemaCid })}\n`,
      );
      const snap3 = await checkCommitSnapshot(
        wtInput,
        makeContext("commit-snapshot"),
      );
      expect(snap3.pass).toBe(true);
      if (!snap3.pass) throw new Error("expected snap3 pass");
      const hist3 = await checkCommitHistory(
        wtInput,
        makeContext("commit-history", {
          "commit-snapshot": snap3.output as CommitSnapshotOutput,
        }),
      );
      expect(hist3.pass).toBe(false);
      if (!hist3.pass) {
        expect(hist3.problems[0].code).toBe(
          "commit-history-idea-identity-immutable",
        );
      }

      // 4. Rewrite existing events.jsonl prefix -> commit-history-event-history-append-only
      await runGit(fixture.repoRoot, ["checkout", "--", "."]);
      const v2EventsPath = join(
        fixture.repoRoot,
        ".silvermoon",
        "i",
        fixture.ideaId,
        "events.jsonl",
      );
      await writeFile(
        v2EventsPath,
        `${jcs({ at: fixture.createdAt, type: "created", idea: fixture.ideaId, eventSchemaCid })}\n`,
      );
      const snap4 = await checkCommitSnapshot(
        wtInput,
        makeContext("commit-snapshot"),
      );
      expect(snap4.pass).toBe(true);
      if (!snap4.pass) throw new Error("expected snap4 pass");
      const hist4 = await checkCommitHistory(
        wtInput,
        makeContext("commit-history", {
          "commit-snapshot": snap4.output as CommitSnapshotOutput,
        }),
      );
      expect(hist4.pass).toBe(false);
      if (!hist4.pass) {
        expect(hist4.problems[0].code).toBe(
          "commit-history-event-history-append-only",
        );
      }

      // 5. Project config with null or unknown stage in checkpointAcceptance -> commit-snapshot-valid
      await runGit(fixture.repoRoot, ["checkout", "--", "."]);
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
      const res5a = await checkCommitSnapshot(
        wtInput,
        makeContext("commit-snapshot"),
      );
      expect(res5a.pass).toBe(false);
      if (!res5a.pass) {
        expect(res5a.problems[0].code).toBe("commit-snapshot-valid");
      }

      await writeFile(
        join(fixture.repoRoot, ".silvermoon", "config.yaml"),
        [
          "version: 2",
          "primaryRepository: example/project",
          "primaryBranch: main",
          "checkpointAcceptance:",
          "  unknown-stage: delegated",
          "",
        ].join("\n"),
      );
      const res5b = await checkCommitSnapshot(
        wtInput,
        makeContext("commit-snapshot"),
      );
      expect(res5b.pass).toBe(false);
      if (!res5b.pass) {
        expect(res5b.problems[0].code).toBe("commit-snapshot-valid");
      }
    });

    it("distinguishes check-commit pass from stage acceptance (TC-07.8)", async () => {
      const fixture = await createCommitFixture();
      const eventsPath = join(
        fixture.repoRoot,
        ".silvermoon",
        "i",
        fixture.ideaId,
        "events.jsonl",
      );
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
      await writeFile(eventsPath, events.map((e) => jcs(e)).join("\n") + "\n");

      const wtInput: CommitCheckInput = {
        repoRoot: fixture.repoRoot,
        snapshot: "worktree",
      };
      const snap = await checkCommitSnapshot(
        wtInput,
        makeContext("commit-snapshot"),
      );
      expect(snap.pass).toBe(true);
      if (!snap.pass) throw new Error("expected snap pass");
      const hist = await checkCommitHistory(
        wtInput,
        makeContext("commit-history", {
          "commit-snapshot": snap.output as CommitSnapshotOutput,
        }),
      );
      expect(hist).toEqual({ pass: true, output: undefined });

      // Even though check-commit passed, the stage itself is NOT accepted under consensus
      const idea = (snap.output as CommitSnapshotOutput).project.ideas.get(
        fixture.ideaId,
      )!;
      const state = reduceFlat(idea, {
        policy:
          (snap.output as CommitSnapshotOutput).project.config
            .checkpointAcceptance ?? {},
        primary: idea,
      });
      expect(state.level).toBe("requirements");
      expect(state.step).toBe("accept");
      expect(state.diagnostic?.kind).toBe("accept-insufficient-authority");
    });
  },
);
