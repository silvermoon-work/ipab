import { createReadStream } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
import {
  ScopeClient,
  ScopeApiError,
  RESOURCE_ID_PATTERN,
  issueScopeCertificate,
  signScopeWriteReceipt,
  uniqueId,
  verifyScopeCertificate,
  valueCid,
  parseVariableUpdate,
  type ScopeCertificate,
  type ScopeWriteReceipt,
  type Variable,
  type VariableUpdate,
} from "@ipab/bundle/pointer/scope";
import {
  canonicalService,
  isCanonicalPublicKey,
  POINTER_ID_PATTERN,
} from "@ipab/bundle/pointer/protocol";
import {
  importPrivateKeyPkcs8,
  importPublicKeyRaw,
  keyId,
  signEd25519,
  verifyEd25519,
} from "@ipab/bundle/pointer/crypto";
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
  isReservedLocalHost,
  swarmUrl as canonicalSwarmUrl,
} from "./config.js";
import { bundleJson, contentCar, provideContent } from "./content-provider.js";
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
  parsePublicationPins,
  pinPublication,
  type PublicationPins,
} from "./pivot-service.js";
import {
  ensurePivotListener,
  mountPivotServer,
  parsePivotReplicateRequest,
  pivotReadinessOverP2p,
  parsePivotReceiptRequest,
  requestPivotReceiptOverP2p,
  signPivotReceiptRequest,
  signPivotReplicateRequest,
  verifyPivotReplicateRequest,
  verifyPivotReceiptRequest,
  type PivotReceiptRequest,
  type PivotServer,
  type PivotStatus,
} from "./pivot-rpc.js";
import {
  failedPin,
  pinCid,
  refreshPinClaim,
  reservePin,
  retainPin,
} from "./pins.js";
import { bytes } from "./space.js";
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
import { appSchemaCid } from "./app-definition.js";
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
import {
  openApproval,
  openApprovalV2,
  sealApprovalV2,
  type ApprovalEnvelopeV2,
  type EncryptionIdentity,
  type Envelope,
  type EnvelopeBinding,
  type MemberRole,
  type MembershipSecret,
  parseEnvelope,
  validateEncryptionIdentity,
} from "./swarm-envelope.js";
import {
  checkCachedNode,
  kuboSource,
  nodeReady,
  peerId,
  pinAdd,
  isRecursivelyPinned,
  pinRm,
  prepareNode,
  startNode,
  stopNode,
  probePeer,
  nodeConnections,
  validateAddress,
  type KuboNode,
  type ListenMode,
} from "./kubo.js";
import { memberPeers } from "./kubo-peering.js";
import { PivotCandidates } from "./kubo-topology.js";
import {
  indexV7UnixfsSwarm,
  queryLocalSearchIndex,
  validateSearchParams,
  type SearchApiResponse,
  type SearchEntryKind,
  type SearchFilterKind,
  type SearchQueryParams,
} from "./search-index.js";
import {
  queryRemotePivotSearch,
  rankPivotCandidates,
} from "./search-service.js";
import { DaemonTelemetry, telemetryLogFilename } from "./daemon-telemetry.js";
import type { DaemonApiHandler } from "./daemon.js";
import {
  DaemonLogBuffer,
  emptySyncState,
  pivotReceiptProtocol,
  redactDaemonText,
  type DaemonStatusSnapshot,
  type DaemonSwarmStatus,
  type DaemonSyncState,
  type DaemonSyncSummary,
} from "./daemon-ui.js";
import {
  networkingBinding,
  pivotLocalStatus,
  readNetworkingSnapshot,
  writeNetworkingSnapshot,
  networkingAccount,
  type LocalObservations,
  type NetworkingSnapshot,
} from "./swarm-observations.js";
import { seedTemplateNames, seedTemplateSource } from "./template-source.js";
import { inspectTemplate, templatePublicationSource } from "./templates.js";
import { seedSkillSource } from "./skill-source.js";
import { inspectSkillBundle, skillSchema } from "./skill-definition.js";
import {
  parseSwarmMeta,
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

export interface Member {
  publicKey: string;
  role?: MemberRole;
  peerId: string;
  profileId: string;
  approvalId?: string | null;
  memberId?: string;
  encryptionKey?: string;
  requestId?: string;
  approval?: Envelope | null;
  pivotAuthority?: boolean;
}
function memberIsPivot(
  config: Organization,
  member: Member,
  profile: Profile,
): boolean {
  return config.v === 3
    ? member.role === "pivot" && profile.pivot !== false
    : profile.pivot === true;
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
export interface Profile extends PublicationPins {
  name: string;
  description?: string;
  addresses: string[];
  pivot?: boolean;
  updatedAt: string;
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
      version: 7;
      entryFile: string;
      typeFile: string;
    };
  };
}
export interface MembershipRequest {
  v: 2;
  requestedAt: string;
  configUrl: string;
  owner: string;
  member: string;
  role: MemberRole;
  signature: string;
}
interface LegacyMembershipRequest {
  v: 1;
  id: string;
  requestedAt: string;
  configUrl: string;
  scopeId: string;
  owner: string;
  name: string;
  member: string;
  encryptionKey: string;
  peerId: string;
  peerPublicKey: string;
  peerSignature: string;
  signature: string;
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
      onShutdown?: () => void;
      hasActiveWork?: () => boolean;
    },
  ) => Promise<() => Promise<void>>;
  inProcessMutex?: InProcessKeyedMutex;
  confirmPublication?: (url: string, root: string) => Promise<void>;
  requestPivotReceipt?: (
    pivot: { member: Member; profile: Profile },
    request: PivotReceiptRequest,
    signal: AbortSignal,
  ) => Promise<ScopeWriteReceipt>;
  store: IpfsStore;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  fetch?: typeof fetch;
  pointerService?: string;
  pointerApiKey?: string;
  state?: State;
  cacheTtl?: number;
  syncInterval?: number;
  forceRefresh?: boolean;
  diagnostic?: (text: string) => void;
  node?: KuboNode;
  sourcePeers?: readonly string[];
  finishRead?: () => Promise<void>;
  pivotSyncError?: string | null;
  pivotReadiness?: NetworkingSnapshot["readiness"];
  identity?: Identity;
  listen?: ListenMode;
  pivot?: boolean;
}
async function contextIdentity(
  context: SwarmContext,
  initialize = false,
): Promise<Identity> {
  context.identity ??= await accountIdentity(context.env, initialize);
  return context.identity;
}
interface LocalMembership {
  configUrl: string;
  owner: string;
  account: string;
  encryption?: EncryptionIdentity;
  request?: MembershipRequest | LegacyMembershipRequest;
  config?: Organization;
  secret?: MembershipSecret;
}
export async function inspectLocalMembership(
  input: unknown,
  account: string | undefined,
) {
  const value = object(input, "local membership");
  if (
    typeof value.configUrl !== "string" ||
    !isCanonicalPublicKey(value.owner) ||
    !isCanonicalPublicKey(value.account) ||
    value.account !== account
  )
    throw new HostError(
      "Stored membership is inconsistent with HOME identity.",
    );
  const configUrl = canonicalSwarmUrl(value.configUrl);
  if (configUrl !== value.configUrl)
    throw new HostError("Noncanonical membership URL.");
  let encryption: EncryptionIdentity | undefined;
  if (value.encryption !== undefined) {
    const rawEncryption = object(value.encryption, "encryption identity");
    if (
      typeof rawEncryption.privateKey !== "string" ||
      typeof rawEncryption.publicKey !== "string"
    )
      throw new HostError("Invalid encryption identity.");
    encryption = {
      privateKey: rawEncryption.privateKey,
      publicKey: rawEncryption.publicKey,
    };
    validateEncryptionIdentity(encryption);
  }
  let peer: string | undefined;
  if (value.request !== undefined) {
    const rawRequest = object(value.request, "Request");
    if (rawRequest.v === 1) {
      if (!encryption)
        throw new HostError("Legacy Request is missing encryption identity.");
      const request = await verifyLegacyRequest(value.request);
      if (
        request.configUrl !== configUrl ||
        request.member !== account ||
        request.owner !== value.owner ||
        request.encryptionKey !== encryption.publicKey
      )
        throw new HostError("Stored Request binding mismatch.");
      peer = request.peerId;
    } else {
      const request = await verifyRequest(value.request);
      if (
        request.configUrl !== configUrl ||
        request.member !== account ||
        request.owner !== value.owner
      )
        throw new HostError("Stored Request binding mismatch.");
      peer = peerId(account);
    }
  }
  const config =
    value.config === undefined
      ? undefined
      : parseOrganization(value.config, configUrl, false);
  if (config && config.owner !== value.owner)
    throw new HostError("Stored Owner binding mismatch.");
  if (value.secret !== undefined) {
    if (!config)
      throw new HostError("Stored secret has no configuration binding.");
    const member = config.members.find(
      (member) => member.publicKey === account,
    );
    if (!member)
      throw new HostError("Stored membership lacks its member binding.");
    const record = value as unknown as LocalMembership;
    await validateMembershipSecret(record, config, member);
    peer = member.peerId;
  }
  const c = coordinates(configUrl);
  return { configUrl, scope: nodeScope(c.service, c.scopeId), peer };
}
const cidField = { type: "string", minLength: 1, maxLength: 128 } as const;
export const artifactType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["value", "timestamp"],
    properties: {
      value: cidField,
      previous: cidField,
      timestamp: { type: "string", format: "date-time" },
    },
  },
};
export interface Artifact {
  value: string;
  previous?: string;
  timestamp: string;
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
function coordinates(configUrl: string): {
  service: string;
  scopeId: string;
  configId: string;
} {
  const url = new URL(canonicalSwarmUrl(configUrl));
  const [, , scopeId, configId] = url.pathname.split("/");
  return { service: url.origin, scopeId: scopeId!, configId: configId! };
}
const localName = (url: string) =>
  `${createHash("sha256").update(url).digest("hex")}.json`;
const nodeScope = (service: string, scopeId: string) =>
  createHash("sha256").update(`${service}/v1/${scopeId}`).digest("hex");
async function directory(context: SwarmContext): Promise<string> {
  return privateDirectory(context.stateDir, "swarm-credentials");
}
async function local(
  context: SwarmContext,
  configUrl: string,
): Promise<LocalMembership> {
  const value = await readPrivate<LocalMembership>(
    await directory(context),
    localName(configUrl),
  );
  const identity = await contextIdentity(context);
  if (
    !value ||
    value.configUrl !== configUrl ||
    value.account !== identity.publicKey
  )
    throw new HostError(
      "No local Request for this configuration and HOME identity. Run swarm request with a trusted Owner fingerprint.",
    );
  return value;
}
async function saveLocal(
  context: SwarmContext,
  membership: LocalMembership,
): Promise<void> {
  await writePrivate(
    await directory(context),
    localName(membership.configUrl),
    membership,
  );
}
export const LOCAL_SWARM_HOLD_OWNER = "local-swarm-head";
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

function rejectLocalSwarm(url: string, action: string): void {
  if (isLocalSwarm(url) || isReservedLocalHost(url)) {
    throw new HostError(
      `The built-in "${LOCAL_SWARM_ALIAS}" Swarm is a single-machine Swarm and does not support ${action}.`,
    );
  }
}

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
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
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

  if (context.store.supportsRetention) {
    await context.store.retain(LOCAL_SWARM_HOLD_OWNER, [root]);
    await context.store.confirmRetained(LOCAL_SWARM_HOLD_OWNER, [root]);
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
    if (!inserted && record.headCid !== root) {
      await context.store.retain(LOCAL_SWARM_HOLD_OWNER, [record.headCid]);
      await context.store.confirmRetained(LOCAL_SWARM_HOLD_OWNER, [
        record.headCid,
      ]);
    }
    await context.store.reconcile(LOCAL_SWARM_HOLD_OWNER, [record.headCid]);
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
  await refreshNamePins(context, LOCAL_SWARM_URL, header);
  return header;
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
      const valCid = await valueCid({ root });
      const now = new Date().toISOString();
      if (context.store.supportsRetention) {
        await context.store.retain(LOCAL_SWARM_HOLD_OWNER, [root]);
        await context.store.confirmRetained(LOCAL_SWARM_HOLD_OWNER, [root]);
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
          await context.store
            .reconcile(LOCAL_SWARM_HOLD_OWNER, [current.headCid])
            .catch(() => {});
        }
        throw new ScopeApiError(
          412,
          "cas_conflict",
          "Local Swarm HEAD changed concurrently; retry against the latest snapshot.",
          undefined,
        );
      }
      if (context.store.supportsRetention) {
        await context.store.reconcile(LOCAL_SWARM_HOLD_OWNER, [root]);
      }
      return {
        value: { root },
        cid: valCid,
      };
    },
    writeWithReceipt: () =>
      Promise.reject(
        new HostError(
          `The built-in "${LOCAL_SWARM_ALIAS}" Swarm is a single-machine Swarm and does not support Pivot receipt writes.`,
        ),
      ),
  };
}

function client(
  context: SwarmContext,
  service: string,
  identity?: Identity,
  secret?: MembershipSecret,
): ScopeClient {
  if (isReservedLocalHost(service)) {
    throw new HostError(
      `Refusing network request to reserved .invalid host (${service}) for the built-in "${LOCAL_SWARM_ALIAS}" Swarm.`,
    );
  }
  return new ScopeClient({
    service,
    ...(identity
      ? {
          signer: {
            ...identity,
            ...(secret ? { certificate: secret.certificate } : {}),
          },
        }
      : {}),
    ...(context.fetch ? { fetch: context.fetch } : {}),
    ...(context.pointerApiKey ? { apiKey: context.pointerApiKey } : {}),
  });
}
function parseOrganization(
  value: unknown,
  configUrl: string,
  wire = true,
): Organization {
  const data = object(value, "organization configuration");
  if (data.kind === "ipab-config-reservation")
    throw new HostError(
      "Swarm creation is initializing; the Owner must resume the saved creation operation.",
    );
  const { scopeId } = coordinates(configUrl);
  if (
    Object.keys(data).sort().join() !==
      "bootstrap,description,epoch,headId,members,name,owner,scopeId,v" ||
    (data.v !== 1 && data.v !== 2 && data.v !== 3) ||
    data.scopeId !== scopeId ||
    !isCanonicalPublicKey(data.owner) ||
    typeof data.name !== "string" ||
    data.name.length > 256 ||
    typeof data.description !== "string" ||
    data.description.length > 2048 ||
    typeof data.headId !== "string" ||
    !RESOURCE_ID_PATTERN.test(data.headId) ||
    typeof data.epoch !== "number" ||
    !Number.isSafeInteger(data.epoch) ||
    data.epoch < 1 ||
    !Array.isArray(data.bootstrap) ||
    data.bootstrap.length > 64 ||
    !Array.isArray(data.members) ||
    data.members.length < 1 ||
    data.members.length > 256
  )
    throw new HostError("Invalid Scope organization configuration.");
  const identities = new Set<string>(),
    peers = new Set<string>(),
    profiles = new Set<string>(),
    approvals = new Set<string>();
  const members: Member[] = [];
  for (const raw of data.members) {
    const member = object(raw, "member");
    if (data.v === 3) {
      const isOwner = member.publicKey === data.owner;
      const approvalId =
        member.approvalId === null
          ? null
          : typeof member.approvalId === "string"
            ? member.approvalId
            : undefined;
      const role =
        member.role === "ordinary" || member.role === "pivot"
          ? member.role
          : undefined;
      const keys = Object.keys(member).sort().join();
      const validKeys = wire
        ? keys === "approvalId,profileId,publicKey,role"
        : keys === "approvalId,profileId,publicKey,role" ||
          keys === "approvalId,peerId,profileId,publicKey,role";
      if (
        !validKeys ||
        !isCanonicalPublicKey(member.publicKey) ||
        !role ||
        typeof member.profileId !== "string" ||
        !RESOURCE_ID_PATTERN.test(member.profileId) ||
        approvalId === undefined ||
        (isOwner
          ? approvalId !== null
          : approvalId === null ||
            !RESOURCE_ID_PATTERN.test(approvalId) ||
            approvals.has(approvalId)) ||
        identities.has(member.publicKey) ||
        profiles.has(member.profileId)
      )
        throw new HostError(
          "Invalid or duplicate member/PeerID/profile binding.",
        );
      const derivedPeer = peerId(member.publicKey);
      if (!wire && member.peerId !== undefined && member.peerId !== derivedPeer)
        throw new HostError(
          "Invalid or duplicate member/PeerID/profile binding.",
        );
      identities.add(member.publicKey);
      peers.add(derivedPeer);
      profiles.add(member.profileId);
      if (approvalId !== null) approvals.add(approvalId);
      members.push({
        publicKey: member.publicKey,
        role,
        peerId: derivedPeer,
        profileId: member.profileId,
        approvalId,
      });
      continue;
    }
    if (
      Object.keys(member)
        .filter((key) => key !== "memberId" && key !== "pivotAuthority")
        .sort()
        .join() !==
        "approval,encryptionKey,peerId,profileId,publicKey,requestId" ||
      (member.memberId !== undefined &&
        (typeof member.memberId !== "string" ||
          !RESOURCE_ID_PATTERN.test(member.memberId))) ||
      (member.pivotAuthority !== undefined &&
        typeof member.pivotAuthority !== "boolean") ||
      !isCanonicalPublicKey(member.publicKey) ||
      typeof member.encryptionKey !== "string" ||
      member.encryptionKey.length > 256 ||
      typeof member.peerId !== "string" ||
      typeof member.profileId !== "string" ||
      !RESOURCE_ID_PATTERN.test(member.profileId) ||
      typeof member.requestId !== "string" ||
      !POINTER_ID_PATTERN.test(member.requestId) ||
      identities.has(member.publicKey) ||
      peers.has(member.peerId) ||
      profiles.has(member.profileId)
    )
      throw new HostError(
        "Invalid or duplicate member/PeerID/profile binding.",
      );
    identities.add(member.publicKey);
    peers.add(member.peerId);
    profiles.add(member.profileId);
    members.push({
      ...(typeof member.memberId === "string"
        ? { memberId: member.memberId }
        : {}),
      ...(typeof member.pivotAuthority === "boolean"
        ? { pivotAuthority: member.pivotAuthority }
        : {}),
      publicKey: member.publicKey,
      encryptionKey: member.encryptionKey,
      peerId: member.peerId,
      profileId: member.profileId,
      requestId: member.requestId,
      approval:
        member.approval === null ? null : parseEnvelope(member.approval),
    });
  }
  if (!identities.has(data.owner))
    throw new HostError("Owner must remain an organization member.");
  const bootstrap: string[] = [];
  for (const address of data.bootstrap) {
    if (typeof address !== "string")
      throw new HostError("Invalid bootstrap address.");
    validateAddress(address);
    if (![...peers].some((peer) => address.endsWith(`/p2p/${peer}`)))
      throw new HostError("Bootstrap address is not a member PeerID.");
    bootstrap.push(address);
  }
  return {
    v: data.v,
    scopeId,
    owner: data.owner,
    name: data.name,
    description: data.description,
    headId: data.headId,
    epoch: data.epoch,
    bootstrap,
    members,
  };
}
function parseProfile(value: unknown, expectedPeer: string): Profile {
  const data = object(value, "member profile");
  if (
    Object.keys(data).some(
      (key) =>
        ![
          "addresses",
          "name",
          "description",
          "updatedAt",
          "pivot",
          "publicationPin",
          "publicationPins",
        ].includes(key),
    ) ||
    (data.pivot !== undefined && typeof data.pivot !== "boolean") ||
    typeof data.name !== "string" ||
    data.name.length > 256 ||
    (data.description !== undefined &&
      (typeof data.description !== "string" ||
        data.description.length > 2048)) ||
    typeof data.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(data.updatedAt)) ||
    !Array.isArray(data.addresses) ||
    data.addresses.length > 16
  )
    throw new HostError("Invalid public member profile.");
  const addresses: string[] = [];
  for (const address of data.addresses) {
    if (typeof address !== "string")
      throw new HostError("Invalid member address.");
    validateAddress(address, expectedPeer);
    addresses.push(address);
  }
  return {
    name: data.name,
    ...(typeof data.description === "string"
      ? { description: data.description }
      : {}),
    addresses,
    ...(typeof data.pivot === "boolean" ? { pivot: data.pivot } : {}),
    ...parsePublicationPins(data),
    updatedAt: data.updatedAt,
  };
}
async function memberDirectory(
  context: SwarmContext,
  url: string,
  config: Organization,
) {
  const c = coordinates(url),
    api = client(context, c.service);
  const members = await boundedMap(config.members, async (member) => {
    const profile = parseProfile(
      (await api.read(c.scopeId, member.profileId)).value,
      member.peerId,
    );
    return { member, profile };
  });
  return members;
}
async function localObservations(
  context: SwarmContext,
  url: string,
  config: Organization,
) {
  try {
    const account =
      context.identity?.publicKey ??
      (await networkingAccount(context.stateDir, url));
    const self = config.members.find((member) => member.publicKey === account);
    if (!self || !account)
      throw new HostError(
        "No bound local daemon observations; run ipab daemon after normal membership activation.",
      );
    const c = coordinates(url);
    const local = await readNetworkingSnapshot(
      context.stateDir,
      url,
      networkingBinding(url, account, config),
      nodeScope(c.service, config.scopeId),
      config.epoch,
      self.peerId,
    );
    return {
      account:
        context.identity?.publicKey ?? (local.snapshot ? account : undefined),
      local,
    };
  } catch (cause) {
    return {
      account: context.identity?.publicKey,
      local: {
        status: "unavailable",
        updatedAt: null,
        verifiedAt: null,
        error: message(cause),
        snapshot: null,
      } satisfies LocalObservations,
    };
  }
}
function observationSummary(local: LocalObservations) {
  return {
    status: local.status,
    updatedAt: local.updatedAt,
    verifiedAt: local.verifiedAt,
    error: local.error,
  };
}
interface InspectionSnapshot {
  v: 1;
  configUrl: string;
  updatedAt: number;
  config: Organization;
  directory: Awaited<ReturnType<typeof memberDirectory>>;
  head: { root: string; cid: string; update?: VariableUpdate };
}
function parseInspection(input: unknown, url: string): InspectionSnapshot {
  const data = object(input, "Swarm inspection cache");
  if (
    Object.keys(data).sort().join() !==
      "config,configUrl,directory,head,updatedAt,v" ||
    data.v !== 1 ||
    data.configUrl !== url ||
    typeof data.updatedAt !== "number" ||
    !Number.isSafeInteger(data.updatedAt) ||
    data.updatedAt < 0 ||
    data.updatedAt > 8_640_000_000_000_000 ||
    !Array.isArray(data.directory) ||
    data.directory.length > 256
  )
    throw new HostError(
      "Invalid Swarm inspection cache; retry with --refresh.",
    );
  const config = parseOrganization(data.config, url, false);
  if (
    config.members.some(
      (member) => !/^[A-Za-z0-9]{32,128}$/.test(member.peerId),
    )
  )
    throw new HostError("Invalid cached member PeerID; use --refresh.");
  if (data.directory.length !== config.members.length)
    throw new HostError(
      "Incomplete Swarm inspection directory; use --refresh.",
    );
  const directory = data.directory.map((input: unknown, index) => {
    const entry = object(input, "cached directory entry");
    const member = config.members[index]!;
    if (
      Object.keys(entry).sort().join() !== "member,profile" ||
      JSON.stringify(entry.member) !== JSON.stringify(member)
    )
      throw new HostError("Cached member binding mismatch; use --refresh.");
    return { member, profile: parseProfile(entry.profile, member.peerId) };
  });
  const head = object(data.head, "cached HEAD");
  if (
    !["cid,root", "cid,root,update"].includes(
      Object.keys(head).sort().join(),
    ) ||
    typeof head.root !== "string" ||
    typeof head.cid !== "string" ||
    exactCid(head.root) !== head.root ||
    exactCid(head.cid) !== head.cid
  )
    throw new HostError("Invalid cached HEAD; use --refresh.");
  return {
    v: 1,
    configUrl: url,
    updatedAt: data.updatedAt,
    config,
    directory,
    head: {
      root: head.root,
      cid: head.cid,
      ...(head.update === undefined
        ? {}
        : {
            update: parseVariableUpdate(head.update, {
              scopeId: config.scopeId,
              variableId: config.headId,
              cid: head.cid,
            }),
          }),
    },
  };
}
async function inspection(context: SwarmContext, url: string, refresh = false) {
  canonicalSwarmUrl(url);
  const parent = join(context.stateDir, "swarm-inspections");
  const name = `${createHash("sha256").update(url).digest("hex")}.json`;
  const saved = refresh
    ? undefined
    : await readPrivate<unknown>(parent, name, [
        { path: parent, directory: true },
      ]);
  let snapshot: InspectionSnapshot;
  if (saved === undefined) {
    snapshot = await withSwarmLock(
      context,
      await privateDirectory(context.stateDir, "swarm-inspections"),
      async () => {
        const { config, variable } = await fetchConfig(context, url);
        const directory = await memberDirectory(context, url, config);
        const c = coordinates(url);
        const head = headValue(
          await client(context, c.service).read(c.scopeId, config.headId),
        );
        const confirmed = await fetchConfig(context, url);
        if (
          variable.cid !== confirmed.variable.cid ||
          JSON.stringify(config) !== JSON.stringify(confirmed.config)
        )
          throw new HostError(
            "Swarm configuration changed during inspection; retry --refresh.",
          );
        // Inspection persists only public declarations, never approval envelopes.
        const publicConfig =
          config.v === 3
            ? config
            : {
                ...config,
                members: config.members.map((member) => ({
                  ...member,
                  approval: null,
                })),
              };
        const fresh = parseInspection(
          {
            v: 1,
            configUrl: url,
            updatedAt: Date.now(),
            config: publicConfig,
            directory: directory.map(({ profile }, index) => ({
              member: publicConfig.members[index],
              profile,
            })),
            head: {
              root: head.root,
              cid: head.cid,
              ...(head.update ? { update: head.update } : {}),
            },
          },
          url,
        );
        if (Buffer.byteLength(JSON.stringify(fresh)) > 2 * 1024 * 1024)
          throw new HostError("Swarm inspection snapshot is oversized.");
        await writePrivate(parent, name, fresh);
        return fresh;
      },
    );
  } else {
    snapshot = parseInspection(saved, url);
  }
  const age = Date.now() - snapshot.updatedAt;
  return {
    ...snapshot,
    cache: {
      source: saved === undefined ? ("network" as const) : ("cache" as const),
      updatedAt: new Date(snapshot.updatedAt).toISOString(),
      freshness:
        age >= 0 && age < (context.cacheTtl ?? 300) * 1000
          ? ("current" as const)
          : ("stale" as const),
    },
  };
}
export async function swarmMembers(
  context: SwarmContext,
  url: string,
  refresh = false,
) {
  if (isLocalSwarm(url)) {
    const headRecord = withState(context, (state) => state.localSwarmHead());
    return {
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
    };
  }
  const { config, directory, cache } = await inspection(context, url, refresh);
  const observations = await localObservations(context, url, config);
  const members = directory.map(({ member, profile }) => {
    const pivot = memberIsPivot(config, member, profile);
    return {
      publicKey: member.publicKey,
      role: member.publicKey === config.owner ? "owner" : "member",
      name: profile.name,
      description: profile.description ?? "",
      pivot,
      localStatus: pivotLocalStatus(
        pivot,
        member.publicKey === observations.account,
        profile.addresses,
        member.peerId,
        observations.local,
      ),
      peerId: member.peerId,
      updatedAt: profile.updatedAt,
    };
  });
  return {
    configUrl: url,
    members,
    cache,
    local: observationSummary(observations.local),
  };
}

