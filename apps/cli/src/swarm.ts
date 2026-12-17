import { readFileSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { stringify } from "yaml";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import {
  ContentBundleError,
  encodeSchema,
  openBundle,
  type BundleType,
} from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import {
  ContentError,
  GatewayReadError,
  IpfsStore,
  type StagedBlock,
  type StoreConfiguration,
} from "@ipab/ipfs-store";
import { Ownership } from "./history.js";
import { publicationSource } from "./publish-source.js";
import { uniqueId, valueCid, type Variable } from "./local-head.js";
import {
  HostError,
  object,
  message,
  pathConflictError,
  syntax,
} from "./errors.js";
import {
  accountIdentity,
  protectedPath,
  secureNew,
  type Identity,
} from "./identity.js";
import { nodeError } from "./authoring.js";
import {
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  isLocalSwarm,
  swarmUrl as canonicalSwarmUrl,
} from "./config.js";
import { bundleJson } from "./content-provider.js";
import { bytes } from "./space.js";
import {
  applyUnixfsMutations,
  walkUnixfsNames,
  type UnixfsMutation,
} from "./unixfs-tree.js";
import {
  assertWritableSwarmFsPath,
  createSwarmFs,
  isUnixfsSnapshot,
  listSubtreeNames,
  normalizeSwarmFsPath,
  resolveSnapshotName,
  swarmRootSkipFiles,
  type BoundHead,
  type SwarmFsTransport,
  type SwarmReadMode,
} from "./swarm-fs-core.js";

export {
  isUnixfsSnapshot,
  listSubtreeNames,
  resolveSnapshotName,
  swarmRootSkipFiles,
  type BoundHead,
};
import {
  formalName,
  parseNameReference,
  formatNameReference,
  templateName,
} from "./name-reference.js";
export {
  formalName,
  parseNameReference,
  formatNameReference,
  templateName,
} from "./name-reference.js";
import { appDescription, appSchemaCid } from "./app-definition.js";
import {
  State,
  createAssociation,
  exactCid,
  type Association,
  type LocalSwarmRecord,
} from "./state.js";
import {
  privateDirectory,
  readPrivate,
  withPrivateLock,
  writePrivate,
} from "./swarm-files.js";
import {
  indexV7UnixfsSwarm,
  queryLocalSearchIndex,
  validateSearchParams,
  type SearchApiResponse,
  type SearchEntryKind,
  type SearchFilterKind,
} from "./search-index.js";
import {
  DaemonTelemetry,
  extractRequestId,
  telemetryLogFilename,
} from "./daemon-telemetry.js";
import type { DaemonApiHandler } from "./daemon.js";
import type { DaemonShutdownResult } from "./daemon-session-registry.js";
import { listHubHealthObservations } from "./diagnostics-journal.js";
import { hubSwarmsPath, type HubSwarmEntry } from "./hub-store.js";
import {
  DaemonLogBuffer,
  emptySyncState,
  redactDaemonText,
  type DaemonStatusSnapshot,
  type DaemonSwarmStatus,
  type DaemonSyncState,
  type DaemonSyncSummary,
} from "./daemon-ui.js";
import { seedTemplateNames, seedTemplateSource } from "./template-source.js";
import { inspectTemplate, templatePublicationSource } from "./templates.js";
import { seedSkillSource } from "./skill-source.js";
import { inspectSkillBundle, skillSchema } from "./skill-definition.js";
import {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  parseSwarmMeta,
  resolveSwarmRootPaths,
  swarmMetaType,
  swarmMetaSchema,
  swarmRootType,
  parseSwarmRootState,
  isSwarmRootSchema,
  type SwarmMeta,
  legacySwarmMetaType,
  legacySwarmMetaSchema,
} from "./swarm-meta.js";
import { artifactType, type Artifact } from "@ipab/bundle/swarm-state/contract";
export { artifactType, type Artifact };

export interface Member {
  publicKey: string;
  peerId: string;
  profileId: string;
  approvalId?: string | null;
  memberId?: string;
  encryptionKey?: string;
  requestId?: string;
}
export interface Organization {
  v: 1;
  scopeId: string;
  owner: string;
  name: string;
  description: string;
  headId: string;
  epoch: number;
  bootstrap: string[];
  members: Member[];
}
export interface AccountProfile {
  publicKey: string;
  name: string;
  description: string;
  updatedAt: string | null;
}
export interface Snapshot {
  v: 1;
  names: Record<string, CID>;
  registrations?: Record<string, { appCid: CID; argv: string[] }>;
  stateBundle?: {
    meta: SwarmMeta;
    cid: string;
    unixfsRoot?: {
      entryFile: string;
      typeFile: string;
    };
  };
}
export interface InProcessKeyedMutex {
  run<T>(key: string, action: () => Promise<T>): Promise<T>;
}

export interface SwarmContext {
  ensureDaemon?: () => Promise<void>;
  daemonReady?: (
    status?: () => DaemonStatusSnapshot,
    onListen?: (info: { port: number; url: string }) => void,
    options?: {
      onEndpoint?: (info: {
        pid: number;
        port: number;
        url: string;
        stateDir: string;
        token: string;
      }) => void;
      apiHandler?: DaemonApiHandler;
      mcpHandler?: DaemonApiHandler;
      browserHostHandler?: DaemonApiHandler;
      onShutdown?: () => void;
      hasActiveWork?: () => boolean;
    },
  ) => Promise<() => Promise<void>>;
  inProcessMutex?: InProcessKeyedMutex;
  store: IpfsStore;
  storeConfig?: StoreConfiguration;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  fetch?: typeof fetch;
  state?: State;
  cacheTtl?: number;
  syncInterval?: number;
  forceRefresh?: boolean;
  diagnostic?: (text: string) => void;
  finishRead?: () => Promise<void>;
  identity?: Identity;
  onShutdownController?: (
    controller: {
      readonly requestShutdown: (options: {
        readonly force: boolean;
      }) => Promise<DaemonShutdownResult>;
      readonly stop: () => void;
    } | null,
  ) => void;
}

export function retiredLegacySwarmError(action = "this operation"): HostError {
  return new HostError(
    `The legacy Scope/Pivot Swarm protocol has been retired and is no longer supported for ${action}. Use a self-hosted Hub (ipab-hub / ipab swarm join / ipab swarm connect) or the ${LOCAL_SWARM_ALIAS} Swarm.`,
    1,
    "LEGACY_SWARM_RETIRED",
    "swarm",
  );
}

async function contextIdentity(
  context: SwarmContext,
  initialize = false,
): Promise<Identity> {
  context.identity ??= await accountIdentity(context.env, initialize);
  return context.identity;
}

function withSwarmLock<T>(
  context: SwarmContext,
  lockDir: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (context.inProcessMutex) {
    return context.inProcessMutex.run(lockDir, async () => {
      signal?.throwIfAborted();
      return action();
    });
  }
  return withPrivateLock(lockDir, action, signal);
}
function withState<T>(
  context: SwarmContext,
  operation: (state: State) => T,
): T {
  if (context.state) return operation(context.state);
  const state = new State(context.stateDir);
  try {
    return operation(state);
  } finally {
    state.close();
  }
}
export function invalidateSwarmHeader(
  context: SwarmContext,
  configUrl: string,
): void {
  withState(context, (state) => {
    state.invalidateSwarmHeader(configUrl);
  });
}
export { canonicalSwarmUrl };

export const LOCAL_SWARM_HOLD_OWNER = "local-swarm-head";
export function localSwarmHoldOwner(stateDir: string): string {
  const normalized = resolve(stateDir);
  const key =
    process.platform === "win32" ? normalized.toLowerCase() : normalized;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `${LOCAL_SWARM_HOLD_OWNER}:${digest}`;
}
const LOCAL_SWARM_NAME = "Local";
const LOCAL_SWARM_DESCRIPTION = "Built-in single-machine Swarm";
const LOCAL_SWARM_ORG: Organization = {
  v: 1,
  scopeId: "0000000000000000",
  owner: "local",
  name: LOCAL_SWARM_NAME,
  description: LOCAL_SWARM_DESCRIPTION,
  headId: "0000000000000000",
  epoch: 1,
  bootstrap: [],
  members: [],
};

async function putBlocksConcurrent(
  store: IpfsStore,
  entries: Iterable<readonly [CID, Uint8Array]>,
  concurrency = 16,
): Promise<void> {
  const unique = new Map<string, readonly [CID, Uint8Array]>();
  for (const [cid, bytes] of entries) {
    const canonical = cid.toV1();
    const key = canonical.toString();
    if (!unique.has(key)) unique.set(key, [canonical, bytes]);
  }
  const items = [...unique.values()];
  if (items.length === 0) return;
  const failures: unknown[] = [];
  let index = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (failures.length === 0) {
        const current = index++;
        if (current >= items.length) return;
        const [cid, bytes] = items[current]!;
        try {
          await store.put(cid, bytes);
        } catch (error) {
          failures.push(error);
          return;
        }
      }
    }),
  );
  if (failures.length > 0) throw failures[0];
}

async function ensureLocalSwarm(
  context: SwarmContext,
): Promise<LocalSwarmRecord> {
  const existing = withState(context, (state) => state.localSwarmHead());
  if (existing) return existing;

  const templatePromises = seedTemplateNames.map(async (selector) => ({
    selector,
    template: await seedTemplateSource(selector),
  }));
  const [templates, skill] = await Promise.all([
    Promise.all(templatePromises),
    seedSkillSource(),
  ]);
  const names: Record<string, CID> = {};
  const seedBlocks: Array<readonly [CID, Uint8Array]> = [];
  for (const { selector, template } of templates) {
    for (const [cid, data] of template.blocks)
      seedBlocks.push([CID.parse(cid), data]);
    names[`ipab/templates/${selector}`] = CID.parse(template.cid);
  }
  for (const [cid, data] of skill.blocks)
    seedBlocks.push([CID.parse(cid), data]);
  names["ipab/skills/global/ipab"] = CID.parse(skill.cid);
  const stageSession = context.store.supportsRetention
    ? `local-swarm-init:${randomUUID()}`
    : undefined;
  let stageFinished = false;
  try {
    if (stageSession) {
      const uniqueSeed = new Map<string, StagedBlock>();
      for (const [cid, bytes] of seedBlocks) {
        const canonical = cid.toV1();
        const key = canonical.toString();
        if (!uniqueSeed.has(key))
          uniqueSeed.set(key, { cid: canonical, bytes });
      }
      if (uniqueSeed.size > 0) {
        await context.store.stageBlocks(stageSession, [...uniqueSeed.values()]);
      }
    } else {
      await putBlocksConcurrent(context.store, seedBlocks);
    }

    const emptyRoot = CID.parse(
      await writeSwarmRootBundle(
        context.store,
        {
          appPath: DEFAULT_SWARM_APP_PATH,
          bindingPath: DEFAULT_SWARM_BINDING_PATH,
          registryPath: DEFAULT_SWARM_BINDING_PATH,
          templatePath: DEFAULT_SWARM_TEMPLATE_PATH,
          skillPath: DEFAULT_SWARM_SKILL_PATH,
        },
        stageSession,
      ),
    );
    const dirBlocks: StagedBlock[] = [];
    const currentRoot = (
      await applyUnixfsMutations(
        context.store,
        emptyRoot,
        Object.entries(names).map(([path, targetCid]) => ({
          op: "set" as const,
          path,
          targetCid,
        })),
        stageSession
          ? (cid, bytes) => {
              dirBlocks.push({ cid, bytes });
              return Promise.resolve();
            }
          : undefined,
      )
    ).newRootCid;
    if (stageSession && dirBlocks.length > 0) {
      await context.store.stageBlocks(stageSession, dirBlocks);
    }
    const root = currentRoot.toString();
    const valCid = await valueCid({ root });
    const now = new Date().toISOString();

    const holdOwner = localSwarmHoldOwner(context.stateDir);
    const initRoots = context.store.supportsRetention
      ? await collectLocalSwarmRetentionRoots(context.store, root)
      : [root];
    let retainedRoots: readonly string[] | undefined;
    if (stageSession) {
      await context.store.finishImport(stageSession, root, holdOwner);
      stageFinished = true;
      if (initRoots.some((candidate) => candidate !== root)) {
        await context.store.confirmRetained(holdOwner, [root]);
        await context.store.retain(holdOwner, initRoots);
        retainedRoots = initRoots;
      } else {
        retainedRoots = [root];
      }
    } else if (context.store.supportsRetention) {
      await context.store.retain(holdOwner, initRoots);
      retainedRoots = initRoots;
    }
    let initResult!: ReturnType<State["initLocalSwarmHead"]>;
    try {
      initResult = withState(context, (state) =>
        state.initLocalSwarmHead({
          headCid: root,
          valueCid: valCid,
          createdAt: now,
          updatedAt: now,
        }),
      );
    } finally {
      if (retainedRoots) {
        await context.store
          .confirmRetained(holdOwner, retainedRoots)
          .catch(() => {});
      }
    }
    const { record, inserted } = initResult;
    if (context.store.supportsRetention) {
      if (!inserted && record.headCid !== root) {
        const winnerRoots = await collectLocalSwarmRetentionRoots(
          context.store,
          record.headCid,
        ).catch(() => [record.headCid]);
        await context.store.retain(holdOwner, winnerRoots);
        await context.store.confirmRetained(holdOwner, winnerRoots);
        await reconcileLocalSwarmHead(context, holdOwner, {
          headCid: record.headCid,
          roots: winnerRoots,
        });
      } else {
        await reconcileLocalSwarmHead(context, holdOwner, {
          headCid: root,
          roots: initRoots,
        });
      }
    }
    return record;
  } finally {
    if (stageSession && !stageFinished) {
      await context.store.discardImport(stageSession).catch(() => {});
    }
  }
}

async function readLocalSwarmHeader(
  context: SwarmContext,
): Promise<SwarmHeader> {
  const record = await ensureLocalSwarm(context);
  const content = await readHeaderSnapshot(context.store, record.headCid);
  const head: Variable & { root: string; etag: string } = {
    value: { root: record.headCid },
    cid: record.valueCid,
    root: record.headCid,
    etag: `"${record.valueCid}"`,
  };
  const header: SwarmHeader = {
    head,
    ...content,
    config: LOCAL_SWARM_ORG,
    source: "cache",
    verifiedAt: record.updatedAt,
    localSourceReady: true,
  };
  return header;
}

