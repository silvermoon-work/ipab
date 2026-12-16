import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { stringify } from "yaml";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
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
} from "@ipab/ipfs-store";
import { Ownership } from "./history.js";
import { publicationSource } from "./publish-source.js";
import { uniqueId, valueCid, type Variable } from "@ipab/bundle/pointer/scope";
import { isCanonicalPublicKey } from "@ipab/bundle/pointer/protocol";
import { HostError, object, message, syntax } from "./errors.js";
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
  isV7Snapshot,
  listSubtreeNames,
  normalizeSwarmFsPath,
  resolveSnapshotName,
  v7RootSkipFiles,
  type BoundHead,
  type SwarmFsTransport,
  type SwarmReadMode,
} from "./swarm-fs-core.js";

export {
  isV7Snapshot,
  listSubtreeNames,
  resolveSnapshotName,
  v7RootSkipFiles,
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
  type SwarmProjection,
} from "./state.js";
import {
  privateDirectory,
  readPrivate,
  withPrivateLock,
  writePrivate,
} from "./swarm-files.js";
import type { MemberRole } from "./swarm-envelope.js";
import {
  indexV7UnixfsSwarm,
  queryLocalSearchIndex,
  validateSearchParams,
  type SearchApiResponse,
  type SearchEntryKind,
  type SearchFilterKind,
} from "./search-index.js";
import { DaemonTelemetry, telemetryLogFilename } from "./daemon-telemetry.js";
import type { DaemonApiHandler } from "./daemon.js";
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
  swarmStateType,
  previousSwarmStateType,
  previousSwarmStateSchema,
  parseSwarmState,
  legacySwarmStateType,
  legacySwarmStateSchema,
  isSwarmStateSchema,
  type SwarmMeta,
  legacySwarmMetaType,
  legacySwarmMetaSchema,
} from "./swarm-meta.js";
import { artifactType, type Artifact } from "@ipab/bundle/swarm-state/contract";
export { artifactType, type Artifact };

export type ListenMode = "lan" | "loopback";

export interface Member {
  publicKey: string;
  role?: MemberRole;
  peerId: string;
  profileId: string;
  approvalId?: string | null;
  memberId?: string;
  encryptionKey?: string;
  requestId?: string;
  pivotAuthority?: boolean;
}
export interface Organization {
  v: 1 | 2 | 3;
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
  v: 2;
  names: Record<string, CID>;
  registrations?: Record<string, { appCid: CID; argv: string[] }>;
  stateBundle?: {
    meta: SwarmMeta;
    cid: string;
    configUrl?: string;
    unixfsRoot?: {
      version: 7 | 8;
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
      apiHandler?: DaemonApiHandler;
      mcpHandler?: DaemonApiHandler;
      browserHostHandler?: DaemonApiHandler;
      onShutdown?: () => void;
      hasActiveWork?: () => boolean;
    },
  ) => Promise<() => Promise<void>>;
  inProcessMutex?: InProcessKeyedMutex;
  store: IpfsStore;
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
  listen?: ListenMode;
  pivot?: boolean;
}

