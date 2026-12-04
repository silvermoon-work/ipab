import type { CheckpointHandler } from "@ipab/check-spec/bundle";
import {
  checkBranch,
  checkRepository,
  checkSilvermoonFolder,
  digest,
  failure,
  inGit,
  invariant,
  isStageId,
  nativeCode,
  observedIdeaState,
  readIdeaProject,
  selectIdea,
  SilvermoonError,
  verifyIdeaHistory,
  type BranchOutput,
  type FlatIdea,
  type FlatState,
  type SilvermoonInput,
  type StageId,
} from "@silvermoon-work/silvermoon-core";

export {
  checkBranch,
  checkRepository,
  checkSilvermoonFolder,
  failure,
  nativeCode,
};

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

export const checkIdeaFolder: CheckpointHandler<
  SilvermoonInput,
  IdeaFolderOutput
> = async (input, context) => {
  context.outputOf("silvermoon-folder");
  const { observed } = context.outputOf<BranchOutput>("branch");
  let project;
  let current: FlatIdea;
  let previous;
  try {
    project = await inGit(() =>
      readIdeaProject(
        input.repoRoot,
        input.idea,
        observed.head,
        context.signal,
      ),
    );
    current = selectIdea(project, input.idea);
    previous = await inGit(() =>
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
  const state = observedIdeaState(project, current, {
    head: observed.head,
    primary: previous,
  });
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

export function formatStageDiagnosticMessage(
  id: StageId,
  brief: IdeaBrief,
): string {
  const diag = brief.diagnostic;
  if (!diag) {
    return `Stage "${id}" is pending ${brief.step ?? "completion"}.`;
  }
  switch (diag.kind) {
    case "submit-missing": {
      const mode = brief.acceptanceModes[id];
      const source = brief.acceptanceSources[id];
      return `Stage "${id}" has not been submitted yet; current mode is ${mode} (source: ${source}).`;
    }
    case "submit-stale":
      return `Stage "${id}" submission is stale (${diag.reason}); re-submit the current directory tree before acceptance.`;
    case "accept-missing":
      return `Stage "${id}" is awaiting acceptance; current mode is ${diag.currentMode} (source: ${diag.currentSource}).`;
    case "accept-insufficient-authority": {
      const latest = diag.latestRejectedAccept;
      return `Stage "${id}" has no authorized acceptance: latest ${latest.authority} acceptance at ${latest.at} was evaluated under ${latest.effectiveModeAtAccept} (source: ${latest.effectiveSourceAtAccept}) and cannot be revived retroactively; current mode is ${diag.currentMode} (source: ${diag.currentSource}), so a new acceptance after real review is required.`;
    }
    case "synchronization-pending":
      return `Stage "${id}" accepted state is not yet synchronized with primary (${diag.reason}).`;
  }
}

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
    problems: [
      {
        code,
        context: {
          ...brief,
          message: formatStageDiagnosticMessage(id, brief),
        },
      },
    ],
  };
};