export async function collectLocalSwarmRetentionRoots(
  store: IpfsStore,
  headCid: string,
): Promise<string[]> {
  const roots = new Set<string>([headCid]);
  const visited = new Set<string>();
  const artifactSchemaKey = (await encodeSchema(artifactType)).cid.toString();

  const inspectEntry = async (cidStr: string): Promise<void> => {
    if (visited.has(cidStr)) return;
    visited.add(cidStr);
    let parsed: CID;
    try {
      parsed = CID.parse(cidStr);
    } catch {
      return;
    }
    if (parsed.code !== dagPb.code) {
      try {
        await store.block.get(cidStr);
        roots.add(cidStr);
      } catch {
        // Optional missing block
      }
      return;
    }
    let shallow: Awaited<ReturnType<typeof openBundle>>;
    try {
      shallow = await openBundle(parsed, {
        shallow: true,
        resolveCid: (cid) => store.block.get(cid.toString()),
      });
    } catch {
      return;
    }
    if (shallow.schemaKey === artifactSchemaKey) {
      try {
        const artifact = parseArtifact(
          await typedJson(store, cidStr, artifactType),
        );
        try {
          await store.block.get(artifact.value);
          roots.add(artifact.value);
          await inspectEntry(artifact.value);
        } catch {
          // Optional missing artifact payload
        }
        if (artifact.previous) {
          try {
            await store.block.get(artifact.previous);
            roots.add(artifact.previous);
            await inspectEntry(artifact.previous);
          } catch {
            // Optional missing previous artifact
          }
        }
      } catch {
        // Ignore unreadable artifact payload
      }
      return;
    }
    if (shallow.schemaKey === appSchemaCid.toString()) {
      try {
        const app = object((await bundleJson(store, cidStr)).value, "App");
        if (app.source) {
          const source = object(app.source, "source");
          if (typeof source.cid === "string") {
            try {
              await store.block.get(source.cid);
              roots.add(source.cid);
              await inspectEntry(source.cid);
            } catch {
              // Optional missing source block
            }
          }
        }
      } catch {
        // Ignore unreadable app metadata
      }
    }
  };

  try {
    const parsedHead = CID.parse(headCid);
    const snapshot = await readSwarmRoot(store, parsedHead);
    const walked = await walkUnixfsNames(store, parsedHead, {
      skipRootFiles: swarmRootSkipFiles(snapshot),
    });
    for (const entry of walked.entries) {
      await inspectEntry(entry.targetCid);
    }
  } catch {
    // Fallback to headCid alone if root is unreadable
  }
  return [...roots];
}

class StaleLocalSwarmHeadError extends Error {
  constructor() {
    super("Local Swarm HEAD changed during retention reconcile.");
  }
}

function isStaleLocalSwarmHeadError(error: unknown): boolean {
  if (error instanceof StaleLocalSwarmHeadError) return true;
  if (error instanceof Error && error.cause !== undefined) {
    return isStaleLocalSwarmHeadError(error.cause);
  }
  return false;
}

async function reconcileLocalSwarmHead(
  context: SwarmContext,
  holdOwner: string,
  hint?: { headCid: string; roots: readonly string[] },
): Promise<void> {
  if (!context.store.supportsRetention) return;
  for (let attempt = 0; attempt < 16; attempt++) {
    const latest = withState(context, (state) => state.localSwarmHead());
    if (!latest) return;
    const roots =
      hint && hint.headCid === latest.headCid
        ? hint.roots
        : await collectLocalSwarmRetentionRoots(
            context.store,
            latest.headCid,
          ).catch(() => [latest.headCid]);
    try {
      await context.store.reconcile(holdOwner, () => {
        const live = withState(context, (state) => state.localSwarmHead());
        if (!live || live.headCid !== latest.headCid) {
          throw new StaleLocalSwarmHeadError();
        }
        return roots;
      });
      return;
    } catch (error) {
      if (isStaleLocalSwarmHeadError(error)) {
        hint = undefined;
        continue;
      }
      throw error;
    }
  }
}

function localSwarmPointer(context: SwarmContext): BoundHead {
  return {
    read: async () => {
      const record = await ensureLocalSwarm(context);
      return {
        value: { root: record.headCid },
        cid: record.valueCid,
        root: record.headCid,
        etag: `"${record.valueCid}"`,
      };
    },
    write: async (root, expectedCid) => {
      const holdOwner = localSwarmHoldOwner(context.stateDir);
      const valCid = await valueCid({ root });
      const now = new Date().toISOString();
      const retentionRoots = context.store.supportsRetention
        ? await collectLocalSwarmRetentionRoots(context.store, root)
        : [root];
      let retained = false;
      if (context.store.supportsRetention) {
        await context.store.retain(holdOwner, retentionRoots);
        retained = true;
      }
      let swapped: boolean;
      try {
        swapped = withState(context, (state) =>
          state.compareAndSwapLocalSwarmHead(expectedCid, {
            headCid: root,
            valueCid: valCid,
            updatedAt: now,
          }),
        );
      } finally {
        if (retained) {
          await context.store
            .confirmRetained(holdOwner, retentionRoots)
            .catch(() => {});
        }
      }
      if (!swapped) {
        await reconcileLocalSwarmHead(context, holdOwner).catch(() => {});
        throw new HostError(
          "Local Swarm HEAD changed concurrently; retry against the latest snapshot.",
          1,
          "HEAD_CONFLICT",
          "publication",
        );
      }
      await reconcileLocalSwarmHead(context, holdOwner, {
        headCid: root,
        roots: retentionRoots,
      });
      return {
        value: { root },
        cid: valCid,
      };
    },
  };
}

export function swarmMembers(
  context: SwarmContext,
  url: string,
  refresh = false,
) {
  void refresh;
  if (!isLocalSwarm(url))
    return Promise.reject(retiredLegacySwarmError("listing members"));
  const headRecord = withState(context, (state) => state.localSwarmHead());
  return Promise.resolve({
    mode: "local" as const,
    configUrl: LOCAL_SWARM_URL,
    members: [
      {
        publicKey: "local",
        role: "owner",
        name: "Local user",
        description: "Single-machine built-in Swarm user",
        pivot: false,
        localStatus: null,
        peerId: "",
        updatedAt: headRecord?.updatedAt ?? "",
      },
    ],
    cache: {
      source: "cache" as const,
      freshness: "current" as const,
      updatedAt: headRecord?.updatedAt ?? new Date().toISOString(),
    },
    local: {
      status: "unavailable" as const,
      updatedAt: null,
      verifiedAt: null,
      error: null,
    },
  });
}

export async function inspectSwarmStatus(
  context: SwarmContext,
  url: string,
  refresh = false,
) {
  void refresh;
  if (!isLocalSwarm(url)) throw retiredLegacySwarmError("inspecting status");
  const header = await readLocalSwarmHeader(context);
  const meta = await swarmMeta(context, header);
  const walked = await walkUnixfsNames(
    context.store,
    CID.parse(header.stateCid),
    {
      skipRootFiles: swarmRootSkipFiles(header.snapshot),
      stopAtBundle: true,
    },
  );
  const appPrefix = `${meta.appPath}/`;
  const templatePrefix = `${meta.templatePath}/`;
  const globalSkillPrefix = meta.skillPath
    ? `${meta.skillPath}/global/`
    : undefined;
  const typeSkillPrefix = meta.skillPath
    ? `${meta.skillPath}/types/`
    : undefined;
  const registryPrefix = `${meta.registryPath}/`;
  let apps = 0;
  let templates = 0;
  let globalSkills = 0;
  let typeSkills = 0;
  let registrations = 0;
  for (const entry of walked.entries) {
    if (entry.name.startsWith(appPrefix)) apps++;
    else if (entry.name.startsWith(templatePrefix)) templates++;
    else if (globalSkillPrefix && entry.name.startsWith(globalSkillPrefix))
      globalSkills++;
    else if (typeSkillPrefix && entry.name.startsWith(typeSkillPrefix))
      typeSkills++;
    else if (entry.name.startsWith(registryPrefix)) registrations++;
  }
  const skills = globalSkills + typeSkills;
  return {
    mode: "local" as const,
    configUrl: LOCAL_SWARM_URL,
    config: LOCAL_SWARM_ORG,
    head: header.head,
    lastWriter: null,
    cache: {
      source: "cache" as const,
      freshness: "current" as const,
      updatedAt: header.verifiedAt,
    },
    state: {
      status: "available" as const,
      error: null,
    },
    local: {
      names: walked.entries.length,
      apps,
      templates,
      skills,
      globalSkills,
      typeSkills,
      registrations,
    },
    networking: {
      daemon: {
        status: "unavailable" as const,
        updatedAt: null,
        verifiedAt: null,
        error: null,
      },
      connections: {
        observedAt: null,
        error: null,
        peers: [],
        freshness: "unavailable" as const,
      },
      pivots: [],
    },
  };
}

function accountProfileLocation(context: SwarmContext, publicKey: string) {
  return {
    parent: join(
      resolve(context.env.HOME ?? context.env.USERPROFILE ?? homedir()),
      ".ipab",
    ),
    name: `${createHash("sha256").update(publicKey).digest("hex")}.json`,
  };
}
async function storedAccountProfile(
  context: SwarmContext,
): Promise<AccountProfile | undefined> {
  const identity = await contextIdentity(context);
  const { parent, name } = accountProfileLocation(context, identity.publicKey);
  try {
    await lstat(join(parent, "profiles"));
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return undefined;
    throw cause;
  }
  await protectedPath(parent, true);
  await protectedPath(join(parent, "profiles"), true);
  const value = await readPrivate<unknown>(join(parent, "profiles"), name);
  if (value === undefined) return undefined;
  const data = object(value, "account profile");
  if (
    Object.keys(data).sort().join() !==
      "description,name,publicKey,updatedAt" ||
    data.publicKey !== identity.publicKey ||
    typeof data.name !== "string" ||
    data.name.length > 256 ||
    typeof data.description !== "string" ||
    data.description.length > 2048 ||
    typeof data.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(data.updatedAt))
  )
    throw new HostError(
      "Invalid protected account profile; restore the existing profile file.",
    );
  return {
    publicKey: identity.publicKey,
    name: data.name,
    description: data.description,
    updatedAt: data.updatedAt,
  };
}
async function accountProfileDirectory(
  context: SwarmContext,
  publicKey: string,
) {
  const { parent } = accountProfileLocation(context, publicKey);
  try {
    await lstat(parent);
  } catch (cause) {
    if (!nodeError(cause, "ENOENT")) throw cause;
    await mkdir(parent, { mode: 0o700 });
    await secureNew(parent, true);
  }
  await protectedPath(parent, true);
  return privateDirectory(parent, "profiles");
}
async function initialAccountProfile(
  context: SwarmContext,
  changes: { name?: string; description?: string } = {},
): Promise<AccountProfile> {
  const identity = await contextIdentity(context);
  return {
    publicKey: identity.publicKey,
    name: changes.name ?? "",
    description: changes.description ?? "",
    updatedAt: null,
  };
}
export async function accountProfile(
  context: SwarmContext,
): Promise<AccountProfile> {
  return (
    (await storedAccountProfile(context)) ??
    (await initialAccountProfile(context))
  );
}
async function ensureAccountProfile(
  context: SwarmContext,
  changes: { name?: string; description?: string } = {},
) {
  const identity = await contextIdentity(context);
  const dir = await accountProfileDirectory(context, identity.publicKey);
  return withSwarmLock(context, dir, async () => {
    const existing = await storedAccountProfile(context);
    if (
      existing &&
      changes.name === undefined &&
      changes.description === undefined
    )
      return existing;
    const profile = {
      ...(existing ?? (await initialAccountProfile(context, changes))),
      ...changes,
      updatedAt: new Date().toISOString(),
    };
    await writePrivate(
      dir,
      accountProfileLocation(context, identity.publicKey).name,
      profile,
    );
    return profile;
  });
}
export async function updateAccountProfile(
  context: SwarmContext,
  changes: { name?: string; description?: string },
) {
  if (
    (changes.name?.length ?? 0) > 256 ||
    (changes.description?.length ?? 0) > 2048
  )
    throw new HostError("Profile name/description limit exceeded.");
  await contextIdentity(context, true);
  let profile: AccountProfile;
  try {
    profile = await ensureAccountProfile(context, changes);
  } catch (cause) {
    throw new HostError(
      `Personal profile local persistence failed: ${message(cause)}.`,
    );
  }
  return {
    profile,
    localPersisted: true,
    swarms: [] as {
      configUrl: string;
      synchronized: boolean;
      error?: string;
    }[],
  };
}

async function raceAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function normalizeBrowserOperation(pathname: string): string {
  if (pathname.startsWith("/ui/sessions/")) {
    const rest = pathname.slice("/ui/sessions/".length);
    const slash = rest.indexOf("/");
    return slash >= 0
      ? `/ui/sessions/:id${rest.slice(slash)}`
      : "/ui/sessions/:id";
  }
  if (pathname.startsWith("/ui/r/")) return "/ui/r/:token";
  if (pathname.startsWith("/ui/s/")) return "/ui/s/:grant/*";
  if (pathname.startsWith("/ui/preview/thumbnail/")) {
    return "/ui/preview/thumbnail/:id";
  }
  if (pathname.startsWith("/ui/preview/snapshot/")) {
    return "/ui/preview/snapshot/:id";
  }
  return pathname || "/";
}