export async function swarmNetworking(
  context: SwarmContext,
  url: string,
  config: Organization,
  directory?: Awaited<ReturnType<typeof memberDirectory>>,
  currentHeadCid?: string,
) {
  rejectLocalSwarm(url, "swarm networking");
  directory ??= (await inspection(context, url)).directory;
  const { account, local } = await localObservations(context, url, config);
  const saved = local.snapshot?.connections;
  const observedAt =
    saved?.observedAt == null ? null : new Date(saved.observedAt).toISOString();
  const connectionError =
    local.status !== "current"
      ? (local.error ?? "Daemon observations are not current.")
      : saved === undefined || saved.observedAt === null
        ? "No daemon connection snapshot; run ipab daemon."
        : saved.error;
  const connections = saved?.peers ?? [];
  const freshness =
    connectionError || !saved?.observedAt
      ? observedAt
        ? ("stale" as const)
        : ("unavailable" as const)
      : Date.now() - saved.observedAt > 90_000
        ? ("stale" as const)
        : ("current" as const);
  const currentConnections = freshness === "current";
  return {
    daemon: observationSummary(local),
    connections: {
      observedAt,
      error: connectionError,
      peers: connections,
      freshness,
    },
    pivots: directory
      .filter(({ member, profile }) => memberIsPivot(config, member, profile))
      .map(({ member, profile }) => {
        const localStatus = pivotLocalStatus(
          true,
          member.publicKey === account,
          profile.addresses,
          member.peerId,
          local,
        );
        const observation = local.snapshot?.pivots.find(
          (entry) => entry.peerId === member.peerId,
        );
        const matching =
          observation &&
          JSON.stringify(observation.addresses) ===
            JSON.stringify([...new Set(profile.addresses)].sort());
        const current = local.status === "current" && matching;
        const actual = connections.filter(
          (entry) => entry.peerId === member.peerId,
        );
        const probeFreshness: LocalObservations["status"] =
          matching && observation.probedAt !== null
            ? current && Date.now() - observation.probedAt <= 90_000
              ? "current"
              : "stale"
            : "unavailable";
        const connectionStatus:
          "self" | "unknown" | "direct" | "relay" | "disconnected" =
          member.publicKey === account
            ? "self"
            : !currentConnections
              ? "unknown"
              : actual.some((entry) => entry.transport === "direct")
                ? "direct"
                : actual.length
                  ? "relay"
                  : "disconnected";
        const readiness = local.snapshot?.readiness?.[member.peerId];
        const readinessCurrent =
          local.status === "current" &&
          readiness &&
          Date.now() - readiness.observedAt <= 90_000;
        return {
          publicKey: member.publicKey,
          name: profile.name,
          peerId: member.peerId,
          pivot: true as const,
          addresses: profile.addresses,
          localStatus,
          selected:
            localStatus === "unknown" ? null : localStatus === "selected",
          failures: matching ? observation.failures : null,
          retryAt:
            matching && observation.retryAt > 0
              ? new Date(observation.retryAt).toISOString()
              : null,
          probe: {
            result: matching ? observation.probe : ("unknown" as const),
            at:
              matching && observation.probedAt !== null
                ? new Date(observation.probedAt).toISOString()
                : null,
            error: matching ? observation.error : null,
            freshness: probeFreshness,
          },
          connection: {
            status: connectionStatus,
            observedAt,
            error: connectionError,
            freshness,
            addresses: actual.map((entry) => entry.address),
          },
          readiness: {
            status: !readinessCurrent
              ? "unknown"
              : !readiness.status
                ? "unreachable"
                : readiness.status.ready &&
                    readiness.status.headCid === currentHeadCid
                  ? "ready"
                  : "not-ready",
            observedAt: readiness
              ? new Date(readiness.observedAt).toISOString()
              : null,
            headCid: readiness?.status?.headCid ?? null,
            indexedHeadCid: readiness?.status?.indexedHeadCid ?? null,
            error: readiness?.error ?? readiness?.status?.syncError ?? null,
          },
        };
      }),
  };
}
export async function inspectSwarmStatus(
  context: SwarmContext,
  url: string,
  refresh = false,
) {
  if (isLocalSwarm(url)) {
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
    const templatePrefix = `${meta.templatePath}/`;
    const globalSkillPrefix = meta.skillPath
      ? `${meta.skillPath}/global/`
      : undefined;
    const typeSkillPrefix = meta.skillPath
      ? `${meta.skillPath}/types/`
      : undefined;
    const registryPrefix = `${meta.registryPath}/`;
    let templates = 0;
    let globalSkills = 0;
    let typeSkills = 0;
    let registrations = 0;
    for (const entry of walked.entries) {
      if (entry.name.startsWith(templatePrefix)) templates++;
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
  const { config, directory, head, cache } = await inspection(
    context,
    url,
    refresh,
  );
  const writer = directory.find(
    ({ member }) => member.publicKey === head.update?.subject,
  );
  return {
    config,
    head,
    lastWriter: head.update
      ? {
          ...head.update,
          name: writer?.profile.name ?? null,
          peerId: writer?.member.peerId ?? null,
        }
      : null,
    cache,
    state: {
      status: "unavailable" as const,
      error:
        "State content is not fetched or verified by inspection; use get ipab:/// to obtain the State Bundle.",
    },
    networking: await swarmNetworking(
      context,
      url,
      config,
      directory,
      head.root,
    ),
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
  if (changes.name !== undefined && changes.description !== undefined)
    return {
      publicKey: identity.publicKey,
      name: changes.name,
      description: changes.description,
      updatedAt: null,
    };
  const legacy: Profile[] = [];
  for (const entry of withState(context, (state) => state.swarms())) {
    const { config } = await fetchConfig(context, entry.cid);
    const self = config.members.find(
      (member) => member.publicKey === identity.publicKey,
    );
    if (!self) continue; // Pending requests have no public profile yet.
    const c = coordinates(entry.cid);
    legacy.push(
      parseProfile(
        (await client(context, c.service).read(c.scopeId, self.profileId))
          .value,
        self.peerId,
      ),
    );
  }
  const field = (key: "name" | "description") => {
    if (changes[key] !== undefined) return changes[key];
    const values = new Set(legacy.map((profile) => profile[key] ?? ""));
    if (values.size > 1)
      throw new HostError(
        `Legacy Swarm profiles disagree on ${key}. Run ipab profile --${key} TEXT to choose your account-wide value; no profile has been saved.`,
      );
    return values.values().next().value ?? "";
  };
  return {
    publicKey: identity.publicKey,
    name: field("name"),
    description: field("description"),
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
async function syncAccountProfile(
  context: SwarmContext,
  record: LocalMembership,
  personal: AccountProfile,
  fetched?: { profile: Profile; cid: string },
): Promise<Profile> {
  const identity = await contextIdentity(context),
    c = coordinates(record.configUrl);
  const self = record.config!.members.find(
    (member) => member.publicKey === identity.publicKey,
  )!;
  const api = client(
    context,
    c.service,
    identity,
    identity.publicKey === record.owner ? undefined : record.secret,
  );
  let existing = fetched;
  if (!existing) {
    const variable = await api.read(c.scopeId, self.profileId);
    existing = {
      profile: parseProfile(variable.value, self.peerId),
      cid: variable.cid,
    };
  }
  const old = existing.profile;
  if (old.name === personal.name && old.description === personal.description)
    return old;
  const profile = {
    ...old,
    name: personal.name,
    description: personal.description,
    updatedAt: new Date().toISOString(),
  };
  await api.write(c.scopeId, self.profileId, profile, existing.cid, uniqueId());
  return profile;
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
      `Personal profile local persistence failed: ${message(cause)}. No Swarm synchronization was attempted.`,
    );
  }
  const swarms: { configUrl: string; synchronized: boolean; error?: string }[] =
    [];
  for (const entry of withState(context, (state) => state.swarms())) {
    try {
      const record = await approvedMembership(context, entry.cid);
      await syncAccountProfile(context, record, profile);
      swarms.push({ configUrl: entry.cid, synchronized: true });
    } catch (cause) {
      swarms.push({
        configUrl: entry.cid,
        synchronized: false,
        error: message(cause),
      });
    }
  }
  return { profile, localPersisted: true, swarms };
}
async function fetchConfig(
  context: SwarmContext,
  configUrl: string,
  signal?: AbortSignal,
): Promise<{ config: Organization; variable: Variable }> {
  rejectLocalSwarm(configUrl, "remote configuration fetch");
  const c = coordinates(configUrl),
    api = client(context, c.service);
  const options = signal ? { signal } : {};
  const [variable, scope] = await Promise.all([
    api.read(c.scopeId, c.configId, options),
    api.send<{ owner: string }>("GET", c.scopeId, "", undefined, options),
  ]);
  const raw = object(variable.value, "organization configuration");
  if (scope.owner !== raw.owner)
    throw new HostError(
      "Organization Owner does not match the immutable Scope trust root.",
    );
  if (raw.v === 2) {
    if (
      !Array.isArray(raw.members) ||
      raw.members.length < 1 ||
      raw.members.length > 256
    )
      throw new HostError("Invalid organization member directory.");
    const ids = new Set<string>(),
      identities = new Set<string>();
    const directory = raw.members.map((item: unknown) => {
      const member = object(item, "member directory entry");
      if (
        Object.keys(member).sort().join() !== "memberId,publicKey" ||
        !isCanonicalPublicKey(member.publicKey) ||
        typeof member.memberId !== "string" ||
        !RESOURCE_ID_PATTERN.test(member.memberId) ||
        ids.has(member.memberId) ||
        identities.has(member.publicKey)
      )
        throw new HostError("Invalid or duplicate member directory entry.");
      ids.add(member.memberId);
      identities.add(member.publicKey);
      return { publicKey: member.publicKey, memberId: member.memberId };
    });
    const members = await boundedMap(directory, async (entry) => {
      const member = object(
        (await api.read(c.scopeId, entry.memberId, options)).value,
        "member record",
      );
      if (member.publicKey !== entry.publicKey)
        throw new HostError(
          "Member record does not match its directory identity.",
        );
      return { ...member, memberId: entry.memberId };
    });
    return {
      config: parseOrganization({ ...raw, members }, configUrl),
      variable,
    };
  }
  return { config: parseOrganization(raw, configUrl), variable };
}
async function boundedMap<T, U>(
  items: readonly T[],
  operation: (item: T) => Promise<U>,
): Promise<U[]> {
  const results: U[] = [];
  for (let offset = 0; offset < items.length; offset += 16) {
    const batch = await Promise.allSettled(
      items.slice(offset, offset + 16).map(operation),
    );
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}
function configValue(config: Organization): unknown {
  if (config.v === 1) return config;
  if (config.v === 3) {
    return {
      ...config,
      members: config.members.map((member) => {
        const isOwner = member.publicKey === config.owner;
        const role: MemberRole = member.role ?? "ordinary";
        if (isOwner) {
          if (member.approvalId !== null)
            throw new HostError("Owner must not have an approval variable.");
          return {
            publicKey: member.publicKey,
            role,
            profileId: member.profileId,
            approvalId: null,
          };
        }
        if (typeof member.approvalId !== "string")
          throw new HostError("Member directory is missing its approval ID.");
        return {
          publicKey: member.publicKey,
          role,
          profileId: member.profileId,
          approvalId: member.approvalId,
        };
      }),
    };
  }
  return {
    ...config,
    members: config.members.map((member) => {
      if (!member.memberId)
        throw new HostError("Member directory is missing its record ID.");
      return { publicKey: member.publicKey, memberId: member.memberId };
    }),
  };
}
async function createApprovalRecord(
  api: ScopeClient,
  scopeId: string,
  approval: ApprovalEnvelopeV2,
  key: string,
): Promise<string> {
  return (await api.create(scopeId, approval, key)).id;
}
async function retireVariable(
  api: ScopeClient,
  scopeId: string,
  variableId: string,
  keyPrefix: string,
): Promise<void> {
  for (const action of ["freeze", "delete"] as const) {
    try {
      if (action === "freeze")
        await api.freeze(scopeId, variableId, `${keyPrefix}.freeze`);
      else await api.delete(scopeId, variableId, `${keyPrefix}.delete`);
    } catch (cause) {
      if (!(cause instanceof ScopeApiError) || cause.status !== 410)
        throw cause;
    }
  }
}
async function verifyMemberCertificate(
  certificate: ScopeCertificate,
  owner: string,
  service: string,
  scopeId: string,
  headId: string,
  profileId: string,
  subject: string,
): Promise<void> {
  await verifyScopeCertificate(
    certificate,
    owner,
    service,
    scopeId,
    profileId,
    subject,
  );
  if (!certificate.body.write.every((id) => id === profileId || id === headId))
    throw new HostError(
      "Membership package may grant only this member's profile and optionally HEAD.",
    );
}
function binding(
  configUrl: string,
  config: Pick<Organization, "scopeId" | "owner" | "headId" | "epoch">,
  member: Pick<Member, "publicKey" | "peerId" | "profileId">,
  requestId: string,
  encryptionKey: string,
): EnvelopeBinding {
  return {
    configUrl,
    scopeId: config.scopeId,
    owner: config.owner,
    member: member.publicKey,
    requestId,
    peerId: member.peerId,
    profileId: member.profileId,
    headId: config.headId,
    epoch: config.epoch,
    encryptionKey,
  };
}
async function validateMembershipSecret(
  record: LocalMembership,
  config: Organization,
  member: Member,
): Promise<void> {
  const secret = record.secret;
  if (
    !secret ||
    typeof secret.swarmKey !== "string" ||
    !/^[a-f0-9]{64}$/.test(secret.swarmKey)
  )
    throw new HostError(
      "Invalid approved Swarm key; preserve the original Request.",
    );
  if (record.account !== config.owner) {
    const c = coordinates(record.configUrl);
    await verifyMemberCertificate(
      secret.certificate,
      config.owner,
      c.service,
      c.scopeId,
      config.headId,
      member.profileId,
      record.account,
    );
    if (config.v === 3 && member.role === "ordinary") {
      if (secret.certificate.body.write.length !== 1)
        throw new HostError(
          "Ordinary membership package must grant only this member's profile (not HEAD).",
        );
    } else if (config.v === 3 && member.role === "pivot") {
      if (!secret.certificate.body.write.includes(config.headId))
        throw new HostError(
          "Pivot membership package must grant HEAD and this member's profile.",
        );
    }
  }
}
async function privateSource(
  context: SwarmContext,
  record: LocalMembership,
  signal?: AbortSignal,
  candidates?: PivotCandidates,
) {
  rejectLocalSwarm(record.configUrl, "private Kubo networking");
  const config = record.config!,
    secret = record.secret!;
  const identity = await contextIdentity(context);
  const self = config.members.find(
    (member) => member.publicKey === identity.publicKey,
  );
  if (!self)
    throw new HostError(
      "This identity was removed. Make a new Request only after Owner confirmation.",
    );
  const c = coordinates(record.configUrl);
  if (identity.publicKey !== config.owner) {
    await verifyMemberCertificate(
      secret.certificate,
      config.owner,
      c.service,
      c.scopeId,
      config.headId,
      self.profileId,
      identity.publicKey,
    );
    if (
      config.v === 3 &&
      self.role === "pivot" &&
      !secret.certificate.body.write.includes(config.headId)
    )
      throw new HostError(
        "Pivot membership package must grant HEAD and this member's profile.",
      );
  }
  const personal = await storedAccountProfile(context);
  const addresses = new Map<string, readonly string[]>();
  const observationErrors: string[] = [];
  const api = client(context, c.service);
  let selfProfile: { profile: Profile; cid: string } | undefined;
  const profiles = await boundedMap(config.members, async (member) => {
    try {
      return await api.read(
        c.scopeId,
        member.profileId,
        signal ? { signal } : {},
      );
    } catch (cause) {
      signal?.throwIfAborted();
      if (!candidates) throw cause;
      observationErrors.push(`Profile ${member.peerId}: ${message(cause)}`);
      context.diagnostic?.(
        `Pivot profile refresh ${member.peerId} failed; retaining last-known approved candidate: ${message(cause)}`,
      );
      return undefined;
    }
  });
  for (const [index, member] of config.members.entries()) {
    const profile = profiles[index];
    if (!profile) {
      const known = candidates?.known(member.peerId);
      if (known) addresses.set(member.peerId, known);
      continue;
    }
    const value = parseProfile(profile.value, member.peerId);
    if (member.publicKey === identity.publicKey)
      selfProfile = { profile: value, cid: profile.cid };
    if (memberIsPivot(config, member, value) && member.peerId !== self.peerId)
      addresses.set(member.peerId, value.addresses);
  }
  if (personal && selfProfile) {
    selfProfile.profile = await syncAccountProfile(
      context,
      record,
      personal,
      selfProfile,
    );
    selfProfile.cid = await valueCid(selfProfile.profile);
  }
  candidates?.reconcile(addresses);
  const active = candidates?.active() ?? addresses;
  if (!candidates) {
    try {
      const observed = await readNetworkingSnapshot(
        context.stateDir,
        record.configUrl,
        networkingBinding(record.configUrl, identity.publicKey, config),
        nodeScope(c.service, config.scopeId),
        config.epoch,
        self.peerId,
      );
      if (observed.status === "current")
        for (const pivot of observed.snapshot!.pivots)
          if (
            pivot.retryAt > Date.now() &&
            JSON.stringify(
              [...new Set(active.get(pivot.peerId) ?? [])].sort(),
            ) === JSON.stringify(pivot.addresses)
          )
            active.delete(pivot.peerId);
    } catch (cause) {
      context.diagnostic?.(
        `Local daemon observations could not be read: ${message(cause)}`,
      );
    }
  }
  const desired = memberPeers(self.peerId, active, []);
  const pivot = context.pivot ?? selfProfile?.profile.pivot ?? false;
  signal?.throwIfAborted();
  const node = await startNode(
    context.stateDir,
    nodeScope(c.service, config.scopeId),
    secret.swarmKey,
    config.epoch,
    context.listen,
    {
      self: self.peerId,
      peers: desired,
      pivot,
      ...(signal ? { signal } : {}),
      ...(config.v === 3 ? { identity } : {}),
    },
  );
  if (node.peerId !== self.peerId)
    throw new HostError(
      "Approved PeerID differs from this local Request's Kubo identity.",
    );
  const peers = desired.flatMap(({ ID, Addrs }) =>
    Addrs.map((addr) => `${addr}/p2p/${ID}`),
  );
  signal?.throwIfAborted();
  if (pivot && !node.addresses.length && !selfProfile?.profile.addresses.length)
    context.diagnostic?.(
      "Pivot has no IPv4 candidates. Connect an interface or set manual candidates with swarm profile --address.",
    );
  if (selfProfile) {
    const dir = await directory(context);
    const preference = `pivot-${localName(record.configUrl)}`;
    const saved = await readPrivate<{ manual: string[] }>(dir, preference);
    const manual = saved?.manual ?? selfProfile.profile.addresses;
    for (const address of manual) validateAddress(address, self.peerId);
    if (!saved && pivot) await writePrivate(dir, preference, { manual });
    const published = pivot
      ? [...new Set([...manual, ...node.addresses])].slice(0, 16).sort()
      : manual;
    if (pivot && new Set([...manual, ...node.addresses]).size > 16)
      context.diagnostic?.(
        "Pivot profile is capped at 16 candidates; manual hints take priority over interface snapshots.",
      );
    if (
      selfProfile.profile.pivot === pivot &&
      JSON.stringify([...selfProfile.profile.addresses].sort()) ===
        JSON.stringify(published)
    )
      return {
        node,
        peers,
        pivot,
        selectedPeers: desired.map(({ ID }) => ID),
        observationError: observationErrors.length
          ? observationErrors.join("; ")
          : null,
        source: kuboSource(
          node,
          peers,
          context.diagnostic,
          context.env.IPAB_SWARM_DIAL_DEBUG === "1",
        ),
      };
    const writer = client(
      context,
      c.service,
      identity,
      identity.publicKey === config.owner ? undefined : secret,
    );
    const profile = {
      ...selfProfile.profile,
      pivot,
      addresses: published,
      updatedAt: new Date().toISOString(),
    };
    await writer.write(
      c.scopeId,
      self.profileId,
      profile,
      selfProfile.cid,
      uniqueId(),
      signal ? { signal } : {},
    );
  }
  return {
    node,
    peers,
    pivot,
    selectedPeers: desired.map(({ ID }) => ID),
    observationError: observationErrors.length
      ? observationErrors.join("; ")
      : null,
    source: kuboSource(
      node,
      peers,
      context.diagnostic,
      context.env.IPAB_SWARM_DIAL_DEBUG === "1",
    ),
  };
}
const pivotReadinessRefreshIntervalMs = 45_000;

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
      let knownAliases = new Map<string, string | null>();
      const sessions = new Map<
        string,
        {
          context: SwarmContext;
          candidates: PivotCandidates;
          nextDiscovery: number;
          nextSync: number;
          nextReplication?: number;
          nextPivotSync?: number;
          healthy: number;
          record?: LocalMembership;
          node?: KuboNode;
          selected: Set<string>;
          verifiedAt: number | null;
          updatedAt: number | null;
          running: boolean;
          error: string | null;
          connections?: NetworkingSnapshot["connections"];
          pivot?: boolean;
          sync: DaemonSyncState;
          pivotServer?: {
            server: PivotServer;
            nodeApi: string;
            epoch: number;
            headId: string;
            listening: boolean;
          };
        }
      >();
      const collectSecrets = (
        session?: NonNullable<ReturnType<typeof sessions.get>>,
      ): (string | undefined)[] => {
        const secrets: (string | undefined)[] = [
          context.identity?.privateKey,
          context.pointerApiKey,
        ];
        if (session) {
          secrets.push(
            session.record?.secret?.swarmKey,
            session.node?.auth,
            session.context.identity?.privateKey,
            session.context.pointerApiKey,
          );
        } else {
          for (const entry of sessions.values())
            secrets.push(
              entry.record?.secret?.swarmKey,
              entry.node?.auth,
              entry.context.identity?.privateKey,
              entry.context.pointerApiKey,
            );
        }
        return secrets;
      };
      const telemetry = new DaemonTelemetry({
        env: context.env,
        logPath: join(context.stateDir, "swarm-daemon", telemetryLogFilename),
        secrets: () => collectSecrets(),
      });
      const [
        { builtinContent },
        { DaemonService, KeyedMutex, createDaemonApiHandler },
        { DaemonMcpServer, createDaemonMcpHandler },
      ] = await Promise.all([
        import("./builtins.js"),
        import("./daemon-api.js"),
        import("./daemon-mcp.js"),
      ]);
      const ownsDaemonState = !context.state;
      const builtins = ownsDaemonState ? await builtinContent() : undefined;
      const daemonState =
        context.state ??
        new State(context.stateDir, builtins?.pins ?? [], context.env, (db) =>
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
      const redact = (
        error: string | null,
        session?: NonNullable<ReturnType<typeof sessions.get>>,
      ): string | null =>
        error === null
          ? null
          : redactDaemonText(error, collectSecrets(session));
      const emitDiagnostic = (text: string) => {
        logBuffer.push(text, collectSecrets());
        context.diagnostic?.(text);
      };
      const dirtyDiscovery = new Set<string>();
      const wakeState = { dirtyAllDiscovery: false, wakeRequested: false };
      let wakeSleep: (() => void) | undefined;
      const wakeDaemonLoop = (url?: string) => {
        if (url) dirtyDiscovery.add(url);
        else wakeState.dirtyAllDiscovery = true;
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
        const urls = [...new Set([...knownAliases.keys(), ...sessions.keys()])];
        const swarms: DaemonSwarmStatus[] = urls.map((url) => {
          const session = sessions.get(url);
          const record = session?.record;
          const config = record?.config;
          const self = config?.members.find(
            (member) => member.publicKey === record?.account,
          );
          const pivots = session
            ? [...session.candidates.observations()].map(([id, value]) => ({
                peerId: id,
                selected: session.selected.has(id),
                probe: value.probe,
                probedAt:
                  value.probedAt === null
                    ? null
                    : new Date(value.probedAt).toISOString(),
                failures: value.failures,
                retryAt:
                  value.retryAt > 0
                    ? new Date(value.retryAt).toISOString()
                    : null,
                cooldown: value.retryAt > now,
                addresses: [...value.addresses],
                error: redact(value.error, session),
              }))
            : [];
          const connections = session?.connections
            ? {
                observedAt:
                  session.connections.observedAt === null
                    ? null
                    : new Date(session.connections.observedAt).toISOString(),
                error: redact(session.connections.error, session),
                peers: session.connections.peers.map((peer) => ({ ...peer })),
              }
            : {
                observedAt: null,
                error: null,
                peers: [],
              };
          const syncState = session?.sync ?? emptySyncState();
          return {
            url,
            alias: knownAliases.get(url) ?? null,
            name: config?.name ?? null,
            scopeId: config?.scopeId ?? null,
            epoch: config?.epoch ?? null,
            account: record?.account ?? null,
            peerId: self?.peerId ?? null,
            role:
              session?.pivot === true
                ? "pivot"
                : session?.pivot === false
                  ? "member"
                  : "unknown",
            running: Boolean(session?.running),
            receiptRpc: {
              active: Boolean(session?.pivotServer?.listening),
              protocol: pivotReceiptProtocol,
              epoch: session?.pivotServer?.epoch ?? null,
              headId: session?.pivotServer?.headId ?? null,
            },
            updatedAt:
              session?.updatedAt != null
                ? new Date(session.updatedAt).toISOString()
                : null,
            verifiedAt:
              session?.verifiedAt != null
                ? new Date(session.verifiedAt).toISOString()
                : null,
            error: session ? redact(session.error, session) : null,
            pivots,
            connections,
            sync: {
              ...syncState,
              error: redact(syncState.error, session),
              skills: {
                ...syncState.skills,
                error: redact(syncState.skills.error, session),
              },
              templates: {
                ...syncState.templates,
                error: redact(syncState.templates.error, session),
              },
              registry: {
                ...syncState.registry,
                error: redact(syncState.registry.error, session),
              },
            },
          };
        });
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
        ({ url }) => {
          uiUrl = url;
        },
        {
          apiHandler: createDaemonApiHandler(daemonService),
          mcpHandler: createDaemonMcpHandler(daemonMcpServer),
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
        `IPAB daemon running in foreground; Ctrl-C stops management and leaves Kubo running.${uiUrl ? ` Status UI: ${uiUrl}` : ""}`,
      );
      const stopPivotServer = async (
        session: NonNullable<ReturnType<typeof sessions.get>>,
      ) => {
        const current = session.pivotServer;
        if (!current) return;
        delete session.pivotServer;
        await current.server.close().catch(() => {});
      };
      const closeSession = async (
        session: NonNullable<ReturnType<typeof sessions.get>>,
      ) => {
        try {
          await stopPivotServer(session);
        } finally {
          try {
            await session.context.finishRead?.();
          } finally {
            if (session.context.store !== daemonStore) {
              await session.context.store.close();
            }
          }
        }
      };
      const persist = async (
        url: string,
        session: NonNullable<ReturnType<typeof sessions.get>>,
        running: boolean,
      ) => {
        const now = Date.now();
        session.updatedAt = now;
        session.running = running;
        const record = session.record;
        if (!record?.config) return;
        const snapshot: NetworkingSnapshot = {
          v: 1,
          binding: networkingBinding(url, record.account, record.config),
          pid: process.pid,
          running,
          updatedAt: now,
          verifiedAt: session.verifiedAt,
          error: redact(session.error, session),
          topology: session.node?.topology ?? null,
          pivots: [...session.candidates.observations()].map(
            ([peerId, value]) => ({
              ...value,
              peerId,
              selected: session.selected.has(peerId),
              error: redact(value.error, session),
            }),
          ),
          account: record.account,
          connections: session.connections
            ? {
                ...session.connections,
                error: redact(session.connections.error, session),
              }
            : {
                observedAt: null,
                error: "No connection snapshot collected.",
                peers: [],
              },
          ...(session.context.pivotReadiness
            ? {
                readiness: Object.fromEntries(
                  Object.entries(session.context.pivotReadiness).map(
                    ([peerId, value]) => [
                      peerId,
                      {
                        ...value,
                        error: redact(value.error, session),
                        status: value.status
                          ? {
                              ...value.status,
                              syncError: redact(
                                value.status.syncError,
                                session,
                              ),
                            }
                          : null,
                      },
                    ],
                  ),
                ),
              }
            : {}),
        };
        await writeNetworkingSnapshot(context.stateDir, url, snapshot);
      };
      try {
        while (!effectiveSignal.aborted) {
          if (wakeState.dirtyAllDiscovery) {
            for (const session of sessions.values()) session.nextDiscovery = 0;
            wakeState.dirtyAllDiscovery = false;
            dirtyDiscovery.clear();
          } else if (dirtyDiscovery.size > 0) {
            for (const dirtyUrl of dirtyDiscovery) {
              const session = sessions.get(dirtyUrl);
              if (session) session.nextDiscovery = 0;
            }
            dirtyDiscovery.clear();
          }
          const registrations = withState(daemonContext, (state) =>
            state.swarms(),
          );
          knownAliases = new Map(
            registrations.map((entry) => [entry.cid, entry.alias]),
          );
          const urls = new Set(registrations.map((entry) => entry.cid));
          for (const url of sessions.keys())
            if (!urls.has(url)) {
              const session = sessions.get(url)!;
              await persist(url, session, false);
              await closeSession(session);
              sessions.delete(url);
            }
          await boundedMap(registrations, async ({ cid: url }) =>
            telemetry.runWithContext(
              { source: "daemon-bg", operation: "swarm-tick", swarm: url },
              async () => {
                let session = sessions.get(url);
                if (!session) {
                  session = {
                    context: {
                      ...daemonContext,
                      diagnostic: emitDiagnostic,
                      store: daemonStore.scope(),
                      forceRefresh: true,
                    },
                    candidates: new PivotCandidates(),
                    nextDiscovery: 0,
                    nextSync: 0,
                    healthy: 0,
                    selected: new Set(),
                    verifiedAt: null,
                    updatedAt: null,
                    running: false,
                    error: null,
                    sync: emptySyncState(),
                  };
                  sessions.set(url, session);
                }
                let pivotListenerVerified = false;
                try {
                  if (session.record?.config && context.pivot === undefined) {
                    const self = session.record.config.members.find(
                      (member) => member.publicKey === session.record!.account,
                    )!;
                    const c = coordinates(url);
                    const profile = parseProfile(
                      (
                        await client(session.context, c.service).read(
                          c.scopeId,
                          self.profileId,
                          { signal: effectiveSignal },
                        )
                      ).value,
                      self.peerId,
                    );
                    if ((profile.pivot ?? false) !== session.pivot)
                      session.nextDiscovery = 0;
                  }
                  if (
                    Date.now() >= session.nextDiscovery ||
                    session.healthy < 1
                  ) {
                    const record = await approvedMembership(
                      session.context,
                      url,
                      effectiveSignal,
                    );
                    const c = coordinates(url);
                    const scope = nodeScope(c.service, record.config!.scopeId);
                    const existing = await readPrivate<unknown>(
                      join(context.stateDir, "swarm-nodes", scope),
                      "node.json",
                    );
                    if (!existing)
                      throw new HostError(
                        "No existing managed node; activate this membership before running daemon.",
                      );
                    await saveLocal(session.context, record);
                    if (
                      !session.record?.config ||
                      networkingBinding(url, record.account, record.config!) !==
                        networkingBinding(
                          url,
                          session.record.account,
                          session.record.config,
                        )
                    ) {
                      session.candidates.reconcile(new Map());
                      session.selected.clear();
                      session.verifiedAt = null;
                      delete session.connections;
                      delete session.node;
                    }
                    session.record = record;
                    if (context.pivot === undefined)
                      delete session.context.pivot;
                    const result = await privateSource(
                      session.context,
                      record,
                      effectiveSignal,
                      session.candidates,
                    );
                    session.node = result.node;
                    session.pivot = result.pivot;
                    session.context.pivot = result.pivot;
                    session.selected = new Set(result.selectedPeers);
                    session.error = result.observationError;
                    if (!session.error) session.verifiedAt = Date.now();
                    session.context.node = result.node;
                    session.nextDiscovery = Date.now() + 120_000;
                    await persist(url, session, true);
                  }
                  if (!session.node) return;
                  const currentRecord = session.record!;
                  const currentSelf = currentRecord.config!.members.find(
                    (member) => member.publicKey === currentRecord.account,
                  )!;
                  if (
                    !(await nodeReady(
                      session.node,
                      effectiveSignal,
                      session.context.fetch,
                    ))
                  ) {
                    if (session.pivotServer)
                      session.pivotServer.listening = false;
                    const currentDesired = memberPeers(
                      currentSelf.peerId,
                      session.candidates.active(),
                      [],
                    );
                    session.node = await startNode(
                      context.stateDir,
                      nodeScope(
                        coordinates(url).service,
                        currentRecord.config!.scopeId,
                      ),
                      currentRecord.secret!.swarmKey,
                      currentRecord.config!.epoch,
                      context.listen,
                      {
                        self: currentSelf.peerId,
                        pivot: session.pivot ?? false,
                        peers: currentDesired,
                        signal: effectiveSignal,
                      },
                    );
                    session.selected = new Set(
                      currentDesired.map(({ ID }) => ID),
                    );
                    session.context.node = session.node;
                    emitDiagnostic(
                      `[${url}] Managed Kubo was offline; restarted before probing peers.`,
                    );
                  }
                  let healthy = 0;
                  await boundedMap(
                    [...session.candidates.active()],
                    async ([id, addresses]) => {
                      let success = false;
                      let error: string | null = null;
                      try {
                        success = await probePeer(
                          session.node!,
                          id,
                          addresses,
                          effectiveSignal,
                        );
                      } catch (cause) {
                        effectiveSignal.throwIfAborted();
                        error = message(cause);
                        emitDiagnostic(
                          `[${url}] Pivot probe ${id}: ${message(cause)}`,
                        );
                      }
                      session.candidates.result(
                        id,
                        success,
                        Date.now(),
                        Math.random(),
                        success ? null : (error ?? "Pivot dial failed."),
                      );
                      if (success) healthy++;
                      else {
                        session.nextDiscovery = 0;
                        emitDiagnostic(
                          `[${url}] Pivot ${id} dial failed; refreshing profile, with cooldown after repeated failure.`,
                        );
                      }
                    },
                  );
                  session.healthy = healthy;
                  // Reconcile active Pivot Bootstrap candidates via live Kubo RPC
                  // without restarting the daemon unless startup-only config changed.
                  const record = session.record!;
                  const self = record.config!.members.find(
                    (member) => member.publicKey === record.account,
                  )!;
                  const desired = memberPeers(
                    self.peerId,
                    session.candidates.active(),
                    [],
                  );
                  session.node = await startNode(
                    context.stateDir,
                    nodeScope(coordinates(url).service, record.config!.scopeId),
                    record.secret!.swarmKey,
                    record.config!.epoch,
                    context.listen,
                    {
                      self: self.peerId,
                      pivot: session.pivot ?? false,
                      peers: desired,
                      signal: effectiveSignal,
                    },
                  );
                  session.selected = new Set(desired.map(({ ID }) => ID));
                  session.context.node = session.node;
                  try {
                    const peers = await nodeConnections(
                      session.node,
                      effectiveSignal,
                    );
                    session.connections = {
                      observedAt: Date.now(),
                      error: null,
                      peers,
                    };
                  } catch (cause) {
                    effectiveSignal.throwIfAborted();
                    session.connections = {
                      observedAt: session.connections?.observedAt ?? null,
                      error: message(cause).slice(0, 2048),
                      peers: session.connections?.peers ?? [],
                    };
                  }
                  // Persist connectivity before potentially slow content acquisition.
                  await persist(url, session, true);
                  if (session.pivot) {
                    if (
                      !session.pivotServer ||
                      !session.pivotServer.server.listening ||
                      session.pivotServer.nodeApi !== session.node.api ||
                      session.pivotServer.epoch !== record.config!.epoch ||
                      session.pivotServer.headId !== record.config!.headId
                    ) {
                      await stopPivotServer(session);
                      const pivotNode = session.node;
                      const mounted = await mountPivotServer(
                        pivotNode,
                        {
                          status: (requestSignal) =>
                            telemetry.runWithContext(
                              {
                                source: "pivot-rpc",
                                operation: "GET /v1/status",
                                swarm: url,
                              },
                              () =>
                                pivotStatus(
                                  { ...session.context, node: pivotNode },
                                  url,
                                  requestSignal,
                                ),
                            ),
                          replicate: (request, requestSignal) =>
                            telemetry.runWithContext(
                              {
                                source: "pivot-rpc",
                                operation: "POST /v1/replicate",
                                swarm: url,
                              },
                              async () => {
                                const requestContext = {
                                  ...session.context,
                                  node: pivotNode,
                                };
                                try {
                                  return await handlePivotReplicateRequest(
                                    requestContext,
                                    url,
                                    request,
                                    requestSignal,
                                  );
                                } finally {
                                  session.context.pivotSyncError =
                                    requestContext.pivotSyncError ?? null;
                                }
                              },
                            ),
                          receipt: (receiptRequest, requestSignal) =>
                            telemetry.runWithContext(
                              {
                                source: "pivot-rpc",
                                operation: "POST /v1/receipt",
                                swarm: url,
                              },
                              () =>
                                handlePivotReceiptRequest(
                                  { ...session.context, node: pivotNode },
                                  url,
                                  receiptRequest,
                                  requestSignal,
                                ),
                            ),
                          search: (params) =>
                            withState(session.context, (state) =>
                              queryLocalSearchIndex(state, url, params),
                            ),
                          ...(context.diagnostic
                            ? { diagnostic: context.diagnostic }
                            : {}),
                        },
                        session.context.fetch,
                        effectiveSignal,
                      );
                      session.pivotServer = {
                        server: mounted,
                        nodeApi: session.node.api,
                        epoch: record.config!.epoch,
                        headId: record.config!.headId,
                        listening: true,
                      };
                    } else {
                      const remounted = await ensurePivotListener(
                        session.node,
                        session.pivotServer.server.address,
                        effectiveSignal,
                        session.context.fetch,
                      );
                      session.pivotServer.listening = true;
                      if (remounted) {
                        emitDiagnostic(
                          `[${url}] Re-mounted Pivot P2P listener ${pivotReceiptProtocol} -> ${session.pivotServer.server.address}.`,
                        );
                      }
                    }
                    pivotListenerVerified = true;
                  } else {
                    await stopPivotServer(session);
                  }
                  const now = Date.now();
                  const replicationIntervalMs =
                    (context.syncInterval ?? 60) * 1000;
                  const knownRemotePivots = session.candidates.observations();
                  const online = new Set([
                    ...[...knownRemotePivots]
                      .filter(([, value]) => value.probe === "success")
                      .map(([peerId]) => peerId),
                    ...session.connections.peers.map((peer) => peer.peerId),
                  ]);
                  const remoteOnline = [...online].filter(
                    (peerId) => peerId !== session.node!.peerId,
                  );
                  const onlineRemotePivots = remoteOnline.filter((peerId) =>
                    knownRemotePivots.has(peerId),
                  );
                  const remoteReadinessDue = onlineRemotePivots.some(
                    (peerId) => {
                      const entry = session.context.pivotReadiness?.[peerId];
                      return (
                        !entry ||
                        now - entry.observedAt >=
                          pivotReadinessRefreshIntervalMs
                      );
                    },
                  );
                  const replicationDue = now >= (session.nextReplication ?? 0);
                  if (
                    (onlineRemotePivots.length > 0 &&
                      (remoteReadinessDue || replicationDue)) ||
                    (remoteOnline.length > 0 && replicationDue)
                  ) {
                    session.nextReplication = now + replicationIntervalMs;
                    await replicateSwarm(
                      session.context,
                      url,
                      effectiveSignal,
                      {
                        automatic: true,
                        onlinePeers: online,
                      },
                    );
                  }
                  if (session.pivot) {
                    const pivotSyncDue = now >= (session.nextPivotSync ?? 0);
                    const selfReadiness =
                      session.context.pivotReadiness?.[session.node.peerId];
                    const selfReadinessDue =
                      !selfReadiness ||
                      now - selfReadiness.observedAt >=
                        pivotReadinessRefreshIntervalMs;
                    if (pivotSyncDue) {
                      session.nextPivotSync = now + replicationIntervalMs;
                      try {
                        await syncPivotPublications(
                          session.context,
                          url,
                          effectiveSignal,
                        );
                      } finally {
                        if (!effectiveSignal.aborted) {
                          const status = await pivotStatus(
                            session.context,
                            url,
                            effectiveSignal,
                          );
                          session.context.pivotReadiness ??= {};
                          session.context.pivotReadiness[session.node.peerId] =
                            {
                              observedAt: Date.now(),
                              status,
                              error: null,
                            };
                        }
                      }
                    } else if (selfReadinessDue) {
                      const status = await pivotStatus(
                        session.context,
                        url,
                        effectiveSignal,
                      );
                      session.context.pivotReadiness ??= {};
                      session.context.pivotReadiness[session.node.peerId] = {
                        observedAt: Date.now(),
                        status,
                        error: null,
                      };
                    }
                  }
                } catch (cause) {
                  if (effectiveSignal.aborted) return;
                  if (!pivotListenerVerified && session.pivotServer)
                    session.pivotServer.listening = false;
                  session.error = message(cause);
                  session.nextDiscovery = 0;
                  emitDiagnostic(
                    `[${url}] Daemon refresh failed (last-known local candidates retained): ${message(cause)}`,
                  );
                  if (
                    cause instanceof HostError &&
                    /membership removed|identity was removed|epoch rollback|Pinned Owner changed/.test(
                      cause.message,
                    )
                  ) {
                    await stopPivotServer(session);
                    if (session.node) await stopNode(session.node);
                    session.candidates.reconcile(new Map());
                    delete session.node;
                    session.selected.clear();
                    await persist(url, session, false);
                    delete session.record;
                  }
                }
                if (
                  synchronize &&
                  session.node &&
                  !effectiveSignal.aborted &&
                  Date.now() >= session.nextSync
                ) {
                  let deferIsolatedPivot = false;
                  if (
                    session.pivot &&
                    (session.connections?.peers.length ?? 0) === 0 &&
                    session.candidates.active().size === 0 &&
                    session.record?.config
                  ) {
                    try {
                      const c = coordinates(url);
                      const head = headValue(
                        await client(session.context, c.service).read(
                          c.scopeId,
                          session.record.config.headId,
                          { signal: effectiveSignal },
                        ),
                      );
                      deferIsolatedPivot = !(await hasLocalBlock(
                        session.context.store,
                        head.root,
                      ));
                    } catch (cause) {
                      if (shutdownController.signal.aborted) return;
                      signal.throwIfAborted();
                      emitDiagnostic(
                        `[${url}] Isolated Pivot HEAD check failed: ${message(cause)}`,
                      );
                    }
                  }
                  if (deferIsolatedPivot) {
                    session.nextSync = Date.now() + 5_000;
                    session.sync.nextSyncAt = new Date(
                      session.nextSync,
                    ).toISOString();
                  } else {
                    const attemptAt = new Date().toISOString();
                    session.sync.lastAttemptAt = attemptAt;
                    let reported: DaemonSyncSummary | undefined;
                    try {
                      const summary = await raceAbort(
                        synchronize(session.context, url, (partial) => {
                          reported = partial;
                        }),
                        effectiveSignal,
                      );
                      const applied = summary ?? reported;
                      if (applied) {
                        session.sync = {
                          ...session.sync,
                          ...applied,
                          lastAttemptAt: attemptAt,
                          lastSuccessAt: new Date().toISOString(),
                          status: "ok",
                          error: null,
                        };
                      } else {
                        session.sync = {
                          ...session.sync,
                          lastAttemptAt: attemptAt,
                          lastSuccessAt: new Date().toISOString(),
                          status: "ok",
                          error: null,
                        };
                      }
                    } catch (cause) {
                      if (shutdownController.signal.aborted) return;
                      signal.throwIfAborted();
                      const detail = message(cause);
                      emitDiagnostic(
                        `[${url}] Swarm sync failed; will retry next interval: ${detail}`,
                      );
                      session.sync = {
                        ...session.sync,
                        ...(reported ?? {}),
                        lastAttemptAt: attemptAt,
                        status: "error",
                        error: redact(detail, session),
                      };
                    } finally {
                      session.nextSync =
                        Date.now() + (context.syncInterval ?? 60) * 1000;
                      session.sync.nextSyncAt = new Date(
                        session.nextSync,
                      ).toISOString();
                    }
                  }
                }
                if (!effectiveSignal.aborted) {
                  await persist(url, session, true);
                }
              },
            ),
          );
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
            const nextSync = synchronize
              ? Math.min(
                  ...[...sessions.values()]
                    .filter((session) => session.node)
                    .map((session) =>
                      Math.max(0, session.nextSync - Date.now()),
                    ),
                )
              : Infinity;
            await delay(
              Math.min(30_000 + Math.random() * 15_000, nextSync),
              undefined,
              {
                signal: AbortSignal.any([
                  effectiveSignal,
                  sleepController.signal,
                ]),
              },
            );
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
            for (const [url, session] of sessions) {
              try {
                await persist(url, session, false);
              } finally {
                await closeSession(session);
              }
            }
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
      }
    },
    signal,
    1,
  );
}
const derivedLocalStores = new WeakSet<IpfsStore>();

async function activate(context: SwarmContext, record: LocalMembership) {
  const { node, peers, source } = await privateSource(context, record);
  if (
    context.node?.api !== node.api ||
    context.sourcePeers?.length !== peers.length ||
    peers.some((peer, i) => context.sourcePeers?.[i] !== peer)
  ) {
    const previous = context.store;
    const store = previous.withLocalSource(source);
    derivedLocalStores.add(store);
    context.store = store;
    if (derivedLocalStores.has(previous)) {
      await previous.close();
    }
    context.sourcePeers = peers;
  }
  context.node = node;
  await context.ensureDaemon?.();
}
async function localForRead(
  context: SwarmContext,
  configUrl: string,
): Promise<LocalMembership> {
  const record = await local(context, configUrl);
  if (record.account === record.owner) {
    const transition = await readPrivate<Removal>(
      await directory(context),
      `transition-${localName(configUrl)}`,
    );
    if (transition && !transition.completed)
      throw new HostError(
        "Organization switch incomplete; only Owner can continue with swarm resume.",
      );
  }
  return record;
}
async function approvedMembership(
  context: SwarmContext,
  configUrl: string,
  signal?: AbortSignal,
) {
  rejectLocalSwarm(configUrl, "remote membership");
  const record = await localForRead(context, configUrl);
  const { config } = await fetchConfig(context, configUrl, signal);
  if (config.owner !== record.owner)
    throw new HostError("Pinned Owner changed; refusing configuration.");
  if (record.config && config.epoch < record.config.epoch)
    throw new HostError("Organization epoch rollback.");
  const member = config.members.find(
    (member) => member.publicKey === record.account,
  );
  if (!member)
    throw new HostError(
      "No approved package yet, or membership removed; ask the Owner.",
    );
  if (record.account !== config.owner) {
    if (config.v === 3) {
      if (typeof member.approvalId !== "string")
        throw new HostError(
          "Published package does not match the approved member.",
        );
      const previousSelf = record.config?.members.find(
        (entry) => entry.publicKey === record.account,
      );
      const needsUnseal =
        !record.secret ||
        !record.config ||
        record.config.v !== 3 ||
        record.config.epoch !== config.epoch ||
        record.config.headId !== config.headId ||
        !previousSelf ||
        previousSelf.role !== member.role ||
        previousSelf.profileId !== member.profileId ||
        previousSelf.approvalId !== member.approvalId;
      if (needsUnseal) {
        const identity = await contextIdentity(context);
        const c = coordinates(configUrl);
        const approvalVariable = await client(context, c.service).read(
          c.scopeId,
          member.approvalId,
          signal ? { signal } : {},
        );
        record.secret = openApprovalV2(
          approvalVariable.value,
          {
            configUrl,
            owner: config.owner,
            member: member.publicKey,
            role: member.role ?? "ordinary",
            profileId: member.profileId,
            headId: config.headId,
            epoch: config.epoch,
          },
          identity,
        );
      }
    } else {
      if (
        !record.request ||
        record.request.v !== 1 ||
        !record.encryption ||
        member.requestId !== record.request.id ||
        member.peerId !== record.request.peerId ||
        !member.approval ||
        typeof member.encryptionKey !== "string"
      )
        throw new HostError(
          "Published package does not match the locally saved Request.",
        );
      record.secret = await openApproval(
        member.approval,
        binding(
          configUrl,
          config,
          member,
          member.requestId,
          member.encryptionKey,
        ),
        record.encryption,
      );
    }
  }
  if (!record.secret)
    throw new HostError(
      "Owner key/Swarm key lost: no system recovery is available.",
    );
  record.config = config;
  await validateMembershipSecret(record, config, member);
  return record;
}
async function refresh(context: SwarmContext, configUrl: string) {
  const record = await approvedMembership(context, configUrl);
  await saveLocal(context, record);
  await activate(context, record);
  return record;
}
async function readyMembership(
  context: SwarmContext,
  configUrl: string,
): Promise<LocalMembership> {
  rejectLocalSwarm(configUrl, "remote membership");
  const record = await localForRead(context, configUrl);
  if (!record.config || !record.secret) return refresh(context, configUrl);
  if (
    !context.node ||
    context.node.peerId !==
      record.config.members.find((m) => m.publicKey === record.account)?.peerId
  ) {
    try {
      await activate(context, record);
    } catch (cause) {
      if (
        cause instanceof ScopeApiError &&
        [403, 404, 410].includes(cause.status)
      )
        return refresh(context, configUrl);
      throw cause;
    }
  } else {
    const personal = await storedAccountProfile(context);
    if (personal) await syncAccountProfile(context, record, personal);
  }
  return record;
}
function headValue(head: Variable): Variable & { root: string; etag: string } {
  const value = object(head.value, "HEAD");
  if (Object.keys(value).join() !== "root" || typeof value.root !== "string")
    throw new HostError("Invalid HEAD value.");
  return {
    ...head,
    root: value.root,
    etag: `"${head.cid}"`,
  };
}
export async function pointer(
  context: SwarmContext,
  configUrl: string,
): Promise<BoundHead> {
  if (isLocalSwarm(configUrl)) return localSwarmPointer(context);
  return boundPointer(
    context,
    configUrl,
    await readyMembership(context, configUrl),
  );
}
async function boundPointer(
  context: SwarmContext,
  configUrl: string,
  record: LocalMembership,
): Promise<BoundHead> {
  const identity = await contextIdentity(context),
    c = coordinates(configUrl);
  const operation = async (
    write: boolean,
    root?: string,
    cid?: string,
    key?: string,
  ) => {
    for (let attempt = 0; ; attempt++) {
      const config = record.config!,
        api = client(
          context,
          c.service,
          identity,
          identity.publicKey === config.owner ? undefined : record.secret,
        );
      try {
        return write
          ? await api.write(
              c.scopeId,
              config.headId,
              { root: root! },
              cid!,
              key!,
            )
          : await api.read(c.scopeId, config.headId);
      } catch (cause) {
        if (
          attempt === 0 &&
          (!write ||
            (cause instanceof ScopeApiError &&
              [401, 403, 404, 410, 423].includes(cause.status)))
        ) {
          const oldHead = record.config!.headId;
          record = await refresh(context, configUrl);
          if (write && record.config!.headId !== oldHead)
            throw new ScopeApiError(
              412,
              "cas_conflict",
              "HEAD switched; recompute against the new final snapshot",
              cause,
            );
          continue;
        }
        throw cause;
      }
    }
  };
  return {
    read: async () => headValue(await operation(false)),
    write: (root, cid, key) => operation(true, root, cid, key),
    writeWithReceipt: (receipt) =>
      client(context, c.service).writeWithReceipt(
        c.scopeId,
        record.config!.headId,
        receipt,
      ),
  };
}
export async function writeNamesHead(
  context: SwarmContext,
  url: string,
  head: BoundHead,
  root: string,
  cid: string,
): Promise<Variable> {
  if (isLocalSwarm(url)) {
    return head.write(root, cid, uniqueId());
  }
  const lock = await privateDirectory(
    await directory(context),
    `state-pin-${createHash("sha256").update(url).digest("hex")}`,
  );
  return withSwarmLock(context, lock, async () => {
    if (context.confirmPublication) {
      try {
        await context.confirmPublication(url, root);
      } catch (cause) {
        throw new HostError(
          `Pivot replication failed; HEAD was not changed: ${message(cause)}`,
          1,
          "PIVOT_PIN_FAILED",
          "publication",
        );
      }
      return head.write(root, cid, uniqueId());
    }
    const idempotencyKey = uniqueId();
    let receipt: ScopeWriteReceipt;
    try {
      receipt = await requestPivotWriteReceipt(
        context,
        url,
        root,
        cid,
        idempotencyKey,
      );
    } catch (cause) {
      throw new HostError(
        `Pivot replication failed; HEAD was not changed: ${message(cause)}`,
        1,
        "PIVOT_PIN_FAILED",
        "publication",
      );
    }
    return head.writeWithReceipt(receipt);
  });
}

async function requestPivotWriteReceipt(
  context: SwarmContext,
  url: string,
  root: string,
  ifCid: string,
  idempotencyKey: string,
): Promise<ScopeWriteReceipt> {
  const record = await approvedMembership(context, url);
  const config = record.config!;
  const identity = await contextIdentity(context);
  const members = await memberDirectory(context, url, config);
  const pivots = members.filter(({ member, profile }) =>
    memberIsPivot(config, member, profile),
  );
  if (!pivots.length)
    throw new HostError(
      "No Pivot nodes are declared. Declare an authorized Pivot with swarm profile --pivot true before publishing; HEAD was not changed.",
    );
  const self = pivots.find(
    ({ member }) =>
      member.publicKey === record.account &&
      (record.account === config.owner ||
        record.secret?.certificate.body.write.includes(config.headId)),
  );
  const remote = pivots.filter(
    ({ member }) => member.publicKey !== record.account,
  );
  if (!self && !remote.length)
    throw new HostError(
      "Publication requires an authorized Pivot. Ask the Owner to grant Pivot HEAD authority; HEAD was not changed.",
    );
  const authorized = remote.filter(
    ({ member }) =>
      member.publicKey === config.owner ||
      (config.v === 3
        ? member.role === "pivot"
        : member.pivotAuthority === true),
  );
  const remoteCandidates = authorized.length
    ? [
        ...authorized,
        ...remote.filter(
          ({ member }) =>
            member.publicKey !== config.owner &&
            config.v !== 3 &&
            member.pivotAuthority === undefined,
        ),
      ]
    : remote;
  const candidates = self ? [self, ...remoteCandidates] : remoteCandidates;
  if (!context.requestPivotReceipt && !context.node)
    throw new HostError("State pin requires an active publishing node.");
  const c = coordinates(url);
  const addresses = context.node ? context.node.addresses.slice(0, 16) : [];
  const request = await signPivotReceiptRequest(
    {
      service: c.service,
      scopeId: c.scopeId,
      headId: config.headId,
      epoch: config.epoch,
      root,
      ifCid,
      idempotencyKey,
      member: identity.publicKey,
      addresses,
    },
    identity.privateKey,
  );
  context.diagnostic?.(
    `[${url}] Requesting Pivot-signed HEAD write receipt for publication ${root}...`,
  );
  const signal = AbortSignal.timeout(90_000);
  const errors: string[] = [];
  for (const pivot of candidates) {
    try {
      const local = pivot === self;
      const receipt = local
        ? await handlePivotReceiptRequest(context, url, request, signal)
        : context.requestPivotReceipt
          ? await context.requestPivotReceipt(pivot, request, signal)
          : await requestPivotReceiptOverP2p(
              context.node!,
              pivot.member.peerId,
              pivot.profile.addresses,
              request,
              signal,
              context.fetch,
            );
      if (
        JSON.stringify(receipt.value) !== JSON.stringify({ root }) ||
        receipt.ifCid !== ifCid ||
        receipt.idempotencyKey !== idempotencyKey ||
        receipt.subject !== pivot.member.publicKey
      )
        throw new HostError(
          `Pivot ${pivot.member.publicKey} returned a receipt that does not match this publication.`,
        );
      context.diagnostic?.(
        `[${url}] Received HEAD write receipt from ${local ? "local" : "remote"} Pivot ${pivot.profile.name} (${pivot.member.publicKey})${local ? "; no independent replica is confirmed" : ""}.`,
      );
      return receipt;
    } catch (cause) {
      const detail = message(cause);
      errors.push(`${pivot.member.publicKey}: ${detail}`);
      context.diagnostic?.(
        `[${url}] Pivot receipt request to ${pivot.member.publicKey} failed: ${detail}`,
      );
    }
  }
  throw new HostError(
    `No authorized Pivot issued a HEAD write receipt for publication ${root} (${errors.join("; ")}); HEAD was not changed.`,
  );
}

export async function handlePivotReceiptRequest(
  context: SwarmContext,
  url: string,
  input: unknown,
  signal: AbortSignal,
): Promise<ScopeWriteReceipt> {
  rejectLocalSwarm(url, "Pivot receipt RPC");
  const request = parsePivotReceiptRequest(input);
  const record = await approvedMembership(context, url, signal);
  const config = record.config!;
  const c = coordinates(url);
  const identity = await contextIdentity(context);
  const canSignHead =
    identity.publicKey === config.owner ||
    Boolean(record.secret?.certificate.body.write.includes(config.headId));
  if (!canSignHead)
    throw new HostError(
      "This Pivot is not authorized by the Owner to sign HEAD write receipts. Run swarm pivot grant.",
      1,
      "PIVOT_UNAUTHORIZED",
    );
  if (
    request.service !== c.service ||
    request.scopeId !== c.scopeId ||
    request.headId !== config.headId ||
    request.epoch !== config.epoch
  )
    throw new HostError(
      "Receipt request does not match current Swarm configuration or epoch.",
    );
  const member = config.members.find((m) => m.publicKey === request.member);
  if (!member)
    throw new HostError("Receipt requester is not an approved Swarm member.");
  await verifyPivotReceiptRequest(request, member.peerId);
  const node = context.node;
  if (!node)
    throw new HostError("Pivot receipt signing requires an active Kubo node.");
  const peers = [...request.addresses];
  if (!peers.length) {
    const profile = parseProfile(
      (
        await client(context, c.service).read(c.scopeId, member.profileId, {
          signal,
        })
      ).value,
      member.peerId,
    );
    peers.push(...profile.addresses);
  }
  const source = context.store.withLocalSource(
    kuboSource(
      node,
      peers,
      context.diagnostic,
      context.env.IPAB_SWARM_DIAL_DEBUG === "1",
    ),
  );
  try {
    if (CID.parse(request.root).code === dagPb.code) {
      if (peers.length > 0 && member.peerId !== node.peerId)
        await probePeer(node, member.peerId, peers, signal).catch(() => false);
      await readSnapshot(source, request.root, url);
      await pinPublication(source, [request.root], node, signal, context.fetch);
    } else {
      const pub = await readPublication(source, request.root);
      if (pub.writer !== request.member)
        throw new HostError(
          "Publication writer does not match the authenticated requesting member.",
        );
      await readSnapshot(source, request.root, url);
      await pinPublication(
        source,
        await frozenPublicationClosure(source, request.root),
        node,
        signal,
        context.fetch,
      );
    }
  } finally {
    await source.close();
  }
  // Revalidate authorization after durable pin, before signing the HEAD receipt.
  const fresh = await approvedMembership(context, url, signal);
  const freshConfig = fresh.config!;
  const stillAuthorized =
    identity.publicKey === freshConfig.owner ||
    Boolean(fresh.secret?.certificate.body.write.includes(freshConfig.headId));
  if (
    !stillAuthorized ||
    freshConfig.epoch !== config.epoch ||
    freshConfig.headId !== config.headId ||
    !freshConfig.members.some((m) => m.publicKey === request.member)
  )
    throw new HostError(
      "Swarm membership or epoch changed during Pivot pin; no receipt was signed.",
    );
  return signScopeWriteReceipt({
    service: c.service,
    scopeId: c.scopeId,
    variableId: freshConfig.headId,
    value: { root: request.root },
    ifCid: request.ifCid,
    idempotencyKey: request.idempotencyKey,
    signer: {
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
      ...(identity.publicKey === freshConfig.owner
        ? {}
        : { certificate: fresh.secret!.certificate }),
    },
  });
}

async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Operation aborted.");
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Operation aborted."),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      },
    );
  });
}

