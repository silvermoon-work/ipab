import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import {
  bundleLimits,
  ContentBundleError,
  decodeSchema,
  openBundle,
  parseBundleManifest,
  type BundleCardPreview,
} from "@ipab/bundle";
import {
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IpabAbiError,
  type JsonRpcMessage,
} from "@ipab/app-protocol";
import {
  IPAB_CHANNEL_MAX_IN_FLIGHT,
  IPAB_CHANNEL_PRE_LISTENER_BUFFER,
  isValidChannelName,
  validateChannelPayload,
  type KernelChannelEndpoint,
} from "@ipab/app-protocol/protocol";
import {
  ContentError,
  IpfsStore,
  type StoreConfiguration,
} from "@ipab/ipfs-store";
import { assembleBundle } from "./assembly.js";
import { initApp } from "./app-authoring.js";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "./app-reference.js";
import { readAppSessionDeclaration } from "./app-session.js";
import {
  buildBundle,
  importBundle,
  inspectBundle,
  nodeError,
  resolveLocalBundleInput,
  snapshotLocalBundle,
} from "./authoring.js";
import { builtinContent } from "./builtins.js";
import { isBuiltinReference, parseBuiltinUri } from "./builtin-uri.js";
import { openBrowserSessionUrl } from "./daemon.js";
import { exportFsTarget } from "./fs-export.js";
import {
  DaemonHubManager,
  HUB_ROOT_METADATA_FILES,
  copyReachableBlocks,
} from "./daemon-hub.js";
import {
  readRawDefaultHubSwarmAlias,
  type HubSwarmEntry,
} from "./hub-store.js";
import {
  consoleError,
  createConsoleGrant,
  SystemConsoleHost,
  type ActiveRunSnapshot,
  type ConsoleFsListPayload,
  type ConsoleFsSearchPayload,
  type ConsoleFsStatPayload,
  type OutputCleanupResult,
  type OutputCleanupStatus,
  type OutputGuardAssessment,
  type SwarmCatalogEntry,
} from "./system-console.js";
import { isProcessAlive } from "./process-kill.js";
import {
  listV7ConsoleFs,
  searchV7ConsoleFs,
  statV7ConsoleFs,
  type ConsoleFsPreviewContext,
} from "./system-console-fs.js";
import {
  EMPTY_SESSION_NOTE_SNAPSHOT,
  normalizeSessionNote,
  parseExpectedNoteVersion,
  type SessionNoteHistoryOrder,
  type SessionNoteHistoryParams,
  type SessionNoteHistoryResponse,
  type SessionNoteResponse,
  type SetSessionNoteResult,
} from "./session-note.js";
import {
  buildPreviewSnapshotUrl,
  buildPreviewThumbnailUrl,
  BundleCardPreviewCache,
  DAEMON_API_PREVIEW_SCOPE_ID,
  PreviewThumbnailRegistry,
} from "./daemon-preview-assets.js";
import {
  IPAB_MCP_CHANNEL_NAME,
  isSessionTerminal,
  type OpenSessionMetadataReportInput,
  type PreparedOpenTarget,
  type ReadAssetBundleFileResult,
  type ResolvedAppAssetsBundle,
  type ResolvedOpenTarget,
  type SessionDetail,
  type SessionStatus,
  type SessionStatusReason,
} from "./daemon-session-registry.js";
import {
  DEFAULT_APP_ASSET_ROOT,
  DEFAULT_MAX_STATIC_ASSET_BYTES,
  normalizeAssetRootPath,
  normalizeRelativeAssetPath,
} from "./daemon-static-assets.js";
import { IPAB_STATIC_CHANNEL_NAME } from "./daemon-static-content-constants.js";
import type {
  OpenPendingDraftDescriptor,
  OpenTargetDescriptor,
  SaveOpenDraftResult,
  SaveOpenTargetResult,
} from "./context.js";
type BuiltinContent = Awaited<ReturnType<typeof builtinContent>>;
import {
  configKey,
  effectiveConfig,
  isLocalSwarm,
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  parseValue,
  resolveSessionPolicyConfig,
  storeConfiguration,
  visibleConfig,
  type ConfigKey,
  type ConfigValue,
} from "./config.js";
import { createPlatformProcessMemorySampler } from "./process-memory.js";
import {
  DaemonTelemetry,
  extractRequestId,
  REQUEST_ID_HEADER,
} from "./daemon-telemetry.js";
import {
  decodeIpcValue,
  encodeIpcValue,
  type DaemonErrorPayload,
  type DaemonNdjsonFrame,
  type EncodedBytes,
} from "./daemon-protocol.js";
export {
  decodeIpcValue,
  encodeIpcValue,
  type DaemonErrorPayload,
  type DaemonNdjsonFrame,
  type EncodedBytes,
};
import { HostError, message, object, syntax } from "./errors.js";
import {
  filters,
  listHistory,
  Ownership,
  recoverInactive,
  removeHistory,
  runOutputPath,
  saveHistory,
  selectedIds,
  timestamp,
  type StoreFactory,
} from "./history.js";
import { ContextHandler, ContextServer } from "./ipc.js";
import { logFiles } from "./logs.js";
import {
  formalName,
  formatNameReference,
  parseNameReference,
  templateName,
} from "./name-reference.js";
import {
  inspectBlockMetadata,
  isBinaryBuffer,
  normalizeSwarmFsPath,
  parseFsReadTarget,
  readCatStream,
  type SwarmFsNodeKind,
  type SwarmFsStatResult,
} from "./swarm-fs-core.js";
import {
  commitSwarmPaths,
  listDirectCidPath,
  listSwarmFsPath,
  readSwarmFsSnapshot,
  removeSwarmFsPath,
  setSwarmFsPath,
  statDirectCidPath,
  statSwarmFsPath,
  swarmRootSkipFiles,
} from "./swarm-fs.js";
import { resolveUnixfsPath, type UnixfsMutation } from "./unixfs-tree.js";
import {
  accountProfile,
  artifactType,
  artifactValue,
  bindPublicationSource,
  inspectSwarmStatus,
  jsonBundle,
  removeSwarmApp,
  removeSwarmAssociation,
  removeSwarmSkill,
  removeSwarmTemplate,
  resolveReference,
  resolveTemplateSelector,
  retiredLegacySwarmError,
  searchNames,
  setSwarmApp,
  setSwarmAssociation,
  setSwarmSkill,
  setSwarmTemplate,
  swarmAssociation,
  swarmHeader,
  swarmMembers,
  swarmMeta,
  swarmRegistrations,
  swarmSkills,
  swarmTemplates,
  swarmTypeSkill,
  swarmTypeSkills,
  updateAccountProfile,
  type SwarmContext,
} from "./swarm.js";
import {
  SwarmDirectoryAggregator,
  createHubDirectorySource,
  createLocalDirectorySource,
  type AppCompactSummary,
  type AppInspectResult,
  type AppsDirectoryListResult,
  type BindingInspectResult,
  type BindingsDirectoryListResult,
  type SchemaSummary,
  type TypeSkillSummary,
} from "./swarm-directory.js";
import {
  hubSearchIndexKey,
  hubSearchIndexPrefix,
  indexV7UnixfsSwarm,
  queryLocalSearchIndex,
  validateSearchParams,
} from "./search-index.js";
import { OutputSpace, ValidatedAppCache, validatedBundle } from "./space.js";
import {
  createAssociation,
  exactCid,
  State,
  type Association,
  type RunRecord,
} from "./state.js";
import { manageSkills, syncDaemonSkills } from "./skills.js";
import { inspectTemplate } from "./templates.js";
import { templateOutputTree } from "./template-presentation.js";
import { appSchemaCid, schemaAlias } from "./app-definition.js";
import type { PreparedRun } from "./daemon-client.js";
import type { DaemonMcpBackend } from "./daemon-mcp.js";
import {
  DEFAULT_EMBED_LIMITS_CONFIG,
  EmbedSessionError,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
  type EmbedDetachRequest,
  type EmbedEventsRequest,
  type EmbedRpcRequest,
  type EmbedSessionOpenRequest,
  type EmbedSessionTargetSpec,
} from "./daemon-embed-session.js";
import {
  SessionRegistry,
  isSessionStatus,
  isExternalInterruption,
  SessionRegistryError,
  type DaemonShutdownResult,
  type SessionMode,
  type SessionRunHost,
} from "./daemon-session-registry.js";
import type { InProcessKeyedMutex } from "./swarm.js";

export class KeyedMutex {
  private readonly queues = new Map<string, Promise<void>>();

  async run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });
    const tail = previous.then(() => current);
    this.queues.set(key, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    }
  }
}

export function swarmFsMutexKey(url: string): string {
  return `swarm-fs:${url}`;
}

export const LOCAL_SWARM_MUTEX_KEY = swarmFsMutexKey(LOCAL_SWARM_URL);

export interface DaemonServiceOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  state?: State;
  store?: IpfsStore;
  telemetry?: DaemonTelemetry;
  fetch?: typeof fetch;
  diagnostic?: (text: string) => void;
  ensureDaemon?: () => Promise<void>;
  onSwarmChange?: (url?: string) => void;
  inProcessMutex?: InProcessKeyedMutex;
}

interface BridgedRunChannel {
  readonly channelId: string;
  readonly name: string;
  readonly maxFrameBytes: number;
  sessionId: string;
  readonly endpoint: KernelChannelEndpoint;
  deliverInbound(payload: JsonRpcMessage): void;
  closeFromRemote(reason?: string): void;
  attachStream(response: ServerResponse, signal: AbortSignal): Promise<void>;
}

function createBridgedRunChannel(options: {
  readonly channelId: string;
  readonly name: string;
  readonly maxFrameBytes: number;
}): BridgedRunChannel {
  const { channelId, name, maxFrameBytes } = options;
  let closed = false;
  const messageListeners = new Set<(payload: JsonRpcMessage) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  const inboundBuffer: JsonRpcMessage[] = [];
  const outboundBuffer: string[] = [];
  let streamResponse: ServerResponse | null = null;
  let resolveStreamDone: (() => void) | null = null;
  let inFlightWrites = 0;

  const waitForDrain = (response: ServerResponse): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        response.off("drain", onDrain);
        response.off("close", onClose);
        response.off("error", onError);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(
          new HostError(
            `Channel "${name}" stream closed while draining.`,
            1,
            "CHANNEL_CLOSED",
            "execution",
          ),
        );
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      response.once("drain", onDrain);
      response.once("close", onClose);
      response.once("error", onError);
    });

  const writeOutbound = (
    frame: Record<string, unknown>,
    isControlClose = false,
  ): Promise<void> => {
    const line = `${JSON.stringify(frame)}\n`;
    if (streamResponse && !streamResponse.writableEnded) {
      if (!isControlClose && inFlightWrites >= IPAB_CHANNEL_MAX_IN_FLIGHT) {
        return Promise.reject(
          new HostError(
            `Channel "${name}" outbound backpressure limit (${IPAB_CHANNEL_MAX_IN_FLIGHT}) exceeded.`,
            1,
            "CHANNEL_BACKPRESSURE",
            "execution",
          ),
        );
      }
      const response = streamResponse;
      const flushed = response.write(line);
      if (flushed || isControlClose) {
        return Promise.resolve();
      }
      inFlightWrites += 1;
      return waitForDrain(response).finally(() => {
        inFlightWrites = Math.max(0, inFlightWrites - 1);
      });
    }
    if (
      !isControlClose &&
      outboundBuffer.length >= IPAB_CHANNEL_MAX_IN_FLIGHT
    ) {
      return Promise.reject(
        new HostError(
          `Channel "${name}" outbound buffer limit (${IPAB_CHANNEL_MAX_IN_FLIGHT}) exceeded.`,
          1,
          "CHANNEL_BACKPRESSURE",
          "execution",
        ),
      );
    }
    outboundBuffer.push(line);
    return Promise.resolve();
  };

  const closeLocal = (reason: string | undefined, notifyRemote: boolean) => {
    if (closed) return;
    closed = true;
    inboundBuffer.length = 0;
    if (notifyRemote) {
      void writeOutbound(
        {
          version: 1,
          kind: "channel.close",
          channelId,
          ...(reason !== undefined ? { reason } : {}),
        },
        true,
      ).catch(() => {});
    }
    const listeners = [...closeListeners];
    closeListeners.clear();
    messageListeners.clear();
    for (const listener of listeners) {
      try {
        listener(reason);
      } catch {
        // Ignore listener error during close.
      }
    }
    if (streamResponse && !streamResponse.writableEnded) {
      streamResponse.end();
    }
    streamResponse = null;
    const done = resolveStreamDone;
    resolveStreamDone = null;
    done?.();
  };

  const isClosed = () => closed;
  const endpoint: KernelChannelEndpoint = {
    get channelId() {
      return channelId;
    },
    get name() {
      return name;
    },
    get closed() {
      return closed;
    },
    send(payload: JsonRpcMessage): Promise<void> {
      if (closed) {
        return Promise.reject(
          new HostError(
            `Channel "${name}" is closed.`,
            1,
            "CHANNEL_CLOSED",
            "execution",
          ),
        );
      }
      validateChannelPayload(payload, maxFrameBytes);
      return writeOutbound({
        version: 1,
        kind: "channel.message",
        channelId,
        payload,
      });
    },
    onMessage(listener: (payload: JsonRpcMessage) => void): () => void {
      if (closed) return () => {};
      messageListeners.add(listener);
      if (inboundBuffer.length > 0) {
        const queued = inboundBuffer.splice(0);
        for (const msg of queued) {
          if (isClosed()) break;
          try {
            listener(msg);
          } catch {
            // Ignore listener errors.
          }
        }
      }
      return () => {
        messageListeners.delete(listener);
      };
    },
    onClose(listener: (reason?: string) => void): () => void {
      if (closed) {
        queueMicrotask(() => {
          try {
            listener("Channel closed.");
          } catch {
            // Ignore.
          }
        });
        return () => {};
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close(reason?: string): Promise<void> {
      closeLocal(reason, true);
      return Promise.resolve();
    },
  };

  return {
    channelId,
    name,
    maxFrameBytes,
    sessionId: "",
    endpoint,
    deliverInbound(payload: JsonRpcMessage) {
      if (closed) return;
      if (messageListeners.size === 0) {
        if (inboundBuffer.length >= IPAB_CHANNEL_PRE_LISTENER_BUFFER) {
          closeLocal("Channel inbound buffer overflow.", true);
          return;
        }
        inboundBuffer.push(payload);
        return;
      }
      for (const listener of [...messageListeners]) {
        try {
          listener(payload);
        } catch {
          // Ignore listener errors.
        }
      }
    },
    closeFromRemote(reason?: string) {
      closeLocal(reason, false);
    },
    async attachStream(
      response: ServerResponse,
      signal: AbortSignal,
    ): Promise<void> {
      response.writeHead(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.flushHeaders();
      const flushBuffered = async () => {
        for (const line of outboundBuffer.splice(0)) {
          if (signal.aborted || response.writableEnded || response.destroyed) {
            break;
          }
          if (!response.write(line)) {
            try {
              await waitForDrain(response);
            } catch {
              break;
            }
          }
        }
      };
      if (closed) {
        await flushBuffered();
        if (!response.writableEnded) response.end();
        return;
      }
      streamResponse = response;
      await flushBuffered();
      if (
        isClosed() ||
        signal.aborted ||
        response.writableEnded ||
        response.destroyed
      ) {
        if (streamResponse === response) streamResponse = null;
        if (!response.writableEnded) response.end();
        return;
      }
      return new Promise<void>((resolve) => {
        resolveStreamDone = resolve;
        const onAbort = () => {
          if (streamResponse === response) {
            streamResponse = null;
          }
          if (!response.writableEnded) {
            response.end();
          }
          const done = resolveStreamDone;
          resolveStreamDone = null;
          done?.();
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

interface ActiveRunSession {
  id: string;
  record: RunRecord;
  owner: Ownership;
  output: OutputSpace;
  handler: ContextHandler;
  contextServer?: ContextServer;
  channels?: Map<string, BridgedRunChannel>;
  channelSequence?: number;
  controller: AbortController;
  directory: string;
  entryPath: string;
  directoryCreated: boolean;
  entryCreated: boolean;
  history: boolean;
  retain: boolean;
  log: boolean;
  finished: boolean;
  phase: "prepared" | "running" | "finalizing";
  inputCid: string | null;
  openTarget: (PreparedOpenTarget & { baseCid: string }) | null;
  knownBundleCids: Set<string>;
  derived: Set<string>;
  retained: Set<string>;
  inputSchema: string | undefined;
  selectedSwarm: string | undefined;
  consoleGrant: ReturnType<typeof createConsoleGrant>;
  managed: boolean;
  cas: { cid: string } | null;
  pid: number | null;
  historyWriteError: string | null;
}

function canonicalLocalPath(inputPath: string): string {
  const abs = resolve(inputPath);
  if (process.platform === "win32") {
    const slashed = abs.replaceAll("\\", "/").toLowerCase();
    return slashed.length > 3 && slashed.endsWith("/")
      ? slashed.replace(/\/+$/, "")
      : slashed;
  }
  return abs.length > 1 && abs.endsWith("/") ? abs.replace(/\/+$/, "") : abs;
}

interface OpenDraftTarget {
  readonly targetKey: string;
  readonly draftPath: string;
}

function sanitizeDraftSegment(value: string): string {
  const cleaned = value
    .replaceAll(":", "_")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return "_";
  return cleaned;
}

function normalizeLocalPathForDraft(canonicalAbs: string): string {
  const segments = canonicalAbs
    .split(/[/\\]+/)
    .map((segment) => segment.replaceAll(":", ""))
    .filter(
      (segment) => segment.length > 0 && segment !== "." && segment !== "..",
    )
    .map((segment) => sanitizeDraftSegment(segment));
  return segments.length > 0 ? segments.join("/") : "_root";
}

function resolveOpenDraftTarget(params: {
  readonly openTarget: PreparedOpenTarget | null;
  readonly localPath: string | null;
  readonly bundleCid: string | null;
}): OpenDraftTarget | null {
  if (params.openTarget) {
    const swarmKey = isLocalSwarm(params.openTarget.swarmUrl)
      ? LOCAL_SWARM_ALIAS
      : sanitizeDraftSegment(params.openTarget.swarmUrl);
    const normalizedPath = params.openTarget.path
      ? params.openTarget.path.replace(/^\/+|\/+$/g, "")
      : "_root";
    const draftPath = `.ipab/drafts/swarms/${swarmKey}/${normalizedPath || "_root"}`;
    const targetKey = `uri:${params.openTarget.swarmUrl}:${params.openTarget.path || "/"}`;
    return { targetKey, draftPath };
  }
  if (params.localPath) {
    const canonicalAbs = canonicalLocalPath(params.localPath);
    const normalizedPath = normalizeLocalPathForDraft(canonicalAbs);
    return {
      targetKey: `local:${canonicalAbs}`,
      draftPath: `.ipab/drafts/local-fs/${normalizedPath}`,
    };
  }
  if (params.bundleCid) {
    const canonicalCid = CID.parse(params.bundleCid).toV1().toString();
    return {
      targetKey: `cid:${canonicalCid}`,
      draftPath: `.ipab/drafts/cids/${canonicalCid}`,
    };
  }
  return null;
}

function stripIpabUriTrailingSlash(reference: string): string {
  const match = /^(ipab:\/\/[^/]*\/)(.*)$/is.exec(reference);
  if (!match) return reference;
  const trimmedPath = match[2]!.replace(/\/+$/, "");
  return `${match[1]!}${trimmedPath}`;
}

function isCasConflictError(cause: unknown): boolean {
  return (
    cause instanceof HostError &&
    (cause.code === "EDIT_CONFLICT" ||
      cause.code === "CAS_CONFLICT" ||
      cause.code === "CONFLICT" ||
      cause.code === "PATH_CONFLICT")
  );
}

const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

function normalizeStoreConfig(configuration: StoreConfiguration): string {
  return JSON.stringify({
    backend: configuration.backend,
    dataDir: configuration.dataDir,
    ...(configuration.coordinationDir !== undefined
      ? { coordinationDir: configuration.coordinationDir }
      : {}),
    ...(configuration.gateway !== undefined
      ? { gateway: configuration.gateway }
      : {}),
    ...(configuration.limits !== undefined
      ? { limits: configuration.limits }
      : {}),
  });
}

function storeFactoryFor(shared: IpfsStore): StoreFactory {
  const sharedConfig = normalizeStoreConfig(shared.configuration);
  return (configuration: StoreConfiguration) => {
    if (normalizeStoreConfig(configuration) === sharedConfig) {
      return shared.scope();
    }
    return new IpfsStore(configuration);
  };
}

function requireSwarmParam(body: Record<string, unknown>): string {
  const value = body.swarm;
  if (typeof value !== "string" || !value.trim()) {
    syntax(
      "Explicit swarm parameter is required; daemon has no implicit current swarm.",
    );
  }
  return value.trim();
}

function defined<T extends Record<string, unknown>>(
  entries: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entries)) {
    if (v !== undefined) out[k] = v;
  }
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    syntax(`Field "${key}" must be a string.`);
  }
  return value;
}

/**
 * Parse a canonical content CID, returning `undefined` for ordinary path or
 * name references so callers can keep path semantics for non-CID targets.
 */
function tryParseCid(value: string): string | undefined {
  try {
    return CID.parse(value).toV1().toString();
  } catch {
    return undefined;
  }
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.length) {
    syntax(`Field "${key}" must be a non-empty string.`);
  }
  return value;
}

function optionalBoolean(
  body: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    syntax(`Field "${key}" must be a boolean.`);
  }
  return value;
}

function optionalNumber(
  body: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    syntax(`Field "${key}" must be a finite number.`);
  }
  return value;
}

function optionalStringArray(
  body: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    syntax(`Field "${key}" must be an array of strings.`);
  }
  return value as string[];
}

function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    syntax("Invalid URL-encoded path segment.");
  }
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HostError(
        "Request body exceeds maximum allowed size.",
        2,
        "PAYLOAD_TOO_LARGE",
        "daemon",
      );
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    syntax("Request body must be valid JSON.");
  }
  return object(parsed, "request body");
}

function errorToPayload(cause: unknown): {
  status: number;
  payload: DaemonErrorPayload;
} {
  if (cause instanceof SessionRegistryError) {
    const status =
      cause.code === "SESSION_NOT_FOUND" ||
      cause.code === "TOOL_NOT_FOUND" ||
      cause.code === "VIEW_NOT_FOUND"
        ? 404
        : cause.code === "MAX_SESSIONS_REACHED"
          ? 429
          : cause.code === "SESSION_CLOSE_REJECTED" ||
              cause.code === "SESSION_CLOSE_TIMEOUT" ||
              cause.code === "SESSION_EXITED_ABNORMALLY" ||
              cause.code === "DAEMON_SHUTDOWN_REJECTED" ||
              cause.code === "SESSION_ID_CONFLICT" ||
              cause.code === "SESSION_CLOSED" ||
              cause.code === "SESSION_DISCONNECTED" ||
              cause.code === "RETENTION_OWNED_BY_OPERATOR"
            ? 409
            : 400;
    const extraShutdownFields =
      cause.code === "DAEMON_SHUTDOWN_REJECTED" &&
      cause.details &&
      typeof cause.details === "object"
        ? {
            ...(Array.isArray(cause.details.rejectedSessions)
              ? { rejectedSessions: cause.details.rejectedSessions }
              : {}),
            ...(Array.isArray(cause.details.timedOutSessions)
              ? { timedOutSessions: cause.details.timedOutSessions }
              : {}),
          }
        : {};
    return {
      status,
      payload: {
        code: cause.code,
        message: cause.message,
        exitCode: cause.exitCode,
        phase: cause.phase,
        ...extraShutdownFields,
        ...(cause.details !== undefined ? { details: cause.details } : {}),
      },
    };
  }
  if (cause instanceof HostError) {
    const status =
      cause.exitCode === 2 ||
      cause.code === "SYNTAX" ||
      cause.code === "INVALID_ARGUMENT"
        ? 400
        : cause.code === "NOT_FOUND" ||
            cause.code === "SWARM_NOT_FOUND" ||
            cause.code === "SESSION_NOT_FOUND"
          ? 404
          : cause.code === "UNAUTHORIZED"
            ? 401
            : cause.code === "FORBIDDEN"
              ? 403
              : cause.code === "CAS_CONFLICT" ||
                  cause.code === "CONFLICT" ||
                  cause.code === "EDIT_CONFLICT" ||
                  cause.code === "PATH_CONFLICT" ||
                  cause.code === "ALIAS_CONFLICT" ||
                  cause.code === "INVALID_AUTHORITY_EPOCH" ||
                  cause.code === "NOTE_VERSION_CONFLICT" ||
                  cause.code === "SESSION_CLOSE_REJECTED" ||
                  cause.code === "SESSION_CLOSE_TIMEOUT" ||
                  cause.code === "SESSION_EXITED_ABNORMALLY" ||
                  cause.code === "DAEMON_SHUTDOWN_REJECTED"
                ? 409
                : cause.code === "NOTE_PERSIST_FAILED"
                  ? cause.details &&
                    typeof cause.details === "object" &&
                    cause.details.busy === true
                    ? 503
                    : 500
                  : cause.code === "HUB_UNAVAILABLE"
                    ? 503
                    : cause.code === "UNSUPPORTED_OPERATION"
                      ? 501
                      : 400;
    const extraShutdownFields =
      cause.code === "DAEMON_SHUTDOWN_REJECTED" &&
      cause.details &&
      typeof cause.details === "object"
        ? {
            ...(Array.isArray(cause.details.rejectedSessions)
              ? { rejectedSessions: cause.details.rejectedSessions }
              : {}),
            ...(Array.isArray(cause.details.timedOutSessions)
              ? { timedOutSessions: cause.details.timedOutSessions }
              : {}),
          }
        : {};
    return {
      status,
      payload: {
        code: cause.code,
        message: cause.message,
        exitCode: cause.exitCode,
        phase: cause.phase,
        ...extraShutdownFields,
        ...(cause.details !== undefined ? { details: cause.details } : {}),
      },
    };
  }
  if (cause instanceof Error && cause.name === "AbortError") {
    return {
      status: 499,
      payload: {
        code: "CANCELLED",
        message: message(cause),
        exitCode: 130,
        phase: "daemon",
      },
    };
  }
  return {
    status: 500,
    payload: {
      code: "INTERNAL_ERROR",
      message: message(cause),
      exitCode: 1,
      phase: "daemon",
    },
  };
}

export const MAX_CARD_PREVIEW_BATCH_TARGETS = 100;

export interface DaemonCardPreviewThumbnail {
  readonly path: string;
  readonly mimeType: NonNullable<BundleCardPreview["thumbnail"]>["mimeType"];
  readonly bytes: number;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly url: string;
}

export interface DaemonCardPreviewSnapshot {
  readonly id: string;
  readonly path: string;
  readonly title: string | null;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly mimeType: BundleCardPreview["snapshots"][number]["mimeType"];
  readonly url: string;
}

export interface DaemonCardPreview {
  readonly cid: string;
  readonly schemaCid: string;
  readonly contentType: string;
  readonly title: string;
  readonly description: string;
  readonly layout: BundleCardPreview["layout"];
  readonly thumbnail: DaemonCardPreviewThumbnail | null;
  readonly snapshots: readonly DaemonCardPreviewSnapshot[];
  readonly source: BundleCardPreview["source"];
  readonly degradedReason: BundleCardPreview["degradedReason"];
}

export type DaemonCardPreviewBatchItem =
  | {
      readonly target: string;
      readonly ok: true;
      readonly cid: string;
      readonly cardPreview: DaemonCardPreview;
    }
  | {
      readonly target: string;
      readonly ok: false;
      readonly cid: string | null;
      readonly cardPreview: null;
      readonly error: { readonly code: string; readonly message: string };
    };

type ResolvedBundleEntry =
  | {
      readonly kind: "bundle";
      readonly title: string;
      readonly entryFile: string;
      readonly contentCid: string;
      readonly entryCid: string | null;
      readonly unwrapped: boolean;
    }
  | {
      readonly kind: "direct-file";
      readonly contentCid: string;
      readonly entryCid: string;
      readonly unwrapped: true;
    };

async function readSmallUnixfsFile(
  store: IpfsStore,
  cidStr: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  try {
    const cidObj = CID.parse(cidStr);
    const blockBytes = await store.block.get(
      cidStr,
      signal ? { signal } : undefined,
    );
    const meta = inspectBlockMetadata(cidObj, blockBytes);
    if (meta.kind !== "file" && meta.kind !== "raw") return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of readCatStream(store, cidStr, meta.kind, {
      limit: maxBytes + 1,
      ...(signal ? { signal } : {}),
    })) {
      total += chunk.byteLength;
      if (total > maxBytes) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

async function inspectBundleEntry(
  store: IpfsStore,
  targetCid: string,
  options: { unwrapArtifact: boolean; signal?: AbortSignal },
): Promise<ResolvedBundleEntry | null> {
  let currentCid: CID;
  try {
    currentCid = CID.parse(targetCid).toV1();
  } catch {
    return null;
  }
  let unwrapped = false;
  if (options.unwrapArtifact) {
    try {
      const value = await artifactValue(store, currentCid.toString());
      const resolvedCid = CID.parse(value).toV1();
      if (!resolvedCid.equals(currentCid)) {
        currentCid = resolvedCid;
        unwrapped = true;
      }
    } catch {
      // Not an IPAB Artifact pointer wrapper; inspect currentCid directly.
    }
  }
  try {
    const manifestCid = await resolveUnixfsPath(
      store,
      currentCid,
      ".bundle.yaml",
    );
    if (!manifestCid) {
      if (unwrapped) {
        const blockBytes = await store.block.get(
          currentCid.toString(),
          options.signal ? { signal: options.signal } : undefined,
        );
        const meta = inspectBlockMetadata(currentCid, blockBytes);
        if (meta.kind === "file" || meta.kind === "raw") {
          return {
            kind: "direct-file",
            contentCid: currentCid.toString(),
            entryCid: currentCid.toString(),
            unwrapped: true,
          };
        }
      }
      return null;
    }
    const manifestBytes = await readSmallUnixfsFile(
      store,
      manifestCid.toV1().toString(),
      bundleLimits.manifestBytes,
      options.signal,
    );
    if (!manifestBytes) return null;
    const manifest = parseBundleManifest(manifestBytes);
    const entryCid = await resolveUnixfsPath(store, currentCid, manifest.entry);
    return {
      kind: "bundle",
      title: manifest.title,
      entryFile: manifest.entry,
      contentCid: currentCid.toString(),
      entryCid: entryCid ? entryCid.toV1().toString() : null,
      unwrapped,
    };
  } catch {
    return null;
  }
}

async function readExportedBundleManifest(
  destination: string,
): Promise<{ entryFile: string; title: string } | null> {
  try {
    const bytes = await readFile(join(destination, ".bundle.yaml"));
    if (bytes.byteLength > bundleLimits.manifestBytes) return null;
    const manifest = parseBundleManifest(bytes);
    return { entryFile: manifest.entry, title: manifest.title };
  } catch {
    return null;
  }
}

export class DaemonService {
  readonly stateDir: string;
  readonly startedAt: string;
  readonly generation: string;
  readonly env: NodeJS.ProcessEnv;
  readonly state: State;
  readonly telemetry: DaemonTelemetry;
  readonly mutex: InProcessKeyedMutex;
  readonly builtins: BuiltinContent;
  readonly hubManager: DaemonHubManager;
  readonly sessionRegistry: SessionRegistry;
  readonly previewThumbnailRegistry = new PreviewThumbnailRegistry();
  readonly cardPreviewCache = new BundleCardPreviewCache();
  readonly validatedAppCache = new ValidatedAppCache();
  readonly swarmDirectory = new SwarmDirectoryAggregator();
  private daemonPort: number | null = null;
  readonly systemConsole: SystemConsoleHost;

  private sharedStore: IpfsStore | undefined;
  private storeInit: Promise<IpfsStore> | undefined;
  private builtinBaseStore: IpfsStore | undefined;
  private hubCacheStore: IpfsStore | undefined;
  private readonly ownsState: boolean;
  private readonly ownsStore: boolean;
  private readonly customFetch: typeof fetch | undefined;
  private readonly diagnostic: ((text: string) => void) | undefined;
  private readonly ensureDaemonFn: (() => Promise<void>) | undefined;
  private readonly onSwarmChange: ((url?: string) => void) | undefined;
  private readonly activeRuns = new Map<string, ActiveRunSession>();
  private readonly runDraftTargets = new Map<string, OpenDraftTarget>();
  private readonly activeRequests = new Map<AbortController, Promise<void>>();
  private readonly sessionNoteDeleteMutex = new KeyedMutex();
  private readonly deletingSessionCounts = new Map<string, number>();
  private readonly runtimeSecrets = new Set<string>();
  private closing = false;
  private closePromise: Promise<void> | undefined;

  private constructor(
    stateDir: string,
    env: NodeJS.ProcessEnv,
    state: State,
    ownsState: boolean,
    store: IpfsStore | undefined,
    ownsStore: boolean,
    telemetry: DaemonTelemetry,
    mutex: InProcessKeyedMutex,
    builtins: BuiltinContent,
    customFetch?: typeof fetch,
    diagnostic?: (text: string) => void,
    ensureDaemonFn?: () => Promise<void>,
    onSwarmChange?: (url?: string) => void,
  ) {
    this.stateDir = stateDir;
    this.startedAt = new Date().toISOString();
    this.generation = randomUUID();
    this.env = env;
    this.state = state;
    this.ownsState = ownsState;
    this.sharedStore = store;
    this.ownsStore = ownsStore;
    this.telemetry = telemetry;
    this.mutex = mutex;
    this.builtins = builtins;
    this.customFetch = customFetch;
    this.diagnostic = diagnostic;
    this.ensureDaemonFn = ensureDaemonFn;
    this.onSwarmChange = onSwarmChange;
    const baseHubFetch = customFetch ?? globalThis.fetch;
    const instrumentedHubFetch: typeof fetch = (input, init) => {
      const method = (
        init?.method ??
        (input instanceof Request ? input.method : undefined) ??
        "GET"
      ).toUpperCase();
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      let swarmOrigin: string | null = null;
      let opPath = rawUrl;
      try {
        const parsed = new URL(rawUrl);
        swarmOrigin = parsed.origin;
        opPath = parsed.pathname;
      } catch {
        // Keep raw URL string when non-URL input is passed by mock fetchers.
      }
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const inheritedRequestId =
        this.telemetry.currentContext()?.requestId ??
        extractRequestId({
          [REQUEST_ID_HEADER]: headers.get(REQUEST_ID_HEADER) ?? undefined,
        }) ??
        randomUUID();
      if (!headers.has(REQUEST_ID_HEADER)) {
        headers.set(REQUEST_ID_HEADER, inheritedRequestId);
      }
      const nextInit: RequestInit = { ...init, headers };
      return this.telemetry.runWithContext(
        {
          source: "hub",
          operation: `${method} ${opPath}`,
          swarm: swarmOrigin,
          requestId: inheritedRequestId,
        },
        () => baseHubFetch(input, nextInit),
      );
    };
    this.hubManager = new DaemonHubManager({
      stateDir,
      env,
      mutex,
      fetchImpl: instrumentedHubFetch,
      ...(diagnostic ? { onDiagnostic: diagnostic } : {}),
      onSwarmRemoved: (removedEntry) => {
        this.invalidateSwarmDirectory(removedEntry.url);
        this.state.deleteSearchIndexByPrefix(
          hubSearchIndexPrefix(removedEntry),
        );
      },
    });
    this.sessionRegistry = new SessionRegistry({
      stateDir,
      env,
      runHost: this.createSessionRunHost(),
      getSessionPolicyConfig: () =>
        resolveSessionPolicyConfig(
          this.effectiveItems({ includeSecrets: false }),
          (warning) => {
            this.diagnostic?.(`[config] ${warning}`);
          },
        ),
      isConfiguredConsoleApp: (appCid) => this.isConfiguredConsoleApp(appCid),
      memorySampler: createPlatformProcessMemorySampler(),
      getRunRecord: (runId) => {
        const row = this.state.db
          .prepare("SELECT id FROM runs WHERE id=?")
          .get(runId);
        return row ? this.state.run(runId) : undefined;
      },
      getDaemonPort: () => this.daemonPort,
      getMaxEmbedsPerParent: () => this.configuredMaxEmbedsPerParent(),
      getConfiguredConsoleCid: () => this.configuredConsoleCid(),
      isRunEmbedCapable: (runId, appCid) => {
        const active = this.activeRuns.get(runId);
        if (!active || active.finished || active.record.appCid !== appCid)
          return false;
        if (!active.consoleGrant)
          return active.handler.grantedCapabilities.has(IPAB_EMBED_CAPABILITY);
        try {
          this.systemConsole.assertEmbedAuthorized(active.consoleGrant);
          return true;
        } catch {
          return false;
        }
      },
      resolveScopedTarget: (runId, spec, signal) =>
        this.resolveScopedTarget(runId, spec, signal),
      retainEmbedSave: (parent, child, cid, live, verified, retrying) =>
        this.retainEmbedSave(parent, child, cid, live, verified, retrying),
      beginEmbedSave: (child) => {
        const run = this.activeRuns.get(child);
        if (run) run.cas = null;
      },
      openBrowserUrl: (url) => {
        openBrowserSessionUrl(url, this.env);
      },
      onDiagnostic: (text) => {
        this.diagnostic?.(text);
      },
      onSessionScopeReleased: (sessionId, runId) => {
        this.previewThumbnailRegistry.revokeScope(sessionId);
        if (runId) {
          this.previewThumbnailRegistry.revokeScope(runId);
          this.runDraftTargets.delete(runId);
        }
      },
      getPendingDraft: (session) => {
        const drafts = this.state.listOpenDrafts();
        const matched = drafts.find((draft) => {
          if (
            session.appCid &&
            draft.appCid &&
            draft.appCid !== session.appCid
          ) {
            return false;
          }
          if (session.target && draft.targetUri === session.target) {
            return true;
          }
          if (session.bundleCid && draft.baseCid === session.bundleCid) {
            return true;
          }
          return false;
        });
        if (!matched) return null;
        return {
          baseCid: matched.baseCid,
          draftCid: matched.draftCid,
          remoteCid: matched.baseCid,
          updatedAt: matched.updatedAt,
        };
      },
    });
    this.systemConsole = new SystemConsoleHost({
      stateDir,
      generation: this.generation,
      isRunActive: (runId, appCid) => {
        const active = this.activeRuns.get(runId);
        return Boolean(
          active && !active.finished && active.record.appCid === appCid,
        );
      },
      currentConfiguredConsoleCid: () => this.configuredConsoleCid(),
      listActiveRuns: (): readonly ActiveRunSnapshot[] =>
        [...this.activeRuns.values()].map((item) => ({
          id: item.id,
          origin: item.record.origin,
          appCid: item.record.appCid,
          inputCid: item.inputCid,
          startedAt: item.record.startedAt,
          phase: item.phase,
          pid: item.pid,
          historyEnabled: item.history,
          retainEnabled: item.retain,
          logEnabled: item.log,
          historyWriteError: item.historyWriteError,
          argv: item.record.argv,
          openTarget: item.openTarget
            ? {
                uri: item.openTarget.uri,
                swarmUrl: item.openTarget.swarmUrl,
                path: item.openTarget.path,
                writable: item.openTarget.writable,
                initialCid: item.openTarget.initialCid,
              }
            : null,
        })),
      listHistoryRuns: (limit, beforeId) => {
        const page = listHistory(this.state, {}, limit, beforeId);
        return {
          items: page.items.map((item) => this.state.run(item.id)),
          nextBefore: page.nextBefore,
        };
      },
      getHistoryRun: (runId) => {
        try {
          return this.state.run(runId);
        } catch {
          return null;
        }
      },
      listSessions: () =>
        this.sessionRegistry.snapshotSessions({ includeFinished: true }),
      getSession: (sessionId) =>
        this.sessionRegistry.snapshotSession(sessionId),
      observeSessionPressure: (signal) =>
        this.sessionRegistry.getPressureSnapshot({ signal }),
      closeSessionVerified: (params) =>
        this.sessionRegistry.closeSessionVerified(params),
      killSession: (sessionId) => this.sessionRegistry.killSession(sessionId),
      hasActiveRetentionHold: (runId) =>
        this.consoleHasActiveRetentionHold(runId),
      inspectLocalOutputPath: (outputPath, signal) =>
        this.consoleInspectLocalOutputPath(outputPath, signal),
      removeSessionAndHistory: (params) =>
        this.consoleRemoveSessionAndHistory(params),
      listSwarms: () => this.state.allSwarms(),
      listHubSwarms: () => this.hubManager.list(),
      getDefaultSwarmConfig: () => {
        const value = this.state.config({ includeSecrets: false })[
          "swarm.default"
        ];
        return typeof value === "string" ? value : null;
      },
      readRawDefaultHubAlias: () => readRawDefaultHubSwarmAlias(stateDir),
      probeHub: (entry, signal) => this.hubManager.probe(entry, signal),
      observeStorage: async (signal) => {
        const s = await this.getStore();
        return s.observeRetention({ signal });
      },
      builtinSummary: () => {
        let totalBlockBytes = 0;
        for (const bytes of this.builtins.blocks.values()) {
          totalBlockBytes += bytes.byteLength;
        }
        return {
          names: [],
          totalBlockBytes,
        };
      },
      getLocalBlock: async (cid, options) => {
        const s = await this.getStore();
        return s.block.get(cid, options);
      },
      getProfile: (signal) => this.consoleGetProfile(signal),
      fsLs: (params, signal) => this.consoleFsLs(params, signal),
      fsStat: (params, signal) => this.consoleFsStat(params, signal),
      fsSearch: (params, signal) => this.consoleFsSearch(params, signal),
      getSessionNotes: (sessionIds) => this.state.getSessionNotes(sessionIds),
      getSessionNote: (sessionId) => this.state.getSessionNote(sessionId),
      setSessionNote: (params) =>
        this.setSessionNote(
          params.sessionId,
          params.note,
          params.expectedNoteVersion,
        ),
      getSessionNoteHistory: (params) =>
        this.getSessionNoteHistory(params.sessionId, {
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.order !== undefined ? { order: params.order } : {}),
          ...(params.beforeSeq !== undefined
            ? { beforeSeq: params.beforeSeq }
            : {}),
          ...(params.afterSeq !== undefined
            ? { afterSeq: params.afterSeq }
            : {}),
        }),
    });
  }

  static async create(options: DaemonServiceOptions): Promise<DaemonService> {
    const stateDir = resolve(options.stateDir);
    const env = options.env ?? process.env;
    const telemetry =
      options.telemetry ??
      new DaemonTelemetry({
        env,
        logPath: join(stateDir, "swarm-daemon", "telemetry.log"),
      });
    const ownsState = !options.state;
    const builtins = await builtinContent();
    const state =
      options.state ??
      new State(stateDir, env, (db) => telemetry.wrapDatabase(db, "state"));
    const ownsStore = !options.store;
    const service = new DaemonService(
      stateDir,
      env,
      state,
      ownsState,
      options.store,
      ownsStore,
      telemetry,
      options.inProcessMutex ?? new KeyedMutex(),
      builtins,
      options.fetch,
      options.diagnostic,
      options.ensureDaemon,
      options.onSwarmChange,
    );
    await service.pruneStaleOpenDrafts().catch(() => {});
    await service.sessionRegistry.init();
    return service;
  }

  rememberRuntimeSecret(value: string | undefined): void {
    if (!value || value.length < 4) return;
    if (this.runtimeSecrets.has(value)) return;
    if (this.runtimeSecrets.size >= 64) {
      const oldest = this.runtimeSecrets.values().next().value;
      if (oldest !== undefined) this.runtimeSecrets.delete(oldest);
    }
    this.runtimeSecrets.add(value);
  }

  collectRuntimeSecrets(): readonly string[] {
    return [...this.runtimeSecrets];
  }

  async pruneStaleOpenDrafts(
    maxAgeMs = 7 * 24 * 60 * 60 * 1000,
    nowMs = Date.now(),
  ): Promise<number> {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return 0;
    const noopDiagnostic = (text: string) => {
      this.diagnostic?.(text);
    };
    let removed = 0;
    for (const draft of this.state.listOpenDrafts()) {
      const updatedMs = Date.parse(draft.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs < maxAgeMs) {
        continue;
      }
      this.state.deleteOpenDraft(draft.targetKey);
      try {
        await this.handleSwarmFsRm(
          {
            kind: "fs",
            swarm: LOCAL_SWARM_ALIAS,
            path: draft.draftPath,
          },
          noopDiagnostic,
        );
      } catch (cause) {
        if (!(cause instanceof HostError && cause.code === "PATH_NOT_FOUND")) {
          this.diagnostic?.(
            `[draft] Failed to remove stale draft ${draft.draftPath}: ${message(cause)}`,
          );
        }
      }
      removed += 1;
    }
    return removed;
  }

  async getStore(): Promise<IpfsStore> {
    if (this.sharedStore) {
      if (!this.builtinBaseStore && this.sharedStore.supportsRetention)
        this.sharedStore = this.withBuiltinSource(this.sharedStore);
      return this.sharedStore;
    }
    if (!this.storeInit) {
      this.storeInit = (async () => {
        const items = effectiveConfig(
          this.state.config({ includeSecrets: false }),
          { json: false, stateDir: this.stateDir },
          this.env,
        );
        const gateway = items.find(
          (item) => item.key === "store.gateway",
        )?.value;
        const baseConfig = await storeConfiguration(gateway ?? null, this.env);
        const created = new IpfsStore({
          ...baseConfig,
          onCoordinationEvent: (event) => {
            this.telemetry.recordCoordination(event);
          },
          onSqlEvent: (event) => {
            this.telemetry.recordSql(event);
          },
        });
        this.sharedStore = created.supportsRetention
          ? this.withBuiltinSource(created)
          : created;
        return this.sharedStore;
      })().catch((cause: unknown) => {
        this.storeInit = undefined;
        throw cause;
      });
    }
    return this.storeInit;
  }

  private withBuiltinSource(base: IpfsStore): IpfsStore {
    const store = base.withLocalSource({
      block: {
        get: (key, options) => {
          options?.signal?.throwIfAborted();
          const bytes = this.builtins.blocks.get(
            CID.parse(key).toV1().toString(),
          );
          return bytes ? Promise.resolve(bytes) : base.block.get(key, options);
        },
      },
    });
    this.builtinBaseStore = base;
    return store;
  }

  abortActiveRequests(reason?: Error): void {
    const error =
      reason ?? new HostError("Request cancelled.", 130, "CANCELLED", "daemon");
    for (const controller of this.activeRequests.keys()) {
      if (!controller.signal.aborted) {
        controller.abort(error);
      }
    }
  }

  hasActiveRuns(): boolean {
    return this.activeRuns.size > 0;
  }

  setDaemonPort(port: number): void {
    this.daemonPort = port;
  }

  resolvePreviewCid(
    cid: CID,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array> {
    return this.resolveCidForPreview(cid, options);
  }

  private async readHubCacheBlock(
    cid: CID,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    options?.signal?.throwIfAborted();
    if (!this.hubCacheStore) {
      try {
        const stat = await lstat(this.hubManager.cacheDir);
        if (!stat.isDirectory()) return null;
      } catch (cause) {
        if (nodeError(cause, "ENOENT")) return null;
        return null;
      }
      this.hubCacheStore = new IpfsStore({ dataDir: this.hubManager.cacheDir });
    }
    try {
      return await this.hubCacheStore.block.get(cid.toV1().toString(), options);
    } catch {
      options?.signal?.throwIfAborted();
      return null;
    }
  }

  private async resolveCidForPreview(
    cid: CID,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array> {
    options?.signal?.throwIfAborted();
    const builtin = this.builtins.blocks.get(cid.toV1().toString());
    if (builtin) return builtin.slice();
    let localError: unknown;
    try {
      const activeStore = await this.getStore();
      return await activeStore.block.get(cid.toString(), options);
    } catch (cause) {
      options?.signal?.throwIfAborted();
      localError = cause;
    }
    const cached = await this.readHubCacheBlock(cid, options);
    if (cached !== null) return cached;
    throw localError;
  }

  private daemonLoopbackOrigin(): string | undefined {
    return this.daemonPort !== null && this.daemonPort > 0
      ? `http://127.0.0.1:${String(this.daemonPort)}`
      : undefined;
  }

  private consolePreviewContext(scopeId?: string): ConsoleFsPreviewContext {
    const baseOrigin = this.daemonLoopbackOrigin();
    return {
      previewCache: this.cardPreviewCache,
      previewRegistry: this.previewThumbnailRegistry,
      ...(scopeId !== undefined ? { scopeId } : {}),
      ...(baseOrigin !== undefined ? { baseOrigin } : {}),
    };
  }

  private formatDaemonCardPreview(
    preview: BundleCardPreview,
    scopeId: string = DAEMON_API_PREVIEW_SCOPE_ID,
  ): DaemonCardPreview {
    const baseOrigin = this.daemonLoopbackOrigin();
    if (preview.thumbnail !== null || preview.snapshots.length > 0) {
      this.previewThumbnailRegistry.authorize(scopeId, preview.cid);
    }
    let thumbnail: DaemonCardPreviewThumbnail | null = null;
    if (preview.thumbnail !== null) {
      thumbnail = {
        path: preview.thumbnail.path,
        mimeType: preview.thumbnail.mimeType,
        bytes: preview.thumbnail.bytes,
        alt: preview.thumbnail.alt,
        width: preview.thumbnail.width,
        height: preview.thumbnail.height,
        url: buildPreviewThumbnailUrl(baseOrigin, preview.cid),
      };
    }
    const snapshots: DaemonCardPreviewSnapshot[] = preview.snapshots.map(
      (snapshot) => ({
        id: snapshot.id,
        path: snapshot.path,
        title: snapshot.title,
        alt: snapshot.alt,
        width: snapshot.width,
        height: snapshot.height,
        mimeType: snapshot.mimeType,
        url: buildPreviewSnapshotUrl(preview.cid, snapshot.id, baseOrigin),
      }),
    );
    return {
      cid: preview.cid,
      schemaCid: preview.schemaCid,
      contentType: preview.contentType,
      title: preview.title,
      description: preview.description,
      layout: preview.layout,
      thumbnail,
      snapshots,
      source: preview.source,
      degradedReason: preview.degradedReason,
    };
  }

  private async readDaemonCardPreview(
    cid: string,
    signal?: AbortSignal,
    scopeId: string = DAEMON_API_PREVIEW_SCOPE_ID,
    hubEntry?: HubSwarmEntry,
  ): Promise<DaemonCardPreview> {
    const parsed = CID.parse(cid).toV1();
    if (hubEntry) {
      try {
        const preview = await this.hubManager.withVerifiedFsStore(
          hubEntry,
          signal,
          ({ store }) =>
            this.cardPreviewCache.getOrRead(parsed, {
              resolveCid: (key, opts) =>
                store.block.get(key.toV1().toString(), opts),
              ...(signal ? { signal } : {}),
            }),
        );
        return this.formatDaemonCardPreview(preview, scopeId);
      } catch {
        signal?.throwIfAborted();
      }
    }
    const preview = await this.cardPreviewCache.getOrRead(parsed, {
      resolveCid: (key, opts) => this.resolveCidForPreview(key, opts),
      ...(signal ? { signal } : {}),
    });
    return this.formatDaemonCardPreview(preview, scopeId);
  }

  hasActiveWork(): boolean {
    return this.hasActiveRuns() || this.sessionRegistry.hasActiveWork();
  }

  requestShutdown(
    options: { readonly force?: boolean } = {},
  ): Promise<DaemonShutdownResult> {
    return this.sessionRegistry.shutdown(options);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const task = this.closeInternal();
    this.closePromise = task;
    return task;
  }

  private async closeInternal(): Promise<void> {
    this.previewThumbnailRegistry.clear();
    this.sessionRegistry.staticContentRegistry.clear();
    try {
      if (!this.sessionRegistry.isShuttingDown()) {
        await this.sessionRegistry.shutdown({ force: true }).catch(() => {});
      }
    } finally {
      this.sessionRegistry.dispose();
    }
    this.abortActiveRequests(
      new HostError("Daemon shutting down.", 143, "CANCELLED", "daemon"),
    );
    if (this.activeRequests.size > 0) {
      await Promise.allSettled([...this.activeRequests.values()]);
    }
    for (const runId of [...this.activeRuns.keys()]) {
      await this.cancelRunSession(runId, 143, "Daemon shutting down.").catch(
        () => {},
      );
    }
    try {
      if (this.hubCacheStore) {
        const hubStore = this.hubCacheStore;
        this.hubCacheStore = undefined;
        await hubStore.close().catch(() => {});
      }
      await this.hubManager.close().catch(() => {});
      if (!this.ownsStore && this.builtinBaseStore)
        await this.sharedStore?.close();
      if (this.ownsStore) {
        const store =
          this.sharedStore ??
          (this.storeInit
            ? await this.storeInit.catch(() => undefined)
            : undefined);
        if (store) {
          let closeError: unknown;
          try {
            await store.close();
          } catch (error) {
            closeError = error;
          }
          try {
            await this.builtinBaseStore?.close();
          } catch (error) {
            closeError ??= error;
          }
          if (closeError !== undefined) {
            throw new HostError(
              `Store cleanup failed: ${message(closeError)}`,
              1,
              "CLEANUP_FAILED",
              "cleanup",
            );
          }
        }
      }
    } finally {
      try {
        if (this.ownsState) this.state.close();
      } finally {
        await this.telemetry.flush();
      }
    }
  }

  private effectiveItems(options: { includeSecrets?: boolean } = {}) {
    return effectiveConfig(
      this.state.config({ includeSecrets: options.includeSecrets ?? true }),
      { json: false, stateDir: this.stateDir },
      this.env,
    );
  }

  private configValue(key: ConfigKey): ConfigValue {
    return this.effectiveItems({ includeSecrets: false }).find(
      (item) => item.key === key,
    )!.value;
  }

  private configuredMaxEmbedsPerParent(): number {
    const value = this.configValue("embed.maxPerParent");
    return typeof value === "number"
      ? value
      : DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedsPerParent;
  }

  private configuredConsoleCid(): string | null {
    const value = this.configValue("console.cid");
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  private isConfiguredConsoleApp(appCid: string): boolean {
    const configured = this.configuredConsoleCid();
    if (!configured) return false;
    const trimmed = appCid.trim();
    if (!trimmed) return false;
    const rawCandidate = /^ipfs:\/\//i.test(trimmed)
      ? trimmed.slice("ipfs://".length)
      : trimmed;
    let normalizedConfigured = configured;
    try {
      normalizedConfigured = CID.parse(configured).toV1().toString();
    } catch {
      // Keep raw configured string as fallback.
    }
    try {
      return CID.parse(rawCandidate).toV1().toString() === normalizedConfigured;
    } catch {
      return rawCandidate === normalizedConfigured;
    }
  }

  private resolveLocalRef(reference: string, schemaOnly = false): string {
    return this.state.resolve(reference, schemaOnly);
  }

  private isPathNotFoundError(cause: unknown): boolean {
    return (
      cause instanceof HostError &&
      (cause.code === "NOT_FOUND" || cause.code === "PATH_NOT_FOUND")
    );
  }

  private formatSwarmDisplayLabel(
    target: Awaited<ReturnType<DaemonService["resolveTargetSwarm"]>>,
  ): string {
    if (target.kind === "hub") return target.entry.alias;
    return isLocalSwarm(target.url) ? LOCAL_SWARM_ALIAS : target.url;
  }

  private bareAppNotFoundError(
    name: string,
    searchedSwarms: readonly string[],
    appPath?: string,
  ): HostError {
    const pathLabel = appPath ?? `ipab/apps/${name}`;
    const swarmsLabel = searchedSwarms.join(", ");
    return new HostError(
      `App "${name}" was not found at ${pathLabel} in Swarm(s): ${swarmsLabel}. Run \`ipab app list\` to see installed Apps, \`ipab app set ${name} <source>\` to install it, or pass \`./${name}\` to use a local directory.`,
      1,
      "NOT_FOUND",
      "validation",
    );
  }

  private async lookupBareAppInSwarm(
    target: Awaited<ReturnType<DaemonService["resolveTargetSwarm"]>>,
    name: string,
    options: {
      readonly refresh?: boolean;
      readonly signal?: AbortSignal;
      readonly diagnostic?: (text: string, progress?: boolean) => void;
      readonly context?: SwarmContext;
      readonly store?: IpfsStore;
      readonly bridgeToStore?: boolean;
      readonly readMode?: "active" | "local-first";
    } = {},
  ): Promise<{ readonly cid: string; readonly appPath: string } | null> {
    if (target.kind === "hub") {
      const { entry, paths } = await this.hubManager.resolveSwarmPaths(
        target.entry.alias,
        {
          ...(options.refresh !== undefined
            ? { refresh: options.refresh }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
      const appPath = `${paths.appPath}/${name}`;
      let resolvedCid: string;
      try {
        const resolved = await this.hubManager.resolvePath(
          entry.alias,
          appPath,
          {
            ...(options.refresh !== undefined
              ? { refresh: options.refresh }
              : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          },
        );
        resolvedCid = resolved.cid;
      } catch (cause) {
        if (this.isPathNotFoundError(cause)) return null;
        throw cause;
      }
      if (options.bridgeToStore !== false) {
        await this.hubManager.bridgeCidToStore(
          entry,
          resolvedCid,
          options.store ?? (await this.getStore()),
          options.signal ? { signal: options.signal } : {},
        );
      }
      return { cid: resolvedCid, appPath };
    }
    const lookup =
      options.context ??
      (await this.createSwarmContext(options.diagnostic, {
        forceRefresh: options.refresh,
        includeSecrets: false,
      }));
    try {
      const readMode =
        options.readMode ?? (options.refresh ? "active" : "local-first");
      const snap = await readSwarmFsSnapshot(lookup, target.url, {
        mode: readMode,
        ...(options.refresh !== undefined
          ? { forceRefresh: options.refresh }
          : {}),
      });
      const meta = await swarmMeta(lookup, snap.header);
      const appPath = formalName(`${meta.appPath}/${name}`);
      try {
        const stat = await statSwarmFsPath(lookup, target.url, appPath, {
          mode: readMode,
          ...(options.refresh !== undefined
            ? { forceRefresh: options.refresh }
            : {}),
        });
        if (!stat.cid) return null;
        return { cid: stat.cid, appPath };
      } catch (cause) {
        if (this.isPathNotFoundError(cause)) return null;
        throw cause;
      }
    } finally {
      if (!options.context) await this.finishSwarmContext(lookup);
    }
  }

  private async resolveAppReference(params: {
    readonly app: string;
    readonly swarm?: string;
    readonly swarmExplicit?: boolean;
    readonly allowLocalSwarmFallback: boolean;
    readonly appLocalFallbackPath?: string;
    readonly refresh?: boolean;
    readonly raw?: boolean;
    readonly signal?: AbortSignal;
    readonly diagnostic?: (text: string, progress?: boolean) => void;
    readonly context?: SwarmContext;
    readonly store?: IpfsStore;
    readonly owner?: Ownership;
    readonly snapshotSession?: string;
    readonly bridgeToStore?: boolean;
    readonly readMode?: "active" | "local-first";
  }): Promise<{
    readonly cid: string | null;
    readonly localFallbackPath?: string;
    readonly localInputUsed: boolean;
  }> {
    const classified = classifyAppReference(params.app);
    switch (classified.kind) {
      case "builtin":
        return rejectBuiltinAppReference(classified.raw);
      case "invalid":
        throw invalidAppReferenceError(classified.raw);
      case "cid":
      case "ipfs-cid":
        return { cid: classified.cid, localInputUsed: false };
      case "ipab-uri": {
        const swarmRef =
          classified.swarm ??
          params.swarm ??
          this.resolveDefaultLaunchSwarmRef();
        const target = await this.resolveTargetSwarm(swarmRef);
        if (target.kind === "hub") {
          const resolved = await this.hubManager.resolvePath(
            target.entry.alias,
            classified.name,
            {
              ...(params.refresh !== undefined
                ? { refresh: params.refresh }
                : {}),
              ...(params.signal ? { signal: params.signal } : {}),
            },
          );
          if (params.bridgeToStore !== false) {
            await this.hubManager.bridgeCidToStore(
              target.entry,
              resolved.cid,
              params.store ?? (await this.getStore()),
              params.signal ? { signal: params.signal } : {},
            );
          }
          return { cid: resolved.cid, localInputUsed: false };
        }
        const lookup =
          params.context ??
          (await this.createSwarmContext(params.diagnostic, {
            forceRefresh: params.refresh,
          }));
        try {
          const resolved = await resolveReference(
            lookup,
            classified.raw,
            target.url,
            (localRef) => this.state.resolve(localRef),
            params.raw ?? false,
            "local-first",
          );
          return { cid: resolved.cid, localInputUsed: false };
        } finally {
          if (!params.context) await this.finishSwarmContext(lookup);
        }
      }
      case "explicit-local-path": {
        if (!params.owner || !params.snapshotSession) {
          return {
            cid: null,
            localFallbackPath: classified.raw,
            localInputUsed: false,
          };
        }
        const localApp = await resolveLocalBundleInput(classified.raw);
        if (!localApp) {
          throw new HostError(
            `Local App bundle input "${classified.raw}" is invalid.`,
            2,
            "VALIDATION_ERROR",
            "validation",
          );
        }
        const cid = await snapshotLocalBundle(
          localApp,
          params.owner,
          params.snapshotSession,
          {
            ...(params.signal ? { signal: params.signal } : {}),
            ...(params.diagnostic
              ? {
                  diagnostic: (text) => {
                    params.diagnostic?.(text);
                  },
                }
              : {}),
          },
        );
        return { cid, localInputUsed: true };
      }
      case "bare-app-name": {
        const effectiveSwarmRef =
          params.swarm && params.swarm.trim().length > 0
            ? params.swarm.trim()
            : this.resolveDefaultLaunchSwarmRef();
        const primaryTarget = await this.resolveTargetSwarm(effectiveSwarmRef);
        const primaryLabel = this.formatSwarmDisplayLabel(primaryTarget);
        const searchedSwarms = [primaryLabel];
        const shouldFallbackToLocal =
          params.allowLocalSwarmFallback &&
          !params.swarmExplicit &&
          !isLocalSwarm(primaryTarget.url);

        let found: { readonly cid: string; readonly appPath: string } | null;
        try {
          found = await this.lookupBareAppInSwarm(
            primaryTarget,
            classified.name,
            {
              ...(params.refresh !== undefined
                ? { refresh: params.refresh }
                : {}),
              ...(params.signal ? { signal: params.signal } : {}),
              ...(params.diagnostic ? { diagnostic: params.diagnostic } : {}),
              ...(params.context ? { context: params.context } : {}),
              ...(params.store ? { store: params.store } : {}),
              ...(params.bridgeToStore !== undefined
                ? { bridgeToStore: params.bridgeToStore }
                : {}),
              ...(params.readMode ? { readMode: params.readMode } : {}),
            },
          );
        } catch (cause) {
          if (params.signal?.aborted) throw cause;
          if (shouldFallbackToLocal) {
            const hint =
              " To run a locally installed App instead, pass --swarm local.";
            if (cause instanceof HostError) {
              const augmented = cause.message.includes("--swarm local")
                ? cause.message
                : `${cause.message}${hint}`;
              throw new HostError(
                augmented,
                cause.exitCode,
                cause.code,
                cause.phase,
                cause.details,
              );
            }
            throw new HostError(
              `${message(cause)}${hint}`,
              1,
              "SWARM_UNAVAILABLE",
              "network",
            );
          }
          throw cause;
        }
        if (found) {
          return { cid: found.cid, localInputUsed: false };
        }

        if (shouldFallbackToLocal) {
          const localTarget = await this.resolveTargetSwarm(LOCAL_SWARM_ALIAS);
          searchedSwarms.push(LOCAL_SWARM_ALIAS);
          const localFound = await this.lookupBareAppInSwarm(
            localTarget,
            classified.name,
            {
              ...(params.refresh !== undefined
                ? { refresh: params.refresh }
                : {}),
              ...(params.signal ? { signal: params.signal } : {}),
              ...(params.diagnostic ? { diagnostic: params.diagnostic } : {}),
              ...(params.context ? { context: params.context } : {}),
              ...(params.store ? { store: params.store } : {}),
              ...(params.bridgeToStore !== undefined
                ? { bridgeToStore: params.bridgeToStore }
                : {}),
              ...(params.readMode ? { readMode: params.readMode } : {}),
            },
          );
          if (localFound) {
            return { cid: localFound.cid, localInputUsed: false };
          }
        }

        if (params.appLocalFallbackPath) {
          if (!params.owner || !params.snapshotSession) {
            return {
              cid: null,
              localFallbackPath: params.appLocalFallbackPath,
              localInputUsed: false,
            };
          }
          const localApp = await resolveLocalBundleInput(
            params.appLocalFallbackPath,
          );
          if (localApp) {
            const cid = await snapshotLocalBundle(
              localApp,
              params.owner,
              params.snapshotSession,
              {
                ...(params.signal ? { signal: params.signal } : {}),
                ...(params.diagnostic
                  ? {
                      diagnostic: (text) => {
                        params.diagnostic?.(text);
                      },
                    }
                  : {}),
              },
            );
            return { cid, localInputUsed: true };
          }
        }

        throw this.bareAppNotFoundError(classified.name, searchedSwarms);
      }
    }
  }

  private async resolveExecAppReference(
    params: {
      readonly app: string;
      readonly appLocalFallbackPath?: string;
      readonly swarm?: string;
      readonly swarmExplicit?: boolean;
      readonly refresh?: boolean;
      readonly raw?: boolean;
      readonly signal?: AbortSignal;
    },
    context?: SwarmContext,
    store?: IpfsStore,
  ): Promise<string> {
    const resolved = await this.resolveAppReference({
      app: params.app,
      ...(params.appLocalFallbackPath !== undefined
        ? { appLocalFallbackPath: params.appLocalFallbackPath }
        : {}),
      ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
      swarmExplicit: params.swarmExplicit ?? params.swarm !== undefined,
      allowLocalSwarmFallback: true,
      ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
      ...(params.raw !== undefined ? { raw: params.raw } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(context ? { context } : {}),
      ...(store ? { store } : {}),
    });
    return resolved.cid ?? resolved.localFallbackPath ?? params.app;
  }

  private async createSwarmContext(
    diagnostic?: (text: string) => void,
    options: {
      forceRefresh?: boolean | undefined;
      includeSecrets?: boolean;
    } = {},
  ): Promise<SwarmContext> {
    const includeSecrets = options.includeSecrets ?? true;
    const items = this.effectiveItems({ includeSecrets });
    const value = (key: ConfigKey) =>
      items.find((item) => item.key === key)!.value;
    const store = await this.getStore();
    return {
      store: store.scope(),
      state: this.state,
      env: this.env,
      stateDir: this.stateDir,
      cacheTtl: Number(value("swarm.cacheTtl")),
      syncInterval: Number(value("swarm.syncInterval")),
      forceRefresh:
        options.forceRefresh ?? Boolean(value("swarm.forceRefresh")),
      diagnostic: (text) => {
        diagnostic?.(text);
        this.diagnostic?.(text);
      },
      ...(this.customFetch ? { fetch: this.customFetch } : {}),
      ...(this.ensureDaemonFn ? { ensureDaemon: this.ensureDaemonFn } : {}),
    };
  }

  private async finishSwarmContext(ctx: SwarmContext): Promise<void> {
    try {
      await ctx.finishRead?.();
    } finally {
      if (ctx.store !== this.sharedStore) {
        await ctx.store.close();
      }
    }
  }

  private async resolveHubEntryForConsoleTarget(
    target: SwarmCatalogEntry,
  ): Promise<HubSwarmEntry> {
    const hubs = await this.hubManager.list();
    const exact = hubs.find(
      (hub) =>
        `hub:${hub.url}:${hub.owner}:${hub.swarmId ?? "pending"}` ===
        target.identityKey,
    );
    if (exact) return exact;
    const byUrlOwner = hubs.find(
      (hub) => hub.url === target.url && hub.owner === target.owner,
    );
    if (byUrlOwner) return byUrlOwner;
    throw consoleError(
      "CONSOLE_STALE_TARGET",
      `Hub Swarm "${target.identityKey}" is no longer registered.`,
    );
  }

  private async consoleGetProfile(
    signal: AbortSignal,
  ): Promise<{ readonly displayName: string | null }> {
    signal.throwIfAborted();
    const profile = await this.withSwarmContext(
      (ctx) => accountProfile(ctx),
      undefined,
      { includeSecrets: false },
    );
    const trimmed = typeof profile.name === "string" ? profile.name.trim() : "";
    return { displayName: trimmed.length > 0 ? trimmed : null };
  }

  private async consoleFsLs(
    params: {
      readonly target: SwarmCatalogEntry;
      readonly path: string;
      readonly limit: number;
      readonly cursor?: string;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ): Promise<ConsoleFsListPayload> {
    const { target, path, limit, cursor, scopeId } = params;
    const previewContext = this.consolePreviewContext(scopeId);
    if (target.transport === "hub") {
      const hubEntry = await this.resolveHubEntryForConsoleTarget(target);
      return this.hubManager.withVerifiedFsStore(
        hubEntry,
        signal,
        ({ store, fsRootCid, source }) =>
          listV7ConsoleFs({
            store,
            fsRootCid,
            path,
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            skipRootFiles: HUB_ROOT_METADATA_FILES,
            source,
            signal,
            previewContext,
          }),
      );
    }

    const configUrl =
      target.transport === "local" ? LOCAL_SWARM_URL : target.url;
    if (!configUrl) {
      throw consoleError(
        "CONSOLE_STALE_TARGET",
        `Swarm "${target.identityKey}" has no resolvable URL.`,
      );
    }
    return this.withSwarmContext(async (ctx) => {
      const snapCtx = await readSwarmFsSnapshot(ctx, configUrl, {
        mode: "local-first",
      });
      return listV7ConsoleFs({
        store: ctx.store,
        fsRootCid: CID.parse(snapCtx.snapshot.stateBundle!.cid),
        path,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
        skipRootFiles: swarmRootSkipFiles(snapCtx.snapshot),
        source: snapCtx.source,
        signal,
        previewContext,
      });
    });
  }

  private consoleHasActiveRetentionHold(runId: string): boolean {
    try {
      const record = this.state.run(runId);
      if (!record.retention.owned || !record.retention.owner) return false;
      const hold = this.state.hold(record.retention.owner);
      return Boolean(hold && hold.pid !== null && isProcessAlive(hold.pid));
    } catch {
      return false;
    }
  }

  private async consoleInspectLocalOutputPath(
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<{ readonly exists: boolean; readonly cid: string | null }> {
    const normalizedPath = normalizeSwarmFsPath(outputPath, {
      allowRoot: false,
      allowTrailingSlash: false,
    }).path;
    return this.withSwarmContext(async (ctx) => {
      try {
        const snapCtx = await readSwarmFsSnapshot(ctx, LOCAL_SWARM_URL, {
          mode: "local-first",
        });
        const statResult = await statV7ConsoleFs({
          store: ctx.store,
          fsRootCid: CID.parse(snapCtx.snapshot.stateBundle!.cid),
          path: normalizedPath,
          skipRootFiles: swarmRootSkipFiles(snapCtx.snapshot),
          source: snapCtx.source,
          signal: signal ?? new AbortController().signal,
        });
        return {
          exists: true,
          cid: statResult.entry.cid ?? null,
        };
      } catch (error) {
        if (error instanceof HostError && error.code === "PATH_NOT_FOUND") {
          return { exists: false, cid: null };
        }
        throw error;
      }
    });
  }

  private async consoleRemoveSessionAndHistory(params: {
    readonly sessionId: string | null;
    readonly runId: string | null;
    readonly deleteOutput: boolean;
    readonly expectedOutputPath: string | null;
    readonly expectedOutputCid: string | null;
    readonly assertGuards: () => Promise<OutputGuardAssessment>;
  }): Promise<{
    readonly recordRemoved: boolean;
    readonly outputCleanup: OutputCleanupResult;
    readonly error: string | null;
  }> {
    const removeLocalRecords = async (): Promise<void> => {
      const canonicalSessionId = params.sessionId
        ? (this.sessionRegistry.resolveSessionId(params.sessionId) ??
          params.sessionId)
        : null;
      const canonicalId = canonicalSessionId ?? params.runId;
      let acquired = false;
      if (canonicalId) {
        await this.acquireDeleteTombstone(canonicalId);
        acquired = true;
      }
      try {
        let removedSession = false;
        if (canonicalSessionId) {
          const res =
            await this.sessionRegistry.removeSession(canonicalSessionId);
          removedSession = res.removed;
        }
        let hasHistory = false;
        if (params.runId) {
          try {
            this.state.run(params.runId);
            hasHistory = true;
          } catch {
            hasHistory = false;
          }
          if (hasHistory) {
            const store = await this.getStore();
            await removeHistory(
              this.state,
              [params.runId],
              storeFactoryFor(store),
              {
                shouldDeleteSessionNotes: (rid) =>
                  this.sessionRegistry.resolveSessionId(rid) === null,
              },
            );
          }
        }
        if (removedSession && canonicalSessionId && !hasHistory) {
          this.state.transaction(() => {
            this.state.deleteSessionNotes(canonicalSessionId);
          });
        }
      } finally {
        if (acquired && canonicalId) {
          await this.releaseDeleteTombstone(canonicalId);
        }
      }
    };

    if (!params.deleteOutput) {
      try {
        await removeLocalRecords();
        return {
          recordRemoved: true,
          outputCleanup: {
            requested: false,
            status: "not-requested",
            path: params.expectedOutputPath,
            reason: null,
          },
          error: null,
        };
      } catch (error) {
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: false,
            status: "not-requested",
            path: params.expectedOutputPath,
            reason: null,
          },
          error: message(error),
        };
      }
    }

    return this.mutex.run(LOCAL_SWARM_MUTEX_KEY, async () => {
      const guard = await params.assertGuards();
      if (!guard.eligible) {
        const failedStatus: OutputCleanupStatus =
          guard.status === "safe" ? "failed" : guard.status;
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: failedStatus,
            path: guard.path,
            reason: guard.reason,
            ...(guard.blockingRefs.length > 0
              ? { blockingRefs: guard.blockingRefs }
              : {}),
          },
          error: guard.reason,
        };
      }

      if (!params.expectedOutputPath || !params.expectedOutputCid) {
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "missing",
            path: params.expectedOutputPath,
            reason: "local Swarm 中未找到对应输出路径（可能已被移动或删除）。",
          },
          error: "local Swarm 中未找到对应输出路径（可能已被移动或删除）。",
        };
      }

      const normalizedPath = normalizeSwarmFsPath(params.expectedOutputPath, {
        allowRoot: false,
        allowTrailingSlash: false,
      }).path;
      const expectedCidV1 = CID.parse(params.expectedOutputCid)
        .toV1()
        .toString();

      let unmountOutcome: "deleted" | "missing" | "modified";
      try {
        const ctx = await this.createSwarmContext(
          (text) => {
            this.diagnostic?.(text);
          },
          { includeSecrets: false },
        );
        try {
          const committed = await commitSwarmPaths<{
            readonly outcome: "deleted" | "missing" | "modified";
          }>(ctx, LOCAL_SWARM_URL, {
            refreshAfterCommit: true,
            plan: async (planCtx) => {
              const bound = await planCtx.resolve(normalizedPath);
              if (!bound) {
                return {
                  kind: "noop",
                  result: { outcome: "missing" as const },
                };
              }
              if (bound.toV1().toString() !== expectedCidV1) {
                return {
                  kind: "noop",
                  result: { outcome: "modified" as const },
                };
              }
              return {
                kind: "commit",
                operations: [{ op: "delete", path: normalizedPath }],
                recursiveRoots: [],
                result: { outcome: "deleted" as const },
              };
            },
          });
          unmountOutcome = committed.result.outcome;
        } finally {
          await this.finishSwarmContext(ctx);
        }
      } catch (error) {
        const errMsg = message(error);
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "failed",
            path: params.expectedOutputPath,
            reason: errMsg,
          },
          error: errMsg,
        };
      }

      if (unmountOutcome !== "deleted") {
        const reason =
          unmountOutcome === "missing"
            ? "local Swarm 中未找到对应输出路径（可能已被移动或删除）。"
            : "该输出路径当前内容 CID 与历史记录不一致，可能已被后续编辑或覆盖。";
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: unmountOutcome,
            path: params.expectedOutputPath,
            reason,
          },
          error: reason,
        };
      }

      try {
        await removeLocalRecords();
        return {
          recordRemoved: true,
          outputCleanup: {
            requested: true,
            status: "deleted",
            path: params.expectedOutputPath,
            reason: null,
          },
          error: null,
        };
      } catch (error) {
        return {
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "deleted",
            path: params.expectedOutputPath,
            reason: null,
          },
          error: message(error),
        };
      }
    });
  }

  private async consoleFsStat(
    params: {
      readonly target: SwarmCatalogEntry;
      readonly path: string;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ): Promise<ConsoleFsStatPayload> {
    const { target, path, scopeId } = params;
    const previewContext = this.consolePreviewContext(scopeId);
    if (target.transport === "hub") {
      const hubEntry = await this.resolveHubEntryForConsoleTarget(target);
      return this.hubManager.withVerifiedFsStore(
        hubEntry,
        signal,
        ({ store, fsRootCid, source }) =>
          statV7ConsoleFs({
            store,
            fsRootCid,
            path,
            skipRootFiles: HUB_ROOT_METADATA_FILES,
            source,
            signal,
            previewContext,
          }),
      );
    }

    const configUrl =
      target.transport === "local" ? LOCAL_SWARM_URL : target.url;
    if (!configUrl) {
      throw consoleError(
        "CONSOLE_STALE_TARGET",
        `Swarm "${target.identityKey}" has no resolvable URL.`,
      );
    }
    return this.withSwarmContext(async (ctx) => {
      const snapCtx = await readSwarmFsSnapshot(ctx, configUrl, {
        mode: "local-first",
      });
      return statV7ConsoleFs({
        store: ctx.store,
        fsRootCid: CID.parse(snapCtx.snapshot.stateBundle!.cid),
        path,
        skipRootFiles: swarmRootSkipFiles(snapCtx.snapshot),
        source: snapCtx.source,
        signal,
        previewContext,
      });
    });
  }

  private async consoleFsSearch(
    params: {
      readonly target: SwarmCatalogEntry;
      readonly q: string;
      readonly kind: "all" | "bundle" | "dir" | "file";
      readonly limit: number;
      readonly offset: number;
      readonly scopeId?: string;
    },
    signal: AbortSignal,
  ): Promise<ConsoleFsSearchPayload> {
    const { target, q, kind, limit, offset, scopeId } = params;
    const previewContext = this.consolePreviewContext(scopeId);
    if (target.transport === "hub") {
      const hubEntry = await this.resolveHubEntryForConsoleTarget(target);
      return this.hubManager.withVerifiedFsStore(
        hubEntry,
        signal,
        ({ store, fsRootCid, prefetchBlocks }) =>
          searchV7ConsoleFs({
            state: this.state,
            store,
            indexKey: hubSearchIndexKey(hubEntry),
            fsRootCid,
            skipRootFiles: HUB_ROOT_METADATA_FILES,
            q,
            kind,
            limit,
            offset,
            signal,
            previewContext,
            ...(prefetchBlocks ? { prefetchBlocks } : {}),
          }),
      );
    }

    const configUrl =
      target.transport === "local" ? LOCAL_SWARM_URL : target.url;
    if (!configUrl) {
      throw consoleError(
        "CONSOLE_STALE_TARGET",
        `Swarm "${target.identityKey}" has no resolvable URL.`,
      );
    }
    return this.withSwarmContext(async (ctx) => {
      const snapCtx = await readSwarmFsSnapshot(ctx, configUrl, {
        mode: "local-first",
      });
      return searchV7ConsoleFs({
        state: this.state,
        store: ctx.store,
        indexKey: configUrl,
        fsRootCid: CID.parse(snapCtx.snapshot.stateBundle!.cid),
        skipRootFiles: swarmRootSkipFiles(snapCtx.snapshot),
        q,
        kind,
        limit,
        offset,
        signal,
        previewContext,
      });
    });
  }

  private async withSwarmContext<T>(
    fn: (ctx: SwarmContext) => Promise<T>,
    diagnostic?: (text: string) => void,
    options: { forceRefresh?: boolean; includeSecrets?: boolean } = {},
  ): Promise<T> {
    const ctx = await this.createSwarmContext(diagnostic, options);
    try {
      return await fn(ctx);
    } finally {
      await this.finishSwarmContext(ctx);
    }
  }

  async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    const requestId = extractRequestId(request.headers) ?? randomUUID();
    if (!response.headersSent) {
      response.setHeader(REQUEST_ID_HEADER, requestId);
    }
    const method = (request.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    const isFsCatStream = method === "POST" && pathname === "/v1/swarms/fs/cat";
    const channelStreamMatch =
      method === "GET"
        ? /^\/v1\/runs\/([^/]+)\/channels\/([^/]+)\/stream$/.exec(pathname)
        : null;
    const isChannelStream = channelStreamMatch !== null;
    let route: ReturnType<DaemonService["matchRoute"]> | undefined;
    if (!isFsCatStream && !isChannelStream) {
      try {
        route = this.matchRoute(method, pathname);
      } catch (cause) {
        const { status, payload } = errorToPayload(cause);
        response.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify(payload));
        return true;
      }
      if (!route) return false;
    }

    const acceptsNdjson = (request.headers.accept ?? "")
      .toLowerCase()
      .includes("application/x-ndjson");

    const controller = new AbortController();
    response.on("close", () => {
      if (!response.writableEnded && !controller.signal.aborted) {
        controller.abort(
          new HostError("Client disconnected.", 130, "CANCELLED", "daemon"),
        );
      }
    });

    let finishRequest!: () => void;
    const done = new Promise<void>((resolveDone) => {
      finishRequest = resolveDone;
    });
    this.activeRequests.set(controller, done);

    const MAX_NDJSON_DIAGNOSTIC_BUFFER_BYTES = 256 * 1024;
    let body: Record<string, unknown> = {};
    let ndjsonStarted = false;
    const writeNdjson = (frame: DaemonNdjsonFrame) => {
      if (response.writableEnded || response.destroyed) return;
      if (
        frame.type === "diagnostic" &&
        response.writableNeedDrain &&
        response.writableLength >= MAX_NDJSON_DIAGNOSTIC_BUFFER_BYTES
      ) {
        return;
      }
      if (!ndjsonStarted) {
        ndjsonStarted = true;
        response.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
      }
      response.write(`${JSON.stringify(frame)}\n`);
    };

    const emitDiagnostic = (text: string, progress?: boolean) => {
      if (acceptsNdjson) {
        writeNdjson({
          type: "diagnostic",
          text,
          ...(progress ? { progress: true } : {}),
        });
      }
    };

    try {
      if (method === "POST" || method === "PUT" || method === "PATCH") {
        body = await readJsonBody(request);
      }
      const swarmLabel =
        typeof body.swarm === "string" && body.swarm.trim()
          ? body.swarm.trim()
          : (route?.swarmParam ?? null);

      if (isChannelStream) {
        const runId = decodePathSegment(channelStreamMatch[1]!);
        const channelId = decodePathSegment(channelStreamMatch[2]!);
        await this.handleRunChannelStream(
          runId,
          channelId,
          response,
          controller.signal,
        );
        return true;
      }

      if (isFsCatStream) {
        await this.telemetry.runWithContext(
          {
            source: "cli",
            operation: "POST /v1/swarms/fs/cat",
            swarm: swarmLabel,
            requestId,
          },
          () =>
            this.handleSwarmFsCatStream(
              body,
              response,
              controller.signal,
              emitDiagnostic,
            ),
        );
        return true;
      }

      const data = await this.telemetry.runWithContext(
        {
          source: "cli",
          operation: `${method} ${route!.pattern}`,
          swarm: swarmLabel,
          requestId,
        },
        () =>
          route!.handler({
            method,
            pathname,
            searchParams: parsedUrl.searchParams,
            params: route!.params,
            body,
            signal: controller.signal,
            diagnostic: emitDiagnostic,
          }),
      );

      if (acceptsNdjson) {
        writeNdjson({ type: "result", data });
        response.end();
      } else if (!response.writableEnded) {
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify(data));
      }
    } catch (cause) {
      const { status, payload } = errorToPayload(cause);
      if (acceptsNdjson) {
        writeNdjson({ type: "error", ...payload });
        if (!response.writableEnded) response.end();
      } else if (!response.headersSent) {
        response.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify(payload));
      } else if (!response.writableEnded) {
        response.destroy(cause instanceof Error ? cause : undefined);
      }
    } finally {
      this.activeRequests.delete(controller);
      finishRequest();
    }

    return true;
  }

  private matchRoute(
    method: string,
    pathname: string,
  ): {
    pattern: string;
    params: Record<string, string>;
    swarmParam?: string;
    handler: (ctx: {
      method: string;
      pathname: string;
      searchParams: URLSearchParams;
      params: Record<string, string>;
      body: Record<string, unknown>;
      signal: AbortSignal;
      diagnostic: (text: string, progress?: boolean) => void;
    }) => unknown;
  } | null {
    // 1. /v1/store/* & /v1/bundles/*
    if (method === "POST" && pathname === "/v1/bundles/card-previews") {
      return {
        pattern: "/v1/bundles/card-previews",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.handleBundleCardPreviews(body, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/store/inspect") {
      return {
        pattern: "/v1/store/inspect",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.handleStoreInspect(body, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/store/import") {
      return {
        pattern: "/v1/store/import",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.handleStoreImport(body, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/store/export") {
      return {
        pattern: "/v1/store/export",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.handleStoreExport(body, signal, diagnostic),
      };
    }
    if (method === "GET" && pathname === "/v1/store/usage") {
      return {
        pattern: "/v1/store/usage",
        params: {},
        handler: async () => (await this.getStore()).usage(),
      };
    }
    if (method === "POST" && pathname === "/v1/store/gc") {
      return {
        pattern: "/v1/store/gc",
        params: {},
        handler: async () => {
          const store = await this.getStore();
          await recoverInactive(this.state, storeFactoryFor(store));
          const [storeGc, hubCacheGc] = await Promise.all([
            store.gc(),
            this.hubManager.gcCache().catch(() => ({
              removedBlocks: 0,
              reclaimedBytes: 0,
              retainedBlocks: 0,
              retainedBytes: 0,
            })),
          ]);
          return {
            removedBlocks: storeGc.removedBlocks + hubCacheGc.removedBlocks,
            reclaimedBytes: storeGc.reclaimedBytes + hubCacheGc.reclaimedBytes,
            hubCache: hubCacheGc,
          };
        },
      };
    }

    // 2. /v1/swarms/*
    if (method === "GET" && pathname === "/v1/swarms") {
      return {
        pattern: "/v1/swarms",
        params: {},
        handler: async () => {
          const hubSwarms = await this.hubManager.list();
          return {
            swarms: [
              {
                cid: LOCAL_SWARM_URL,
                url: LOCAL_SWARM_URL,
                alias: LOCAL_SWARM_ALIAS,
                local: true,
                kind: "local" as const,
              },
              ...this.state.swarms().map((entry) => ({
                ...entry,
                url: entry.cid,
                kind: entry.local ? ("local" as const) : ("legacy" as const),
              })),
              ...hubSwarms.map((entry) => ({
                cid: entry.url,
                url: entry.url,
                alias: entry.alias,
                local: false,
                hub: true as const,
                kind: "hub" as const,
                owner: entry.owner,
                ...(entry.swarmId !== undefined
                  ? { swarmId: entry.swarmId }
                  : {}),
                knownAuthorityEpoch: entry.knownAuthorityEpoch,
                ...(entry.lastSeq !== undefined
                  ? { lastSeq: entry.lastSeq }
                  : {}),
                ...(entry.lastHeadCid !== undefined
                  ? { lastHeadCid: entry.lastHeadCid }
                  : {}),
              })),
            ],
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/hub/join") {
      return {
        pattern: "/v1/swarms/hub/join",
        params: {},
        handler: async ({ body }) => {
          const url = requireString(body, "url");
          const owner = requireString(body, "owner");
          const name = optionalString(body, "name");
          const note = optionalString(body, "note");
          const joinCode = optionalString(body, "joinCode");
          this.rememberRuntimeSecret(joinCode);
          const alias = optionalString(body, "alias");
          const swarmId = optionalString(body, "swarmId");
          const result = await this.hubManager.join({
            url,
            owner,
            ...(name !== undefined ? { name } : {}),
            ...(note !== undefined ? { note } : {}),
            ...(joinCode !== undefined ? { joinCode } : {}),
            ...(alias !== undefined ? { alias } : {}),
            ...(swarmId !== undefined ? { swarmId } : {}),
          });
          this.onSwarmChange?.(result.url);
          return result;
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/hub/connect") {
      return {
        pattern: "/v1/swarms/hub/connect",
        params: {},
        handler: async ({ body, signal }) => {
          const url = requireString(body, "url");
          const owner = requireString(body, "owner");
          const alias = optionalString(body, "alias");
          const swarmId = optionalString(body, "swarmId");
          const result = await this.hubManager.connect({
            url,
            owner,
            ...(alias !== undefined ? { alias } : {}),
            ...(swarmId !== undefined ? { swarmId } : {}),
            signal,
          });
          this.onSwarmChange?.(result.url);
          return result;
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/hub/profile") {
      return {
        pattern: "/v1/swarms/hub/profile",
        params: {},
        handler: async ({ body }) => {
          const swarm = requireSwarmParam(body);
          const name =
            optionalString(body, "name") ?? optionalString(body, "displayName");
          const description =
            optionalString(body, "description") ?? optionalString(body, "bio");
          if (!name) {
            syntax("Hub Swarm profile update requires name (or displayName).");
          }
          return this.hubManager.updateProfile(swarm, {
            name,
            ...(description !== undefined ? { description } : {}),
          });
        },
      };
    }
    if (method === "GET" && pathname === "/v1/swarms/identity") {
      return {
        pattern: "/v1/swarms/identity",
        params: {},
        handler: ({ diagnostic }) =>
          this.withSwarmContext((ctx) => accountProfile(ctx), diagnostic, {
            includeSecrets: false,
          }),
      };
    }
    if (
      method === "GET" &&
      pathname.startsWith("/v1/swarms/") &&
      pathname.endsWith("/meta")
    ) {
      const encodedRef = pathname.slice(
        "/v1/swarms/".length,
        pathname.length - "/meta".length,
      );
      if (!encodedRef || encodedRef.includes("/")) return null;
      const ref = decodePathSegment(encodedRef);
      if (!ref) return null;
      return {
        pattern: "/v1/swarms/:ref/meta",
        params: { ref },
        swarmParam: ref,
        handler: async ({ diagnostic, searchParams, signal }) => {
          const refresh = searchParams.get("refresh") === "true";
          const target = await this.resolveTargetSwarm(ref);
          if (target.kind === "hub") {
            return this.hubManager.meta(target.entry.alias, {
              refresh,
              signal,
            });
          }
          const url = target.url;
          return this.withSwarmContext(
            async (ctx) => {
              const header = await swarmHeader(ctx, url, refresh);
              const meta = await swarmMeta(ctx, header);
              return {
                swarm: url,
                headCid: header.head.root,
                stateCid: header.stateCid,
                meta,
              };
            },
            diagnostic,
            { forceRefresh: refresh },
          );
        },
      };
    }
    if (method === "POST" && pathname === "/v1/daemon/shutdown") {
      return {
        pattern: "/v1/daemon/shutdown",
        params: {},
        handler: async ({ body }) => {
          const force = optionalBoolean(body, "force") ?? false;
          const res = await this.requestShutdown({ force });
          if (!res.accepted) {
            const allBlocking = [
              ...res.rejectedSessions,
              ...res.timedOutSessions,
            ];
            const summary = allBlocking
              .map(
                (item) =>
                  `${item.sessionId} (${item.appCode ?? item.outcome}: ${item.appReason ?? "no reason"})`,
              )
              .join("; ");
            throw new SessionRegistryError(
              "DAEMON_SHUTDOWN_REJECTED",
              `Daemon shutdown deferred because ${String(allBlocking.length)} session(s) rejected or timed out graceful shutdown: ${summary}. Resolve them or run "ipab daemon stop --force".`,
              {
                rejectedSessions: res.rejectedSessions,
                timedOutSessions: res.timedOutSessions,
              },
            );
          }
          return { ok: true };
        },
      };
    }
    if (method === "GET" && pathname === "/v1/daemon/status") {
      return {
        pattern: "/v1/daemon/status",
        params: {},
        handler: async ({ signal }) => {
          const allSessions = this.sessionRegistry.snapshotSessions({
            includeFinished: true,
          });
          const activeSessions = allSessions.filter(
            (s) => !isSessionTerminal(s.status),
          ).length;
          const startedAtMs = Date.parse(this.startedAt);
          const pressure = await this.sessionRegistry.getPressureSnapshot({
            sampleMemory: false,
            signal,
          });
          return {
            running: true,
            pid: process.pid,
            port: this.daemonPort ?? 0,
            stateDir: this.stateDir,
            startedAt: this.startedAt,
            uptimeMs: Number.isFinite(startedAtMs)
              ? Math.max(0, Date.now() - startedAtMs)
              : 0,
            activeSessions,
            totalSessions: allSessions.length,
            swarmsCount: this.state.allSwarms().length,
            maxSessions: pressure.maxSessions,
            activeSlots: pressure.activeSlots,
            normalActiveSlots: pressure.normalActiveSlots,
            managementSlotInUse: pressure.consoleReservedActive,
            consoleReservedActive: pressure.consoleReservedActive,
            tierCounts: pressure.tierCounts,
            memoryPressure: pressure.memoryPressure,
            recentReclaimsCount: pressure.recentReclaims.length,
            recentReclaims: pressure.recentReclaims,
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/remove") {
      return {
        pattern: "/v1/swarms/remove",
        params: {},
        handler: async ({ body }) => {
          const swarm = requireSwarmParam(body);
          const hubEntry = await this.hubManager.resolve(swarm);
          if (hubEntry) {
            const removed = await this.hubManager.remove(hubEntry.alias);
            const currentDefault = this.state.config({
              includeSecrets: false,
            })["swarm.default"];
            if (currentDefault === hubEntry.url) {
              this.state.resetConfig("swarm.default");
            }
            this.onSwarmChange?.();
            return {
              removed: removed?.removed ?? hubEntry.alias,
              hub: true,
              savedCurrent:
                this.state.config({ includeSecrets: false })["swarm.default"] ??
                null,
            };
          }
          const removed = this.state.removeSwarm(swarm);
          this.onSwarmChange?.();
          return {
            removed,
            savedCurrent:
              this.state.config({ includeSecrets: false })["swarm.default"] ??
              null,
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/fs/ls") {
      return {
        pattern: "/v1/swarms/fs/ls",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.handleSwarmFsLs(body, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/fs/stat") {
      return {
        pattern: "/v1/swarms/fs/stat",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.handleSwarmFsStat(body, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/fs/set") {
      return {
        pattern: "/v1/swarms/fs/set",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.handleSwarmFsSet(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/fs/rm") {
      return {
        pattern: "/v1/swarms/fs/rm",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.handleSwarmFsRm(body, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/search") {
      return {
        pattern: "/v1/swarms/search",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.handleSwarmSearch(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/members") {
      return {
        pattern: "/v1/swarms/members",
        params: {},
        handler: async ({ body, diagnostic, signal }) => {
          const swarm = requireSwarmParam(body);
          const target = await this.resolveTargetSwarm(swarm);
          if (target.kind === "hub") {
            return this.hubManager.members(target.entry.alias, { signal });
          }
          const url = target.url;
          const refresh = optionalBoolean(body, "refresh");
          const ctx = await this.createSwarmContext(diagnostic, {
            forceRefresh: refresh,
            includeSecrets: false,
          });
          try {
            return await swarmMembers(ctx, url, refresh ?? false);
          } finally {
            await this.finishSwarmContext(ctx);
          }
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/status") {
      return {
        pattern: "/v1/swarms/status",
        params: {},
        handler: async ({ body, diagnostic, signal }) => {
          const swarm = requireSwarmParam(body);
          const target = await this.resolveTargetSwarm(swarm);
          const refresh = optionalBoolean(body, "refresh");
          if (target.kind === "hub") {
            return this.hubManager.status(target.entry.alias, {
              ...(refresh !== undefined ? { refresh } : {}),
              signal,
            });
          }
          const url = target.url;
          const ctx = await this.createSwarmContext(diagnostic, {
            forceRefresh: refresh,
            includeSecrets: false,
          });
          try {
            const status = await inspectSwarmStatus(ctx, url, refresh ?? false);
            let meta: unknown = null;
            try {
              const header = await swarmHeader(ctx, url, false);
              meta = await swarmMeta(ctx, header);
            } catch {
              meta = null;
            }
            return { ...status, meta };
          } finally {
            await this.finishSwarmContext(ctx);
          }
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/sync") {
      return {
        pattern: "/v1/swarms/sync",
        params: {},
        handler: async ({ body, diagnostic, signal }) => {
          const swarm = requireSwarmParam(body);
          const target = await this.resolveTargetSwarm(swarm);
          if (target.kind === "hub") {
            return this.hubManager.sync(target.entry.alias, { signal });
          }
          const url = target.url;
          const ctx = await this.createSwarmContext(diagnostic, {
            forceRefresh: true,
            includeSecrets: false,
          });
          try {
            let previousHeadCid: string | null = null;
            try {
              const before = await swarmHeader(ctx, url, false);
              previousHeadCid = before.head.root;
            } catch {
              // Ignore if not cached yet.
            }
            const after = await swarmHeader(ctx, url, true);
            const headCid = after.head.root;
            return {
              swarm: url,
              previousHeadCid,
              headCid,
              updated: previousHeadCid !== headCid,
            };
          } finally {
            await this.finishSwarmContext(ctx);
          }
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/apps/list") {
      return {
        pattern: "/v1/swarms/apps/list",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.handleSwarmAppsList(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/apps/inspect") {
      return {
        pattern: "/v1/swarms/apps/inspect",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.handleSwarmAppsInspect(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/apps/set") {
      return {
        pattern: "/v1/swarms/apps/set",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.handleSwarmAppsSet(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/apps/rm") {
      return {
        pattern: "/v1/swarms/apps/rm",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.handleSwarmAppsRm(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/bindings/list") {
      return {
        pattern: "/v1/swarms/bindings/list",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.handleSwarmBindingsList(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/bindings/inspect") {
      return {
        pattern: "/v1/swarms/bindings/inspect",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.handleSwarmBindingsInspect(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/bindings/resolve") {
      return {
        pattern: "/v1/swarms/bindings/resolve",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.handleBindingResolve(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/update") {
      return {
        pattern: "/v1/swarms/update",
        params: {},
        handler: async ({ body, signal }) => {
          const swarm = optionalString(body, "swarm");
          if (swarm) {
            const hubEntry = await this.hubManager.resolve(swarm);
            if (hubEntry) {
              return this.hubManager.sync(hubEntry.alias, { signal });
            }
          }
          throw retiredLegacySwarmError("swarm update");
        },
      };
    }
    if (method === "POST" && pathname === "/v1/publish") {
      return {
        pattern: "/v1/publish",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.handleSwarmFsSet(
            { ...body, kind: "publish" },
            diagnostic,
            signal,
          ),
      };
    }
    if (method === "POST" && pathname === "/v1/get") {
      return {
        pattern: "/v1/get",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.handleStoreExport({ ...body, mode: "get" }, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname.startsWith("/v1/swarms/governance/")) {
      const action = decodePathSegment(
        pathname.slice("/v1/swarms/governance/".length),
      );
      if (!action || action.includes("/")) return null;
      return {
        pattern: "/v1/swarms/governance/:action",
        params: { action },
        handler: ({ body, diagnostic }) =>
          this.handleSwarmGovernance(action, body, diagnostic),
      };
    }

    // 3. /v1/runs/*
    if (method === "POST" && pathname === "/v1/runs/prepare") {
      return {
        pattern: "/v1/runs/prepare",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.handleRunPrepare(body, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/runs/list") {
      return {
        pattern: "/v1/runs/list",
        params: {},
        handler: ({ body }) => this.handleRunsList(body),
      };
    }
    if (method === "POST" && pathname === "/v1/runs/remove") {
      return {
        pattern: "/v1/runs/remove",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.handleRunsRemove(body, diagnostic),
      };
    }
    if (pathname.startsWith("/v1/runs/")) {
      const rest = pathname.slice("/v1/runs/".length);
      const parts = rest.split("/");
      if (parts.length === 1 && method === "GET") {
        const runId = decodePathSegment(parts[0]!);
        return {
          pattern: "/v1/runs/:runId",
          params: { runId },
          handler: async () => {
            const resolved = this.state.resolveRunId(runId);
            const record = this.state.run(resolved);
            if (!record.log) return record;
            const logs = await logFiles(this.state.directory, record.id);
            return { ...record, logs };
          },
        };
      }
      if (parts.length === 2 && method === "POST") {
        const runId = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (sub === "ipc") {
          return {
            pattern: "/v1/runs/:runId/ipc",
            params: { runId },
            handler: ({ body, signal }) =>
              this.handleRunIpc(runId, body, signal),
          };
        }
        if (sub === "finish") {
          return {
            pattern: "/v1/runs/:runId/finish",
            params: { runId },
            handler: ({ body, diagnostic }) =>
              this.handleRunFinish(runId, body, diagnostic),
          };
        }
        if (sub === "cancel") {
          return {
            pattern: "/v1/runs/:runId/cancel",
            params: { runId },
            handler: ({ body, diagnostic }) =>
              this.handleRunCancel(runId, body, diagnostic),
          };
        }
      }
      if (parts.length === 3 && method === "POST" && parts[1] === "channels") {
        const runId = decodePathSegment(parts[0]!);
        const action = parts[2];
        if (action === "open") {
          return {
            pattern: "/v1/runs/:runId/channels/open",
            params: { runId },
            handler: ({ body }) => this.handleRunChannelOpen(runId, body),
          };
        }
      }
      if (parts.length === 4 && method === "POST" && parts[1] === "channels") {
        const runId = decodePathSegment(parts[0]!);
        const channelId = decodePathSegment(parts[2]!);
        const action = parts[3];
        if (action === "message") {
          return {
            pattern: "/v1/runs/:runId/channels/:channelId/message",
            params: { runId, channelId },
            handler: ({ body }) =>
              this.handleRunChannelMessage(runId, channelId, body),
          };
        }
        if (action === "close") {
          return {
            pattern: "/v1/runs/:runId/channels/:channelId/close",
            params: { runId, channelId },
            handler: ({ body }) =>
              this.handleRunChannelClose(runId, channelId, body),
          };
        }
      }
    }

    // 4. /v1/host/*
    if (method === "GET" && pathname === "/v1/host/config") {
      return {
        pattern: "/v1/host/config",
        params: {},
        handler: async ({ searchParams }) => {
          const keyParam = searchParams.get("key");
          const includeSecrets = searchParams.get("includeSecrets") !== "false";
          const saved = this.state.config({ includeSecrets });
          const hubSwarms = await this.hubManager.list();
          const resolveAnySwarm = (reference: string) => {
            const hub = hubSwarms.find(
              (entry) =>
                entry.alias === reference ||
                entry.url === reference ||
                entry.swarmId === reference,
            );
            if (hub) return hub.url;
            return this.state.resolveSwarm(reference);
          };
          const items = effectiveConfig(
            saved,
            { json: false, stateDir: this.stateDir },
            this.env,
            resolveAnySwarm,
          ).map(visibleConfig);
          if (keyParam) {
            const key =
              keyParam === "state-dir" ? "state-dir" : configKey(keyParam);
            const item = items.find((entry) => entry.key === key)!;
            return item;
          }
          return {
            items,
            saved: this.state.config({ includeSecrets: false }),
            stateDir: this.state.directory,
          };
        },
      };
    }
    if (pathname.startsWith("/v1/host/config/")) {
      const rawKey = decodePathSegment(
        pathname.slice("/v1/host/config/".length),
      );
      if (!rawKey) return null;
      if (method === "PUT") {
        return {
          pattern: "/v1/host/config/:key",
          params: { key: rawKey },
          handler: async ({ body }) => {
            const key = configKey(rawKey);
            const rawValue = body.value;
            if (
              rawValue !== null &&
              typeof rawValue !== "string" &&
              typeof rawValue !== "boolean" &&
              typeof rawValue !== "number"
            ) {
              syntax(
                "Config value must be a string, boolean, number, or null.",
              );
            }
            const normalized =
              key === "swarm.default" &&
              typeof rawValue === "string" &&
              rawValue !== "default"
                ? (await this.resolveTargetSwarm(rawValue)).url
                : rawValue;
            const fromString =
              optionalBoolean(body, "fromString") ??
              typeof normalized === "string";
            const parsed = parseValue(key, normalized, fromString);
            this.state.setConfig(key, parsed);
            if (key === "swarm.default") {
              await this.hubManager.clearLegacyDefaultAlias();
            }
            const updated = this.effectiveItems().find(
              (entry) => entry.key === key,
            )!;
            const savedVisible = visibleConfig({
              key,
              value: parsed,
              source: "user",
            });
            return {
              ...savedVisible,
              effectiveSource: updated.source,
              effectiveValue: visibleConfig(updated).value,
            };
          },
        };
      }
      if (method === "DELETE") {
        return {
          pattern: "/v1/host/config/:key",
          params: { key: rawKey },
          handler: () => {
            const key = configKey(rawKey);
            this.state.resetConfig(key);
            const updated = this.effectiveItems().find(
              (entry) => entry.key === key,
            )!;
            return visibleConfig(updated);
          },
        };
      }
    }
    if (method === "POST" && pathname === "/v1/host/skills/sync") {
      return {
        pattern: "/v1/host/skills/sync",
        params: {},
        handler: async ({ body, diagnostic }) => {
          const swarm = requireSwarmParam(body);
          const url = this.state.resolveSwarm(swarm);
          const refresh = optionalBoolean(body, "refresh");
          const ctx = await this.createSwarmContext(diagnostic, {
            forceRefresh: refresh,
          });
          try {
            if (body.daemonSync === true) {
              return await syncDaemonSkills(ctx, url);
            }
            const names = optionalStringArray(body, "names") ?? [];
            const agents = optionalStringArray(body, "agents") ?? [];
            const overrideExisting =
              optionalBoolean(body, "overrideExisting") ?? false;
            const dryRun = optionalBoolean(body, "dryRun") ?? false;
            const yes = optionalBoolean(body, "yes") ?? false;
            const quietPreview = optionalBoolean(body, "quietPreview") ?? false;
            return await manageSkills(ctx, url, {
              sync: true,
              names,
              agents,
              overrideExisting,
              dryRun,
              yes,
              tty: false,
              confirm: () => Promise.resolve(false),
              preview: (text) => {
                if (!quietPreview) diagnostic(text);
              },
            });
          } finally {
            await this.finishSwarmContext(ctx);
          }
        },
      };
    }

    // 5. /v1/sessions/*
    if (method === "GET" && pathname === "/v1/sessions") {
      return {
        pattern: "/v1/sessions",
        params: {},
        handler: ({ searchParams }) => {
          const all = searchParams.get("all") === "true";
          const includeArchived =
            searchParams.get("includeArchived") === "true" || all;
          const includeCrashed = searchParams.get("includeCrashed") !== "false";
          const status = searchParams.get("status");
          if (status !== null && !isSessionStatus(status))
            syntax(`Invalid Session status "${status}".`);
          const app = searchParams.get("app") ?? undefined;
          const since = searchParams.get("since") ?? undefined;
          const until = searchParams.get("until") ?? undefined;
          const before = searchParams.get("before") ?? undefined;
          const limitParam = searchParams.get("limit");
          let limit: number | undefined;
          if (limitParam !== null) {
            const parsedLimit = Number(limitParam);
            if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
              syntax('Query parameter "limit" must be a positive integer.');
            }
            limit = parsedLimit;
          }
          return this.listUnifiedSessions({
            all,
            includeArchived,
            includeCrashed,
            ...(isSessionStatus(status) ? { status } : {}),
            ...(app !== undefined ? { app } : {}),
            ...(since !== undefined ? { since } : {}),
            ...(until !== undefined ? { until } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(before !== undefined ? { before } : {}),
          });
        },
      };
    }
    if (method === "POST" && pathname === "/v1/sessions/rm") {
      return {
        pattern: "/v1/sessions/rm",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.handleSessionsRemove(body, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/sessions/open") {
      return {
        pattern: "/v1/sessions/open",
        params: {},
        handler: async ({ body }) => {
          const target = requireString(body, "target");
          const swarm = optionalString(body, "swarm");
          const swarmExplicit =
            optionalBoolean(body, "swarmExplicit") ?? swarm !== undefined;
          const app = optionalString(body, "app");
          const appLocalFallbackPath = optionalString(
            body,
            "appLocalFallbackPath",
          );
          const openBrowser = optionalBoolean(body, "openBrowser");
          const refresh = optionalBoolean(body, "refresh");
          const newSession = optionalBoolean(body, "newSession");
          const raw = optionalBoolean(body, "raw");
          const log = optionalBoolean(body, "log");
          // Daemon is Swarm-neutral: if target is a Swarm path without an embedded swarm,
          // require explicit `swarm` unless target is a CID, builtin, or local file/dir.
          if (!swarm) {
            const named = parseNameReference(target);
            if (named && !named.swarm) {
              syntax(
                "Explicit swarm parameter is required when opening an ipab:/// path without an embedded swarm.",
              );
            }
            if (
              !named &&
              !isBuiltinReference(target) &&
              !target.startsWith("ipfs://") &&
              !tryParseCid(target)
            ) {
              let isLocalBundle = false;
              try {
                isLocalBundle = Boolean(await resolveLocalBundleInput(target));
              } catch (cause) {
                const looksExplicitLocalPath =
                  target.startsWith(".") ||
                  target.startsWith("/") ||
                  target.startsWith("\\") ||
                  /^[A-Za-z]:[\\/]/.test(target);
                if (
                  looksExplicitLocalPath ||
                  !(cause instanceof HostError) ||
                  !cause.message.includes("does not exist")
                ) {
                  throw cause;
                }
              }
              if (!isLocalBundle) {
                syntax(
                  "Explicit swarm parameter is required when opening a Swarm path without an embedded swarm.",
                );
              }
            }
          }
          const opened = await this.sessionRegistry.openSession({
            target,
            ...(swarm !== undefined ? { swarm } : {}),
            swarmExplicit,
            ...(app !== undefined ? { app } : {}),
            ...(appLocalFallbackPath !== undefined
              ? { appLocalFallbackPath }
              : {}),
            ...(openBrowser !== undefined ? { openBrowser } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
            ...(newSession !== undefined ? { newSession } : {}),
            ...(raw !== undefined ? { raw } : {}),
            ...(log !== undefined ? { log } : {}),
          });
          return {
            ...opened,
            browserHostPath: this.sessionRegistry.getSessionBrowserHostPath(
              opened.session.sessionId,
            ),
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/sessions/exec") {
      return {
        pattern: "/v1/sessions/exec",
        params: {},
        handler: async ({ body }) => {
          const app = requireString(body, "app");
          const appLocalFallbackPath = optionalString(
            body,
            "appLocalFallbackPath",
          );
          const swarm = optionalString(body, "swarm");
          const swarmExplicit =
            optionalBoolean(body, "swarmExplicit") ?? swarm !== undefined;
          const openBrowser = optionalBoolean(body, "openBrowser");
          const refresh = optionalBoolean(body, "refresh");
          const log = optionalBoolean(body, "log");
          const argv = Array.isArray(body.argv)
            ? body.argv.map((item) => String(item))
            : undefined;
          const opened = await this.sessionRegistry.execSession({
            app,
            ...(appLocalFallbackPath !== undefined
              ? { appLocalFallbackPath }
              : {}),
            ...(argv !== undefined ? { argv } : {}),
            ...(swarm !== undefined ? { swarm } : {}),
            swarmExplicit,
            ...(openBrowser !== undefined ? { openBrowser } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
            ...(log !== undefined ? { log } : {}),
          });
          return {
            ...opened,
            browserHostPath: this.sessionRegistry.getSessionBrowserHostPath(
              opened.session.sessionId,
            ),
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/sessions/register") {
      return {
        pattern: "/v1/sessions/register",
        params: {},
        handler: ({ body }) => {
          const modeRaw = requireString(body, "mode");
          if (modeRaw !== "open" && modeRaw !== "exec") {
            syntax('Field "mode" must be "open" or "exec".');
          }
          const mode: SessionMode = modeRaw;
          const sessionId = optionalString(body, "sessionId");
          const runId = optionalString(body, "runId");
          const mcpUrl = optionalString(body, "mcpUrl");
          const webUrl = optionalString(body, "webUrl");
          const target = optionalString(body, "target");
          const bundleCid = optionalString(body, "bundleCid");
          const appCid = optionalString(body, "appCid");
          const pid = optionalNumber(body, "pid");
          const readOnly = optionalBoolean(body, "readOnly");
          const revision = optionalNumber(body, "revision");
          const capabilities = Array.isArray(body.capabilities)
            ? body.capabilities.filter(
                (item): item is string => typeof item === "string",
              )
            : undefined;
          const active = runId ? this.activeRuns.get(runId) : undefined;
          if (
            active &&
            (active.managed ||
              active.finished ||
              active.record.origin !== mode ||
              (appCid && appCid !== active.record.appCid))
          ) {
            throw new HostError(
              "Invalid CLI session registration.",
              1,
              "SESSION_ID_CONFLICT",
              "execution",
            );
          }
          return this.sessionRegistry.registerCliSession({
            mode,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(runId !== undefined ? { runId } : {}),
            ...(mcpUrl !== undefined ? { mcpUrl } : {}),
            ...(webUrl !== undefined ? { webUrl } : {}),
            ...(target !== undefined ? { target } : {}),
            ...(bundleCid !== undefined ? { bundleCid } : {}),
            ...(appCid !== undefined ? { appCid } : {}),
            ...(pid !== undefined ? { pid } : {}),
            ...(readOnly !== undefined ? { readOnly } : {}),
            ...(revision !== undefined ? { revision } : {}),
            ...(capabilities !== undefined ? { capabilities } : {}),
            ...(active
              ? {
                  appCid: active.record.appCid,
                  bundleCid: active.inputCid,
                  target: active.inputCid,
                }
              : {}),
          });
        },
      };
    }
    if (method === "GET" && pathname === "/v1/sessions/pressure") {
      return {
        pattern: "/v1/sessions/pressure",
        params: {},
        handler: async ({ searchParams, signal }) => {
          const refreshMemory =
            searchParams.get("refresh") === "true" ||
            searchParams.get("bypassCache") === "true";
          const snapshot = await this.sessionRegistry.getPressureSnapshot({
            refreshMemory,
            signal,
          });
          return {
            ...snapshot,
            managementSlotInUse: snapshot.consoleReservedActive,
            memory: snapshot.memoryPressure,
            candidates: {
              quota: snapshot.quotaCandidates,
              memory: snapshot.memoryCandidates,
            },
          };
        },
      };
    }
    if (pathname.startsWith("/v1/sessions/")) {
      const rest = pathname.slice("/v1/sessions/".length);
      const parts = rest.split("/");
      if (parts.length === 1 && method === "GET") {
        const id = decodePathSegment(parts[0]!);
        if (!id) return null;
        return {
          pattern: "/v1/sessions/:id",
          params: { id },
          handler: () => this.inspectUnifiedSession(id),
        };
      }
      if (parts.length === 2 && method === "GET") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (!id) return null;
        if (sub === "note") {
          return {
            pattern: "/v1/sessions/:id/note",
            params: { id },
            handler: () => this.getSessionNote(id),
          };
        }
        if (sub === "ui-url") {
          return {
            pattern: "/v1/sessions/:id/ui-url",
            params: { id },
            handler: () => {
              const snapshot =
                this.sessionRegistry.getSessionBrowserSnapshot(id);
              if (!snapshot) {
                throw new HostError(
                  `Session "${id}" not found.`,
                  1,
                  "SESSION_NOT_FOUND",
                  "daemon",
                );
              }
              return {
                sessionId: snapshot.sessionId,
                path: this.sessionRegistry.getSessionBrowserHostPath(
                  snapshot.sessionId,
                ),
              };
            },
          };
        }
        if (sub === "wait") {
          return {
            pattern: "/v1/sessions/:id/wait",
            params: { id },
            handler: ({ signal }) =>
              this.sessionRegistry.waitForSessionExit(id, signal),
          };
        }
      }
      if (parts.length === 2 && method === "PUT") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (!id) return null;
        if (sub === "note") {
          return {
            pattern: "/v1/sessions/:id/note",
            params: { id },
            handler: ({ body }) =>
              this.setSessionNote(id, body.note, body.expectedNoteVersion),
          };
        }
        if (sub === "retention") {
          return {
            pattern: "/v1/sessions/:id/retention",
            params: { id },
            handler: ({ body }) => {
              const reason = requireString(body, "reason");
              let ttlSeconds: number | undefined;
              if (body.ttlSeconds !== undefined) {
                if (
                  typeof body.ttlSeconds !== "number" ||
                  !Number.isFinite(body.ttlSeconds)
                ) {
                  syntax('Field "ttlSeconds" must be a finite number.');
                }
                ttlSeconds = body.ttlSeconds;
              }
              return this.sessionRegistry.setSessionRetention(id, {
                reason,
                ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
                owner: "operator",
              });
            },
          };
        }
      }
      if (parts.length === 2 && method === "DELETE") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (!id) return null;
        if (sub === "retention") {
          return {
            pattern: "/v1/sessions/:id/retention",
            params: { id },
            handler: () =>
              this.sessionRegistry.releaseSessionRetention(id, {
                owner: "operator",
              }),
          };
        }
      }
      if (parts.length === 3 && method === "GET") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        const leaf = parts[2];
        if (!id) return null;
        if (sub === "note" && leaf === "history") {
          return {
            pattern: "/v1/sessions/:id/note/history",
            params: { id },
            handler: ({ searchParams }) => {
              const parseIntQuery = (key: string): number | undefined => {
                const raw = searchParams.get(key);
                if (raw === null) return undefined;
                return raw.trim() === "" ? Number.NaN : Number(raw);
              };
              const orderRaw = searchParams.get("order");
              const limit = parseIntQuery("limit");
              const beforeSeq = parseIntQuery("beforeSeq");
              const afterSeq = parseIntQuery("afterSeq");
              return this.getSessionNoteHistory(id, {
                ...(orderRaw !== null
                  ? { order: orderRaw as SessionNoteHistoryOrder }
                  : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(beforeSeq !== undefined ? { beforeSeq } : {}),
                ...(afterSeq !== undefined ? { afterSeq } : {}),
              });
            },
          };
        }
      }
      if (parts.length === 2 && method === "POST") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (!id) return null;
        if (sub === "heartbeat") {
          return {
            pattern: "/v1/sessions/:id/heartbeat",
            params: { id },
            handler: ({ body }) => {
              const revision = optionalNumber(body, "revision");
              const webUrl = optionalString(body, "webUrl");
              const mcpUrl = optionalString(body, "mcpUrl");
              let checkpoint:
                | { readonly bundleCid: string; readonly revision: number }
                | undefined;
              if (
                body.checkpoint &&
                typeof body.checkpoint === "object" &&
                !Array.isArray(body.checkpoint)
              ) {
                const cp = body.checkpoint as Record<string, unknown>;
                if (
                  typeof cp.bundleCid === "string" &&
                  typeof cp.revision === "number"
                ) {
                  checkpoint = {
                    bundleCid: cp.bundleCid,
                    revision: cp.revision,
                  };
                }
              }
              let shutdownAck:
                | {
                    readonly requestId: string;
                    readonly decision: "accepted" | "rejected" | "unhandled";
                    readonly reason?: string;
                    readonly code?: string;
                  }
                | undefined;
              if (
                body.shutdownAck &&
                typeof body.shutdownAck === "object" &&
                !Array.isArray(body.shutdownAck)
              ) {
                const ack = body.shutdownAck as Record<string, unknown>;
                if (
                  typeof ack.requestId === "string" &&
                  ack.requestId.length > 0 &&
                  (ack.decision === "accepted" ||
                    ack.decision === "rejected" ||
                    ack.decision === "unhandled")
                ) {
                  shutdownAck = {
                    requestId: ack.requestId,
                    decision: ack.decision,
                    ...(typeof ack.reason === "string"
                      ? { reason: ack.reason }
                      : {}),
                    ...(typeof ack.code === "string" ? { code: ack.code } : {}),
                  };
                }
              }
              return this.sessionRegistry.heartbeatCliSession(id, {
                ...(revision !== undefined ? { revision } : {}),
                ...(webUrl !== undefined ? { webUrl } : {}),
                ...(mcpUrl !== undefined ? { mcpUrl } : {}),
                ...(checkpoint ? { checkpoint } : {}),
                ...(shutdownAck ? { shutdownAck } : {}),
              });
            },
          };
        }
        if (sub === "unregister") {
          return {
            pattern: "/v1/sessions/:id/unregister",
            params: { id },
            handler: ({ body }) => {
              const saved = optionalBoolean(body, "saved");
              const outputCid =
                body.outputCid === null
                  ? null
                  : optionalString(body, "outputCid");
              const crashed = optionalBoolean(body, "crashed");
              const errorText = optionalString(body, "error");
              const exitCode =
                body.exitCode === null
                  ? null
                  : optionalNumber(body, "exitCode");
              const signal =
                body.signal === null ? null : optionalString(body, "signal");
              const cancelled = optionalBoolean(body, "cancelled");
              return this.sessionRegistry.unregisterCliSession(id, {
                ...(saved !== undefined ? { saved } : {}),
                ...(outputCid !== undefined ? { outputCid } : {}),
                ...(crashed !== undefined ? { crashed } : {}),
                ...(errorText !== undefined ? { error: errorText } : {}),
                ...(exitCode !== undefined ? { exitCode } : {}),
                ...(signal !== undefined ? { signal } : {}),
                ...(cancelled !== undefined ? { cancelled } : {}),
              });
            },
          };
        }
        if (sub === "close") {
          return {
            pattern: "/v1/sessions/:id/close",
            params: { id },
            handler: async ({ body }) => {
              const save = optionalBoolean(body, "save");
              if (save === true) {
                throw new SessionRegistryError(
                  "VALIDATION_ERROR",
                  'The "save: true" close option is no longer supported; call the application\'s own save tool before closing, or omit "save" for graceful shutdown negotiation.',
                  { sessionId: id },
                  2,
                );
              }
              const publishTarget = optionalString(body, "publishTarget");
              const res = await this.sessionRegistry.requestGracefulShutdown(
                id,
                {
                  reason: "user_close",
                  ...(publishTarget !== undefined ? { publishTarget } : {}),
                },
              );
              const neg = res.negotiation;
              if (neg.outcome === "rejected") {
                throw new SessionRegistryError(
                  "SESSION_CLOSE_REJECTED",
                  neg.appReason ??
                    `Session "${id}" rejected graceful shutdown.`,
                  {
                    sessionId: id,
                    status: res.status,
                    outcome: neg.outcome,
                    negotiation: neg,
                    canForceKill: true,
                  },
                );
              }
              if (neg.outcome === "timed_out") {
                throw new SessionRegistryError(
                  "SESSION_CLOSE_TIMEOUT",
                  neg.appReason ??
                    `Session "${id}" timed out during graceful shutdown (${neg.timeoutPhase ?? "unknown"}); host did not force kill. Retry or run "ipab session kill ${id}".`,
                  {
                    sessionId: id,
                    status: res.status,
                    outcome: neg.outcome,
                    negotiation: neg,
                    canForceKill: true,
                  },
                );
              }
              if (neg.outcome === "exited_abnormally") {
                throw new SessionRegistryError(
                  "SESSION_EXITED_ABNORMALLY",
                  `Session "${id}" exited abnormally during shutdown (code=${String(neg.exitCode)}, signal=${String(neg.signal)}).`,
                  {
                    sessionId: id,
                    status: res.status,
                    outcome: neg.outcome,
                    negotiation: neg,
                  },
                );
              }
              return res;
            },
          };
        }
        if (sub === "kill") {
          return {
            pattern: "/v1/sessions/:id/kill",
            params: { id },
            handler: () => this.sessionRegistry.killSession(id),
          };
        }
        if (sub === "view") {
          return {
            pattern: "/v1/sessions/:id/view",
            params: { id },
            handler: async ({ body }) => {
              const viewUri = optionalString(body, "viewUri");
              const viewed = await this.sessionRegistry.viewSession(
                id,
                viewUri,
              );
              const inspected = await this.sessionRegistry.inspectSession(id);
              return {
                ...viewed,
                browserHostPath:
                  this.sessionRegistry.getSessionBrowserHostPath(id),
                views: inspected.views,
              };
            },
          };
        }
        if (sub === "call") {
          return {
            pattern: "/v1/sessions/:id/call",
            params: { id },
            handler: async ({ body }) => {
              const tool = requireString(body, "tool");
              let args: Record<string, unknown> = {};
              if (body.arguments !== undefined) {
                if (
                  typeof body.arguments !== "object" ||
                  body.arguments === null ||
                  Array.isArray(body.arguments)
                ) {
                  syntax('Field "arguments" must be a JSON object.');
                }
                args = body.arguments as Record<string, unknown>;
              }
              const called = await this.sessionRegistry.callTool(
                id,
                tool,
                args,
                { caller: "model" },
              );
              const canonicalId =
                this.sessionRegistry.resolveSessionId(id) ?? id;
              return {
                sessionId: canonicalId,
                tool,
                isError: Boolean(called.result.isError),
                content: called.result.content,
                ...(called.result.structuredContent !== undefined
                  ? { structuredContent: called.result.structuredContent }
                  : {}),
              };
            },
          };
        }
      }
    }

    return null;
  }

  // ---- Store domain handlers ----

  private async resolveCidWithBuiltins(
    cid: CID,
    options?: { signal?: AbortSignal },
    store?: IpfsStore,
  ): Promise<Uint8Array> {
    options?.signal?.throwIfAborted();
    const builtin = this.builtins.blocks.get(cid.toV1().toString());
    if (builtin) return builtin.slice();
    const activeStore = store ?? (await this.getStore());
    return activeStore.block.get(cid.toString(), options);
  }

  private async resolveCardPreviewTargetCid(
    target: string,
    swarm: string | undefined,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<{ readonly cid: CID; readonly hubEntry?: HubSwarmEntry }> {
    const trimmed = target.trim();
    const bareCid = tryParseCid(trimmed);
    if (bareCid) {
      return { cid: CID.parse(bareCid).toV1() };
    }
    if (/^ipfs:\/\//i.test(trimmed)) {
      const rest = trimmed.slice("ipfs://".length);
      if (!rest.includes("/")) {
        const directCid = tryParseCid(rest);
        if (!directCid) {
          throw new HostError(
            `Invalid IPFS CID in target "${target}".`,
            2,
            "INVALID_ARGUMENT",
            "validation",
          );
        }
        return { cid: CID.parse(directCid).toV1() };
      }
      const stat = (await this.handleSwarmFsStat(
        { target: trimmed },
        diagnostic,
      )) as SwarmFsStatResult;
      if (typeof stat.cid !== "string" || !stat.cid) {
        throw new HostError(
          `Target "${target}" did not resolve to a CID.`,
          1,
          "NOT_FOUND",
          "execution",
        );
      }
      return { cid: CID.parse(stat.cid).toV1() };
    }
    const defaultSwarm = this.defaultSwarmForMcpTarget(trimmed, swarm, true);
    const statBody: Record<string, unknown> = {
      target: trimmed,
      ...(swarm !== undefined
        ? { swarm }
        : defaultSwarm !== undefined
          ? { swarm: defaultSwarm }
          : {}),
    };
    const resolved = await this.resolveFsReadRequest(statBody, {
      allowTrailingSlash: true,
      allowEmpty: true,
    });
    const hubEntry =
      resolved.mode === "swarm" && resolved.target.kind === "hub"
        ? resolved.target.entry
        : undefined;
    const stat = (await this.handleSwarmFsStat(
      statBody,
      diagnostic,
    )) as SwarmFsStatResult;
    if (typeof stat.cid !== "string" || !stat.cid) {
      throw new HostError(
        `Target "${target}" did not resolve to a CID.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    return {
      cid: CID.parse(stat.cid).toV1(),
      ...(hubEntry !== undefined ? { hubEntry } : {}),
    };
  }

  private async handleBundleCardPreviews(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<{ readonly items: readonly DaemonCardPreviewBatchItem[] }> {
    const rawTargets = body.targets;
    if (
      !Array.isArray(rawTargets) ||
      rawTargets.length === 0 ||
      rawTargets.length > MAX_CARD_PREVIEW_BATCH_TARGETS
    ) {
      syntax(
        `Field "targets" must be a non-empty array of at most ${String(MAX_CARD_PREVIEW_BATCH_TARGETS)} targets.`,
      );
    }
    const targets: string[] = [];
    for (const item of rawTargets) {
      if (
        typeof item !== "string" ||
        item.trim().length === 0 ||
        item.length > 2048
      ) {
        syntax(
          'Each entry in "targets" must be a non-empty string of at most 2048 characters.',
        );
      }
      targets.push(item);
    }
    const swarm = optionalString(body, "swarm");

    const resolvedEntries: Array<
      | {
          readonly ok: true;
          readonly target: string;
          readonly cid: CID;
          readonly hubEntry?: HubSwarmEntry;
        }
      | {
          readonly ok: false;
          readonly target: string;
          readonly error: { readonly code: string; readonly message: string };
        }
    > = [];
    const localCidsToRead: CID[] = [];

    for (const target of targets) {
      signal.throwIfAborted();
      try {
        const resolved = await this.resolveCardPreviewTargetCid(
          target,
          swarm,
          diagnostic,
        );
        resolvedEntries.push({
          ok: true,
          target,
          cid: resolved.cid,
          ...(resolved.hubEntry !== undefined
            ? { hubEntry: resolved.hubEntry }
            : {}),
        });
        if (resolved.hubEntry === undefined) {
          localCidsToRead.push(resolved.cid);
        }
      } catch (cause) {
        signal.throwIfAborted();
        const code =
          cause instanceof HostError || cause instanceof ContentBundleError
            ? cause.code
            : "TARGET_RESOLUTION_FAILED";
        resolvedEntries.push({
          ok: false,
          target,
          error: { code, message: message(cause) },
        });
      }
    }

    const batchResults =
      localCidsToRead.length > 0
        ? await this.cardPreviewCache.getOrReadBatch(localCidsToRead, {
            resolveCid: (key, opts) => this.resolveCidForPreview(key, opts),
            signal,
          })
        : [];

    let batchIndex = 0;
    const items: DaemonCardPreviewBatchItem[] = [];
    for (const entry of resolvedEntries) {
      if (!entry.ok) {
        items.push({
          target: entry.target,
          ok: false,
          cid: null,
          cardPreview: null,
          error: entry.error,
        });
        continue;
      }
      if (entry.hubEntry !== undefined) {
        try {
          const cardPreview = await this.readDaemonCardPreview(
            entry.cid.toString(),
            signal,
            DAEMON_API_PREVIEW_SCOPE_ID,
            entry.hubEntry,
          );
          items.push({
            target: entry.target,
            ok: true,
            cid: entry.cid.toString(),
            cardPreview,
          });
        } catch (cause) {
          signal.throwIfAborted();
          const code =
            cause instanceof HostError || cause instanceof ContentBundleError
              ? cause.code
              : "CONTENT_UNAVAILABLE";
          items.push({
            target: entry.target,
            ok: false,
            cid: entry.cid.toString(),
            cardPreview: null,
            error: { code, message: message(cause) },
          });
        }
        continue;
      }
      const result = batchResults[batchIndex++]!;
      if (result.ok) {
        items.push({
          target: entry.target,
          ok: true,
          cid: result.cid,
          cardPreview: this.formatDaemonCardPreview(result.preview),
        });
      } else {
        items.push({
          target: entry.target,
          ok: false,
          cid: result.cid,
          cardPreview: null,
          error: {
            code: result.error.code,
            message: result.error.message,
          },
        });
      }
    }

    return { items };
  }

  private async handleStoreInspect(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const ref = requireString(body, "ref");
    const swarm = optionalString(body, "swarm");
    let targetRef = ref;
    if (isBuiltinReference(ref.trim())) {
      const parsed = parseBuiltinUri(ref.trim())!;
      targetRef = this.state.resolve(parsed.uri);
    }
    const trimmedTargetRef = targetRef.trim();
    if (/^ipfs:/i.test(trimmedTargetRef)) {
      const parsed = parseFsReadTarget(trimmedTargetRef, {
        allowRoot: true,
        allowTrailingSlash: false,
      });
      if (parsed.mode !== "cid" || parsed.subpath) {
        syntax(
          `Invalid IPFS URI "${ref}"; expected ipfs://<CID> without a subpath.`,
        );
      }
      targetRef = parsed.rootCid;
    }
    const named = parseNameReference(targetRef);
    if (named) {
      if (!named.swarm && !swarm) {
        syntax(
          "Explicit swarm parameter is required when inspecting a name reference without an embedded swarm.",
        );
      }
      const resolvedSwarmTarget = await this.resolveTargetSwarm(
        named.swarm ?? swarm!,
      );
      if (resolvedSwarmTarget.kind === "hub") {
        const resolved = await this.hubManager.resolvePath(
          resolvedSwarmTarget.entry.alias,
          named.name,
          { signal },
        );
        const store = await this.getStore();
        await this.hubManager.bridgeCidToStore(
          resolvedSwarmTarget.entry,
          resolved.cid,
          store,
          { signal },
        );
        return await inspectBundle(resolved.cid, {
          resolveCid: (cid, options) =>
            this.resolveCidWithBuiltins(cid, options, store),
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
      }
      const swarmUrl = resolvedSwarmTarget.url;
      const ctx = await this.createSwarmContext(diagnostic);
      try {
        const resolved = await resolveReference(
          ctx,
          targetRef,
          swarmUrl,
          (localRef) => this.resolveLocalRef(localRef),
        );
        return await inspectBundle(resolved.cid, {
          resolveCid: (cid, options) =>
            this.resolveCidWithBuiltins(cid, options, ctx.store),
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
      } finally {
        await this.finishSwarmContext(ctx);
      }
    }
    let scopedStore: IpfsStore | undefined;
    try {
      const inspected = await inspectBundle(targetRef, {
        resolveCid: async (cid, options) => {
          options.signal?.throwIfAborted();
          const builtin = this.builtins.blocks.get(cid.toV1().toString());
          if (builtin) return builtin.slice();
          const active = (scopedStore ??= (await this.getStore()).scope());
          return active.block.get(cid.toString(), options);
        },
        signal,
        diagnostic: (text) => {
          diagnostic(text);
        },
      });
      await scopedStore?.close();
      scopedStore = undefined;
      return inspected;
    } finally {
      if (scopedStore) {
        await scopedStore.close().catch(() => {});
      }
    }
  }

  private async importBuiltCar(
    outputPath: string,
    requestOptions: {
      signal: AbortSignal;
      diagnostic: (text: string) => void;
      resolveCid: (
        cid: CID,
        options?: { signal?: AbortSignal },
      ) => Promise<Uint8Array>;
    },
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<void> {
    diagnostic("Importing build result into Store (without pinning)...");
    let importStore: IpfsStore | undefined;
    try {
      await importBundle(
        outputPath,
        async () => {
          importStore ??= (await this.getStore()).scope();
          return importStore;
        },
        requestOptions,
      );
      await importStore?.close();
      importStore = undefined;
    } catch (cause) {
      if (importStore) await importStore.close().catch(() => {});
      throw new HostError(
        `${message(cause)} CAR remains at ${JSON.stringify(outputPath)}; retry with ipab bundle import ${JSON.stringify(outputPath)}, or build with --no-import.`,
        1,
        "IMPORT_FAILED",
        "authoring",
      );
    }
  }

  private async handleStoreImport(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const mode = optionalString(body, "mode") ?? "car";
    const requestOptions = {
      signal,
      diagnostic: (text: string) => {
        diagnostic(text);
      },
      resolveCid: (cid: CID, options?: { signal?: AbortSignal }) =>
        this.resolveCidWithBuiltins(cid, options),
    };
    if (mode === "assemble") {
      const path = optionalString(body, "path");
      const output = optionalString(body, "output");
      const outputDir =
        optionalString(body, "outputDir") ??
        String(this.configValue("bundle.outputDir"));
      const replace = optionalBoolean(body, "replace") ?? false;
      const autoImport = optionalBoolean(body, "autoImport") ?? false;
      diagnostic("Assembling and validating Bundle (no compilation)...");
      const result = await assembleBundle(path, {
        ...requestOptions,
        replace,
        ...defined({ output }),
        outputDir,
      });
      if (autoImport) {
        await this.importBuiltCar(result.output, requestOptions, diagnostic);
      }
      return { ...result, imported: autoImport };
    }
    const path = requireString(body, "path");
    if (mode === "build") {
      if (isBuiltinReference(path.trim())) {
        parseBuiltinUri(path.trim());
      }
      const source = path;
      const schemaOnly = optionalBoolean(body, "schemaOnly");
      const output = optionalString(body, "output");
      const outputDir =
        optionalString(body, "outputDir") ??
        String(this.configValue("bundle.outputDir"));
      const replace = optionalBoolean(body, "replace");
      const autoImport = optionalBoolean(body, "autoImport") ?? false;
      diagnostic("Validating and building bundle...");
      const result = await buildBundle(source, {
        ...requestOptions,
        ...defined({ schemaOnly, output, replace }),
        outputDir,
      });
      if (autoImport) {
        await this.importBuiltCar(result.output, requestOptions, diagnostic);
      }
      return { ...result, imported: autoImport };
    }
    if (mode === "snapshot") {
      const localInput = await resolveLocalBundleInput(path);
      if (!localInput) {
        throw new HostError(
          `Path "${path}" is not a valid local Bundle directory or CAR file.`,
          2,
          "INVALID_INPUT",
          "store",
        );
      }
      const store = await this.getStore();
      const session = `ipab-snapshot:${this.state.identity}:${randomUUID()}`;
      const owner = await Ownership.create(
        this.state,
        store,
        `snapshot:${randomUUID()}`,
        session,
      );
      try {
        const cid = await snapshotLocalBundle(localInput, owner, session, {
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
        return { cid };
      } finally {
        await owner.release();
      }
    }
    diagnostic(
      path.toLowerCase().endsWith(".car")
        ? "Validating and importing CAR into Store..."
        : "Validating and importing Bundle into Store...",
    );
    let importStore: IpfsStore | undefined;
    try {
      const imported = await importBundle(
        path,
        async () => {
          importStore ??= (await this.getStore()).scope();
          return importStore;
        },
        requestOptions,
      );
      await importStore?.close();
      importStore = undefined;
      return imported;
    } finally {
      if (importStore) {
        await importStore.close().catch(() => {});
      }
    }
  }

  private async handleStoreExport(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const mode = optionalString(body, "mode") ?? "get";
    const swarm = optionalString(body, "swarm");
    const refresh = optionalBoolean(body, "refresh");

    if (mode === "render-template") {
      const selector = requireString(body, "template");
      const name = requireString(body, "name");
      const destination = optionalString(body, "destination");
      const parameters = optionalStringArray(body, "parameters") ?? [];
      const ctx = await this.createSwarmContext(diagnostic, {
        forceRefresh: refresh,
      });
      try {
        let selectedTemplate = selector;
        if (parseNameReference(selector)) {
          const swarmUrl = swarm ? this.state.resolveSwarm(swarm) : undefined;
          selectedTemplate = (
            await resolveReference(
              ctx,
              selector,
              swarmUrl,
              (localRef) => this.state.resolve(localRef),
              false,
              "local-first",
            )
          ).cid;
        } else {
          let explicit = false;
          try {
            CID.parse(selector);
            explicit = true;
          } catch {
            /* Not a CID. */
          }
          explicit ||= selector.toLowerCase().endsWith(".car");
          if (!explicit) {
            try {
              await lstat(selector);
              explicit = true;
            } catch (cause) {
              if (!nodeError(cause, "ENOENT") && !nodeError(cause, "ENOTDIR")) {
                throw cause;
              }
            }
          }
          if (!explicit) {
            templateName(selector);
            if (!swarm) {
              throw new HostError(
                "Template selectors require a selected Swarm. Use --swarm or swarm use, or supply an explicit Bundle directory, CAR, exact CID or IPAB URI.",
              );
            }
            const swarmUrl = this.state.resolveSwarm(swarm);
            selectedTemplate = await resolveTemplateSelector(
              ctx,
              selector,
              swarmUrl,
            );
          }
        }
        return await initApp(name, destination, {
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
          resolveCid: (cid, options) =>
            this.resolveCidWithBuiltins(cid, options, ctx.store),
          template: selectedTemplate,
          parameters,
        });
      } finally {
        await this.finishSwarmContext(ctx);
      }
    }

    const target = optionalString(body, "target") ?? requireString(body, "ref");
    const destination = optionalString(body, "destination");
    const raw = optionalBoolean(body, "raw") ?? false;
    if (!isBuiltinReference(target)) {
      const bareCid = tryParseCid(target);
      const parsedFs = bareCid
        ? undefined
        : parseFsReadTarget(target, {
            allowRoot: true,
            allowTrailingSlash: true,
            allowEmpty: false,
          });
      if (parsedFs?.mode === "swarm" && !parsedFs.swarm && !swarm) {
        syntax(
          "Explicit swarm parameter is required when exporting a Swarm path without an embedded swarm.",
        );
      }
      const candidateHubRef =
        parsedFs?.mode === "swarm" ? (parsedFs.swarm ?? swarm) : swarm;
      if (candidateHubRef) {
        const hubEntry = await this.hubManager.resolve(candidateHubRef);
        if (hubEntry) {
          const hubTarget: { path?: string; cid?: string } = bareCid
            ? { cid: bareCid }
            : parsedFs?.mode === "cid"
              ? {
                  cid: parsedFs.rootCid,
                  ...(parsedFs.subpath ? { path: parsedFs.subpath } : {}),
                }
              : { path: parsedFs?.path ?? target };
          const exported = await this.hubManager.get(hubEntry.alias, {
            ...hubTarget,
            ...(destination !== undefined ? { destination } : {}),
            raw,
            ...(refresh !== undefined ? { refresh } : {}),
            signal,
          });
          const bundleMeta =
            exported.kind === "bundle"
              ? await readExportedBundleManifest(exported.destination)
              : null;
          return {
            target,
            ...exported,
            ...(bundleMeta
              ? { entryFile: bundleMeta.entryFile, title: bundleMeta.title }
              : {}),
          };
        }
      }
    }
    const ctx = await this.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });
    try {
      let targetCid: string;
      let resolvedSwarm = swarm ?? "local";
      let sourcePath: string | undefined;

      if (isBuiltinReference(target)) {
        const parsed = parseBuiltinUri(target)!;
        targetCid = schemaAlias(parsed.uri);
        sourcePath = parsed.name;
        resolvedSwarm = "builtin";
      } else {
        let bareCid: string | undefined;
        try {
          bareCid = CID.parse(target).toV1().toString();
        } catch {
          bareCid = undefined;
        }
        if (bareCid) {
          targetCid = bareCid;
        } else {
          const fsReq = await this.resolveFsReadRequest(
            { target, ...(swarm !== undefined ? { swarm } : {}) },
            { allowTrailingSlash: true, allowEmpty: false },
          );
          if (fsReq.mode === "cid") {
            const st = await statDirectCidPath(
              ctx,
              fsReq.rootCid,
              fsReq.subpath,
              fsReq.swarmHint ? { swarmHint: fsReq.swarmHint } : undefined,
            );
            if (!st.cid) {
              throw new HostError(
                `Target "${target}" could not be resolved to a CID.`,
                1,
                "NOT_FOUND",
                "store",
              );
            }
            targetCid = st.cid;
            sourcePath = fsReq.subpath || undefined;
            resolvedSwarm = fsReq.swarmHint ?? "ipfs";
          } else {
            const st = await statSwarmFsPath(ctx, fsReq.url, fsReq.path, {
              forceRefresh: refresh ?? false,
            });
            if (!st.cid) {
              throw new HostError(
                `Target "${target}" could not be resolved to a CID.`,
                1,
                "NOT_FOUND",
                "store",
              );
            }
            targetCid = st.cid;
            sourcePath = fsReq.path || undefined;
            resolvedSwarm = fsReq.url;
          }
        }
      }

      const source = IpfsStore.fromClient(
        {
          block: {
            get: (key, options) => {
              options?.signal?.throwIfAborted();
              const builtinBlock = this.builtins.blocks.get(
                CID.parse(key).toV1().toString(),
              );
              return builtinBlock
                ? Promise.resolve(builtinBlock.slice())
                : ctx.store.block.get(key, options);
            },
          },
        },
        ctx.store.limits,
      );
      try {
        const exported = await exportFsTarget(source, targetCid, {
          ...(destination !== undefined ? { output: destination } : {}),
          raw,
          ...(sourcePath !== undefined ? { sourcePath } : {}),
          signal,
        });
        const bundleMeta =
          exported.kind === "bundle"
            ? await inspectBundleEntry(source, exported.cid, {
                unwrapArtifact: false,
                signal,
              })
            : null;
        return {
          target,
          swarm: resolvedSwarm,
          ...exported,
          ...(bundleMeta?.kind === "bundle"
            ? { entryFile: bundleMeta.entryFile, title: bundleMeta.title }
            : {}),
          directory: exported.destination,
        };
      } finally {
        await source.close();
      }
    } finally {
      await this.finishSwarmContext(ctx);
    }
  }

  private invalidateSwarmDirectory(swarmUrl: string): void {
    this.swarmDirectory.invalidateSwarm(swarmUrl);
  }

  private async withDirectorySource<T>(
    resolvedSwarm:
      | {
          readonly kind: "hub";
          readonly entry: HubSwarmEntry;
          readonly url: string;
        }
      | { readonly kind: "local" | "legacy"; readonly url: string },
    diagnostic: (text: string, progress?: boolean) => void,
    fn: (source: ReturnType<typeof createLocalDirectorySource>) => Promise<T>,
  ): Promise<T> {
    if (resolvedSwarm.kind === "hub") {
      const source = createHubDirectorySource(
        this.hubManager,
        resolvedSwarm.entry.alias,
        resolvedSwarm.entry.url,
        resolvedSwarm.entry.alias,
      );
      return fn(source);
    }
    const found = this.state
      .allSwarms()
      .find((entry) => entry.cid === resolvedSwarm.url);
    const alias = found?.alias ?? null;
    return this.withSwarmContext(
      (ctx) => fn(createLocalDirectorySource(ctx, resolvedSwarm.url, alias)),
      diagnostic,
      { includeSecrets: false },
    );
  }

  private async resolveBundleSchemaCid(
    targetRef: string,
    resolvedSwarm:
      | {
          readonly kind: "hub";
          readonly entry: HubSwarmEntry;
          readonly url: string;
        }
      | { readonly kind: "local" | "legacy"; readonly url: string },
    diagnostic: (text: string, progress?: boolean) => void,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    const localInput =
      !isBuiltinReference(targetRef) &&
      !parseNameReference(targetRef) &&
      !tryParseCid(targetRef)
        ? await resolveLocalBundleInput(targetRef)
        : undefined;
    const ctx = await this.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
      includeSecrets: false,
    });
    let owner: Ownership | undefined;
    try {
      let bundleCid: string;
      if (localInput) {
        const session = `resolve-schema:${randomUUID()}`;
        owner = await Ownership.create(
          this.state,
          ctx.store,
          `resolve-schema:${randomUUID()}`,
          session,
        );
        bundleCid = await snapshotLocalBundle(localInput, owner, session, {
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
      } else if (isBuiltinReference(targetRef)) {
        bundleCid = this.state.resolve(targetRef);
      } else if (resolvedSwarm.kind === "hub") {
        const bareCid = tryParseCid(targetRef);
        if (bareCid) {
          await this.hubManager.bridgeCidToStore(
            resolvedSwarm.entry,
            bareCid,
            ctx.store,
            { ...(signal ? { signal } : {}) },
          );
          bundleCid = bareCid;
        } else {
          const named = parseNameReference(targetRef);
          const pathStr = named ? named.name : targetRef;
          const resolved = await this.hubManager.resolvePath(
            resolvedSwarm.entry.alias,
            pathStr,
            { refresh, ...(signal ? { signal } : {}) },
          );
          await this.hubManager.bridgeCidToStore(
            resolvedSwarm.entry,
            resolved.cid,
            ctx.store,
            { ...(signal ? { signal } : {}) },
          );
          bundleCid = resolved.cid;
        }
      } else {
        const resolved = await resolveReference(
          ctx,
          targetRef,
          resolvedSwarm.url,
          (localRef) => this.state.resolve(localRef),
          false,
          refresh ? "active" : "local-first",
        );
        bundleCid = resolved.cid;
      }
      const bundle = await openBundle(CID.parse(bundleCid), {
        resolveCid: (key, options) =>
          this.resolveCidWithBuiltins(key, options, ctx.store),
        shallow: true,
      });
      return bundle.schemaKey;
    } finally {
      await owner?.release();
      await this.finishSwarmContext(ctx);
    }
  }

  private async handleSwarmAppsList(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<AppsDirectoryListResult> {
    const swarm = requireSwarmParam(body);
    const query = optionalString(body, "query");
    const refresh = optionalBoolean(body, "refresh") ?? false;
    const resolvedSwarm = await this.resolveTargetSwarm(swarm);
    return this.withDirectorySource(resolvedSwarm, diagnostic, (source) =>
      this.swarmDirectory.listApps(source, {
        ...(query !== undefined ? { query } : {}),
        refresh,
        ...(signal ? { signal } : {}),
      }),
    );
  }

  private async handleSwarmAppsInspect(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<AppInspectResult> {
    const swarm = requireSwarmParam(body);
    const appRaw = requireString(body, "app");
    const appLocalFallbackPath = optionalString(body, "appLocalFallbackPath");
    const refresh = optionalBoolean(body, "refresh") ?? false;
    const resolvedSwarm = await this.resolveTargetSwarm(swarm);
    const classified = classifyAppReference(appRaw);

    if (classified.kind === "builtin") {
      rejectBuiltinAppReference(classified.raw);
    }
    if (classified.kind === "invalid") {
      throw invalidAppReferenceError(classified.raw);
    }

    let owner: Ownership | undefined;
    const inspectLocalPath = async (
      localPath: string,
    ): Promise<AppInspectResult> => {
      const localApp = await resolveLocalBundleInput(localPath);
      if (!localApp) {
        throw new HostError(
          `Local App bundle input "${localPath}" is invalid.`,
          2,
          "VALIDATION_ERROR",
          "validation",
        );
      }
      const store = await this.getStore();
      const session = `app-inspect:${randomUUID()}`;
      owner = await Ownership.create(
        this.state,
        store,
        `app-inspect:${randomUUID()}`,
        session,
      );
      const localCid = await snapshotLocalBundle(localApp, owner, session, {
        ...(signal ? { signal } : {}),
        diagnostic: (text) => {
          diagnostic(text);
        },
      });
      try {
        return await this.withDirectorySource(
          resolvedSwarm,
          diagnostic,
          (source) =>
            this.swarmDirectory.inspectApp(source, localCid, {
              refresh,
              ...(signal ? { signal } : {}),
            }),
        );
      } catch (cause) {
        if (cause instanceof HostError && cause.code === "NOT_FOUND") {
          const baseBindings = await this.withDirectorySource(
            resolvedSwarm,
            diagnostic,
            (source) =>
              this.swarmDirectory.listBindings(source, {
                refresh,
                ...(signal ? { signal } : {}),
              }),
          );
          const syntheticSource: ReturnType<typeof createLocalDirectorySource> =
            {
              swarmUrl: `local-inspect:${localCid}`,
              readHead: () =>
                Promise.resolve({
                  swarm: baseBindings.swarm,
                  alias: baseBindings.alias,
                  snapshotKey: localCid,
                }),
              readSnapshot: () =>
                Promise.resolve({
                  swarm: baseBindings.swarm,
                  alias: baseBindings.alias,
                  snapshotKey: localCid,
                  paths: {
                    appPath: baseBindings.appPath,
                    bindingPath: baseBindings.bindingPath,
                    skillPath: "ipab/skills",
                    templatePath: "ipab/templates",
                  },
                  appEntries: [{ name: "local", cid: localCid }],
                  bindings: baseBindings.items
                    .filter((item) => item.appCid !== null)
                    .map((item) => ({
                      schemaCid: item.schemaCid,
                      appCid: item.appCid!,
                    })),
                  typeSkills: baseBindings.items
                    .filter((item) => item.skill !== null)
                    .map((item) => ({
                      schemaCid: item.schemaCid,
                      cid: item.skill!.cid,
                      path: item.skill!.path,
                    })),
                  readBlock: (cid, blockSignal) =>
                    this.resolveCidWithBuiltins(
                      CID.parse(cid),
                      blockSignal ? { signal: blockSignal } : {},
                      store,
                    ),
                }),
            };
          const inspected = await this.swarmDirectory.inspectApp(
            syntheticSource,
            localCid,
            { ...(signal ? { signal } : {}) },
          );
          this.swarmDirectory.invalidateSwarm(syntheticSource.swarmUrl);
          return {
            swarm: baseBindings.swarm,
            alias: baseBindings.alias,
            app: {
              ...inspected.app,
              appName: null,
              appNames: [],
              path: null,
              name: inspected.app.title ?? localCid,
            },
          };
        }
        throw cause;
      }
    };

    try {
      if (classified.kind === "explicit-local-path") {
        return await inspectLocalPath(classified.raw);
      }

      if (classified.kind === "bare-app-name") {
        try {
          return await this.withDirectorySource(
            resolvedSwarm,
            diagnostic,
            (source) =>
              this.swarmDirectory.inspectApp(source, classified.name, {
                refresh,
                ...(signal ? { signal } : {}),
              }),
          );
        } catch (cause) {
          if (this.isPathNotFoundError(cause)) {
            if (appLocalFallbackPath) {
              return await inspectLocalPath(appLocalFallbackPath);
            }
            throw this.bareAppNotFoundError(classified.name, [
              this.formatSwarmDisplayLabel(resolvedSwarm),
            ]);
          }
          throw cause;
        }
      }

      let lookupRef: string;
      if (classified.kind === "ipab-uri") {
        const controller = new AbortController();
        lookupRef = await this.resolvePublishSourceUri(
          classified.raw,
          swarm,
          diagnostic,
          signal ?? controller.signal,
        );
      } else {
        lookupRef = classified.cid;
      }

      return await this.withDirectorySource(
        resolvedSwarm,
        diagnostic,
        (source) =>
          this.swarmDirectory.inspectApp(source, lookupRef, {
            refresh,
            ...(signal ? { signal } : {}),
          }),
      );
    } finally {
      await owner?.release();
    }
  }

  private async handleSwarmAppsSet(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<{
    readonly swarm: string;
    readonly name: string;
    readonly path: string;
    readonly cid: string;
    readonly updated: boolean;
    readonly app: AppCompactSummary;
  }> {
    const swarm = requireSwarmParam(body);
    const name = requireString(body, "name");
    const replace = optionalBoolean(body, "replace") ?? false;
    const expect = optionalString(body, "expect");
    const cidParam = optionalString(body, "cid");
    const sourceParam = optionalString(body, "source");
    const appRefParam = optionalString(body, "appRef");

    const refCount =
      (cidParam !== undefined ? 1 : 0) +
      (sourceParam !== undefined ? 1 : 0) +
      (appRefParam !== undefined ? 1 : 0);
    if (refCount !== 1) {
      syntax('App set requires exactly one of "cid", "source", or "appRef".');
    }
    if (replace && expect !== undefined) {
      throw new HostError(
        "Cannot specify both --replace and --expect.",
        2,
        "VALIDATION_ERROR",
        "validation",
      );
    }

    const resolvedSwarm = await this.resolveTargetSwarm(swarm);
    const rawRef = cidParam ?? sourceParam ?? appRefParam!;

    const sourceStore = await this.getStore();
    let owner: Ownership | undefined;
    try {
      let targetCid: string;
      if (cidParam !== undefined) {
        targetCid = exactCid(cidParam);
      } else {
        const classified = classifyAppReference(rawRef);
        switch (classified.kind) {
          case "builtin":
            return rejectBuiltinAppReference(classified.raw);
          case "cid":
          case "ipfs-cid":
            targetCid = classified.cid;
            break;
          case "ipab-uri": {
            const controller = new AbortController();
            targetCid = await this.resolvePublishSourceUri(
              classified.raw,
              swarm,
              diagnostic,
              signal ?? controller.signal,
            );
            break;
          }
          case "explicit-local-path": {
            const localApp = await resolveLocalBundleInput(classified.raw);
            if (!localApp) {
              throw new HostError(
                `Local App bundle input "${classified.raw}" is invalid.`,
                2,
                "VALIDATION_ERROR",
                "validation",
              );
            }
            const session = `app-set:${randomUUID()}`;
            owner = await Ownership.create(
              this.state,
              sourceStore,
              `app-set:${randomUUID()}`,
              session,
            );
            targetCid = await snapshotLocalBundle(localApp, owner, session, {
              ...(signal ? { signal } : {}),
              diagnostic: (text) => {
                diagnostic(text);
              },
            });
            break;
          }
          case "bare-app-name":
          case "invalid":
            throw new HostError(
              `Invalid app set source "${rawRef}": expected an App Bundle CID, ipab:// URI, ipfs://<CID>, or explicit local path (e.g. ./app or ./app.car).`,
              2,
              "VALIDATION_ERROR",
              "validation",
            );
        }
      }

      let result: {
        readonly swarm: string;
        readonly name: string;
        readonly path: string;
        readonly cid: string;
        readonly updated: boolean;
      };
      if (resolvedSwarm.kind === "hub") {
        result = await this.hubManager.setApp(resolvedSwarm.entry.alias, {
          name,
          cid: targetCid,
          replace,
          ...(expect !== undefined ? { expect } : {}),
          sourceStore,
          ...(signal ? { signal } : {}),
        });
      } else {
        const url = resolvedSwarm.url;
        result = await this.mutex.run(swarmFsMutexKey(url), () =>
          this.withSwarmContext(
            (ctx) =>
              setSwarmApp(ctx, url, {
                name,
                cid: targetCid,
                replace,
                ...(expect !== undefined ? { expect } : {}),
              }),
            diagnostic,
          ),
        );
      }

      this.invalidateSwarmDirectory(resolvedSwarm.url);

      let compactApp: AppCompactSummary;
      try {
        const inspected = await this.withDirectorySource(
          resolvedSwarm,
          diagnostic,
          (source) =>
            this.swarmDirectory.inspectApp(source, result.cid, {
              ...(signal ? { signal } : {}),
            }),
        );
        compactApp = {
          cid: inspected.app.cid,
          name: inspected.app.name,
          appName: inspected.app.appName,
          appNames: inspected.app.appNames,
          title: inspected.app.title,
          description: inspected.app.description,
          version: inspected.app.version,
          source: inspected.app.source,
          discovery: inspected.app.discovery,
          discoveryStatus: inspected.app.discoveryStatus,
          metadataAvailable: inspected.app.metadataAvailable,
          degradedReason: inspected.app.degradedReason ?? null,
        };
      } catch {
        compactApp = {
          cid: result.cid,
          name: result.name,
          appName: result.name,
          appNames: [result.name],
          title: null,
          description: null,
          version: null,
          source: "apps",
          discovery: null,
          discoveryStatus: "missing",
          metadataAvailable: false,
          degradedReason: "BLOCKS_UNAVAILABLE",
        };
      }

      return {
        swarm: result.swarm,
        name: result.name,
        path: result.path,
        cid: result.cid,
        updated: result.updated,
        app: compactApp,
      };
    } finally {
      await owner?.release();
    }
  }

  private async handleSwarmAppsRm(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<{
    readonly swarm: string;
    readonly name: string;
    readonly path: string;
    readonly removedCid: string;
    readonly referencedByBindings: readonly string[];
    readonly warning: string | null;
  }> {
    const swarm = requireSwarmParam(body);
    const name = requireString(body, "name");
    const expect = optionalString(body, "expect");
    const resolvedSwarm = await this.resolveTargetSwarm(swarm);

    let result: {
      readonly swarm: string;
      readonly name: string;
      readonly path: string;
      readonly removedCid: string;
      readonly referencedByBindings: string[];
      readonly warning: string | null;
    };
    if (resolvedSwarm.kind === "hub") {
      result = await this.hubManager.removeApp(resolvedSwarm.entry.alias, {
        name,
        ...(expect !== undefined ? { expect } : {}),
        ...(signal ? { signal } : {}),
      });
    } else {
      const url = resolvedSwarm.url;
      result = await this.mutex.run(swarmFsMutexKey(url), () =>
        this.withSwarmContext(
          (ctx) =>
            removeSwarmApp(ctx, url, {
              name,
              ...(expect !== undefined ? { expect } : {}),
            }),
          diagnostic,
        ),
      );
    }

    this.invalidateSwarmDirectory(resolvedSwarm.url);

    return {
      swarm: result.swarm,
      name: result.name,
      path: result.path,
      removedCid: result.removedCid,
      referencedByBindings: result.referencedByBindings,
      warning: result.warning,
    };
  }

  private async handleSwarmBindingsList(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<BindingsDirectoryListResult> {
    const swarm = requireSwarmParam(body);
    const query = optionalString(body, "query");
    const onlyBound = optionalBoolean(body, "onlyBound") ?? false;
    const refresh = optionalBoolean(body, "refresh") ?? false;
    const resolvedSwarm = await this.resolveTargetSwarm(swarm);
    return this.withDirectorySource(resolvedSwarm, diagnostic, (source) =>
      this.swarmDirectory.listBindings(source, {
        ...(query !== undefined ? { query } : {}),
        onlyBound,
        refresh,
        ...(signal ? { signal } : {}),
      }),
    );
  }

  private async handleSwarmBindingsInspect(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<BindingInspectResult> {
    const swarm = requireSwarmParam(body);
    const schemaCidParam = optionalString(body, "schemaCid");
    const targetParam = optionalString(body, "target");
    const targetOrSchemaParam = optionalString(body, "targetOrSchema");
    const refresh = optionalBoolean(body, "refresh") ?? false;

    if (schemaCidParam !== undefined && targetParam !== undefined) {
      throw new HostError(
        'Parameters "schemaCid" and "target" are mutually exclusive.',
        2,
        "VALIDATION_ERROR",
        "validation",
      );
    }
    if (
      schemaCidParam === undefined &&
      targetParam === undefined &&
      targetOrSchemaParam === undefined
    ) {
      throw new HostError(
        'Either "schemaCid" or "target" is required.',
        2,
        "VALIDATION_ERROR",
        "validation",
      );
    }

    const resolvedSwarm = await this.resolveTargetSwarm(swarm);
    let resolvedSchemaCid: string;
    let resolvedTarget: string | null = null;

    const resolveTargetSchema = async (rawTarget: string): Promise<string> => {
      try {
        return await this.resolveBundleSchemaCid(
          rawTarget,
          resolvedSwarm,
          diagnostic,
          refresh,
          signal,
        );
      } catch (cause) {
        if (
          cause instanceof HostError &&
          (cause.message.startsWith("Local bundle input does not exist:") ||
            cause.message.startsWith("Local bundle input must be"))
        ) {
          throw new HostError(
            `Invalid binding inspect target "${rawTarget}": ${cause.message.replace(/\s*Pass a Bundle directory[\s\S]*$/, "")} Pass a Schema CID, builtin://schema/<name>, a Bundle CID, an ipab:// URI, or an existing local Bundle directory / .car file.`,
            2,
            "VALIDATION_ERROR",
            "validation",
          );
        }
        throw cause;
      }
    };

    if (schemaCidParam !== undefined) {
      resolvedSchemaCid = this.state.resolve(schemaAlias(schemaCidParam), true);
    } else if (targetParam !== undefined) {
      resolvedTarget = targetParam;
      resolvedSchemaCid = await resolveTargetSchema(targetParam);
    } else {
      let maybeSchema: string | undefined;
      try {
        maybeSchema = this.state.resolve(
          schemaAlias(targetOrSchemaParam!),
          true,
        );
      } catch {
        maybeSchema = undefined;
      }
      if (maybeSchema) {
        resolvedSchemaCid = maybeSchema;
      } else {
        resolvedTarget = targetOrSchemaParam!;
        resolvedSchemaCid = await resolveTargetSchema(targetOrSchemaParam!);
      }
    }

    const inspected = await this.withDirectorySource(
      resolvedSwarm,
      diagnostic,
      (source) =>
        this.swarmDirectory.inspectBinding(source, resolvedSchemaCid, {
          target: resolvedTarget,
          refresh,
          ...(signal ? { signal } : {}),
        }),
    );

    let bundleType = inspected.bundleType;
    let contentType = inspected.contentType;
    let schemaTitle = inspected.schemaTitle;
    let schemaDescription = inspected.schemaDescription;
    let metadataAvailable = inspected.metadataAvailable;
    let degradedReason = inspected.degradedReason ?? null;

    if (!bundleType) {
      try {
        const store = await this.getStore();
        const parsedSchema = CID.parse(resolvedSchemaCid).toV1();
        const blockBytes = await this.resolveCidWithBuiltins(
          parsedSchema,
          signal ? { signal } : {},
          store,
        );
        bundleType = (await decodeSchema(parsedSchema, blockBytes)).type;
        contentType =
          typeof bundleType.contentType === "string"
            ? bundleType.contentType
            : contentType;
        const schemaObj =
          bundleType.schema &&
          typeof bundleType.schema === "object" &&
          !Array.isArray(bundleType.schema)
            ? (bundleType.schema as Record<string, unknown>)
            : null;
        if (
          schemaObj &&
          typeof schemaObj.title === "string" &&
          schemaObj.title.trim()
        ) {
          schemaTitle = schemaObj.title;
        }
        if (
          schemaObj &&
          typeof schemaObj.description === "string" &&
          schemaObj.description.trim()
        ) {
          schemaDescription = schemaObj.description;
        }
        metadataAvailable = true;
        degradedReason = null;
      } catch {
        // Keep degraded metadata as reported by aggregator.
      }
    }

    return {
      ...inspected,
      bundleType,
      contentType,
      schemaTitle,
      schemaDescription,
      metadataAvailable,
      degradedReason,
    };
  }

  private async handleBindingResolve(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<{
    readonly target: string | null;
    readonly schemaCid: string;
    readonly appCid: string;
    readonly appName: string;
    readonly appTitle: string | null;
    readonly appDescription: string | null;
    readonly source: string;
    readonly schema: SchemaSummary;
    readonly defaultApp: AppCompactSummary | null;
    readonly candidateApps: readonly AppCompactSummary[];
    readonly skill: TypeSkillSummary | null;
    readonly metadataAvailable: boolean;
  }> {
    const targetOrSchema = requireString(body, "targetOrSchema");
    const swarm = requireSwarmParam(body);
    const refresh = optionalBoolean(body, "refresh") ?? false;
    const resolvedSwarm = await this.resolveTargetSwarm(swarm);
    const url = resolvedSwarm.url;

    let schemaCid: string | undefined;
    let target: string | null = null;

    try {
      schemaCid = this.state.resolve(schemaAlias(targetOrSchema), true);
    } catch {
      schemaCid = undefined;
    }

    if (!schemaCid) {
      target = targetOrSchema;
      schemaCid = await this.resolveBundleSchemaCid(
        targetOrSchema,
        resolvedSwarm,
        diagnostic,
        refresh,
        signal,
      );
    }

    let appCid: string | undefined;
    let source: string | undefined;

    if (resolvedSwarm.kind === "hub") {
      const association = await this.hubManager.resolveBinding(
        resolvedSwarm.entry.alias,
        schemaCid,
        { refresh, ...(signal ? { signal } : {}) },
      );
      if (association) {
        appCid = association.appCid;
        source = resolvedSwarm.entry.url;
      }
    } else {
      const ctx = await this.createSwarmContext(diagnostic, {
        forceRefresh: refresh,
        includeSecrets: false,
      });
      try {
        const association = await swarmAssociation(
          ctx,
          url,
          schemaCid,
          refresh ? "active" : "local-first",
        );
        if (association) {
          appCid = association.appCid;
          source = isLocalSwarm(url) ? LOCAL_SWARM_ALIAS : url;
        }
      } finally {
        await this.finishSwarmContext(ctx);
      }
    }

    if (!appCid || !source) {
      const displaySwarm = isLocalSwarm(url) ? LOCAL_SWARM_ALIAS : url;
      throw new HostError(
        `No App registered for Schema ${schemaCid} in Swarm ${displaySwarm}.`,
        1,
        "NOT_FOUND",
        "validation",
      );
    }

    let inspected: BindingInspectResult | null = null;
    try {
      inspected = await this.handleSwarmBindingsInspect(
        {
          swarm,
          schemaCid,
          refresh: false,
        },
        diagnostic,
        signal,
      );
    } catch {
      // Keep inspected as null when metadata enrichment is unavailable.
    }

    const defaultApp = inspected?.defaultApp ?? null;
    const schemaSummary: SchemaSummary = {
      schemaCid,
      contentType: inspected?.contentType ?? null,
      title: inspected?.schemaTitle ?? null,
      description: inspected?.schemaDescription ?? null,
      metadataAvailable: inspected?.metadataAvailable ?? false,
    };
    const skill: TypeSkillSummary | null = inspected?.skill
      ? {
          cid: inspected.skill.cid,
          name: inspected.skill.name,
          description: inspected.skill.description,
          path: inspected.skill.path,
          metadataAvailable: inspected.skill.metadataAvailable,
        }
      : null;

    return {
      target,
      schemaCid,
      appCid,
      appName: defaultApp?.name ?? appCid,
      appTitle: defaultApp?.title ?? null,
      appDescription: defaultApp?.description ?? null,
      source,
      schema: schemaSummary,
      defaultApp,
      candidateApps: inspected?.candidateApps ?? [],
      skill,
      metadataAvailable: inspected?.metadataAvailable ?? false,
    };
  }

  private mapRunRecordToUnifiedSession(
    record: RunRecord,
  ): Record<string, unknown> {
    let status: SessionStatus;
    let reasonCode: SessionStatusReason["code"];
    if (record.status === "succeeded") {
      status = "finished";
      reasonCode = "completed";
    } else if (record.status === "cancelled") {
      status = "interrupted";
      reasonCode = "user_cancelled";
    } else {
      status = "crashed";
      reasonCode =
        record.appExitCode !== null && record.appExitCode !== 0
          ? "app_exit_nonzero"
          : "app_error";
    }
    return {
      sessionId: record.id,
      runId: record.id,
      archived: true,
      mode: record.origin,
      status,
      reason: {
        code: reasonCode,
        source: "daemon",
        observedAt: record.endedAt,
        exitCode: record.appExitCode,
        signal: null,
      },
      appCid: record.appCid,
      argv: record.argv,
      target: record.argv[0] ?? null,
      bundleCid: null,
      pid: null,
      webUrl: null,
      openedAt: record.startedAt,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      updatedAt: record.endedAt,
      exitCode: record.appExitCode,
      outputCid: record.outputCid,
      outputPath: record.outputPath ?? null,
      error: record.error?.message ?? null,
      retention: record.retention,
    };
  }

  listUnifiedSessions(
    query: {
      readonly all?: boolean;
      readonly includeArchived?: boolean;
      readonly includeCrashed?: boolean;
      readonly status?: SessionStatus;
      readonly app?: string;
      readonly since?: string;
      readonly until?: string;
      readonly limit?: number;
      readonly before?: string;
    } = {},
  ): {
    readonly sessionStatusVersion: 2;
    readonly sessions: readonly Record<string, unknown>[];
    readonly nextBefore: string | null;
  } {
    const shouldMergeArchived = Boolean(
      query.all ||
      query.includeArchived ||
      query.status === "finished" ||
      query.since !== undefined ||
      query.until !== undefined ||
      query.before !== undefined,
    );
    const includeCrashed = query.includeCrashed ?? true;
    const sinceMs =
      query.since !== undefined ? timestamp(query.since) : undefined;
    const untilMs =
      query.until !== undefined ? timestamp(query.until) : undefined;
    if (sinceMs !== undefined && untilMs !== undefined && sinceMs >= untilMs) {
      syntax("--since must be earlier than --until.");
    }
    let resolvedAppCid: string | undefined;
    if (query.app !== undefined) {
      resolvedAppCid = this.resolveLocalRef(query.app);
    }

    const runsById = new Map<string, RunRecord>();
    for (const r of this.state.runs()) {
      runsById.set(r.id, r);
    }

    const activeRaw = this.sessionRegistry.snapshotSessions({
      includeFinished: shouldMergeArchived || query.status === "finished",
    });
    const seenRunIds = new Set<string>();
    const combined: Record<string, unknown>[] = [];

    for (const s of activeRaw) {
      if (!shouldMergeArchived && s.status === "finished") continue;
      if (!includeCrashed && s.status === "crashed") continue;
      const run = s.runId ? runsById.get(s.runId) : undefined;
      if (s.runId) seenRunIds.add(s.runId);
      combined.push({
        ...s,
        archived: s.status === "finished",
        ...(run
          ? {
              startedAt: run.startedAt,
              endedAt: s.endedAt ?? run.endedAt,
              appExitCode: run.appExitCode,
              outputPath: run.outputPath ?? null,
              retention: run.retention,
            }
          : {}),
      });
    }

    if (shouldMergeArchived) {
      for (const run of runsById.values()) {
        if (seenRunIds.has(run.id)) continue;
        const mapped = this.mapRunRecordToUnifiedSession(run);
        if (!includeCrashed && mapped.status === "crashed") continue;
        combined.push(mapped);
      }
    }

    const sessionTime = (item: Record<string, unknown>): string => {
      for (const candidate of [item.updatedAt, item.endedAt, item.openedAt]) {
        if (typeof candidate === "string") return candidate;
      }
      return "";
    };
    const sessionKey = (item: Record<string, unknown>): string =>
      typeof item.sessionId === "string" ? item.sessionId : "";

    let filtered = combined.filter((item) => {
      if (query.status !== undefined && item.status !== query.status)
        return false;
      if (resolvedAppCid !== undefined && item.appCid !== resolvedAppCid)
        return false;
      const sortTime = sessionTime(item);
      const ms = Date.parse(sortTime);
      if (sinceMs !== undefined && (!Number.isFinite(ms) || ms < sinceMs))
        return false;
      if (untilMs !== undefined && (!Number.isFinite(ms) || ms >= untilMs))
        return false;
      return true;
    });

    filtered.sort((a, b) => {
      const ta = sessionTime(a);
      const tb = sessionTime(b);
      if (ta !== tb) return ta > tb ? -1 : 1;
      const ia = sessionKey(a);
      const ib = sessionKey(b);
      return ia > ib ? -1 : ia < ib ? 1 : 0;
    });

    if (query.before !== undefined) {
      const idx = filtered.findIndex(
        (item) =>
          item.sessionId === query.before || item.runId === query.before,
      );
      if (idx >= 0) {
        filtered = filtered.slice(idx + 1);
      }
    }

    let nextBefore: string | null = null;
    if (query.limit !== undefined && filtered.length > query.limit) {
      filtered = filtered.slice(0, query.limit);
      const last = filtered.at(-1);
      nextBefore = last ? String(last.sessionId) : null;
    }

    const notesById = this.state.getSessionNotes(
      filtered.map((item) => String(item.sessionId)),
    );
    const projected = filtered.map((item) => {
      const sid = String(item.sessionId);
      const noteSnap = notesById.get(sid) ?? EMPTY_SESSION_NOTE_SNAPSHOT;
      return {
        ...item,
        note: noteSnap.note,
        noteUpdatedAt: noteSnap.noteUpdatedAt,
        noteVersion: noteSnap.noteVersion,
      };
    });

    return {
      sessionStatusVersion: 2,
      sessions: projected,
      nextBefore,
    };
  }

  resolveCanonicalSessionOrRun(id: string): {
    readonly canonicalId: string;
    readonly source: "session" | "active-run" | "history-run";
  } | null {
    const trimmed = id.trim();
    if (!trimmed) return null;
    const fromRegistry = this.sessionRegistry.resolveSessionId(trimmed);
    if (fromRegistry) {
      return { canonicalId: fromRegistry, source: "session" };
    }
    if (this.activeRuns.has(trimmed)) {
      return { canonicalId: trimmed, source: "active-run" };
    }
    try {
      const runId = this.state.resolveRunId(trimmed);
      return { canonicalId: runId, source: "history-run" };
    } catch (cause) {
      if (
        cause instanceof HostError &&
        cause.message.startsWith("Ambiguous run ID prefix")
      ) {
        throw new HostError(
          cause.message,
          2,
          "AMBIGUOUS_SESSION_ID",
          "session",
          { sessionId: trimmed },
        );
      }
      return null;
    }
  }

  private isSessionDeleting(canonicalId: string): boolean {
    return (this.deletingSessionCounts.get(canonicalId) ?? 0) > 0;
  }

  private async acquireDeleteTombstone(canonicalId: string): Promise<void> {
    await this.sessionNoteDeleteMutex.run(canonicalId, () => {
      this.deletingSessionCounts.set(
        canonicalId,
        (this.deletingSessionCounts.get(canonicalId) ?? 0) + 1,
      );
      return Promise.resolve();
    });
  }

  private async releaseDeleteTombstone(canonicalId: string): Promise<void> {
    await this.sessionNoteDeleteMutex.run(canonicalId, () => {
      const next = (this.deletingSessionCounts.get(canonicalId) ?? 0) - 1;
      if (next <= 0) {
        this.deletingSessionCounts.delete(canonicalId);
      } else {
        this.deletingSessionCounts.set(canonicalId, next);
      }
      return Promise.resolve();
    });
  }

  getSessionNote(id: string): SessionNoteResponse {
    const resolved = this.resolveCanonicalSessionOrRun(id);
    if (!resolved || this.isSessionDeleting(resolved.canonicalId)) {
      throw new HostError(
        `Session "${id}" not found.`,
        1,
        "SESSION_NOT_FOUND",
        "session",
        { sessionId: id },
      );
    }
    const snap = this.state.getSessionNote(resolved.canonicalId);
    return {
      sessionId: resolved.canonicalId,
      note: snap.note,
      noteUpdatedAt: snap.noteUpdatedAt,
      noteVersion: snap.noteVersion,
    };
  }

  async setSessionNote(
    id: string,
    rawNote: unknown,
    rawExpectedNoteVersion: unknown,
  ): Promise<SetSessionNoteResult> {
    const initial = this.resolveCanonicalSessionOrRun(id);
    if (!initial || this.isSessionDeleting(initial.canonicalId)) {
      throw new HostError(
        `Session "${id}" not found.`,
        1,
        "SESSION_NOT_FOUND",
        "session",
        { sessionId: id },
      );
    }
    const normalizedNote = normalizeSessionNote(rawNote);
    const expectedNoteVersion = parseExpectedNoteVersion(
      rawExpectedNoteVersion,
    );
    const canonicalId = initial.canonicalId;
    return await this.sessionNoteDeleteMutex.run(canonicalId, () => {
      if (this.isSessionDeleting(canonicalId)) {
        throw new HostError(
          `Session "${id}" not found.`,
          1,
          "SESSION_NOT_FOUND",
          "session",
          { sessionId: id },
        );
      }
      const latest = this.resolveCanonicalSessionOrRun(canonicalId);
      if (!latest) {
        throw new HostError(
          `Session "${id}" not found.`,
          1,
          "SESSION_NOT_FOUND",
          "session",
          { sessionId: id },
        );
      }
      return Promise.resolve(
        this.state.setSessionNote(
          canonicalId,
          normalizedNote,
          expectedNoteVersion,
        ),
      );
    });
  }

  getSessionNoteHistory(
    id: string,
    params: SessionNoteHistoryParams = {},
  ): SessionNoteHistoryResponse {
    const resolved = this.resolveCanonicalSessionOrRun(id);
    if (!resolved || this.isSessionDeleting(resolved.canonicalId)) {
      throw new HostError(
        `Session "${id}" not found.`,
        1,
        "SESSION_NOT_FOUND",
        "session",
        { sessionId: id },
      );
    }
    return this.state.listSessionNoteEvents(resolved.canonicalId, params);
  }

  async inspectUnifiedSession(id: string): Promise<{
    readonly session: SessionDetail | Record<string, unknown>;
    readonly tools: readonly unknown[];
    readonly views: readonly unknown[];
    readonly run?: RunRecord;
  }> {
    const detail = this.sessionRegistry.getSessionDetail(id);
    if (detail) {
      const inspected = await this.sessionRegistry.inspectSession(
        detail.sessionId,
      );
      let run: RunRecord | undefined;
      if (detail.runId) {
        try {
          run = this.state.run(detail.runId);
        } catch {
          run = undefined;
        }
      }
      const noteSnap = this.state.getSessionNote(detail.sessionId);
      return {
        ...inspected,
        session: {
          ...inspected.session,
          note: noteSnap.note,
          noteUpdatedAt: noteSnap.noteUpdatedAt,
          noteVersion: noteSnap.noteVersion,
        },
        ...(run ? { run } : {}),
      };
    }
    try {
      const runId = this.state.resolveRunId(id);
      const run = this.state.run(runId);
      const noteSnap = this.state.getSessionNote(runId);
      return {
        session: {
          ...this.mapRunRecordToUnifiedSession(run),
          note: noteSnap.note,
          noteUpdatedAt: noteSnap.noteUpdatedAt,
          noteVersion: noteSnap.noteVersion,
        },
        tools: [],
        views: [],
        run,
      };
    } catch (cause) {
      if (
        cause instanceof HostError &&
        cause.message.startsWith("Ambiguous run ID prefix")
      ) {
        throw new HostError(
          cause.message,
          2,
          "AMBIGUOUS_SESSION_ID",
          "session",
          { sessionId: id },
        );
      }
      throw new HostError(
        `Session "${id}" not found.`,
        1,
        "SESSION_NOT_FOUND",
        "daemon",
      );
    }
  }

  private async handleSessionsRemove(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<{
    readonly removedSessions: string[];
    readonly removedRuns: string[];
    readonly deletedOutputs: string[];
    readonly failed: Array<{ readonly id: string; readonly error: string }>;
  }> {
    const explicitIds = optionalStringArray(body, "ids");
    const deleteOutput = optionalBoolean(body, "deleteOutput") ?? false;
    const rawFilters =
      body.filters &&
      typeof body.filters === "object" &&
      !Array.isArray(body.filters)
        ? (body.filters as Record<string, unknown>)
        : undefined;

    if (
      explicitIds &&
      explicitIds.length > 0 &&
      rawFilters &&
      Object.keys(rawFilters).length > 0
    ) {
      syntax("Specify either explicit session IDs or filters, not both.");
    }

    let targetIds: string[];
    if (explicitIds && explicitIds.length > 0) {
      targetIds = [...new Set(explicitIds)];
    } else if (rawFilters && Object.keys(rawFilters).length > 0) {
      const app = optionalString(rawFilters, "app");
      const statusRaw = optionalString(rawFilters, "status");
      if (statusRaw !== undefined && !isSessionStatus(statusRaw)) {
        syntax(`Invalid Session status "${statusRaw}".`);
      }
      const since = optionalString(rawFilters, "since");
      const until = optionalString(rawFilters, "until");
      const listed = this.listUnifiedSessions({
        all: true,
        includeArchived: true,
        ...(app !== undefined ? { app } : {}),
        ...(statusRaw !== undefined && isSessionStatus(statusRaw)
          ? { status: statusRaw }
          : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
      });
      targetIds = listed.sessions.map((s) => String(s.sessionId));
    } else {
      syntax("session rm requires at least one SESSION_ID or filter.");
    }

    const removedSessions: string[] = [];
    const runIdsToRemove: string[] = [];
    const failed: Array<{ readonly id: string; readonly error: string }> = [];
    const acquiredTombstones: string[] = [];

    const hasPersistedRun = (runId: string): boolean => {
      try {
        this.state.run(runId);
        return true;
      } catch {
        return false;
      }
    };

    try {
      for (const id of targetIds) {
        const detail = this.sessionRegistry.getSessionDetail(id);
        if (detail) {
          const canonicalId = detail.sessionId;
          await this.acquireDeleteTombstone(canonicalId);
          let keepTombstone = false;
          try {
            const res = await this.sessionRegistry.removeSession(canonicalId);
            if (res.removed) {
              keepTombstone = true;
              acquiredTombstones.push(canonicalId);
              removedSessions.push(canonicalId);
              if (res.runId && hasPersistedRun(res.runId)) {
                runIdsToRemove.push(res.runId);
              } else {
                this.state.transaction(() => {
                  this.state.deleteSessionNotes(canonicalId);
                });
              }
            }
          } catch (cause) {
            failed.push({ id, error: message(cause) });
          } finally {
            if (!keepTombstone) {
              await this.releaseDeleteTombstone(canonicalId);
            }
          }
          continue;
        }
        try {
          const runId = this.state.resolveRunId(id);
          await this.acquireDeleteTombstone(runId);
          acquiredTombstones.push(runId);
          runIdsToRemove.push(runId);
        } catch (cause) {
          failed.push({ id, error: message(cause) });
        }
      }

      let removedRuns: string[] = [];
      let deletedOutputs: string[] = [];
      const uniqueRunIds = [...new Set(runIdsToRemove)].filter(hasPersistedRun);

      if (uniqueRunIds.length > 0) {
        const runResult = (await this.handleRunsRemove(
          { ids: uniqueRunIds, deleteOutput },
          diagnostic,
        )) as {
          removed?: string[];
          unmountedPaths?: string[];
          failed?: Array<{ id: string; error: string }>;
        };
        removedRuns = runResult.removed ?? [];
        deletedOutputs = runResult.unmountedPaths ?? [];
        if (runResult.failed) {
          for (const item of runResult.failed) {
            failed.push({ id: item.id, error: item.error });
          }
        }
      }

      return { removedSessions, removedRuns, deletedOutputs, failed };
    } finally {
      for (const id of acquiredTombstones) {
        await this.releaseDeleteTombstone(id);
      }
    }
  }

  // ---- Swarm domain handlers ----

  private async resolveTargetSwarm(ref: string): Promise<
    | { readonly kind: "local"; readonly url: string }
    | {
        readonly kind: "hub";
        readonly entry: HubSwarmEntry;
        readonly url: string;
      }
    | { readonly kind: "legacy"; readonly url: string }
  > {
    const trimmed = ref.trim();
    if (trimmed === LOCAL_SWARM_ALIAS || trimmed === LOCAL_SWARM_URL) {
      return { kind: "local", url: LOCAL_SWARM_URL };
    }
    const hubEntry = await this.hubManager.resolve(trimmed);
    if (hubEntry) {
      return { kind: "hub", entry: hubEntry, url: hubEntry.url };
    }
    const url = this.state.resolveSwarm(trimmed);
    return isLocalSwarm(url) ? { kind: "local", url } : { kind: "legacy", url };
  }

  private async resolveFsReadRequest(
    body: Record<string, unknown>,
    options: { allowTrailingSlash: boolean; allowEmpty: boolean },
  ): Promise<
    | {
        mode: "cid";
        rootCid: string;
        subpath: string;
        swarmHint?: string;
        hubHint?: HubSwarmEntry;
        displayTarget: string;
      }
    | {
        mode: "swarm";
        target:
          | { readonly kind: "local"; readonly url: string }
          | {
              readonly kind: "hub";
              readonly entry: HubSwarmEntry;
              readonly url: string;
            }
          | { readonly kind: "legacy"; readonly url: string };
        url: string;
        path: string;
        displayTarget: string;
      }
  > {
    const rawTarget = optionalString(body, "target");
    const rawSwarm = optionalString(body, "swarm");
    const rawPath = optionalString(body, "path");

    const input = rawTarget ?? rawPath;
    const parsed = parseFsReadTarget(input, {
      allowRoot: true,
      allowTrailingSlash: options.allowTrailingSlash,
      allowEmpty: options.allowEmpty,
    });

    if (parsed.mode === "cid") {
      const hintTarget = rawSwarm
        ? await this.resolveTargetSwarm(rawSwarm)
        : undefined;
      return {
        mode: "cid",
        rootCid: parsed.rootCid,
        subpath: parsed.subpath,
        ...(hintTarget !== undefined ? { swarmHint: hintTarget.url } : {}),
        ...(hintTarget?.kind === "hub" ? { hubHint: hintTarget.entry } : {}),
        displayTarget:
          rawTarget ??
          (parsed.subpath
            ? `ipfs://${parsed.rootCid}/${parsed.subpath}`
            : `ipfs://${parsed.rootCid}`),
      };
    }

    if (parsed.swarm !== undefined && rawSwarm !== undefined) {
      const uriTarget = await this.resolveTargetSwarm(parsed.swarm);
      const flagTarget = await this.resolveTargetSwarm(rawSwarm);
      if (uriTarget.url !== flagTarget.url) {
        syntax(
          `Target URI selects Swarm "${parsed.swarm}" which conflicts with --swarm "${rawSwarm}".`,
        );
      }
    }
    const target =
      parsed.swarm !== undefined
        ? await this.resolveTargetSwarm(parsed.swarm)
        : await this.resolveTargetSwarm(requireSwarmParam(body));
    return {
      mode: "swarm",
      target,
      url: target.url,
      path: parsed.path,
      displayTarget: rawTarget ?? rawPath ?? "/",
    };
  }

  private async resolveFsCat(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<
    | {
        mode: "hub";
        bytes: Uint8Array;
        cid: string;
        kind: SwarmFsNodeKind;
        size: number;
        path: string;
        swarm: string;
        alias: string;
        offset: number;
        limit: number | undefined;
        raw: boolean;
        truncated: boolean;
        seq: number;
        headCid: string;
        entryFile?: string;
        title?: string;
        offline?: true;
      }
    | {
        mode: "local";
        ctx: SwarmContext;
        cid: string;
        kind: SwarmFsNodeKind;
        size: number;
        path: string;
        swarm: string | null;
        offset: number;
        limit: number | undefined;
        raw: boolean;
        entryFile?: string;
        title?: string;
      }
  > {
    const resolved = await this.resolveFsReadRequest(body, {
      allowTrailingSlash: false,
      allowEmpty: false,
    });
    const rawOffset = body.offset;
    let offset = 0;
    if (rawOffset !== undefined) {
      if (
        typeof rawOffset !== "number" ||
        !Number.isSafeInteger(rawOffset) ||
        rawOffset < 0
      ) {
        syntax("Invalid offset; expected a non-negative integer.");
      }
      offset = rawOffset;
    }
    const rawLimit = body.limit;
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (
        typeof rawLimit !== "number" ||
        !Number.isSafeInteger(rawLimit) ||
        rawLimit < 1
      ) {
        syntax("Invalid limit; expected a positive integer.");
      }
      limit = rawLimit;
    }
    const entry = optionalBoolean(body, "entry") ?? false;
    const raw = optionalBoolean(body, "raw") ?? false;
    const refresh = optionalBoolean(body, "refresh");
    const isSwarmRootPath =
      resolved.mode === "swarm" &&
      (resolved.path === "" || resolved.path === "/");
    const unwrapBundleEntry = entry || (!raw && !isSwarmRootPath);

    if (
      (resolved.mode === "swarm" && resolved.target.kind === "hub") ||
      (resolved.mode === "cid" && resolved.hubHint !== undefined)
    ) {
      const hubEntry =
        resolved.mode === "swarm"
          ? (
              resolved.target as {
                readonly kind: "hub";
                readonly entry: HubSwarmEntry;
              }
            ).entry
          : resolved.hubHint!;
      try {
        const catResult = await this.hubManager.fsCat(hubEntry.alias, {
          ...(resolved.mode === "cid"
            ? {
                cid: resolved.rootCid,
                ...(resolved.subpath ? { subpath: resolved.subpath } : {}),
              }
            : { path: resolved.path }),
          offset,
          ...(limit !== undefined ? { limit } : {}),
          raw,
          ...(refresh !== undefined ? { refresh } : {}),
          ...(signal ? { signal } : {}),
        });
        return {
          mode: "hub",
          bytes: catResult.bytes,
          cid: catResult.cid,
          kind: catResult.kind,
          size: catResult.size,
          path: catResult.path,
          swarm: catResult.swarm,
          alias: catResult.alias,
          offset: catResult.offset,
          limit,
          raw,
          truncated: catResult.truncated,
          seq: catResult.seq,
          headCid: catResult.headCid,
          ...(catResult.offline ? { offline: true as const } : {}),
        };
      } catch (hubErr) {
        if (
          unwrapBundleEntry &&
          hubErr instanceof HostError &&
          hubErr.code === "IS_DIRECTORY" &&
          resolved.mode === "swarm"
        ) {
          const hubStat = await this.hubManager.fsStat(hubEntry.alias, {
            path: resolved.path,
            ...(refresh !== undefined ? { refresh } : {}),
            ...(signal ? { signal } : {}),
          });
          if (hubStat.kind === "directory" && hubStat.isBundle && hubStat.cid) {
            const ctx = await this.createSwarmContext(diagnostic, {
              forceRefresh: refresh,
            });
            try {
              await this.hubManager.bridgeCidToStore(
                hubEntry,
                hubStat.cid,
                ctx.store,
                ...(signal ? [{ signal }] : []),
              );
              const bundleEntry = await inspectBundleEntry(
                ctx.store,
                hubStat.cid,
                {
                  unwrapArtifact: true,
                  ...(signal ? { signal } : {}),
                },
              );
              if (bundleEntry?.entryCid) {
                const entryCidObj = CID.parse(bundleEntry.entryCid);
                const blockBytes = await ctx.store.block.get(
                  bundleEntry.entryCid,
                  signal ? { signal } : undefined,
                );
                const meta = inspectBlockMetadata(entryCidObj, blockBytes);
                if (meta.kind === "file" || meta.kind === "raw") {
                  return {
                    mode: "local",
                    ctx,
                    cid: bundleEntry.entryCid,
                    kind: meta.kind,
                    size: meta.fileSize ?? meta.size,
                    path: hubStat.path,
                    swarm: hubEntry.url,
                    offset,
                    limit,
                    raw,
                    ...(bundleEntry.kind === "bundle"
                      ? {
                          entryFile: bundleEntry.entryFile,
                          title: bundleEntry.title,
                        }
                      : {}),
                  };
                }
              }
            } catch {
              // Fall through to original IS_DIRECTORY error after cleanup.
            }
            await this.finishSwarmContext(ctx);
          }
        }
        throw hubErr;
      }
    }

    const ctx = await this.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });
    try {
      let stat: SwarmFsStatResult;
      if (resolved.mode === "cid") {
        stat = await statDirectCidPath(
          ctx,
          resolved.rootCid,
          resolved.subpath,
          {
            ...(resolved.swarmHint !== undefined
              ? { swarmHint: resolved.swarmHint }
              : {}),
          },
        );
      } else {
        stat = await statSwarmFsPath(ctx, resolved.url, resolved.path, {
          mode: "local-first",
          ...defined({ forceRefresh: refresh }),
        });
      }

      if (stat.kind === "directory") {
        if (unwrapBundleEntry && stat.isBundle && stat.cid) {
          const bundleEntry = await inspectBundleEntry(ctx.store, stat.cid, {
            unwrapArtifact: true,
            ...(signal ? { signal } : {}),
          });
          if (bundleEntry?.entryCid) {
            const entryCidObj = CID.parse(bundleEntry.entryCid);
            const blockBytes = await ctx.store.block.get(
              bundleEntry.entryCid,
              signal ? { signal } : undefined,
            );
            const meta = inspectBlockMetadata(entryCidObj, blockBytes);
            if (meta.kind === "directory") {
              throw new HostError(
                `Bundle entry "${bundleEntry.kind === "bundle" ? bundleEntry.entryFile : bundleEntry.entryCid}" is a directory. Use "ipab fs ls ${resolved.displayTarget}" to list entries.`,
                1,
                "IS_DIRECTORY",
                "state",
              );
            }
            if ((meta.kind === "cbor" || meta.kind === "other") && !raw) {
              throw new HostError(
                `Target is a ${meta.kind} IPLD block, not a UnixFS file. Pass --raw to output raw block bytes.`,
                1,
                "NOT_A_FILE",
                "state",
              );
            }
            return {
              mode: "local",
              ctx,
              cid: bundleEntry.entryCid,
              kind: meta.kind,
              size: meta.fileSize ?? meta.size,
              path: stat.path,
              swarm: stat.swarm,
              offset,
              limit,
              raw,
              ...(bundleEntry.kind === "bundle"
                ? {
                    entryFile: bundleEntry.entryFile,
                    title: bundleEntry.title,
                  }
                : {}),
            };
          }
        }
        throw new HostError(
          `Target is a directory. Use "ipab fs ls ${resolved.displayTarget}" to list entries.`,
          1,
          "IS_DIRECTORY",
          "state",
        );
      }
      if ((stat.kind === "cbor" || stat.kind === "other") && !raw) {
        throw new HostError(
          `Target is a ${stat.kind} IPLD block, not a UnixFS file. Pass --raw to output raw block bytes.`,
          1,
          "NOT_A_FILE",
          "state",
        );
      }
      if (!stat.cid) {
        throw new HostError(
          `Target "${resolved.displayTarget}" has no content CID.`,
          1,
          "NOT_FOUND",
          "state",
        );
      }

      // Compute exact byte size for file/raw/cbor/other blocks.
      const cidObj = CID.parse(stat.cid);
      const blockBytes = await ctx.store.block.get(stat.cid);
      const meta = inspectBlockMetadata(cidObj, blockBytes);
      const exactSize = meta.fileSize ?? meta.size;

      return {
        mode: "local",
        ctx,
        cid: stat.cid,
        kind: stat.kind,
        size: exactSize,
        path: stat.path,
        swarm: stat.swarm,
        offset,
        limit,
        raw,
      };
    } catch (cause) {
      await this.finishSwarmContext(ctx);
      throw cause;
    }
  }

  private async handleSwarmFsCatStream(
    body: Record<string, unknown>,
    response: ServerResponse,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<void> {
    const resolved = await this.resolveFsCat(body, diagnostic, signal);
    if (resolved.mode === "hub") {
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-ipab-cid": resolved.cid,
        "x-ipab-kind": resolved.kind,
        "x-ipab-size": String(resolved.size),
        "x-ipab-path": encodeURIComponent(resolved.path),
        "x-ipab-swarm": encodeURIComponent(resolved.swarm),
        "x-ipab-seq": String(resolved.seq),
        "x-ipab-head-cid": resolved.headCid,
        ...(resolved.offline ? { "x-ipab-offline": "true" } : {}),
      });
      if (!response.writableEnded && !signal.aborted) {
        if (resolved.bytes.byteLength > 0) {
          response.write(resolved.bytes);
        }
        response.end();
      }
      return;
    }
    try {
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-ipab-cid": resolved.cid,
        "x-ipab-kind": resolved.kind,
        "x-ipab-size": String(resolved.size),
        "x-ipab-path": encodeURIComponent(resolved.path),
        "x-ipab-swarm": resolved.swarm
          ? encodeURIComponent(resolved.swarm)
          : "",
        ...(resolved.entryFile
          ? { "x-ipab-entry-file": encodeURIComponent(resolved.entryFile) }
          : {}),
        ...(resolved.title
          ? { "x-ipab-title": encodeURIComponent(resolved.title) }
          : {}),
      });

      for await (const chunk of readCatStream(
        resolved.ctx.store,
        resolved.cid,
        resolved.kind,
        {
          offset: resolved.offset,
          ...(resolved.limit !== undefined ? { limit: resolved.limit } : {}),
          signal,
        },
      )) {
        if (response.writableEnded || signal.aborted) break;
        if (!response.write(chunk)) {
          try {
            await once(response, "drain", { signal });
          } catch (cause) {
            if (cause instanceof Error && cause.name === "AbortError") break;
            throw cause;
          }
        }
      }
      if (!response.writableEnded && !signal.aborted) {
        response.end();
      }
    } finally {
      await this.finishSwarmContext(resolved.ctx);
    }
  }

  private async handleSwarmFsLs(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const kind = optionalString(body, "kind") ?? "fs";
    const refresh = optionalBoolean(body, "refresh");
    const ctx = await this.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });
    try {
      if (kind !== "fs") {
        const swarm = requireSwarmParam(body);
        const resolvedSwarmTarget = await this.resolveTargetSwarm(swarm);
        if (resolvedSwarmTarget.kind === "hub") {
          if (kind === "register") {
            return await this.hubManager.listBindings(
              resolvedSwarmTarget.entry.alias,
              { ...(refresh !== undefined ? { refresh } : {}) },
            );
          }
          throw new HostError(
            `Operation "${kind}" listing is not supported on Remote Hub Swarms yet.`,
            1,
            "UNSUPPORTED_OPERATION",
            "hub",
          );
        }
        const url = resolvedSwarmTarget.url;
        if (kind === "templates") {
          const items = await swarmTemplates(ctx, url);
          const alias =
            this.state.allSwarms().find((entry) => entry.cid === url)?.alias ??
            null;
          return { items, alias };
        }
        if (kind === "register") {
          const items = await swarmRegistrations(ctx, url);
          const alias =
            this.state.allSwarms().find((entry) => entry.cid === url)?.alias ??
            null;
          return { items, alias };
        }
        if (kind === "skills") {
          const names = optionalStringArray(body, "names") ?? [];
          const agents = optionalStringArray(body, "agents") ?? [];
          const managed = await manageSkills(ctx, url, {
            sync: false,
            names,
            agents,
            overrideExisting: false,
            dryRun: false,
            yes: false,
            tty: false,
            confirm: () => Promise.resolve(false),
            preview: (text) => {
              diagnostic(text);
            },
          });
          const typeSkills = await swarmTypeSkills(ctx, url, {
            mode: "local-first",
            ...defined({ forceRefresh: refresh }),
          });
          return {
            swarm: managed.swarm,
            installer: managed.installer,
            agents: managed.agents,
            dryRun: managed.dryRun,
            items: managed.items,
            typeSkills,
            orphaned: managed.orphaned,
            results: managed.results,
            ok: managed.ok,
          };
        }
      }
      const resolved = await this.resolveFsReadRequest(body, {
        allowTrailingSlash: true,
        allowEmpty: true,
      });
      const recursive = optionalBoolean(body, "recursive") ?? false;
      const all = optionalBoolean(body, "all") ?? false;
      if (resolved.mode === "swarm" && resolved.target.kind === "hub") {
        return await this.hubManager.fsLs(resolved.target.entry.alias, {
          path: resolved.path,
          recursive,
          all,
          ...(refresh !== undefined ? { refresh } : {}),
        });
      }
      if (resolved.mode === "cid") {
        return await listDirectCidPath(
          ctx,
          resolved.rootCid,
          resolved.subpath,
          {
            recursive,
            all,
            ...(resolved.swarmHint !== undefined
              ? { swarmHint: resolved.swarmHint }
              : {}),
          },
        );
      }
      return await listSwarmFsPath(ctx, resolved.url, resolved.path, {
        recursive,
        all,
        mode: "local-first",
        ...defined({ forceRefresh: refresh }),
      });
    } finally {
      await this.finishSwarmContext(ctx);
    }
  }

  private async handleSwarmFsStat(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const kind = optionalString(body, "kind") ?? "fs";
    const refresh = optionalBoolean(body, "refresh");
    const ctx = await this.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });
    try {
      if (kind !== "fs") {
        const swarm = requireSwarmParam(body);
        const url = this.state.resolveSwarm(swarm);
        if (kind === "template") {
          const name = requireString(body, "name");
          const includeTree = optionalBoolean(body, "includeTree") ?? true;
          const item = (await swarmTemplates(ctx, url, name))[0]!;
          const tree = includeTree
            ? await templateOutputTree(ctx.store, item.templateCid)
            : undefined;
          const alias =
            this.state.allSwarms().find((entry) => entry.cid === url)?.alias ??
            null;
          return { item, ...(tree !== undefined ? { tree } : {}), alias };
        }
        if (kind === "skill") {
          const ref = requireString(body, "ref");
          const refreshOption = defined({ forceRefresh: refresh });
          const named = parseNameReference(ref);
          let targetSwarm = url;
          let schemaCid: string;
          let resolvedFrom: "uri" | "local" | "schema" | "content";
          let contentCid: string | undefined;
          let reference: string | undefined;
          let association:
            Awaited<ReturnType<typeof swarmTypeSkill>> | undefined;

          if (named) {
            targetSwarm = named.swarm
              ? this.state.resolveSwarm(named.swarm)
              : url;
            const resolved = await resolveReference(
              ctx,
              ref,
              targetSwarm,
              (localRef) => this.state.resolve(localRef),
              false,
              "local-first",
            );
            contentCid = resolved.cid;
            reference = ref;
            const bundle = await openBundle(CID.parse(contentCid), {
              resolveCid: (key) => ctx.store.block.get(key.toString()),
            });
            schemaCid = bundle.schemaKey;
            resolvedFrom = "uri";
            association = await swarmTypeSkill(ctx, targetSwarm, schemaCid, {
              mode: "local-first",
              ...refreshOption,
            });
          } else {
            const localInput = await resolveLocalBundleInput(ref);
            if (localInput) {
              const store = await this.getStore();
              const session = `skills-show:${randomUUID()}`;
              const owner = await Ownership.create(
                this.state,
                store,
                `skills-show:${randomUUID()}`,
                session,
              );
              try {
                const root = await snapshotLocalBundle(
                  localInput,
                  owner,
                  session,
                  {
                    diagnostic: (text) => {
                      diagnostic(text);
                    },
                  },
                );
                contentCid = await artifactValue(store, root);
                const bundle = await openBundle(CID.parse(contentCid), {
                  resolveCid: (key) => store.block.get(key.toString()),
                });
                schemaCid = bundle.schemaKey;
                resolvedFrom = "local";
                association = await swarmTypeSkill(
                  ctx,
                  targetSwarm,
                  schemaCid,
                  {
                    mode: "local-first",
                    ...refreshOption,
                  },
                );
              } finally {
                await owner.release();
              }
            } else {
              const resolved = this.state.resolve(schemaAlias(ref));
              const parsedCid = CID.parse(resolved);
              const isSchemaCid =
                parsedCid.code === 0x71 && parsedCid.multihash.code === 0x12;
              schemaCid = resolved;
              resolvedFrom = "schema";
              if (isSchemaCid) {
                association = await swarmTypeSkill(ctx, targetSwarm, resolved, {
                  mode: "local-first",
                  ...refreshOption,
                });
              } else {
                const refResolved = await resolveReference(
                  ctx,
                  resolved,
                  targetSwarm,
                  (localRef) => this.state.resolve(localRef),
                  false,
                  "local-first",
                );
                const bundle = await openBundle(CID.parse(refResolved.cid), {
                  resolveCid: (key) => ctx.store.block.get(key.toString()),
                });
                schemaCid = bundle.schemaKey;
                contentCid = refResolved.cid;
                resolvedFrom = "content";
                association = await swarmTypeSkill(
                  ctx,
                  targetSwarm,
                  schemaCid,
                  {
                    mode: "local-first",
                    ...refreshOption,
                  },
                );
              }
            }
          }
          if (!association) {
            throw new HostError(
              `No Skill associated with Schema ${schemaCid} in Swarm ${targetSwarm}. Associate one with: ipab skill set SKILL --schema ${schemaCid}`,
              1,
              "SKILL_NOT_FOUND",
              "state",
            );
          }
          return {
            swarm: targetSwarm,
            schemaCid,
            resolvedFrom,
            ...(contentCid ? { contentCid } : {}),
            ...(reference ? { reference } : {}),
            name: association.name,
            cid: association.cid,
            identity: association.identity,
            description: association.description,
          };
        }
      }
      const resolved = await this.resolveFsReadRequest(body, {
        allowTrailingSlash: true,
        allowEmpty: true,
      });
      if (resolved.mode === "swarm" && resolved.target.kind === "hub") {
        const hubStat = await this.hubManager.fsStat(
          resolved.target.entry.alias,
          {
            path: resolved.path,
            ...(refresh !== undefined ? { refresh } : {}),
          },
        );
        if (hubStat.kind === "directory" && hubStat.isBundle && hubStat.cid) {
          const bundleMeta = await inspectBundleEntry(ctx.store, hubStat.cid, {
            unwrapArtifact: true,
          });
          if (bundleMeta?.kind === "bundle") {
            return {
              ...hubStat,
              entryFile: bundleMeta.entryFile,
              title: bundleMeta.title,
            };
          }
        }
        return hubStat;
      }
      const statResult =
        resolved.mode === "cid"
          ? await statDirectCidPath(ctx, resolved.rootCid, resolved.subpath, {
              ...(resolved.swarmHint !== undefined
                ? { swarmHint: resolved.swarmHint }
                : {}),
            })
          : await statSwarmFsPath(ctx, resolved.url, resolved.path, {
              mode: "local-first",
              ...defined({ forceRefresh: refresh }),
            });
      if (
        statResult.kind === "directory" &&
        statResult.isBundle &&
        statResult.cid
      ) {
        const bundleMeta = await inspectBundleEntry(ctx.store, statResult.cid, {
          unwrapArtifact: true,
        });
        if (bundleMeta?.kind === "bundle") {
          return {
            ...statResult,
            entryFile: bundleMeta.entryFile,
            title: bundleMeta.title,
          };
        }
      }
      return statResult;
    } finally {
      await this.finishSwarmContext(ctx);
    }
  }

  private async resolvePublishSourceUri(
    source: string,
    defaultSwarm: string,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
  ): Promise<string> {
    const named = parseNameReference(source);
    if (!named) return source;
    const sourceSwarmRef = named.swarm ?? defaultSwarm;
    const sourceSwarm = await this.resolveTargetSwarm(sourceSwarmRef);
    if (sourceSwarm.kind === "hub") {
      const resolved = await this.hubManager.resolvePath(
        sourceSwarm.entry.alias,
        named.name,
        { signal },
      );
      const store = await this.getStore();
      await this.hubManager.bridgeCidToStore(
        sourceSwarm.entry,
        resolved.cid,
        store,
        { signal },
      );
      return resolved.cid;
    }
    return await this.withSwarmContext(async (ctx) => {
      try {
        const resolved = await resolveReference(
          ctx,
          source,
          sourceSwarm.url,
          (localRef) => this.state.resolve(localRef),
          false,
          "local-first",
        );
        return resolved.cid;
      } catch {
        const rawResolved = await resolveReference(
          ctx,
          source,
          sourceSwarm.url,
          (localRef) => this.state.resolve(localRef),
          true,
          "local-first",
        );
        return rawResolved.cid;
      }
    }, diagnostic);
  }

  private async resolveBindingAppCid(
    appRaw: string,
    defaultSwarmRef: string,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
    options: {
      readonly appLocalFallbackPath?: string;
      readonly owner?: Ownership;
      readonly snapshotSession?: string;
      readonly getFallbackSnapshotCid?: () => Promise<string>;
      readonly explicitLocalCid?: string;
    } = {},
  ): Promise<string> {
    if (options.explicitLocalCid) return options.explicitLocalCid;
    const classified = classifyAppReference(appRaw);
    switch (classified.kind) {
      case "builtin":
        return rejectBuiltinAppReference(classified.raw);
      case "invalid":
        throw invalidAppReferenceError(classified.raw);
      case "cid":
      case "ipfs-cid":
        return classified.cid;
      case "ipab-uri":
        return await this.resolvePublishSourceUri(
          classified.raw,
          defaultSwarmRef,
          diagnostic,
          signal,
        );
      case "explicit-local-path": {
        if (!options.owner || !options.snapshotSession) {
          throw new HostError(
            `Local App bundle input "${classified.raw}" cannot be snapshotted without a retention owner.`,
            1,
            "INTERNAL_ERROR",
            "validation",
          );
        }
        const localApp = await resolveLocalBundleInput(classified.raw);
        if (!localApp) {
          throw new HostError(
            `Local App bundle input "${classified.raw}" is invalid.`,
            2,
            "VALIDATION_ERROR",
            "validation",
          );
        }
        return await snapshotLocalBundle(
          localApp,
          options.owner,
          options.snapshotSession,
          {
            signal,
            diagnostic: (text) => {
              diagnostic(text);
            },
          },
        );
      }
      case "bare-app-name": {
        const target = await this.resolveTargetSwarm(defaultSwarmRef);
        const found = await this.lookupBareAppInSwarm(target, classified.name, {
          signal,
          diagnostic,
          bridgeToStore: false,
          readMode: "active",
        });
        if (found) return found.cid;
        if (options.getFallbackSnapshotCid) {
          return await options.getFallbackSnapshotCid();
        }
        if (
          options.appLocalFallbackPath &&
          options.owner &&
          options.snapshotSession
        ) {
          const localApp = await resolveLocalBundleInput(
            options.appLocalFallbackPath,
          );
          if (localApp) {
            return await snapshotLocalBundle(
              localApp,
              options.owner,
              options.snapshotSession,
              {
                signal,
                diagnostic: (text) => {
                  diagnostic(text);
                },
              },
            );
          }
        }
        throw this.bareAppNotFoundError(classified.name, [
          this.formatSwarmDisplayLabel(target),
        ]);
      }
    }
  }

  private async handleSwarmFsSet(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (Object.hasOwn(body, "snapshot"))
      syntax(
        "--snapshot was removed. For a direct binding use ipab fs set NAME --source SOURCE [--expect OLD_CID].",
      );
    const kind = body.kind === undefined ? "fs" : requireString(body, "kind");
    if (!["fs", "publish", "template", "register", "skill"].includes(kind))
      syntax(`Unknown binding kind "${kind}".`);
    if (kind === "fs") {
      if (Object.hasOwn(body, "cid") === Object.hasOwn(body, "source"))
        syntax("fs set requires exactly one cid or source.");
      if (optionalBoolean(body, "wrapArtifact"))
        syntax("Raw FS does not wrap Artifacts; use publish for a version.");
      normalizeSwarmFsPath(requireString(body, "path"));
      if (Object.hasOwn(body, "source")) requireString(body, "source");
      else exactCid(requireString(body, "cid"));
      const expect = optionalString(body, "expect");
      if (expect !== undefined) exactCid(expect);
      if (expect !== undefined && optionalBoolean(body, "replace"))
        syntax("Options expect and replace are mutually exclusive.");
    }
    if (kind === "publish") {
      if (
        [
          "replace",
          "cid",
          "path",
          "wrapArtifact",
          "validator",
          "versioned",
        ].some((field) => Object.hasOwn(body, field))
      )
        syntax(
          "Publish accepts name, source and an exact expect baseline; raw/replacement/version flags are not supported.",
        );
      formalName(requireString(body, "name"));
      requireString(body, "source");
      const expect = optionalString(body, "expect");
      if (expect !== undefined) exactCid(expect);
    }
    const swarm = requireSwarmParam(body);
    const resolvedSwarmTarget = await this.resolveTargetSwarm(swarm);

    if (resolvedSwarmTarget.kind === "hub") {
      const hubAlias = resolvedSwarmTarget.entry.alias;
      if (kind === "publish") {
        const rawName = requireString(body, "name");
        const named = parseNameReference(rawName);
        const targetPath = named ? named.name : rawName;
        const rawSource = requireString(body, "source");
        const source = await this.resolvePublishSourceUri(
          rawSource,
          swarm,
          diagnostic,
          signal,
        );
        const expect = optionalString(body, "expect");
        const sourceStore = await this.getStore();
        return await this.hubManager.publish(hubAlias, {
          path: targetPath,
          source,
          ...(expect !== undefined ? { expect } : {}),
          sourceStore,
          signal,
        });
      }
      if (kind === "fs") {
        const path = requireString(body, "path");
        const expect = optionalString(body, "expect");
        const replace = optionalBoolean(body, "replace");
        if (expect !== undefined && replace) {
          syntax("Options expect and replace are mutually exclusive.");
        }
        const sourceStore = await this.getStore();
        if (Object.hasOwn(body, "source")) {
          const rawSource = requireString(body, "source");
          const source = await this.resolvePublishSourceUri(
            rawSource,
            swarm,
            diagnostic,
            signal,
          );
          return await this.hubManager.fsSet(hubAlias, {
            path,
            source,
            ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
            ...(replace !== undefined ? { replace } : {}),
            sourceStore,
            signal,
          });
        }
        const cid = exactCid(requireString(body, "cid"));
        return await this.hubManager.fsSet(hubAlias, {
          path,
          cid,
          ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
          ...(replace !== undefined ? { replace } : {}),
          sourceStore,
          signal,
        });
      }
      if (kind === "register") {
        const schemaRaw = requireString(body, "schema");
        const appRaw = requireString(body, "app");
        const appLocalFallbackPath = optionalString(
          body,
          "appLocalFallbackPath",
        );
        const argv = optionalStringArray(body, "argv") ?? ["%"];
        const replace = optionalBoolean(body, "replace") ?? false;
        const batchSwarms = optionalStringArray(body, "swarms");
        const schema = this.state.resolve(schemaAlias(schemaRaw), true);
        const classifiedApp = classifyAppReference(appRaw);
        if (classifiedApp.kind === "builtin") {
          rejectBuiltinAppReference(classifiedApp.raw);
        }
        if (classifiedApp.kind === "invalid") {
          throw invalidAppReferenceError(classifiedApp.raw);
        }
        let owner: Ownership | undefined;
        const sourceStore = await this.getStore();
        const snapshotPath = async (localPath: string): Promise<string> => {
          const localApp = await resolveLocalBundleInput(localPath);
          if (!localApp) {
            throw new HostError(
              `Local App bundle input "${localPath}" is invalid.`,
              2,
              "VALIDATION_ERROR",
              "validation",
            );
          }
          const session = `register:${randomUUID()}`;
          owner ??= await Ownership.create(
            this.state,
            sourceStore,
            `register:${randomUUID()}`,
            session,
          );
          return await snapshotLocalBundle(localApp, owner, session, {
            signal,
            diagnostic: (text) => {
              diagnostic(text);
            },
          });
        };
        try {
          const explicitLocalCid =
            classifiedApp.kind === "explicit-local-path"
              ? await snapshotPath(classifiedApp.raw)
              : undefined;
          let cachedFallbackCid: string | undefined;
          const getFallbackSnapshotCid = appLocalFallbackPath
            ? async () => {
                cachedFallbackCid ??= await snapshotPath(appLocalFallbackPath);
                return cachedFallbackCid;
              }
            : undefined;
          if (batchSwarms && batchSwarms.length > 0) {
            const associations: unknown[] = [];
            const completed: string[] = [];
            for (const targetRef of batchSwarms) {
              const target = await this.resolveTargetSwarm(targetRef);
              const label =
                target.kind === "hub" ? target.entry.url : target.url;
              try {
                const appCid = await this.resolveBindingAppCid(
                  appRaw,
                  targetRef,
                  diagnostic,
                  signal,
                  {
                    ...(explicitLocalCid !== undefined
                      ? { explicitLocalCid }
                      : {}),
                    ...(getFallbackSnapshotCid
                      ? { getFallbackSnapshotCid }
                      : {}),
                  },
                );
                if (target.kind === "hub") {
                  const association = await this.hubManager.setBinding(
                    target.entry.alias,
                    {
                      schemaCid: schema,
                      appCid,
                      argv,
                      replace,
                      sourceStore,
                      signal,
                    },
                  );
                  associations.push(association);
                  this.invalidateSwarmDirectory(target.entry.url);
                } else {
                  const ctx = await this.createSwarmContext(diagnostic);
                  try {
                    const association = await this.mutex.run(
                      swarmFsMutexKey(target.url),
                      () =>
                        setSwarmAssociation(
                          ctx,
                          target.url,
                          createAssociation(schema, appCid, argv),
                          replace,
                        ),
                    );
                    associations.push(association);
                    this.invalidateSwarmDirectory(target.url);
                  } finally {
                    await this.finishSwarmContext(ctx);
                  }
                }
                completed.push(label);
              } catch (cause) {
                throw new HostError(
                  `Registry operation failed for ${label}: ${message(cause)}. Completed Swarms: ${completed.length ? completed.join(", ") : "(none)"}. Multiple Swarm edits are not atomic.`,
                  cause instanceof HostError ? cause.exitCode : 1,
                  cause instanceof HostError ? cause.code : "REGISTRY_FAILED",
                  "publication",
                );
              }
            }
            return { associations };
          }
          const appCid = await this.resolveBindingAppCid(
            appRaw,
            swarm,
            diagnostic,
            signal,
            {
              ...(explicitLocalCid !== undefined ? { explicitLocalCid } : {}),
              ...(getFallbackSnapshotCid ? { getFallbackSnapshotCid } : {}),
            },
          );
          const association = await this.hubManager.setBinding(hubAlias, {
            schemaCid: schema,
            appCid,
            argv,
            replace,
            sourceStore,
            signal,
          });
          this.invalidateSwarmDirectory(resolvedSwarmTarget.entry.url);
          return association;
        } finally {
          await owner?.release();
        }
      }
      throw new HostError(
        `Operation "${kind}" is not supported on Remote Hub Swarms yet.`,
        1,
        "UNSUPPORTED_OPERATION",
        "hub",
      );
    }

    const url = resolvedSwarmTarget.url;

    if (kind === "publish") {
      const name = requireString(body, "name");
      const rawSource = requireString(body, "source");
      const source = await this.resolvePublishSourceUri(
        rawSource,
        url,
        diagnostic,
        signal,
      );
      const expect = optionalString(body, "expect");
      return this.mutex.run(swarmFsMutexKey(url), () =>
        this.withSwarmContext(async (ctx) => {
          return bindPublicationSource(ctx, source, {
            swarm: url,
            name,
            kind: "publish",
            ...(expect !== undefined ? { expect } : {}),
            signal,
          });
        }, diagnostic),
      );
    }

    if (kind === "template") {
      const name = requireString(body, "name");
      const source = requireString(body, "source");
      const expect = optionalString(body, "expect");
      return this.mutex.run(swarmFsMutexKey(url), () =>
        this.withSwarmContext(
          (ctx) => setSwarmTemplate(ctx, url, name, source, expect),
          diagnostic,
        ),
      );
    }

    if (kind === "register") {
      const schemaRaw = requireString(body, "schema");
      const appRaw = requireString(body, "app");
      const appLocalFallbackPath = optionalString(body, "appLocalFallbackPath");
      const argv = optionalStringArray(body, "argv") ?? ["%"];
      const replace = optionalBoolean(body, "replace") ?? false;
      const batchSwarms = optionalStringArray(body, "swarms");
      const schema = this.state.resolve(schemaAlias(schemaRaw), true);
      const classifiedApp = classifyAppReference(appRaw);
      if (classifiedApp.kind === "builtin") {
        rejectBuiltinAppReference(classifiedApp.raw);
      }
      if (classifiedApp.kind === "invalid") {
        throw invalidAppReferenceError(classifiedApp.raw);
      }
      let owner: Ownership | undefined;
      const sourceStore = await this.getStore();
      const snapshotPath = async (localPath: string): Promise<string> => {
        const localApp = await resolveLocalBundleInput(localPath);
        if (!localApp) {
          throw new HostError(
            `Local App bundle input "${localPath}" is invalid.`,
            2,
            "VALIDATION_ERROR",
            "validation",
          );
        }
        const session = `register:${randomUUID()}`;
        owner ??= await Ownership.create(
          this.state,
          sourceStore,
          `register:${randomUUID()}`,
          session,
        );
        return await snapshotLocalBundle(localApp, owner, session, {
          signal,
          diagnostic: (text) => {
            diagnostic(text);
          },
        });
      };
      try {
        const explicitLocalCid =
          classifiedApp.kind === "explicit-local-path"
            ? await snapshotPath(classifiedApp.raw)
            : undefined;
        let cachedFallbackCid: string | undefined;
        const getFallbackSnapshotCid = appLocalFallbackPath
          ? async () => {
              cachedFallbackCid ??= await snapshotPath(appLocalFallbackPath);
              return cachedFallbackCid;
            }
          : undefined;
        if (batchSwarms && batchSwarms.length > 0) {
          const associations: unknown[] = [];
          const completed: string[] = [];
          for (const targetRef of batchSwarms) {
            const target = await this.resolveTargetSwarm(targetRef);
            const targetLabel =
              target.kind === "hub" ? target.entry.url : target.url;
            try {
              const appCid = await this.resolveBindingAppCid(
                appRaw,
                targetRef,
                diagnostic,
                signal,
                {
                  ...(explicitLocalCid !== undefined
                    ? { explicitLocalCid }
                    : {}),
                  ...(getFallbackSnapshotCid ? { getFallbackSnapshotCid } : {}),
                },
              );
              if (target.kind === "hub") {
                const association = await this.hubManager.setBinding(
                  target.entry.alias,
                  {
                    schemaCid: schema,
                    appCid,
                    argv,
                    replace,
                    sourceStore,
                    signal,
                  },
                );
                associations.push(association);
                this.invalidateSwarmDirectory(target.entry.url);
              } else {
                const ctx = await this.createSwarmContext(diagnostic);
                try {
                  const association = await this.mutex.run(
                    swarmFsMutexKey(target.url),
                    () =>
                      setSwarmAssociation(
                        ctx,
                        target.url,
                        createAssociation(schema, appCid, argv),
                        replace,
                      ),
                  );
                  associations.push(association);
                  this.invalidateSwarmDirectory(target.url);
                } finally {
                  await this.finishSwarmContext(ctx);
                }
              }
              completed.push(targetLabel);
            } catch (cause) {
              throw new HostError(
                `Registry operation failed for ${targetLabel}: ${message(cause)}. Completed Swarms: ${completed.length ? completed.join(", ") : "(none)"}. Multiple Swarm edits are not atomic.`,
                cause instanceof HostError ? cause.exitCode : 1,
                cause instanceof HostError ? cause.code : "REGISTRY_FAILED",
                "publication",
              );
            }
          }
          return { associations };
        }
        const appCid = await this.resolveBindingAppCid(
          appRaw,
          url,
          diagnostic,
          signal,
          {
            ...(explicitLocalCid !== undefined ? { explicitLocalCid } : {}),
            ...(getFallbackSnapshotCid ? { getFallbackSnapshotCid } : {}),
          },
        );
        const association = await this.mutex.run(swarmFsMutexKey(url), () =>
          this.withSwarmContext(
            (ctx) =>
              setSwarmAssociation(
                ctx,
                url,
                createAssociation(schema, appCid, argv),
                replace,
              ),
            diagnostic,
          ),
        );
        this.invalidateSwarmDirectory(url);
        return association;
      } finally {
        await owner?.release();
      }
    }

    if (kind === "skill") {
      const skillRaw = requireString(body, "skill");
      const globalFlag = optionalBoolean(body, "global") ?? false;
      const typesRaw = optionalStringArray(body, "types") ?? [];
      const replace = optionalBoolean(body, "replace") ?? false;
      const types = typesRaw.map((schema) =>
        this.state.resolve(schemaAlias(schema), true),
      );
      return this.mutex.run(swarmFsMutexKey(url), () =>
        this.withSwarmContext(async (ctx) => {
          const localSkill = !parseNameReference(skillRaw)
            ? await resolveLocalBundleInput(skillRaw)
            : undefined;
          let owner: Ownership | undefined;
          try {
            let skillCid: string;
            if (localSkill) {
              const store = await this.getStore();
              const session = `skills-set:${randomUUID()}`;
              owner = await Ownership.create(
                this.state,
                store,
                `skills-set:${randomUUID()}`,
                session,
              );
              skillCid = await snapshotLocalBundle(localSkill, owner, session, {
                diagnostic: (text) => {
                  diagnostic(text);
                },
              });
            } else if (parseNameReference(skillRaw)) {
              skillCid = (
                await resolveReference(
                  ctx,
                  skillRaw,
                  url,
                  (ref) => this.state.resolve(ref),
                  false,
                )
              ).cid;
            } else {
              skillCid = this.state.resolve(skillRaw);
            }
            const result = await setSwarmSkill(ctx, url, {
              skillCid,
              global: globalFlag,
              types,
              replace,
            });
            this.invalidateSwarmDirectory(url);
            return result;
          } finally {
            await owner?.release();
          }
        }, diagnostic),
      );
    }

    const path = requireString(body, "path");
    const expect = optionalString(body, "expect");
    const replace = optionalBoolean(body, "replace");
    const validator = optionalString(body, "validator");

    if (expect !== undefined && replace) {
      syntax("Options expect and replace are mutually exclusive.");
    }
    if (Object.hasOwn(body, "source")) {
      const source = requireString(body, "source");
      if (validator !== undefined)
        syntax(
          "Source bindings validate a Content Bundle; validator is only supported with cid.",
        );
      return this.mutex.run(swarmFsMutexKey(url), () =>
        this.withSwarmContext(
          (ctx) =>
            bindPublicationSource(ctx, source, {
              kind: "fs",
              swarm: url,
              name: path,
              ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
              ...(replace !== undefined ? { replace } : {}),
              signal,
            }),
          diagnostic,
        ),
      );
    }
    const cid = exactCid(requireString(body, "cid"));

    if (validator === "template") {
      const store = await this.getStore();
      await inspectTemplate(store, cid);
    } else if (validator === "app") {
      const store = await this.getStore();
      const bundle = await openBundle(CID.parse(cid), {
        resolveCid: (key) => store.block.get(key.toString()),
      });
      if (bundle.schemaKey !== appSchemaCid.toString()) {
        throw new HostError(
          `Expected an App Bundle (${appSchemaCid.toString()}), got ${bundle.schemaKey}.`,
          2,
          "INVALID_APP_BUNDLE",
          "validation",
        );
      }
    } else if (validator === "bundle") {
      const store = await this.getStore();
      await openBundle(CID.parse(cid), {
        resolveCid: (key) => store.block.get(key.toString()),
      });
    } else if (validator !== undefined) {
      syntax(`Unknown validator "${validator}".`);
    }

    return this.mutex.run(swarmFsMutexKey(url), () =>
      this.withSwarmContext(
        (ctx) =>
          setSwarmFsPath(ctx, url, path, cid, {
            ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
            ...(replace !== undefined ? { replace } : {}),
          }),
        diagnostic,
      ),
    );
  }

  private async handleSwarmFsRm(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const swarm = requireSwarmParam(body);
    const resolvedSwarmTarget = await this.resolveTargetSwarm(swarm);
    const kind = optionalString(body, "kind") ?? "fs";

    if (resolvedSwarmTarget.kind === "hub") {
      if (kind === "fs") {
        const path = requireString(body, "path");
        const expect = optionalString(body, "expect");
        return await this.hubManager.fsRm(resolvedSwarmTarget.entry.alias, {
          path,
          ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
        });
      }
      if (kind === "register") {
        const schemaRaw = requireString(body, "schema");
        const schema = this.state.resolve(schemaAlias(schemaRaw), true);
        const res = await this.hubManager.removeBinding(
          resolvedSwarmTarget.entry.alias,
          { schemaCid: schema },
        );
        this.invalidateSwarmDirectory(resolvedSwarmTarget.entry.url);
        return res;
      }
      throw new HostError(
        `Operation "${kind}" removal is not supported on Remote Hub Swarms yet.`,
        1,
        "UNSUPPORTED_OPERATION",
        "hub",
      );
    }

    const url = resolvedSwarmTarget.url;

    if (kind === "template") {
      const name = requireString(body, "name");
      const expect = requireString(body, "expect");
      return this.mutex.run(swarmFsMutexKey(url), () =>
        this.withSwarmContext(
          (ctx) => removeSwarmTemplate(ctx, url, name, expect),
          diagnostic,
        ),
      );
    }

    if (kind === "register") {
      const schemaRaw = requireString(body, "schema");
      const schema = this.state.resolve(schemaAlias(schemaRaw), true);
      return this.mutex.run(swarmFsMutexKey(url), () =>
        this.withSwarmContext(async (ctx) => {
          const removed = await removeSwarmAssociation(ctx, url, schema);
          this.invalidateSwarmDirectory(url);
          return { removed };
        }, diagnostic),
      );
    }

    if (kind === "skill") {
      const globalName = optionalString(body, "globalName");
      const typesRaw = optionalStringArray(body, "types") ?? [];
      const types = typesRaw.map((schema) =>
        this.state.resolve(schemaAlias(schema), true),
      );
      return this.mutex.run(swarmFsMutexKey(url), () =>
        this.withSwarmContext(async (ctx) => {
          const removed = await removeSwarmSkill(ctx, url, {
            ...(globalName !== undefined ? { globalName } : {}),
            types,
          });
          this.invalidateSwarmDirectory(url);
          return removed;
        }, diagnostic),
      );
    }

    const path = requireString(body, "path");
    const expect = optionalString(body, "expect");
    return this.mutex.run(swarmFsMutexKey(url), () =>
      this.withSwarmContext(
        (ctx) =>
          removeSwarmFsPath(ctx, url, path, {
            ...(expect !== undefined ? { expect: exactCid(expect) } : {}),
          }),
        diagnostic,
      ),
    );
  }

  private async handleSwarmSearch(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const swarmsParam = optionalStringArray(body, "swarms");
    const singleSwarm = optionalString(body, "swarm");
    if (!swarmsParam?.length && (!singleSwarm || !singleSwarm.trim())) {
      syntax(
        "Explicit swarm parameter is required; daemon has no implicit current swarm.",
      );
    }
    const candidateRefs = swarmsParam?.length
      ? swarmsParam
      : [singleSwarm!.trim()];

    const q = optionalString(body, "q") ?? "";
    const prefix = optionalString(body, "prefix");
    const kind = optionalString(body, "kind") as
      "all" | "bundle" | "dir" | "file" | undefined;
    const schemaCid = optionalString(body, "schemaCid");
    const limitRaw = body.limit;
    const offsetRaw = body.offset;
    const limit =
      limitRaw === undefined
        ? undefined
        : typeof limitRaw === "number"
          ? limitRaw
          : typeof limitRaw === "string"
            ? /^\d+$/.test(limitRaw)
              ? Number(limitRaw)
              : Number.NaN
            : syntax('Field "limit" must be a number.');
    const offset =
      offsetRaw === undefined
        ? undefined
        : typeof offsetRaw === "number"
          ? offsetRaw
          : typeof offsetRaw === "string"
            ? /^\d+$/.test(offsetRaw)
              ? Number(offsetRaw)
              : Number.NaN
            : syntax('Field "offset" must be a number.');
    const refresh = optionalBoolean(body, "refresh");

    const resolvedHubs = new Map<string, HubSwarmEntry>();
    const nonHubRefs: string[] = [];
    for (const ref of candidateRefs) {
      const hubEntry = await this.hubManager.resolve(ref);
      if (hubEntry) {
        resolvedHubs.set(ref, hubEntry);
      } else {
        nonHubRefs.push(ref);
      }
    }

    const searchOptions: Parameters<typeof searchNames>[3] = {};
    if (prefix !== undefined) searchOptions.prefix = prefix;
    if (kind !== undefined) searchOptions.kind = kind;
    if (schemaCid !== undefined) searchOptions.schemaCid = schemaCid;
    if (limit !== undefined) searchOptions.limit = limit;
    if (offset !== undefined) searchOptions.offset = offset;

    if (resolvedHubs.size === 0) {
      const allRegistered = this.state.allSwarms();
      const scope = candidateRefs.map((ref) => {
        const url = this.state.resolveSwarm(ref);
        const found = allRegistered.find((entry) => entry.cid === url);
        return found
          ? {
              cid: found.cid,
              alias: found.alias,
              ...(found.local ? { local: true as const } : {}),
            }
          : { cid: url, alias: null };
      });
      const ctx = await this.createSwarmContext(diagnostic, {
        forceRefresh: refresh,
      });
      try {
        return Object.keys(searchOptions).length
          ? await searchNames(ctx, q, scope, searchOptions)
          : await searchNames(ctx, q, scope);
      } finally {
        await this.finishSwarmContext(ctx);
      }
    }

    const validated = validateSearchParams({ q, ...searchOptions });
    const allRegistered = this.state.allSwarms();
    const matches: Array<{
      swarm: string;
      alias: string | null;
      name: string;
      reference: string;
      targetCid: string;
      kind?: "bundle" | "dir" | "file";
      bundle?: {
        title: string;
        description: string;
        schemaCid: string;
      };
    }> = [];
    const searched: Array<Record<string, unknown>> = [];

    if (nonHubRefs.length > 0) {
      const scope = nonHubRefs.map((ref) => {
        const url = this.state.resolveSwarm(ref);
        const found = allRegistered.find((entry) => entry.cid === url);
        return found
          ? {
              cid: found.cid,
              alias: found.alias,
              ...(found.local ? { local: true as const } : {}),
            }
          : { cid: url, alias: null };
      });
      const ctx = await this.createSwarmContext(diagnostic, {
        forceRefresh: refresh,
      });
      try {
        const localRes = Object.keys(searchOptions).length
          ? await searchNames(ctx, q, scope, searchOptions)
          : await searchNames(ctx, q, scope);
        matches.push(...localRes.matches);
        searched.push(...localRes.swarms);
      } finally {
        await this.finishSwarmContext(ctx);
      }
    }

    for (const ref of candidateRefs) {
      const hubEntry = resolvedHubs.get(ref);
      if (!hubEntry) continue;
      const hubRes = await this.hubManager.withVerifiedFsStore(
        hubEntry,
        signal,
        async ({ store, fsRootCid, source, prefetchBlocks }) => {
          const freshEntry =
            (await this.hubManager.resolve(hubEntry.alias)) ?? hubEntry;
          const indexKey = hubSearchIndexKey(freshEntry);
          const rootStr = fsRootCid.toV1().toString();
          await indexV7UnixfsSwarm(this.state, store, indexKey, rootStr, {
            skipRootFiles: HUB_ROOT_METADATA_FILES,
            ...(signal ? { signal } : {}),
            ...(prefetchBlocks ? { prefetchBlocks } : {}),
          });
          const queryResult = queryLocalSearchIndex(
            this.state,
            indexKey,
            validated,
          );
          if (!queryResult) {
            throw new HostError("Hub Swarm search index is unavailable.");
          }
          return {
            entry: freshEntry,
            rootStr,
            source,
            queryResult,
          };
        },
        ...(refresh !== undefined ? [{ refresh }] : []),
      );
      searched.push({
        configUrl: hubRes.entry.url,
        source: hubRes.source === "network" ? "network" : "cache",
        root: hubRes.rootStr,
        valueCid: hubRes.entry.lastHeadCid ?? hubRes.rootStr,
        verifiedAt: hubRes.queryResult.indexedAt,
        headCid: hubRes.queryResult.headCid,
        indexedAt: hubRes.queryResult.indexedAt,
        offset: hubRes.queryResult.offset,
        limit: hubRes.queryResult.limit,
        total: hubRes.queryResult.total,
        hasMore: hubRes.queryResult.hasMore,
        nextOffset: hubRes.queryResult.nextOffset,
      });
      for (const item of hubRes.queryResult.matches) {
        matches.push({
          swarm: hubRes.entry.url,
          alias: hubRes.entry.alias,
          name: item.path,
          reference: formatNameReference(hubRes.entry.alias, item.path),
          targetCid: item.cid,
          kind: item.kind,
          ...(item.bundle ? { bundle: item.bundle } : {}),
        });
      }
    }

    return { matches, swarms: searched };
  }

  private async handleSwarmGovernance(
    action: string,
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    switch (action) {
      case "profile": {
        const swarm = optionalString(body, "swarm");
        if (swarm) throw retiredLegacySwarmError("swarm profile");
        const ctx = await this.createSwarmContext(diagnostic, {
          includeSecrets: false,
        });
        try {
          const name = optionalString(body, "name");
          const description = optionalString(body, "description");
          const updated = await updateAccountProfile(
            ctx,
            defined({ name, description }),
          );
          this.onSwarmChange?.();
          return updated;
        } finally {
          await this.finishSwarmContext(ctx);
        }
      }
      default:
        throw new HostError(
          `Unknown swarm governance action "${action}".`,
          2,
          "UNKNOWN_ACTION",
          "swarm",
        );
    }
  }

  // ---- Runs domain handlers ----

  private async resolveScopedTarget(
    runId: string,
    spec: EmbedSessionTargetSpec,
    signal: AbortSignal,
  ): Promise<ResolvedOpenTarget> {
    const denied = new EmbedSessionError(
      "EMBED_FORBIDDEN",
      "Target or App is outside the permitted scope.",
    );
    signal.throwIfAborted();
    const run = this.activeRuns.get(runId);
    if (
      !run ||
      run.finished ||
      !run.handler.grantedCapabilities.has(IPAB_EMBED_CAPABILITY) ||
      !run.handler.resolveBundleReference
    )
      throw denied;
    const store = run.handler.store;
    try {
      const selected = await this.resolveTargetSwarm(
        run.selectedSwarm ?? LOCAL_SWARM_ALIAS,
      );
      const named = spec.target.startsWith("ipab://")
        ? parseNameReference(spec.target)
        : null;
      if (named) {
        if (!named.swarm && !spec.swarm) throw denied;
      } else if (CID.parse(spec.target).toV1().toString() !== spec.target)
        throw denied;
      for (const ref of [spec.swarm, named?.swarm]) {
        if (ref && (await this.resolveTargetSwarm(ref)).url !== selected.url)
          throw denied;
      }
      const path = named
        ? normalizeSwarmFsPath(named.name, { allowRoot: true }).path
        : null;
      const uri =
        path === null
          ? null
          : formatNameReference(
              selected.kind === "hub"
                ? selected.entry.alias
                : selected.kind === "local"
                  ? LOCAL_SWARM_ALIAS
                  : selected.url,
              path,
            );
      const resolved = await run.handler.resolveBundleReference(
        uri ?? spec.target,
        signal,
        selected.url,
      );
      if (resolved.swarm && resolved.swarm !== selected.url) throw denied;
      const bundleCid = CID.parse(resolved.cid).toV1().toString();
      const { schemaKey: inputSchema } = await validatedBundle(
        bundleCid,
        store,
        run.owner,
        signal,
      );
      let appCid = spec.appCid;
      if (!appCid) {
        const lookup = await this.createSwarmContext(() => {});
        try {
          const binding =
            selected.kind === "hub"
              ? await this.hubManager.resolveBinding(
                  selected.entry.alias,
                  inputSchema,
                  { signal },
                )
              : await swarmAssociation(
                  lookup,
                  selected.url,
                  inputSchema,
                  "local-first",
                );
          if (!binding)
            throw new EmbedSessionError(
              "EMBED_NO_APP_BOUND",
              "No App is bound to the input Schema.",
            );
          if (binding.argv.length !== 1 || binding.argv[0] !== "%")
            throw denied;
          appCid = binding.appCid;
          if (selected.kind === "hub")
            await this.hubManager.bridgeCidToStore(
              selected.entry,
              appCid,
              store,
              { signal },
            );
        } finally {
          await this.finishSwarmContext(lookup);
        }
      } else {
        if (CID.parse(appCid).toV1().toString() !== appCid) throw denied;
        const appRef = await run.handler.resolveBundleReference(
          appCid,
          signal,
          selected.url,
        );
        if (
          appRef.cid !== appCid ||
          (appRef.swarm && appRef.swarm !== selected.url)
        )
          throw denied;
      }
      appCid = CID.parse(appCid).toV1().toString();
      const configuredConsole = this.configuredConsoleCid();
      const canonicalConsole = configuredConsole
        ? CID.parse(configuredConsole).toV1().toString()
        : null;
      if (canonicalConsole !== null && appCid === canonicalConsole)
        throw denied;
      const app = await this.validatedAppCache.load(
        appCid,
        store,
        run.owner,
        signal,
      );
      if (!app.supportedSchemas.has(inputSchema)) throw denied;
      const parentOpenTarget = run.openTarget;
      const writable =
        !spec.readOnly &&
        path !== null &&
        parentOpenTarget?.writable === true &&
        parentOpenTarget.path === path &&
        parentOpenTarget.swarmUrl === selected.url &&
        (parentOpenTarget.baseCid === bundleCid ||
          (parentOpenTarget.isArtifact === true && run.inputCid === bundleCid));
      signal.throwIfAborted();
      return Object.freeze({
        kind: uri ? "uri" : "cid",
        targetLabel: uri ?? bundleCid,
        normalizedTarget: uri ?? bundleCid,
        bundleCid,
        inputSchema,
        appCid,
        swarmUrl: selected.url,
        openTarget:
          writable && uri && path
            ? Object.freeze({
                uri,
                path,
                swarmUrl: selected.url,
                writable,
                initialCid: parentOpenTarget.baseCid,
                ...(parentOpenTarget.isArtifact ? { isArtifact: true } : {}),
              })
            : null,
        reuseKey: `scoped:${JSON.stringify([this.generation, runId, selected.url, path, bundleCid, inputSchema, appCid, ["%"], spec.readOnly, writable])}`,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (
        run.controller.signal.aborted ||
        this.activeRuns.get(runId)?.finished !== false
      )
        throw new EmbedSessionError(
          "EMBED_REVOKED",
          "The embedding run ended.",
        );
      if (
        (error instanceof HostError && error.code === "CANCELLED") ||
        (error instanceof Error && error.name === "AbortError")
      )
        throw error;
      if (error instanceof EmbedSessionError) throw error;
      throw denied;
    }
  }

  private async retainEmbedSave(
    parentId: string,
    childId: string,
    cid: string,
    live: () => boolean,
    verified: () => void,
    retrying: boolean,
  ): Promise<void> {
    const parent = this.activeRuns.get(parentId);
    const child = this.activeRuns.get(childId);
    const failure = new EmbedSessionError(
      "EMBED_SAVE_FAILED",
      "Saved Bundle could not be handed to the parent.",
    );
    if (
      !parent ||
      !child ||
      !child.derived.has(cid) ||
      (!retrying && child.openTarget?.writable && child.cas?.cid !== cid)
    )
      throw failure;
    const check = () => {
      if (!live() || parent.finished || child.finished)
        throw new EmbedSessionError(
          "EMBED_REVOKED",
          "Save attachment was released.",
        );
    };
    check();
    const signal = parent.controller.signal;
    const content = await validatedBundle(
      cid,
      child.handler.store,
      child.owner,
      signal,
    );
    if (content.schemaKey !== child.inputSchema) throw failure;
    // Ownership.retain short-circuits roots already held by this run. Rewalk
    // the whole DAG in a fresh scope, including untouched attachment blocks.
    const reader = child.handler.store.scope();
    try {
      await reader.prepare(cid, { signal });
    } finally {
      await reader.close();
    }
    check();
    verified();
    if (!parent.retained.has(cid)) {
      if (parent.handler.store !== child.handler.store)
        await copyReachableBlocks(
          child.handler.store,
          parent.handler.store,
          CID.parse(cid),
          signal,
        );
      check();
      await validatedBundle(cid, parent.handler.store, parent.owner, signal);
      check();
      parent.retained.add(cid);
    }
  }

  private async handleRunPrepare(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
    preResolved?: ResolvedOpenTarget,
    managed = false,
  ): Promise<unknown> {
    const origin = optionalString(body, "origin");
    if (origin !== "open" && origin !== "exec") {
      syntax('Field "origin" must be "open" or "exec".');
    }
    const history =
      optionalBoolean(body, "history") ??
      Boolean(this.configValue("history.enabled"));
    const retain =
      optionalBoolean(body, "retain") ??
      this.configValue("output.retention") === "history";
    const log = optionalBoolean(body, "log") ?? false;
    if (log && !history) {
      throw new HostError("Execution logging requires history.enabled=true.");
    }
    const raw = optionalBoolean(body, "raw") ?? false;
    const refresh = optionalBoolean(body, "refresh");
    const enableChannels = optionalBoolean(body, "enableChannels") ?? false;

    const swarm = optionalString(body, "swarm");
    const swarmExplicit =
      optionalBoolean(body, "swarmExplicit") ?? swarm !== undefined;
    const rawTarget = optionalString(body, "target");
    let appCid = optionalString(body, "appCid");
    const appLocalFallbackPath = optionalString(body, "appLocalFallbackPath");
    let argv = optionalStringArray(body, "argv") ?? [];
    let inputSchema = optionalString(body, "inputSchema");

    const store = await this.getStore();
    await recoverInactive(this.state, storeFactoryFor(store));

    const id = randomUUID();
    const session = `ipab-output:${this.state.identity}:${id}`;
    const owner = await Ownership.create(
      this.state,
      store,
      `run:${id}`,
      session,
    );
    const controller = new AbortController();
    const output = new OutputSpace(store, owner, session, controller.signal);
    const directory = join(this.state.directory, "runtime", id);
    const entryPath = join(directory, "app.cjs");
    let directoryCreated = false;
    let entryCreated = false;
    let localInputUsed = false;
    let resolvedAppCidForHistory: string | undefined;
    const startedAt = new Date().toISOString();

    const cleanupOnFailure = async (cause: unknown) => {
      if (entryCreated) await unlink(entryPath).catch(() => {});
      if (directoryCreated) await rmdir(directory).catch(() => {});
      if (history && resolvedAppCidForHistory) {
        const failedRecord: RunRecord = {
          id,
          origin,
          appCid: resolvedAppCidForHistory,
          argv,
          startedAt,
          endedAt: new Date().toISOString(),
          status: "failed",
          outputCid: null,
          appExitCode: null,
          error: {
            phase: cause instanceof HostError ? cause.phase : "validation",
            code: cause instanceof HostError ? cause.code : "OPERATION_FAILED",
            message: message(cause),
          },
          retention: { owned: false, state: "none" },
        };
        await saveHistory(this.state, store, failedRecord, retain).catch(
          () => {},
        );
      }
      await owner.release().catch(() => {});
    };

    const swarmCtx = await this.createSwarmContext(diagnostic, {
      forceRefresh: refresh,
    });

    try {
      signal.throwIfAborted();

      // Resolve target if origin === "open"
      const explicitAppOverride = Boolean(appCid);
      let resolvedTargetCid: string | undefined;
      let preparedOpenTarget: PreparedOpenTarget | null = null;
      let resolvedLocalPath: string | null = null;
      let openTargetSwarmRef: string | undefined;
      if (origin === "open" && preResolved) {
        resolvedTargetCid = preResolved.bundleCid;
        appCid = preResolved.appCid;
        if (preResolved.inputSchema !== undefined) {
          inputSchema = preResolved.inputSchema;
        }
        preparedOpenTarget = preResolved.openTarget;
        localInputUsed = preResolved.kind === "local";
        if (preResolved.kind === "local") {
          resolvedLocalPath = preResolved.normalizedTarget;
        }
        await owner.retain([resolvedTargetCid], signal);
        if (!argv.length) {
          argv = [resolvedTargetCid];
        }
      } else if (origin === "open" && rawTarget) {
        let localInput: Awaited<ReturnType<typeof resolveLocalBundleInput>>;
        if (rawTarget.startsWith("/") && !rawTarget.startsWith("//") && swarm) {
          try {
            localInput = await resolveLocalBundleInput(rawTarget);
          } catch (cause) {
            if (
              !(cause instanceof HostError) ||
              !cause.message.includes("does not exist")
            ) {
              throw cause;
            }
            localInput = undefined;
          }
        } else {
          localInput = await resolveLocalBundleInput(rawTarget);
        }
        let effectiveTarget = rawTarget;
        if (!localInput) {
          effectiveTarget = stripIpabUriTrailingSlash(rawTarget);
          if (effectiveTarget.startsWith("/") && swarm) {
            const normalizedPath = normalizeSwarmFsPath(effectiveTarget, {
              allowRoot: true,
            });
            effectiveTarget = formatNameReference(swarm, normalizedPath.path);
          }
        }
        const named = localInput
          ? undefined
          : parseNameReference(effectiveTarget);
        const explicitSwarmTarget = swarm
          ? await this.resolveTargetSwarm(swarm)
          : undefined;
        const candidateSwarmRef = named?.swarm ?? swarm;
        openTargetSwarmRef = named?.swarm;
        const resolvedSwarmTarget = candidateSwarmRef
          ? named?.swarm
            ? await this.resolveTargetSwarm(named.swarm)
            : explicitSwarmTarget
          : undefined;
        const fallbackSwarmUrl =
          explicitSwarmTarget && explicitSwarmTarget.kind !== "hub"
            ? explicitSwarmTarget.url
            : undefined;
        const registrySwarm = resolvedSwarmTarget?.url;
        let resolvedOuterTargetCid: string | undefined;
        if (localInput) {
          localInputUsed = true;
          resolvedLocalPath = localInput.path;
          resolvedTargetCid = await snapshotLocalBundle(
            localInput,
            owner,
            session,
            {
              signal,
              diagnostic: (text) => {
                diagnostic(text);
              },
            },
          );
        } else if (
          resolvedSwarmTarget?.kind === "hub" &&
          !isBuiltinReference(effectiveTarget)
        ) {
          if (named) {
            const resolved = await this.hubManager.resolvePath(
              resolvedSwarmTarget.entry.alias,
              named.name,
              {
                ...(refresh !== undefined ? { refresh } : {}),
                signal,
              },
            );
            const unwrapped = await this.resolveHubOpenCid(
              resolvedSwarmTarget.entry,
              resolved.cid,
              store,
              raw,
              signal,
            );
            resolvedOuterTargetCid = unwrapped.targetCid;
            resolvedTargetCid = unwrapped.cid;
          } else {
            const bareCid = tryParseCid(effectiveTarget);
            if (bareCid) {
              await this.hubManager.bridgeCidToStore(
                resolvedSwarmTarget.entry,
                bareCid,
                store,
                { signal },
              );
              resolvedTargetCid = bareCid;
            } else {
              const resolved = await this.hubManager.resolvePath(
                resolvedSwarmTarget.entry.alias,
                effectiveTarget,
                {
                  ...(refresh !== undefined ? { refresh } : {}),
                  signal,
                },
              );
              const unwrapped = await this.resolveHubOpenCid(
                resolvedSwarmTarget.entry,
                resolved.cid,
                store,
                raw,
                signal,
              );
              resolvedOuterTargetCid = unwrapped.targetCid;
              resolvedTargetCid = unwrapped.cid;
            }
          }
        } else {
          const resolved = await resolveReference(
            swarmCtx,
            effectiveTarget,
            fallbackSwarmUrl,
            (localRef) => this.state.resolve(localRef),
            raw,
            "local-first",
          );
          resolvedOuterTargetCid = CID.parse(resolved.targetCid)
            .toV1()
            .toString();
          resolvedTargetCid = resolved.cid;
        }
        const content = await validatedBundle(
          resolvedTargetCid,
          swarmCtx.store,
          owner,
        );
        inputSchema ??= content.schemaKey;

        if (named && resolvedTargetCid) {
          const openSwarmTarget =
            resolvedSwarmTarget ??
            (await this.resolveTargetSwarm(
              named.swarm ?? swarm ?? LOCAL_SWARM_ALIAS,
            ));
          const canonicalSwarmUrl = openSwarmTarget.url;
          const normalizedFs = normalizeSwarmFsPath(named.name, {
            allowRoot: true,
          });
          const canonicalPath = normalizedFs.isRoot
            ? "/"
            : `/${normalizedFs.path}`;
          const swarmAlias =
            openSwarmTarget.kind === "hub"
              ? openSwarmTarget.entry.alias
              : isLocalSwarm(canonicalSwarmUrl)
                ? LOCAL_SWARM_ALIAS
                : (this.state
                    .allSwarms()
                    .find((entry) => entry.cid === canonicalSwarmUrl)?.alias ??
                  canonicalSwarmUrl);
          const uri = `ipab://${swarmAlias}${canonicalPath}`;
          let writable = false;
          if (!normalizedFs.isRoot) {
            if (openSwarmTarget.kind === "hub") {
              try {
                const stat = await this.hubManager.fsStat(
                  openSwarmTarget.entry.alias,
                  { path: normalizedFs.path, signal },
                );
                writable =
                  (stat.kind === "file" || stat.isBundle === true) &&
                  !normalizedFs.path.startsWith(".");
              } catch {
                writable = false;
              }
            } else {
              try {
                const stat = await statSwarmFsPath(
                  swarmCtx,
                  canonicalSwarmUrl,
                  normalizedFs.path,
                  { mode: "local-first" },
                );
                writable = !stat.readOnly && !stat.virtual;
              } catch {
                writable = false;
              }
            }
          }
          const canonicalBundleCid = CID.parse(resolvedTargetCid)
            .toV1()
            .toString();
          const initialTargetCid = resolvedOuterTargetCid ?? canonicalBundleCid;
          const isArtifact = !raw && initialTargetCid !== canonicalBundleCid;
          preparedOpenTarget = {
            uri,
            swarmUrl: canonicalSwarmUrl,
            path: normalizedFs.path,
            writable,
            initialCid: initialTargetCid,
            ...(isArtifact ? { isArtifact: true } : {}),
          };
        }

        if (!appCid) {
          if (!registrySwarm)
            throw new HostError(
              "Open requires a selected Swarm to resolve the bound App. Select a Swarm or specify an explicit App.",
            );
          let association: Association | undefined;
          if (resolvedSwarmTarget.kind === "hub") {
            association = await this.hubManager.resolveBinding(
              resolvedSwarmTarget.entry.alias,
              inputSchema,
              { signal },
            );
            if (association) {
              await this.hubManager.bridgeCidToStore(
                resolvedSwarmTarget.entry,
                association.appCid,
                swarmCtx.store,
                { signal },
              );
            } else {
              association = await swarmAssociation(
                swarmCtx,
                LOCAL_SWARM_URL,
                inputSchema,
                "local-first",
              );
            }
          } else {
            association = await swarmAssociation(
              swarmCtx,
              registrySwarm,
              inputSchema,
              "local-first",
            );
          }
          if (!association) {
            throw new HostError(
              `No App registered for Schema ${inputSchema} in Swarm ${registrySwarm}. Use ipab register set ${inputSchema} APP_CID --swarm ${registrySwarm} or ipab exec.`,
              1,
              "NO_ASSOCIATION",
              "validation",
            );
          }
          if (association.argv.length !== 1 || association.argv[0] !== "%") {
            throw new HostError(
              "Custom per-association argv is unsupported; adapt the App to accept only the content CID or use ipab exec APP_CID ARGS.",
            );
          }
          appCid = association.appCid;
        }
        if (!argv.length) {
          argv = [resolvedTargetCid];
        }
      }

      if (!appCid) {
        syntax(
          'Field "appCid" is required for exec (or open without registration).',
        );
      }

      if (origin === "exec" || (explicitAppOverride && !preResolved)) {
        const effectiveAppSwarm = swarmExplicit
          ? swarm
          : (openTargetSwarmRef ?? swarm);
        const resolvedApp = await this.resolveAppReference({
          app: appCid,
          ...(effectiveAppSwarm !== undefined
            ? { swarm: effectiveAppSwarm }
            : {}),
          swarmExplicit,
          allowLocalSwarmFallback: true,
          ...(appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath }
            : {}),
          ...(refresh !== undefined ? { refresh } : {}),
          raw,
          signal,
          diagnostic,
          context: swarmCtx,
          store,
          owner,
          snapshotSession: session,
        });
        if (!resolvedApp.cid) {
          throw new HostError(
            `Unable to resolve App reference "${appCid}".`,
            1,
            "NOT_FOUND",
            "validation",
          );
        }
        if (resolvedApp.localInputUsed) {
          localInputUsed = true;
        }
        appCid = resolvedApp.cid;
      } else {
        appCid = exactCid(appCid);
      }

      resolvedAppCidForHistory = appCid;
      const app = await this.validatedAppCache.load(
        appCid,
        swarmCtx.store,
        owner,
        signal,
      );
      if (origin === "open" && !app.supportedSchemas.has(inputSchema ?? "")) {
        throw new HostError(
          `Registered App ${appCid} does not declare support for Schema ${inputSchema ?? "(missing)"}. Rebuild the App with this complete definition in ipab.yaml supportedSchemas and update its pin/register association, or use ipab exec explicitly.`,
          1,
          "APP_SCHEMA_UNSUPPORTED",
          "validation",
        );
      }

      const runtimeDir = join(this.state.directory, "runtime");
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      await mkdir(directory, { mode: 0o700 });
      directoryCreated = true;
      await writeFile(entryPath, app.source, { flag: "wx", mode: 0o600 });
      entryCreated = true;

      const selection =
        preResolved?.swarmUrl ?? preparedOpenTarget?.swarmUrl ?? swarm;
      const selectedSwarmTarget = selection
        ? await this.resolveTargetSwarm(selection)
        : undefined;
      const resolveBundleRef = async (
        reference: string,
        reqSignal: AbortSignal,
        preferredSwarm?: string,
      ) => {
        reqSignal.throwIfAborted();
        const named = parseNameReference(reference);
        const refSwarmTarget = named?.swarm
          ? await this.resolveTargetSwarm(named.swarm)
          : preferredSwarm
            ? await this.resolveTargetSwarm(preferredSwarm)
            : selectedSwarmTarget;
        if (named && refSwarmTarget?.kind === "hub") {
          const resolved = await this.hubManager.resolvePath(
            refSwarmTarget.entry.alias,
            named.name,
            {
              ...(refresh !== undefined ? { refresh } : {}),
              signal: reqSignal,
            },
          );
          await this.hubManager.bridgeCidToStore(
            refSwarmTarget.entry,
            resolved.cid,
            store,
            { signal: reqSignal },
          );
          reqSignal.throwIfAborted();
          return {
            cid: resolved.cid,
            targetCid: resolved.cid,
            swarm: refSwarmTarget.url,
          };
        }
        const lookup = await this.createSwarmContext(diagnostic, {
          forceRefresh: refresh,
        });
        try {
          const targetSwarm =
            refSwarmTarget && refSwarmTarget.kind !== "hub"
              ? refSwarmTarget.url
              : undefined;
          const doResolve = (source: string | undefined) =>
            resolveReference(
              lookup,
              reference,
              source,
              (localRef) => this.state.resolve(localRef),
              false,
              "local-first",
            );
          let resolved;
          try {
            resolved = await doResolve(named ? targetSwarm : undefined);
          } catch (cause) {
            let failure: unknown = cause;
            for (
              let depth = 0;
              depth < 8 && failure instanceof ContentBundleError;
              depth++
            ) {
              failure = failure.cause;
            }
            if (
              named ||
              !targetSwarm ||
              !(failure instanceof ContentError) ||
              failure.code !== "missing_block"
            ) {
              throw cause;
            }
            reqSignal.throwIfAborted();
            resolved = await doResolve(targetSwarm);
          }
          reqSignal.throwIfAborted();
          return {
            ...resolved,
            ...(targetSwarm ? { swarm: targetSwarm } : {}),
          };
        } finally {
          await this.finishSwarmContext(lookup);
        }
      };

      const consoleGrant = createConsoleGrant({
        runId: id,
        appCid,
        currentConfiguredConsoleCid: this.configuredConsoleCid(),
        generation: this.generation,
      });
      const resolveConsoleParentSessionId = (): string => {
        const session = this.sessionRegistry.findSessionByRunId(id);
        if (!session) {
          throw new EmbedSessionError(
            "EMBED_SESSION_UNAVAILABLE",
            `No active System Console session is bound to run "${id}".`,
            { runId: id },
          );
        }
        return session.sessionId;
      };
      const consoleHandlers = consoleGrant
        ? {
            query: (request: unknown, reqSignal: AbortSignal) =>
              this.systemConsole.query(consoleGrant, request, reqSignal),
            refresh: (request: unknown, reqSignal: AbortSignal) =>
              this.systemConsole.refresh(consoleGrant, request, reqSignal),
            closePreview: (request: unknown, reqSignal: AbortSignal) =>
              this.systemConsole.closePreview(consoleGrant, request, reqSignal),
            closeCommit: (request: unknown, reqSignal: AbortSignal) =>
              this.systemConsole.closeCommit(consoleGrant, request, reqSignal),
            setSessionNote: (request: unknown, reqSignal: AbortSignal) =>
              this.systemConsole.setSessionNote(
                consoleGrant,
                request,
                reqSignal,
              ),
            embedOpen: (request: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              this.systemConsole.assertEmbedAuthorized(consoleGrant);
              return this.sessionRegistry.embedManager.openEmbed(
                resolveConsoleParentSessionId(),
                request as EmbedSessionOpenRequest,
                { kind: "privileged-console" },
                reqSignal,
                () => this.sessionRegistry.isSessionEmbedCapable(id),
              );
            },
            embedDetach: (request: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              this.systemConsole.assertEmbedAuthorized(consoleGrant);
              return this.sessionRegistry.embedManager.detachEmbed(
                resolveConsoleParentSessionId(),
                request as EmbedDetachRequest,
              );
            },
            embedRpc: (request: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              this.systemConsole.assertEmbedAuthorized(consoleGrant);
              return this.sessionRegistry.embedManager.handleEmbedRpc(
                resolveConsoleParentSessionId(),
                request as EmbedRpcRequest,
              );
            },
            embedEvents: (request: unknown, reqSignal: AbortSignal) => {
              reqSignal.throwIfAborted();
              this.systemConsole.assertEmbedAuthorized(consoleGrant);
              return this.sessionRegistry.embedManager.pollEmbedEvents(
                resolveConsoleParentSessionId(),
                request as EmbedEventsRequest,
                reqSignal,
              );
            },
          }
        : undefined;
      const draftTarget =
        origin === "open"
          ? resolveOpenDraftTarget({
              openTarget: preparedOpenTarget,
              localPath: resolvedLocalPath,
              bundleCid: resolvedTargetCid ?? null,
            })
          : null;
      if (draftTarget) {
        if (this.runDraftTargets.size > 256) {
          const oldestKey = this.runDraftTargets.keys().next().value;
          if (oldestKey !== undefined) this.runDraftTargets.delete(oldestKey);
        }
        this.runDraftTargets.set(id, draftTarget);
      }
      const clearOpenDraftForTarget = async (): Promise<void> => {
        if (!draftTarget) return;
        this.state.deleteOpenDraft(draftTarget.targetKey);
        try {
          await this.handleSwarmFsRm(
            {
              kind: "fs",
              swarm: LOCAL_SWARM_ALIAS,
              path: draftTarget.draftPath,
            },
            diagnostic,
          );
        } catch (cause) {
          if (!(
            cause instanceof HostError && cause.code === "PATH_NOT_FOUND"
          )) {
            throw cause;
          }
        }
        this.sessionRegistry.notifyPendingDraft(id, null);
      };

      let lastReportedConfirmedCid: string | null = resolvedTargetCid
        ? CID.parse(resolvedTargetCid).toV1().toString()
        : null;
      const reportOpenSession = (
        report: unknown,
        reqSignal: AbortSignal,
      ): Promise<void> => {
        reqSignal.throwIfAborted();
        if (report && typeof report === "object" && !Array.isArray(report)) {
          const parsedReport = report as OpenSessionMetadataReportInput;
          this.sessionRegistry.reportOpenSessionMetadata(id, parsedReport);
          if (
            typeof parsedReport.confirmedCid === "string" &&
            parsedReport.confirmedCid.length > 0 &&
            parsedReport.confirmedCid !== lastReportedConfirmedCid &&
            parsedReport.dirty === false
          ) {
            lastReportedConfirmedCid = parsedReport.confirmedCid;
            void clearOpenDraftForTarget().catch(() => {});
          }
        }
        return Promise.resolve();
      };

      const liveOpenTarget: (PreparedOpenTarget & { baseCid: string }) | null =
        preparedOpenTarget
          ? { ...preparedOpenTarget, baseCid: preparedOpenTarget.initialCid }
          : null;
      const knownBundleCids = new Set<string>(
        resolvedTargetCid
          ? [CID.parse(resolvedTargetCid).toV1().toString()]
          : [],
      );
      const getOpenTarget = (
        reqSignal: AbortSignal,
      ): Promise<OpenTargetDescriptor | null> => {
        reqSignal.throwIfAborted();
        if (!liveOpenTarget) return Promise.resolve(null);
        return Promise.resolve({
          uri: liveOpenTarget.uri,
          writable: liveOpenTarget.writable,
          baseCid: liveOpenTarget.baseCid,
        });
      };
      const saveOpenTarget = async (
        params: { readonly cid: string; readonly expectCid: string },
        reqSignal: AbortSignal,
      ): Promise<SaveOpenTargetResult> => {
        reqSignal.throwIfAborted();
        if (!liveOpenTarget || !liveOpenTarget.writable) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "Current session does not have a writable open target.",
          );
        }
        let canonicalCid: string;
        let canonicalExpectCid: string;
        try {
          canonicalCid = CID.parse(params.cid).toV1().toString();
          canonicalExpectCid = CID.parse(params.expectCid).toV1().toString();
        } catch (cause) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "saveOpenTarget requires valid canonical CIDs.",
            { cause },
          );
        }
        if (!knownBundleCids.has(canonicalCid)) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            `Refusing to save CID "${canonicalCid}": CID was not opened or derived in this session.`,
          );
        }
        try {
          let savedTargetCid: string;
          if (liveOpenTarget.isArtifact === true) {
            const hubEntry = await this.hubManager.resolve(
              liveOpenTarget.swarmUrl,
            );
            if (hubEntry) {
              const newArtifactCid = await jsonBundle(
                store,
                artifactType,
                {
                  value: canonicalCid,
                  previous: canonicalExpectCid,
                  timestamp: new Date().toISOString(),
                },
                {
                  owner,
                  session: `save-artifact:${randomUUID()}`,
                  signal: reqSignal,
                  recoveryRequired: false,
                },
              );
              await this.hubManager.publishArtifact(hubEntry.alias, {
                path: liveOpenTarget.path,
                contentCid: canonicalCid,
                artifactCid: newArtifactCid,
                expect: canonicalExpectCid,
                sourceStore: store,
                signal: reqSignal,
              });
              savedTargetCid = CID.parse(newArtifactCid).toV1().toString();
            } else {
              const published = (await this.handleSwarmFsSet(
                {
                  kind: "publish",
                  swarm: liveOpenTarget.swarmUrl,
                  name: liveOpenTarget.path,
                  source: canonicalCid,
                  expect: canonicalExpectCid,
                },
                diagnostic,
                reqSignal,
              )) as { readonly cid: string };
              savedTargetCid = CID.parse(published.cid).toV1().toString();
            }
          } else {
            await this.handleSwarmFsSet(
              {
                kind: "fs",
                swarm: liveOpenTarget.swarmUrl,
                path: liveOpenTarget.path,
                cid: canonicalCid,
                expect: canonicalExpectCid,
              },
              diagnostic,
              reqSignal,
            );
            savedTargetCid = canonicalCid;
          }
          liveOpenTarget.baseCid = savedTargetCid;
          const active = this.activeRuns.get(id);
          if (active) active.cas = { cid: canonicalCid };
          lastReportedConfirmedCid = canonicalCid;
          this.sessionRegistry.notifyOpenTargetSaved(
            id,
            savedTargetCid,
            canonicalCid,
          );
          await clearOpenDraftForTarget().catch(() => {});
          return {
            status: "saved",
            uri: liveOpenTarget.uri,
            cid: savedTargetCid,
            previousCid: canonicalExpectCid,
          };
        } catch (cause) {
          if (isCasConflictError(cause)) {
            let remoteCid: string | null = null;
            const hubEntry = await this.hubManager.resolve(
              liveOpenTarget.swarmUrl,
            );
            if (hubEntry) {
              try {
                const stat = await this.hubManager.fsStat(hubEntry.alias, {
                  path: liveOpenTarget.path,
                  refresh: true,
                  signal: reqSignal,
                });
                remoteCid = stat.cid;
              } catch {
                // Path may have been removed concurrently; keep remoteCid = null.
              }
              if (remoteCid) {
                const resolvedRemoteCid = remoteCid;
                await this.resolveHubOpenCid(
                  hubEntry,
                  resolvedRemoteCid,
                  store,
                  false,
                  reqSignal,
                ).catch(() => {});
                await validatedBundle(
                  resolvedRemoteCid,
                  store,
                  owner,
                  reqSignal,
                ).catch(async () => {
                  await owner
                    .retain([resolvedRemoteCid], reqSignal)
                    .catch(() => {});
                });
              }
            } else {
              const refreshRemote = !isLocalSwarm(liveOpenTarget.swarmUrl);
              const lookup = await this.createSwarmContext(diagnostic, {
                forceRefresh: refreshRemote,
              });
              try {
                try {
                  const stat = await statSwarmFsPath(
                    lookup,
                    liveOpenTarget.swarmUrl,
                    liveOpenTarget.path,
                    {
                      mode: "local-first",
                      forceRefresh: refreshRemote,
                    },
                  );
                  remoteCid = stat.cid ?? null;
                } catch {
                  // Path may have been removed concurrently; keep remoteCid = null.
                }
                if (remoteCid) {
                  const resolvedRemoteCid = remoteCid;
                  await validatedBundle(
                    resolvedRemoteCid,
                    lookup.store,
                    owner,
                    reqSignal,
                  ).catch(async () => {
                    await owner
                      .retain([resolvedRemoteCid], reqSignal)
                      .catch(() => {});
                  });
                }
              } finally {
                await this.finishSwarmContext(lookup);
              }
            }
            return {
              status: "conflict",
              uri: liveOpenTarget.uri,
              baseCid: canonicalExpectCid,
              localCid: canonicalCid,
              remoteCid,
            };
          }
          throw new IpabAbiError("OPERATION_FAILED", message(cause), { cause });
        }
      };
      const saveOpenDraft = async (
        params: {
          readonly baseCid: string;
          readonly draftCid: string;
          readonly revision: number;
        },
        reqSignal: AbortSignal,
      ): Promise<SaveOpenDraftResult> => {
        reqSignal.throwIfAborted();
        if (!draftTarget) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "Current session does not support open draft persistence.",
          );
        }
        let canonicalBaseCid: string;
        let canonicalDraftCid: string;
        try {
          canonicalBaseCid = CID.parse(params.baseCid).toV1().toString();
          canonicalDraftCid = CID.parse(params.draftCid).toV1().toString();
        } catch (cause) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            "saveOpenDraft requires valid canonical CIDs.",
            { cause },
          );
        }
        if (!knownBundleCids.has(canonicalDraftCid)) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            `Refusing to save draft CID "${canonicalDraftCid}": CID was not opened or derived in this session.`,
          );
        }
        const validated = await validatedBundle(
          canonicalDraftCid,
          store,
          owner,
          reqSignal,
        );
        if (inputSchema && validated.schemaKey !== inputSchema) {
          throw new IpabAbiError(
            "OPERATION_FAILED",
            `Refusing to save draft CID "${canonicalDraftCid}": schema "${validated.schemaKey}" does not match session schema "${inputSchema}".`,
          );
        }
        await this.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: LOCAL_SWARM_ALIAS,
            path: draftTarget.draftPath,
            cid: canonicalDraftCid,
            replace: true,
          },
          diagnostic,
          reqSignal,
        );
        const updatedAt = new Date().toISOString();
        this.state.upsertOpenDraft({
          targetKey: draftTarget.targetKey,
          draftPath: draftTarget.draftPath,
          targetUri: liveOpenTarget?.uri ?? null,
          appCid: appCid ?? "",
          baseCid: canonicalBaseCid,
          draftCid: canonicalDraftCid,
          revision: params.revision,
          updatedAt,
        });
        const remoteCid =
          liveOpenTarget?.baseCid ??
          (resolvedTargetCid
            ? CID.parse(resolvedTargetCid).toV1().toString()
            : canonicalBaseCid);
        this.sessionRegistry.notifyPendingDraft(id, {
          baseCid: canonicalBaseCid,
          draftCid: canonicalDraftCid,
          remoteCid,
          updatedAt,
        });
        return {
          status: "saved",
          draftPath: `ipab://${LOCAL_SWARM_ALIAS}/${draftTarget.draftPath}`,
        };
      };
      const getOpenDraft = async (
        reqSignal: AbortSignal,
      ): Promise<OpenPendingDraftDescriptor | null> => {
        reqSignal.throwIfAborted();
        if (!draftTarget || !resolvedTargetCid) return null;
        const record = this.state.getOpenDraft(draftTarget.targetKey);
        if (!record) return null;
        try {
          await store.block.get(record.draftCid, { signal: reqSignal });
        } catch {
          return null;
        }
        await owner.retain([record.draftCid], reqSignal).catch(() => {});
        const remoteCid =
          liveOpenTarget?.baseCid ??
          CID.parse(resolvedTargetCid).toV1().toString();
        const pending: OpenPendingDraftDescriptor = {
          baseCid: record.baseCid,
          draftCid: record.draftCid,
          remoteCid,
          updatedAt: record.updatedAt,
        };
        this.sessionRegistry.notifyPendingDraft(id, pending);
        return pending;
      };
      const clearOpenDraft = async (reqSignal: AbortSignal): Promise<void> => {
        reqSignal.throwIfAborted();
        await clearOpenDraftForTarget();
      };
      const derived = new Set<string>();
      const onDerivedBundle = (derivedCid: string): void => {
        try {
          derived.add(CID.parse(derivedCid).toV1().toString());
          knownBundleCids.add(CID.parse(derivedCid).toV1().toString());
        } catch {
          knownBundleCids.add(derivedCid);
        }
      };

      const handler = new ContextHandler({
        store,
        owner,
        output,
        appCid,
        resolveBundleReference: resolveBundleRef,
        supportedTypes: app.supportedSchemas,
        ...(consoleHandlers !== undefined ? { consoleHandlers } : {}),
        reportOpenSession,
        getOpenTarget,
        saveOpenTarget,
        saveOpenDraft,
        getOpenDraft,
        clearOpenDraft,
        onDerivedBundle,
        enableChannels: managed || enableChannels,
        grantedCapabilities: new Set(
          consoleGrant ? [] : [IPAB_EMBED_CAPABILITY],
        ),
      });

      const record: RunRecord = {
        id,
        origin,
        appCid,
        argv,
        startedAt,
        endedAt: "",
        status: "failed",
        outputCid: null,
        appExitCode: null,
        ...(log ? { log: "incomplete" as const } : {}),
        error: null,
        retention: { owned: false, state: "none" },
      };

      this.activeRuns.set(id, {
        id,
        record,
        owner,
        output,
        handler,
        controller,
        directory,
        entryPath,
        directoryCreated,
        entryCreated,
        history,
        retain,
        log,
        finished: false,
        phase: "prepared",
        inputCid: resolvedTargetCid ?? null,
        openTarget: liveOpenTarget,
        knownBundleCids,
        derived,
        retained: new Set(),
        inputSchema,
        selectedSwarm: selectedSwarmTarget?.url,
        consoleGrant,
        managed,
        cas: null,
        pid: null,
        historyWriteError: null,
      });

      return {
        runId: id,
        origin,
        appCid,
        entryPath,
        argv,
        localInput: localInputUsed,
        ...(resolvedTargetCid ? { targetCid: resolvedTargetCid } : {}),
        ...(inputSchema ? { inputSchema } : {}),
        openTarget: preparedOpenTarget,
        supportedSchemas: [...app.supportedSchemas],
        logConfig: log
          ? { enabled: true, stateDir: this.state.directory, runId: id }
          : { enabled: false },
      };
    } catch (cause) {
      await cleanupOnFailure(cause);
      throw cause;
    } finally {
      await this.finishSwarmContext(swarmCtx);
    }
  }

  private async handleRunIpc(
    runId: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const session = this.activeRuns.get(runId);
    if (!session || session.finished) {
      throw new HostError(
        `Active run "${runId}" not found.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    if (session.phase === "prepared") {
      session.phase = "running";
    }
    const operation = requireString(body, "operation");
    const args = decodeIpcValue(body.args);
    const combinedSignal = AbortSignal.any([signal, session.controller.signal]);
    const result = await session.handler.handle(
      operation,
      args,
      combinedSignal,
    );
    if (combinedSignal.aborted) {
      if (operation === "read") {
        await session.handler.cancelRead(Number(result), combinedSignal.reason);
      }
      if (
        ["link", "beginOpenSession", "cancelOpenSession"].includes(operation)
      ) {
        session.output.fail(combinedSignal.reason);
      }
      if (operation === "submitBundleResult") {
        session.output.discardBundleResult();
      }
      combinedSignal.throwIfAborted();
    }
    return { result: encodeIpcValue(result) };
  }

  private async handleRunChannelOpen(
    runId: string,
    body: Record<string, unknown>,
  ): Promise<{
    readonly channelId: string;
    readonly maxFrameBytes: number;
    readonly sessionId: string;
    readonly browserHostPath: string | null;
  }> {
    const session = this.activeRuns.get(runId);
    if (!session || session.finished) {
      throw new HostError(
        `Active run "${runId}" not found.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    if (session.phase === "prepared") {
      session.phase = "running";
    }
    if (session.managed || !session.handler.enableChannels) {
      throw new HostError(
        "Channels are not supported in this execution mode.",
        1,
        "CHANNEL_UNSUPPORTED",
        "execution",
      );
    }
    const name = requireString(body, "name");
    if (!isValidChannelName(name)) {
      throw new HostError(
        `Invalid channel name: ${name}.`,
        1,
        "OPERATION_FAILED",
        "execution",
      );
    }
    if (
      name === IPAB_EMBED_CHANNEL_NAME &&
      !session.handler.grantedCapabilities.has(IPAB_EMBED_CAPABILITY)
    ) {
      throw new HostError(
        "Missing session.embed grant.",
        1,
        "CHANNEL_FORBIDDEN",
        "execution",
      );
    }
    if (
      name !== IPAB_MCP_CHANNEL_NAME &&
      name !== IPAB_EMBED_CHANNEL_NAME &&
      name !== IPAB_STATIC_CHANNEL_NAME
    ) {
      throw new HostError(
        `Channel "${name}" is not supported by this host.`,
        1,
        "CHANNEL_UNSUPPORTED",
        "execution",
      );
    }
    session.channels ??= new Map();
    for (const existing of session.channels.values()) {
      if (existing.name === name && !existing.endpoint.closed) {
        throw new HostError(
          `Channel "${name}" is already open for this run.`,
          1,
          "CHANNEL_ALREADY_OPEN",
          "execution",
        );
      }
    }
    const seq = (session.channelSequence ?? 0) + 1;
    session.channelSequence = seq;
    const channelId = `ch-${String(seq)}`;
    const maxFrameBytes = IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES;
    const channel = createBridgedRunChannel({
      channelId,
      name,
      maxFrameBytes,
    });
    session.channels.set(channelId, channel);
    if (name === IPAB_EMBED_CHANNEL_NAME) {
      try {
        await this.sessionRegistry.reserveCliEmbedParent({
          runId,
          mode: session.record.origin,
          appCid: session.record.appCid,
          target: session.inputCid,
          bundleCid: session.inputCid,
        });
        if (
          this.activeRuns.get(runId)?.finished !== false ||
          channel.endpoint.closed
        )
          throw new EmbedSessionError("EMBED_REVOKED", "Run closed.");
        channel.sessionId = runId;
        await this.sessionRegistry
          .createEmbedChannel(runId)
          .onOpen(channel.endpoint, {
            appCid: session.record.appCid,
            signal: session.controller.signal,
          });
        return {
          channelId,
          maxFrameBytes,
          sessionId: runId,
          browserHostPath: null,
        };
      } catch (error) {
        channel.closeFromRemote("Embed registration failed.");
        session.channels.delete(channelId);
        throw error;
      }
    }
    if (name === IPAB_STATIC_CHANNEL_NAME) {
      const metadata =
        body.metadata &&
        typeof body.metadata === "object" &&
        !Array.isArray(body.metadata)
          ? (body.metadata as Record<string, unknown>)
          : undefined;
      try {
        if (
          this.activeRuns.get(runId)?.finished !== false ||
          channel.endpoint.closed
        ) {
          throw new HostError(
            "Run is no longer active.",
            1,
            "RUN_CLOSED",
            "execution",
          );
        }
        channel.sessionId = runId;
        await this.sessionRegistry
          .createStaticContentChannel(runId, runId)
          .onOpen(channel.endpoint, {
            appCid: session.record.appCid,
            ...(metadata !== undefined ? { metadata } : {}),
            signal: session.controller.signal,
          });
        return {
          channelId,
          maxFrameBytes,
          sessionId: runId,
          browserHostPath: null,
        };
      } catch (error) {
        channel.closeFromRemote("Static content registration failed.");
        session.channels.delete(channelId);
        throw error;
      }
    }

    const metadata =
      body.metadata &&
      typeof body.metadata === "object" &&
      !Array.isArray(body.metadata)
        ? (body.metadata as Record<string, unknown>)
        : undefined;
    const target = optionalString(body, "target");
    const pid = optionalNumber(body, "pid");
    if (pid !== undefined) {
      session.pid = pid;
    }
    const readOnly = optionalBoolean(body, "readOnly");
    const capabilities = Array.isArray(body.capabilities)
      ? body.capabilities.filter(
          (item): item is string => typeof item === "string",
        )
      : undefined;

    try {
      const registered = await this.sessionRegistry.registerCliChannelSession({
        mode: session.record.origin,
        runId,
        channelEndpoint: channel.endpoint,
        metadata,
        target: target ?? session.inputCid ?? null,
        bundleCid: session.inputCid ?? null,
        appCid: session.record.appCid,
        pid: pid ?? session.pid ?? null,
        readOnly: readOnly ?? session.record.origin === "exec",
        ...(capabilities !== undefined ? { capabilities } : {}),
      });
      channel.sessionId = registered.session.sessionId;
      return {
        channelId,
        maxFrameBytes,
        sessionId: registered.session.sessionId,
        browserHostPath: registered.browserHostPath,
      };
    } catch (cause) {
      channel.closeFromRemote("Session registration failed.");
      session.channels.delete(channelId);
      throw cause;
    }
  }

  private async handleRunChannelStream(
    runId: string,
    channelId: string,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.activeRuns.get(runId);
    const channel =
      session && !session.finished
        ? session.channels?.get(channelId)
        : undefined;
    if (!channel) {
      const { status, payload } = errorToPayload(
        new HostError(
          `Active channel "${channelId}" not found for run "${runId}".`,
          1,
          "NOT_FOUND",
          "execution",
        ),
      );
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(JSON.stringify(payload));
      return;
    }
    const combinedSignal = AbortSignal.any([
      signal,
      session!.controller.signal,
    ]);
    if (channel.name === IPAB_MCP_CHANNEL_NAME && channel.sessionId) {
      queueMicrotask(() => {
        void this.sessionRegistry
          .ensureSessionReady(channel.sessionId)
          .catch(() => {});
      });
    }
    await channel.attachStream(response, combinedSignal);
    if (!session!.finished && signal.aborted) {
      channel.closeFromRemote("CLI channel stream disconnected.");
      if (
        channel.name === IPAB_MCP_CHANNEL_NAME &&
        channel.sessionId &&
        !this.closing &&
        !this.sessionRegistry.isShuttingDown()
      ) {
        await this.sessionRegistry.disconnectSession(
          channel.sessionId,
          "CLI channel stream disconnected.",
        );
      }
    }
  }

  private handleRunChannelMessage(
    runId: string,
    channelId: string,
    body: Record<string, unknown>,
  ): { readonly ok: true } {
    const session = this.activeRuns.get(runId);
    const channel =
      session && !session.finished
        ? session.channels?.get(channelId)
        : undefined;
    if (!channel) {
      throw new HostError(
        `Active channel "${channelId}" not found for run "${runId}".`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    try {
      validateChannelPayload(body.payload, channel.maxFrameBytes);
    } catch (cause) {
      channel.closeFromRemote("Invalid channel payload.");
      throw new HostError(
        message(cause),
        1,
        "INVALID_CHANNEL_PAYLOAD",
        "execution",
      );
    }
    channel.deliverInbound(body.payload as JsonRpcMessage);
    return { ok: true };
  }

  private handleRunChannelClose(
    runId: string,
    channelId: string,
    body: Record<string, unknown>,
  ): { readonly ok: true } {
    const session = this.activeRuns.get(runId);
    const channel = session?.channels?.get(channelId);
    if (channel) {
      const reason = optionalString(body, "reason");
      channel.closeFromRemote(reason);
      session?.channels?.delete(channelId);
    }
    return { ok: true };
  }

  private async handleRunFinish(
    runId: string,
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const session = this.activeRuns.get(runId);
    if (!session || session.finished) {
      throw new HostError(
        `Active run "${runId}" not found.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    const code =
      body.code === null || body.code === undefined
        ? null
        : typeof body.code === "number"
          ? body.code
          : syntax('Field "code" must be a number or null.');
    const procSignal = optionalString(body, "signal") ?? null;
    const logComplete = optionalBoolean(body, "logComplete");
    const logFailure = optionalString(body, "logFailure");
    const fatalError = optionalString(body, "fatalError");
    const cancellation = optionalNumber(body, "cancellation") ?? 0;
    session.finished = true;
    const embedCleanup = this.sessionRegistry.endEmbedScope(session.id);

    const { record, output, handler } = session;
    record.appExitCode = code;
    let exitCode: number;
    let phase = "execution";

    try {
      await embedCleanup;
      if (session.log) {
        if (logFailure) {
          throw new HostError(
            `Execution logging failed: ${logFailure}`,
            1,
            "LOG_FAILED",
            "logging",
          );
        }
        record.log = logComplete ? "complete" : "incomplete";
      }
      if (session.contextServer) {
        await session.contextServer.close();
      }
      await handler.close();
      if (fatalError && !cancellation) {
        throw new HostError(fatalError, 1, "EXECUTION_FAILED", "execution");
      }
      if (
        procSignal &&
        !cancellation &&
        !isExternalInterruption(code, procSignal)
      ) {
        throw new HostError(
          `App terminated by ${procSignal}.`,
          1,
          "APP_EXIT",
          "execution",
        );
      }
      if (cancellation || procSignal) {
        const cancelCode =
          cancellation || (procSignal === "SIGINT" ? 130 : 143);
        throw new HostError(
          "Execution cancelled.",
          cancelCode,
          "CANCELLED",
          "execution",
        );
      }
      if (code !== 0) {
        throw new HostError(
          `App exited with code ${code}.`,
          code ?? 1,
          "APP_EXIT",
          "execution",
        );
      }
      phase = "commit";
      const outputCid = await output.finalize();
      record.outputCid = outputCid;
      record.status = "succeeded";
      exitCode = 0;
    } catch (error) {
      const failure =
        error instanceof HostError
          ? error
          : new HostError(message(error), 1, "EXECUTION_FAILED", phase);
      record.status =
        cancellation || failure.code === "CANCELLED" ? "cancelled" : "failed";
      record.error = {
        phase: failure.phase === "state" ? phase : failure.phase,
        code: failure.code,
        message: message(failure),
      };
      exitCode =
        cancellation ||
        (record.appExitCode && record.appExitCode !== 0
          ? record.appExitCode
          : failure.exitCode);
      diagnostic(`Error: ${message(failure)}`);
    } finally {
      await this.finalizeRunCleanup(session, diagnostic);
    }

    await this.sessionRegistry.reconcileCliRun(record, {
      signal: procSignal,
      cancelled: cancellation !== 0,
    });
    return { exitCode, record };
  }

  private async handleRunCancel(
    runId: string,
    body: Record<string, unknown>,
    diagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const code = optionalNumber(body, "exitCode") ?? 130;
    const reason = optionalString(body, "reason") ?? "Execution cancelled.";
    return this.cancelRunSession(runId, code, reason, diagnostic);
  }

  private async cancelRunSession(
    runId: string,
    cancelCode: number,
    reason: string,
    diagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<{ exitCode: number; record: RunRecord }> {
    const session = this.activeRuns.get(runId);
    if (!session || session.finished) {
      throw new HostError(
        `Active run "${runId}" not found.`,
        1,
        "NOT_FOUND",
        "execution",
      );
    }
    session.finished = true;
    const embedCleanup = this.sessionRegistry.endEmbedScope(session.id);
    const error = new HostError(reason, cancelCode, "CANCELLED", "execution");
    session.controller.abort(error);
    session.record.status = "cancelled";
    session.record.error = {
      phase: "execution",
      code: "CANCELLED",
      message: reason,
    };
    diagnostic?.(`Error: ${reason}`);
    await embedCleanup;
    await this.finalizeRunCleanup(session, diagnostic);
    await this.sessionRegistry.reconcileCliRun(session.record);
    return { exitCode: cancelCode, record: session.record };
  }

  private async finalizeRunCleanup(
    session: ActiveRunSession,
    diagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<void> {
    const { record, owner, handler } = session;
    session.phase = "finalizing";
    await this.sessionRegistry.embedManager.drainSaves(session.id);
    try {
      if (session.channels) {
        for (const channel of session.channels.values()) {
          channel.closeFromRemote("Run ended.");
        }
        session.channels.clear();
      }
      if (session.contextServer) {
        try {
          await session.contextServer.close();
        } catch {
          // Best-effort close.
        }
      }
      try {
        await handler.close();
      } catch {
        // Best-effort close.
      }
      try {
        if (session.entryCreated) await unlink(session.entryPath);
        if (session.directoryCreated) await rmdir(session.directory);
      } catch (cause) {
        diagnostic?.(`Error: cleanup failed: ${message(cause)}`);
      }
      record.endedAt = new Date().toISOString();
      let mountedPath: string | null = null;
      let mountWarning: string | null = null;
      if (record.outputCid && session.history && session.retain) {
        const mountPath = runOutputPath(session.id, record.startedAt);
        try {
          await this.mutex.run(LOCAL_SWARM_MUTEX_KEY, async () => {
            const ctx = await this.createSwarmContext(() => {}, {
              includeSecrets: false,
            });
            try {
              await setSwarmFsPath(
                ctx,
                LOCAL_SWARM_URL,
                mountPath,
                record.outputCid!,
                { replace: true },
              );
            } finally {
              await this.finishSwarmContext(ctx);
            }
          });
          mountedPath = mountPath;
          record.outputPath = mountPath;
        } catch (cause) {
          record.outputPath = null;
          mountWarning = `Warning: failed to mount output at ipab://local/${mountPath}: ${message(cause)}`;
        }
      } else {
        record.outputPath = null;
      }
      if (session.history) {
        try {
          const store = await this.getStore();
          await saveHistory(this.state, store, record, false);
        } catch (cause) {
          session.historyWriteError = message(cause);
          throw cause;
        }
      } else if (record.outputCid && session.retain && !mountedPath) {
        diagnostic?.(
          "History is disabled: output has no history-owned retention and may be reclaimed by its backend.",
        );
      }
      await owner.release();
      if (session.history) {
        this.state.transaction(() => {
          if (
            this.state.db
              .prepare("SELECT id FROM runs WHERE id=?")
              .get(session.id)
          ) {
            const current = this.state.run(session.id);
            if (current.retention.state === "releasing") {
              record.retention = current.retention;
            }
            this.state.saveRun(record);
          }
        });
        diagnostic?.(`Execution: ${session.id}`);
      }
      if (record.outputCid) {
        diagnostic?.(`Output: ${record.outputCid}`);
        if (mountedPath) {
          diagnostic?.(`Mounted: ipab://local/${mountedPath}`);
        } else if (mountWarning) {
          diagnostic?.(mountWarning);
        }
      }
    } finally {
      this.activeRuns.delete(session.id);
      this.previewThumbnailRegistry.revokeScope(session.id);
      this.sessionRegistry.staticContentRegistry.revokeSession(session.id);
    }
  }

  private handleRunsList(body: Record<string, unknown>): unknown {
    const filterOptions: Record<string, string | boolean> = {};
    const app = optionalString(body, "app");
    const status = optionalString(body, "status");
    const since = optionalString(body, "since");
    const until = optionalString(body, "until");
    if (app !== undefined) filterOptions.app = app;
    if (status !== undefined) filterOptions.status = status;
    if (since !== undefined) filterOptions.since = since;
    if (until !== undefined) filterOptions.until = until;

    const filter = filters(this.state, filterOptions);
    const limit =
      optionalNumber(body, "limit") ??
      Number(this.configValue("history.limit"));
    const rawBefore = optionalString(body, "before");
    const before =
      rawBefore !== undefined ? this.state.resolveRunId(rawBefore) : undefined;
    const page = listHistory(this.state, filter, limit, before);
    const pinNames: Record<string, string> = {};
    return {
      ...page,
      shortNextBefore: page.nextBefore
        ? this.state.shortRunId(page.nextBefore)
        : null,
      pinNames,
    };
  }

  private async handleRunsRemove(
    body: Record<string, unknown>,
    diagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<unknown> {
    const explicitIds = optionalStringArray(body, "ids");
    let ids: string[];
    if (explicitIds && explicitIds.length > 0) {
      ids = [...new Set(explicitIds.map((id) => this.state.resolveRunId(id)))];
    } else {
      const filterOptions: Record<string, string | boolean> = {};
      const app = optionalString(body, "app");
      const status = optionalString(body, "status");
      const since = optionalString(body, "since");
      const until = optionalString(body, "until");
      if (app !== undefined) filterOptions.app = app;
      if (status !== undefined) filterOptions.status = status;
      if (since !== undefined) filterOptions.since = since;
      if (until !== undefined) filterOptions.until = until;
      const filter = filters(this.state, filterOptions);
      ids = selectedIds(this.state, filter);
    }
    const records = ids.map((id) => this.state.run(id));
    const deleteOutput = optionalBoolean(body, "deleteOutput") ?? false;
    if (optionalBoolean(body, "dryRun")) {
      const mountablePaths = records
        .map((r) => r.outputPath)
        .filter((p): p is string => typeof p === "string" && p.length > 0);
      return { ids, mountablePaths };
    }
    const store = await this.getStore();
    const localTombstones: string[] = [];
    let removedResult: Awaited<ReturnType<typeof removeHistory>>;
    try {
      for (const id of ids) {
        if (this.sessionRegistry.resolveSessionId(id) === null) {
          await this.acquireDeleteTombstone(id);
          localTombstones.push(id);
        }
      }
      removedResult = await removeHistory(
        this.state,
        ids,
        storeFactoryFor(store),
        {
          shouldDeleteSessionNotes: (rid) =>
            this.sessionRegistry.resolveSessionId(rid) === null,
        },
      );
    } finally {
      for (const id of localTombstones) {
        await this.releaseDeleteTombstone(id);
      }
    }
    const unmountedPaths: string[] = [];
    const skippedMountPaths: Array<{
      path: string;
      reason: "missing" | "modified";
    }> = [];

    if (deleteOutput) {
      const removedSet = new Set(removedResult.removed);
      const candidates = records.filter(
        (r): r is RunRecord & { outputPath: string; outputCid: string } =>
          removedSet.has(r.id) &&
          typeof r.outputPath === "string" &&
          r.outputPath.length > 0 &&
          typeof r.outputCid === "string" &&
          r.outputCid.length > 0,
      );
      if (candidates.length > 0) {
        const committed = await this.mutex.run(
          LOCAL_SWARM_MUTEX_KEY,
          async () => {
            const ctx = await this.createSwarmContext(
              (text) => {
                diagnostic?.(text);
              },
              { includeSecrets: false },
            );
            try {
              return await commitSwarmPaths<{
                unmounted: string[];
                skipped: Array<{
                  path: string;
                  reason: "missing" | "modified";
                }>;
              }>(ctx, LOCAL_SWARM_URL, {
                refreshAfterCommit: true,
                plan: async (planCtx) => {
                  const ops: UnixfsMutation[] = [];
                  const plannedUnmounted: string[] = [];
                  const plannedSkipped: Array<{
                    path: string;
                    reason: "missing" | "modified";
                  }> = [];
                  for (const rec of candidates) {
                    const bound = await planCtx.resolve(rec.outputPath);
                    if (!bound) {
                      plannedSkipped.push({
                        path: rec.outputPath,
                        reason: "missing",
                      });
                      continue;
                    }
                    const expectedCid = CID.parse(rec.outputCid)
                      .toV1()
                      .toString();
                    if (bound.toV1().toString() !== expectedCid) {
                      plannedSkipped.push({
                        path: rec.outputPath,
                        reason: "modified",
                      });
                      continue;
                    }
                    ops.push({ op: "delete", path: rec.outputPath });
                    plannedUnmounted.push(rec.outputPath);
                  }
                  if (ops.length === 0) {
                    return {
                      kind: "noop",
                      result: { unmounted: [], skipped: plannedSkipped },
                    };
                  }
                  return {
                    kind: "commit",
                    operations: ops,
                    recursiveRoots: [],
                    result: {
                      unmounted: plannedUnmounted,
                      skipped: plannedSkipped,
                    },
                  };
                },
              });
            } finally {
              await this.finishSwarmContext(ctx);
            }
          },
        );
        unmountedPaths.push(...committed.result.unmounted);
        skippedMountPaths.push(...committed.result.skipped);
        for (const skipped of committed.result.skipped) {
          if (skipped.reason === "modified") {
            diagnostic?.(
              `Warning: skipped unmounting ipab://local/${skipped.path} because it was modified (points to a different CID).`,
            );
          }
        }
      }
    }

    return {
      ...removedResult,
      unmountedPaths,
      skippedMountPaths,
    };
  }

  private resolveDefaultLaunchSwarmRef(): string {
    const envSwarm = this.env.IPAB_SWARM;
    if (envSwarm !== undefined) {
      const trimmed = envSwarm.trim();
      if (trimmed.length > 0) {
        return trimmed === "default" ? LOCAL_SWARM_ALIAS : trimmed;
      }
    }
    const saved = this.state.config({ includeSecrets: false })["swarm.default"];
    if (typeof saved === "string" && saved.trim().length > 0) {
      return saved.trim();
    }
    return LOCAL_SWARM_ALIAS;
  }

  private resolveMcpSwarmRef(explicit?: string): string {
    return explicit?.trim() || LOCAL_SWARM_ALIAS;
  }

  private async resolveMcpSwarmUrl(explicit?: string): Promise<string> {
    const target = await this.resolveTargetSwarm(
      this.resolveMcpSwarmRef(explicit),
    );
    return target.url;
  }

  private defaultSwarmForMcpTarget(
    target: string | undefined,
    swarm: string | undefined,
    allowTrailingSlash: boolean,
  ): string | undefined {
    if (swarm !== undefined) return undefined;
    if (target === undefined) return LOCAL_SWARM_ALIAS;
    const parsed = parseFsReadTarget(target, {
      allowRoot: true,
      allowTrailingSlash,
      allowEmpty: true,
    });
    if (parsed.mode === "swarm" && parsed.swarm === undefined) {
      return LOCAL_SWARM_ALIAS;
    }
    return undefined;
  }

  private async parseTargetUriOrPath(
    target?: string,
    swarm?: string,
    path?: string,
    options: { readonly defaultToLocal?: boolean } = {},
  ): Promise<{
    readonly swarmRef: string;
    readonly swarmUrl: string;
    readonly path: string;
    readonly targetLabel: string;
  }> {
    const resolveRef = async (explicit?: string) => {
      const ref =
        explicit && explicit.trim().length > 0
          ? explicit.trim()
          : options.defaultToLocal
            ? LOCAL_SWARM_ALIAS
            : undefined;
      if (!ref) {
        syntax(
          "Explicit swarm parameter is required; daemon has no implicit current swarm.",
        );
      }
      const resolved = await this.resolveTargetSwarm(ref);
      return { ref, url: resolved.url };
    };

    if (target) {
      const named = parseNameReference(target);
      if (named) {
        const { ref, url } = await resolveRef(named.swarm ?? swarm);
        const normalized = normalizeSwarmFsPath(named.name, {
          allowRoot: true,
        });
        return {
          swarmRef: ref,
          swarmUrl: url,
          path: normalized.path || "/",
          targetLabel: target,
        };
      }
      const { ref, url } = await resolveRef(swarm);
      const normalized = normalizeSwarmFsPath(target, { allowRoot: true });
      return {
        swarmRef: ref,
        swarmUrl: url,
        path: normalized.path || "/",
        targetLabel: target,
      };
    }
    const { ref, url } = await resolveRef(swarm);
    const normalized = normalizeSwarmFsPath(path ?? "/", { allowRoot: true });
    return {
      swarmRef: ref,
      swarmUrl: url,
      path: normalized.path || "/",
      targetLabel: `ipab://${ref}/${normalized.path}`,
    };
  }

  private async resolveOpenTargetForReuse(params: {
    readonly target: string;
    readonly swarm?: string;
    readonly swarmExplicit?: boolean;
    readonly appCid?: string;
    readonly appLocalFallbackPath?: string;
    readonly refresh?: boolean;
    readonly raw?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ResolvedOpenTarget> {
    const noopDiagnostic = (text: string) => {
      this.diagnostic?.(text);
    };
    const controller = new AbortController();
    const signal = params.signal
      ? AbortSignal.any([controller.signal, params.signal])
      : controller.signal;
    signal.throwIfAborted();
    const store = await this.getStore();
    const probeId = randomUUID();
    const probeSession = `ipab-probe:${this.state.identity}:${probeId}`;
    const owner = await Ownership.create(
      this.state,
      store,
      `probe:${probeId}`,
      probeSession,
    );
    const swarmCtx = await this.createSwarmContext(noopDiagnostic, {
      forceRefresh: params.refresh,
    });

    try {
      const explicitSwarmTarget = params.swarm
        ? await this.resolveTargetSwarm(params.swarm)
        : undefined;
      const raw = params.raw ?? false;
      let appCid = params.appCid;
      const explicitAppOverride = Boolean(appCid);

      let localInput: Awaited<ReturnType<typeof resolveLocalBundleInput>>;
      if (
        params.target.startsWith("/") &&
        !params.target.startsWith("//") &&
        params.swarm
      ) {
        try {
          localInput = await resolveLocalBundleInput(params.target);
        } catch (cause) {
          if (
            !(cause instanceof HostError) ||
            !cause.message.includes("does not exist")
          ) {
            throw cause;
          }
          localInput = undefined;
        }
      } else {
        localInput = await resolveLocalBundleInput(params.target);
      }
      let effectiveTarget = params.target;
      if (!localInput) {
        effectiveTarget = stripIpabUriTrailingSlash(params.target);
        if (effectiveTarget.startsWith("/") && params.swarm) {
          const normalizedPath = normalizeSwarmFsPath(effectiveTarget, {
            allowRoot: true,
          });
          effectiveTarget = formatNameReference(
            explicitSwarmTarget?.kind === "hub"
              ? explicitSwarmTarget.entry.alias
              : (explicitSwarmTarget?.url ?? params.swarm),
            normalizedPath.path,
          );
        }
      }

      const named = localInput
        ? undefined
        : parseNameReference(effectiveTarget);
      const candidateSwarmRef = named?.swarm ?? params.swarm;
      const resolvedSwarmTarget = candidateSwarmRef
        ? named?.swarm
          ? await this.resolveTargetSwarm(named.swarm)
          : explicitSwarmTarget
        : undefined;
      const fallbackSwarmUrl =
        explicitSwarmTarget && explicitSwarmTarget.kind !== "hub"
          ? explicitSwarmTarget.url
          : undefined;
      const registrySwarm =
        resolvedSwarmTarget?.url ?? this.state.resolveSwarm(LOCAL_SWARM_ALIAS);

      let resolvedTargetCid: string;
      let resolvedOuterTargetCid: string | undefined;
      if (localInput) {
        resolvedTargetCid = await snapshotLocalBundle(
          localInput,
          owner,
          probeSession,
          { signal, diagnostic: noopDiagnostic },
        );
      } else if (
        resolvedSwarmTarget?.kind === "hub" &&
        !isBuiltinReference(effectiveTarget)
      ) {
        if (named) {
          const resolved = await this.hubManager.resolvePath(
            resolvedSwarmTarget.entry.alias,
            named.name,
            {
              ...(params.refresh !== undefined
                ? { refresh: params.refresh }
                : {}),
              signal,
            },
          );
          const unwrapped = await this.resolveHubOpenCid(
            resolvedSwarmTarget.entry,
            resolved.cid,
            store,
            raw,
            signal,
          );
          resolvedOuterTargetCid = unwrapped.targetCid;
          resolvedTargetCid = unwrapped.cid;
        } else {
          const bareCid = tryParseCid(effectiveTarget);
          if (bareCid) {
            await this.hubManager.bridgeCidToStore(
              resolvedSwarmTarget.entry,
              bareCid,
              store,
              { signal },
            );
            resolvedTargetCid = bareCid;
          } else {
            const resolved = await this.hubManager.resolvePath(
              resolvedSwarmTarget.entry.alias,
              effectiveTarget,
              {
                ...(params.refresh !== undefined
                  ? { refresh: params.refresh }
                  : {}),
                signal,
              },
            );
            const unwrapped = await this.resolveHubOpenCid(
              resolvedSwarmTarget.entry,
              resolved.cid,
              store,
              raw,
              signal,
            );
            resolvedOuterTargetCid = unwrapped.targetCid;
            resolvedTargetCid = unwrapped.cid;
          }
        }
      } else {
        const resolved = await resolveReference(
          swarmCtx,
          effectiveTarget,
          fallbackSwarmUrl,
          (localRef) => this.state.resolve(localRef),
          raw,
          "local-first",
        );
        resolvedOuterTargetCid = CID.parse(resolved.targetCid)
          .toV1()
          .toString();
        resolvedTargetCid = resolved.cid;
      }

      const content = await validatedBundle(
        resolvedTargetCid,
        swarmCtx.store,
        owner,
      );
      const inputSchema: string = content.schemaKey;

      if (!appCid) {
        let association: Association | undefined;
        if (resolvedSwarmTarget?.kind === "hub") {
          association = await this.hubManager.resolveBinding(
            resolvedSwarmTarget.entry.alias,
            inputSchema,
            { signal },
          );
          if (association) {
            await this.hubManager.bridgeCidToStore(
              resolvedSwarmTarget.entry,
              association.appCid,
              swarmCtx.store,
              { signal },
            );
          } else {
            association = await swarmAssociation(
              swarmCtx,
              LOCAL_SWARM_URL,
              inputSchema,
              "local-first",
            );
          }
        } else {
          association = await swarmAssociation(
            swarmCtx,
            registrySwarm,
            inputSchema,
            "local-first",
          );
        }
        if (!association) {
          throw new HostError(
            `No App registered for Schema ${inputSchema} in Swarm ${registrySwarm}. Use ipab register set ${inputSchema} APP_CID --swarm ${registrySwarm} or ipab exec.`,
            1,
            "NO_ASSOCIATION",
            "validation",
          );
        }
        if (association.argv.length !== 1 || association.argv[0] !== "%") {
          throw new HostError(
            "Custom per-association argv is unsupported; adapt the App to accept only the content CID or use ipab exec APP_CID ARGS.",
          );
        }
        appCid = association.appCid;
      }

      if (explicitAppOverride) {
        const effectiveSwarmExplicit =
          params.swarmExplicit ?? params.swarm !== undefined;
        const effectiveAppSwarm = effectiveSwarmExplicit
          ? params.swarm
          : (named?.swarm ?? params.swarm);
        const resolvedApp = await this.resolveAppReference({
          app: appCid,
          ...(effectiveAppSwarm !== undefined
            ? { swarm: effectiveAppSwarm }
            : {}),
          swarmExplicit: effectiveSwarmExplicit,
          allowLocalSwarmFallback: true,
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          raw,
          signal,
          diagnostic: noopDiagnostic,
          context: swarmCtx,
          store,
          owner,
          snapshotSession: probeSession,
        });
        if (!resolvedApp.cid) {
          throw new HostError(
            `Unable to resolve App reference "${appCid}".`,
            1,
            "NOT_FOUND",
            "validation",
          );
        }
        appCid = resolvedApp.cid;
      } else {
        appCid = exactCid(appCid);
      }

      const canonicalBundleCid = CID.parse(resolvedTargetCid).toV1().toString();

      if (localInput) {
        const canonicalAbs = canonicalLocalPath(localInput.path);
        return {
          reuseKey: `local:${canonicalAbs}::snapshot:${canonicalBundleCid}::app:${appCid}`,
          kind: "local",
          targetLabel: params.target,
          normalizedTarget: localInput.path,
          bundleCid: canonicalBundleCid,
          appCid,
          inputSchema,
          swarmUrl: null,
          openTarget: null,
        };
      }

      if (named) {
        const openSwarmTarget =
          resolvedSwarmTarget ??
          (await this.resolveTargetSwarm(
            named.swarm ?? params.swarm ?? LOCAL_SWARM_ALIAS,
          ));
        const canonicalSwarmUrl = openSwarmTarget.url;
        const normalizedFs = normalizeSwarmFsPath(named.name, {
          allowRoot: true,
        });
        const canonicalPath = normalizedFs.isRoot
          ? "/"
          : `/${normalizedFs.path}`;
        const swarmAlias =
          openSwarmTarget.kind === "hub"
            ? openSwarmTarget.entry.alias
            : isLocalSwarm(canonicalSwarmUrl)
              ? LOCAL_SWARM_ALIAS
              : (this.state
                  .allSwarms()
                  .find((entry) => entry.cid === canonicalSwarmUrl)?.alias ??
                canonicalSwarmUrl);
        const uri = `ipab://${swarmAlias}${canonicalPath}`;
        let writable = false;
        if (!normalizedFs.isRoot) {
          if (openSwarmTarget.kind === "hub") {
            try {
              const stat = await this.hubManager.fsStat(
                openSwarmTarget.entry.alias,
                { path: normalizedFs.path, signal },
              );
              writable =
                (stat.kind === "file" || stat.isBundle === true) &&
                !normalizedFs.path.startsWith(".");
            } catch {
              writable = false;
            }
          } else {
            try {
              const stat = await statSwarmFsPath(
                swarmCtx,
                canonicalSwarmUrl,
                normalizedFs.path,
                { mode: "local-first" },
              );
              writable = !stat.readOnly && !stat.virtual;
            } catch {
              writable = false;
            }
          }
        }
        const initialTargetCid = resolvedOuterTargetCid ?? canonicalBundleCid;
        const isArtifact = !raw && initialTargetCid !== canonicalBundleCid;
        return {
          reuseKey: `uri:${canonicalSwarmUrl}:${canonicalPath}::app:${appCid}`,
          kind: "uri",
          targetLabel: uri,
          normalizedTarget: effectiveTarget,
          bundleCid: canonicalBundleCid,
          appCid,
          inputSchema,
          swarmUrl: canonicalSwarmUrl,
          openTarget: {
            uri,
            swarmUrl: canonicalSwarmUrl,
            path: normalizedFs.path,
            writable,
            initialCid: initialTargetCid,
            ...(isArtifact ? { isArtifact: true } : {}),
          },
        };
      }

      return {
        reuseKey: `cid:${canonicalBundleCid}::app:${appCid}`,
        kind: "cid",
        targetLabel: canonicalBundleCid,
        normalizedTarget: effectiveTarget,
        bundleCid: canonicalBundleCid,
        appCid,
        inputSchema,
        swarmUrl: null,
        openTarget: null,
      };
    } finally {
      await this.finishSwarmContext(swarmCtx);
      await owner.release().catch(() => {});
    }
  }

  private async resolveHubOpenCid(
    entry: HubSwarmEntry,
    outerCid: string,
    store: IpfsStore,
    raw: boolean,
    signal?: AbortSignal,
  ): Promise<{ readonly targetCid: string; readonly cid: string }> {
    const canonicalOuter = CID.parse(outerCid).toV1().toString();
    await this.hubManager.bridgeCidToStore(entry, canonicalOuter, store, {
      ...(signal ? { signal } : {}),
    });
    if (raw) {
      return { targetCid: canonicalOuter, cid: canonicalOuter };
    }
    try {
      const unwrapped = await artifactValue(
        store,
        canonicalOuter,
        undefined,
        async (nextCid) => {
          await this.hubManager.bridgeCidToStore(entry, nextCid, store, {
            ...(signal ? { signal } : {}),
          });
        },
      );
      return { targetCid: canonicalOuter, cid: unwrapped };
    } catch (cause) {
      if (cause instanceof ContentBundleError) {
        return { targetCid: canonicalOuter, cid: canonicalOuter };
      }
      throw cause;
    }
  }

  private async resolveAppAssetsBundleFromStore(
    appCid: string,
    assetRoot?: string,
  ): Promise<ResolvedAppAssetsBundle | null> {
    let canonicalAppCid: string;
    try {
      canonicalAppCid = CID.parse(appCid).toV1().toString();
    } catch {
      return null;
    }
    const normalizedRoot = normalizeAssetRootPath(
      assetRoot ?? DEFAULT_APP_ASSET_ROOT,
    );
    if (!normalizedRoot) {
      return null;
    }
    const store = await this.getStore();
    let mcpDir: Awaited<ReturnType<IpfsStore["read"]>>;
    try {
      mcpDir = await store.read(`${canonicalAppCid}/${normalizedRoot}`);
    } catch {
      return null;
    }
    if (mcpDir.type !== "directory") {
      return null;
    }
    const assetsBundleCid = mcpDir.cid.toV1().toString();
    const htmlEntries: string[] = [];
    const maxDepth = 16;
    const maxEntries = 4096;
    let visitedEntries = 0;

    const walk = async (
      dirNode: Extract<
        Awaited<ReturnType<IpfsStore["read"]>>,
        { type: "directory" }
      >,
      prefix: string,
      depth: number,
    ): Promise<void> => {
      if (depth > maxDepth) return;
      for await (const entry of dirNode.entries()) {
        if (++visitedEntries > maxEntries) return;
        if (
          !entry.name ||
          entry.name === "." ||
          entry.name === ".." ||
          entry.name.includes("/") ||
          entry.name.includes("\\")
        ) {
          continue;
        }
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        let child: Awaited<ReturnType<IpfsStore["read"]>>;
        try {
          child = await store.read(entry.cid);
        } catch {
          continue;
        }
        if (child.type === "directory") {
          await walk(child, relPath, depth + 1);
        } else if (entry.name.toLowerCase().endsWith(".html")) {
          htmlEntries.push(relPath);
        }
      }
    };

    await walk(mcpDir, "", 0);
    htmlEntries.sort();
    return { assetsBundleCid, htmlEntries };
  }

  private async readAssetBundleFileFromStore(
    assetsBundleCid: string,
    relativePath: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<ReadAssetBundleFileResult> {
    let canonicalCid: string;
    try {
      canonicalCid = CID.parse(assetsBundleCid).toV1().toString();
    } catch {
      return { kind: "not-found" };
    }
    const normalizedPath = normalizeRelativeAssetPath(relativePath);
    if (!normalizedPath) {
      return { kind: "not-found" };
    }
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_STATIC_ASSET_BYTES;
    const readOptions = options?.signal ? { signal: options.signal } : {};
    options?.signal?.throwIfAborted();
    const store = await this.getStore();
    let node: Awaited<ReturnType<IpfsStore["read"]>>;
    try {
      node = await store.read(`${canonicalCid}/${normalizedPath}`, readOptions);
    } catch (cause) {
      if (options?.signal?.aborted) {
        throw cause;
      }
      return { kind: "not-found" };
    }
    if (node.type === "directory") {
      return { kind: "directory" };
    }
    if ("size" in node && typeof node.size === "bigint") {
      if (
        node.size > BigInt(maxBytes) ||
        node.size > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return { kind: "too-large", maxBytes };
      }
      return {
        kind: "stream",
        size: Number(node.size),
        openStream: (streamOptions) =>
          node.content({
            ...(streamOptions?.offset !== undefined
              ? { offset: streamOptions.offset }
              : {}),
            ...(streamOptions?.length !== undefined
              ? { length: streamOptions.length }
              : {}),
            ...(streamOptions?.signal
              ? { signal: streamOptions.signal }
              : options?.signal
                ? { signal: options.signal }
                : {}),
          }),
      };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of node.content(readOptions)) {
      options?.signal?.throwIfAborted();
      total += chunk.byteLength;
      if (total > maxBytes) {
        return { kind: "too-large", maxBytes };
      }
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: "file", bytes };
  }

  private createSessionRunHost(): SessionRunHost {
    const noopDiagnostic = (text: string) => {
      this.diagnostic?.(text);
    };
    return {
      resolveExecAppReference: (params) => this.resolveExecAppReference(params),
      readExecAppSessionPolicy: async (appCid) => {
        const store = await this.getStore();
        const bundle = await openBundle(CID.parse(appCid), {
          resolveCid: (key, options) =>
            store.block.get(key.toString(), options),
        });
        return readAppSessionDeclaration(bundle);
      },
      resolveAppAssetsBundle: (appCid, assetRoot) =>
        this.resolveAppAssetsBundleFromStore(appCid, assetRoot),
      readAssetBundleFile: (assetsBundleCid, relativePath, options) =>
        this.readAssetBundleFileFromStore(
          assetsBundleCid,
          relativePath,
          options,
        ),
      readStaticContentNode: async (path, options) => {
        const store = await this.getStore();
        try {
          return await store.read(
            path,
            options?.signal ? { signal: options.signal } : {},
          );
        } catch (cause) {
          if (options?.signal?.aborted) {
            throw cause;
          }
          return null;
        }
      },
      retainStaticContentCid: async (runId, cid, signal) => {
        const active = this.activeRuns.get(runId);
        if (!active || active.finished) return;
        await active.owner.retain([cid], signal);
      },
      resolveOpenTarget: (params) => this.resolveOpenTargetForReuse(params),
      prepareRun: async (params) => {
        const controller = new AbortController();
        const signal = params.signal
          ? AbortSignal.any([controller.signal, params.signal])
          : controller.signal;
        signal.throwIfAborted();
        const body: Record<string, unknown> = {
          origin: params.origin,
          ...(params.target !== undefined ? { target: params.target } : {}),
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(params.swarmExplicit !== undefined
            ? { swarmExplicit: params.swarmExplicit }
            : {}),
          ...(params.appCid !== undefined ? { appCid: params.appCid } : {}),
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.argv !== undefined ? { argv: [...params.argv] } : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          ...(params.raw !== undefined ? { raw: params.raw } : {}),
          ...(params.log !== undefined ? { log: params.log } : {}),
          ...(params.history !== undefined ? { history: params.history } : {}),
          ...(params.retain !== undefined ? { retain: params.retain } : {}),
        };
        return (await this.handleRunPrepare(
          body,
          signal,
          noopDiagnostic,
          params.preResolved,
          true,
        )) as PreparedRun;
      },
      runIpc: async (runId, operation, args, signal) => {
        const res = (await this.handleRunIpc(
          runId,
          { operation, args: encodeIpcValue(args) },
          signal,
        )) as { result: unknown };
        return decodeIpcValue(res.result);
      },
      attachContextServer: (runId, child, options) => {
        const session = this.activeRuns.get(runId);
        if (!session || session.finished) {
          throw new HostError(
            `Active run "${runId}" not found.`,
            1,
            "NOT_FOUND",
            "execution",
          );
        }
        if (session.contextServer) {
          throw new HostError(
            `ContextServer is already attached to run "${runId}".`,
            1,
            "ALREADY_ATTACHED",
            "execution",
          );
        }
        if (session.phase === "prepared") {
          session.phase = "running";
        }
        session.pid = child.pid ?? null;
        const h = session.handler;
        const server = new ContextServer({
          child,
          store: h.store,
          owner: h.owner,
          output: h.output,
          appCid: h.appCid,
          sessionId: options.sessionId,
          fatal: options.fatal,
          ...(h.resolveBundleReference !== undefined
            ? { resolveBundleReference: h.resolveBundleReference }
            : {}),
          ...(h.supportedTypes !== undefined
            ? { supportedTypes: h.supportedTypes }
            : {}),
          ...(h.consoleHandlers !== undefined
            ? { consoleHandlers: h.consoleHandlers }
            : {}),
          ...(h.reportOpenSession !== undefined
            ? { reportOpenSession: h.reportOpenSession }
            : {}),
          ...(h.getOpenTarget !== undefined
            ? { getOpenTarget: h.getOpenTarget }
            : {}),
          ...(h.saveOpenTarget !== undefined
            ? { saveOpenTarget: h.saveOpenTarget }
            : {}),
          ...(h.saveOpenDraft !== undefined
            ? { saveOpenDraft: h.saveOpenDraft }
            : {}),
          ...(h.getOpenDraft !== undefined
            ? { getOpenDraft: h.getOpenDraft }
            : {}),
          ...(h.clearOpenDraft !== undefined
            ? { clearOpenDraft: h.clearOpenDraft }
            : {}),
          ...(h.onDerivedBundle !== undefined
            ? { onDerivedBundle: h.onDerivedBundle }
            : {}),
          ...(options.channels !== undefined
            ? { channels: options.channels }
            : {}),
          ...(options.retentionHandler !== undefined
            ? { retentionHandler: options.retentionHandler }
            : {}),
          grantedCapabilities: h.grantedCapabilities,
        });
        session.contextServer = server;
        return server;
      },
      finishRun: async (runId, params) => {
        return (await this.handleRunFinish(
          runId,
          {
            code: params.code,
            signal: params.signal,
            ...(params.fatalError !== undefined
              ? { fatalError: params.fatalError }
              : {}),
            ...(params.cancellation !== undefined
              ? { cancellation: params.cancellation }
              : {}),
            ...(params.logComplete !== undefined
              ? { logComplete: params.logComplete }
              : {}),
          },
          noopDiagnostic,
        )) as { exitCode: number; record: RunRecord };
      },
      cancelRun: async (runId, params) => {
        return (await this.handleRunCancel(
          runId,
          {
            ...(params.exitCode !== undefined
              ? { exitCode: params.exitCode }
              : {}),
            ...(params.reason !== undefined ? { reason: params.reason } : {}),
          },
          noopDiagnostic,
        )) as { exitCode: number; record: RunRecord };
      },
      publishOutput: async (publishTarget, outputCid, swarm, options) => {
        const parsed = await this.parseTargetUriOrPath(
          publishTarget,
          swarm,
          undefined,
          { defaultToLocal: false },
        );
        const controller = new AbortController();
        await this.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: parsed.swarmUrl,
            path: parsed.path,
            cid: outputCid,
            ...(options?.expectCid !== undefined
              ? { expect: options.expectCid }
              : {}),
          },
          noopDiagnostic,
          controller.signal,
        );
        return { target: parsed.targetLabel, cid: outputCid };
      },
      clearOpenDraftForRun: async (runId) => {
        const draftTarget = this.runDraftTargets.get(runId);
        if (!draftTarget) return;
        this.runDraftTargets.delete(runId);
        this.state.deleteOpenDraft(draftTarget.targetKey);
        try {
          await this.handleSwarmFsRm(
            {
              kind: "fs",
              swarm: LOCAL_SWARM_ALIAS,
              path: draftTarget.draftPath,
            },
            noopDiagnostic,
          );
        } catch (cause) {
          if (!(
            cause instanceof HostError && cause.code === "PATH_NOT_FOUND"
          )) {
            throw cause;
          }
        }
        this.sessionRegistry.notifyPendingDraft(runId, null);
      },
    };
  }

  createMcpBackend(): DaemonMcpBackend {
    const noopDiagnostic = (text: string) => {
      this.diagnostic?.(text);
    };

    return {
      stateDir: this.stateDir,
      startedAt: this.startedAt,
      sessionRegistry: this.sessionRegistry,

      // ---- 1. Swarms ----
      swarmList: async () => {
        const hubSwarms = await this.hubManager.list();
        const swarms = [
          {
            alias: LOCAL_SWARM_ALIAS,
            cid: LOCAL_SWARM_URL,
            url: LOCAL_SWARM_URL,
            local: true,
            kind: "local" as const,
          },
          ...this.state.swarms().map((entry) => ({
            alias: entry.alias,
            cid: entry.cid,
            url: entry.cid,
            local: false,
            kind: "legacy" as const,
          })),
          ...hubSwarms.map((entry) => ({
            alias: entry.alias,
            cid: entry.url,
            url: entry.url,
            local: false,
            hub: true,
            kind: "hub" as const,
            owner: entry.owner,
            ...(entry.swarmId !== undefined ? { swarmId: entry.swarmId } : {}),
            knownAuthorityEpoch: entry.knownAuthorityEpoch,
            ...(entry.lastSeq !== undefined ? { lastSeq: entry.lastSeq } : {}),
            ...(entry.lastHeadCid !== undefined
              ? { lastHeadCid: entry.lastHeadCid }
              : {}),
          })),
        ];
        return { defaultSwarm: LOCAL_SWARM_URL, swarms };
      },

      swarmStatus: async ({ swarm }) => {
        const target = await this.resolveTargetSwarm(
          this.resolveMcpSwarmRef(swarm),
        );
        if (target.kind === "hub") {
          const status = await this.hubManager.status(target.entry.alias);
          return {
            swarm: target.url,
            alias: status.alias,
            swarmId: status.swarmId,
            headCid: status.headCid,
            seq: status.seq,
            authorityEpoch: status.authorityEpoch,
            fsRootCid: status.fsRootCid,
            syncedAt: null,
            reachable: !status.offline,
            ...(status.offline ? { offline: true } : {}),
            transport: "hub",
            details: status,
          };
        }
        const url = target.url;
        const status = await this.withSwarmContext(
          (ctx) => inspectSwarmStatus(ctx, url, false),
          noopDiagnostic,
          { includeSecrets: false },
        );
        const rec = status as unknown as Record<string, unknown>;
        return {
          swarm: url,
          headCid: rec.headCid ?? rec.head ?? null,
          syncedAt: rec.syncedAt ?? rec.updatedAt ?? null,
          reachable: rec.reachable ?? true,
          transport: rec.transport ?? (isLocalSwarm(url) ? "local" : "p2p"),
          details: rec,
        };
      },

      swarmMembers: async ({ swarm }) => {
        const target = await this.resolveTargetSwarm(
          this.resolveMcpSwarmRef(swarm),
        );
        if (target.kind === "hub") {
          const result = await this.hubManager.members(target.entry.alias);
          return {
            swarm: target.url,
            alias: result.alias,
            members: result.members,
          };
        }
        const url = target.url;
        const result = await this.withSwarmContext(
          (ctx) => swarmMembers(ctx, url, false),
          noopDiagnostic,
          { includeSecrets: false },
        );
        const rec = result as unknown as Record<string, unknown>;
        return {
          swarm: url,
          members: Array.isArray(rec.members) ? rec.members : [],
        };
      },

      swarmMeta: async ({ swarm }) => {
        const target = await this.resolveTargetSwarm(
          this.resolveMcpSwarmRef(swarm),
        );
        if (target.kind === "hub") {
          const result = await this.hubManager.meta(target.entry.alias);
          return {
            swarm: result.swarm,
            alias: result.alias,
            swarmId: result.swarmId,
            title: result.meta.title,
            description: result.meta.description,
            schemaCid: null,
            headCid: result.headCid,
            seq: result.seq,
            meta: result.meta,
            ...(result.offline ? { offline: true } : {}),
          };
        }
        const url = target.url;
        return this.withSwarmContext(async (ctx) => {
          const header = await swarmHeader(ctx, url, false);
          const meta = await swarmMeta(ctx, header);
          const metaRec = meta as unknown as Record<string, unknown>;
          return {
            swarm: url,
            title: metaRec.title ?? metaRec.name ?? "",
            description: metaRec.description ?? "",
            schemaCid: metaRec.schemaCid ?? null,
            headCid: header.head.root,
            meta,
          };
        }, noopDiagnostic);
      },

      swarmSync: async ({ swarm }) => {
        const target = await this.resolveTargetSwarm(
          this.resolveMcpSwarmRef(swarm),
        );
        if (target.kind === "hub") {
          const result = await this.hubManager.sync(target.entry.alias);
          return {
            swarm: result.swarm,
            alias: result.alias,
            swarmId: result.swarmId,
            previousHeadCid: result.previousHeadCid,
            headCid: result.headCid,
            seq: result.seq,
            authorityEpoch: result.authorityEpoch,
            updated: result.updated,
          };
        }
        const url = target.url;
        return this.withSwarmContext(
          async (ctx) => {
            let previousHeadCid: string | null = null;
            try {
              const before = await swarmHeader(ctx, url, false);
              previousHeadCid = before.head.root;
            } catch {
              // Ignore if not cached yet.
            }
            const after = await swarmHeader(ctx, url, true);
            const headCid = after.head.root;
            return {
              swarm: url,
              previousHeadCid,
              headCid,
              updated: previousHeadCid !== headCid,
            };
          },
          noopDiagnostic,
          { forceRefresh: true },
        );
      },

      swarmJoin: async (params) => {
        this.rememberRuntimeSecret(params.joinCode);
        const result = await this.hubManager.join(params);
        this.onSwarmChange?.(result.url);
        return { ...result };
      },

      swarmConnect: async (params) => {
        const result = await this.hubManager.connect(params);
        this.onSwarmChange?.(result.url);
        return { ...result };
      },

      swarmRm: async ({ swarm }) => {
        const trimmed = swarm.trim();
        if (trimmed === LOCAL_SWARM_ALIAS || trimmed === LOCAL_SWARM_URL) {
          throw new HostError(
            'Cannot remove the built-in "local" Swarm.',
            2,
            "INVALID_ARGUMENT",
            "hub",
          );
        }
        const hubEntry = await this.hubManager.resolve(trimmed);
        if (!hubEntry) {
          throw new HostError(
            `Unknown Remote Hub Swarm "${swarm}".`,
            1,
            "SWARM_NOT_FOUND",
            "hub",
          );
        }
        const removed = await this.hubManager.remove(hubEntry.alias);
        const currentDefault = this.state.config({ includeSecrets: false })[
          "swarm.default"
        ];
        if (currentDefault === hubEntry.url) {
          this.state.resetConfig("swarm.default");
        }
        this.onSwarmChange?.();
        return {
          removed: removed?.removed ?? hubEntry.alias,
          url: hubEntry.url,
          localRegistrationOnly: true,
        };
      },

      swarmProfileUpdate: async ({ swarm, name, description }) => {
        const trimmedName = name?.trim();
        if (!trimmedName) {
          syntax("swarm_profile_update requires a non-empty name.");
        }
        const result = await this.hubManager.updateProfile(swarm, {
          name: trimmedName,
          ...(description !== undefined ? { description } : {}),
        });
        return { ...result, updated: true };
      },

      // ---- 2. File System ----
      fsLs: async ({ target, swarm, path, recursive, all }) => {
        const defaultSwarm = this.defaultSwarmForMcpTarget(target, swarm, true);
        const body: Record<string, unknown> = {
          ...(target !== undefined ? { target } : {}),
          ...(swarm !== undefined
            ? { swarm }
            : defaultSwarm !== undefined
              ? { swarm: defaultSwarm }
              : {}),
          ...(path !== undefined ? { path } : {}),
          ...(recursive !== undefined ? { recursive } : {}),
          ...(all !== undefined ? { all } : {}),
        };
        const result = (await this.handleSwarmFsLs(
          body,
          noopDiagnostic,
        )) as Record<string, unknown>;
        const rawEntries = Array.isArray(result.entries)
          ? (result.entries as Array<Record<string, unknown>>)
          : [];
        const store = rawEntries.some((entry) => entry.kind === "unknown")
          ? await this.getStore()
          : undefined;
        const entries = await Promise.all(
          rawEntries.map(async (record) => {
            if (
              record.kind === "unknown" &&
              store &&
              typeof record.cid === "string"
            ) {
              try {
                const parsedCid = CID.parse(record.cid);
                const bytes = await store.block.get(parsedCid.toString());
                const meta = inspectBlockMetadata(parsedCid, bytes);
                return {
                  ...record,
                  kind: meta.kind,
                };
              } catch {
                return record;
              }
            }
            return record;
          }),
        );
        const resolvedPath =
          typeof result.path === "string" && result.path.length > 0
            ? result.path
            : path && path.length > 0
              ? path
              : "/";
        return {
          swarm: result.swarm ?? null,
          rootCid: result.rootCid ?? null,
          path: resolvedPath,
          recursive: Boolean(result.recursive),
          all: Boolean(result.all),
          truncated: Boolean(result.truncated),
          entries,
        };
      },

      fsStat: async ({ target, swarm, path }) => {
        let effectiveTarget = target;
        // Keep backward compatibility for bare CIDs passed directly to MCP fs_stat.
        if (
          effectiveTarget !== undefined &&
          !/^(?:ipab|ipfs):/i.test(effectiveTarget)
        ) {
          const bareCid = tryParseCid(effectiveTarget);
          if (bareCid) {
            effectiveTarget = `ipfs://${bareCid}`;
          }
        }
        const defaultSwarm = this.defaultSwarmForMcpTarget(
          effectiveTarget,
          swarm,
          true,
        );
        const body: Record<string, unknown> = {
          ...(effectiveTarget !== undefined ? { target: effectiveTarget } : {}),
          ...(swarm !== undefined
            ? { swarm }
            : defaultSwarm !== undefined
              ? { swarm: defaultSwarm }
              : {}),
          ...(path !== undefined ? { path } : {}),
        };
        const result = (await this.handleSwarmFsStat(
          body,
          noopDiagnostic,
        )) as SwarmFsStatResult;
        // Only inspect Bundle schemaCid & cardPreview when the node is actually a Bundle directory.
        let schemaCid: string | null = null;
        let cardPreview: DaemonCardPreview | undefined;
        if (
          result.kind === "directory" &&
          result.isBundle === true &&
          typeof result.cid === "string"
        ) {
          try {
            const hubEntry =
              typeof result.swarm === "string" &&
              result.swarm.length > 0 &&
              !isLocalSwarm(result.swarm)
                ? await this.hubManager.resolve(result.swarm)
                : undefined;
            cardPreview = await this.readDaemonCardPreview(
              result.cid,
              undefined,
              DAEMON_API_PREVIEW_SCOPE_ID,
              hubEntry,
            );
            schemaCid = cardPreview.schemaCid;
          } catch {
            try {
              const inspected = (await this.handleStoreInspect(
                { ref: result.cid },
                new AbortController().signal,
                noopDiagnostic,
              )) as Record<string, unknown>;
              const typeCid = inspected.typeCid ?? inspected.schemaCid;
              if (typeof typeCid === "string") schemaCid = typeCid;
            } catch {
              // Non-Bundle or unreadable manifest simply has no schemaCid.
            }
          }
        }
        const isDirectCidTarget =
          effectiveTarget !== undefined && /^ipfs:\/\//i.test(effectiveTarget);
        const effectiveKind =
          isDirectCidTarget && result.isBundle === true && schemaCid !== null
            ? "bundle"
            : result.kind;
        return {
          target:
            target ??
            (result.swarm
              ? `ipab://${result.swarm}/${result.path}`
              : `ipfs://${result.rootCid}${result.path ? `/${result.path}` : ""}`),
          exists: Boolean(result.cid || result.virtual),
          kind: effectiveKind,
          cid: result.cid,
          size: result.size,
          ...(result.entryCount !== undefined
            ? { entryCount: result.entryCount }
            : {}),
          ...(result.isBundle !== undefined
            ? { isBundle: result.isBundle }
            : {}),
          schemaCid,
          ...(cardPreview !== undefined ? { cardPreview } : {}),
          swarm: result.swarm,
          rootCid: result.rootCid,
          path: result.path,
        };
      },

      fsCat: async ({ target, swarm, path, offset, maxBytes, raw }) => {
        const limit = maxBytes ?? 262144;
        if (!Number.isSafeInteger(limit) || limit < 1) {
          syntax("Invalid maxBytes; expected a positive integer.");
        }
        const defaultSwarm = this.defaultSwarmForMcpTarget(
          target,
          swarm,
          false,
        );
        const body: Record<string, unknown> = {
          ...(target !== undefined ? { target } : {}),
          ...(swarm !== undefined
            ? { swarm }
            : defaultSwarm !== undefined
              ? { swarm: defaultSwarm }
              : {}),
          ...(path !== undefined ? { path } : {}),
          ...(offset !== undefined ? { offset } : {}),
          limit: limit + 1,
          ...(raw !== undefined ? { raw } : {}),
        };
        const resolved = await this.resolveFsCat(body, noopDiagnostic);
        if (resolved.mode === "hub") {
          const combined = Buffer.from(
            resolved.bytes.buffer,
            resolved.bytes.byteOffset,
            resolved.bytes.byteLength,
          );
          const truncated = combined.byteLength > limit;
          const payload = truncated ? combined.subarray(0, limit) : combined;
          const binary = isBinaryBuffer(payload, !truncated);
          return {
            cid: resolved.cid,
            path: resolved.path,
            swarm: resolved.swarm,
            alias: resolved.alias,
            kind: resolved.kind,
            size: resolved.size,
            offset: resolved.offset,
            bytesRead: payload.byteLength,
            truncated,
            encoding: binary ? "base64" : "utf8",
            content: binary
              ? payload.toString("base64")
              : payload.toString("utf8"),
            seq: resolved.seq,
            headCid: resolved.headCid,
            ...(resolved.offline ? { offline: true } : {}),
          };
        }
        try {
          const chunks: Uint8Array[] = [];
          let total = 0;
          for await (const chunk of readCatStream(
            resolved.ctx.store,
            resolved.cid,
            resolved.kind,
            { offset: resolved.offset, limit: limit + 1 },
          )) {
            chunks.push(chunk);
            total += chunk.byteLength;
            if (total > limit) break;
          }
          const combined = Buffer.concat(chunks);
          const truncated = combined.byteLength > limit;
          const payload = truncated ? combined.subarray(0, limit) : combined;
          const binary = isBinaryBuffer(payload, !truncated);
          return {
            cid: resolved.cid,
            path: resolved.path,
            swarm: resolved.swarm,
            kind: resolved.kind,
            size: resolved.size,
            offset: resolved.offset,
            bytesRead: payload.byteLength,
            truncated,
            encoding: binary ? "base64" : "utf8",
            content: binary
              ? payload.toString("base64")
              : payload.toString("utf8"),
          };
        } finally {
          await this.finishSwarmContext(resolved.ctx);
        }
      },

      bundleInspect: async ({ target, filePath, maxBytes }) => {
        const controller = new AbortController();
        const named = parseNameReference(target);
        const swarm = named?.swarm
          ? await this.resolveMcpSwarmUrl(named.swarm)
          : named
            ? LOCAL_SWARM_URL
            : undefined;
        const inspected = (await this.handleStoreInspect(
          { ref: target, ...(swarm ? { swarm } : {}) },
          controller.signal,
          noopDiagnostic,
        )) as Record<string, unknown>;
        const cid = typeof inspected.cid === "string" ? inspected.cid : target;
        if (!filePath) {
          let cardPreview: DaemonCardPreview | undefined;
          try {
            cardPreview = await this.readDaemonCardPreview(
              cid,
              controller.signal,
            );
          } catch {
            // Non-content bundles (e.g. schema blocks) omit cardPreview.
          }
          return {
            cid,
            schemaCid: inspected.typeCid ?? inspected.schemaCid ?? null,
            files: inspected.files ?? [],
            manifest: inspected.manifest ?? null,
            ...(cardPreview !== undefined ? { cardPreview } : {}),
          };
        }
        const limit = maxBytes ?? 256 * 1024;
        const bundle = await openBundle(CID.parse(cid), {
          resolveCid: (key, options) =>
            this.resolveCidWithBuiltins(key, options),
        });
        const stream = await bundle.readFile(filePath);
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        for await (const chunk of stream) {
          const buf = Buffer.from(chunk);
          if (total + buf.byteLength > limit) {
            chunks.push(buf.subarray(0, Math.max(0, limit - total)));
            truncated = true;
            break;
          }
          chunks.push(buf);
          total += buf.byteLength;
        }
        const content = Buffer.concat(chunks).toString("utf8");
        return {
          cid,
          schemaCid: bundle.schemaKey,
          filePath,
          files: inspected.files ?? [],
          content,
          truncated,
        };
      },

      fsSet: async ({ target, cid, expectedCid }) => {
        if (!tryParseCid(cid)) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "cid" must be a valid CID.',
            { field: "cid" },
            2,
          );
        }
        if (expectedCid !== undefined && !tryParseCid(expectedCid)) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "expectedCid" must be a valid CID.',
            { field: "expectedCid" },
            2,
          );
        }
        const parsed = await this.parseTargetUriOrPath(
          target,
          undefined,
          undefined,
          { defaultToLocal: true },
        );
        const controller = new AbortController();
        const res = (await this.handleSwarmFsSet(
          {
            kind: "fs",
            swarm: parsed.swarmUrl,
            path: parsed.path,
            cid,
            ...(expectedCid !== undefined ? { expect: expectedCid } : {}),
          },
          noopDiagnostic,
          controller.signal,
        )) as Record<string, unknown>;
        return {
          target: parsed.targetLabel,
          previousCid: res.previousCid ?? null,
          cid: res.cid ?? cid,
          headCid: res.headCid ?? null,
        };
      },

      fsRm: async ({ target, expectedCid }) => {
        if (expectedCid !== undefined && !tryParseCid(expectedCid)) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "expectedCid" must be a valid CID.',
            { field: "expectedCid" },
            2,
          );
        }
        const parsed = await this.parseTargetUriOrPath(
          target,
          undefined,
          undefined,
          { defaultToLocal: true },
        );
        const res = (await this.handleSwarmFsRm(
          {
            kind: "fs",
            swarm: parsed.swarmUrl,
            path: parsed.path,
            ...(expectedCid !== undefined ? { expect: expectedCid } : {}),
          },
          noopDiagnostic,
        )) as Record<string, unknown>;
        return {
          target: parsed.targetLabel,
          removedCid: res.removedCid ?? res.previousCid ?? null,
          headCid: res.headCid ?? null,
        };
      },

      fsSearch: async ({ query, swarm, limit }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const res = (await this.handleSwarmSearch(
          {
            swarm: url,
            q: query,
            ...(limit !== undefined ? { limit } : {}),
          },
          noopDiagnostic,
        )) as Record<string, unknown>;
        const matches = Array.isArray(res.matches)
          ? res.matches
          : Array.isArray(res.items)
            ? res.items
            : [];
        const items = matches.map((rawItem) => {
          const item =
            rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)
              ? (rawItem as Record<string, unknown>)
              : {};
          const bundle =
            item.bundle &&
            typeof item.bundle === "object" &&
            !Array.isArray(item.bundle)
              ? (item.bundle as Record<string, unknown>)
              : undefined;
          const aliasOrSwarm =
            typeof item.alias === "string" && item.alias
              ? item.alias
              : typeof item.swarm === "string" && item.swarm
                ? item.swarm
                : url;
          const name = typeof item.name === "string" ? item.name : "";
          const target =
            typeof item.reference === "string" && item.reference
              ? item.reference
              : typeof item.target === "string" && item.target
                ? item.target
                : name
                  ? `ipab://${aliasOrSwarm}/${name.replace(/^\/+/, "")}`
                  : "";
          const cid =
            typeof item.targetCid === "string"
              ? item.targetCid
              : typeof item.cid === "string"
                ? item.cid
                : null;
          const schemaCid =
            typeof bundle?.schemaCid === "string"
              ? bundle.schemaCid
              : typeof item.schemaCid === "string"
                ? item.schemaCid
                : null;
          const snippetParts = [
            typeof bundle?.title === "string" ? bundle.title.trim() : "",
            typeof bundle?.description === "string"
              ? bundle.description.trim()
              : "",
          ].filter(Boolean);
          const snippet =
            typeof item.snippet === "string" && item.snippet.trim()
              ? item.snippet.trim()
              : snippetParts.length > 0
                ? snippetParts.join(" — ")
                : undefined;
          return {
            ...item,
            target,
            cid,
            schemaCid,
            ...(snippet !== undefined ? { snippet } : {}),
          };
        });
        return { items, swarm: url };
      },

      historyList: ({ limit, target, status }) => {
        const result = this.handleRunsList({
          ...(limit !== undefined ? { limit } : {}),
          ...(status !== undefined ? { status } : {}),
        }) as { items?: RunRecord[] };
        let runs = Array.isArray(result.items) ? result.items : [];
        if (target) {
          runs = runs.filter(
            (r) =>
              r.appCid === target ||
              r.outputCid === target ||
              r.argv.includes(target),
          );
        }
        return Promise.resolve({
          runs: runs.map((r) => ({
            runId: r.id,
            target: r.argv[0] ?? r.appCid,
            inputCid: r.argv[0] ?? null,
            outputCid: r.outputCid,
            outputPath: r.outputPath ? `ipab://local/${r.outputPath}` : null,
            status: r.status,
            startedAt: r.startedAt,
            ...(r.endedAt ? { finishedAt: r.endedAt } : {}),
          })),
        });
      },

      sessionListUnified: (params) => this.listUnifiedSessions(params),

      sessionInspectUnified: async (sessionId) => {
        const detail = await this.inspectUnifiedSession(sessionId);
        return {
          session: detail.session as Record<string, unknown>,
          tools: detail.tools,
          views: detail.views,
          ...(detail.run !== undefined ? { run: detail.run } : {}),
        };
      },

      sessionNoteSet: (params) =>
        this.setSessionNote(
          params.sessionId,
          params.note,
          params.expectedNoteVersion,
        ),

      sessionNoteHistory: (params) =>
        this.getSessionNoteHistory(params.sessionId, {
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.order !== undefined ? { order: params.order } : {}),
          ...(params.beforeSeq !== undefined
            ? { beforeSeq: params.beforeSeq }
            : {}),
          ...(params.afterSeq !== undefined
            ? { afterSeq: params.afterSeq }
            : {}),
        }),

      // ---- 4. Profile ----
      profileGet: async () => {
        const profile = (await this.withSwarmContext(
          (ctx) => accountProfile(ctx),
          noopDiagnostic,
          { includeSecrets: false },
        )) as unknown as Record<string, unknown>;
        const hubCount = (await this.hubManager.list()).length;
        return {
          identityId: profile.publicKey ?? profile.account ?? profile.id ?? "",
          name: profile.name ?? "",
          description: profile.description ?? "",
          ...(profile.publicKey ? { publicKey: profile.publicKey } : {}),
          swarmsCount: this.state.swarms().length + 1 + hubCount,
          profile,
        };
      },

      profileUpdate: async ({ name, description }) => {
        const updated = (await this.handleSwarmGovernance(
          "profile",
          {
            ...(name !== undefined ? { name } : {}),
            ...(description !== undefined ? { description } : {}),
          },
          noopDiagnostic,
        )) as Record<string, unknown>;
        const profile =
          updated.profile && typeof updated.profile === "object"
            ? (updated.profile as Record<string, unknown>)
            : updated;
        return {
          identityId: profile.publicKey ?? profile.account ?? profile.id ?? "",
          name: profile.name ?? name ?? "",
          description: profile.description ?? description ?? "",
          updated: true,
        };
      },

      configGet: ({ key }) => {
        const saved = this.state.config({ includeSecrets: false });
        const items = effectiveConfig(
          saved,
          { json: false, stateDir: this.stateDir },
          this.env,
          (reference) => this.state.resolveSwarm(reference),
        ).map(visibleConfig);
        if (key) {
          const resolvedKey =
            key === "state-dir" ? "state-dir" : configKey(key);
          const found = items.find((entry) => entry.key === resolvedKey);
          return Promise.resolve({ items: found ? [found] : [] });
        }
        return Promise.resolve({ items });
      },

      // ---- 5. Apps ----
      appList: async ({ swarm, query }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const result = await this.handleSwarmAppsList(
          {
            swarm: url,
            ...(query !== undefined ? { query } : {}),
          },
          noopDiagnostic,
        );
        return result as unknown as Record<string, unknown>;
      },

      appInspect: async ({ app, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const result = await this.handleSwarmAppsInspect(
          {
            swarm: url,
            app,
          },
          noopDiagnostic,
        );
        return result as unknown as Record<string, unknown>;
      },

      appSet: async ({ name, appRef, swarm, replace, expectedCid }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const result = await this.handleSwarmAppsSet(
          {
            swarm: url,
            name,
            appRef,
            ...(replace !== undefined ? { replace } : {}),
            ...(expectedCid !== undefined ? { expect: expectedCid } : {}),
          },
          noopDiagnostic,
        );
        return result;
      },

      appRm: async ({ name, swarm, expectedCid }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const result = await this.handleSwarmAppsRm(
          {
            swarm: url,
            name,
            ...(expectedCid !== undefined ? { expect: expectedCid } : {}),
          },
          noopDiagnostic,
        );
        return result;
      },

      bindingList: async ({ swarm, query, onlyBound }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const result = await this.handleSwarmBindingsList(
          {
            swarm: url,
            ...(query !== undefined ? { query } : {}),
            onlyBound: onlyBound ?? false,
          },
          noopDiagnostic,
        );
        return result as unknown as Record<string, unknown>;
      },

      bindingInspect: async ({ schemaCid, target, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const result = await this.handleSwarmBindingsInspect(
          {
            swarm: url,
            ...(schemaCid !== undefined ? { schemaCid } : {}),
            ...(target !== undefined ? { target } : {}),
          },
          noopDiagnostic,
        );
        return result as unknown as Record<string, unknown>;
      },

      bindingResolve: async ({ target, schemaCid, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        if (!target && !schemaCid) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Either "target" or "schemaCid" is required for binding_resolve.',
            {},
            2,
          );
        }
        const targetOrSchema = schemaCid ?? target!;
        const result = await this.handleBindingResolve(
          {
            swarm: url,
            targetOrSchema,
          },
          noopDiagnostic,
        );
        return {
          ...result,
          target: target ?? result.target,
        };
      },

      bindingSet: async ({ schemaCid, appRef, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const controller = new AbortController();
        const res = (await this.handleSwarmFsSet(
          {
            kind: "register",
            swarm: url,
            schema: schemaCid,
            app: appRef,
            replace: true,
          },
          noopDiagnostic,
          controller.signal,
        )) as Record<string, unknown>;
        return {
          schemaCid,
          appCid: res.appCid ?? appRef,
          updated: true,
        };
      },

      bindingRm: async ({ schemaCid, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        await this.handleSwarmFsRm(
          {
            kind: "register",
            swarm: url,
            schema: schemaCid,
          },
          noopDiagnostic,
        );
        return { schemaCid, updated: true };
      },

      // ---- 6. Templates ----
      templateList: async ({ swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const list = await this.withSwarmContext(
          (ctx) => swarmTemplates(ctx, url),
          noopDiagnostic,
          { includeSecrets: false },
        );
        return {
          swarm: url,
          templates: list.map((tpl) => {
            const rec = tpl as unknown as Record<string, unknown>;
            return {
              name: rec.name ?? "",
              cid: rec.cid ?? rec.templateCid ?? "",
              schemaCid: rec.schemaCid ?? rec.typeCid ?? null,
              ...(typeof rec.description === "string"
                ? { description: rec.description }
                : {}),
            };
          }),
        };
      },

      templateInspect: async ({ template, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        return this.withSwarmContext(async (ctx) => {
          let resolvedCid: string;
          if (tryParseCid(template)) {
            resolvedCid = template;
          } else if (parseNameReference(template)) {
            const resolved = await resolveReference(
              ctx,
              template,
              url,
              (localRef) => this.state.resolve(localRef),
            );
            resolvedCid = resolved.cid;
          } else {
            resolvedCid = await resolveTemplateSelector(ctx, template, url);
          }
          const inspected = await inspectTemplate(ctx.store, resolvedCid);
          const outputTree = await templateOutputTree(
            ctx.store,
            inspected.templateCid,
          );
          return {
            name: inspected.title || template,
            cid: inspected.templateCid,
            schemaCid: inspected.typeCid,
            description: inspected.description,
            parameters: inspected.parameters,
            outputTree,
          };
        }, noopDiagnostic);
      },

      templateSet: async ({ name, cid, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const controller = new AbortController();
        const res = (await this.handleSwarmFsSet(
          {
            kind: "template",
            swarm: url,
            name,
            source: cid,
          },
          noopDiagnostic,
          controller.signal,
        )) as Record<string, unknown>;
        return { name, cid: res.cid ?? cid, updated: true };
      },

      templateRm: async ({ name, swarm, expectedCid }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        let expect = expectedCid;
        if (expect === undefined) {
          try {
            const items = await this.withSwarmContext(
              (ctx) => swarmTemplates(ctx, url, name),
              noopDiagnostic,
              { includeSecrets: false },
            );
            expect = items[0]?.targetCid ?? items[0]?.templateCid;
          } catch (cause) {
            if (
              cause instanceof HostError &&
              cause.message.includes("was not found")
            ) {
              throw new SessionRegistryError(
                "NOT_FOUND",
                `Template "${name}" was not found in swarm "${url}".`,
                { name, swarm: url },
                1,
              );
            }
            throw cause;
          }
        }
        if (!expect) {
          throw new SessionRegistryError(
            "NOT_FOUND",
            `Template "${name}" was not found in swarm "${url}".`,
            { name, swarm: url },
            1,
          );
        }
        await this.handleSwarmFsRm(
          {
            kind: "template",
            swarm: url,
            name,
            expect,
          },
          noopDiagnostic,
        );
        return { name, updated: true };
      },

      // ---- 7. Skills ----
      skillList: async ({ swarm, schemaCid }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        return this.withSwarmContext(
          async (ctx) => {
            const skills: Array<Record<string, unknown>> = [];
            if (schemaCid) {
              const resolvedSchema = this.state.resolve(
                schemaAlias(schemaCid),
                true,
              );
              const bound = await swarmTypeSkill(ctx, url, resolvedSchema);
              if (bound) {
                skills.push({
                  name: bound.name,
                  cid: bound.cid,
                  schemaCid: bound.schemaCid,
                  ...(bound.description
                    ? { description: bound.description }
                    : {}),
                });
              }
            } else {
              const owner = `mcp-skill-list:${randomUUID()}`;
              try {
                const universal = await swarmSkills(ctx, url, [], owner);
                for (const s of universal) {
                  skills.push({
                    name: s.name,
                    cid: s.cid,
                    ...(s.description ? { description: s.description } : {}),
                  });
                }
              } finally {
                await ctx.store.retain(owner, []).catch(() => {});
              }
              const typed = await swarmTypeSkills(ctx, url);
              for (const t of typed) {
                skills.push({
                  name: t.name,
                  cid: t.cid,
                  schemaCid: t.schemaCid,
                  ...(t.description ? { description: t.description } : {}),
                });
              }
            }
            return { swarm: url, skills };
          },
          noopDiagnostic,
          { includeSecrets: false },
        );
      },

      skillGet: async ({ skill, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        return this.withSwarmContext(async (ctx) => {
          let cid: string;
          let skillName = skill;
          if (tryParseCid(skill)) {
            cid = skill;
          } else if (parseNameReference(skill)) {
            const resolved = await resolveReference(
              ctx,
              skill,
              url,
              (localRef) => this.state.resolve(localRef),
            );
            cid = resolved.cid;
          } else {
            const owner = `mcp-skill-get:${randomUUID()}`;
            try {
              const list = await swarmSkills(ctx, url, [], owner);
              const found = list.find(
                (s) => s.name === skill || s.identity === skill,
              );
              if (found) {
                cid = found.cid;
                skillName = found.identity || found.name;
              } else {
                const typed = await swarmTypeSkills(ctx, url);
                const foundTyped = typed.find(
                  (t) => t.name === skill || t.schemaCid === skill,
                );
                if (foundTyped) {
                  cid = foundTyped.cid;
                  skillName = foundTyped.name;
                } else if (skill.startsWith("builtin://")) {
                  const resolved = await resolveReference(
                    ctx,
                    skill,
                    url,
                    (localRef) => this.state.resolve(localRef),
                  );
                  cid = resolved.cid;
                } else {
                  throw new HostError(
                    `Skill "${skill}" was not found.`,
                    1,
                    "NOT_FOUND",
                    "state",
                  );
                }
              }
            } finally {
              await ctx.store.retain(owner, []).catch(() => {});
            }
          }
          const bundle = await openBundle(CID.parse(cid), {
            resolveCid: (key, options) =>
              this.resolveCidWithBuiltins(key, options, ctx.store),
          });
          const entryStream = await bundle.readFile(bundle.manifest.entry);
          const chunks: Buffer[] = [];
          for await (const chunk of entryStream) {
            chunks.push(Buffer.from(chunk));
          }
          return {
            name: bundle.manifest.title || skillName,
            cid,
            content: Buffer.concat(chunks).toString("utf8"),
            metadata: {
              title: bundle.manifest.title,
              description: bundle.manifest.description,
              entry: bundle.manifest.entry,
              schemaCid: bundle.schemaKey,
            },
          };
        }, noopDiagnostic);
      },

      skillSet: async ({ name, cid, schemaCid, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const controller = new AbortController();
        await this.handleSwarmFsSet(
          {
            kind: "skill",
            swarm: url,
            skill: cid,
            global: !schemaCid,
            ...(schemaCid ? { types: [schemaCid] } : {}),
            replace: true,
          },
          noopDiagnostic,
          controller.signal,
        );
        return {
          name,
          cid,
          ...(schemaCid ? { schemaCid } : {}),
          updated: true,
        };
      },

      skillRm: async ({ name, schemaCid, swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        await this.handleSwarmFsRm(
          {
            kind: "skill",
            swarm: url,
            ...(!schemaCid ? { globalName: name } : {}),
            ...(schemaCid ? { types: [schemaCid] } : {}),
          },
          noopDiagnostic,
        );
        return { name, ...(schemaCid ? { schemaCid } : {}), updated: true };
      },

      skillSync: async ({ swarm }) => {
        const url = await this.resolveMcpSwarmUrl(swarm);
        const result = await this.withSwarmContext(async (ctx) => {
          await swarmHeader(ctx, url, true, "local-first");
          ctx.forceRefresh = false;
          const managed = await manageSkills(ctx, url, {
            sync: true,
            names: [],
            agents: [],
            overrideExisting: false,
            dryRun: false,
            yes: true,
            tty: false,
            confirm: () => Promise.resolve(false),
            preview: (text) => ctx.diagnostic?.(`[${url}] ${text}`),
          });
          if (!managed.ok) {
            throw new HostError(
              "Skills synchronization failed; inspect conflicts and installer diagnostics above. Existing protected installations were preserved.",
            );
          }
          return managed;
        }, noopDiagnostic);
        const synced = result.results.filter(
          (entry) =>
            entry.status === "installed" || entry.status === "recovered",
        );
        const syncedNames = new Set(synced.map((entry) => entry.name));
        const failedNames = new Set(
          result.results
            .filter((entry) => entry.status === "failed")
            .map((entry) => entry.name),
        );
        const skipped = result.items
          .filter(
            (item) =>
              !syncedNames.has(item.name) && !failedNames.has(item.name),
          )
          .map((item) => ({
            name: item.name,
            cid: item.cid,
            status: item.status,
            ...(item.problems.length > 0 ? { problems: item.problems } : {}),
          }));
        return {
          swarm: url,
          synced,
          skipped,
          details: {
            ok: result.ok,
            installer: result.installer,
            agents: result.agents,
            items: result.items,
            results: result.results,
            orphaned: result.orphaned,
          },
        };
      },
    };
  }
}

export function createDaemonApiHandler(service: DaemonService): ((
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>) & {
  readonly handlesDaemonShutdown: true;
  readonly beforeIdleShutdown: () => Promise<boolean>;
} {
  const handler = (request: IncomingMessage, response: ServerResponse) =>
    service.handleRequest(request, response);
  return Object.assign(handler, {
    handlesDaemonShutdown: true as const,
    beforeIdleShutdown: async () => {
      const res = await service.requestShutdown({ force: false });
      return res.accepted;
    },
  });
}

export { isLocalSwarm };
