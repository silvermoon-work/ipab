import type { CheckpointHandler } from "@ipab/check-spec/bundle";
import {
  checkBranch as coreCheckBranch,
  checkPreCommit,
  checkRepository,
  checkSilvermoonFolder,
  failure,
  nativeCode,
  PRE_COMMIT_PREFIX,
  type BranchOutput,
  type ProjectCheckInput,
} from "@silvermoon-work/silvermoon-core";

export {
  checkPreCommit,
  checkRepository,
  checkSilvermoonFolder,
  failure,
  nativeCode,
  PRE_COMMIT_PREFIX,
};

export const checkBranch: CheckpointHandler<
  ProjectCheckInput,
  BranchOutput
> = async (input, context) => {
  context.outputOf("pre-commit");
  return coreCheckBranch(input, context);
};