function readRegisteredHubSwarmsSync(stateDir: string): HubSwarmEntry[] {
  try {
    const raw = JSON.parse(
      readFileSync(hubSwarmsPath(stateDir), "utf8"),
    ) as unknown;
    if (
      !raw ||
      typeof raw !== "object" ||
      !Array.isArray((raw as { swarms?: unknown }).swarms)
    ) {
      return [];
    }
    const entries: HubSwarmEntry[] = [];
    for (const item of (raw as { swarms: unknown[] }).swarms) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<HubSwarmEntry>;
      if (
        typeof rec.alias !== "string" ||
        typeof rec.url !== "string" ||
        typeof rec.owner !== "string"
      ) {
        continue;
      }
      entries.push({
        alias: rec.alias,
        url: rec.url,
        owner: rec.owner,
        knownAuthorityEpoch:
          typeof rec.knownAuthorityEpoch === "number" &&
          Number.isSafeInteger(rec.knownAuthorityEpoch) &&
          rec.knownAuthorityEpoch >= 1
            ? rec.knownAuthorityEpoch
            : 1,
        ...(typeof rec.swarmId === "string" ? { swarmId: rec.swarmId } : {}),
        ...(typeof rec.lastSeq === "number" ? { lastSeq: rec.lastSeq } : {}),
        ...(typeof rec.lastHeadCid === "string"
          ? { lastHeadCid: rec.lastHeadCid }
          : {}),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export function buildHubSwarmStatuses(
  stateDir: string,
  redact: (value: string | null) => string | null = (value) =>
    value === null ? null : redactDaemonText(value),
): DaemonSwarmStatus[] {
  const hubSwarms = readRegisteredHubSwarmsSync(stateDir);
  if (hubSwarms.length === 0) return [];
  let healthMap: ReturnType<typeof listHubHealthObservations>;
  try {
    healthMap = listHubHealthObservations(stateDir);
  } catch {
    healthMap = new Map();
  }
  return hubSwarms.map((hub) => {
    const obs = healthMap.get(`${hub.url}\n${hub.owner}`);
    const lastHeadCid = obs?.lastHeadCid ?? hub.lastHeadCid ?? null;
    const lastSeq = obs?.lastSeq ?? hub.lastSeq ?? null;
    const redactedError = redact(obs?.errorMessage ?? null);
    return {
      transport: "hub",
      url: hub.url,
      alias: hub.alias,
      name: hub.alias,
      swarmId: obs?.swarmId ?? hub.swarmId ?? null,
      owner: hub.owner,
      knownAuthorityEpoch: hub.knownAuthorityEpoch,
      lastSeq,
      lastHeadCid,
      running: obs ? obs.reachability === "ok" : false,
      updatedAt: obs?.observedAt ?? null,
      verifiedAt: obs?.lastSuccessAt ?? null,
      error: redactedError,
      health: obs
        ? {
            observedAt: obs.observedAt,
            reachability: obs.reachability,
            trust: obs.trust,
            read: obs.read,
            write: obs.write,
            lastSeq: obs.lastSeq,
            lastHeadCid: obs.lastHeadCid,
            lastSuccessAt: obs.lastSuccessAt,
            lastFailureAt: obs.lastFailureAt,
            errorCode: obs.errorCode,
            errorMessage: redactedError,
          }
        : null,
      sync: {
        ...emptySyncState(),
        headCid: lastHeadCid,
        lastAttemptAt: obs?.observedAt ?? null,
        lastSuccessAt: obs?.lastSuccessAt ?? null,
        status: !obs
          ? "idle"
          : obs.reachability === "ok" && !redactedError
            ? "ok"
            : "error",
        error: redactedError,
      },
    };
  });
}

export async function swarmDaemon(
  context: SwarmContext,
  signal: AbortSignal,
  synchronize?: (
    context: SwarmContext,
    url: string,
    report?: (summary: DaemonSyncSummary) => void,
  ) => Promise<DaemonSyncSummary | void>,
): Promise<void> {
  const lock = await privateDirectory(context.stateDir, "swarm-daemon");
  await withPrivateLock(
    lock,
    async () => {
      const startedAt = new Date().toISOString();
      const logBuffer = new DaemonLogBuffer();
      let uiUrl = "";
      let daemonToken: string | undefined;
      let localSync: DaemonSyncState = emptySyncState();
      let nextLocalSync = Date.now() + (context.syncInterval ?? 60) * 1000;
      let collectRuntimeSecrets: () => readonly string[] = () => [];
      const collectSecrets = (): (string | undefined)[] => [
        context.identity?.privateKey,
        daemonToken,
        ...collectRuntimeSecrets(),
      ];
      const telemetry = new DaemonTelemetry({
        env: context.env,
        logPath: join(context.stateDir, "swarm-daemon", telemetryLogFilename),
        secrets: () => collectSecrets(),
      });
      const [
        { builtinContent },
        { DaemonService, KeyedMutex, createDaemonApiHandler },
        { DaemonMcpServer, createDaemonMcpHandler },
        { createDaemonBrowserHostHandler },
      ] = await Promise.all([
        import("./builtins.js"),
        import("./daemon-api.js"),
        import("./daemon-mcp.js"),
        import("./daemon-browser-host.js"),
      ]);
      const ownsDaemonState = !context.state;
      const builtins = ownsDaemonState ? await builtinContent() : undefined;
      const daemonState =
        context.state ??
        new State(context.stateDir, builtins?.apps ?? [], context.env, (db) =>
          telemetry.wrapDatabase(db, "state"),
        );
      const baseStoreConfig =
        context.storeConfig ?? context.store.configuration;
      const daemonStore = new IpfsStore({
        ...baseStoreConfig,
        onCoordinationEvent: (event) => {
          telemetry.recordCoordination(event);
        },
        onSqlEvent: (event) => {
          telemetry.recordSql(event);
        },
      });
      const inProcessMutex = context.inProcessMutex ?? new KeyedMutex();
      const daemonContext: SwarmContext = {
        ...context,
        state: daemonState,
        store: daemonStore,
        inProcessMutex,
      };
      const redact = (error: string | null): string | null =>
        error === null ? null : redactDaemonText(error, collectSecrets());
      const emitDiagnostic = (text: string) => {
        logBuffer.push(text, collectSecrets());
        context.diagnostic?.(text);
      };
      const wakeState = { wakeRequested: false };
      let wakeSleep: (() => void) | undefined;
      const wakeDaemonLoop = () => {
        nextLocalSync = 0;
        wakeState.wakeRequested = true;
        const resolveWake = wakeSleep;
        wakeSleep = undefined;
        resolveWake?.();
      };
      const daemonService = await DaemonService.create({
        stateDir: context.stateDir,
        env: context.env,
        state: daemonState,
        store: daemonStore,
        telemetry,
        inProcessMutex,
        diagnostic: emitDiagnostic,
        ensureDaemon: () => {
          wakeDaemonLoop();
          return Promise.resolve();
        },
        onSwarmChange: wakeDaemonLoop,
        ...(context.fetch ? { fetch: context.fetch } : {}),
      });
      collectRuntimeSecrets = () => daemonService.collectRuntimeSecrets();
      const shutdownController = new AbortController();
      const shutdownRequested = () => shutdownController.signal.aborted;
      const effectiveSignal = AbortSignal.any([
        signal,
        shutdownController.signal,
      ]);
      const buildStatusSnapshot = (): DaemonStatusSnapshot => {
        const now = Date.now();
        const swarms: DaemonSwarmStatus[] = [
          {
            transport: "local",
            url: LOCAL_SWARM_URL,
            alias: LOCAL_SWARM_ALIAS,
            name: LOCAL_SWARM_NAME,
            swarmId: null,
            owner: null,
            knownAuthorityEpoch: null,
            lastSeq: null,
            lastHeadCid: localSync.headCid,
            running: true,
            updatedAt: localSync.lastAttemptAt,
            verifiedAt: localSync.lastSuccessAt,
            error: redact(localSync.error),
            health: null,
            sync: {
              ...localSync,
              error: redact(localSync.error),
              skills: {
                ...localSync.skills,
                error: redact(localSync.skills.error),
              },
              typeSkills: {
                ...localSync.typeSkills,
                error: redact(localSync.typeSkills.error),
              },
              templates: {
                ...localSync.templates,
                error: redact(localSync.templates.error),
              },
              registry: {
                ...localSync.registry,
                error: redact(localSync.registry.error),
              },
            },
          },
          ...buildHubSwarmStatuses(context.stateDir, redact),
        ];
        return {
          v: 1,
          pid: process.pid,
          stateDir: resolve(context.stateDir),
          startedAt,
          updatedAt: new Date(now).toISOString(),
          uiUrl,
          listen: "loopback",
          syncInterval: context.syncInterval ?? 60,
          swarms,
          logs: logBuffer.entries(),
          observability: telemetry.snapshot(collectSecrets()),
        };
      };
      const daemonMcpServer = new DaemonMcpServer({
        backend: daemonService.createMcpBackend(),
        telemetry,
      });
      const rawBrowserHostHandler = createDaemonBrowserHostHandler(
        daemonService.sessionRegistry,
        {
          previewRegistry: daemonService.previewThumbnailRegistry,
          resolvePreviewCid: (cid, opts) =>
            daemonService.resolvePreviewCid(cid, opts),
        },
      );
      const browserHostHandler: DaemonApiHandler = (request, response) => {
        const pathname = (request.url ?? "/").split("?", 1)[0] ?? "/";
        const method = (request.method ?? "GET").toUpperCase();
        const requestId = extractRequestId(request.headers);
        return telemetry.runWithContext(
          {
            source: "browser",
            operation: `${method} ${normalizeBrowserOperation(pathname)}`,
            ...(requestId ? { requestId } : {}),
          },
          () => rawBrowserHostHandler(request, response),
        );
      };
      const closeReadiness = await context.daemonReady?.(
        buildStatusSnapshot,
        ({ port, url }) => {
          uiUrl = url;
          daemonService.setDaemonPort(port);
        },
        {
          onEndpoint: (info) => {
            daemonToken = info.token;
          },
          apiHandler: createDaemonApiHandler(daemonService),
          mcpHandler: createDaemonMcpHandler(daemonMcpServer),
          browserHostHandler,
          onShutdown: () => {
            shutdownController.abort(
              new HostError(
                "Daemon shutdown requested.",
                0,
                "SHUTDOWN",
                "daemon",
              ),
            );
          },
          hasActiveWork: () =>
            daemonService.hasActiveWork() ||
            daemonMcpServer.hasActiveViewports(),
        },
      );
      context.onShutdownController?.({
        requestShutdown: (opts) => daemonService.requestShutdown(opts),
        stop: () => {
          shutdownController.abort(
            new HostError(
              "Daemon shutdown requested.",
              0,
              "SHUTDOWN",
              "daemon",
            ),
          );
        },
      });
      emitDiagnostic(
        `IPAB daemon running in foreground; Ctrl-C stops daemon.${uiUrl ? ` Status UI: ${uiUrl}` : ""}`,
      );
      try {
        while (!effectiveSignal.aborted) {
          if (synchronize && Date.now() >= nextLocalSync) {
            const attemptAt = new Date().toISOString();
            localSync.lastAttemptAt = attemptAt;
            let reported: DaemonSyncSummary | undefined;
            try {
              const summary = await telemetry.runWithContext(
                {
                  source: "daemon-bg",
                  operation: "swarm-sync",
                  swarm: LOCAL_SWARM_ALIAS,
                },
                () =>
                  raceAbort(
                    synchronize(daemonContext, LOCAL_SWARM_URL, (partial) => {
                      reported = partial;
                    }),
                    effectiveSignal,
                  ),
              );
              const applied = summary ?? reported;
              localSync = {
                ...localSync,
                ...(applied ?? {}),
                lastAttemptAt: attemptAt,
                lastSuccessAt: new Date().toISOString(),
                status: "ok",
                error: null,
              };
            } catch (cause) {
              if (shutdownController.signal.aborted) break;
              signal.throwIfAborted();
              const detail = message(cause);
              emitDiagnostic(
                `[${LOCAL_SWARM_ALIAS}] Swarm sync failed; will retry next interval: ${detail}`,
              );
              localSync = {
                ...localSync,
                ...(reported ?? {}),
                lastAttemptAt: attemptAt,
                status: "error",
                error: redact(detail),
              };
            } finally {
              nextLocalSync = Date.now() + (context.syncInterval ?? 60) * 1000;
              localSync.nextSyncAt = new Date(nextLocalSync).toISOString();
            }
          }
          if (shutdownRequested()) break;
          signal.throwIfAborted();
          if (wakeState.wakeRequested) {
            wakeState.wakeRequested = false;
            continue;
          }
          const sleepController = new AbortController();
          const onWake = () => {
            sleepController.abort();
          };
          wakeSleep = onWake;
          try {
            const nextSyncDelay = synchronize
              ? Math.max(0, nextLocalSync - Date.now())
              : Infinity;
            await delay(Math.min(30_000, nextSyncDelay), undefined, {
              signal: AbortSignal.any([
                effectiveSignal,
                sleepController.signal,
              ]),
            });
          } catch {
            if (shutdownRequested()) break;
            signal.throwIfAborted();
          } finally {
            if (wakeSleep === onWake) wakeSleep = undefined;
            wakeState.wakeRequested = false;
          }
        }
      } finally {
        context.onShutdownController?.(null);
        (
          closeReadiness as
            ((() => Promise<void>) & { beginShutdown?: () => void }) | undefined
        )?.beginShutdown?.();
        try {
          try {
            await daemonMcpServer.close().catch(() => {});
            await daemonService.close();
          } finally {
            try {
              await telemetry.flush();
            } finally {
              try {
                await daemonStore.close();
              } finally {
                if (ownsDaemonState) daemonState.close();
              }
            }
          }
        } finally {
          await closeReadiness?.();
        }
      }
    },
    signal,
    80,
  );
}

export function pointer(
  context: SwarmContext,
  configUrl: string,
): Promise<BoundHead> {
  if (isLocalSwarm(configUrl))
    return Promise.resolve(localSwarmPointer(context));
  return Promise.reject(retiredLegacySwarmError("accessing Swarm HEAD"));
}

export async function writeNamesHead(
  _context: SwarmContext,
  url: string,
  head: BoundHead,
  root: string,
  cid: string,
): Promise<Variable> {
  if (isLocalSwarm(url)) {
    return head.write(root, cid, uniqueId());
  }
  throw retiredLegacySwarmError("writing Swarm HEAD");
}

export async function typedJson(
  store: IpfsStore,
  cid: string,
  type: BundleType,
): Promise<unknown> {
  const { bundle, value } = await bundleJson(store, cid);
  if (bundle.schemaKey !== (await encodeSchema(type)).cid.toString())
    throw new HostError("Expected exact Bundle type CID.");
  return value;
}
function parseArtifact(value: unknown): Artifact {
  const data = object(value, "Artifact");
  if (
    Object.keys(data).some(
      (key) => !["value", "previous", "timestamp"].includes(key),
    ) ||
    typeof data.value !== "string" ||
    typeof data.timestamp !== "string" ||
    !Number.isFinite(Date.parse(data.timestamp)) ||
    (data.previous !== undefined && typeof data.previous !== "string")
  )
    throw new HostError("Invalid Artifact.");
  CID.parse(data.value);
  if (data.previous !== undefined) CID.parse(data.previous);
  return {
    value: data.value,
    timestamp: data.timestamp,
    ...(data.previous !== undefined ? { previous: data.previous } : {}),
  };
}
export async function jsonBundle(
  store: IpfsStore,
  type: BundleType,
  value: unknown,
  operation?: PublicationOperation,
  stageSession?: string,
): Promise<string> {
  const encoded = await encodeBundleCar(
    memoryTree(
      new Map([
        [
          ".bundle.yaml",
          new TextEncoder().encode(
            stringify({
              title: "IPAB Data",
              entry: "entry.json",
              type: ".bundle-type.yaml",
            }),
          ),
        ],
        [".bundle-type.yaml", new TextEncoder().encode(stringify(type))],
        ["entry.json", new TextEncoder().encode(`${JSON.stringify(value)}\n`)],
      ]),
    ),
  );
  try {
    const iterator = await CarBlockIterator.fromIterable(
      streamChunks(encoded.stream),
    );
    const blocks: StagedBlock[] = [];
    for await (const block of iterator) {
      operation?.signal?.throwIfAborted();
      blocks.push({ cid: block.cid, bytes: block.bytes });
    }
    if (operation) {
      try {
        return await operation.owner.importBlocks(
          operation.session,
          blocks,
          encoded.cid,
          operation.signal ? { signal: operation.signal } : {},
        );
      } catch (cause) {
        operation.recoveryRequired = true;
        throw cause;
      }
    }
    if (stageSession && store.supportsRetention) {
      await store.stageBlocks(stageSession, blocks);
      return encoded.cid.toString();
    }
    await putBlocksConcurrent(
      store,
      blocks.map((block) => [block.cid, block.bytes] as const),
    );
    return encoded.cid.toString();
  } finally {
    await encoded.close();
  }
}
async function writeSwarmRootBundle(
  store: IpfsStore,
  configuration: SwarmMeta,
  stageSession?: string,
): Promise<string> {
  const meta = parseSwarmMeta(configuration);
  if (!meta.skillPath) throw new HostError("Swarm root requires skillPath.");
  const value = parseSwarmRootState({
    appPath: meta.appPath,
    bindingPath: meta.bindingPath,
    skillPath: meta.skillPath,
    templatePath: meta.templatePath,
  });
  return jsonBundle(store, swarmRootType, value, undefined, stageSession);
}
async function readSwarmRoot(store: IpfsStore, cid: CID): Promise<Snapshot> {
  const canonical = cid.toV1();
  const rootKey = canonical.toString();
  // Read the root block directly first so non-missing block errors propagate unwrapped.
  const rootBytes = await store.block.get(rootKey);
  const bundle = await openBundle(canonical, {
    shallow: true,
    resolveCid: (key) => {
      const k = key.toV1().toString();
      return k === rootKey
        ? Promise.resolve(rootBytes)
        : store.block.get(key.toString());
    },
  });
  if (!isSwarmRootSchema(bundle.schemaKey))
    throw new HostError(
      "Swarm UnixFS root does not match the exact Swarm root schema.",
    );
  const raw: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      await bytes(await bundle.readFile(bundle.manifest.entry), 1024 * 1024),
    ),
  );
  const value = parseSwarmRootState(raw);
  const paths = resolveSwarmRootPaths(value);
  const meta = parseSwarmMeta(paths);
  return {
    v: 1,
    names: {},
    stateBundle: {
      meta,
      cid: rootKey,
      unixfsRoot: {
        entryFile: bundle.manifest.entry,
        typeFile: bundle.manifest.type,
      },
    },
  };
}
export async function readSnapshot(
  store: IpfsStore,
  root: string,
): Promise<Snapshot> {
  const parsed = CID.parse(root);
  if (parsed.code !== dagPb.code)
    throw new HostError(
      "Unsupported Swarm state format; expected a UnixFS Swarm root.",
    );
  return readSwarmRoot(store, parsed);
}
async function readHeaderSnapshot(store: IpfsStore, root: string) {
  const parsed = CID.parse(root);
  if (parsed.code !== dagPb.code)
    throw new HostError(
      "Unsupported Swarm state format; expected a UnixFS Swarm root.",
    );
  const snapshot = await readSwarmRoot(store, parsed);
  return {
    snapshot,
    stateCid: parsed.toV1().toString(),
  };
}
export interface SwarmHeader {
  head: Variable & { root: string; etag: string };
  snapshot: Snapshot;
  config: Organization;
  source: "cache" | "network";
  verifiedAt: string;
  stateCid: string;
  localSourceReady?: boolean;
}
export function missingContent(cause: unknown): boolean {
  let failure: unknown = cause;
  for (
    let depth = 0;
    depth < 8 && failure instanceof ContentBundleError;
    depth++
  )
    failure = failure.cause;
  return failure instanceof ContentError && failure.code === "missing_block";
}
function unavailableContent(cause: unknown): boolean {
  for (let depth = 0; depth < 8 && cause instanceof ContentBundleError; depth++)
    cause = cause.cause;
  return (
    missingContent(cause) ||
    (cause instanceof ContentError && cause.code === "acquisition_failed") ||
    cause instanceof GatewayReadError ||
    (cause instanceof Error && cause.name === "TimeoutError")
  );
}

function headContentFailure(
  head: Variable & { root: string },
  cause: unknown,
): never {
  if (!unavailableContent(cause)) throw cause;
  let failure = cause;
  for (
    let depth = 0;
    depth < 8 && failure instanceof ContentBundleError;
    depth++
  )
    failure = failure.cause;
  const error = new HostError(
    `${message(failure)} HEAD publication ${head.root}; HEAD value CID ${head.cid}.`,
    1,
    "CONTENT_UNAVAILABLE",
    "acquisition",
  );
  error.cause = cause;
  throw error;
}
export async function sharedSwarmStatus(
  context: SwarmContext,
  configUrl: string,
): Promise<SwarmHeader> {
  if (isLocalSwarm(configUrl)) return readLocalSwarmHeader(context);
  throw retiredLegacySwarmError("reading Swarm status");
}
export async function swarmHeader(
  context: SwarmContext,
  configUrl: string,
  force = context.forceRefresh ?? false,
  mode: SwarmReadMode = "active",
): Promise<SwarmHeader> {
  void force;
  void mode;
  canonicalSwarmUrl(configUrl);
  if (isLocalSwarm(configUrl)) return readLocalSwarmHeader(context);
  throw retiredLegacySwarmError("reading Swarm HEAD");
}
export async function localHeader(
  context: SwarmContext,
  url: string,
): Promise<{ header: SwarmHeader; account: string } | undefined> {
  if (isLocalSwarm(url))
    return { header: await readLocalSwarmHeader(context), account: "local" };
  throw retiredLegacySwarmError("reading Swarm HEAD");
}
export function lazyPrivateSource(
  _context: SwarmContext,
  url: string,
  account: string,
  basis: Organization,
): Promise<void> {
  void account;
  void basis;
  if (isLocalSwarm(url)) return Promise.resolve();
  return Promise.reject(retiredLegacySwarmError("private Kubo networking"));
}

export async function resolveReference(
  context: SwarmContext,
  reference: string,
  swarm: string | undefined,
  local: (reference: string) => string,
  raw = false,
  mode: "active" | "local-first" = "active",
): Promise<{ targetCid: string; cid: string }> {
  const shared = parseNameReference(reference);
  let source: { configUrl: string; header: SwarmHeader } | undefined;
  let targetCid: string;
  if (shared) {
    const selected = shared.swarm
      ? withState(context, (state) => state.resolveSwarm(shared.swarm!))
      : swarm;
    if (!selected)
      throw new HostError(
        "Select a configuration URL/alias using --swarm or swarm use.",
      );
    const warm =
      mode === "local-first" ? await localHeader(context, selected) : undefined;
    let header = warm?.header ?? (await swarmHeader(context, selected));
    const ensureLazyForV7 = async () => {
      if (warm && header === warm.header && !header.localSourceReady) {
        await lazyPrivateSource(context, selected, warm.account, header.config);
        header.localSourceReady = true;
      }
    };
    const target = async (): Promise<string | undefined> => {
      if (shared.name === "") return header.stateCid;
      try {
        return (
          await resolveSnapshotName(context.store, header.snapshot, shared.name)
        )?.toString();
      } catch (cause) {
        if (
          isUnixfsSnapshot(header.snapshot) &&
          missingContent(cause) &&
          warm &&
          header === warm.header &&
          !header.localSourceReady
        ) {
          await ensureLazyForV7();
          return (
            await resolveSnapshotName(
              context.store,
              header.snapshot,
              shared.name,
            )
          )?.toString();
        }
        throw cause;
      }
    };
    let link = await target();
    if (!link && header.source === "cache" && !isLocalSwarm(selected)) {
      header = await swarmHeader(context, selected, true);
      link = await target();
    }
    if (!link)
      throw new HostError(
        `Formal Name "${shared.name}" was not found after refreshing HEAD.`,
      );
    await ensureLazyForV7();
    targetCid = link;
    source = { configUrl: selected, header };
  } else {
    if (swarm && !isLocalSwarm(swarm))
      throw retiredLegacySwarmError("resolving references");
    targetCid = local(reference);
  }
  try {
    const cid = raw ? targetCid : await artifactValue(context.store, targetCid);
    return { targetCid, cid };
  } catch (cause) {
    if (!source) throw cause;
    return headContentFailure(source.header.head, cause);
  }
}
export async function artifactValue(
  store: IpfsStore,
  targetCid: string,
  protect?: (cid: string) => Promise<void>,
  onNextCid?: (cid: string) => Promise<void>,
): Promise<string> {
  let cid = targetCid;
  const visited = new Set<string>();
  for (let depth = 0; ; depth++) {
    if (depth >= 64 || visited.has(cid))
      throw new HostError(
        "Artifact resolution exceeds limits or contains a cycle.",
      );
    visited.add(cid);
    const parsed = CID.parse(cid);
    const shallow = await openBundle(parsed, {
      shallow: true,
      resolveCid: (key) => store.block.get(key.toString()),
    });
    if (isSwarmRootSchema(shallow.schemaKey)) break;
    await protect?.(cid);
    const bundle = await openBundle(parsed, {
      resolveCid: (key) => store.block.get(key.toString()),
    });
    if (bundle.schemaKey !== (await encodeSchema(artifactType)).cid.toString())
      break;
    cid = CID.parse(
      parseArtifact(await typedJson(store, cid, artifactType)).value,
    )
      .toV1()
      .toString();
    await onNextCid?.(cid);
  }
  return cid;
}
async function withStateAsync<T>(
  context: SwarmContext,
  operation: (state: State) => Promise<T>,
): Promise<T> {
  if (context.state) return operation(context.state);
  const state = new State(context.stateDir);
  try {
    return await operation(state);
  } finally {
    state.close();
  }
}
async function currentDependencies(
  store: IpfsStore,
  root: string,
  found = new Set<string>(),
  allowNonBundle = false,
): Promise<Set<string>> {
  if (found.has(root)) return found;
  if (found.size >= 64)
    throw new HostError("Current pin dependency limit exceeded.");
  found.add(root);
  const parsed = CID.parse(root);
  if (parsed.code !== dagPb.code) {
    if (allowNonBundle) return found;
  }
  let shallow: Awaited<ReturnType<typeof openBundle>>;
  try {
    shallow = await openBundle(parsed, {
      shallow: true,
      resolveCid: (cid) => store.block.get(cid.toString()),
    });
  } catch (cause) {
    if (
      allowNonBundle &&
      cause instanceof ContentBundleError &&
      cause.code !== "ABORTED"
    )
      return found;
    throw cause;
  }
  if (isSwarmRootSchema(shallow.schemaKey)) {
    const snapshot = await readSwarmRoot(store, parsed);
    const walked = await walkUnixfsNames(store, parsed, {
      skipRootFiles: swarmRootSkipFiles(snapshot),
    });
    for (const entry of walked.entries)
      await currentDependencies(store, entry.targetCid, found, true);
    return found;
  }
  const bundle = await openBundle(parsed, {
    resolveCid: (cid) => store.block.get(cid.toString()),
  });
  if (bundle.schemaKey === (await encodeSchema(artifactType)).cid.toString()) {
    await currentDependencies(
      store,
      parseArtifact(await typedJson(store, root, artifactType)).value,
      found,
    );
  } else if (bundle.schemaKey === appSchemaCid.toString()) {
    const app = object((await bundleJson(store, root)).value, "App");
    if (app.source) {
      const source = object(app.source, "source");
      if (typeof source.cid !== "string")
        throw new HostError("Invalid App source association.");
      await currentDependencies(store, source.cid, found);
    }
  }
  return found;
}
/**
 * Queries a UnixFS Swarm via the unified Pivot service:
 * - Self-Pivot shortcut: if this node is an active Pivot with a ready local index,
 *   queries local SQLite directly without dialing itself over libp2p.
 * - Otherwise, discovers declared Pivot peers, ranks them using daemon observations,
 *   and queries `GET /v1/search` over Kubo P2P stream `/x/ipab-pivot/1.0.0` with failover.
 * - Never silently falls back to partial local traversal on v7.
 */
export interface SearchNamesOptions {
  prefix?: string;
  kind?: SearchFilterKind;
  schemaCid?: string;
  limit?: number;
  offset?: number;
}
export async function searchNames(
  context: SwarmContext,
  query: string,
  swarms: readonly { cid: string; alias: string | null }[],
  options: SearchNamesOptions = {},
) {
  const validated = validateSearchParams({ q: query, ...options });
  const matches: {
    swarm: string;
    alias: string | null;
    name: string;
    reference: string;
    targetCid: string;
    kind?: SearchEntryKind;
    bundle?: {
      title: string;
      description: string;
      schemaCid: string;
    };
  }[] = [];
  const searched: {
    configUrl: string;
    source: "cache" | "network";
    root: string;
    valueCid: string;
    verifiedAt: string;
    headCid?: string;
    indexedAt?: string;
    offset?: number;
    limit?: number;
    total?: number;
    hasMore?: boolean;
    nextOffset?: number | null;
  }[] = [];
  for (const swarm of swarms) {
    const header =
      (await localHeader(context, swarm.cid))?.header ??
      (await swarmHeader(
        context,
        swarm.cid,
        context.forceRefresh,
        "local-first",
      ));
    if (isUnixfsSnapshot(header.snapshot)) {
      let response: SearchApiResponse;
      if (isLocalSwarm(swarm.cid)) {
        await withStateAsync(context, async (state) => {
          if (
            state.searchIndexState(LOCAL_SWARM_URL)?.headCid !==
            header.head.root
          ) {
            await indexV7UnixfsSwarm(
              state,
              context.store,
              LOCAL_SWARM_URL,
              header.head.root,
              { skipRootFiles: swarmRootSkipFiles(header.snapshot) },
            );
          }
        });
        const localResponse = withState(context, (state) =>
          queryLocalSearchIndex(state, LOCAL_SWARM_URL, validated),
        );
        if (!localResponse)
          throw new HostError("Local Swarm search index is unavailable.");
        response = localResponse;
      } else {
        throw retiredLegacySwarmError("remote search");
      }
      searched.push({
        configUrl: swarm.cid,
        source: header.source,
        root: header.head.root,
        valueCid: header.head.cid,
        verifiedAt: header.verifiedAt,
        headCid: response.headCid,
        indexedAt: response.indexedAt,
        offset: response.offset,
        limit: response.limit,
        total: response.total,
        hasMore: response.hasMore,
        nextOffset: response.nextOffset,
      });
      for (const item of response.matches) {
        matches.push({
          swarm: swarm.cid,
          alias: swarm.alias,
          name: item.path,
          reference: formatNameReference(swarm.cid, item.path),
          targetCid: item.cid,
          kind: item.kind,
          ...(item.bundle ? { bundle: item.bundle } : {}),
        });
      }
    } else {
      throw new HostError(
        "Unsupported Swarm state format; expected a UnixFS Swarm root.",
        1,
        "UNSUPPORTED_SWARM_VERSION",
        "state",
      );
    }
  }
  return { matches, swarms: searched };
}
function assertNamesRegistry(snapshot: Snapshot): void {
  if (Object.keys(snapshot.registrations ?? {}).length)
    throw new HostError(
      "Legacy shared registrations are inactive; per-association argv is unsupported and has not been dropped or migrated. Create a new seeded Swarm and explicitly register intended Apps there. Old Swarm content and history remain readable.",
    );
}
export async function swarmMeta(
  context: SwarmContext,
  header: Pick<SwarmHeader, "snapshot">,
) {
  if (header.snapshot.stateBundle) return header.snapshot.stateBundle.meta;
  const cid = header.snapshot.names.ipab;
  if (!cid)
    throw new HostError(
      'Swarm Meta Name "ipab" is missing. Create a new seeded Swarm and explicitly transfer reviewed paths; legacy Swarms are never automatically upgraded.',
    );
  try {
    const bundle = await openBundle(cid, {
      resolveCid: (key) => context.store.block.get(key.toString()),
    });
    const type =
      bundle.schemaKey === legacySwarmMetaSchema.cid.toString()
        ? legacySwarmMetaType
        : swarmMetaType;
    return parseSwarmMeta(await typedJson(context.store, cid.toString(), type));
  } catch (cause) {
    throw new HostError(
      `Invalid Swarm Meta at Name "ipab": ${message(cause)}. Legacy consumers require a direct typed Meta, not a versioned Artifact. Create a new seeded Swarm and explicitly transfer reviewed paths; no builtin or legacy fallback is used.`,
    );
  }
}
function metaCid(snapshot: Snapshot): string {
  return snapshot.stateBundle?.cid ?? snapshot.names.ipab!.toString();
}
function hasMeta(snapshot: Snapshot): boolean {
  return (
    snapshot.stateBundle !== undefined || Object.hasOwn(snapshot.names, "ipab")
  );
}
export const swarmFsTransport: SwarmFsTransport = {
  pointer,
  writeNamesHead,
  readSnapshot,
  swarmHeader,
  localHeader,
  lazyPrivateSource,
  invalidateSwarmHeader,
  missingContent,
};
const swarmFs = createSwarmFs(swarmFsTransport);

export interface SharedSkill {
  name: string;
  cid: string;
  identity: string;
  description: string;
}

export interface TypeSkillAssociation {
  name: string;
  schemaCid: string;
  cid: string;
  identity: string;
  description: string;
}

export interface SwarmSkillsCatalog {
  skillPath: string;
  global: SharedSkill[];
  types: TypeSkillAssociation[];
}

export interface SetSwarmSkillInput {
  skillCid: string;
  global: boolean;
  types: readonly string[];
  replace: boolean;
}

export interface SetSwarmSkillTargetResult {
  scope: "global" | "type";
  name: string;
  schemaCid?: string;
  cid: string;
  previousCid: string | null;
  changed: boolean;
}

export interface SetSwarmSkillResult {
  swarm: string;
  skillPath: string;
  cid: string;
  identity: string;
  description: string;
  headCid: string;
  previousHeadCid: string;
  rootCid: string;
  previousRootCid: string;
  changed: boolean;
  targets: SetSwarmSkillTargetResult[];
}

export interface RemoveSwarmSkillInput {
  globalName?: string;
  types: readonly string[];
}

export interface RemoveSwarmSkillTargetResult {
  scope: "global" | "type";
  name: string;
  schemaCid?: string;
  removedCid: string;
}

export interface RemoveSwarmSkillResult {
  swarm: string;
  skillPath: string;
  headCid: string;
  previousHeadCid: string;
  rootCid: string;
  previousRootCid: string;
  changed: boolean;
  removed: RemoveSwarmSkillTargetResult[];
}

function missingSkillPathError(snapshot: Snapshot): HostError {
  return new HostError(
    snapshot.stateBundle
      ? "This Swarm uses the earlier exact State Bundle type without skillPath. There is no in-place root-configuration migration command. Create a new seeded Swarm and explicitly republish reviewed Names. Publishing a user Name ipab never overrides root configuration; upgrades never rewrite it."
      : "This Swarm uses the legacy exact Meta type without skillPath. Publish now creates an Artifact and cannot migrate direct Meta; create a new seeded Swarm and explicitly transfer reviewed paths. Existing Meta is never overwritten automatically.",
  );
}

function canonicalTypeSkillLeaf(name: string, leaf: string): string {
  try {
    if (exactCid(leaf, true) === leaf) return leaf;
  } catch {
    // Fall through to typed error below.
  }
  throw new HostError(
    `Type Skill Name "${name}" must use a canonical schema CID.`,
  );
}

async function inspectDirectTypeSkill(
  store: IpfsStore,
  name: string,
  targetCid: string,
) {
  let bundle: Awaited<ReturnType<typeof openBundle>>;
  try {
    bundle = await openBundle(CID.parse(targetCid), {
      resolveCid: (key) => store.block.get(key.toString()),
    });
  } catch (cause) {
    if (cause instanceof HostError) throw cause;
    throw new HostError(
      `Type Skill Name "${name}" must directly reference an exact Skill type Bundle, not an Artifact or another content type.`,
    );
  }
  if (bundle.schemaKey !== skillSchema.cid.toString())
    throw new HostError(
      `Type Skill Name "${name}" must directly reference an exact Skill type Bundle, not an Artifact or another content type.`,
    );
  return inspectSkillBundle(bundle);
}

export async function swarmSkills(
  context: SwarmContext,
  configUrl: string,
  requested: readonly string[],
  owner: string,
): Promise<SharedSkill[]> {
  let ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: "active",
    preferLocalCache: true,
    shouldRefresh: (current) => !hasMeta(current.snapshot),
  });
  const roots = new Set<string>();
  const protect = async (cid: string) => {
    roots.add(cid);
    const values = [...roots];
    await context.store.retain(owner, values);
    await context.store.confirmRetained(owner, values);
  };
  for (let attempt = 0; ; attempt++) {
    if (hasMeta(ctx.snapshot)) {
      if (ctx.isUnixfs) {
        if (context.store.supportsRetention) {
          const rootId = metaCid(ctx.snapshot);
          await context.store.retainDirect(owner, [rootId]);
          await context.store.confirmDirectRetained(owner, [rootId]);
        }
      } else {
        await protect(metaCid(ctx.snapshot));
      }
    }
    const meta = await swarmMeta(context, ctx.header);
    if (!meta.skillPath) throw missingSkillPathError(ctx.snapshot);
    const globalDir = `${meta.skillPath}/global`;
    const prefix = `${globalDir}/`;
    const entries = await listSubtreeNames(
      context.store,
      ctx.snapshot,
      globalDir,
      false,
    );
    for (const { cid: target } of entries) roots.add(target.toString());
    await context.store.registerOwnerAsync(owner, [...roots]);
    const result: SharedSkill[] = [];
    const identities = new Set<string>();
    for (const { name, cid: target } of entries) {
      if (name.slice(prefix.length).includes("/"))
        throw new HostError(
          `Skill Name "${name}" must be flat under ${globalDir}.`,
        );
      const cid = await artifactValue(
        context.store,
        target.toString(),
        protect,
      );
      const bundle = await openBundle(CID.parse(cid), {
        resolveCid: (key) => context.store.block.get(key.toString()),
      });
      if (bundle.schemaKey !== skillSchema.cid.toString())
        throw new HostError(
          `Name "${name}" is not an exact Skill type Bundle.`,
        );
      const metadata = await inspectSkillBundle(bundle);
      if (identities.has(metadata.name))
        throw new HostError(
          `Duplicate Skill installation name "${metadata.name}" in this Swarm.`,
        );
      identities.add(metadata.name);
      result.push({
        name,
        cid,
        identity: metadata.name,
        description: metadata.description,
      });
    }
    const missing = requested.filter(
      (reference) =>
        !result.some(
          (skill) => skill.name === reference || skill.identity === reference,
        ),
    );
    if (missing.length && !attempt && ctx.source === "cache" && !ctx.isLocal) {
      ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
        mode: "active",
        forceRefresh: true,
      });
      continue;
    }
    if (missing.length)
      throw new HostError(
        `Skill identities or shared Names not found under ${globalDir}: ${missing.join(", ")}.`,
      );
    return result;
  }
}