async function hasLocalBlock(store: IpfsStore, cid: string): Promise<boolean> {
  if (!store.supportsRetention) return true;
  const localOnly = new IpfsStore(store.configuration);
  try {
    await localOnly.block.get(cid);
    return true;
  } catch (cause) {
    if (cause instanceof ContentError && cause.code === "missing_block")
      return false;
    throw cause;
  } finally {
    await localOnly.close();
  }
}

export async function syncPivotPublications(
  context: SwarmContext,
  url: string,
  signal: AbortSignal,
): Promise<void> {
  rejectLocalSwarm(url, "Pivot publication sync");
  if (context.pivot === false) return;
  const record = await approvedMembership(context, url, signal);
  const config = record.config!;
  const node = context.node;
  if (!node)
    throw new HostError(
      "Pivot synchronization requires an active managed node.",
    );
  const members = await memberDirectory(context, url, config);
  const self = members.find(
    ({ member }) => member.publicKey === record.account,
  )!;
  const selfAuthorizedPivot =
    config.v === 3
      ? self.member.role === "pivot" || record.account === config.owner
      : true;
  if (!selfAuthorizedPivot || !(context.pivot ?? self.profile.pivot)) return;
  const c = coordinates(url);
  const head = headValue(
    await client(context, c.service).read(c.scopeId, config.headId, { signal }),
  );
  const peers = members.flatMap(({ member, profile }) =>
    profile.addresses.map((address) => {
      validateAddress(address, member.peerId);
      return address;
    }),
  );
  const remotePeers = peers.filter(
    (address) => !address.endsWith(`/p2p/${node.peerId}`),
  );
  // Avoid starting a 0-peer online Bitswap block/get on an isolated Pivot
  // before any remote peer is known or connected; in Kubo v0.43.2 a peer
  // connecting while a 0-peer block/get is in flight can stall Bitswap.
  if (
    remotePeers.length === 0 &&
    !(await hasLocalBlock(context.store, head.root))
  ) {
    const connected = await nodeConnections(node, signal).catch(() => []);
    if (connected.length === 0) return;
  }
  const source = context.store.withLocalSource(
    kuboSource(node, peers, context.diagnostic),
  );
  try {
    if (CID.parse(head.root).code === dagPb.code)
      await pinPublication(source, [head.root], node, signal, context.fetch);
    await readSnapshot(source, head.root, url);
    const roots =
      CID.parse(head.root).code === dagPb.code
        ? [head.root]
        : await frozenPublicationClosure(source, head.root);
    await pinPublication(source, roots, node, signal, context.fetch);
    await finishPivotReplication(context, url, record, head, source, signal);
    context.pivotSyncError = null;
  } catch (cause) {
    context.pivotSyncError = message(cause).slice(0, 2048);
    throw cause;
  } finally {
    await source.close();
  }
}

