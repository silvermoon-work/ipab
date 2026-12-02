import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  CheckpointHandler,
  CheckpointOutcome,
} from "@ipab/check-spec/bundle";
import { invariant, SilvermoonError, text } from "./domain.js";
import { withGitContext } from "./git-context.js";
import {
  absent,
  git,
  observeRepository,
  preCommitHookPath,
  readRegular,
  readRepository,
  regular,
  verifyRepositoryRoot,
} from "./repository.js";
import type {
  BranchOutput,
  ProjectCheckInput,
  RepositoryOutput,
} from "./types.js";

const PRE_COMMIT_PREFIX =
  "#!/bin/sh\n" +
  "# BEGIN Silvermoon check-changes\n" +
  "silvermoon check-changes --staged --audience agent || exit $?\n" +
  "# END Silvermoon check-changes\n";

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

export const checkRepository: CheckpointHandler<
  ProjectCheckInput,
  RepositoryOutput
> = async (input, context) => {
  const { signal } = context;
  if (!input.repoRoot)
    return failure("repository-root-valid", "Select a Git repository root.");
  const root = input.repoRoot;
  return inGit(async () => {
    let head: string;
    try {
      await verifyRepositoryRoot(root, signal);
      head = await git(root, ["rev-parse", "--verify", "HEAD"], signal);
    } catch (error) {
      signal.throwIfAborted();
      const code = nativeCode(error);
      if (
        error instanceof SilvermoonError ||
        code === "ENOENT" ||
        code === "ENOTDIR" ||
        code === 128
      )
        return failure("repository-root-valid", error);
      throw error;
    }
    try {
      await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal);
    } catch (error) {
      signal.throwIfAborted();
      if (nativeCode(error) === 1)
        return failure("repository-branch-attached", error);
      throw error;
    }
    const status = await git(
      root,
      ["status", "--porcelain=v1", "--untracked-files=all"],
      signal,
    );
    return status
      ? failure(
          "repository-worktree-clean",
          "Commit all staged, unstaged and untracked content before continuing.",
        )
      : { pass: true, output: { root, head } };
  });
};

export const checkBranch: CheckpointHandler<
  ProjectCheckInput,
  BranchOutput
> = async (_input, context) => {
  const { signal } = context;
  const { root, head } = context.outputOf<RepositoryOutput>("repository");
  const refresh = process.env.SILVERMOON_CHECK_REFRESH !== "0";
  const localRemote = process.env.SILVERMOON_CHECK_LOCAL_REMOTE;
  return inGit(async () => {
    let project;
    try {
      project = await readRepository(root, "worktree", signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SilvermoonError) {
        if (["git-context", "concurrent-edit", "root"].includes(error.code))
          throw error;
        return failure("branch-silvermoon-config-valid", error);
      }
      if (
        error instanceof SyntaxError ||
        error instanceof TypeError ||
        ["ENOENT", "ENOTDIR"].includes(String(nativeCode(error)))
      )
        return failure("branch-silvermoon-config-valid", error);
      throw error;
    }
    try {
      await git(
        root,
        ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (nativeCode(error) === 128)
        return failure("branch-upstream-aligned", error);
      throw error;
    }
    let observed;
    try {
      observed = await observeRepository(project, {
        fetch: refresh,
        checkBranch: true,
        ...(localRemote ? { localRemote } : {}),
        signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SilvermoonError) {
        if (
          ["git-context", "concurrent-edit", "git-status"].includes(error.code)
        )
          throw error;
        const code =
          error.code === "primary-branch-missing"
            ? "branch-primary-present"
            : "branch-upstream-aligned";
        return failure(code, error);
      }
      throw error;
    }
    invariant(
      observed.head === head && !observed.changes.length,
      "concurrent-edit",
      "Repository changed during checkpoint observation.",
    );
    return observed.head !== observed.tip
      ? failure(
          "branch-primary-synchronized",
          "Synchronize current HEAD to the observed primary tip.",
        )
      : { pass: true, output: { project, observed } };
  });
};

export const checkSilvermoonFolder: CheckpointHandler<
  ProjectCheckInput,
  undefined
> = async (_input, context) => {
  context.outputOf<BranchOutput>("branch");
  const { root } = context.outputOf<RepositoryOutput>("repository");
  const base = join(root, ".silvermoon");
  try {
    await regular(base, true);
  } catch (error) {
    if (
      error instanceof SilvermoonError ||
      ["ENOENT", "ENOTDIR"].includes(String(nativeCode(error)))
    )
      return failure("silvermoon-folder-path-valid", error);
    throw error;
  }
  try {
    await readRegular(join(base, "config.yaml"), context.signal);
  } catch (error) {
    if (error instanceof SilvermoonError && error.code === "concurrent-edit")
      throw error;
    if (
      error instanceof SilvermoonError ||
      ["ENOENT", "ENOTDIR"].includes(String(nativeCode(error)))
    )
      return failure("silvermoon-folder-config-file-valid", error);
    throw error;
  }
  const ideas = join(base, "i");
  try {
    if (!(await absent(ideas))) await regular(ideas, true);
  } catch (error) {
    if (
      error instanceof SilvermoonError ||
      ["ENOENT", "ENOTDIR"].includes(String(nativeCode(error)))
    )
      return failure("silvermoon-folder-ideas-directory-valid", error);
    throw error;
  }
  return { pass: true, output: undefined };
};

export const checkPreCommit: CheckpointHandler<
  ProjectCheckInput,
  undefined
> = async (_input, context) => {
  const { signal } = context;
  context.outputOf("silvermoon-folder");
  const { root } = context.outputOf<RepositoryOutput>("repository");
  const hookPath = await inGit(() => preCommitHookPath(root, signal));
  try {
    const content = text(await readRegular(hookPath, signal));
    if (process.platform !== "win32") await access(hookPath, constants.X_OK);
    const normalized =
      process.platform === "win32" ? content.replaceAll("\r\n", "\n") : content;
    if (normalized.startsWith(PRE_COMMIT_PREFIX))
      return { pass: true, output: undefined };
  } catch (error) {
    signal.throwIfAborted();
    if (
      !(
        error instanceof SilvermoonError &&
        ["path", "capacity"].includes(error.code)
      ) &&
      !(error instanceof TypeError) &&
      !["ENOENT", "ENOTDIR", "EACCES"].includes(String(nativeCode(error)))
    )
      throw error;
  }
  return failure(
    "pre-commit-hook-configured",
    `Configure the effective executable pre-commit hook at ${hookPath} with the documented fail-closed Silvermoon prefix; preserve existing hook logic.`,
  );
};