export async function swarmTypeSkills(
  context: SwarmContext,
  configUrl: string,
  options: {
    owner?: string;
    mode?: SwarmReadMode;
    forceRefresh?: boolean;
  } = {},
): Promise<TypeSkillAssociation[]> {
  const ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: options.mode ?? "local-first",
    ...(options.forceRefresh !== undefined
      ? { forceRefresh: options.forceRefresh }
      : {}),
    shouldRefresh: (current) => !hasMeta(current.snapshot),
  });
  const roots = new Set<string>();
  if (options.owner && hasMeta(ctx.snapshot)) {
    const rootId = metaCid(ctx.snapshot);
    if (ctx.isUnixfs) {
      if (context.store.supportsRetention) {
        await context.store.retainDirect(options.owner, [rootId]);
        await context.store.confirmDirectRetained(options.owner, [rootId]);
      }
    } else {
      roots.add(rootId);
      await context.store.retain(options.owner, [...roots]);
      await context.store.confirmRetained(options.owner, [...roots]);
    }
  }
  const meta = await swarmMeta(context, ctx.header);
  if (!meta.skillPath) throw missingSkillPathError(ctx.snapshot);
  const typesDir = `${meta.skillPath}/types`;
  const prefix = `${typesDir}/`;
  const entries = await listSubtreeNames(
    context.store,
    ctx.snapshot,
    typesDir,
    false,
  );
  if (options.owner) {
    for (const { cid: target } of entries) roots.add(target.toString());
    await context.store.registerOwnerAsync(options.owner, [...roots]);
  }
  const result: TypeSkillAssociation[] = [];
  for (const { name, cid: target } of entries) {
    if (name.slice(prefix.length).includes("/"))
      throw new HostError(
        `Type Skill Name "${name}" must be flat under ${typesDir}.`,
      );
    const leaf = name.slice(prefix.length);
    const schemaCid = canonicalTypeSkillLeaf(name, leaf);
    const targetCid = target.toString();
    const metadata = await inspectDirectTypeSkill(
      context.store,
      name,
      targetCid,
    );
    result.push({
      name,
      schemaCid,
      cid: targetCid,
      identity: metadata.name,
      description: metadata.description,
    });
  }
  return result.sort((left, right) =>
    left.schemaCid.localeCompare(right.schemaCid),
  );
}

