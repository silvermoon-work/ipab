import { join } from "node:path";
import type {
  CheckpointHandler,
  CheckpointOutcome,
  CheckpointProblem,
} from "@ipab/check-spec/bundle";
import {
  deviceLanguage,
  inspectInstallation,
  inspectPersonalSkill,
} from "./device.js";
import { digest, invariant, SilvermoonError } from "./domain.js";
import type { FlatIdea, FlatState } from "./flat.js";
import { withGitContext } from "./git-context.js";
import {
  absent,
  git,
  observeRepository,
  observedIdeaState,
  readIdeaProject,
  readRegular,
  readRepository,
  regular,
  selectIdea,
  verifyIdeaHistory,
  verifyRepositoryRoot,
} from "./repository.js";
import {
  isStageId,
  type BranchOutput,
  type GlobalOutput,
  type RepositoryOutput,
  type SilvermoonInput,
} from "./types.js";

export interface IdeaBrief extends FlatState {
  readonly idea: string;
  readonly eventDigest: string;
  readonly primary: string;
  readonly subject: string;
}

export interface IdeaFolderOutput {
  readonly state: FlatState;
  readonly brief: IdeaBrief;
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

function inGit<T>(
  input: SilvermoonInput,
  action: () => Promise<T>,
): Promise<T> {
  return withGitContext(
    {
      userHome: input.userHome,
      path: process.env.PATH ?? "",
      ...(process.env.SSH_AUTH_SOCK
        ? { sshAuthSock: process.env.SSH_AUTH_SOCK }
        : {}),
    },
    action,
  );
}

export const checkGlobal: CheckpointHandler<
  SilvermoonInput,
  GlobalOutput
> = async (input, context) => {
  const { signal } = context;
  const problems: CheckpointProblem[] = [];
  let userLanguage: string | undefined;
  try {
    userLanguage = await deviceLanguage({ home: input.userHome });
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof SilvermoonError) && !(error instanceof TypeError))
      throw error;
    problems.push(...failure("global-configuration-valid", error).problems);
  }
  const device = {
    home: input.userHome,
    path: process.env.PATH ?? "",
    ...(process.env.SILVERMOON_ENTRY
      ? { entry: process.env.SILVERMOON_ENTRY }
      : {}),
  };
  let installation: string | undefined;
  try {
    installation = await inspectInstallation(device);
  } catch (error) {
    signal.throwIfAborted();
    if (
      !(error instanceof SilvermoonError) &&
      !(error instanceof SyntaxError) &&
      !["ENOENT", "ENOTDIR"].includes(String(nativeCode(error)))
    )
      throw error;
    problems.push(...failure("global-runtime-ready", error).problems);
  }
  if (installation) {
    try {
      await inspectPersonalSkill(device, installation);
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(error instanceof SilvermoonError) &&
        !["ENOENT", "ENOTDIR"].includes(String(nativeCode(error)))
      )
        throw error;
      problems.push(...failure("global-skill-linked", error).problems);
    }
  }
  const [first, ...rest] = problems;
  return first
    ? { pass: false, problems: [first, ...rest] }
    : { pass: true, output: { userLanguage } };
};

export const checkRepository: CheckpointHandler<
  SilvermoonInput,
  RepositoryOutput
> = async (input, context) => {
  const { signal } = context;
  context.outputOf<GlobalOutput>("global");
  if (!input.repoRoot)
    return failure("repository-root-valid", "Select a Git repository root.");
  const root = input.repoRoot;
  return inGit(input, async () => {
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
  SilvermoonInput,
  BranchOutput
> = async (input, context) => {
  const { signal } = context;
  const { root, head } = context.outputOf<RepositoryOutput>("repository");
  const refresh = process.env.SILVERMOON_CHECK_REFRESH !== "0";
  const localRemote = process.env.SILVERMOON_CHECK_LOCAL_REMOTE;
  return inGit(input, async () => {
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
  SilvermoonInput,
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

export const checkIdeaFolder: CheckpointHandler<
  SilvermoonInput,
  IdeaFolderOutput
> = async (input, context) => {
  context.outputOf("silvermoon-folder");
  const { observed } = context.outputOf<BranchOutput>("branch");
  const { userLanguage } = context.outputOf<GlobalOutput>("global");
  let project;
  let current: FlatIdea;
  let previous;
  try {
    project = await inGit(input, () =>
      readIdeaProject(
        input.repoRoot,
        input.idea,
        observed.head,
        context.signal,
      ),
    );
    current = selectIdea(project, input.idea);
    previous = await inGit(input, () =>
      readIdeaProject(
        input.repoRoot,
        current.bootstrap.id,
        observed.tip,
        context.signal,
      ),
    );
    const before = previous.ideas.get(current.bootstrap.id);
    invariant(
      before,
      "identity",
      "Selected flat Idea must exist with the same data contract in primary.",
    );
    verifyIdeaHistory(current, before);
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof SilvermoonError) {
      if (
        [
          "git-context",
          "concurrent-edit",
          "internal",
          "protocol",
          "migration-required",
        ].includes(error.code)
      )
        throw error;
      if (error.code === "identity")
        return failure("idea-folder-identity-immutable", error);
      if (error.code === "history")
        return failure("idea-folder-event-history-append-only", error);
      return failure("idea-folder-data-valid", error);
    }
    if (error instanceof SyntaxError || error instanceof TypeError)
      return failure("idea-folder-data-valid", error);
    throw error;
  }
  const state = observedIdeaState(
    project,
    current,
    { head: observed.head, primary: previous },
    userLanguage,
  );
  if (state.level === "abandoned")
    return failure(
      "idea-folder-active",
      "Idea is explicitly abandoned; authorized resume is required.",
    );
  const brief: IdeaBrief = {
    idea: current.bootstrap.id,
    ...state,
    eventDigest: digest(current.eventSource),
    primary: observed.tip,
    subject: observed.head,
  };
  return { pass: true, output: { state, brief } };
};

export const checkStage: CheckpointHandler<SilvermoonInput, undefined> = (
  _input,
  context,
) => {
  const id = context.checkpoint.id;
  invariant(isStageId(id), "internal", `Unknown stage checkpoint ID: ${id}`);
  const { state, brief } = context.outputOf<IdeaFolderOutput>("idea-folder");
  if (state.level !== id) return { pass: true, output: undefined };
  const step = state.step;
  const code =
    step === "submit"
      ? `${id}-submission-current`
      : step === "accept"
        ? `${id}-acceptance-valid`
        : `${id}-synchronized`;
  return {
    pass: false,
    problems: [{ code, context: brief }],
  };
};