async function localHeadClosure(
  context: SwarmContext,
  headCid: string,
  signal: AbortSignal,
  url?: string,
): Promise<boolean> {
  const local = context.store.supportsRetention
    ? new IpfsStore({
        dataDir: context.store.configuration.dataDir,
        limits: context.store.limits,
      })
    : context.store;
  try {
    await local.prepare(headCid, { signal });
    if (url) await readSnapshot(local, headCid, url);
    if (CID.parse(headCid).code !== dagPb.code) {
      for (const root of await frozenPublicationClosure(local, headCid))
        await local.prepare(root, { signal });
    }
    return true;
  } catch (cause) {
    signal.throwIfAborted();
    if (missingContent(cause)) return false;
    throw cause;
  } finally {
    if (local !== context.store) await local.close();
  }
}

export async function pivotStatus(
  context: SwarmContext,
  url: string,
  signal: AbortSignal,
): Promise<PivotStatus> {
  rejectLocalSwarm(url, "Pivot status");
  const record = await approvedMembership(context, url, signal);
  const c = coordinates(url);
  const head = headValue(
    await client(context, c.service).read(c.scopeId, record.config!.headId, {
      signal,
    }),
  );
  const indexedHeadCid = withState(
    context,
    (state) => state.searchIndexState(url)?.headCid ?? null,
  );
  const local = await localHeadClosure(context, head.root, signal, url);
  const pinned =
    local &&
    Boolean(context.node) &&
    (await isRecursivelyPinned(
      context.node!,
      head.root,
      signal,
      context.fetch,
    ));
  const indexed =
    CID.parse(head.root).code !== dagPb.code || indexedHeadCid === head.root;
  return {
    v: 1,
    ready: pinned && indexed && !context.pivotSyncError,
    headCid: pinned ? head.root : null,
    indexedHeadCid,
    syncError:
      context.pivotSyncError ??
      (!pinned
        ? "Current HEAD is not fully replicated and recursively pinned."
        : !indexed
          ? "Current HEAD is not indexed."
          : null),
  };
}