export async function swarmTypeSkill(
  context: SwarmContext,
  configUrl: string,
  schemaCid: string,
  options: {
    mode?: SwarmReadMode;
    forceRefresh?: boolean;
  } = {},
): Promise<TypeSkillAssociation | undefined> {
  const canonicalSchema = exactCid(schemaCid, true);
  let cachedHeader: SwarmHeader | undefined;
  let cachedName: string | undefined;
  let cachedTarget: CID | undefined;
  const ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: options.mode ?? "local-first",
    ...(options.forceRefresh !== undefined
      ? { forceRefresh: options.forceRefresh }
      : {}),
    shouldRefresh: async (current) => {
      if (!hasMeta(current.snapshot)) return true;
      await current.ensureLocalSource();
      const meta = await swarmMeta(context, current.header);
      if (!meta.skillPath) return false;
      const name = formalName(`${meta.skillPath}/types/${canonicalSchema}`);
      const target = await resolveSnapshotName(
        context.store,
        current.snapshot,
        name,
      );
      cachedHeader = current.header;
      cachedName = name;
      cachedTarget = target;
      return !target;
    },
  });
  let name: string;
  let target: CID | undefined;
  if (ctx.header === cachedHeader && cachedName !== undefined) {
    name = cachedName;
    target = cachedTarget;
  } else {
    const meta = await swarmMeta(context, ctx.header);
    if (!meta.skillPath) throw missingSkillPathError(ctx.snapshot);
    name = formalName(`${meta.skillPath}/types/${canonicalSchema}`);
    try {
      target = await resolveSnapshotName(context.store, ctx.snapshot, name);
    } catch (cause) {
      if (!missingContent(cause)) throw cause;
      await ctx.ensureLocalSource();
      target = await resolveSnapshotName(context.store, ctx.snapshot, name);
    }
  }
  if (!target) return undefined;
  const targetCid = target.toString();
  const metadata = await inspectDirectTypeSkill(context.store, name, targetCid);
  return {
    name,
    schemaCid: canonicalSchema,
    cid: targetCid,
    identity: metadata.name,
    description: metadata.description,
  };
}

export async function setSwarmSkill(
  context: SwarmContext,
  configUrl: string,
  input: SetSwarmSkillInput,
): Promise<SetSwarmSkillResult> {
  if (!input.global && input.types.length === 0)
    syntax("skills set requires --global and/or at least one --type SCHEMA.");
  const skillCid = exactCid(input.skillCid);
  const canonicalTypes = [
    ...new Set(input.types.map((schema) => exactCid(schema, true))),
  ].sort((left, right) => left.localeCompare(right));
  let bundle: Awaited<ReturnType<typeof openBundle>>;
  try {
    bundle = await openBundle(CID.parse(skillCid), {
      resolveCid: (key) => context.store.block.get(key.toString()),
    });
  } catch (cause) {
    if (cause instanceof HostError) throw cause;
    throw new HostError(
      `Skill target ${skillCid} must directly reference an exact Skill type Bundle, not an Artifact or another content type.`,
    );
  }
  if (bundle.schemaKey !== skillSchema.cid.toString())
    throw new HostError(
      `Skill target ${skillCid} must directly reference an exact Skill type Bundle, not an Artifact or another content type.`,
    );
  const metadata = await inspectSkillBundle(bundle);
  let expectedSkillPath: string | undefined;
  const committed = await swarmFs.commitSwarmPaths(context, configUrl, {
    refreshAfterCommit: true,
    maxAttempts: 8,
    plan: async (planCtx) => {
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      if (!meta.skillPath) throw missingSkillPathError(planCtx.snapshot);
      if (
        expectedSkillPath !== undefined &&
        meta.skillPath !== expectedSkillPath
      )
        throw pathConflictError(
          "Swarm skillPath changed concurrently; retry ipab skills set.",
          {
            path: meta.skillPath,
            expectedCid: null,
            actualCid: null,
            oursCid: skillCid,
            headCid: planCtx.head.cid,
          },
        );
      expectedSkillPath = meta.skillPath;
      const plannedTargets: Array<{
        scope: "global" | "type";
        name: string;
        schemaCid?: string;
      }> = [];
      if (input.global) {
        const path = formalName(`${meta.skillPath}/global/${metadata.name}`);
        assertWritableSwarmFsPath(planCtx.snapshot, normalizeSwarmFsPath(path));
        plannedTargets.push({ scope: "global", name: path });
      }
      for (const schemaCid of canonicalTypes) {
        const path = formalName(`${meta.skillPath}/types/${schemaCid}`);
        assertWritableSwarmFsPath(planCtx.snapshot, normalizeSwarmFsPath(path));
        plannedTargets.push({ scope: "type", schemaCid, name: path });
      }
      const resolvedTargets = await Promise.all(
        plannedTargets.map(async (target) => ({
          ...target,
          existing: (await planCtx.resolve(target.name))?.toString() ?? null,
        })),
      );
      const conflicts = resolvedTargets.filter(
        (target) => target.existing !== null && target.existing !== skillCid,
      );
      if (conflicts.length > 0 && !input.replace) {
        const first = conflicts[0]!;
        throw pathConflictError(
          `Skill target(s) already point to a different CID (${conflicts.map((target) => target.name).join(", ")}); use --replace to overwrite.`,
          {
            path: first.name,
            expectedCid: null,
            actualCid: first.existing,
            oursCid: skillCid,
            headCid: planCtx.head.cid,
            conflicts: conflicts.map((target) => ({
              path: target.name,
              expectedCid: null,
              actualCid: target.existing,
              baseCid: null,
              oursCid: skillCid,
              theirsCid: target.existing,
            })),
          },
        );
      }
      const pending = resolvedTargets.filter(
        (target) => target.existing !== skillCid,
      );
      const targets: SetSwarmSkillTargetResult[] = resolvedTargets.map(
        (target) => ({
          scope: target.scope,
          name: target.name,
          ...(target.schemaCid ? { schemaCid: target.schemaCid } : {}),
          cid: skillCid,
          previousCid: target.existing,
          changed: target.existing !== skillCid,
        }),
      );
      if (pending.length === 0)
        return {
          kind: "noop" as const,
          result: { skillPath: meta.skillPath, targets },
        };
      const operations: UnixfsMutation[] = pending.map((target) => ({
        op: "set" as const,
        path: target.name,
        targetCid: CID.parse(skillCid),
      }));
      return {
        kind: "commit" as const,
        operations,
        recursiveRoots: [skillCid],
        retainedRecursive: [skillCid],
        result: { skillPath: meta.skillPath, targets },
      };
    },
    messages: {
      unconfirmed: (cause) =>
        `Skill association unconfirmed: ${message(cause)}. Inspect HEAD before retry.`,
      pinStale: (cause) =>
        `Skill association committed, but HEAD/subscription refresh failed: ${message(cause)}.`,
      headBusy: () => "HEAD is busy; retry ipab skills set.",
    },
  });
  return {
    swarm: committed.swarm,
    skillPath: committed.result.skillPath,
    cid: skillCid,
    identity: metadata.name,
    description: metadata.description,
    headCid: committed.headCid,
    previousHeadCid: committed.previousHeadCid,
    rootCid: committed.rootCid,
    previousRootCid: committed.previousRootCid,
    changed: committed.changed,
    targets: committed.result.targets,
  };
}

