export const STAGE_IDS = [
  "requirements",
  "research-scope",
  "technical-spec",
  "test-scope",
  "test-spec",
  "implementation",
  "deployment",
] as const;

export type StageId = (typeof STAGE_IDS)[number];
export type AcceptanceMode = "consensus" | "delegated";
export type AcceptancePolicy = Partial<Record<StageId, AcceptanceMode>>;
export type Files = ReadonlyMap<string, Uint8Array>;
export type Modes = ReadonlyMap<string, "100644" | "100755">;
export type TreeRevisions = Record<StageId, string>;

export interface ProjectCheckInput {
  readonly repoRoot: string;
}

export interface SilvermoonInput {
  readonly repoRoot: string;
  readonly idea: string;
}

export interface CommitCheckInput {
  readonly repoRoot: string;
  readonly snapshot: string;
  readonly allowDelete?: readonly string[];
}

export interface SilvermoonFolderOutput {
  readonly project: Repository;
}

export interface ProjectConfig {
  readonly version: 2;
  readonly primaryRepository: string;
  readonly primaryBranch: string;
  readonly preferredLanguage?: string;
  readonly checkpointAcceptance?: AcceptancePolicy;
}

export interface Repository {
  readonly root: string;
  readonly config: ProjectConfig;
}

export interface RepositoryObservation {
  readonly head: string;
  readonly tip: string;
  readonly remote: string;
  readonly repository: Repository;
  readonly changes: readonly string[];
}

export interface RepositoryOutput {
  readonly root: string;
  readonly head: string;
}

export interface BranchOutput {
  readonly project: Repository;
  readonly observed: RepositoryObservation;
}

export function isStageId(value: string): value is StageId {
  return (STAGE_IDS as readonly string[]).includes(value);
}
