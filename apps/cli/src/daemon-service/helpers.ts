import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import {
  bundleLimits,
  parseBundleManifest,
  type BundleCardPreview,
} from "@ipab/bundle";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import {
  IPAB_CHANNEL_MAX_IN_FLIGHT,
  IPAB_CHANNEL_PRE_LISTENER_BUFFER,
  validateChannelPayload,
  type KernelChannelEndpoint,
} from "@ipab/app-protocol/protocol";
import { IpfsStore, type StoreConfiguration } from "@ipab/ipfs-store";
import type { builtinContent } from "../builtins.js";
import { isLocalSwarm, LOCAL_SWARM_ALIAS, LOCAL_SWARM_URL } from "../config.js";
import type { DaemonErrorPayload } from "../daemon-protocol.js";
import {
  SessionRegistryError,
  type PreparedOpenTarget,
} from "../daemon-session-registry.js";
import type { DaemonTelemetry } from "../daemon-telemetry.js";
import { HostError, message, object, syntax } from "../errors.js";
import type { Ownership, StoreFactory } from "../history.js";
import type { ContextHandler, ContextServer } from "../ipc.js";
import type { OutputSpace } from "../space.js";
import type { RunRecord, State } from "../state.js";
import { artifactValue, type InProcessKeyedMutex } from "../swarm.js";
import { inspectBlockMetadata, readCatStream } from "../swarm-fs-core.js";
import type { createConsoleGrant } from "../system-console.js";
import { resolveUnixfsPath } from "../unixfs-tree.js";

export type BuiltinContent = Awaited<ReturnType<typeof builtinContent>>;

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

export interface BridgedRunChannel {
  readonly channelId: string;
  readonly name: string;
  readonly maxFrameBytes: number;
  sessionId: string;
  readonly endpoint: KernelChannelEndpoint;
  deliverInbound(payload: JsonRpcMessage): void;
  closeFromRemote(reason?: string): void;
  attachStream(response: ServerResponse, signal: AbortSignal): Promise<void>;
}

export function createBridgedRunChannel(options: {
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

export interface ActiveRunSession {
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

export function canonicalLocalPath(inputPath: string): string {
  const abs = resolve(inputPath);
  if (process.platform === "win32") {
    const slashed = abs.replaceAll("\\", "/").toLowerCase();
    return slashed.length > 3 && slashed.endsWith("/")
      ? slashed.replace(/\/+$/, "")
      : slashed;
  }
  return abs.length > 1 && abs.endsWith("/") ? abs.replace(/\/+$/, "") : abs;
}

export interface OpenDraftTarget {
  readonly targetKey: string;
  readonly draftPath: string;
}

export function sanitizeDraftSegment(value: string): string {
  const cleaned = value
    .replaceAll(":", "_")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return "_";
  return cleaned;
}

export function normalizeLocalPathForDraft(canonicalAbs: string): string {
  const segments = canonicalAbs
    .split(/[/\\]+/)
    .map((segment) => segment.replaceAll(":", ""))
    .filter(
      (segment) => segment.length > 0 && segment !== "." && segment !== "..",
    )
    .map((segment) => sanitizeDraftSegment(segment));
  return segments.length > 0 ? segments.join("/") : "_root";
}

export function resolveOpenDraftTarget(params: {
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

export function stripIpabUriTrailingSlash(reference: string): string {
  const match = /^(ipab:\/\/[^/]*\/)(.*)$/is.exec(reference);
  if (!match) return reference;
  const trimmedPath = match[2]!.replace(/\/+$/, "");
  return `${match[1]!}${trimmedPath}`;
}

export function isCasConflictError(cause: unknown): boolean {
  return (
    cause instanceof HostError &&
    (cause.code === "EDIT_CONFLICT" ||
      cause.code === "CAS_CONFLICT" ||
      cause.code === "CONFLICT" ||
      cause.code === "PATH_CONFLICT")
  );
}

export const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

export function normalizeStoreConfig(
  configuration: StoreConfiguration,
): string {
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

export function storeFactoryFor(shared: IpfsStore): StoreFactory {
  const sharedConfig = normalizeStoreConfig(shared.configuration);
  return (configuration: StoreConfiguration) => {
    if (normalizeStoreConfig(configuration) === sharedConfig) {
      return shared.scope();
    }
    return new IpfsStore(configuration);
  };
}

export function requireSwarmParam(body: Record<string, unknown>): string {
  const value = body.swarm;
  if (typeof value !== "string" || !value.trim()) {
    syntax(
      "Explicit swarm parameter is required; daemon has no implicit current swarm.",
    );
  }
  return value.trim();
}

export function defined<T extends Record<string, unknown>>(
  entries: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entries)) {
    if (v !== undefined) out[k] = v;
  }
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export function optionalString(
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

export function tryParseCid(value: string): string | undefined {
  try {
    return CID.parse(value).toV1().toString();
  } catch {
    return undefined;
  }
}

export function requireString(
  body: Record<string, unknown>,
  key: string,
): string {
  const value = body[key];
  if (typeof value !== "string" || !value.length) {
    syntax(`Field "${key}" must be a non-empty string.`);
  }
  return value;
}

export function optionalBoolean(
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

export function optionalNumber(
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

export function optionalStringArray(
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

export function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    syntax("Invalid URL-encoded path segment.");
  }
}

export async function readJsonBody(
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

export function errorToPayload(cause: unknown): {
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

export type ResolvedBundleEntry =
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

export async function readSmallUnixfsFile(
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

export async function inspectBundleEntry(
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

export async function readExportedBundleManifest(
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