export async function removeSwarmSkill(
  context: SwarmContext,
  configUrl: string,
  input: RemoveSwarmSkillInput,
): Promise<RemoveSwarmSkillResult> {
  if (input.globalName === undefined && input.types.length === 0)
    syntax(
      "skills remove requires --global NAME and/or at least one --type SCHEMA.",
    );
  if (
    input.globalName !== undefined &&
    (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(input.globalName) ||
      input.globalName.length > 64)
  )
    syntax(
      `Invalid global Skill name "${input.globalName}". Expected lowercase kebab-case (1..64 characters).`,
    );
  const canonicalTypes = [
    ...new Set(input.types.map((schema) => exactCid(schema, true))),
  ].sort((left, right) => left.localeCompare(right));
  let expectedSkillPath: string | undefined;
  const committed = await swarmFs.commitSwarmPaths(context, configUrl, {
    refreshAfterCommit: true,
    maxAttempts: 8,
    plan: async (planCtx) => {
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      if (!meta.skillPath) throw missingSkillPathError(planCtx.snapshot);
      if (
        expectedSkillPath !== undefined &&
        meta.skillPath !== expectedSkillPath
      )
        throw pathConflictError(
          "Swarm skillPath changed concurrently; retry ipab skills remove.",
          {
            path: meta.skillPath,
            expectedCid: null,
            actualCid: null,
            oursCid: null,
            headCid: planCtx.head.cid,
          },
        );
      expectedSkillPath = meta.skillPath;
      const plannedTargets: Array<{
        scope: "global" | "type";
        name: string;
        schemaCid?: string;
      }> = [];
      if (input.globalName !== undefined) {
        const path = formalName(`${meta.skillPath}/global/${input.globalName}`);
        assertWritableSwarmFsPath(planCtx.snapshot, normalizeSwarmFsPath(path));
        plannedTargets.push({ scope: "global", name: path });
      }
      for (const schemaCid of canonicalTypes) {
        const path = formalName(`${meta.skillPath}/types/${schemaCid}`);
        assertWritableSwarmFsPath(planCtx.snapshot, normalizeSwarmFsPath(path));
        plannedTargets.push({ scope: "type", schemaCid, name: path });
      }
      const resolvedTargets = await Promise.all(
        plannedTargets.map(async (target) => ({
          ...target,
          existing: (await planCtx.resolve(target.name))?.toString() ?? null,
        })),
      );
      const missing = resolvedTargets.filter(
        (target) => target.existing === null,
      );
      if (missing.length > 0)
        throw new HostError(
          `Skill target(s) not found: ${missing.map((target) => target.name).join(", ")}.`,
          1,
          "SKILL_NOT_FOUND",
          "state",
        );
      const operations: UnixfsMutation[] = resolvedTargets.map((target) => ({
        op: "delete" as const,
        path: target.name,
      }));
      const removed: RemoveSwarmSkillTargetResult[] = resolvedTargets.map(
        (target) => ({
          scope: target.scope,
          name: target.name,
          ...(target.schemaCid ? { schemaCid: target.schemaCid } : {}),
          removedCid: target.existing!,
        }),
      );
      return {
        kind: "commit" as const,
        operations,
        recursiveRoots: [],
        retainedRecursive: [],
        result: { skillPath: meta.skillPath, removed },
      };
    },
    messages: {
      unconfirmed: (cause) =>
        `Skill removal unconfirmed: ${message(cause)}. Inspect HEAD before retry.`,
      pinStale: (cause) =>
        `Skill removal committed, but HEAD/subscription refresh failed: ${message(cause)}. No content was deleted.`,
      headBusy: () => "HEAD is busy; retry ipab skills remove.",
    },
  });
  return {
    swarm: committed.swarm,
    skillPath: committed.result.skillPath,
    headCid: committed.headCid,
    previousHeadCid: committed.previousHeadCid,
    rootCid: committed.rootCid,
    previousRootCid: committed.previousRootCid,
    changed: committed.changed,
    removed: committed.result.removed,
  };
}
export async function resolveTemplateSelector(
  context: SwarmContext,
  selector: string,
  configUrl: string,
): Promise<string> {
  const normalizedSelector = formalName(selector);
  const resolveTemplateName = (templatePath: string) => {
    const prefix = `${templatePath}/`;
    return normalizedSelector.startsWith(prefix)
      ? normalizedSelector
      : formalName(`${prefix}${normalizedSelector}`);
  };
  let cachedHeader: SwarmHeader | undefined;
  let cachedName: string | undefined;
  let cachedTarget: CID | undefined;
  const ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: "active",
    preferLocalCache: true,
    shouldRefresh: async (current) => {
      if (!hasMeta(current.snapshot)) return true;
      await current.ensureLocalSource();
      const meta = await swarmMeta(context, current.header);
      const name = resolveTemplateName(meta.templatePath);
      const target = await resolveSnapshotName(
        context.store,
        current.snapshot,
        name,
      );
      cachedHeader = current.header;
      cachedName = name;
      cachedTarget = target;
      return !target;
    },
  });
  let name: string;
  let target: CID | undefined;
  if (ctx.header === cachedHeader) {
    name = cachedName!;
    target = cachedTarget;
  } else {
    const meta = await swarmMeta(context, ctx.header);
    name = resolveTemplateName(meta.templatePath);
    target = await resolveSnapshotName(context.store, ctx.snapshot, name);
  }
  if (target) return artifactValue(context.store, target.toString());
  throw new HostError(
    `Template Name "${name}" was not found after refreshing HEAD.`,
  );
}
async function templateEntry(
  context: SwarmContext,
  configUrl: string,
  header: Pick<SwarmHeader, "snapshot">,
  selector: string,
) {
  const meta = await swarmMeta(context, header);
  const name = formalName(`${meta.templatePath}/${templateName(selector)}`);
  const target = await resolveSnapshotName(
    context.store,
    header.snapshot,
    name,
  );
  if (!target)
    throw new HostError(
      `Template Name "${name}" was not found after refreshing HEAD.`,
    );
  const targetCid = target.toString();
  return {
    swarm: configUrl,
    templatePath: meta.templatePath,
    metaCid: metaCid(header.snapshot),
    name,
    selector,
    reference: formatNameReference(configUrl, name),
    targetCid,
    ...(await inspectTemplate(
      context.store,
      await artifactValue(context.store, targetCid),
    )),
  };
}
interface DaemonSyncCacheEntry {
  headCid: string;
  rootsKey: string;
  directRootsKey: string;
}

const daemonSyncCache = new WeakMap<
  IpfsStore,
  Map<string, DaemonSyncCacheEntry>
>();

async function retainDaemonRoots(
  store: IpfsStore,
  owner: string,
  roots: readonly string[],
  directRoots: readonly string[] = [],
  headCid?: string,
  signal?: AbortSignal,
): Promise<void> {
  const unique = [...new Set(roots)].sort();
  const uniqueDirect = [...new Set(directRoots)].sort();
  const options: [] | [{ signal: AbortSignal }] = signal ? [{ signal }] : [];
  if (!store.supportsRetention) {
    for (const root of unique) await store.prepare(root, ...options);
    return;
  }
  const rootsKey = JSON.stringify(unique);
  const directRootsKey = JSON.stringify(uniqueDirect);
  if (headCid) {
    const cached = daemonSyncCache.get(store)?.get(owner);
    if (
      cached &&
      cached.headCid === headCid &&
      cached.rootsKey === rootsKey &&
      cached.directRootsKey === directRootsKey
    ) {
      const currentPins = new Set(store.pins());
      const currentDirectPins = new Set(store.directPins());
      if (
        unique.every((cid) =>
          currentPins.has(CID.parse(cid).toV1().toString()),
        ) &&
        uniqueDirect.every((cid) =>
          currentDirectPins.has(CID.parse(cid).toV1().toString()),
        )
      ) {
        return;
      }
    }
  }
  if (unique.length) {
    await store.retain(owner, unique, ...options);
    await store.confirmRetained(owner, unique, ...options);
  }
  if (uniqueDirect.length) {
    await store.retainDirect(owner, uniqueDirect, ...options);
    await store.confirmDirectRetained(owner, uniqueDirect, ...options);
  }
  await store.recoverOwner(owner, unique, ...options);
  await store.reconcile(owner, unique, ...options);
  await store.reconcileDirect(owner, uniqueDirect, ...options);
  if (headCid) {
    let storeCache = daemonSyncCache.get(store);
    if (!storeCache) {
      storeCache = new Map();
      daemonSyncCache.set(store, storeCache);
    }
    storeCache.set(owner, { headCid, rootsKey, directRootsKey });
  }
}
export async function syncSwarmTypeSkills(
  context: SwarmContext,
  configUrl: string,
  header: SwarmHeader,
): Promise<number> {
  if (!hasMeta(header.snapshot)) return 0;
  const meta = await swarmMeta(context, header);
  if (!meta.skillPath) return 0;
  const typesDir = `${meta.skillPath}/types`;
  const prefix = `${typesDir}/`;
  const entries = await listSubtreeNames(
    context.store,
    header.snapshot,
    typesDir,
    false,
  );
  const roots: string[] = [];
  for (const { name, cid: target } of entries) {
    if (name.slice(prefix.length).includes("/"))
      throw new HostError(
        `Type Skill Name "${name}" must be flat under ${typesDir}.`,
      );
    const leaf = name.slice(prefix.length);
    canonicalTypeSkillLeaf(name, leaf);
    const targetCid = target.toString();
    await inspectDirectTypeSkill(context.store, name, targetCid);
    roots.push(targetCid);
  }
  const owner = `daemon-type-skills:${createHash("sha256").update(configUrl).digest("hex")}`;
  const directRoots: string[] = [];
  if (roots.length) {
    if (isUnixfsSnapshot(header.snapshot)) {
      directRoots.push(metaCid(header.snapshot));
    } else {
      roots.unshift(metaCid(header.snapshot));
    }
  }
  await retainDaemonRoots(
    context.store,
    owner,
    roots,
    directRoots,
    header.head.root,
  );
  return entries.length;
}
export async function syncSwarmTemplates(
  context: SwarmContext,
  configUrl: string,
  header: SwarmHeader,
): Promise<number> {
  if (!hasMeta(header.snapshot)) return 0;
  const meta = await swarmMeta(context, header);
  const entries = await listSubtreeNames(
    context.store,
    header.snapshot,
    meta.templatePath,
    false,
  );
  const roots: string[] = [];
  for (const { cid: target } of entries) {
    const targetCid = target.toString();
    const templateCid = await artifactValue(context.store, targetCid);
    await inspectTemplate(context.store, templateCid);
    roots.push(targetCid, templateCid);
  }
  const owner = `daemon-templates:${createHash("sha256").update(configUrl).digest("hex")}`;
  const directRoots: string[] = [];
  if (roots.length) {
    if (isUnixfsSnapshot(header.snapshot)) {
      directRoots.push(metaCid(header.snapshot));
    } else {
      roots.unshift(metaCid(header.snapshot));
    }
  }
  await retainDaemonRoots(
    context.store,
    owner,
    roots,
    directRoots,
    header.head.root,
  );
  return entries.length;
}
export async function syncSwarmRegistry(
  context: SwarmContext,
  configUrl: string,
  header: SwarmHeader,
): Promise<number> {
  if (!hasMeta(header.snapshot)) return 0;
  const associations = await registryAssociations(context, header);
  const roots: string[] = [];
  for (const association of associations) {
    const app = await openBundle(CID.parse(association.appCid), {
      resolveCid: (cid) => context.store.block.get(cid.toString()),
    });
    if (app.schemaKey !== appSchemaCid.toString())
      throw new HostError(
        "Registry Names must directly reference an App Bundle CID, not an Artifact or another content type.",
      );
    roots.push(association.appCid);
  }
  const owner = `daemon-registry:${createHash("sha256").update(configUrl).digest("hex")}`;
  const directRoots: string[] = [];
  if (roots.length) {
    if (isUnixfsSnapshot(header.snapshot)) {
      directRoots.push(metaCid(header.snapshot));
    } else {
      roots.unshift(metaCid(header.snapshot));
    }
  }
  await retainDaemonRoots(
    context.store,
    owner,
    roots,
    directRoots,
    header.head.root,
  );
  return associations.length;
}
export async function swarmTemplates(
  context: SwarmContext,
  configUrl: string,
  selector?: string,
) {
  if (selector !== undefined) templateName(selector);
  const ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: "local-first",
    preferLocalCache: true,
    shouldRefresh: async (current) => {
      if (!hasMeta(current.snapshot)) return true;
      if (selector === undefined) return false;
      await current.ensureLocalSource();
      const meta = await swarmMeta(context, current.header);
      const name = formalName(`${meta.templatePath}/${selector}`);
      return !(await resolveSnapshotName(
        context.store,
        current.snapshot,
        name,
      ));
    },
  });
  const meta = await swarmMeta(context, ctx.header);
  const selectors =
    selector === undefined
      ? (
          await listSubtreeNames(
            context.store,
            ctx.snapshot,
            meta.templatePath,
            false,
          )
        ).map((entry) => entry.name.slice(meta.templatePath.length + 1))
      : [selector];
  const items = [];
  for (const item of selectors)
    items.push(await templateEntry(context, configUrl, ctx.header, item));
  return items;
}
export async function setSwarmTemplate(
  context: SwarmContext,
  configUrl: string,
  selector: string,
  source: string,
  expect?: string,
) {
  templateName(selector);
  await swarmFsTransport.pointer(context, configUrl);
  return withPublicationOperation(context, async (operation) => {
    const content = await templatePublicationSource(
      source,
      context.store,
      operation,
    );
    const details = await inspectTemplate(context.store, content);
    let location:
      { name: string; templatePath: string; metaCid: string } | undefined;
    const targetCid = await publishContent(
      context,
      content,
      {
        swarm: configUrl,
        name: selector,
        operation,
        ...(expect === undefined ? {} : { expect }),
      },
      async (current) => {
        const meta = await swarmMeta(context, { snapshot: current });
        const name = formalName(`${meta.templatePath}/${selector}`);
        location = {
          name,
          templatePath: meta.templatePath,
          metaCid: metaCid(current),
        };
        return name;
      },
    );
    return {
      swarm: configUrl,
      ...location!,
      selector,
      reference: formatNameReference(configUrl, location!.name),
      targetCid,
      ...details,
    };
  });
}
export async function removeSwarmTemplate(
  context: SwarmContext,
  configUrl: string,
  selector: string,
  expect: string,
) {
  templateName(selector);
  const expected = exactCid(expect);
  let basis: string | undefined;
  const committed = await swarmFs.commitSwarmPaths(context, configUrl, {
    refreshAfterCommit: true,
    plan: async (planCtx) => {
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      const name = formalName(`${meta.templatePath}/${selector}`);
      if (basis !== undefined && basis !== name)
        throw pathConflictError(
          "Template Meta path changed during removal; inspect and retry.",
          {
            path: name,
            expectedCid: expected,
            actualCid: null,
            oursCid: null,
            headCid: planCtx.head.cid,
          },
        );
      basis = name;
      const old = (await planCtx.resolve(name))?.toString();
      if (!old)
        throw new HostError(
          `Template Name "${name}" is missing; nothing was removed.`,
        );
      if (old !== expected)
        throw pathConflictError(
          `Edit conflict for ${name}; --expect must match the exact old Name target CID.`,
          {
            path: name,
            expectedCid: expected,
            actualCid: old,
            oursCid: null,
            headCid: planCtx.head.cid,
          },
        );
      return {
        kind: "commit",
        operations: [{ op: "delete", path: name }],
        recursiveRoots: [],
        retainedRecursive: [],
        result: {
          swarm: configUrl,
          templatePath: meta.templatePath,
          metaCid: metaCid(planCtx.snapshot),
          selector,
          name,
          reference: formatNameReference(configUrl, name),
          targetCid: old,
        },
      };
    },
    messages: {
      unconfirmed: (cause) =>
        `Template removal unconfirmed: ${message(cause)}. Inspect HEAD before retry.`,
      pinStale: (cause) =>
        `Template removal committed, but HEAD/subscription refresh failed: ${message(cause)}. No content was deleted.`,
      headBusy: () => "HEAD is busy; retry the template removal.",
    },
  });
  return committed.result;
}
async function registryAssociations(
  context: SwarmContext,
  header: SwarmHeader,
): Promise<Association[]> {
  assertNamesRegistry(header.snapshot);
  const meta = await swarmMeta(context, header);
  const prefix = `${meta.bindingPath}/`;
  const entries = await listSubtreeNames(
    context.store,
    header.snapshot,
    meta.bindingPath,
    true,
  );
  const result: Association[] = [];
  for (const { name, cid } of entries) {
    if (!name.startsWith(prefix)) continue;
    const schemaCid = name.slice(prefix.length);
    if (exactCid(schemaCid, true) !== schemaCid)
      throw new HostError(
        `Registry Name "${name}" must end in an exact canonical type CID.`,
      );
    result.push(createAssociation(schemaCid, cid.toString(), ["%"]));
  }
  return result.sort((left, right) =>
    left.schemaCid.localeCompare(right.schemaCid),
  );
}
export async function swarmRegistrations(
  context: SwarmContext,
  configUrl: string,
): Promise<Association[]> {
  const ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: "active",
    shouldRefresh: (current) => !hasMeta(current.snapshot),
  });
  return registryAssociations(context, ctx.header);
}
export async function swarmAssociation(
  context: SwarmContext,
  configUrl: string,
  schemaCid: string,
  mode: "active" | "local-first" = "active",
): Promise<Association | undefined> {
  const findAssociation = async (
    current: SwarmHeader,
  ): Promise<Association | undefined> => {
    if (isUnixfsSnapshot(current.snapshot)) {
      const meta = await swarmMeta(context, current);
      const cid = await resolveSnapshotName(
        context.store,
        current.snapshot,
        formalName(`${meta.bindingPath}/${schemaCid}`),
      );
      return cid
        ? createAssociation(schemaCid, cid.toString(), ["%"])
        : undefined;
    }
    return (await registryAssociations(context, current)).find(
      (item) => item.schemaCid === schemaCid,
    );
  };
  let cachedHeader: SwarmHeader | undefined;
  let cachedResult: Association | undefined;
  const ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: "active",
    preferLocalCache: mode === "local-first",
    shouldRefresh: async (current) => {
      if (!hasMeta(current.snapshot)) return true;
      await current.ensureLocalSource();
      cachedHeader = current.header;
      cachedResult = await findAssociation(current.header);
      return !cachedResult;
    },
  });
  return ctx.header === cachedHeader
    ? cachedResult
    : findAssociation(ctx.header);
}

