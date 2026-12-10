import {
  BINARY_SNIFF_BYTES,
  assertWritableSwarmFsPath,
  createSwarmFs,
  inspectBlockMetadata,
  isBinaryBuffer,
  isV7Snapshot,
  listSubtreeNames,
  normalizeSwarmFsPath,
  parseFsReadTarget,
  protectedRootNames,
  readCatStream,
  resolveSnapshotName,
  tryExtractBareCidPath,
  v7RootSkipFiles,
  type BoundHead,
  type CommitSwarmPathsOptions,
  type CommitSwarmPathsResult,
  type FsReadTarget,
  type NormalizedFsPath,
  type ReadSwarmSnapshotOptions,
  type RemoveSwarmFsPathOptions,
  type RemoveSwarmFsPathResult,
  type SetSwarmFsPathOptions,
  type SetSwarmFsPathResult,
  type SwarmFs,
  type SwarmFsListEntry,
  type SwarmFsListResult,
  type SwarmFsMutationPlan,
  type SwarmFsNodeKind,
  type SwarmFsNoopPlan,
  type SwarmFsPlan,
  type SwarmFsPlanContext,
  type SwarmFsSnapshotContext,
  type SwarmFsStatResult,
  type SwarmFsTransport,
  type SwarmReadMode,
} from "./swarm-fs-core.js";
import {
  invalidateSwarmHeader,
  lazyPrivateSource,
  localHeader,
  missingContent,
  pointer,
  prepareNamesPublication,
  readSnapshot,
  swarmHeader,
  writeNamesHead,
} from "./swarm.js";

export {
  BINARY_SNIFF_BYTES,
  assertWritableSwarmFsPath,
  createSwarmFs,
  inspectBlockMetadata,
  isBinaryBuffer,
  isV7Snapshot,
  listSubtreeNames,
  normalizeSwarmFsPath,
  parseFsReadTarget,
  protectedRootNames,
  readCatStream,
  resolveSnapshotName,
  tryExtractBareCidPath,
  v7RootSkipFiles,
  type BoundHead,
  type CommitSwarmPathsOptions,
  type CommitSwarmPathsResult,
  type FsReadTarget,
  type NormalizedFsPath,
  type ReadSwarmSnapshotOptions,
  type RemoveSwarmFsPathOptions,
  type RemoveSwarmFsPathResult,
  type SetSwarmFsPathOptions,
  type SetSwarmFsPathResult,
  type SwarmFs,
  type SwarmFsListEntry,
  type SwarmFsListResult,
  type SwarmFsMutationPlan,
  type SwarmFsNodeKind,
  type SwarmFsNoopPlan,
  type SwarmFsPlan,
  type SwarmFsPlanContext,
  type SwarmFsSnapshotContext,
  type SwarmFsStatResult,
  type SwarmFsTransport,
  type SwarmReadMode,
};

const defaultSwarmFs = createSwarmFs({
  pointer,
  writeNamesHead,
  readSnapshot,
  swarmHeader,
  localHeader,
  lazyPrivateSource,
  invalidateSwarmHeader,
  prepareNamesPublication,
  missingContent,
});

export const readSwarmFsSnapshot: SwarmFs["readSwarmFsSnapshot"] = (...args) =>
  defaultSwarmFs.readSwarmFsSnapshot(...args);

export const statSwarmFsPath: SwarmFs["statSwarmFsPath"] = (...args) =>
  defaultSwarmFs.statSwarmFsPath(...args);

export const listSwarmFsPath: SwarmFs["listSwarmFsPath"] = (...args) =>
  defaultSwarmFs.listSwarmFsPath(...args);

export const statDirectCidPath: SwarmFs["statDirectCidPath"] = (...args) =>
  defaultSwarmFs.statDirectCidPath(...args);

export const listDirectCidPath: SwarmFs["listDirectCidPath"] = (...args) =>
  defaultSwarmFs.listDirectCidPath(...args);

export const commitSwarmPaths: SwarmFs["commitSwarmPaths"] = (...args) =>
  defaultSwarmFs.commitSwarmPaths(...args);

export const setSwarmFsPath: SwarmFs["setSwarmFsPath"] = (...args) =>
  defaultSwarmFs.setSwarmFsPath(...args);

export const removeSwarmFsPath: SwarmFs["removeSwarmFsPath"] = (...args) =>
  defaultSwarmFs.removeSwarmFsPath(...args);