export function retiredLegacySwarmError(action = "this operation"): HostError {
  return new HostError(
    `The legacy Scope/Pivot Swarm protocol has been retired and is no longer supported for ${action}. Use a self-hosted Hub (ipab hub / ipab swarm join / ipab swarm connect) or the ${LOCAL_SWARM_ALIAS} Swarm.`,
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
  v: 3,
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
  await putBlocksConcurrent(context.store, seedBlocks);

  const emptyRoot = CID.parse(
    await writeV7RootBundle(
      context.store,
      {
        appPath: DEFAULT_SWARM_APP_PATH,
        bindingPath: DEFAULT_SWARM_BINDING_PATH,
        registryPath: DEFAULT_SWARM_BINDING_PATH,
        templatePath: DEFAULT_SWARM_TEMPLATE_PATH,
        skillPath: DEFAULT_SWARM_SKILL_PATH,
        rootVersion: 8,
      },
      LOCAL_SWARM_URL,
    ),
  );
  const currentRoot = (
    await applyUnixfsMutations(
      context.store,
      emptyRoot,
      Object.entries(names).map(([path, targetCid]) => ({
        op: "set" as const,
        path,
        targetCid,
      })),
    )
  ).newRootCid;
  const root = currentRoot.toString();
  const valCid = await valueCid({ root });
  const now = new Date().toISOString();

  const holdOwner = localSwarmHoldOwner(context.stateDir);
  const initRoots = context.store.supportsRetention
    ? await collectLocalSwarmRetentionRoots(context.store, root)
    : [root];
  if (context.store.supportsRetention) {
    await context.store.retain(holdOwner, initRoots);
    await context.store.confirmRetained(holdOwner, initRoots);
  }
  const { record, inserted } = withState(context, (state) =>
    state.initLocalSwarmHead({
      headCid: root,
      valueCid: valCid,
      createdAt: now,
      updatedAt: now,
    }),
  );
  if (context.store.supportsRetention) {
    const finalRoots =
      !inserted && record.headCid !== root
        ? await collectLocalSwarmRetentionRoots(context.store, record.headCid)
        : initRoots;
    if (!inserted && record.headCid !== root) {
      await context.store.retain(holdOwner, finalRoots);
      await context.store.confirmRetained(holdOwner, finalRoots);
    }
    await context.store.reconcile(holdOwner, finalRoots);
  }
  return record;
}

async function readLocalSwarmHeader(
  context: SwarmContext,
): Promise<SwarmHeader> {
  const record = await ensureLocalSwarm(context);
  const content = await readHeaderSnapshot(
    context.store,
    record.headCid,
    LOCAL_SWARM_URL,
  );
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
    const snapshot = await readV7Root(store, parsedHead);
    const walked = await walkUnixfsNames(store, parsedHead, {
      skipRootFiles: v7RootSkipFiles(snapshot),
    });
    for (const entry of walked.entries) {
      await inspectEntry(entry.targetCid);
    }
  } catch {
    // Fallback to headCid alone if root is unreadable
  }
  return [...roots];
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
      if (context.store.supportsRetention) {
        await context.store.retain(holdOwner, retentionRoots);
        await context.store.confirmRetained(holdOwner, retentionRoots);
      }
      const swapped = withState(context, (state) =>
        state.compareAndSwapLocalSwarmHead(expectedCid, {
          headCid: root,
          valueCid: valCid,
          updatedAt: now,
        }),
      );
      if (!swapped) {
        const current = withState(context, (state) => state.localSwarmHead());
        if (context.store.supportsRetention && current) {
          const currentRoots = await collectLocalSwarmRetentionRoots(
            context.store,
            current.headCid,
          ).catch(() => [current.headCid]);
          await context.store
            .reconcile(holdOwner, currentRoots)
            .catch(() => {});
        }
        throw new HostError(
          "Local Swarm HEAD changed concurrently; retry against the latest snapshot.",
          1,
          "HEAD_CONFLICT",
          "publication",
        );
      }
      if (context.store.supportsRetention) {
        await context.store.reconcile(holdOwner, retentionRoots);
      }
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
      skipRootFiles: v7RootSkipFiles(header.snapshot),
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
      let localSync: DaemonSyncState = emptySyncState();
      let nextLocalSync = Date.now() + (context.syncInterval ?? 60) * 1000;
      const collectSecrets = (): (string | undefined)[] => [
        context.identity?.privateKey,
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
      const daemonStore = new IpfsStore({
        ...context.store.configuration,
        singleProcessCoordination: true,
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
            url: LOCAL_SWARM_URL,
            alias: LOCAL_SWARM_ALIAS,
            name: LOCAL_SWARM_NAME,
            scopeId: LOCAL_SWARM_ORG.scopeId,
            epoch: LOCAL_SWARM_ORG.epoch,
            account: "local",
            peerId: null,
            role: "member",
            running: true,
            receiptRpc: {
              active: false,
              protocol: "",
              epoch: null,
              headId: null,
            },
            updatedAt: localSync.lastAttemptAt,
            verifiedAt: localSync.lastSuccessAt,
            error: redact(localSync.error),
            pivots: [],
            connections: {
              observedAt: null,
              error: null,
              peers: [],
            },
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
        ];
        return {
          v: 1,
          pid: process.pid,
          stateDir: resolve(context.stateDir),
          startedAt,
          updatedAt: new Date(now).toISOString(),
          uiUrl,
          listen: context.listen ?? "lan",
          syncInterval: context.syncInterval ?? 60,
          swarms,
          logs: logBuffer.entries(),
          observability: telemetry.snapshot(collectSecrets()),
        };
      };
      const daemonMcpServer = new DaemonMcpServer({
        backend: daemonService.createMcpBackend(),
      });
      const closeReadiness = await context.daemonReady?.(
        buildStatusSnapshot,
        ({ port, url }) => {
          uiUrl = url;
          daemonService.setDaemonPort(port);
        },
        {
          apiHandler: createDaemonApiHandler(daemonService),
          mcpHandler: createDaemonMcpHandler(daemonMcpServer),
          browserHostHandler: createDaemonBrowserHostHandler(
            daemonService.sessionRegistry,
            {
              previewRegistry: daemonService.previewThumbnailRegistry,
              resolvePreviewCid: (cid, opts) =>
                daemonService.resolvePreviewCid(cid, opts),
            },
          ),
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
              const summary = await raceAbort(
                synchronize(daemonContext, LOCAL_SWARM_URL, (partial) => {
                  reported = partial;
                }),
                effectiveSignal,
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
        try {
          await closeReadiness?.();
        } finally {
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
        }
      }
    },
    signal,
    1,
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
    await putBlocksConcurrent(
      store,
      blocks.map((block) => [block.cid, block.bytes] as const),
    );
    return encoded.cid.toString();
  } finally {
    await encoded.close();
  }
}
async function writeStateBundle(
  store: IpfsStore,
  configuration: SwarmMeta,
  targets: Record<string, CID>,
  configUrl?: string,
): Promise<string> {
  const meta = parseSwarmMeta(configuration);
  const names = Object.fromEntries(
    Object.entries(targets).map(([name, cid]) => [
      formalName(name),
      cid.toString(),
    ]),
  );
  const value = parseSwarmState({
    v: configUrl === undefined ? 5 : 6,
    ...(configUrl === undefined ? {} : { configUrl }),
    templatePath: meta.templatePath,
    registryPath: meta.registryPath,
    ...(meta.skillPath !== undefined ? { skillPath: meta.skillPath } : {}),
    names,
  });
  return jsonBundle(
    store,
    configUrl !== undefined
      ? swarmStateType
      : meta.skillPath === undefined
        ? legacySwarmStateType
        : previousSwarmStateType,
    value,
  );
}
async function writeV7RootBundle(
  store: IpfsStore,
  configuration: SwarmMeta,
  configUrl: string,
): Promise<string> {
  const meta = parseSwarmMeta(configuration);
  if (!meta.skillPath) throw new HostError("Swarm root requires skillPath.");
  const value = parseSwarmRootState({
    v: 8,
    configUrl,
    appPath: meta.appPath,
    bindingPath: meta.bindingPath,
    skillPath: meta.skillPath,
    templatePath: meta.templatePath,
  });
  return jsonBundle(store, swarmRootType, value);
}
async function readV7Root(store: IpfsStore, cid: CID): Promise<Snapshot> {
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
      "Swarm UnixFS root does not match the exact v7 or v8 root schema.",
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
    v: 2,
    names: {},
    stateBundle: {
      meta,
      cid: rootKey,
      configUrl: value.configUrl,
      unixfsRoot: {
        version: value.v,
        entryFile: bundle.manifest.entry,
        typeFile: bundle.manifest.type,
      },
    },
  };
}
export async function writeSnapshot(
  store: IpfsStore,
  snapshot: Snapshot,
  configUrl?: string,
): Promise<string> {
  if (snapshot.stateBundle) {
    if (Object.keys(snapshot.registrations ?? {}).length)
      throw new HostError("State Bundles cannot contain legacy registrations.");
    checkStateOrigin(snapshot, configUrl);
    return writeStateBundle(
      store,
      snapshot.stateBundle.meta,
      snapshot.names,
      snapshot.stateBundle.configUrl,
    );
  }
  const put = async (value: unknown) => {
    const encoded = dagCbor.encode(value);
    const cid = CID.createV1(dagCbor.code, await sha256.digest(encoded));
    await store.put(cid, encoded);
    return cid;
  };
  const names = await put(snapshot.names);
  if (Object.keys(snapshot.registrations ?? {}).length) {
    const registrations = await put(snapshot.registrations);
    return (await put({ v: 3, names, registrations })).toString();
  }
  return (await put({ v: 4, names })).toString();
}
async function readState(store: IpfsStore, cid: CID): Promise<Snapshot> {
  if (cid.code !== dagCbor.code) {
    const bundle = await openBundle(cid, {
      resolveCid: (key) => store.block.get(key.toString()),
    });
    const type =
      bundle.schemaKey === legacySwarmStateSchema.cid.toString()
        ? legacySwarmStateType
        : bundle.schemaKey === previousSwarmStateSchema.cid.toString()
          ? previousSwarmStateType
          : swarmStateType;
    const value = parseSwarmState(await typedJson(store, cid.toString(), type));
    const meta = parseSwarmMeta({
      templatePath: value.templatePath,
      registryPath: value.registryPath,
      ...(value.skillPath === undefined ? {} : { skillPath: value.skillPath }),
    });
    const names = Object.fromEntries(
      Object.entries(object(value.names, "Names")).map(([name, target]) => {
        formalName(name);
        if (typeof target !== "string" || exactCid(target) !== target)
          throw new HostError("State Names require exact canonical CIDs.");
        return [name, CID.parse(target)];
      }),
    );
    return {
      v: 2,
      names,
      stateBundle: {
        meta,
        cid: cid.toString(),
        ...(value.configUrl === undefined
          ? {}
          : { configUrl: value.configUrl }),
      },
    };
  }
  const data = await store.block.get(cid.toString());
  const root = object(dagCbor.decode(data), "State");
  if (root.v === 4) {
    const names = CID.asCID(root.names);
    if (!names || Object.keys(root).sort().join() !== "names,v")
      throw new HostError("Invalid State Names root.");
    return decodeSnapshot(
      dagCbor.encode({
        v: 2,
        names: dagCbor.decode(await store.block.get(names.toString())),
      }),
    );
  }
  if (root.v !== 3) return decodeSnapshot(data);
  const names = CID.asCID(root.names),
    registrations = CID.asCID(root.registrations);
  if (
    !names ||
    !registrations ||
    Object.keys(root).sort().join() !== "names,registrations,v"
  )
    throw new HostError("Invalid State index roots.");
  const [namesBlock, registrationsBlock] = await Promise.all([
    store.block.get(names.toString()),
    store.block.get(registrations.toString()),
  ]);
  return decodeSnapshot(
    dagCbor.encode({
      v: 2,
      names: dagCbor.decode(namesBlock),
      registrations: dagCbor.decode(registrationsBlock),
    }),
  );
}
function decodeSnapshot(data: Uint8Array): Snapshot {
  const value = object(dagCbor.decode(data), "State"),
    names = object(value.names, "Names");
  if (
    value.v !== 2 ||
    Object.keys(value).some(
      (key) => !["v", "names", "registrations"].includes(key),
    )
  )
    throw new HostError("Unsupported old State; rebuild the Swarm.");
  const links: [string, CID][] = [];
  for (const [name, link] of Object.entries(names)) {
    formalName(name);
    const cid = CID.asCID(link);
    if (!cid) throw new HostError("Names must link CIDs.");
    links.push([name, cid]);
  }
  const registrations: NonNullable<Snapshot["registrations"]> = {};
  if (value.registrations !== undefined) {
    for (const [schema, raw] of Object.entries(
      object(value.registrations, "Registrations"),
    )) {
      const item = object(raw, "Association");
      const appCid = CID.asCID(item.appCid);
      if (
        Object.keys(item).sort().join() !== "appCid,argv" ||
        !appCid ||
        !Array.isArray(item.argv) ||
        !item.argv.every(
          (argument): argument is string => typeof argument === "string",
        )
      )
        throw new HostError("Invalid shared Association.");
      const association = createAssociation(
        schema,
        appCid.toString(),
        item.argv,
      );
      if (association.schemaCid !== schema)
        throw new HostError(
          "Shared Association requires a canonical type CID.",
        );
      registrations[schema] = { appCid, argv: association.argv };
    }
  }
  return {
    v: 2,
    names: Object.fromEntries(links),
    ...(value.registrations !== undefined ? { registrations } : {}),
  };
}
export async function readSnapshot(
  store: IpfsStore,
  root: string,
  configUrl?: string,
): Promise<Snapshot> {
  const parsed = CID.parse(root);
  if (parsed.code === dagPb.code) {
    const snapshot = await readV7Root(store, parsed);
    checkStateOrigin(snapshot, configUrl);
    return snapshot;
  }
  const publication = await readPublication(store, root);
  const snapshot = await readState(store, publication.state);
  checkStateOrigin(snapshot, configUrl);
  return snapshot;
}
function checkStateOrigin(snapshot: Snapshot, configUrl?: string): void {
  if (
    configUrl !== undefined &&
    snapshot.stateBundle?.configUrl !== undefined &&
    snapshot.stateBundle.configUrl !== configUrl
  )
    throw new HostError(
      "State Bundle Config URL does not match the selected Swarm.",
    );
}
async function readHeaderSnapshot(
  store: IpfsStore,
  root: string,
  configUrl: string,
) {
  const parsed = CID.parse(root);
  if (parsed.code === dagPb.code) {
    const snapshot = await readV7Root(store, parsed);
    checkStateOrigin(snapshot, configUrl);
    return {
      snapshot,
      stateCid: parsed.toV1().toString(),
    };
  }
  const publication = await readPublication(store, root);
  const snapshot = await readState(store, publication.state);
  checkStateOrigin(snapshot, configUrl);
  return {
    snapshot,
    stateCid: publication.state.toString(),
  };
}
async function readPublication(
  store: IpfsStore,
  root: string,
): Promise<{ state: CID; previous?: CID; writer?: string }> {
  if (CID.parse(root).code !== dagCbor.code)
    throw new HostError("Publication must be DAG-CBOR.");
  const publication = object(
    dagCbor.decode(await store.block.get(root)),
    "publication",
  );
  const state = CID.asCID(publication.state);
  const previous =
    publication.previous === undefined
      ? undefined
      : CID.asCID(publication.previous);
  const writer =
    publication.writer === undefined ? undefined : publication.writer;
  if (
    publication.v !== 1 ||
    !state ||
    Object.keys(publication).some(
      (k) => !["v", "state", "previous", "writer"].includes(k),
    ) ||
    (publication.previous !== undefined && !previous) ||
    (writer !== undefined && !isCanonicalPublicKey(writer))
  )
    throw new HostError("Invalid publication record.");
  return {
    state,
    ...(previous ? { previous } : {}),
    ...(typeof writer === "string" ? { writer } : {}),
  };
}
export interface SwarmHeader {
  head: Variable & { root: string; etag: string };
  snapshot: Snapshot;
  config: Organization;
  source: "cache" | "network";
  verifiedAt: string;
  stateCid: string;
  projection?: SwarmProjection;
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
function headerProjection(header: SwarmHeader): SwarmProjection {
  if (!header.projection)
    throw new HostError("A verified account projection is required.");
  return header.projection;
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
          isV7Snapshot(header.snapshot) &&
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
    const snapshot = await readV7Root(store, parsed);
    const walked = await walkUnixfsNames(store, parsed, {
      skipRootFiles: v7RootSkipFiles(snapshot),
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
  } else if (isSwarmStateSchema(bundle.schemaKey)) {
    const snapshot = await readState(store, parsed);
    for (const target of Object.values(snapshot.names))
      await currentDependencies(store, target.toString(), found);
  }
  return found;
}
/**
 * Queries a v7 UnixFS Swarm via the unified Pivot service:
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
    if (isV7Snapshot(header.snapshot)) {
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
              { skipRootFiles: v7RootSkipFiles(header.snapshot) },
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
      searched.push({
        configUrl: swarm.cid,
        source: header.source,
        root: header.head.root,
        valueCid: header.head.cid,
        verifiedAt: header.verifiedAt,
      });
      const found = withState(context, (state) =>
        state.searchSwarmNames(headerProjection(header), validated.q),
      );
      for (const { name, targetCid } of found)
        matches.push({
          swarm: swarm.cid,
          alias: swarm.alias,
          name,
          reference: formatNameReference(swarm.cid, name),
          targetCid,
        });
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
      'Swarm Meta Name "ipab" is missing. Create a new seeded v7 Swarm and explicitly transfer reviewed paths; legacy Swarms are never automatically upgraded.',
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
      `Invalid Swarm Meta at Name "ipab": ${message(cause)}. Legacy consumers require a direct typed Meta, not a versioned Artifact. Create a new seeded v7 Swarm and explicitly transfer reviewed paths; no builtin or legacy fallback is used.`,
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
  prepareNamesPublication,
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
      : "This Swarm uses the legacy exact Meta type without skillPath. Publish now creates an Artifact and cannot migrate direct Meta; create a new seeded v7 Swarm and explicitly transfer reviewed paths. Existing Meta is never overwritten automatically.",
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
      if (ctx.isV7) {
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
    if (ctx.isV7) {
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
    allowLegacyNames: true,
    refreshAfterCommit: true,
    maxAttempts: 8,
    plan: async (planCtx) => {
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      if (!meta.skillPath) throw missingSkillPathError(planCtx.snapshot);
      if (
        expectedSkillPath !== undefined &&
        meta.skillPath !== expectedSkillPath
      )
        throw new HostError(
          "Swarm skillPath changed concurrently; retry ipab skills set.",
          3,
          "EDIT_CONFLICT",
          "publication",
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
      if (conflicts.length > 0 && !input.replace)
        throw new HostError(
          `Skill target(s) already point to a different CID (${conflicts.map((target) => target.name).join(", ")}); use --replace to overwrite.`,
          3,
          "EDIT_CONFLICT",
          "publication",
        );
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
    allowLegacyNames: true,
    refreshAfterCommit: true,
    maxAttempts: 8,
    plan: async (planCtx) => {
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      if (!meta.skillPath) throw missingSkillPathError(planCtx.snapshot);
      if (
        expectedSkillPath !== undefined &&
        meta.skillPath !== expectedSkillPath
      )
        throw new HostError(
          "Swarm skillPath changed concurrently; retry ipab skills remove.",
          3,
          "EDIT_CONFLICT",
          "publication",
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
async function retainDaemonRoots(
  store: IpfsStore,
  owner: string,
  roots: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const unique = [...new Set(roots)];
  const options: [] | [{ signal: AbortSignal }] = signal ? [{ signal }] : [];
  if (!store.supportsRetention) {
    for (const root of unique) await store.prepare(root, ...options);
    return;
  }
  await store.recoverOwner(owner, [], ...options);
  if (unique.length) {
    await store.retain(owner, unique, ...options);
    await store.confirmRetained(owner, unique, ...options);
  }
  await store.reconcile(owner, unique, ...options);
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
  if (roots.length) {
    if (isV7Snapshot(header.snapshot)) {
      if (context.store.supportsRetention) {
        const rootId = metaCid(header.snapshot);
        await context.store.retainDirect(owner, [rootId]);
        await context.store.confirmDirectRetained(owner, [rootId]);
      }
    } else {
      roots.unshift(metaCid(header.snapshot));
    }
  }
  await retainDaemonRoots(context.store, owner, roots);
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
  if (roots.length) {
    if (isV7Snapshot(header.snapshot)) {
      if (context.store.supportsRetention) {
        const rootId = metaCid(header.snapshot);
        await context.store.retainDirect(owner, [rootId]);
        await context.store.confirmDirectRetained(owner, [rootId]);
      }
    } else {
      roots.unshift(metaCid(header.snapshot));
    }
  }
  await retainDaemonRoots(context.store, owner, roots);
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
  if (roots.length) {
    if (isV7Snapshot(header.snapshot)) {
      if (context.store.supportsRetention) {
        const rootId = metaCid(header.snapshot);
        await context.store.retainDirect(owner, [rootId]);
        await context.store.confirmDirectRetained(owner, [rootId]);
      }
    } else {
      roots.unshift(metaCid(header.snapshot));
    }
  }
  await retainDaemonRoots(context.store, owner, roots);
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
    allowLegacyNames: true,
    refreshAfterCommit: true,
    plan: async (planCtx) => {
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      const name = formalName(`${meta.templatePath}/${selector}`);
      if (basis !== undefined && basis !== name)
        throw new HostError(
          "Template Meta path changed during removal; inspect and retry.",
          3,
          "EDIT_CONFLICT",
          "publication",
        );
      basis = name;
      const old = (await planCtx.resolve(name))?.toString();
      if (!old)
        throw new HostError(
          `Template Name "${name}" is missing; nothing was removed.`,
        );
      if (old !== expected)
        throw new HostError(
          `Edit conflict for ${name}; --expect must match the exact old Name target CID.`,
          3,
          "EDIT_CONFLICT",
          "publication",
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
    if (isV7Snapshot(current.snapshot)) {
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
    allowLegacyNames: true,
    refreshAfterCommit: false,
    plan: async (planCtx) => {
      assertNamesRegistry(planCtx.snapshot);
      const meta = await swarmMeta(context, { snapshot: planCtx.snapshot });
      const path = formalName(`${meta.appPath}/${name}`);
      const existingCid = (await planCtx.resolve(path))?.toString() ?? null;
      if (expectedCid !== undefined) {
        if (existingCid !== expectedCid) {
          throw new HostError(
            `App "${name}" has changed (expected ${expectedCid ?? "absent"}, found ${existingCid ?? "absent"}).`,
            3,
            "EDIT_CONFLICT",
            "publication",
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
          throw new HostError(
            `App "${name}" already exists with a different CID; pass --replace to overwrite.`,
            3,
            "EDIT_CONFLICT",
            "publication",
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
    allowLegacyNames: true,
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
        throw new HostError(
          `App "${name}" has changed (expected ${expectedCid}, found ${existingCid}).`,
          3,
          "EDIT_CONFLICT",
          "publication",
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
export function prepareNamesPublication(
  context: SwarmContext,
  configUrl: string,
  current: Snapshot,
  names: Record<string, CID>,
  roots: Iterable<string>,
  retainedRoots?: Iterable<string>,
): Promise<string> {
  void context;
  void configUrl;
  void current;
  void names;
  void roots;
  void retainedRoots;
  return Promise.reject(retiredLegacySwarmError("legacy names publication"));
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
    allowLegacyNames: true,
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
    const snapshot = await readV7Root(store, parsed);
    const walked = await walkUnixfsNames(store, parsed, {
      skipRootFiles: v7RootSkipFiles(snapshot),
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
  } else if (isSwarmStateSchema(bundle.schemaKey)) {
    const snapshot = await readState(store, parsed);
    for (const target of Object.values(snapshot.names))
      await dependencies(store, target.toString(), found);
  }
  return found;
}
export async function frozenPublicationClosure(
  store: IpfsStore,
  root: string,
): Promise<string[]> {
  const parsedRoot = CID.parse(root);
  if (parsedRoot.code === dagPb.code) {
    const snapshot = await readV7Root(store, parsedRoot);
    const content = new Set<string>();
    const walked = await walkUnixfsNames(store, parsedRoot, {
      skipRootFiles: v7RootSkipFiles(snapshot),
    });
    for (const entry of walked.entries)
      await dependencies(store, entry.targetCid, content, true);
    return [root, ...[...content].filter((cid) => cid !== root).sort()];
  }
  const publications = new Set<string>(),
    content = new Set<string>();
  let current: string | undefined = root;
  while (current !== undefined) {
    if (publications.has(current) || publications.size >= 256)
      throw new HostError(
        "Frozen publication history exceeds limits or contains a cycle.",
      );
    publications.add(current);
    const publication = await readPublication(store, current);
    const snapshot = await readState(store, publication.state);
    for (const target of Object.values(snapshot.names))
      await dependencies(store, target.toString(), content);
    for (const association of Object.values(snapshot.registrations ?? {}))
      await dependencies(store, association.appCid.toString(), content);
    current = publication.previous?.toString();
  }
  return [
    root,
    ...[...new Set([...publications, ...content])]
      .filter((cid) => cid !== root)
      .sort(),
  ];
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
    allowLegacyNames: true,
    refreshAfterCommit: true,
    plan: async (planCtx) => {
      assertWritableSwarmFsPath(planCtx.snapshot, normalizeSwarmFsPath(name));
      const old = (await planCtx.resolve(name))?.toString();
      if (!old)
        throw new HostError(`Name "${name}" is missing; nothing was removed.`);
      if (old !== expected)
        throw new HostError(
          `Edit conflict for ${name}; --expect must match the exact old Name target CID.`,
          3,
          "EDIT_CONFLICT",
          "publication",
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
    allowLegacyNames: true,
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
          throw new HostError(
            "Template Meta path changed during publication; inspect and retry. Content remains pinned.",
            3,
            "EDIT_CONFLICT",
            "publication",
          );
        resolvedName = name;
      }
      assertWritableSwarmFsPath(planCtx.snapshot, normalizeSwarmFsPath(name));
      const existing = (await planCtx.resolve(name))?.toString();
      if (existing !== expected)
        throw new HostError(
          `Edit conflict for ${name}; content ${content} remains pinned. Occupied Names require --expect EXACT_OLD_CID (the old Artifact CID when applicable); inspect the current Name before retrying.`,
          3,
          "EDIT_CONFLICT",
          "publication",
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