const APP_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

function tryParseCidV1(raw: string): CID | null {
  try {
    const parsed = CID.parse(raw);
    return parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export function validateAppName(raw: string): string {
  if (
    typeof raw !== "string" ||
    !APP_NAME_PATTERN.test(raw) ||
    raw.includes("..") ||
    tryParseCidV1(raw) !== null
  ) {
    throw new HostError(
      `Invalid App name "${raw}". Use 1..64 lowercase ASCII letters, digits, ".", "_", or "-" starting and ending with an alphanumeric character (not a CID or URI).`,
      2,
      "VALIDATION_ERROR",
      "validation",
    );
  }
  return raw;
}

export async function validateAppBundle(
  store: IpfsStore,
  appCid: string,
  signal?: AbortSignal,
): Promise<string> {
  let canonical: string;
  try {
    canonical = exactCid(appCid);
  } catch (cause) {
    const error = new HostError(
      "App entries must directly reference a validated node-app.v1 App Bundle CID.",
      2,
      "INVALID_APP_BUNDLE",
      "validation",
    );
    error.cause = cause;
    throw error;
  }
  try {
    const bundle = await openBundle(CID.parse(canonical), {
      resolveCid: (cid, req) =>
        store.block.get(
          cid.toString(),
          req.signal ? { signal: req.signal } : undefined,
        ),
      ...(signal ? { signal } : {}),
    });
    if (
      bundle.schemaKey !== appSchemaCid.toString() ||
      bundle.validation.status !== "validated"
    ) {
      throw new HostError(
        "App entries must directly reference a validated node-app.v1 App Bundle CID.",
        2,
        "INVALID_APP_BUNDLE",
        "validation",
      );
    }
    const rawEntry: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await bytes(
          await bundle.readFile(
            bundle.manifest.entry,
            signal ? { signal } : {},
          ),
          1024 * 1024,
        ),
      ),
    );
    appDescription(rawEntry);
    return canonical;
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "INVALID_APP_BUNDLE") {
      throw cause;
    }
    const error = new HostError(
      "App entries must directly reference a validated node-app.v1 App Bundle CID.",
      2,
      "INVALID_APP_BUNDLE",
      "validation",
    );
    error.cause = cause;
    throw error;
  }
}

export interface SwarmAppEntry {
  readonly name: string;
  readonly path: string;
  readonly cid: string;
}

export async function swarmApps(
  context: SwarmContext,
  configUrl: string,
): Promise<SwarmAppEntry[]> {
  const ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: "active",
    shouldRefresh: (current) => !hasMeta(current.snapshot),
  });
  const meta = await swarmMeta(context, ctx.header);
  const prefix = `${meta.appPath}/`;
  const entries = await listSubtreeNames(
    context.store,
    ctx.header.snapshot,
    meta.appPath,
    true,
  );
  const result: SwarmAppEntry[] = [];
  for (const { name: fullName, cid } of entries) {
    if (!fullName.startsWith(prefix)) continue;
    const shortName = fullName.slice(prefix.length);
    try {
      validateAppName(shortName);
    } catch {
      continue;
    }
    result.push({ name: shortName, path: fullName, cid: cid.toString() });
  }
  return result.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

export async function resolveSwarmApp(
  context: SwarmContext,
  configUrl: string,
  name: string,
  mode: "active" | "local-first" = "active",
): Promise<SwarmAppEntry | undefined> {
  const validName = validateAppName(name);
  const ctx = await swarmFs.readSwarmFsSnapshot(context, configUrl, {
    mode: "active",
    preferLocalCache: mode === "local-first",
    shouldRefresh: (current) => !hasMeta(current.snapshot),
  });
  const meta = await swarmMeta(context, ctx.header);
  const path = formalName(`${meta.appPath}/${validName}`);
  const cid = await resolveSnapshotName(
    context.store,
    ctx.header.snapshot,
    path,
  );
  return cid ? { name: validName, path, cid: cid.toString() } : undefined;
}

export async function setSwarmApp(
  context: SwarmContext,
  configUrl: string,
  params: {
    readonly name: string;
    readonly cid: string;
    readonly replace?: boolean;
    readonly expect?: string | null;
  },
): Promise<{
  readonly swarm: string;
  readonly name: string;
  readonly path: string;
  readonly cid: string;
  readonly updated: boolean;
}> {
  const name = validateAppName(params.name);
  if (params.replace && params.expect !== undefined) {
    throw new HostError(
      "Cannot specify both --replace and --expect.",
      2,
      "VALIDATION_ERROR",
      "validation",
    );
  }
  const expectedCid =
    params.expect === undefined || params.expect === null
      ? params.expect
      : exactCid(params.expect);
  await swarmFsTransport.pointer(context, configUrl);
  const targetCid = await validateAppBundle(context.store, params.cid);
  const roots = await dependencies(context.store, targetCid);
  const committed = await swarmFs.commitSwarmPaths(context, configUrl, {
    refreshAfterCommit: false,
    plan: async (planCtx) => {
      assertNamesRegistry(planCtx.snapshot);
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      const path = formalName(`${meta.appPath}/${name}`);
      const existingCid = (await planCtx.resolve(path))?.toString() ?? null;
      if (expectedCid !== undefined) {
        if (existingCid !== expectedCid) {
          throw pathConflictError(
            `App "${name}" has changed (expected ${expectedCid ?? "absent"}, found ${existingCid ?? "absent"}).`,
            {
              path,
              expectedCid,
              actualCid: existingCid,
              oursCid: targetCid,
              headCid: planCtx.head.cid,
            },
          );
        }
        if (existingCid === targetCid) {
          return {
            kind: "noop",
            result: {
              swarm: configUrl,
              name,
              path,
              cid: targetCid,
              updated: false,
            },
          };
        }
      } else {
        if (existingCid === targetCid) {
          return {
            kind: "noop",
            result: {
              swarm: configUrl,
              name,
              path,
              cid: targetCid,
              updated: false,
            },
          };
        }
        if (existingCid !== null && !params.replace) {
          throw pathConflictError(
            `App "${name}" already exists with a different CID; pass --replace to overwrite.`,
            {
              path,
              expectedCid: null,
              actualCid: existingCid,
              oursCid: targetCid,
              headCid: planCtx.head.cid,
            },
          );
        }
      }
      return {
        kind: "commit",
        operations: [{ op: "set", path, targetCid: CID.parse(targetCid) }],
        recursiveRoots: roots,
        result: {
          swarm: configUrl,
          name,
          path,
          cid: targetCid,
          updated: true,
        },
      };
    },
    messages: {
      unconfirmed: (cause, url) =>
        `App registration unconfirmed for ${url}: ${message(cause)}.`,
      headBusy: (url) => `HEAD is busy for ${url}; retry the App update.`,
    },
  });
  return committed.result;
}