async function finishPivotReplication(
  context: SwarmContext,
  url: string,
  record: LocalMembership,
  head: ReturnType<typeof headValue>,
  source: IpfsStore,
  signal: AbortSignal,
): Promise<void> {
  const snapshot = await readSnapshot(source, head.root, url);
  const roots =
    CID.parse(head.root).code === dagPb.code
      ? [head.root]
      : await frozenPublicationClosure(source, head.root);
  const owner = `daemon-pivot-root:${createHash("sha256").update(url).digest("hex")}`;
  await retainDaemonRoots(source, owner, roots, signal);
  const fresh = await approvedMembership(context, url, signal);
  const c = coordinates(url);
  const current = headValue(
    await client(context, c.service).read(c.scopeId, fresh.config!.headId, {
      signal,
    }),
  );
  if (
    fresh.config!.epoch !== record.config!.epoch ||
    fresh.config!.headId !== record.config!.headId ||
    current.root !== head.root
  )
    throw new HostError(
      "HEAD or membership changed during replication; retry the current HEAD.",
    );
  if (CID.parse(head.root).code === dagPb.code) {
    await syncPivotReplicationAndIndex(
      { ...context, pivot: true, store: source },
      url,
      {
        head,
        snapshot,
        config: fresh.config!,
        source: "network",
        verifiedAt: new Date().toISOString(),
        stateCid: head.root,
      },
      signal,
    );
  }
}

export async function handlePivotReplicateRequest(
  context: SwarmContext,
  url: string,
  input: unknown,
  signal: AbortSignal,
): Promise<{ ready: true; headCid: string }> {
  rejectLocalSwarm(url, "Pivot replicate");
  const request = parsePivotReplicateRequest(input);
  const record = await approvedMembership(context, url, signal);
  const c = coordinates(url);
  const config = record.config!;
  if (
    request.service !== c.service ||
    request.scopeId !== c.scopeId ||
    request.headId !== config.headId ||
    request.epoch !== config.epoch
  )
    throw new HostError(
      "Replicate request does not match the current Swarm configuration.",
    );
  if (!config.members.some((member) => member.publicKey === request.member))
    throw new HostError(
      "Replicate requester is not an approved Swarm member.",
      1,
      "PIVOT_UNAUTHORIZED",
    );
  await verifyPivotReplicateRequest(request);
  const head = headValue(
    await client(context, c.service).read(c.scopeId, config.headId, { signal }),
  );
  if (head.root !== request.headCid)
    throw new HostError(
      "Replicate headCid must equal the current verified HEAD.",
    );
  if (!context.node)
    throw new HostError("Replication requires an active Pivot node.");
  const status = await pivotStatus(context, url, signal);
  if (status.ready && status.headCid === head.root)
    return { ready: true, headCid: head.root };
  const source = context.store.withLocalSource(
    kuboSource(context.node, [], context.diagnostic),
  );
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  try {
    await pinPublication(
      source,
      [head.root],
      context.node,
      bounded,
      context.fetch,
    );
    await finishPivotReplication(context, url, record, head, source, bounded);
    const fresh = await approvedMembership(context, url, bounded);
    const current = headValue(
      await client(context, c.service).read(c.scopeId, fresh.config!.headId, {
        signal: bounded,
      }),
    );
    if (
      !fresh.config!.members.some(
        (member) => member.publicKey === request.member,
      ) ||
      fresh.config!.epoch !== config.epoch ||
      fresh.config!.headId !== config.headId ||
      current.root !== head.root
    )
      throw new HostError(
        "HEAD or requester membership changed during replication; retry.",
      );
    context.pivotSyncError = null;
    return { ready: true, headCid: head.root };
  } catch (cause) {
    context.pivotSyncError = message(cause).slice(0, 2048);
    throw cause;
  } finally {
    await source.close();
  }
}

