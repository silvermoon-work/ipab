import { homedir } from "node:os";
import type {
  CheckpointHandler,
  CheckpointOutcome,
  CheckpointProblem,
} from "@ipab/check-spec/bundle";
import { invariant, SilvermoonError, validIdeaId } from "./domain.js";
import { withGitContext } from "./git-context.js";
import {
  git,
  readProject,
  verifyIdeaHistory,
  verifyRepositoryRoot,
  type Project,
} from "./repository.js";
import type { CommitCheckInput } from "./types.js";

export interface CommitSnapshotOutput {
  readonly project: Project;
  readonly previous: Project | undefined;
}

export function nativeCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

export function failure(
  code: string,
  error: unknown,
): Extract<CheckpointOutcome<never>, { pass: false }> {
  const message = error instanceof Error ? error.message : String(error);
  return {
    pass: false,
    problems: [{ code, context: { message } }],
  };
}

function inGit<T>(action: () => Promise<T>): Promise<T> {
  return withGitContext(
    {
      userHome: homedir(),
      path: process.env.PATH ?? "",
      ...(process.env.SSH_AUTH_SOCK
        ? { sshAuthSock: process.env.SSH_AUTH_SOCK }
        : {}),
    },
    action,
  );
}

async function baseline(
  root: string,
  snapshot: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  let revision: string | undefined;
  if (snapshot === "staged" || snapshot === "worktree") {
    try {
      revision = await git(
        root,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (nativeCode(error) !== 1) throw error;
    }
  } else {
    const parents = (
      await git(
        root,
        ["rev-list", "--parents", "--max-count=1", snapshot],
        signal,
      )
    ).split(/\s+/);
    revision = parents[1];
  }
  if (!revision) return undefined;
  const config = await git(
    root,
    ["ls-tree", "--name-only", revision, "--", ".silvermoon/config.yaml"],
    signal,
  );
  return config ? revision : undefined;
}

async function changedIdeas(
  root: string,
  snapshot: string,
  previous: string | undefined,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const paths = previous
    ? await git(
        root,
        [
          "diff",
          "--name-only",
          "--no-renames",
          "-z",
          ...(snapshot === "staged" ? ["--cached"] : []),
          previous,
          ...(snapshot === "staged" || snapshot === "worktree"
            ? []
            : [snapshot]),
          "--",
          ".silvermoon/i",
        ],
        signal,
      )
    : snapshot === "worktree" || snapshot === "staged"
      ? await git(root, ["ls-files", "-z", "--", ".silvermoon/i"], signal)
      : await git(
          root,
          [
            "ls-tree",
            "-r",
            "--name-only",
            "-z",
            snapshot,
            "--",
            ".silvermoon/i",
          ],
          signal,
        );
  const untracked =
    snapshot === "worktree"
      ? await git(
          root,
          [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ".silvermoon/i",
          ],
          signal,
        )
      : "";
  const ids = new Set<string>();
  for (const path of (paths + "\0" + untracked).split("\0").filter(Boolean)) {
    const id = path.split("/")[2];
    invariant(
      id && validIdeaId(id),
      "layout",
      `Invalid new Idea path: ${path}`,
    );
    ids.add(id);
  }
  return ids;
}

export const checkCommitSnapshot: CheckpointHandler<
  CommitCheckInput,
  CommitSnapshotOutput
> = async (input, context) => {
  const { signal } = context;
  try {
    const observation = await inGit(async () => {
      await verifyRepositoryRoot(input.repoRoot, signal);
      invariant(
        ["HEAD", "staged", "worktree"].includes(input.snapshot) ||
          /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(input.snapshot),
        "snapshot",
        "Select HEAD, staged, worktree or an exact commit ID.",
      );
      const snapshot =
        input.snapshot === "HEAD"
          ? await git(input.repoRoot, ["rev-parse", "--verify", "HEAD"], signal)
          : input.snapshot;
      const revision = await baseline(input.repoRoot, snapshot, signal);
      const ids = await changedIdeas(
        input.repoRoot,
        snapshot,
        revision,
        signal,
      );
      const previous = revision
        ? await readProject(input.repoRoot, revision, signal, ids)
        : undefined;
      const project = await readProject(input.repoRoot, snapshot, signal, ids);
      for (const id of input.allowDelete ?? [])
        invariant(
          previous?.ideas.has(id) && !project.ideas.has(id),
          "deletion",
          `Deletion exception requires a whole existing Idea to be removed: ${id}`,
        );
      invariant(
        (await baseline(input.repoRoot, snapshot, signal)) === revision,
        "concurrent-edit",
        "Git baseline changed while validating the candidate.",
      );
      return { project, previous };
    });
    return { pass: true, output: observation };
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof SilvermoonError &&
      ["git-context", "concurrent-edit", "internal", "protocol"].includes(
        error.code,
      )
    )
      throw error;
    const code = nativeCode(error);
    if (
      error instanceof SilvermoonError ||
      error instanceof SyntaxError ||
      error instanceof TypeError ||
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === 128
    )
      return failure("commit-snapshot-valid", error);
    throw error;
  }
};

export const checkCommitHistory: CheckpointHandler<
  CommitCheckInput,
  undefined
> = (input, context) => {
  const { project: current, previous } =
    context.outputOf<CommitSnapshotOutput>("commit-snapshot");
  const problems: CheckpointProblem[] = [];
  for (const [id, before] of previous?.ideas ?? []) {
    if (!current.ideas.has(id) && input.allowDelete?.includes(id)) continue;
    try {
      verifyIdeaHistory(current.ideas.get(id), before);
    } catch (error) {
      if (!(error instanceof SilvermoonError)) throw error;
      if (!["identity", "history", "report-history"].includes(error.code))
        throw error;
      const code =
        error.code === "identity"
          ? "commit-history-idea-identity-immutable"
          : error.code === "report-history"
            ? "commit-history-deployment-report-append-only"
            : "commit-history-event-history-append-only";
      problems.push({
        code,
        context: { message: `${id}: ${error.message}` },
      });
    }
  }
  const [first, ...rest] = problems;
  return first
    ? { pass: false, problems: [first, ...rest] }
    : { pass: true, output: undefined };
};