export async function removeSwarmApp(
  context: SwarmContext,
  configUrl: string,
  params: {
    readonly name: string;
    readonly expect?: string;
  },
): Promise<{
  readonly swarm: string;
  readonly name: string;
  readonly path: string;
  readonly removedCid: string;
  readonly referencedByBindings: string[];
  readonly warning: string | null;
}> {
  const name = validateAppName(params.name);
  const expectedCid =
    params.expect !== undefined ? exactCid(params.expect) : undefined;
  await swarmFsTransport.pointer(context, configUrl);
  const committed = await swarmFs.commitSwarmPaths(context, configUrl, {
    refreshAfterCommit: false,
    plan: async (planCtx) => {
      assertNamesRegistry(planCtx.snapshot);
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      const path = formalName(`${meta.appPath}/${name}`);
      const existingCid = (await planCtx.resolve(path))?.toString() ?? null;
      if (!existingCid) {
        throw new HostError(
          `App "${name}" does not exist.`,
          1,
          "NOT_FOUND",
          "validation",
        );
      }
      if (expectedCid !== undefined && existingCid !== expectedCid) {
        throw pathConflictError(
          `App "${name}" has changed (expected ${expectedCid}, found ${existingCid}).`,
          {
            path,
            expectedCid,
            actualCid: existingCid,
            oursCid: null,
            headCid: planCtx.head.cid,
          },
        );
      }
      const bindingEntries = await listSubtreeNames(
        context.store,
        planCtx.snapshot,
        meta.bindingPath,
        true,
      );
      const bindingPrefix = `${meta.bindingPath}/`;
      const refSet = new Set<string>();
      for (const entry of bindingEntries) {
        if (!entry.name.startsWith(bindingPrefix)) continue;
        const schemaCid = entry.name.slice(bindingPrefix.length);
        try {
          if (
            exactCid(schemaCid, true) === schemaCid &&
            entry.cid.toString() === existingCid
          ) {
            refSet.add(schemaCid);
          }
        } catch {
          // Ignore non-schema entries
        }
      }
      const referencedByBindings = [...refSet].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const warning =
        referencedByBindings.length > 0
          ? `App CID ${existingCid} is still referenced by ${String(referencedByBindings.length)} default binding(s): ${referencedByBindings.join(", ")}. Update or remove them explicitly with "ipab binding set" / "ipab binding rm".`
          : null;
      return {
        kind: "commit",
        operations: [{ op: "delete", path }],
        recursiveRoots: [],
        retainedRecursive: [],
        result: {
          swarm: configUrl,
          name,
          path,
          removedCid: existingCid,
          referencedByBindings,
          warning,
        },
      };
    },
    messages: {
      unconfirmed: (cause, url) =>
        `App removal unconfirmed for ${url}: ${message(cause)}.`,
      headBusy: (url) => `HEAD is busy for ${url}; retry the App removal.`,
    },
  });
  return committed.result;
}
async function editSwarmAssociation(
  context: SwarmContext,
  configUrl: string,
  schemaCid: string,
  association: Association | undefined,
  replace: boolean,
): Promise<void> {
  await swarmFsTransport.pointer(context, configUrl);
  if (association) {
    const app = await openBundle(CID.parse(association.appCid), {
      resolveCid: (cid) => context.store.block.get(cid.toString()),
    });
    if (app.schemaKey !== appSchemaCid.toString())
      throw new HostError(
        "Registry Names must directly reference an App Bundle CID, not an Artifact or another content type.",
      );
  }
  const roots = association
    ? await dependencies(context.store, association.appCid)
    : new Set<string>();
  await swarmFs.commitSwarmPaths(context, configUrl, {
    refreshAfterCommit: false,
    plan: async (planCtx) => {
      assertNamesRegistry(planCtx.snapshot);
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      const name = formalName(`${meta.bindingPath}/${schemaCid}`);
      const oldCid = (await planCtx.resolve(name))?.toString();
      if (association) {
        if (oldCid === association.appCid)
          return { kind: "noop", result: undefined };
        if (oldCid && !replace)
          throw new HostError("Schema has another association; use --replace.");
        return {
          kind: "commit",
          operations: [
            { op: "set", path: name, targetCid: CID.parse(association.appCid) },
          ],
          recursiveRoots: roots,
          result: undefined,
        };
      }
      if (!oldCid)
        throw new HostError(
          "No association exists for this Schema. Run ipab register list --swarm URL_OR_ALIAS.",
        );
      return {
        kind: "commit",
        operations: [{ op: "delete", path: name }],
        recursiveRoots: [],
        retainedRecursive: [],
        result: undefined,
      };
    },
    messages: {
      unconfirmed: (cause, url) =>
        `Registry publication unconfirmed for ${url}: ${message(cause)}. Inspect the Swarm registry before retry.`,
      headBusy: (url) => `HEAD is busy for ${url}; retry the registry edit.`,
    },
  });
}
export async function setSwarmAssociation(
  context: SwarmContext,
  configUrl: string,
  value: Association,
  replace = false,
): Promise<Association> {
  if (value.argv.length !== 1 || value.argv[0] !== "%")
    throw new HostError(
      'Custom per-association argv is unsupported. Apps opened through the registry receive only the content CID (whole "%" argument); adapt the App or use ipab exec APP_CID ARGS.',
    );
  const association = createAssociation(
    value.schemaCid,
    value.appCid,
    value.argv,
  );
  await editSwarmAssociation(
    context,
    configUrl,
    association.schemaCid,
    association,
    replace,
  );
  return association;
}
export async function removeSwarmAssociation(
  context: SwarmContext,
  configUrl: string,
  schemaCid: string,
): Promise<string> {
  const schema = exactCid(schemaCid, true);
  await editSwarmAssociation(context, configUrl, schema, undefined, false);
  return schema;
}
async function dependencies(
  store: IpfsStore,
  root: string,
  found = new Set<string>(),
  allowNonBundle = false,
): Promise<Set<string>> {
  if (found.has(root)) return found;
  if (found.size >= 256)
    throw new HostError("Publication dependency/history limit exceeded.");
  found.add(root);
  const parsed = CID.parse(root);
  if (parsed.code !== dagPb.code) {
    if (allowNonBundle) return found;
  }
  let shallow: Awaited<ReturnType<typeof openBundle>>;
  try {
    shallow = await openBundle(parsed, {
      shallow: true,
      resolveCid: (cid) => store.block.get(cid.toString()),
    });
  } catch (cause) {
    if (
      allowNonBundle &&
      cause instanceof ContentBundleError &&
      cause.code !== "ABORTED"
    )
      return found;
    throw cause;
  }
  if (isSwarmRootSchema(shallow.schemaKey)) {
    const snapshot = await readSwarmRoot(store, parsed);
    const walked = await walkUnixfsNames(store, parsed, {
      skipRootFiles: swarmRootSkipFiles(snapshot),
    });
    for (const entry of walked.entries)
      await dependencies(store, entry.targetCid, found, true);
    return found;
  }
  const bundle = await openBundle(parsed, {
    resolveCid: (cid) => store.block.get(cid.toString()),
  });
  if (bundle.schemaKey === (await encodeSchema(artifactType)).cid.toString()) {
    const node = parseArtifact(await typedJson(store, root, artifactType));
    await dependencies(store, node.value, found);
    if (node.previous) await dependencies(store, node.previous, found);
  } else if (bundle.schemaKey === appSchemaCid.toString()) {
    const app = object(
      JSON.parse(
        new TextDecoder().decode(
          await bytes(await bundle.readFile(bundle.manifest.entry), 64 * 1024),
        ),
      ) as unknown,
      "App",
    );
    if (app.source) {
      const source = object(app.source, "source");
      if (typeof source.cid !== "string")
        throw new HostError("Invalid App source association.");
      await dependencies(store, source.cid, found);
    }
  }
  return found;
}
export async function frozenPublicationClosure(
  store: IpfsStore,
  root: string,
): Promise<string[]> {
  const parsedRoot = CID.parse(root);
  if (parsedRoot.code !== dagPb.code)
    throw new HostError(
      "Unsupported Swarm state format; expected a UnixFS Swarm root.",
    );
  const snapshot = await readSwarmRoot(store, parsedRoot);
  const content = new Set<string>();
  const walked = await walkUnixfsNames(store, parsedRoot, {
    skipRootFiles: swarmRootSkipFiles(snapshot),
  });
  for (const entry of walked.entries)
    await dependencies(store, entry.targetCid, content, true);
  return [root, ...[...content].filter((cid) => cid !== root).sort()];
}
export async function unpublish(
  context: SwarmContext,
  options: {
    swarm?: string;
    name: string;
    expect: string;
  },
): Promise<{ name: string; targetCid: string }> {
  if (!options.swarm)
    throw new HostError(
      "Unpublish requires a selected Swarm configuration URL or alias.",
    );
  const name = formalName(options.name);
  const expected = exactCid(options.expect);
  const committed = await swarmFs.commitSwarmPaths(context, options.swarm, {
    refreshAfterCommit: true,
    plan: async (planCtx) => {
      assertWritableSwarmFsPath(planCtx.snapshot, normalizeSwarmFsPath(name));
      const old = (await planCtx.resolve(name))?.toString();
      if (!old)
        throw new HostError(`Name "${name}" is missing; nothing was removed.`);
      if (old !== expected)
        throw pathConflictError(
          `Edit conflict for ${name}; --expect must match the exact old Name target CID.`,
          {
            path: name,
            expectedCid: expected,
            actualCid: old,
            oursCid: null,
            headCid: planCtx.head.cid,
          },
        );
      return {
        kind: "commit",
        operations: [{ op: "delete", path: name }],
        recursiveRoots: [],
        retainedRecursive: [],
        result: { name, targetCid: old },
      };
    },
    messages: {
      unconfirmed: (cause) =>
        `Unpublish unconfirmed: ${message(cause)}. Inspect HEAD before retry.`,
      pinStale: (cause) =>
        `Unpublish committed, but HEAD/subscription refresh failed: ${message(cause)}. No content was deleted.`,
      headBusy: () => "HEAD is busy; retry unpublish.",
    },
  });
  return committed.result;
}
export async function publish(
  context: SwarmContext,
  content: string,
  options: {
    swarm?: string;
    name: string;
    expect?: string;
    snapshot?: boolean;
    operation?: PublicationOperation;
  },
): Promise<string> {
  if (options.snapshot !== undefined)
    syntax(
      "--snapshot was removed. For a direct binding use ipab fs set NAME --source SOURCE [--expect OLD_CID].",
    );
  if (options.operation)
    return publishContent(context, content, {
      ...options,
      operation: options.operation,
    });
  if (!options.swarm)
    throw new HostError(
      "Publication requires a selected Swarm configuration URL or alias.",
    );
  await swarmFsTransport.pointer(context, options.swarm);
  return withPublicationOperation(context, (operation) =>
    publishContent(context, content, { ...options, operation }),
  );
}

export interface PublicationOperation {
  owner: Ownership;
  session: string;
  signal?: AbortSignal;
  recoveryRequired?: boolean;
  completedCid?: string;
}

async function withPublicationOperation<T>(
  context: SwarmContext,
  action: (operation: PublicationOperation) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const session = `publication:${randomUUID()}`;
  const state = context.state ?? new State(context.stateDir);
  let operation: PublicationOperation | undefined;
  let result: T;
  let cleanupError: HostError | undefined;
  let failed = false;
  try {
    const owner = await Ownership.create(
      state,
      context.store,
      session,
      session,
    );
    operation = { owner, session, ...(signal ? { signal } : {}) };
    result = await action(operation);
  } catch (cause) {
    failed = true;
    throw cause;
  } finally {
    try {
      if (operation?.recoveryRequired) {
        const hold = state.hold(operation.owner.owner);
        if (hold) state.saveHold({ ...hold, pid: null });
        context.diagnostic?.(
          `Publication preparation failed; unfinished retention intent remains for recovery (${session}). HEAD was not submitted.`,
        );
      } else {
        try {
          await operation?.owner.release();
        } catch (cause) {
          if (!failed)
            cleanupError = new HostError(
              `Binding completed as ${operation?.completedCid ?? "(unknown target)"}, but temporary ownership cleanup failed: ${message(cause)}. Durable ownership was not released; inspect the target before retry.`,
              1,
              "OPERATION_FAILED",
              "publication",
            );
          else
            context.diagnostic?.(
              `Temporary ownership cleanup also failed: ${message(cause)}.`,
            );
        }
      }
    } finally {
      if (!context.state) state.close();
    }
  }
  if (cleanupError) throw cleanupError;
  return result;
}

async function retainPublicationRoots(
  operation: PublicationOperation,
  roots: string[],
) {
  try {
    await operation.owner.retain(roots, operation.signal);
  } catch (cause) {
    operation.recoveryRequired = true;
    throw cause;
  }
}

export async function bindPublicationSource(
  context: SwarmContext,
  input: string,
  options: {
    swarm: string;
    name: string;
    kind: "fs" | "publish";
    expect?: string;
    replace?: boolean;
    signal?: AbortSignal;
  },
) {
  options.signal?.throwIfAborted();
  await swarmFsTransport.pointer(context, options.swarm);
  return withPublicationOperation(
    context,
    async (operation) => {
      const contentCid = await publicationSource(input, context.store, {
        owner: operation.owner,
        session: operation.session,
        options: options.signal ? { signal: options.signal } : {},
        onImportFailure: () => {
          operation.recoveryRequired = true;
        },
      });
      options.signal?.throwIfAborted();
      if (options.kind === "publish") {
        const cid = await publishContent(context, contentCid, {
          ...options,
          operation,
        });
        return { cid, contentCid };
      }
      const roots = await dependencies(context.store, contentCid);
      await retainPublicationRoots(operation, [...roots]);
      options.signal?.throwIfAborted();
      const currentRoots = await currentDependencies(context.store, contentCid);
      options.signal?.throwIfAborted();
      const result = await swarmFs.setSwarmFsPath(
        context,
        options.swarm,
        options.name,
        contentCid,
        {
          ...(options.expect !== undefined ? { expect: options.expect } : {}),
          ...(options.replace !== undefined
            ? { replace: options.replace }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          recursiveRoots: [...currentRoots],
          writeBlocks: (blocks) =>
            context.store.stageBlocks(
              operation.session,
              blocks,
              options.signal ? { signal: options.signal } : {},
            ),
        },
      );
      operation.completedCid = result.cid;
      return result;
    },
    options.signal,
  );
}

async function publishContent(
  context: SwarmContext,
  content: string,
  options: {
    swarm?: string;
    name: string;
    expect?: string;
    operation: PublicationOperation;
  },
  nameForSnapshot?: (current: Snapshot) => Promise<string>,
): Promise<string> {
  if (!options.swarm)
    throw new HostError(
      "Publication requires a selected Swarm configuration URL or alias.",
    );
  await swarmFsTransport.pointer(context, options.swarm);
  const operation = options.operation;
  operation.signal?.throwIfAborted();
  const roots = await dependencies(context.store, content);
  await retainPublicationRoots(operation, [...roots]);
  operation.signal?.throwIfAborted();
  let name = formalName(options.name);
  let resolvedName: string | undefined;
  const expected = options.expect
    ? CID.parse(options.expect).toV1().toString()
    : undefined;
  const contentBundle = await openBundle(CID.parse(content), {
    resolveCid: (cid) => context.store.block.get(cid.toString()),
  });
  const migration =
    contentBundle.schemaKey === appSchemaCid.toString() ||
    contentBundle.schemaKey === swarmMetaSchema.cid.toString() ||
    contentBundle.schemaKey === legacySwarmMetaSchema.cid.toString();
  if (migration)
    context.diagnostic?.(
      "Publish now creates an Artifact version; target CID will differ from content CID. For a direct binding use ipab fs set NAME --source SOURCE [--expect OLD_CID].",
    );
  const candidate = await jsonBundle(
    context.store,
    artifactType,
    {
      value: content,
      ...(expected ? { previous: expected } : {}),
      timestamp: new Date().toISOString(),
    },
    operation,
  );
  roots.add(candidate);
  let previousPrepared = false;
  const retained = [candidate];
  const committed = await swarmFs.commitSwarmPaths(context, options.swarm, {
    refreshAfterCommit: true,
    ...(operation.signal ? { signal: operation.signal } : {}),
    writeBlocks: (blocks) =>
      context.store.stageBlocks(
        operation.session,
        blocks,
        operation.signal ? { signal: operation.signal } : {},
      ),
    plan: async (planCtx) => {
      if (nameForSnapshot) {
        name = await nameForSnapshot(planCtx.snapshot);
        if (resolvedName !== undefined && resolvedName !== name)
          throw pathConflictError(
            "Template Meta path changed during publication; inspect and retry. Content remains pinned.",
            {
              path: name,
              expectedCid: expected ?? null,
              actualCid: null,
              oursCid: content,
              headCid: planCtx.head.cid,
            },
          );
        resolvedName = name;
      }
      assertWritableSwarmFsPath(planCtx.snapshot, normalizeSwarmFsPath(name));
      const existing = (await planCtx.resolve(name))?.toString();
      if (existing !== expected)
        throw pathConflictError(
          `Edit conflict for ${name}; content ${content} remains pinned. Occupied Names require --expect EXACT_OLD_CID (the old Artifact CID when applicable); inspect the current Name before retrying.`,
          {
            path: name,
            expectedCid: expected ?? null,
            actualCid: existing ?? null,
            oursCid: content,
            headCid: planCtx.head.cid,
          },
        );
      if (expected && !previousPrepared) {
        let expectedDeps: Set<string>;
        try {
          expectedDeps = await dependencies(context.store, expected);
        } catch (cause) {
          throw new HostError(
            `Cannot retain the exact previous Bundle ${expected}: ${message(cause)}. Manage non-Bundle targets with ipab fs set.`,
            1,
            "INVALID_PREVIOUS",
            "publication",
          );
        }
        await retainPublicationRoots(operation, [...expectedDeps]);
        for (const root of expectedDeps) roots.add(root);
        retained.push(...expectedDeps);
        previousPrepared = true;
      }
      return {
        kind: "commit",
        operations: [
          { op: "set", path: name, targetCid: CID.parse(candidate) },
        ],
        recursiveRoots: roots,
        retainedRecursive: retained,
        result: candidate,
      };
    },
    messages: {
      unconfirmed: (cause) =>
        `HEAD publication unconfirmed: ${message(cause)}. Candidate ${candidate} remains retained; inspect HEAD before retry.`,
      pinStale: (cause) =>
        `Publication committed as ${candidate}, but its HEAD/subscription refresh failed: ${message(cause)}. Published content remains pinned; inspect HEAD and retry the affected Name pin.`,
      headBusy: () => `HEAD is busy; candidate ${candidate} remains retained.`,
    },
  });
  operation.completedCid = committed.result;
  return committed.result;
}