export async function replicateSwarm(
  context: SwarmContext,
  url: string,
  signal: AbortSignal = AbortSignal.timeout(180_000),
  options: {
    automatic?: boolean;
    onlinePeers?: ReadonlySet<string>;
    pivot?: string;
  } = {},
) {
  const { automatic = false, onlinePeers } = options;
  rejectLocalSwarm(url, "swarm replicate");
  const record = await approvedMembership(context, url, signal);
  const c = coordinates(url);
  const config = record.config!;
  const head = headValue(
    await client(context, c.service).read(c.scopeId, config.headId, { signal }),
  );
  const members = await memberDirectory(context, url, config);
  let targets = members.filter(
    ({ member, profile }) =>
      member.publicKey !== record.account &&
      memberIsPivot(config, member, profile) &&
      (!automatic || !onlinePeers || onlinePeers.has(member.peerId)),
  );
  if (options.pivot !== undefined) {
    const selector = options.pivot;
    targets = targets.filter(
      ({ member, profile }) =>
        member.publicKey === selector ||
        member.peerId === selector ||
        profile.name === selector,
    );
    if (targets.length !== 1)
      throw new HostError(
        `Pivot "${selector}" is ${targets.length ? "ambiguous; use its public key or PeerID" : "not a declared remote Pivot; run swarm members"}.`,
      );
  }
  const results: Array<{
    peerId: string;
    status: "ready" | "replicated" | "unreachable" | "failed";
    error?: string;
  }> = [];
  if (!targets.length) {
    if (!automatic)
      throw new HostError(
        "No remote Pivot is declared. Approve a Pivot and run its daemon first.",
      );
    return { headCid: head.root, results };
  }
  const complete = await localHeadClosure(context, head.root, signal, url);
  if (!automatic && !complete)
    throw new HostError(
      "This member does not hold the complete current HEAD locally; replication was not started.",
    );
  if (!context.node) {
    if (automatic)
      throw new HostError("Automatic replication requires an active node.");
    await activate(context, record);
  }
  let provided = false;
  for (const { member, profile } of targets) {
    const options = {
      node: context.node!,
      pivotPeerId: member.peerId,
      pivotAddresses: automatic ? [] : profile.addresses,
      signal,
      ...(context.fetch ? { fetcher: context.fetch } : {}),
    };
    let reachable = false;
    try {
      if (!automatic)
        context.diagnostic?.(
          `Checking Pivot ${profile.name || member.peerId} readiness...`,
        );
      const status = await pivotReadinessOverP2p(options);
      context.pivotReadiness ??= {};
      context.pivotReadiness[member.peerId] = {
        observedAt: Date.now(),
        status: "v" in status ? status : null,
        error: null,
      };
      reachable = true;
      if (status.ready && status.headCid === head.root) {
        results.push({ peerId: member.peerId, status: "ready" });
        if (automatic) continue;
        break;
      }
      if (!complete) continue;
      if (!provided) {
        await provideContent(
          context.store,
          [head.root],
          context.node!.api,
          context.fetch,
          context.node!.auth,
          [head.root],
          signal,
        );
        provided = true;
      }
      const identity = await contextIdentity(context);
      const request = await signPivotReplicateRequest(
        {
          service: c.service,
          scopeId: c.scopeId,
          headId: config.headId,
          epoch: config.epoch,
          headCid: head.root,
          member: identity.publicKey,
        },
        identity.privateKey,
      );
      context.diagnostic?.(
        `Replicating ${head.root} to Pivot ${profile.name || member.peerId}...`,
      );
      await pivotReadinessOverP2p(options, request);
      context.pivotReadiness[member.peerId] = {
        observedAt: Date.now(),
        status: {
          v: 1,
          ready: true,
          headCid: head.root,
          indexedHeadCid:
            CID.parse(head.root).code === dagPb.code ? head.root : null,
          syncError: null,
        },
        error: null,
      };
      results.push({ peerId: member.peerId, status: "replicated" });
      break;
    } catch (cause) {
      signal.throwIfAborted();
      const error = message(cause);
      const reportError = !automatic || reachable;
      context.pivotReadiness ??= {};
      context.pivotReadiness[member.peerId] = {
        observedAt: Date.now(),
        status: reachable
          ? {
              v: 1,
              ready: false,
              headCid: null,
              indexedHeadCid: null,
              syncError: error.slice(0, 2048),
            }
          : null,
        error: reportError ? error.slice(0, 2048) : null,
      };
      if (reportError)
        context.diagnostic?.(
          `Pivot ${member.peerId} replication check failed: ${error}`,
        );
      results.push({
        peerId: member.peerId,
        status: reachable ? "failed" : "unreachable",
        error,
      });
    }
  }
  if (
    !automatic &&
    !results.some(
      (result) => result.status === "ready" || result.status === "replicated",
    )
  )
    throw new HostError(
      `No Pivot confirmed current HEAD readiness: ${results.map((result) => result.error).join("; ")}`,
    );
  return { headCid: head.root, results };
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
    ...meta,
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
  if (!meta.skillPath) throw new HostError("Swarm v7 root requires skillPath.");
  const value = parseSwarmRootState({
    v: 7,
    configUrl,
    templatePath: meta.templatePath,
    registryPath: meta.registryPath,
    skillPath: meta.skillPath,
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
      "Swarm v7 UnixFS root does not match the exact v7 root schema.",
    );
  const raw: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      await bytes(await bundle.readFile(bundle.manifest.entry), 1024 * 1024),
    ),
  );
  const value = parseSwarmRootState(raw);
  const meta = parseSwarmMeta({
    templatePath: value.templatePath,
    registryPath: value.registryPath,
    skillPath: value.skillPath,
  });
  return {
    v: 2,
    names: {},
    stateBundle: {
      meta,
      cid: rootKey,
      configUrl: value.configUrl,
      unixfsRoot: {
        version: 7,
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
async function publication(
  store: IpfsStore,
  state: string,
  previous?: string,
  writer?: string,
): Promise<string> {
  if (writer !== undefined && !isCanonicalPublicKey(writer))
    throw new HostError("Invalid publication writer public key.");
  const data = dagCbor.encode({
    v: 1,
    state: CID.parse(state),
    ...(previous ? { previous: CID.parse(previous) } : {}),
    ...(writer ? { writer } : {}),
  });
  const cid = CID.createV1(dagCbor.code, await sha256.digest(data));
  await store.put(cid, data);
  return cid.toString();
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
async function headContentFailure(
  context: SwarmContext,
  configUrl: string,
  config: Organization,
  head: Variable & { root: string },
  cause: unknown,
): Promise<never> {
  if (!unavailableContent(cause)) throw cause;
  let failure = cause;
  for (
    let depth = 0;
    depth < 8 && failure instanceof ContentBundleError;
    depth++
  )
    failure = failure.cause;
  let writer =
    "Last HEAD writer/time: unknown (legacy record or service without update metadata).";
  if (head.update) {
    const update = parseVariableUpdate(head.update, {
      ...coordinates(configUrl),
      variableId: config.headId,
      cid: head.cid,
    });
    const member = config.members.find(
      (member) => member.publicKey === update.subject,
    );
    let label = "public profile unavailable";
    if (member) {
      try {
        const c = coordinates(configUrl);
        const profile = parseProfile(
          (await client(context, c.service).read(c.scopeId, member.profileId))
            .value,
          member.peerId,
        );
        label = `${JSON.stringify(profile.name)} (profile label), PeerID ${member.peerId}`;
      } catch (profileError) {
        label = `profile lookup failed: ${message(profileError)}`;
      }
    }
    writer =
      `Last HEAD writer: ${update.subject}; service time ${update.updatedAt}; ${label}. ` +
      "Ask that device/key holder to come online, or locate another content copy. " +
      "The last writer is not necessarily the only copy or a confirmed holder; bringing it online may not recover the content.";
  }
  const error = new HostError(
    `${message(failure)} HEAD publication ${head.root}; HEAD value CID ${head.cid}. ${writer}`,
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
  const { config } = await fetchConfig(context, configUrl);
  const c = coordinates(configUrl);
  const head = headValue(
    await client(context, c.service).read(c.scopeId, config.headId),
  );
  let content: Awaited<ReturnType<typeof readHeaderSnapshot>>;
  try {
    content = await readHeaderSnapshot(context.store, head.root, configUrl);
  } catch (cause) {
    if (!unavailableContent(cause)) throw cause;
    const registered = withState(context, (state) =>
      state.swarms().some((entry) => entry.cid === configUrl),
    );
    if (!registered)
      return headContentFailure(context, configUrl, config, head, cause);
    context.diagnostic?.(
      "Shared State is missing locally; connecting the registered Swarm content source.",
    );
    return swarmHeader(context, configUrl, true);
  }
  const header: SwarmHeader = {
    head,
    ...content,
    config,
    source: "network",
    verifiedAt: new Date().toISOString(),
  };
  if (
    withState(context, (state) =>
      state
        .contentPins()
        .some((pin) => pin.swarm === configUrl && pin.status !== "deleting"),
    )
  ) {
    const record = await localForRead(context, configUrl);
    await lazyPrivateSource(context, configUrl, record.account, config);
    await refreshNamePins(context, configUrl, header);
  }
  return header;
}
export async function swarmHeader(
  context: SwarmContext,
  configUrl: string,
  force = context.forceRefresh ?? false,
  mode: "active" | "local-first" = "active",
): Promise<SwarmHeader> {
  try {
    return await readSwarmHeader(context, configUrl, force, mode);
  } catch (cause) {
    withState(context, (state) => {
      for (const pin of state.contentPins())
        if (pin.swarm === configUrl && pin.status !== "deleting")
          state.saveContentPin({
            ...pin,
            freshness: "stale",
            error: message(cause),
          });
    });
    throw cause;
  }
}
async function readSwarmHeader(
  context: SwarmContext,
  configUrl: string,
  force = context.forceRefresh ?? false,
  mode: "active" | "local-first" = "active",
): Promise<SwarmHeader> {
  canonicalSwarmUrl(configUrl);
  if (isLocalSwarm(configUrl)) return readLocalSwarmHeader(context);
  let record =
    mode === "local-first"
      ? await approvedMembership(context, configUrl)
      : force
        ? await refresh(context, configUrl)
        : await readyMembership(context, configUrl);
  const cached = !force && (await cachedHeader(context, record));
  if (cached) {
    projectHeader(context, record, cached);
    await refreshNamePins(context, configUrl, cached);
    return cached;
  }
  if (mode === "local-first") {
    await saveLocal(context, record);
    await lazyPrivateSource(context, configUrl, record.account, record.config!);
  }
  const c = coordinates(configUrl);
  let head =
    mode === "local-first"
      ? headValue(
          await client(context, c.service).read(
            c.scopeId,
            record.config!.headId,
          ),
        )
      : await (await boundPointer(context, configUrl, record)).read();
  let content: Awaited<ReturnType<typeof readHeaderSnapshot>>;
  try {
    content = await readHeaderSnapshot(context.store, head.root, configUrl);
  } catch (cause) {
    if (mode === "local-first")
      return headContentFailure(
        context,
        configUrl,
        record.config!,
        head,
        cause,
      );
    record = await refresh(context, configUrl);
    head = await (await boundPointer(context, configUrl, record)).read();
    try {
      content = await readHeaderSnapshot(context.store, head.root, configUrl);
    } catch (cause) {
      return headContentFailure(
        context,
        configUrl,
        record.config!,
        head,
        cause,
      );
    }
  }
  const current = await local(context, configUrl),
    verifiedAt = Date.now();
  withState(context, (state) => {
    state.saveSwarmHeader(record.account, configUrl, {
      head,
      snapshot: Buffer.from(dagCbor.encode(content.snapshot)).toString(
        "base64",
      ),
      stateCid: content.stateCid,
      verifiedAt,
      headId: current.config!.headId,
      epoch: current.config!.epoch,
    });
  });
  const header: SwarmHeader = {
    head,
    ...content,
    config: current.config!,
    source: "network",
    verifiedAt: new Date(verifiedAt).toISOString(),
  };
  projectHeader(context, current, header);
  await refreshNamePins(context, configUrl, header);
  return header;
}
async function cachedHeader(
  context: SwarmContext,
  record: LocalMembership,
): Promise<SwarmHeader | undefined> {
  const config = record.config;
  if (!config || !record.secret) return;
  const cached = withState(context, (state) =>
    state.swarmHeader(record.account, record.configUrl),
  ) as
    | {
        head: Variable;
        snapshot: string;
        verifiedAt: number;
        headId: string;
        epoch?: number;
        stateCid?: string;
      }
    | undefined;
  const age = cached ? Date.now() - cached.verifiedAt : NaN;
  if (
    !cached ||
    cached.headId !== config.headId ||
    (cached.epoch !== undefined && cached.epoch !== config.epoch) ||
    !(age >= 0 && age < (context.cacheTtl ?? 300) * 1000)
  )
    return;
  const cachedSnapshot = object(
    dagCbor.decode(Buffer.from(cached.snapshot, "base64")),
    "cached State",
  );
  const { stateBundle, ...legacySnapshot } = cachedSnapshot;
  const snapshot = decodeSnapshot(dagCbor.encode(legacySnapshot));
  if (stateBundle !== undefined) {
    const data = object(stateBundle, "cached State Bundle");
    const keys = Object.keys(data).sort().join();
    if (
      ![
        "cid,meta",
        "cid,configUrl,meta",
        "cid,configUrl,meta,unixfsRoot",
      ].includes(keys) ||
      typeof data.cid !== "string" ||
      exactCid(data.cid) !== data.cid ||
      (cached.stateCid !== undefined && data.cid !== cached.stateCid)
    )
      throw new HostError("Invalid cached State Bundle.");
    const meta = parseSwarmMeta(data.meta);
    if (data.unixfsRoot !== undefined) {
      const rootInfo = object(data.unixfsRoot, "cached UnixFS root");
      if (
        rootInfo.version !== 7 ||
        typeof rootInfo.entryFile !== "string" ||
        typeof rootInfo.typeFile !== "string"
      )
        throw new HostError("Invalid cached v7 UnixFS root metadata.");
      const parsed = parseSwarmRootState({
        v: 7,
        configUrl: data.configUrl,
        ...meta,
      });
      snapshot.stateBundle = {
        meta,
        cid: data.cid,
        configUrl: parsed.configUrl,
        unixfsRoot: {
          version: 7,
          entryFile: rootInfo.entryFile,
          typeFile: rootInfo.typeFile,
        },
      };
    } else {
      const parsed = parseSwarmState({
        v: data.configUrl === undefined ? 5 : 6,
        ...meta,
        ...(data.configUrl === undefined ? {} : { configUrl: data.configUrl }),
        names: {},
      });
      snapshot.stateBundle = {
        meta,
        cid: data.cid,
        ...(parsed.configUrl === undefined
          ? {}
          : { configUrl: parsed.configUrl }),
      };
    }
    checkStateOrigin(snapshot, record.configUrl);
  }
  let stateCid = cached.stateCid;
  if (!stateCid) {
    const headRoot = headValue(cached.head).root;
    if (CID.parse(headRoot).code === dagPb.code) {
      stateCid = headRoot;
    } else {
      try {
        stateCid = (
          await readPublication(context.store, headRoot)
        ).state.toString();
      } catch (cause) {
        if (cause instanceof ContentError && cause.code === "missing_block")
          return;
        throw cause;
      }
    }
  }
  return {
    head: headValue(cached.head),
    snapshot,
    stateCid,
    config,
    source: "cache",
    verifiedAt: new Date(cached.verifiedAt).toISOString(),
  };
}
function projectHeader(
  context: SwarmContext,
  record: LocalMembership,
  header: SwarmHeader,
): void {
  const member = header.config.members.find(
    (item) => item.publicKey === record.account,
  );
  if (!member || record.owner !== header.config.owner)
    throw new HostError(
      "Projection membership does not match the verified account.",
    );
  const binding: SwarmProjection = {
    account: record.account,
    swarm: record.configUrl,
    stateCid: header.stateCid,
    root: header.head.root,
    valueCid: header.head.cid,
    verifiedAt: Date.parse(header.verifiedAt),
    headId: header.config.headId,
    epoch: header.config.epoch,
    membership: JSON.stringify({ owner: record.owner, member }),
  };
  withState(context, (state) => {
    state.projectSwarm(binding, header.snapshot.names, () => []);
  });
  header.projection = binding;
}
function headerProjection(header: SwarmHeader): SwarmProjection {
  if (!header.projection)
    throw new HostError("A verified account projection is required.");
  return header.projection;
}
export async function localHeader(context: SwarmContext, url: string) {
  if (isLocalSwarm(url))
    return { header: await readLocalSwarmHeader(context), account: "local" };
  if (context.forceRefresh) return;
  canonicalSwarmUrl(url);
  const record = await localForRead(context, url);
  const header = await cachedHeader(context, record);
  if (!header) return;
  const config = parseOrganization(header.config, url, false);
  const member = config.members.find(
    (item) => item.publicKey === record.account,
  );
  if (!member || config.owner !== record.owner)
    throw new HostError(
      "Cached membership no longer matches the account or Owner.",
    );
  if (
    record.account !== config.owner &&
    (config.v === 3
      ? typeof member.approvalId !== "string"
      : !record.request ||
        record.request.v !== 1 ||
        record.request.id !== member.requestId ||
        record.request.peerId !== member.peerId ||
        !member.approval)
  )
    throw new HostError("Cached membership does not match the saved Request.");
  await validateMembershipSecret(record, config, member);
  const c = coordinates(url);
  await checkCachedNode(
    context.stateDir,
    nodeScope(c.service, c.scopeId),
    config.epoch,
    member.peerId,
  );
  projectHeader(context, record, header);
  if (
    withState(context, (state) =>
      state
        .contentPins()
        .some((pin) => pin.swarm === url && pin.status !== "deleting"),
    )
  ) {
    await lazyPrivateSource(context, url, record.account, header.config);
    header.localSourceReady = true;
    await refreshNamePins(context, url, header);
  }
  return { header, account: record.account };
}

// SharedContent invokes this source only after a genuine local ENOENT. Its
// store is not replaced from inside its own pending read (which would deadlock).
export async function lazyPrivateSource(
  context: SwarmContext,
  url: string,
  account: string,
  basis: Organization,
) {
  rejectLocalSwarm(url, "private Kubo networking");
  const finishPrevious = context.finishRead;
  delete context.finishRead;
  await finishPrevious?.();
  const lifetime = new AbortController();
  let pending: Promise<ReturnType<typeof kuboSource>> | undefined;
  const load = async (signal: AbortSignal) => {
    const scoped: SwarmContext = { ...context };
    // Re-read the protected HOME binding and live approval on the first miss;
    // do not serve an old resolved Name through a different epoch or identity.
    delete scoped.identity;
    const authorize = async () => {
      const record = await approvedMembership(scoped, url, signal);
      signal.throwIfAborted();
      if (
        record.account !== account ||
        record.config!.owner !== basis.owner ||
        record.config!.epoch !== basis.epoch ||
        record.config!.headId !== basis.headId
      )
        throw new HostError(
          "Swarm membership changed since this cached HEAD; retry with --refresh.",
        );
      const { source } = await privateSource(scoped, record, signal);
      await context.ensureDaemon?.();
      return source;
    };
    // Same lock order as Owner rotation: credentials first, then the node.
    return withSwarmLock(context, await directory(scoped), authorize, signal);
  };
  const previous = context.store;
  const store = previous.withLocalSource({
    block: {
      async get(cid, options = {}) {
        const signal = options.signal
          ? AbortSignal.any([lifetime.signal, options.signal])
          : lifetime.signal;
        signal.throwIfAborted();
        const source = await (pending ??= load(signal));
        signal.throwIfAborted();
        return source.block.get(cid, { signal });
      },
    },
  });
  derivedLocalStores.add(store);
  context.store = store;
  if (derivedLocalStores.has(previous)) {
    await previous.close();
  }
  delete context.node;
  delete context.sourcePeers;
  context.finishRead = async () => {
    lifetime.abort();
    await pending?.catch(() => {});
  };
}
interface Creation {
  stateVersion?: 6 | 7;
  configReservationCid?: string;
  configPublished?: boolean;
  owner: string;
  service: string;
  encryption?: EncryptionIdentity;
  key: string;
  name: string;
  description: string;
  createdAt: string;
  personal?: { name: string; description: string };
  profile?: Profile;
  scopeId?: string;
  headId?: string;
  profileId?: string;
  configId?: string;
  config?: Organization;
  seed?: { root: string; car: string; roots: string[] };
}
export async function createSwarm(
  context: SwarmContext,
  options: {
    service?: string;
    resume?: string;
    properties?: { name: string; description: string };
    alias?: string;
    addresses?: string[];
  } = {},
): Promise<string> {
  if (options.alias === LOCAL_SWARM_ALIAS)
    throw new HostError(
      `Swarm alias "${LOCAL_SWARM_ALIAS}" is reserved for the built-in local Swarm.`,
    );
  if (
    (options.properties?.name.length ?? 0) > 256 ||
    (options.properties?.description.length ?? 0) > 2048 ||
    (options.addresses?.length ?? 0) > 16
  )
    throw new HostError(
      "Organization name/description or address limit exceeded.",
    );
  const service = canonicalService(context.pointerService ?? "");
  if (
    !context.pointerApiKey ||
    (options.service && options.service !== service)
  )
    throw new HostError(
      "Configure origin-bound pointers.service/apiKey before creating a Scope.",
    );
  const identity = await contextIdentity(context, true),
    op = options.resume ?? uniqueId(),
    dir = await directory(context);
  const personal = await ensureAccountProfile(context);
  if (!POINTER_ID_PATTERN.test(op))
    throw new HostError("Invalid creation resume ID.");
  return withPrivateLock(dir, async () => {
    let record = await readPrivate<Creation>(dir, `creation-${op}.json`);
    if (options.alias !== undefined) {
      const existingUrl =
        record?.scopeId && record.configId
          ? `${service}/v1/${record.scopeId}/${record.configId}`
          : undefined;
      withState(context, (state) => {
        state.checkSwarmAlias(options.alias!, existingUrl);
      });
    }
    if (!record) {
      if (options.resume) throw new HostError("Unknown creation operation.");
      record = {
        stateVersion: 7,
        owner: identity.publicKey,
        service,
        key: randomBytes(32).toString("hex"),
        name: options.properties?.name ?? "",
        description: options.properties?.description ?? "",
        createdAt: new Date().toISOString(),
        personal: { name: personal.name, description: personal.description },
      };
      await writePrivate(dir, `creation-${op}.json`, record);
    }
    if (record.owner !== identity.publicKey || record.service !== service)
      throw new HostError("Creation belongs to another Owner or service.");
    const save = () => writePrivate(dir, `creation-${op}.json`, record);
    const api = client(context, service, identity);
    const reservesConfig =
      record.stateVersion === 6 || record.stateVersion === 7;
    try {
      if (reservesConfig) {
        if (!record.scopeId) {
          record.scopeId = (await api.createScope(`${op}.scope`)).id;
          await save();
        }
        if (!record.configId) {
          // Reserve the Config address, not a Config or a temporary HEAD.
          const reservation = await api.create(
            record.scopeId,
            {
              v: 1,
              kind: "ipab-config-reservation",
              owner: record.owner,
              operation: op,
            },
            `${op}.config-reserve`,
          );
          record.configId = reservation.id;
          record.configReservationCid = reservation.cid;
          await save();
        }
      }
      if (!record.seed) {
        if (record.headId)
          throw new HostError(
            "Legacy creation has an unseeded HEAD. Preserve this recovery record and explicitly migrate the Swarm; it cannot complete as a newly seeded Swarm.",
          );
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
        let root: string;
        if (record.stateVersion === 7) {
          const emptyRoot = CID.parse(
            await writeV7RootBundle(
              context.store,
              {
                templatePath: "ipab/templates",
                registryPath: "ipab/registry",
                skillPath: "ipab/skills",
              },
              `${service}/v1/${record.scopeId!}/${record.configId!}`,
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
          root = currentRoot.toString();
        } else {
          root = await publication(
            context.store,
            await writeStateBundle(
              context.store,
              {
                templatePath: "ipab/templates",
                registryPath: "ipab/registry",
                skillPath: "ipab/skills",
              },
              names,
              record.stateVersion === 6
                ? `${service}/v1/${record.scopeId!}/${record.configId!}`
                : undefined,
            ),
          );
        }
        const roots = await frozenPublicationClosure(context.store, root);
        record.seed = {
          root,
          roots,
          car: Buffer.from(await contentCar(context.store, roots)).toString(
            "base64",
          ),
        };
        await save();
      }
      const seedBytes = Buffer.from(record.seed.car, "base64");
      const seed = await CarBlockIterator.fromIterable(
        streamChunks(new Blob([seedBytes]).stream()),
      );
      const carBlocks: Array<readonly [CID, Uint8Array]> = [];
      for await (const block of seed) carBlocks.push([block.cid, block.bytes]);
      await putBlocksConcurrent(context.store, carBlocks);
      if (!record.scopeId) {
        record.scopeId = (await api.createScope(`${op}.scope`)).id;
        await save();
      }
      const node = await prepareNode(
        context.stateDir,
        nodeScope(service, record.scopeId),
        context.listen,
        identity,
      );
      if (!record.headId) {
        record.headId = (
          await api.create(
            record.scopeId,
            { root: record.seed.root },
            `${op}.head`,
          )
        ).id;
        await save();
      }
      if (!record.profileId) {
        if (!record.profile) {
          const addresses = options.addresses ?? [];
          for (const address of addresses)
            validateAddress(address, node.peerId);
          record.profile = {
            ...(record.personal ?? { name: record.name }),
            addresses,
            pivot: context.pivot ?? false,
            updatedAt: record.createdAt,
          };
          await save();
        }
        record.profileId = (
          await api.create(record.scopeId, record.profile, `${op}.profile`)
        ).id;
        await save();
      }
      if (!record.config) {
        record.config = {
          v: 3,
          scopeId: record.scopeId,
          owner: identity.publicKey,
          name: record.name,
          description: record.description,
          headId: record.headId,
          epoch: 1,
          bootstrap: [],
          members: [
            {
              publicKey: identity.publicKey,
              role: context.pivot ? "pivot" : "ordinary",
              peerId: node.peerId,
              profileId: record.profileId,
              approvalId: null,
            },
          ],
        };
        await save();
      }
      if (!record.configId) {
        record.configId = (
          await api.create(
            record.scopeId,
            configValue(record.config),
            `${op}.config`,
          )
        ).id;
        await save();
      }
      if (reservesConfig && !record.configPublished) {
        if (!record.configReservationCid)
          throw new HostError(
            "Creation Config reservation checkpoint is missing.",
          );
        const value = configValue(record.config);
        const current = await api.read(record.scopeId, record.configId);
        if (current.cid !== (await valueCid(value))) {
          if (current.cid !== record.configReservationCid)
            throw new HostError(
              "Creation Config reservation was changed; refusing to overwrite it.",
            );
          await api.write(
            record.scopeId,
            record.configId,
            value,
            record.configReservationCid,
            `${op}.config`,
          );
        }
        record.configPublished = true;
        await save();
      }
      const configUrl = `${service}/v1/${record.scopeId}/${record.configId}`;
      const cert = await issueScopeCertificate(
        {
          v: 1,
          service,
          scopeId: record.scopeId,
          subject: identity.publicKey,
          write: [record.headId, record.profileId],
        },
        await importPrivateKeyPkcs8(identity.privateKey),
      );
      const membership: LocalMembership = {
        configUrl,
        owner: identity.publicKey,
        account: identity.publicKey,
        config: record.config,
        secret: { certificate: cert, swarmKey: record.key },
      };
      await saveLocal(context, membership);
      await activate(context, membership);
      const head = await api.read(record.scopeId, record.headId);
      await provideContent(
        context.store,
        [...new Set([headValue(head).root, ...record.seed.roots])],
        context.node!.api,
        context.fetch,
        context.node!.auth,
      );
      withState(context, (state) =>
        state.registerSwarm(configUrl, options.alias),
      );
      return configUrl;
    } catch (cause) {
      throw new HostError(
        `Swarm creation incomplete: ${message(cause)}. Resume only with swarm create --resume ${op}.`,
      );
    }
  });
}
const requestMessageV2 = (request: Omit<MembershipRequest, "signature">) =>
  JSON.stringify(["IPAB-REQUEST/2", request]);
const legacyRequestMessage = (
  request: Omit<LegacyMembershipRequest, "signature" | "peerSignature">,
) => JSON.stringify(["IPAB-REQUEST/1", request]);
const requestDigest = (request: MembershipRequest) =>
  createHash("sha256").update(JSON.stringify(request)).digest("hex");
export async function exportRequest(
  context: SwarmContext,
  url: string,
  output: string,
): Promise<string> {
  rejectLocalSwarm(url, "swarm export");
  const record = await local(context, canonicalSwarmUrl(url));
  if (!record.request) throw new HostError("Owner membership has no Request.");
  const handle = await open(output, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record.request, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return record.request.member;
}
export async function requestMembership(
  context: SwarmContext,
  url: string,
  options: {
    output?: string;
    role?: MemberRole;
  },
): Promise<{
  ownerFingerprint: string;
  request: MembershipRequest;
  file?: string;
}> {
  rejectLocalSwarm(url, "swarm request");
  if ("name" in options)
    throw new HostError(
      "Set your account-wide name with ipab profile --name NAME; membership requests no longer embed display names.",
    );
  const desiredRole: MemberRole = options.role ?? "ordinary";
  canonicalSwarmUrl(url);
  const identity = await contextIdentity(context, true);
  const { config } = await fetchConfig(context, url);
  const dir = await directory(context);
  await withPrivateLock(dir, async () => {
    const existing = await readPrivate<LocalMembership>(dir, localName(url));
    if (existing) {
      if (
        existing.account !== identity.publicKey ||
        existing.owner !== config.owner
      )
        throw new HostError(
          "Existing Request belongs to a different identity or pinned Owner.",
        );
      if (!existing.request)
        throw new HostError("This identity is already the Owner.");
      if (
        existing.request.v === 2 &&
        (options.role === undefined || existing.request.role === desiredRole)
      )
        return;
    }
    const body: Omit<MembershipRequest, "signature"> = {
      v: 2,
      requestedAt: new Date().toISOString(),
      configUrl: url,
      owner: config.owner,
      member: identity.publicKey,
      role: desiredRole,
    };
    const request: MembershipRequest = {
      ...body,
      signature: await signEd25519(
        await importPrivateKeyPkcs8(identity.privateKey),
        requestMessageV2(body),
      ),
    };
    await saveLocal(context, {
      configUrl: url,
      owner: config.owner,
      account: identity.publicKey,
      request,
    });
  });
  const file =
    options.output === undefined ? undefined : resolve(options.output);
  if (file !== undefined) await exportRequest(context, url, file);
  const record = await local(context, url);
  if (!record.request || record.request.v !== 2)
    throw new HostError("Stored Request is not a valid v2 Request.");
  return {
    ownerFingerprint: await keyId(record.owner),
    request: record.request,
    ...(file === undefined ? {} : { file }),
  };
}
export async function verifiedRequest(
  path: string,
): Promise<MembershipRequest> {
  if ((await lstat(path)).size > 16 * 1024)
    throw new HostError("Request file exceeds 16 KiB.");
  return verifiedRequestStream(createReadStream(path));
}
export async function verifiedRequestStream(
  input: AsyncIterable<string | Uint8Array>,
): Promise<MembershipRequest> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += bytes.byteLength;
    if (size > 16 * 1024) throw new HostError("Request input exceeds 16 KiB.");
    chunks.push(bytes);
  }
  let value: unknown;
  try {
    value = JSON.parse(
      Buffer.concat(chunks)
        .toString("utf8")
        .replace(/^\uFEFF/, ""),
    );
  } catch (cause) {
    throw new HostError(`Invalid Request JSON: ${message(cause)}.`);
  }
  return verifyRequest(value);
}
async function verifyRequest(input: unknown): Promise<MembershipRequest> {
  const fields = object(input, "Request");
  if (fields.v === 1)
    throw new HostError(
      "Legacy Request v1 is unsupported; ask the applicant to regenerate a Request with swarm request.",
    );
  if (
    Object.keys(fields).sort().join() !==
      "configUrl,member,owner,requestedAt,role,signature,v" ||
    fields.v !== 2
  )
    throw new HostError("Invalid self-contained Request format.");
  const { member, owner, requestedAt, configUrl, role, signature } = fields;
  if (
    !isCanonicalPublicKey(member) ||
    !isCanonicalPublicKey(owner) ||
    typeof requestedAt !== "string" ||
    !Number.isFinite(Date.parse(requestedAt)) ||
    typeof configUrl !== "string" ||
    canonicalSwarmUrl(configUrl) !== configUrl ||
    (role !== "ordinary" && role !== "pivot") ||
    typeof signature !== "string"
  )
    throw new HostError("Invalid self-contained Request.");
  const body: Omit<MembershipRequest, "signature"> = {
    v: 2,
    requestedAt,
    configUrl,
    owner,
    member,
    role,
  };
  if (
    !(await verifyEd25519(
      await importPublicKeyRaw(member),
      signature,
      requestMessageV2(body),
    ))
  )
    throw new HostError("Request member signature proof is invalid.");
  return { ...body, signature };
}
async function verifyLegacyRequest(
  input: unknown,
): Promise<LegacyMembershipRequest> {
  const fields = object(input, "Request");
  if (
    Object.keys(fields).sort().join() !==
      "configUrl,encryptionKey,id,member,name,owner,peerId,peerPublicKey,peerSignature,requestedAt,scopeId,signature,v" ||
    fields.v !== 1
  )
    throw new HostError("Invalid self-contained Request format.");
  const {
    id,
    member,
    owner,
    name,
    encryptionKey,
    requestedAt,
    configUrl,
    scopeId,
    peerId: requestPeer,
    peerPublicKey,
    peerSignature,
    signature,
  } = fields;
  if (
    typeof id !== "string" ||
    !POINTER_ID_PATTERN.test(id) ||
    !isCanonicalPublicKey(member) ||
    !isCanonicalPublicKey(owner) ||
    typeof name !== "string" ||
    name.length > 256 ||
    typeof encryptionKey !== "string" ||
    encryptionKey.length > 256 ||
    typeof requestedAt !== "string" ||
    !Number.isFinite(Date.parse(requestedAt)) ||
    typeof configUrl !== "string" ||
    typeof scopeId !== "string" ||
    coordinates(configUrl).scopeId !== scopeId ||
    !isCanonicalPublicKey(peerPublicKey) ||
    typeof requestPeer !== "string" ||
    peerId(peerPublicKey) !== requestPeer ||
    typeof peerSignature !== "string" ||
    typeof signature !== "string"
  )
    throw new HostError("Invalid self-contained Request.");
  const body: Omit<LegacyMembershipRequest, "signature" | "peerSignature"> = {
    v: 1,
    id,
    requestedAt,
    configUrl,
    scopeId,
    owner,
    name,
    member,
    encryptionKey,
    peerId: requestPeer,
    peerPublicKey,
  };
  if (
    !(await verifyEd25519(
      await importPublicKeyRaw(peerPublicKey),
      peerSignature,
      legacyRequestMessage(body),
    )) ||
    !(await verifyEd25519(
      await importPublicKeyRaw(member),
      signature,
      JSON.stringify(["IPAB-REQUEST-MEMBER/1", body, peerSignature]),
    ))
  )
    throw new HostError(
      "Request member or PeerID possession proof is invalid.",
    );
  return { ...body, peerSignature, signature };
}
export async function membershipRequestSummary(
  request: MembershipRequest,
): Promise<string> {
  return [
    `Target: ${request.configUrl}`,
    `Role: ${request.role}`,
    `Member public key: ${request.member}`,
    `Member fingerprint: ${await keyId(request.member)}`,
    `PeerID: ${peerId(request.member)}`,
    `Requested at: ${JSON.stringify(request.requestedAt)}`,
    "Verify the applicant through an independent trusted channel before approving.",
  ].join("\n");
}
interface ApprovalOperation {
  owner: string;
  request: MembershipRequest;
  operation: string;
  createdAt: string;
  pivot?: boolean;
  profileId?: string;
  completed?: boolean;
  value?: Organization;
  pendingApprovals?: Record<string, ApprovalEnvelopeV2>;
  retiredVariables?: string[];
  baseline?: string;
}
async function ownerCheck(
  context: SwarmContext,
  url: string,
): Promise<{ identity: Identity; record: LocalMembership }> {
  const identity = await contextIdentity(context),
    record = await readyMembership(context, url);
  if (identity.publicKey !== record.owner)
    throw new HostError(
      "Only the pinned Owner can manage membership or organization configuration.",
    );
  const transition = await readPrivate<Removal>(
    await directory(context),
    `transition-${localName(url)}`,
  );
  if (transition && !transition.completed)
    throw new HostError(
      "Organization switch incomplete: run swarm resume for this URL before other Owner changes.",
    );
  return { identity, record };
}
export async function approveMembership(
  context: SwarmContext,
  input: string | MembershipRequest,
  options: { again?: boolean; pivot?: boolean } = {},
): Promise<string> {
  const request =
      typeof input === "string"
        ? await verifiedRequest(input)
        : await verifyRequest(input),
    url = request.configUrl;
  rejectLocalSwarm(url, "swarm approve");
  const dir = await directory(context);
  return withPrivateLock(dir, async () => {
    const { identity, record } = await ownerCheck(context, url);
    if (request.owner !== identity.publicKey)
      throw new HostError("Request targets a different Owner.");
    const journalName = `approval-${requestDigest(request)}.json`;
    let operation = await readPrivate<ApprovalOperation>(dir, journalName);
    if (operation && !operation.completed && options.again)
      throw new HostError(
        "The prior approval is unconfirmed; resume the same Request without --again before starting a new explicit approval.",
      );
    if (operation?.completed && !options.again) {
      if (
        operation.owner !== identity.publicKey ||
        JSON.stringify(operation.request) !== JSON.stringify(request)
      )
        throw new HostError(
          "This Request differs from advisory history; manually verify it and use --again for a new explicit approval.",
        );
      if (Boolean(operation.pivot) !== Boolean(options.pivot))
        throw new HostError(
          "This Request was previously approved with different Pivot authority; use swarm pivot grant or --again after fresh manual confirmation.",
        );
      context.diagnostic?.(
        `Previously approved Request from ${request.member} at ${request.requestedAt}. History is advisory, not a revocation boundary.`,
      );
      context.diagnostic?.(
        "Reusing the completed approval result without granting new authority. Use --again only after fresh manual confirmation.",
      );
      return url;
    }
    if (!operation || options.again) {
      operation = {
        owner: identity.publicKey,
        request,
        operation: uniqueId(),
        createdAt: new Date().toISOString(),
        ...(options.pivot ? { pivot: true } : {}),
      };
      await writePrivate(dir, journalName, operation);
    }
    if (
      operation.owner !== identity.publicKey ||
      JSON.stringify(operation.request) !== JSON.stringify(request) ||
      Boolean(operation.pivot) !== Boolean(options.pivot)
    )
      throw new HostError("Saved approval does not match this exact Request.");
    const save = () => writePrivate(dir, journalName, operation);
    const c = coordinates(url),
      api = client(context, c.service, identity);
    const fetched = await fetchConfig(context, url);
    if (
      fetched.config.epoch !== record.config!.epoch ||
      fetched.config.headId !== record.config!.headId
    )
      throw new HostError(
        "Owner local keys are not synchronized with this organization epoch.",
      );
    if (!operation.profileId) {
      const existingProfile = fetched.config.members.find(
        (m) => m.publicKey === request.member,
      )?.profileId;
      if (existingProfile) operation.profileId = existingProfile;
      if (!operation.profileId)
        operation.profileId = (
          await api.create(
            c.scopeId,
            {
              name: "",
              description: "",
              addresses: [],
              ...(operation.pivot || request.role === "pivot"
                ? { pivot: true }
                : {}),
              updatedAt: operation.createdAt,
            },
            `${operation.operation}.profile`,
          )
        ).id;
      await save();
    }
    if (!operation.value) {
      if (request.member === identity.publicKey)
        throw new HostError("Owner cannot request member approval.");
      const previous = fetched.config.members.find(
        (m) => m.publicKey === request.member,
      );
      const remaining = fetched.config.members.filter(
        (m) => m.publicKey !== request.member,
      );
      if (remaining.length >= 256)
        throw new HostError("Organization member limit is 256.");
      const pendingApprovals: Record<string, ApprovalEnvelopeV2> = {};
      const retiredVariables: string[] = [];
      if (previous?.memberId) retiredVariables.push(previous.memberId);
      if (typeof previous?.approvalId === "string")
        retiredVariables.push(previous.approvalId);
      const members: Member[] = [];
      const ownerPrivateKey = await importPrivateKeyPkcs8(identity.privateKey);
      for (const existing of remaining) {
        const derivedPeer = peerId(existing.publicKey);
        const existingRole: MemberRole =
          existing.role ?? (existing.pivotAuthority ? "pivot" : "ordinary");
        if (existing.publicKey === identity.publicKey) {
          if (existing.memberId) retiredVariables.push(existing.memberId);
          members.push({
            publicKey: existing.publicKey,
            role: existingRole,
            peerId: derivedPeer,
            profileId: existing.profileId,
            approvalId: null,
          });
          continue;
        }
        if (fetched.config.v === 3) {
          members.push({
            publicKey: existing.publicKey,
            role: existingRole,
            peerId: derivedPeer,
            profileId: existing.profileId,
            approvalId: existing.approvalId ?? null,
          });
          continue;
        }
        if (existing.memberId) retiredVariables.push(existing.memberId);
        const migratedCertificate = await issueScopeCertificate(
          {
            v: 1,
            service: c.service,
            scopeId: c.scopeId,
            subject: existing.publicKey,
            write:
              existingRole === "pivot"
                ? [fetched.config.headId, existing.profileId]
                : [existing.profileId],
          },
          ownerPrivateKey,
        );
        pendingApprovals[existing.publicKey] = sealApprovalV2(
          {
            configUrl: url,
            owner: identity.publicKey,
            member: existing.publicKey,
            role: existingRole,
            profileId: existing.profileId,
            headId: fetched.config.headId,
            epoch: fetched.config.epoch,
          },
          {
            certificate: migratedCertificate,
            swarmKey: record.secret!.swarmKey,
          },
          identity,
        );
        members.push({
          publicKey: existing.publicKey,
          role: existingRole,
          peerId: derivedPeer,
          profileId: existing.profileId,
          approvalId: null,
        });
      }
      const effectiveRole: MemberRole =
        operation.pivot || request.role === "pivot" ? "pivot" : "ordinary";
      const memberPeer = peerId(request.member);
      const member: Member = {
        publicKey: request.member,
        role: effectiveRole,
        peerId: memberPeer,
        profileId: operation.profileId,
        approvalId: null,
      };
      const config: Organization = {
        ...fetched.config,
        v: 3,
        members,
      };
      const certificate = await issueScopeCertificate(
        {
          v: 1,
          service: c.service,
          scopeId: c.scopeId,
          subject: request.member,
          write:
            effectiveRole === "pivot"
              ? [config.headId, member.profileId]
              : [member.profileId],
        },
        ownerPrivateKey,
      );
      pendingApprovals[request.member] = sealApprovalV2(
        {
          configUrl: url,
          owner: identity.publicKey,
          member: request.member,
          role: effectiveRole,
          profileId: member.profileId,
          headId: config.headId,
          epoch: config.epoch,
        },
        { certificate, swarmKey: record.secret!.swarmKey },
        identity,
      );
      config.members.push(member);
      operation.value = config;
      operation.pendingApprovals = pendingApprovals;
      operation.retiredVariables = retiredVariables;
      operation.baseline = fetched.variable.cid;
      await save();
    }
    if (operation.value.v === 3) {
      for (const member of operation.value.members) {
        if (member.publicKey !== identity.publicKey && !member.approvalId) {
          const envelope = operation.pendingApprovals?.[member.publicKey];
          if (!envelope)
            throw new HostError(
              "Saved approval is missing its pending approval envelope.",
            );
          member.approvalId = await createApprovalRecord(
            api,
            c.scopeId,
            envelope,
            `${operation.operation}.${member.publicKey}.approval`,
          );
          delete operation.pendingApprovals![member.publicKey];
          await save();
        }
      }
    }
    const observed = await api.read(c.scopeId, c.configId);
    if (observed.cid !== (await valueCid(configValue(operation.value))))
      await api.write(
        c.scopeId,
        c.configId,
        configValue(operation.value),
        operation.baseline!,
        `${operation.operation}.publish`,
      );
    for (const variableId of operation.retiredVariables ?? []) {
      await retireVariable(
        api,
        c.scopeId,
        variableId,
        `${operation.operation}.retire.${variableId}`,
      );
    }
    operation.completed = true;
    await save();
    record.config = operation.value;
    await saveLocal(context, record);
    return url;
  });
}
export async function grantPivotAuthority(
  context: SwarmContext,
  url: string,
  memberPublicKey: string,
): Promise<{ configUrl: string; member: string; headId: string }> {
  rejectLocalSwarm(url, "swarm pivot grant");
  if (!isCanonicalPublicKey(memberPublicKey))
    throw new HostError("Invalid member public key.");
  const dir = await directory(context);
  return withPrivateLock(dir, async () => {
    const { identity, record } = await ownerCheck(context, url);
    if (memberPublicKey === identity.publicKey)
      throw new HostError("Owner already holds full Scope authority.");
    const c = coordinates(url),
      api = client(context, c.service, identity);
    for (let attempt = 0; attempt < 4; attempt++) {
      const fetched = await fetchConfig(context, url);
      if (
        fetched.config.epoch !== record.config!.epoch ||
        fetched.config.headId !== record.config!.headId
      )
        throw new HostError(
          "Owner local keys are not synchronized with this organization epoch.",
        );
      const existing = fetched.config.members.find(
        (m) => m.publicKey === memberPublicKey,
      );
      if (!existing) throw new HostError("Unknown member public key.");
      const certificate = await issueScopeCertificate(
        {
          v: 1,
          service: c.service,
          scopeId: c.scopeId,
          subject: existing.publicKey,
          write: [fetched.config.headId, existing.profileId],
        },
        await importPrivateKeyPkcs8(identity.privateKey),
      );
      const approval = sealApprovalV2(
        {
          configUrl: url,
          owner: identity.publicKey,
          member: existing.publicKey,
          role: "pivot",
          profileId: existing.profileId,
          headId: fetched.config.headId,
          epoch: fetched.config.epoch,
        },
        { certificate, swarmKey: record.secret!.swarmKey },
        identity,
      );
      const newApprovalId = await createApprovalRecord(
        api,
        c.scopeId,
        approval,
        uniqueId(),
      );
      const updatedMember: Member = {
        publicKey: existing.publicKey,
        role: "pivot",
        peerId: peerId(existing.publicKey),
        profileId: existing.profileId,
        approvalId: newApprovalId,
      };
      const nextConfig: Organization = {
        ...fetched.config,
        v: 3,
        members: fetched.config.members.map((m) =>
          m.publicKey === memberPublicKey ? updatedMember : m,
        ),
      };
      try {
        await api.write(
          c.scopeId,
          c.configId,
          configValue(nextConfig),
          fetched.variable.cid,
          uniqueId(),
        );
      } catch (cause) {
        if (cause instanceof ScopeApiError && cause.status === 412) continue;
        throw cause;
      }
      if (typeof existing.approvalId === "string")
        await retireVariable(
          api,
          c.scopeId,
          existing.approvalId,
          `grant.${existing.approvalId}`,
        );
      record.config = nextConfig;
      await saveLocal(context, record);
      return {
        configUrl: url,
        member: existing.publicKey,
        headId: fetched.config.headId,
      };
    }
    throw new HostError(
      "Organization configuration is busy; retry granting Pivot authority.",
    );
  });
}
export async function updateSwarm(
  context: SwarmContext,
  url: string,
  changes: { name?: string; description?: string },
) {
  rejectLocalSwarm(url, "swarm update");
  if (
    (changes.name?.length ?? 0) > 256 ||
    (changes.description?.length ?? 0) > 2048
  )
    throw new HostError("Organization name/description limit exceeded.");
  const { identity, record } = await ownerCheck(context, url),
    c = coordinates(url);
  if (changes.name === undefined && changes.description === undefined)
    throw new HostError("swarm update requires name or description.");
  const fetched = await fetchConfig(context, url),
    config = { ...fetched.config, ...changes };
  const result = await client(context, c.service, identity).write(
    c.scopeId,
    c.configId,
    configValue(config),
    fetched.variable.cid,
    uniqueId(),
  );
  record.config = config;
  await saveLocal(context, record);
  return {
    configUrl: url,
    headId: config.headId,
    valueCid: result.cid,
    properties: { name: config.name, description: config.description },
  };
}
export async function updateProfile(
  context: SwarmContext,
  url: string,
  changes: { addresses?: string[]; pivot?: boolean },
): Promise<Profile> {
  rejectLocalSwarm(url, "swarm profile");
  if ("name" in changes || "description" in changes)
    throw new HostError(
      "Use ipab profile --name NAME --description TEXT for personal data; swarm profile configures network addresses only.",
    );
  if ((changes.addresses?.length ?? 0) > 16)
    throw new HostError("Profile address limit is 16.");
  if (changes.addresses === undefined && changes.pivot === undefined)
    throw new HostError(
      "swarm profile requires --address MULTIADDR or --pivot true|false; use ipab profile to read personal data.",
    );
  const record = await readyMembership(context, url),
    identity = await contextIdentity(context),
    c = coordinates(url);
  const member = record.config!.members.find(
    (m) => m.publicKey === identity.publicKey,
  )!;
  for (const address of changes.addresses ?? [])
    validateAddress(address, member.peerId);
  const api = client(
    context,
    c.service,
    identity,
    identity.publicKey === record.owner ? undefined : record.secret,
  );
  const existing = await api.read(c.scopeId, member.profileId);
  const profile = {
    ...parseProfile(existing.value, member.peerId),
    ...changes,
    updatedAt: new Date().toISOString(),
  };
  await api.write(
    c.scopeId,
    member.profileId,
    profile,
    existing.cid,
    uniqueId(),
  );
  if (
    changes.pivot !== undefined &&
    identity.publicKey === record.owner &&
    record.config!.v === 3
  ) {
    const desiredRole: MemberRole = changes.pivot ? "pivot" : "ordinary";
    const fetched = await fetchConfig(context, url);
    const currentOwner = fetched.config.members.find(
      (entry) => entry.publicKey === identity.publicKey,
    );
    if (
      fetched.config.v === 3 &&
      currentOwner &&
      currentOwner.role !== desiredRole
    ) {
      const updatedConfig: Organization = {
        ...fetched.config,
        members: fetched.config.members.map((entry) =>
          entry.publicKey === identity.publicKey
            ? { ...entry, role: desiredRole }
            : entry,
        ),
      };
      await api.write(
        c.scopeId,
        c.configId,
        configValue(updatedConfig),
        fetched.variable.cid,
        uniqueId(),
      );
      record.config = updatedConfig;
      await saveLocal(context, record);
    }
  }
  if (changes.addresses !== undefined)
    await writePrivate(await directory(context), `pivot-${localName(url)}`, {
      manual: changes.addresses,
    });
  if (changes.addresses !== undefined && !context.pivot)
    context.diagnostic?.(
      "Manual addresses saved; they are discovery candidates only when swarm.pivot=true. Ordinary nodes do not provide relay service.",
    );
  return profile;
}
interface Removal {
  owner: string;
  url: string;
  operation: string;
  member: string;
  oldConfig: Organization;
  configCid: string;
  newKey: string;
  oldKey: string;
  finalHead?: Variable;
  finalCaptured?: boolean;
  finalClosureRoots?: string[];
  newHeadId?: string;
  nextConfig?: Organization;
  pendingApprovals?: Record<string, ApprovalEnvelopeV2>;
  published?: boolean;
  completed?: boolean;
}
export async function removeMember(
  context: SwarmContext,
  url: string,
  member: string,
): Promise<void> {
  rejectLocalSwarm(url, "swarm exclude");
  const dir = await directory(context);
  await withPrivateLock(dir, async () => {
    const { identity, record: membership } = await ownerCheck(context, url);
    if (member === identity.publicKey)
      throw new HostError("Owner removal/recovery is unsupported.");
    const fetched = await fetchConfig(context, url);
    if (!fetched.config.members.some((m) => m.publicKey === member))
      throw new HostError("Unknown member public key.");
    const record: Removal = {
      owner: identity.publicKey,
      url,
      operation: uniqueId(),
      member,
      oldConfig: fetched.config,
      configCid: fetched.variable.cid,
      oldKey: membership.secret!.swarmKey,
      newKey: randomBytes(32).toString("hex"),
    };
    await writePrivate(dir, `transition-${localName(url)}`, record);
  });
  await resumeRemoval(context, url);
}
export async function resumeRemoval(
  context: SwarmContext,
  url: string,
): Promise<void> {
  rejectLocalSwarm(url, "swarm resume");
  const dir = await directory(context);
  return withPrivateLock(dir, async () => {
    const identity = await contextIdentity(context);
    const record = await readPrivate<Removal>(
      dir,
      `transition-${localName(url)}`,
    );
    if (!record || record.owner !== identity.publicKey || record.url !== url)
      throw new HostError("No resumable switch owned by this identity.");
    if (record.completed) return;
    const c = coordinates(url),
      api = client(context, c.service, identity);
    const save = () =>
      writePrivate(dir, `transition-${localName(url)}`, record);
    try {
      if (!record.finalHead) {
        record.finalHead = await api.freeze(
          c.scopeId,
          record.oldConfig.headId,
          `${record.operation}.freeze`,
        );
        await save();
      }
      // Fetch the frozen final DAG while the old private network is still connected.
      // A publication acknowledged immediately before freeze may not be cached on Owner.
      const membershipBeforeSwitch = await local(context, url);
      if (!record.finalCaptured) {
        membershipBeforeSwitch.config = record.oldConfig;
        membershipBeforeSwitch.secret!.swarmKey = record.oldKey;
        await activate(context, membershipBeforeSwitch);
        await readSnapshot(
          context.store,
          headValue(record.finalHead).root,
          url,
        );
        if (!record.finalClosureRoots) {
          record.finalClosureRoots = await frozenPublicationClosure(
            context.store,
            headValue(record.finalHead).root,
          );
          await save();
        }
        await provideContent(
          context.store,
          record.finalClosureRoots,
          context.node!.api,
          context.fetch,
          context.node!.auth,
        );
        record.finalCaptured = true;
        await save();
      }
      if (
        !record.finalClosureRoots ||
        record.finalClosureRoots[0] !== headValue(record.finalHead).root
      )
        throw new HostError(
          "Frozen publication closure is missing; refusing to retire the old network or HEAD.",
        );
      if (!record.newHeadId) {
        record.newHeadId = (
          await api.create(
            c.scopeId,
            record.finalHead.value,
            `${record.operation}.newhead`,
          )
        ).id;
        await save();
      }
      if (!record.nextConfig) {
        const pendingApprovals: Record<string, ApprovalEnvelopeV2> = {};
        const config: Organization = {
          ...record.oldConfig,
          v: 3,
          headId: record.newHeadId,
          epoch: record.oldConfig.epoch + 1,
          members: [],
          bootstrap: record.oldConfig.bootstrap.filter(
            (address) =>
              !address.endsWith(
                `/p2p/${record.oldConfig.members.find((m) => m.publicKey === record.member)!.peerId}`,
              ),
          ),
        };
        const ownerPrivateKey = await importPrivateKeyPkcs8(
          identity.privateKey,
        );
        for (const existing of record.oldConfig.members) {
          if (existing.publicKey === record.member) continue;
          const derivedPeer = peerId(existing.publicKey);
          const role: MemberRole =
            existing.role ?? (existing.pivotAuthority ? "pivot" : "ordinary");
          const nextMember: Member = {
            publicKey: existing.publicKey,
            role,
            peerId: derivedPeer,
            profileId: existing.profileId,
            approvalId: null,
          };
          config.members.push(nextMember);
          if (existing.publicKey === identity.publicKey) continue;
          const certificate = await issueScopeCertificate(
            {
              v: 1,
              service: c.service,
              scopeId: c.scopeId,
              subject: existing.publicKey,
              write:
                role === "pivot"
                  ? [config.headId, existing.profileId]
                  : [existing.profileId],
            },
            ownerPrivateKey,
          );
          pendingApprovals[existing.publicKey] = sealApprovalV2(
            {
              configUrl: url,
              owner: identity.publicKey,
              member: existing.publicKey,
              role,
              profileId: existing.profileId,
              headId: config.headId,
              epoch: config.epoch,
            },
            { certificate, swarmKey: record.newKey },
            identity,
          );
        }
        record.nextConfig = config;
        record.pendingApprovals = pendingApprovals;
        await save();
      }
      if (record.nextConfig.v === 3) {
        for (const member of record.nextConfig.members) {
          if (member.publicKey !== identity.publicKey && !member.approvalId) {
            const envelope = record.pendingApprovals?.[member.publicKey];
            if (!envelope)
              throw new HostError(
                "Saved rotation is missing its pending approval envelope.",
              );
            member.approvalId = await createApprovalRecord(
              api,
              c.scopeId,
              envelope,
              `${record.operation}.${member.publicKey}.approval`,
            );
            delete record.pendingApprovals![member.publicKey];
            await save();
          }
        }
      }
      const leaving = record.oldConfig.members.find(
        (m) => m.publicKey === record.member,
      )!;
      // Delete the profile before exposing the new configuration. Old HEAD stays readable until final cleanup.
      try {
        await api.freeze(
          c.scopeId,
          leaving.profileId,
          `${record.operation}.profilefreeze`,
        );
      } catch (cause) {
        if (!(cause instanceof ScopeApiError) || cause.status !== 410)
          throw cause;
      }
      try {
        await api.delete(
          c.scopeId,
          leaving.profileId,
          `${record.operation}.profiledelete`,
        );
      } catch (cause) {
        if (!(cause instanceof ScopeApiError) || cause.status !== 410)
          throw cause;
      }
      if (!record.published) {
        const observed = await api.read(c.scopeId, c.configId);
        if (observed.cid !== (await valueCid(configValue(record.nextConfig))))
          await api.write(
            c.scopeId,
            c.configId,
            configValue(record.nextConfig),
            record.configCid,
            `${record.operation}.config`,
          );
        record.published = true;
        await save();
      }
      const membership = await local(context, url);
      membership.config = record.nextConfig;
      membership.secret!.swarmKey = record.newKey;
      await saveLocal(context, membership);
      await activate(context, membership);
      await provideContent(
        context.store,
        record.finalClosureRoots,
        context.node!.api,
        context.fetch,
        context.node!.auth,
      );
      try {
        await api.delete(
          c.scopeId,
          record.oldConfig.headId,
          `${record.operation}.delete`,
        );
      } catch (cause) {
        if (!(cause instanceof ScopeApiError) || cause.status !== 410)
          throw cause;
      }
      const nextApprovalIds = new Set(
        record.nextConfig.members
          .map((next) => next.approvalId)
          .filter((id): id is string => typeof id === "string"),
      );
      for (const member of record.oldConfig.members) {
        const oldIds = [
          ...(typeof member.approvalId === "string" &&
          !nextApprovalIds.has(member.approvalId)
            ? [member.approvalId]
            : []),
          ...(member.memberId ? [member.memberId] : []),
        ];
        for (const variableId of oldIds) {
          await retireVariable(
            api,
            c.scopeId,
            variableId,
            `${record.operation}.${member.publicKey}.${variableId}`,
          );
        }
      }
      record.completed = true;
      await save();
      withState(context, (state) => {
        state.invalidateSwarmHeader(url);
      });
    } catch (cause) {
      throw new HostError(
        `Organization switch incomplete (old HEAD is never unfrozen): ${message(cause)}. Owner must run swarm resume ${url}.`,
      );
    }
  });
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
    if (swarm && !isLocalSwarm(swarm)) await readyMembership(context, swarm);
    targetCid = local(reference);
  }
  try {
    const cid = raw ? targetCid : await artifactValue(context.store, targetCid);
    return { targetCid, cid };
  } catch (cause) {
    if (!source) throw cause;
    return headContentFailure(
      context,
      source.configUrl,
      source.header.config,
      source.header.head,
      cause,
    );
  }
}
export async function artifactValue(
  store: IpfsStore,
  targetCid: string,
  protect?: (cid: string) => Promise<void>,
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
  }
  return cid;
}
export function pinReference(
  state: State,
  reference: string,
  selected?: string,
): { reference: string; swarm?: string; name?: string } {
  const shared = parseNameReference(reference);
  if (!shared) return { reference: exactCid(reference) };
  const swarm = shared.swarm ? state.resolveSwarm(shared.swarm) : selected;
  if (!swarm)
    throw new HostError(
      "Pinning a shared Name requires --swarm or swarm use, or a Swarm authority in the IPAB URI.",
    );
  return {
    reference: formatNameReference(swarm, shared.name),
    swarm,
    name: shared.name,
  };
}
export async function pinNameSubscription(
  context: SwarmContext,
  reference: string,
  selected?: string,
) {
  const canonical = withState(context, (state) =>
    pinReference(state, reference, selected),
  );
  if (!canonical.swarm || canonical.name === undefined) {
    let roots: string[];
    try {
      roots = [
        ...(await currentDependencies(context.store, canonical.reference)),
      ];
    } catch (cause) {
      if (!selected || !missingContent(cause)) throw cause;
      const swarm = withState(context, (state) => state.resolveSwarm(selected));
      if (isLocalSwarm(swarm)) throw cause;
      await readyMembership(context, swarm);
      roots = [
        ...(await currentDependencies(context.store, canonical.reference)),
      ];
    }
    return withStateAsync(context, (state) =>
      pinCid(state, canonical.reference, context.store, roots),
    );
  }
  const resolved = await resolveReference(
    context,
    canonical.reference,
    canonical.swarm,
    exactCid,
    false,
    "local-first",
  );
  const roots = await currentDependencies(context.store, resolved.targetCid);
  const pin = withState(context, (state) =>
    reservePin(state, canonical.reference, context.store.configuration, {
      swarm: canonical.swarm!,
      name: canonical.name!,
    }),
  );
  return withStateAsync(context, (state) =>
    retainPin(state, pin, context.store, { ...resolved, roots: [...roots] }),
  );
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
export async function refreshNamePins(
  context: SwarmContext,
  url: string,
  header: Pick<SwarmHeader, "snapshot" | "stateCid">,
): Promise<void> {
  const pins = withState(context, (state) =>
    state
      .contentPins()
      .filter((pin) => pin.swarm === url && pin.status !== "deleting"),
  );
  const failures: string[] = [];
  for (const saved of pins) {
    const target =
      saved.name === ""
        ? header.stateCid
        : (
            await resolveSnapshotName(
              context.store,
              header.snapshot,
              saved.name!,
            )
          )?.toString();
    if (!target) {
      withState(context, (state) => {
        failedPin(
          state,
          saved.reference,
          new Error(
            "Shared Name is missing; keeping its last verified version.",
          ),
          true,
        );
      });
      context.diagnostic?.(
        `Pin ${saved.reference} is missing; its last verified version remains retained.`,
      );
      continue;
    }
    let claimed = false;
    try {
      // A cached HEAD can differ from the saved subscription after publication or a failed refresh.
      if (
        saved.targetCid === target &&
        saved.status === "ready" &&
        saved.freshness === "current"
      )
        continue;
      const pin = withState(context, (state) => refreshPinClaim(state, saved));
      if (!pin) continue;
      claimed = true;
      const cid = await artifactValue(context.store, target);
      const roots = [...(await currentDependencies(context.store, target))];
      await withStateAsync(context, (state) =>
        retainPin(state, pin, context.store, { cid, targetCid: target, roots }),
      );
    } catch (cause) {
      if (claimed)
        withState(context, (state) => {
          failedPin(state, saved.reference, cause);
        });
      failures.push(`${saved.reference}: ${message(cause)}`);
    }
  }
  if (failures.length)
    throw new HostError(
      `Name subscription refresh failed; prior verified versions remain retained:\n${failures.join("\n")}`,
      1,
      "PIN_STALE",
    );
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
async function searchV7ViaPivot(
  context: SwarmContext,
  configUrl: string,
  header: SwarmHeader,
  params: SearchQueryParams,
): Promise<SearchApiResponse> {
  const validated = validateSearchParams(params);
  if (context.pivot === true) {
    const localResult = withState(context, (state) =>
      queryLocalSearchIndex(state, configUrl, validated),
    );
    if (localResult) return localResult;
  }

  const record = await localForRead(context, configUrl);
  const config = record.config ?? header.config;
  const self = config.members.find(
    (member) => member.publicKey === record.account,
  );
  if (!self)
    throw new HostError(
      `No Pivot search service is available for Swarm ${configUrl}: local account is not an active member.`,
    );

  const c = coordinates(configUrl);
  let snapshot: NetworkingSnapshot | null = null;
  try {
    const observed = await readNetworkingSnapshot(
      context.stateDir,
      configUrl,
      networkingBinding(configUrl, record.account, config),
      nodeScope(c.service, config.scopeId),
      config.epoch,
      self.peerId,
    );
    if (observed.status === "current" && observed.snapshot)
      snapshot = observed.snapshot;
  } catch (cause) {
    context.diagnostic?.(
      `Local daemon observations could not be read: ${message(cause)}`,
    );
  }

  const publicClient = client(context, c.service);
  const pivotPeers = new Set<string>();
  const pivotAddressesByPeer = new Map<string, string[]>();
  const profiles = await boundedMap(config.members, async (member) => {
    try {
      return await publicClient.read(c.scopeId, member.profileId);
    } catch {
      return undefined;
    }
  });
  let selfIsPivot = context.pivot === true;
  for (const [index, member] of config.members.entries()) {
    const profile = profiles[index];
    if (member.peerId === self.peerId) {
      if (context.pivot === undefined && profile) {
        try {
          if (parseProfile(profile.value, member.peerId).pivot === true)
            selfIsPivot = true;
        } catch {
          // Ignore malformed self profile.
        }
      }
      continue;
    }
    if (profile) {
      try {
        const parsed = parseProfile(profile.value, member.peerId);
        if (parsed.pivot === true) {
          pivotPeers.add(member.peerId);
          pivotAddressesByPeer.set(member.peerId, parsed.addresses);
        }
      } catch {
        // Ignore malformed member profile when discovering search Pivots.
      }
    } else {
      const observedPivot = snapshot?.pivots.find(
        (p) => p.peerId === member.peerId,
      );
      if (observedPivot) {
        pivotPeers.add(member.peerId);
        pivotAddressesByPeer.set(member.peerId, observedPivot.addresses);
      }
    }
  }

  if (selfIsPivot) {
    const localResult = withState(context, (state) =>
      queryLocalSearchIndex(state, configUrl, validated),
    );
    if (localResult) return localResult;
  }

  const ranked = rankPivotCandidates([...pivotPeers], snapshot);
  if (!ranked.length) {
    throw new HostError(
      `No Pivot search service is available for Swarm ${configUrl}${selfIsPivot ? " (local Pivot index is not yet ready and no other Pivot peers are declared)" : " (no Pivot peers are declared)"}. Ensure a Pivot node is online and running ipab daemon.`,
    );
  }

  if (!context.node) {
    await activate(context, record);
  }
  const node = context.node!;
  const failures: string[] = [];
  for (const pivotPeerId of ranked) {
    try {
      const pivotAddresses = pivotAddressesByPeer.get(pivotPeerId) ?? [];
      return await queryRemotePivotSearch({
        node,
        pivotPeerId,
        pivotAddresses,
        params: validated,
        ...(context.fetch ? { fetcher: context.fetch } : {}),
      });
    } catch (cause) {
      const detail = message(cause);
      failures.push(`${pivotPeerId}: ${detail}`);
      context.diagnostic?.(
        `[${configUrl}] Pivot search failover from ${pivotPeerId}: ${detail}`,
      );
    }
  }
  throw new HostError(
    `No Pivot search service is available for Swarm ${configUrl}: all ${ranked.length} Pivot candidate(s) failed (${failures.join("; ")}). Ensure a Pivot node is online and running ipab daemon.`,
  );
}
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
        response = await searchV7ViaPivot(
          context,
          swarm.cid,
          header,
          validated,
        );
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
  formalName(selector);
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
      const name = formalName(`${meta.templatePath}/${selector}`);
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
    name = formalName(`${meta.templatePath}/${selector}`);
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
export async function syncPivotReplicationAndIndex(
  context: SwarmContext,
  configUrl: string,
  header: SwarmHeader,
  signal?: AbortSignal,
): Promise<void> {
  if (!context.pivot || !isV7Snapshot(header.snapshot)) return;
  const lock = await privateDirectory(
    context.stateDir,
    `pivot-index-${createHash("sha256").update(configUrl).digest("hex")}`,
  );
  return withSwarmLock(
    context,
    lock,
    () => updatePivotReplicationAndIndex(context, configUrl, header, signal),
    signal,
  );
}
async function updatePivotReplicationAndIndex(
  context: SwarmContext,
  configUrl: string,
  header: SwarmHeader,
  signal?: AbortSignal,
): Promise<void> {
  const headCid = CID.parse(header.stateCid).toV1().toString();
  const previousHead = withState(
    context,
    (state) => state.searchIndexState(configUrl)?.headCid ?? null,
  );
  if (context.node) {
    await pinAdd(context.node, headCid, true, signal);
  }
  const owner = `daemon-pivot-root:${createHash("sha256").update(configUrl).digest("hex")}`;
  await retainDaemonRoots(context.store, owner, [headCid], signal);
  await withStateAsync(context, (state) =>
    indexV7UnixfsSwarm(state, context.store, configUrl, headCid, {
      skipRootFiles: v7RootSkipFiles(header.snapshot),
      ...(signal ? { signal } : {}),
    }),
  );
  if (previousHead && previousHead !== headCid && context.node) {
    await pinRm(context.node, previousHead, true, signal).catch(() => {});
  }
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
  const prefix = `${meta.registryPath}/`;
  const entries = await listSubtreeNames(
    context.store,
    header.snapshot,
    meta.registryPath,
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
        formalName(`${meta.registryPath}/${schemaCid}`),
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
export async function prepareNamesPublication(
  context: SwarmContext,
  configUrl: string,
  current: Snapshot,
  names: Record<string, CID>,
  roots: Iterable<string>,
  retainedRoots?: Iterable<string>,
) {
  const identity = await contextIdentity(context);
  const next = await publication(
    context.store,
    await writeSnapshot(context.store, { ...current, names }, configUrl),
    undefined,
    identity.publicKey,
  );
  await provideContent(
    context.store,
    [...new Set([next, ...roots])],
    context.node!.api,
    context.fetch,
    context.node!.auth,
    [...new Set([next, ...(retainedRoots ?? roots)])],
  );
  withState(context, (state) => {
    state.invalidateSwarmHeader(configUrl);
  });
  return next;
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
      const name = formalName(`${meta.registryPath}/${schemaCid}`);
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
      await withStateAsync(context, (state) =>
        pinCid(state, contentCid, context.store, [...currentRoots]),
      );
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
          writeBlock: (cid, bytes) =>
            context.store.stageBlock(
              operation.session,
              cid,
              bytes,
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
  const currentRoots = [...(await currentDependencies(context.store, content))];
  operation.signal?.throwIfAborted();
  await withStateAsync(context, (state) =>
    pinCid(state, content, context.store, currentRoots),
  );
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
    writeBlock: (cid, bytes) =>
      context.store.stageBlock(
        operation.session,
        cid,
        bytes,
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
