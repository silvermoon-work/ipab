import type { ChildProcess } from "node:child_process";
import { ContentError, type IpfsStore } from "@ipab/ipfs-store";
import { openBundle } from "@ipab/bundle";
import {
  IPAB_ABI_VERSION,
  IPAB_BACKGROUND_RETENTION_CAPABILITY,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
  type DirEntry,
  type JsonRpcMessage,
  type SessionBackgroundRetention,
  type ShutdownRequestReason,
} from "@ipab/app-protocol";
import {
  IPAB_CHANNEL_MAX_IN_FLIGHT,
  IPAB_CHANNEL_PRE_LISTENER_BUFFER,
  IPAB_RETENTION_REQUEST_ID_MAX_CHARS,
  isChannelCloseFrame,
  isChannelMessageFrame,
  isRetentionReleaseFrame,
  isRetentionSetFrame,
  isShutdownResponseFrame,
  isValidChannelName,
  validateChannelPayload,
  type ChannelCloseFrame,
  type ChannelMessageFrame,
  type KernelChannelEndpoint,
  type KernelChannelHandler,
  type KernelHandshakeResult,
  type RetentionResponseFrame,
  type ShutdownCancelFrame,
  type ShutdownRequestFrame,
  type ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import { isSwarmRootSchema } from "./swarm-meta.js";
import { CID } from "multiformats/cid";
import { HostError, message, object } from "./errors.js";
import {
  beginShutdownSpan,
  endShutdownSpan,
  recordShutdownTrace,
} from "./shutdown-trace.js";
import {
  requestFrame,
  type BundleInspection,
  type OpenPendingDraftDescriptor,
  type OpenTargetDescriptor,
  type Reply,
  type SaveOpenDraftResult,
  type SaveOpenTargetResult,
} from "./context.js";
import {
  CHUNK_BYTES,
  deriveBundleWithSchema,
  type DeriveBundleOptions,
  type OutputSpace,
  relativePath,
} from "./space.js";
import type { Ownership } from "./history.js";

export type { KernelChannelEndpoint, KernelChannelHandler };

const MAX_DIR_RESPONSE_BYTES = 1_048_576;

function hasMissingBlockCause(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth++) {
    if (current instanceof ContentError && current.code === "missing_block") {
      return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}
const DIRECTORY_ENTRY_READ_CONCURRENCY = 8;
const MAX_HOST_RETENTION_TTL_MS = 604_800_000;

export interface ContextRetentionHandler {
  readonly set: (
    params: { readonly reason: string; readonly ttlMs?: number },
    signal: AbortSignal,
  ) => Promise<SessionBackgroundRetention> | SessionBackgroundRetention;
  readonly release: (signal: AbortSignal) => Promise<void> | void;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function extractRetentionRequestHeader(frame: unknown): {
  readonly kind: "lifecycle.retention.set" | "lifecycle.retention.release";
  readonly requestId: string;
} | null {
  if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
    return null;
  }
  const rec = frame as Record<string, unknown>;
  if (
    rec.version !== 1 ||
    (rec.kind !== "lifecycle.retention.set" &&
      rec.kind !== "lifecycle.retention.release")
  ) {
    return null;
  }
  if (
    typeof rec.requestId !== "string" ||
    rec.requestId.trim().length === 0 ||
    rec.requestId.length > IPAB_RETENTION_REQUEST_ID_MAX_CHARS ||
    hasControlChars(rec.requestId)
  ) {
    return null;
  }
  return {
    kind: rec.kind,
    requestId: rec.requestId,
  };
}

class ByteQueue implements AsyncIterable<Uint8Array> {
  private item: { bytes: Uint8Array; consumed: () => void } | undefined;
  private wake: (() => void) | undefined;
  private ended = false;
  private error: Error | undefined;
  async push(bytes: Uint8Array): Promise<void> {
    if (this.ended || this.error || this.item)
      throw new HostError(
        "Output stream is closed or exceeds backpressure capacity.",
      );
    await new Promise<void>((resolve) => {
      this.item = { bytes, consumed: resolve };
      this.wake?.();
    });
    const failure = this.failure();
    if (failure) throw failure;
  }
  end(error?: Error): void {
    this.ended = true;
    this.error = error;
    this.item?.consumed();
    this.wake?.();
  }
  private failure(): Error | undefined {
    return this.error;
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    for (;;) {
      if (this.error) throw this.error;
      if (this.item) {
        const item = this.item;
        this.item = undefined;
        item.consumed();
        yield item.bytes;
      } else if (this.ended) return;
      else
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
    }
  }
}
interface ReadStream {
  iterator: AsyncIterator<Uint8Array>;
  pending: Uint8Array | undefined;
  controller: AbortController;
  pulling: boolean;
}
interface WriteStream {
  queue: ByteQueue;
  task: Promise<string>;
  writing: boolean;
}

export interface ContextConsoleHandlers {
  readonly query: (request: unknown, signal: AbortSignal) => Promise<unknown>;
  readonly refresh: (request: unknown, signal: AbortSignal) => Promise<unknown>;
  readonly closePreview: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly closeCommit: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly setSessionNote?: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly embedOpen?: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly embedDetach?: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly embedRpc?: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly embedEvents?: (
    request: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>;
}

export interface ContextHandlerOptions {
  readonly store: IpfsStore;
  readonly owner: Ownership;
  readonly output: OutputSpace;
  readonly appCid: string;
  readonly resolveBundleReference?: (
    reference: string,
    signal: AbortSignal,
    swarm?: string,
  ) => Promise<Pick<BundleInspection, "cid" | "targetCid" | "swarm">>;
  readonly ensureCidAvailable?: (
    cid: string,
    signal: AbortSignal,
    options?: { readonly force?: boolean },
  ) => Promise<void>;
  readonly supportedTypes?: ReadonlySet<string>;
  readonly consoleHandlers?: ContextConsoleHandlers;
  readonly reportOpenSession?: (
    report: unknown,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly getOpenTarget?: (
    signal: AbortSignal,
  ) => Promise<OpenTargetDescriptor | null>;
  readonly saveOpenTarget?: (
    params: { readonly cid: string; readonly expectCid: string },
    signal: AbortSignal,
  ) => Promise<SaveOpenTargetResult>;
  readonly saveOpenDraft?: (
    params: {
      readonly baseCid: string;
      readonly draftCid: string;
      readonly revision: number;
    },
    signal: AbortSignal,
  ) => Promise<SaveOpenDraftResult>;
  readonly getOpenDraft?: (
    signal: AbortSignal,
  ) => Promise<OpenPendingDraftDescriptor | null>;
  readonly clearOpenDraft?: (signal: AbortSignal) => Promise<void>;
  readonly onDerivedBundle?: (cid: string, schemaKey?: string) => void;
  readonly enableChannels?: boolean;
  readonly enableBackgroundRetention?: boolean;
  readonly grantedCapabilities?: ReadonlySet<string>;
}

export class ContextHandler {
  readonly store: IpfsStore;
  readonly owner: Ownership;
  readonly output: OutputSpace;
  readonly appCid: string;
  readonly resolveBundleReference?:
    | ((
        reference: string,
        signal: AbortSignal,
        swarm?: string,
      ) => Promise<Pick<BundleInspection, "cid" | "targetCid" | "swarm">>)
    | undefined;
  readonly ensureCidAvailable?:
    | ((
        cid: string,
        signal: AbortSignal,
        options?: { readonly force?: boolean },
      ) => Promise<void>)
    | undefined;
  readonly supportedTypes?: ReadonlySet<string> | undefined;
  readonly consoleHandlers?: ContextConsoleHandlers | undefined;
  readonly reportOpenSession?:
    ((report: unknown, signal: AbortSignal) => Promise<void>) | undefined;
  readonly getOpenTarget?:
    ((signal: AbortSignal) => Promise<OpenTargetDescriptor | null>) | undefined;
  readonly saveOpenTarget?:
    | ((
        params: { readonly cid: string; readonly expectCid: string },
        signal: AbortSignal,
      ) => Promise<SaveOpenTargetResult>)
    | undefined;
  readonly saveOpenDraft?:
    | ((
        params: {
          readonly baseCid: string;
          readonly draftCid: string;
          readonly revision: number;
        },
        signal: AbortSignal,
      ) => Promise<SaveOpenDraftResult>)
    | undefined;
  readonly getOpenDraft?:
    | ((signal: AbortSignal) => Promise<OpenPendingDraftDescriptor | null>)
    | undefined;
  readonly clearOpenDraft?:
    ((signal: AbortSignal) => Promise<void>) | undefined;
  readonly onDerivedBundle?:
    ((cid: string, schemaKey?: string) => void) | undefined;
  readonly enableChannels: boolean;
  readonly enableBackgroundRetention: boolean;
  readonly grantedCapabilities: ReadonlySet<string>;
  private readonly reads = new Map<number, ReadStream>();
  private readonly writes = new Map<number, WriteStream>();
  private readonly shallowRoots = new Set<string>();
  private readonly retainedRoots = new Set<string>();
  private readonly retainedCids = new Set<string>();
  private readonly verifiedDirectoryRoots = new Set<string>();
  private openingReads = 0;
  private sequence = 0;
  private closed = false;
  private _supportsShutdownNegotiation = false;
  private _hasActivatedOpenSession = false;

  constructor(options: ContextHandlerOptions) {
    this.store = options.store;
    this.owner = options.owner;
    this.output = options.output;
    this.appCid = options.appCid;
    this.resolveBundleReference = options.resolveBundleReference;
    this.ensureCidAvailable = options.ensureCidAvailable;
    this.supportedTypes = options.supportedTypes;
    this.consoleHandlers = options.consoleHandlers;
    this.reportOpenSession = options.reportOpenSession;
    this.getOpenTarget = options.getOpenTarget;
    this.saveOpenTarget = options.saveOpenTarget;
    this.saveOpenDraft = options.saveOpenDraft;
    this.getOpenDraft = options.getOpenDraft;
    this.clearOpenDraft = options.clearOpenDraft;
    this.onDerivedBundle = options.onDerivedBundle;
    this.enableChannels = options.enableChannels ?? false;
    this.enableBackgroundRetention = options.enableBackgroundRetention ?? false;
    this.grantedCapabilities = options.grantedCapabilities ?? new Set<string>();
  }

  get activeStreamCount(): number {
    return this.reads.size + this.writes.size + this.openingReads;
  }

  get supportsShutdownNegotiation(): boolean {
    return this._supportsShutdownNegotiation;
  }

  get hasActivatedOpenSession(): boolean {
    return this._hasActivatedOpenSession;
  }

  capabilities(): string[] {
    const caps = new Set<string>([
      "vfs",
      "output",
      "open-session",
      "raw-block",
      IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
    ]);
    if (this.enableChannels) caps.add("channels");
    if (this.enableBackgroundRetention) {
      caps.add(IPAB_BACKGROUND_RETENTION_CAPABILITY);
    }
    for (const cap of this.grantedCapabilities) caps.add(cap);
    return [...caps];
  }

  private async ensureCidInStore(
    cid: string,
    signal: AbortSignal,
    force = false,
  ): Promise<void> {
    if (!this.ensureCidAvailable) return;
    try {
      await this.ensureCidAvailable(
        cid,
        signal,
        force ? { force: true } : undefined,
      );
    } catch {
      signal.throwIfAborted();
    }
  }

  private async retainIfNotShallowRoot(
    root: string,
    signal: AbortSignal,
    retainCids: readonly string[],
  ): Promise<void> {
    if (this.shallowRoots.has(root)) return;
    if (this.ensureCidAvailable) {
      const toEnsure = new Set<string>();
      if (!this.retainedRoots.has(root) && !this.retainedCids.has(root)) {
        toEnsure.add(root);
      }
      for (const cid of retainCids) {
        if (!this.retainedCids.has(cid)) {
          toEnsure.add(cid);
        }
      }
      for (const cid of toEnsure) {
        await this.ensureCidInStore(cid, signal);
      }
    }
    if (!this.retainedRoots.has(root)) {
      let isV7Root: boolean;
      try {
        const probe = await openBundle(CID.parse(root), {
          signal,
          shallow: true,
          resolveCid: (cid, options) =>
            this.store.block.get(cid.toString(), options),
        });
        isV7Root = isSwarmRootSchema(probe.schemaKey);
      } catch {
        isV7Root = false;
      }
      signal.throwIfAborted();
      if (isV7Root) {
        this.shallowRoots.add(root);
        return;
      }
    }
    const missing = retainCids.filter((cid) => !this.retainedCids.has(cid));
    if (missing.length > 0) {
      try {
        await this.owner.retain(missing, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!this.ensureCidAvailable || !hasMissingBlockCause(error)) {
          throw error;
        }
        for (const cid of missing) {
          await this.ensureCidInStore(cid, signal, true);
        }
        await this.owner.retain(missing, signal);
      }
      signal.throwIfAborted();
      for (const cid of missing) {
        this.retainedCids.add(cid);
      }
    }
    this.retainedRoots.add(root);
  }

  async cancelRead(id: number, reason: unknown): Promise<void> {
    const stream = this.reads.get(id);
    if (!stream) return;
    stream.controller.abort(reason);
    try {
      await stream.iterator.return?.();
    } finally {
      this.reads.delete(id);
    }
  }

  async handle(
    operation: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) throw new HostError("Context handler is closed.");
    signal.throwIfAborted();
    if (operation === "handshake") {
      const handshakeData =
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : undefined;
      const clientAbiVersion = handshakeData?.clientAbiVersion;
      if (
        typeof clientAbiVersion !== "number" ||
        !Number.isSafeInteger(clientAbiVersion) ||
        clientAbiVersion !== IPAB_ABI_VERSION
      ) {
        throw new IpabAbiError(
          "ABI_UNSUPPORTED",
          `Unsupported client ABI version: ${String(clientAbiVersion)}. Expected ${String(IPAB_ABI_VERSION)}.`,
        );
      }
      const clientCaps = handshakeData?.clientCapabilities;
      this._supportsShutdownNegotiation =
        Array.isArray(clientCaps) &&
        clientCaps.some((cap) => cap === IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY);
      const result: KernelHandshakeResult = {
        abiVersion: IPAB_ABI_VERSION,
        appCid: this.appCid,
        capabilities: this.capabilities(),
      };
      return result;
    }
    if (operation === "identity") return this.appCid;
    if (operation === "channelOpen") {
      throw new HostError(
        "Channels are not supported in this execution mode.",
        1,
        "CHANNEL_UNSUPPORTED",
        "execution",
      );
    }
    if (operation === "channelClose") {
      if (!this.enableChannels) {
        throw new HostError(
          "Channels are not supported in this execution mode.",
          1,
          "CHANNEL_UNSUPPORTED",
          "execution",
        );
      }
      return null;
    }
    if (operation === "get") {
      const data = object(args, "VFS get request");
      if (
        typeof data.target !== "string" ||
        !data.target ||
        data.target.length > 2048
      )
        throw new HostError("VFS target must contain 1..2048 characters.");
      let subPath: string | undefined;
      if (data.path !== undefined) {
        if (typeof data.path !== "string")
          throw new HostError("Invalid VFS path.");
        if (data.path.length > 0) {
          subPath = relativePath(data.path);
        }
      }
      let rootCidStr: string;
      if (data.target.startsWith("ipab://")) {
        if (!this.resolveBundleReference)
          throw new HostError("URI resolution is unavailable in this context.");
        const resolved = await this.resolveBundleReference(data.target, signal);
        signal.throwIfAborted();
        rootCidStr = CID.parse(resolved.cid).toV1().toString();
        const retainTargets =
          resolved.targetCid && resolved.targetCid !== rootCidStr
            ? [resolved.targetCid, rootCidStr]
            : [rootCidStr];
        await this.retainIfNotShallowRoot(rootCidStr, signal, retainTargets);
      } else {
        let parsedCid: CID;
        try {
          parsedCid = CID.parse(data.target);
        } catch {
          throw new HostError("Invalid VFS target CID.");
        }
        rootCidStr = parsedCid.toV1().toString();
        await this.retainIfNotShallowRoot(rootCidStr, signal, [rootCidStr]);
      }
      signal.throwIfAborted();
      const lookupPath = subPath ? `${rootCidStr}/${subPath}` : rootCidStr;
      const node = await this.store.read(lookupPath, { signal });
      signal.throwIfAborted();
      const nodeCid = node.cid.toV1().toString();
      if (node.type === "directory") {
        if (!subPath) {
          this.verifiedDirectoryRoots.add(rootCidStr);
        }
        const rawEntries: Array<{
          readonly name: string;
          readonly cid: CID;
          readonly cidStr: string;
        }> = [];
        let estimatedBytes = 64 + nodeCid.length;
        for await (const entry of node.entries({ signal })) {
          signal.throwIfAborted();
          const entryCid = entry.cid.toV1().toString();
          estimatedBytes +=
            48 + Buffer.byteLength(entry.name, "utf8") + entryCid.length;
          if (estimatedBytes > MAX_DIR_RESPONSE_BYTES * 2) {
            throw new HostError("Directory listing exceeds 1 MiB.");
          }
          rawEntries.push({
            name: entry.name,
            cid: entry.cid,
            cidStr: entryCid,
          });
        }
        const entries = new Array<DirEntry>(rawEntries.length);
        let nextIndex = 0;
        let failed = false;
        const workerCount = Math.min(
          DIRECTORY_ENTRY_READ_CONCURRENCY,
          rawEntries.length,
        );
        const readWorker = async (): Promise<void> => {
          while (!failed) {
            signal.throwIfAborted();
            const currentIndex = nextIndex++;
            if (currentIndex >= rawEntries.length) return;
            const item = rawEntries[currentIndex]!;
            const childNode = await this.store.read(item.cid, { signal });
            signal.throwIfAborted();
            if (childNode.type === "directory") {
              entries[currentIndex] = {
                name: item.name,
                type: "directory",
                cid: item.cidStr,
              };
            } else {
              const numericSize = Number(childNode.size);
              entries[currentIndex] = {
                name: item.name,
                type: "file",
                cid: item.cidStr,
                ...(Number.isSafeInteger(numericSize)
                  ? { size: numericSize }
                  : {}),
              };
            }
          }
        };
        try {
          await Promise.all(
            Array.from({ length: workerCount }, () => readWorker()),
          );
        } catch (error) {
          failed = true;
          throw error;
        }
        const result = {
          type: "directory" as const,
          cid: nodeCid,
          entries,
        };
        if (
          Buffer.byteLength(JSON.stringify(result), "utf8") >
          MAX_DIR_RESPONSE_BYTES
        ) {
          throw new HostError("Directory listing exceeds 1 MiB.");
        }
        return result;
      }
      const numericSize = Number(node.size);
      return {
        type: "file" as const,
        cid: nodeCid,
        ...(Number.isSafeInteger(numericSize) ? { size: numericSize } : {}),
      };
    }
    if (
      operation === "consoleQuery" ||
      operation === "consoleRefresh" ||
      operation === "consoleClosePreview" ||
      operation === "consoleCloseCommit" ||
      operation === "consoleSetSessionNote" ||
      operation === "consoleEmbedOpen" ||
      operation === "consoleEmbedDetach" ||
      operation === "consoleEmbedRpc" ||
      operation === "consoleEmbedEvents"
    ) {
      if (!this.consoleHandlers)
        throw new HostError(
          "Caller does not hold a System Console host capability grant.",
          1,
          "CONSOLE_FORBIDDEN",
          "execution",
        );
      if (operation === "consoleQuery")
        return this.consoleHandlers.query(args, signal);
      if (operation === "consoleRefresh")
        return this.consoleHandlers.refresh(args, signal);
      if (operation === "consoleClosePreview")
        return this.consoleHandlers.closePreview(args, signal);
      if (operation === "consoleCloseCommit")
        return this.consoleHandlers.closeCommit(args, signal);
      if (operation === "consoleSetSessionNote") {
        if (!this.consoleHandlers.setSessionNote)
          throw new HostError(
            "Caller does not hold System Console session.note.edit capability.",
            1,
            "CONSOLE_FORBIDDEN",
            "execution",
          );
        return this.consoleHandlers.setSessionNote(args, signal);
      }
      if (operation === "consoleEmbedOpen") {
        if (!this.consoleHandlers.embedOpen)
          throw new HostError(
            "Caller does not hold System Console session.embed capability.",
            1,
            "EMBED_FORBIDDEN",
            "execution",
          );
        return this.consoleHandlers.embedOpen(args, signal);
      }
      if (operation === "consoleEmbedDetach") {
        if (!this.consoleHandlers.embedDetach)
          throw new HostError(
            "Caller does not hold System Console session.embed capability.",
            1,
            "EMBED_FORBIDDEN",
            "execution",
          );
        return this.consoleHandlers.embedDetach(args, signal);
      }
      if (operation === "consoleEmbedRpc") {
        if (!this.consoleHandlers.embedRpc)
          throw new HostError(
            "Caller does not hold System Console session.embed capability.",
            1,
            "EMBED_FORBIDDEN",
            "execution",
          );
        return this.consoleHandlers.embedRpc(args, signal);
      }
      if (!this.consoleHandlers.embedEvents)
        throw new HostError(
          "Caller does not hold System Console session.embed capability.",
          1,
          "EMBED_FORBIDDEN",
          "execution",
        );
      return this.consoleHandlers.embedEvents(args, signal);
    }
    if (operation === "reportOpenSession") {
      if (!this.reportOpenSession) return null;
      const t0 = beginShutdownSpan();
      await this.reportOpenSession(args, signal);
      endShutdownSpan(t0, {
        operation: "ipc",
        phase: "reportOpenSession",
        ok: true,
      });
      return null;
    }
    if (operation === "getOpenTarget") {
      if (!this.getOpenTarget) return null;
      return this.getOpenTarget(signal);
    }
    if (operation === "saveOpenTarget") {
      if (!this.saveOpenTarget) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Current session does not have a writable open target.",
        );
      }
      const data = object(args, "saveOpenTarget request");
      if (
        typeof data.cid !== "string" ||
        !data.cid ||
        typeof data.expectCid !== "string" ||
        !data.expectCid
      ) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "saveOpenTarget requires non-empty cid and expectCid.",
        );
      }
      return this.saveOpenTarget(
        { cid: data.cid, expectCid: data.expectCid },
        signal,
      );
    }
    if (operation === "saveOpenDraft") {
      if (!this.saveOpenDraft) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "Current session does not support open draft persistence.",
        );
      }
      const data = object(args, "saveOpenDraft request");
      if (
        typeof data.baseCid !== "string" ||
        !data.baseCid ||
        typeof data.draftCid !== "string" ||
        !data.draftCid ||
        typeof data.revision !== "number" ||
        !Number.isSafeInteger(data.revision) ||
        data.revision < 0
      ) {
        throw new IpabAbiError(
          "OPERATION_FAILED",
          "saveOpenDraft requires non-empty baseCid, draftCid, and non-negative integer revision.",
        );
      }
      return this.saveOpenDraft(
        {
          baseCid: data.baseCid,
          draftCid: data.draftCid,
          revision: data.revision,
        },
        signal,
      );
    }
    if (operation === "getOpenDraft") {
      if (!this.getOpenDraft) return null;
      return this.getOpenDraft(signal);
    }
    if (operation === "clearOpenDraft") {
      if (!this.clearOpenDraft) return null;
      await this.clearOpenDraft(signal);
      return null;
    }
    if (operation === "readBlock") {
      const data = object(args, "block read request");
      if (
        typeof data.cid !== "string" ||
        typeof data.maxBytes !== "number" ||
        !Number.isSafeInteger(data.maxBytes) ||
        data.maxBytes < 1 ||
        data.maxBytes > 65536
      )
        throw new HostError("Block read limit must be 1..65536 bytes.");
      const cid = CID.parse(data.cid);
      if (cid.toV1().toString() !== data.cid)
        throw new HostError("Block reads require an exact canonical CID.");
      let bytes: Uint8Array;
      try {
        bytes = await this.store.block.get(data.cid, { signal });
      } catch (error) {
        signal.throwIfAborted();
        if (!this.ensureCidAvailable) throw error;
        await this.ensureCidInStore(data.cid, signal);
        bytes = await this.store.block.get(data.cid, { signal });
      }
      signal.throwIfAborted();
      if (bytes.byteLength > data.maxBytes)
        throw new HostError("Block exceeds the requested read limit.");
      return bytes;
    }
    if (operation === "deriveBundle") {
      const deriveSignal = this.output.deriveSignal(signal);
      deriveSignal.throwIfAborted();
      const data = object(args, "Bundle derivation request");
      if (typeof data.inputCid !== "string")
        throw new HostError("Bundle derivation requires an exact input CID.");
      if (
        data.previewPath !== undefined &&
        typeof data.previewPath !== "string"
      )
        throw new HostError("Bundle derivation previewPath must be a string.");
      let removals: readonly string[] | undefined;
      if (data.removals !== undefined) {
        if (!Array.isArray(data.removals))
          throw new HostError(
            "Bundle derivation removals must be an array of strings.",
          );
        for (let i = 0; i < data.removals.length; i += 1) {
          if (typeof data.removals[i] !== "string")
            throw new HostError(
              "Bundle derivation removals must be an array of strings.",
            );
        }
        removals = data.removals as readonly string[];
      }
      const deriveOptions: DeriveBundleOptions = {
        signal: deriveSignal,
        ...(data.previewPath !== undefined
          ? { previewPath: data.previewPath }
          : {}),
        ...(removals !== undefined ? { removals } : {}),
      };
      try {
        if (this.ensureCidAvailable) {
          let canonicalInput: string | undefined;
          try {
            canonicalInput = CID.parse(data.inputCid).toV1().toString();
          } catch {
            // Let deriveBundleWithSchema validate and report invalid CIDs.
          }
          if (canonicalInput) {
            await this.ensureCidInStore(canonicalInput, deriveSignal);
          }
        }
        deriveSignal.throwIfAborted();
        const t0 = beginShutdownSpan();
        const derived = await deriveBundleWithSchema(
          data.inputCid,
          data.replacements,
          this.store,
          this.owner,
          deriveOptions,
        );
        deriveSignal.throwIfAborted();
        endShutdownSpan(t0, {
          operation: "ipc",
          phase: "deriveBundle",
          ok: true,
        });
        this.onDerivedBundle?.(derived.cid, derived.schemaKey);
        return derived.cid;
      } catch (error) {
        if (deriveSignal.aborted) deriveSignal.throwIfAborted();
        throw error;
      }
    }
    if (
      ["beginOpenSession", "submitBundleResult", "cancelOpenSession"].includes(
        operation,
      )
    ) {
      let validSubmission = false;
      try {
        if (operation === "cancelOpenSession") this.output.cancelOpenSession();
        else {
          const data = object(args, "Bundle result request");
          const cid =
            operation === "beginOpenSession" ? data.inputCid : data.cid;
          if (typeof cid !== "string") {
            const error = new HostError("Bundle result requires an exact CID.");
            this.output.fail(error);
            throw error;
          }
          if (operation === "beginOpenSession") {
            if (this.ensureCidAvailable) {
              let canonicalInput: string | undefined;
              try {
                canonicalInput = CID.parse(cid).toV1().toString();
              } catch {
                // Let beginOpenSession validate and report invalid CIDs.
              }
              if (canonicalInput) {
                await this.ensureCidInStore(canonicalInput, signal);
              }
            }
            await this.output.beginOpenSession(
              cid,
              signal,
              this.supportedTypes,
              data.supportedTypes,
            );
            this._hasActivatedOpenSession = true;
          } else {
            validSubmission = true;
            const t0 = beginShutdownSpan();
            await this.output.submitBundleResult(cid, signal);
            endShutdownSpan(t0, {
              operation: "ipc",
              phase: "submitBundleResult",
              ok: true,
            });
          }
        }
        signal.throwIfAborted();
        return null;
      } catch (error) {
        if (!validSubmission) this.output.fail(error);
        else if (signal.aborted) this.output.discardBundleResult();
        throw error;
      }
    }
    if (operation === "inspectBundle") {
      const request = object(args, "Bundle inspection request");
      if (
        typeof request.reference !== "string" ||
        !request.reference ||
        request.reference.length > 2048
      )
        throw new HostError(
          "Bundle reference must contain 1..2048 characters.",
        );
      if (
        request.swarm !== undefined &&
        (typeof request.swarm !== "string" || request.swarm.length > 2048)
      )
        throw new HostError("Invalid Bundle inspection Swarm.");
      if (!this.resolveBundleReference)
        throw new HostError(
          "Bundle inspection is unavailable in this context.",
        );
      const resolved = await this.resolveBundleReference(
        request.reference,
        signal,
        request.swarm,
      );
      const shallow = await openBundle(CID.parse(resolved.cid), {
        signal,
        shallow: true,
        resolveCid: (cid, options) =>
          this.store.block.get(cid.toString(), options),
      });
      let bundle: Awaited<ReturnType<typeof openBundle>> = shallow;
      if (isSwarmRootSchema(shallow.schemaKey)) {
        this.shallowRoots.add(resolved.cid);
      } else {
        await this.owner.retain([resolved.targetCid, resolved.cid], signal);
        bundle = await openBundle(CID.parse(resolved.cid), {
          signal,
          resolveCid: (cid, options) =>
            this.store.block.get(cid.toString(), options),
        });
      }
      const result: BundleInspection = {
        ...resolved,
        title: bundle.manifest.title,
        description: bundle.manifest.description,
        entry: bundle.manifest.entry,
        contentType: bundle.schema.type.contentType,
        schemaCid: bundle.schemaKey,
        files: bundle.shallow ? [...bundle.loadedFiles] : [...bundle.files],
      };
      if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024)
        throw new HostError("Bundle inspection exceeds 1 MiB.");
      return result;
    }
    if (operation === "read") {
      if (this.reads.size + this.writes.size + this.openingReads >= 32)
        throw new HostError("Context stream capacity exceeded.");
      const data = object(args, "read request");
      if (typeof data.rootCid !== "string")
        throw new HostError("Invalid read request.");
      if (data.path !== undefined && typeof data.path !== "string")
        throw new HostError("Invalid read request.");
      const root = CID.parse(data.rootCid).toV1().toString();
      if (data.path !== undefined) relativePath(data.path);
      this.openingReads++;
      try {
        await this.retainIfNotShallowRoot(root, signal, [root]);
        signal.throwIfAborted();
        const controller = new AbortController();
        const readSignal = AbortSignal.any([signal, controller.signal]);
        let iterator: AsyncIterator<Uint8Array> | undefined;
        try {
          let readTarget: string;
          if (data.path !== undefined) {
            if (!this.verifiedDirectoryRoots.has(root)) {
              const directory = await this.store.read(root, { signal });
              signal.throwIfAborted();
              if (directory.type !== "directory")
                throw new HostError("Space root must be a UnixFS directory.");
              this.verifiedDirectoryRoots.add(root);
            }
            readTarget = `${root}/${data.path}`;
          } else {
            readTarget = root;
          }
          const node = await this.store.read(readTarget, {
            signal: readSignal,
          });
          readSignal.throwIfAborted();
          if (node.type === "directory")
            throw new HostError("readFile requires a regular UnixFS file.");
          iterator = node.content()[Symbol.asyncIterator]();
          readSignal.throwIfAborted();
          const id = ++this.sequence;
          this.reads.set(id, {
            iterator,
            pending: undefined,
            controller,
            pulling: false,
          });
          return id;
        } catch (error) {
          controller.abort(error);
          await iterator?.return?.();
          throw error;
        }
      } finally {
        this.openingReads--;
      }
    }
    if (operation === "pull" || operation === "readCancel") {
      const id = Number(args);
      const stream = this.reads.get(id);
      if (!stream) throw new HostError("Unknown read stream.");
      if (operation === "readCancel") {
        await this.cancelRead(id, new HostError("Read cancelled."));
        return null;
      }
      if (stream.pulling)
        throw new HostError(
          "Concurrent pulls on one read stream are not supported.",
        );
      stream.pulling = true;
      const abort = () => {
        stream.controller.abort(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        stream.controller.signal.throwIfAborted();
        if (!stream.pending) {
          const result = await stream.iterator.next();
          signal.throwIfAborted();
          stream.controller.signal.throwIfAborted();
          if (result.done) {
            this.reads.delete(id);
            return null;
          }
          signal.throwIfAborted();
          stream.controller.signal.throwIfAborted();
          stream.pending = result.value;
        }
        const result = stream.pending.slice(0, CHUNK_BYTES);
        stream.pending =
          stream.pending.length > CHUNK_BYTES
            ? stream.pending.slice(CHUNK_BYTES)
            : undefined;
        return result;
      } finally {
        stream.pulling = false;
        signal.removeEventListener("abort", abort);
      }
    }
    if (operation === "write") {
      if (this.reads.size + this.writes.size + this.openingReads >= 32)
        throw new HostError("Context stream capacity exceeded.");
      const data = object(args, "write request");
      if (typeof data.path !== "string")
        throw new HostError("Invalid write path.");
      const id = ++this.sequence;
      const queue = new ByteQueue();
      const task = this.output.write(data.path, queue);
      const stream: WriteStream = { queue, task, writing: false };
      this.writes.set(id, stream);
      void task.catch((error: unknown) => {
        queue.end(new HostError(message(error)));
      });
      return id;
    }
    if (
      operation === "chunk" ||
      operation === "end" ||
      operation === "writeCancel"
    ) {
      const data =
        operation === "chunk" ? object(args, "write chunk") : { id: args };
      const id = Number(data.id);
      const stream = this.writes.get(id);
      if (!stream) throw new HostError("Unknown write stream.");
      if (operation === "writeCancel") {
        const error = new HostError(
          "Output write cancelled.",
          1,
          "OUTPUT_CANCELLED",
          "commit",
        );
        this.output.fail(error);
        stream.queue.end(error);
        await stream.task.catch(() => {});
        this.writes.delete(id);
        return null;
      }
      if (stream.writing)
        throw new HostError("Concurrent writes violate stream backpressure.");
      stream.writing = true;
      try {
        if (operation === "end") {
          stream.queue.end();
          const cid = await stream.task;
          this.writes.delete(id);
          return cid;
        }
        if (
          !(data.bytes instanceof Uint8Array) ||
          data.bytes.byteLength > CHUNK_BYTES
        )
          throw new HostError(
            "Write chunk exceeds 65536 bytes or is not bytes.",
          );
        signal.throwIfAborted();
        const cancel = () => {
          stream.queue.end(new HostError("Write cancelled."));
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await stream.queue.push(data.bytes);
        } finally {
          signal.removeEventListener("abort", cancel);
        }
        return null;
      } catch (error) {
        this.output.fail(error);
        stream.queue.end(new HostError(message(error)));
        throw error;
      } finally {
        stream.writing = false;
      }
    }
    if (operation === "link") {
      const data = object(args, "link request");
      if (typeof data.path !== "string" || typeof data.rootCid !== "string")
        throw new HostError("Invalid link request.");
      signal.throwIfAborted();
      const canonicalCid = CID.parse(data.rootCid).toV1().toString();
      await this.output.link(data.path, data.rootCid, signal);
      if (signal.aborted) {
        this.output.fail(signal.reason);
        signal.throwIfAborted();
      }
      return canonicalCid;
    }
    throw new HostError("Unknown context operation.");
  }

  async close(extraTasks: Iterable<Promise<void>> = []): Promise<void> {
    this.closed = true;
    for (const stream of this.writes.values()) {
      const error = new HostError(
        "App exited with unfinished output writes.",
        1,
        "OUTPUT_PENDING",
        "commit",
      );
      this.output.fail(error);
      stream.queue.end(error);
    }
    for (const stream of this.reads.values())
      stream.controller.abort(new HostError("App finished."));
    await Promise.allSettled([
      ...extraTasks,
      ...[...this.writes.values()].map((stream) => stream.task),
    ]);
    await Promise.all(
      [...this.reads.values()].map(async (stream) => {
        await stream.iterator.return?.();
      }),
    );
    this.reads.clear();
    this.writes.clear();
  }
}

export interface ContextServerOptions {
  readonly child: ChildProcess;
  readonly store: IpfsStore;
  readonly owner: Ownership;
  readonly output: OutputSpace;
  readonly fatal: (error: Error) => void;
  readonly appCid: string;
  readonly sessionId?: string;
  readonly resolveBundleReference?: (
    reference: string,
    signal: AbortSignal,
    swarm?: string,
  ) => Promise<Pick<BundleInspection, "cid" | "targetCid" | "swarm">>;
  readonly ensureCidAvailable?: (
    cid: string,
    signal: AbortSignal,
    options?: { readonly force?: boolean },
  ) => Promise<void>;
  readonly supportedTypes?: ReadonlySet<string>;
  readonly consoleHandlers?: ContextConsoleHandlers;
  readonly reportOpenSession?: (
    report: unknown,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly getOpenTarget?: (
    signal: AbortSignal,
  ) => Promise<OpenTargetDescriptor | null>;
  readonly saveOpenTarget?: (
    params: { readonly cid: string; readonly expectCid: string },
    signal: AbortSignal,
  ) => Promise<SaveOpenTargetResult>;
  readonly saveOpenDraft?: (
    params: {
      readonly baseCid: string;
      readonly draftCid: string;
      readonly revision: number;
    },
    signal: AbortSignal,
  ) => Promise<SaveOpenDraftResult>;
  readonly getOpenDraft?: (
    signal: AbortSignal,
  ) => Promise<OpenPendingDraftDescriptor | null>;
  readonly clearOpenDraft?: (signal: AbortSignal) => Promise<void>;
  readonly onDerivedBundle?: (cid: string, schemaKey?: string) => void;
  readonly channels?: ReadonlyMap<string, KernelChannelHandler>;
  readonly retentionHandler?: ContextRetentionHandler;
  readonly grantedCapabilities?: ReadonlySet<string>;
}

interface ServerChannelInternal {
  readonly channelId: string;
  readonly name: string;
  readonly maxFrameBytes: number;
  readonly endpoint: KernelChannelEndpoint;
  readonly closed: boolean;
  markOpenReplySent(): void;
  deliverMessage(payload: JsonRpcMessage): void;
  closeFromRemote(reason?: string): void;
  closeLocal(reason?: string, notifyRemote?: boolean): void;
}

export interface ContextServerShutdownRequestParams {
  readonly requestId: string;
  readonly reason: ShutdownRequestReason;
  readonly graceMs: number;
  readonly requestedAt?: string;
  readonly signal?: AbortSignal;
}

export class ContextServer {
  readonly child: ChildProcess;
  readonly store: IpfsStore;
  readonly owner: Ownership;
  readonly output: OutputSpace;
  readonly fatal: (error: Error) => void;
  readonly appCid: string;
  readonly resolveBundleReference?:
    | ((
        reference: string,
        signal: AbortSignal,
        swarm?: string,
      ) => Promise<Pick<BundleInspection, "cid" | "targetCid" | "swarm">>)
    | undefined;
  readonly supportedTypes?: ReadonlySet<string> | undefined;
  private readonly channels?:
    ReadonlyMap<string, KernelChannelHandler> | undefined;
  private readonly retentionHandler: ContextRetentionHandler | undefined;
  private readonly grantedCapabilities: ReadonlySet<string>;
  private readonly requests = new Map<number, AbortController>();
  private readonly retentionRequests = new Set<AbortController>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly activeChannels = new Map<string, ServerChannelInternal>();
  private readonly channelsByName = new Map<string, string>();
  private readonly openingChannelNames = new Set<string>();
  private pendingShutdown:
    | {
        readonly requestId: string;
        readonly promise: Promise<ShutdownResponseFrame | null>;
        readonly settle: (response: ShutdownResponseFrame | null) => void;
      }
    | undefined;
  private channelSequence = 0;
  private readonly sessionId: string | undefined;
  readonly handler: ContextHandler;
  private closed = false;

  constructor(options: ContextServerOptions) {
    this.child = options.child;
    this.store = options.store;
    this.owner = options.owner;
    this.output = options.output;
    this.fatal = options.fatal;
    this.appCid = options.appCid;
    this.sessionId = options.sessionId;
    this.resolveBundleReference = options.resolveBundleReference;
    this.supportedTypes = options.supportedTypes;
    this.channels = options.channels;
    this.retentionHandler = options.retentionHandler;
    this.grantedCapabilities = options.grantedCapabilities ?? new Set<string>();
    this.handler = new ContextHandler({
      store: options.store,
      owner: options.owner,
      output: options.output,
      appCid: options.appCid,
      ...(options.resolveBundleReference !== undefined
        ? { resolveBundleReference: options.resolveBundleReference }
        : {}),
      ...(options.ensureCidAvailable !== undefined
        ? { ensureCidAvailable: options.ensureCidAvailable }
        : {}),
      ...(options.supportedTypes !== undefined
        ? { supportedTypes: options.supportedTypes }
        : {}),
      ...(options.consoleHandlers !== undefined
        ? { consoleHandlers: options.consoleHandlers }
        : {}),
      ...(options.reportOpenSession !== undefined
        ? { reportOpenSession: options.reportOpenSession }
        : {}),
      ...(options.getOpenTarget !== undefined
        ? { getOpenTarget: options.getOpenTarget }
        : {}),
      ...(options.saveOpenTarget !== undefined
        ? { saveOpenTarget: options.saveOpenTarget }
        : {}),
      ...(options.saveOpenDraft !== undefined
        ? { saveOpenDraft: options.saveOpenDraft }
        : {}),
      ...(options.getOpenDraft !== undefined
        ? { getOpenDraft: options.getOpenDraft }
        : {}),
      ...(options.clearOpenDraft !== undefined
        ? { clearOpenDraft: options.clearOpenDraft }
        : {}),
      ...(options.onDerivedBundle !== undefined
        ? { onDerivedBundle: options.onDerivedBundle }
        : {}),
      enableChannels: Boolean(options.channels && options.channels.size > 0),
      enableBackgroundRetention: Boolean(options.retentionHandler),
      grantedCapabilities: this.grantedCapabilities,
    });
    this.child.on("message", this.receive);
    this.child.once("disconnect", this.onChildGone);
    this.child.once("exit", this.onChildGone);
  }

  get activeChannelCount(): number {
    return this.activeChannels.size;
  }

  get supportsShutdownNegotiation(): boolean {
    return this.handler.supportsShutdownNegotiation;
  }

  get hasActivatedOpenSession(): boolean {
    return this.handler.hasActivatedOpenSession;
  }

  requestShutdown(
    params: ContextServerShutdownRequestParams,
  ): Promise<ShutdownResponseFrame | null> {
    if (this.closed || !this.child.connected || params.signal?.aborted) {
      return Promise.resolve(null);
    }
    if (this.pendingShutdown?.requestId === params.requestId) {
      return this.pendingShutdown.promise;
    }
    if (this.pendingShutdown) {
      this.pendingShutdown.settle(null);
    }

    const rawGraceMs = Number.isFinite(params.graceMs)
      ? Math.trunc(params.graceMs)
      : 5_000;
    const graceMs = Math.min(
      IPAB_SHUTDOWN_GRACE_MAX_MS,
      Math.max(IPAB_SHUTDOWN_GRACE_MIN_MS, rawGraceMs),
    );
    const frame: ShutdownRequestFrame = {
      version: 1,
      kind: "lifecycle.shutdown.request",
      requestId: params.requestId,
      reason: params.reason,
      graceMs,
      requestedAt: params.requestedAt ?? new Date().toISOString(),
    };

    let settled = false;
    let onAbort: (() => void) | undefined;
    let resolvePromise!: (response: ShutdownResponseFrame | null) => void;
    const tSend = beginShutdownSpan();

    const settle = (response: ShutdownResponseFrame | null) => {
      if (settled) return;
      settled = true;
      endShutdownSpan(tSend, {
        ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
        requestId: params.requestId,
        operation: "ipc_shutdown",
        phase: "response",
        ok: response !== null,
        detail: response ? response.decision : "null",
      });
      if (params.signal && onAbort) {
        params.signal.removeEventListener("abort", onAbort);
      }
      if (this.pendingShutdown?.requestId === params.requestId) {
        this.pendingShutdown = undefined;
      }
      resolvePromise(response);
    };

    const promise = new Promise<ShutdownResponseFrame | null>((resolve) => {
      resolvePromise = resolve;
    });

    this.pendingShutdown = {
      requestId: params.requestId,
      promise,
      settle,
    };

    if (params.signal) {
      onAbort = () => {
        this.cancelShutdown(params.requestId);
      };
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    recordShutdownTrace({
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      requestId: params.requestId,
      operation: "ipc_shutdown",
      phase: "send",
      detail: `${params.reason}:${String(graceMs)}ms`,
    });
    this.sendFrame(frame, (error) => {
      if (error) {
        settle(null);
      }
    });

    return promise;
  }

  cancelShutdown(requestId: string): void {
    if (this.pendingShutdown?.requestId === requestId) {
      this.pendingShutdown.settle(null);
    }
    if (this.closed || !this.child.connected) {
      return;
    }
    const cancelFrame: ShutdownCancelFrame = {
      version: 1,
      kind: "lifecycle.shutdown.cancel",
      requestId,
    };
    this.sendFrame(cancelFrame, () => {});
  }

  private onChildGone = (): void => {
    this.pendingShutdown?.settle(null);
    this.closeAllChannels("IPC channel disconnected.", false);
  };

  private closeAllChannels(reason: string, notifyRemote: boolean): void {
    for (const channel of [...this.activeChannels.values()]) {
      channel.closeLocal(reason, notifyRemote);
    }
    this.activeChannels.clear();
    this.channelsByName.clear();
  }

  private sendFrame(
    frame:
      | Reply
      | ChannelMessageFrame
      | ChannelCloseFrame
      | ShutdownRequestFrame
      | ShutdownCancelFrame
      | RetentionResponseFrame,
    callback?: (error: Error | null) => void,
  ): void {
    if (this.child.connected) {
      this.child.send(frame, (error) => {
        if (callback) {
          callback(error);
        } else if (error && !this.closed) {
          this.fatal(error);
        }
      });
    } else {
      callback?.(new HostError("IPAB child IPC channel is disconnected."));
    }
  }

  private reply(frame: Reply): void {
    this.sendFrame(frame);
  }

  private createServerChannel(
    channelId: string,
    name: string,
    maxFrameBytes: number,
  ): ServerChannelInternal {
    let channelClosed = false;
    let openReplySent = false;
    let inFlight = 0;
    let hasHadListener = false;
    const preListenerBuffer: JsonRpcMessage[] = [];
    const preOpenQueue: Array<{
      frame: ChannelMessageFrame;
      resolve: () => void;
      reject: (error: Error) => void;
    }> = [];
    let pendingCloseFrame: ChannelCloseFrame | undefined;
    const messageListeners = new Set<(message: JsonRpcMessage) => void>();
    const closeListeners = new Set<(reason?: string) => void>();

    const sendNow = (
      frame: ChannelMessageFrame,
      resolve: () => void,
      reject: (error: Error) => void,
    ) => {
      this.sendFrame(frame, (error) => {
        inFlight = Math.max(0, inFlight - 1);
        if (error) {
          reject(
            new IpabAbiError("OPERATION_FAILED", error.message, {
              cause: error,
            }),
          );
        } else {
          resolve();
        }
      });
    };

    const closeLocal = (reason?: string, notifyRemote = true) => {
      if (channelClosed) return;
      channelClosed = true;
      this.activeChannels.delete(channelId);
      if (this.channelsByName.get(name) === channelId) {
        this.channelsByName.delete(name);
      }
      preListenerBuffer.length = 0;
      messageListeners.clear();
      const queued = preOpenQueue.splice(0, preOpenQueue.length);
      for (const item of queued) {
        inFlight = Math.max(0, inFlight - 1);
        item.reject(
          new IpabAbiError("CHANNEL_CLOSED", `Channel "${name}" is closed.`),
        );
      }
      const listeners = [...closeListeners];
      closeListeners.clear();
      if (notifyRemote && !this.closed) {
        const frame: ChannelCloseFrame = {
          version: 1,
          kind: "channel.close",
          channelId,
          ...(reason !== undefined ? { reason } : {}),
        };
        if (openReplySent) {
          this.sendFrame(frame, () => {});
        } else {
          pendingCloseFrame = frame;
        }
      }
      for (const listener of listeners) {
        listener(reason);
      }
    };

    const isClosed = () => channelClosed;

    const endpoint: KernelChannelEndpoint = {
      get channelId() {
        return channelId;
      },
      get name() {
        return name;
      },
      get closed() {
        return channelClosed;
      },
      send(payload: JsonRpcMessage): Promise<void> {
        if (channelClosed) {
          return Promise.reject(
            new IpabAbiError("CHANNEL_CLOSED", `Channel "${name}" is closed.`),
          );
        }
        try {
          validateChannelPayload(payload, maxFrameBytes);
        } catch (error) {
          return Promise.reject(
            error instanceof IpabAbiError
              ? error
              : new IpabAbiError("CHANNEL_PAYLOAD_INVALID", message(error)),
          );
        }
        if (inFlight >= IPAB_CHANNEL_MAX_IN_FLIGHT) {
          return Promise.reject(
            new IpabAbiError(
              "CHANNEL_BACKPRESSURE",
              `Channel "${name}" exceeded max in-flight limit of ${String(IPAB_CHANNEL_MAX_IN_FLIGHT)}.`,
            ),
          );
        }
        inFlight += 1;
        const frame: ChannelMessageFrame = {
          version: 1,
          kind: "channel.message",
          channelId,
          payload,
        };
        return new Promise<void>((resolve, reject) => {
          if (!openReplySent) {
            preOpenQueue.push({ frame, resolve, reject });
          } else {
            sendNow(frame, resolve, reject);
          }
        });
      },
      onMessage(listener: (message: JsonRpcMessage) => void): () => void {
        if (channelClosed) return () => {};
        messageListeners.add(listener);
        if (!hasHadListener) {
          hasHadListener = true;
          const buffered = preListenerBuffer.splice(
            0,
            preListenerBuffer.length,
          );
          for (const msg of buffered) {
            if (isClosed()) break;
            for (const fn of [...messageListeners]) {
              if (isClosed()) break;
              fn(msg);
            }
          }
        }
        return () => {
          messageListeners.delete(listener);
        };
      },
      onClose(listener: (reason?: string) => void): () => void {
        if (channelClosed) return () => {};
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
      endpoint,
      get closed() {
        return channelClosed;
      },
      markOpenReplySent: () => {
        if (openReplySent) return;
        openReplySent = true;
        const queued = preOpenQueue.splice(0, preOpenQueue.length);
        for (const item of queued) {
          sendNow(item.frame, item.resolve, item.reject);
        }
        if (pendingCloseFrame) {
          const closeFrame = pendingCloseFrame;
          pendingCloseFrame = undefined;
          this.sendFrame(closeFrame, () => {});
        }
      },
      deliverMessage: (payload: JsonRpcMessage) => {
        if (channelClosed) return;
        if (!hasHadListener) {
          if (preListenerBuffer.length >= IPAB_CHANNEL_PRE_LISTENER_BUFFER) {
            closeLocal("Channel pre-listener buffer overflow.", true);
            return;
          }
          preListenerBuffer.push(payload);
          return;
        }
        for (const listener of [...messageListeners]) {
          if (isClosed()) break;
          listener(payload);
        }
      },
      closeFromRemote: (reason?: string) => {
        closeLocal(reason, false);
      },
      closeLocal,
    };
  }

  private async handleChannelOpen(
    args: unknown,
    signal: AbortSignal,
  ): Promise<{
    channel: ServerChannelInternal;
    result: { channelId: string; maxFrameBytes: number; sessionId?: string };
  }> {
    const data = object(args, "channel open request");
    if (typeof data.name !== "string" || !isValidChannelName(data.name)) {
      throw new IpabAbiError(
        "OPERATION_FAILED",
        `Invalid channel name: ${String(data.name)}.`,
      );
    }
    let metadata: Readonly<Record<string, unknown>> | undefined;
    if (data.metadata !== undefined) {
      const validated = validateChannelPayload(
        data.metadata,
        IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
      );
      metadata = validated.message;
    }
    const channelHandler = this.channels?.get(data.name);
    if (!channelHandler) {
      throw new IpabAbiError(
        "CHANNEL_UNSUPPORTED",
        `Channel "${data.name}" is not supported.`,
      );
    }
    if (
      channelHandler.requiredCapability &&
      !this.grantedCapabilities.has(channelHandler.requiredCapability)
    ) {
      throw new IpabAbiError(
        "CHANNEL_FORBIDDEN",
        `Channel "${data.name}" requires capability "${channelHandler.requiredCapability}".`,
      );
    }
    if (
      this.channelsByName.has(data.name) ||
      this.openingChannelNames.has(data.name)
    ) {
      throw new IpabAbiError(
        "CHANNEL_ALREADY_OPEN",
        `Channel "${data.name}" is already open.`,
      );
    }
    const rawMax =
      channelHandler.maxFrameBytes ?? IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES;
    const maxFrameBytes = Math.min(
      Math.max(1, rawMax),
      IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
    );
    const channelId = `ch-${String(++this.channelSequence)}`;
    const channel = this.createServerChannel(
      channelId,
      data.name,
      maxFrameBytes,
    );
    this.openingChannelNames.add(data.name);
    this.activeChannels.set(channelId, channel);
    this.channelsByName.set(data.name, channelId);
    try {
      await channelHandler.onOpen(channel.endpoint, {
        appCid: this.appCid,
        ...(metadata !== undefined ? { metadata } : {}),
        signal,
      });
      if (signal.aborted || this.closed) {
        channel.closeLocal("Channel open cancelled.", false);
        signal.throwIfAborted();
        throw new HostError("Context server is closed.");
      }
      return {
        channel,
        result: {
          channelId,
          maxFrameBytes,
          ...(this.sessionId !== undefined
            ? { sessionId: this.sessionId }
            : {}),
        },
      };
    } catch (error) {
      channel.closeLocal("Channel open failed.", false);
      throw error;
    } finally {
      this.openingChannelNames.delete(data.name);
    }
  }

  private handleRetentionFrame(
    header: {
      readonly kind: "lifecycle.retention.set" | "lifecycle.retention.release";
      readonly requestId: string;
    },
    frame: unknown,
  ): void {
    const sendRetentionReply = (replyFrame: RetentionResponseFrame): void => {
      this.sendFrame(replyFrame, () => {});
    };
    if (this.closed) {
      sendRetentionReply({
        version: 1,
        kind: "lifecycle.retention.response",
        requestId: header.requestId,
        ok: false,
        code: "OPERATION_FAILED",
        error: "Context server is closed.",
      });
      return;
    }
    const handler = this.retentionHandler;
    if (!handler) {
      sendRetentionReply({
        version: 1,
        kind: "lifecycle.retention.response",
        requestId: header.requestId,
        ok: false,
        code: "OPERATION_FAILED",
        error: "Background retention is not supported in this execution mode.",
      });
      return;
    }
    if (header.kind === "lifecycle.retention.set") {
      if (!isRetentionSetFrame(frame, MAX_HOST_RETENTION_TTL_MS)) {
        sendRetentionReply({
          version: 1,
          kind: "lifecycle.retention.response",
          requestId: header.requestId,
          ok: false,
          code: "VALIDATION_ERROR",
          error:
            "Invalid background retention request (reason or ttlMs out of bounds).",
        });
        return;
      }
      const controller = new AbortController();
      this.retentionRequests.add(controller);
      const task = Promise.resolve()
        .then(() =>
          handler.set(
            {
              reason: frame.reason,
              ...(frame.ttlMs !== undefined ? { ttlMs: frame.ttlMs } : {}),
            },
            controller.signal,
          ),
        )
        .then(
          (retention) => {
            if (this.closed) return;
            sendRetentionReply({
              version: 1,
              kind: "lifecycle.retention.response",
              requestId: header.requestId,
              ok: true,
              retention,
            });
          },
          (error: unknown) => {
            if (this.closed) return;
            const code =
              error instanceof IpabAbiError
                ? error.code
                : error instanceof HostError
                  ? error.code
                  : "OPERATION_FAILED";
            sendRetentionReply({
              version: 1,
              kind: "lifecycle.retention.response",
              requestId: header.requestId,
              ok: false,
              code,
              error: message(error),
            });
          },
        )
        .finally(() => {
          this.retentionRequests.delete(controller);
          this.tasks.delete(task);
        });
      this.tasks.add(task);
      return;
    }

    if (!isRetentionReleaseFrame(frame)) {
      sendRetentionReply({
        version: 1,
        kind: "lifecycle.retention.response",
        requestId: header.requestId,
        ok: false,
        code: "VALIDATION_ERROR",
        error: "Invalid background retention release request.",
      });
      return;
    }
    const controller = new AbortController();
    this.retentionRequests.add(controller);
    const task = Promise.resolve()
      .then(() => handler.release(controller.signal))
      .then(
        () => {
          if (this.closed) return;
          sendRetentionReply({
            version: 1,
            kind: "lifecycle.retention.response",
            requestId: header.requestId,
            ok: true,
            retention: null,
          });
        },
        (error: unknown) => {
          if (this.closed) return;
          const code =
            error instanceof IpabAbiError
              ? error.code
              : error instanceof HostError
                ? error.code
                : "OPERATION_FAILED";
          sendRetentionReply({
            version: 1,
            kind: "lifecycle.retention.response",
            requestId: header.requestId,
            ok: false,
            code,
            error: message(error),
          });
        },
      )
      .finally(() => {
        this.retentionRequests.delete(controller);
        this.tasks.delete(task);
      });
    this.tasks.add(task);
  }

  private receive = (frame: unknown): void => {
    if (isShutdownResponseFrame(frame)) {
      if (this.closed) return;
      if (this.pendingShutdown?.requestId === frame.requestId) {
        this.pendingShutdown.settle(frame);
      }
      return;
    }
    const retentionHeader = extractRetentionRequestHeader(frame);
    if (retentionHeader) {
      this.handleRetentionFrame(retentionHeader, frame);
      return;
    }
    if (isChannelMessageFrame(frame)) {
      if (this.closed) return;
      const channel = this.activeChannels.get(frame.channelId);
      if (!channel || channel.closed) return;
      try {
        validateChannelPayload(frame.payload, channel.maxFrameBytes);
      } catch {
        channel.closeLocal("Invalid channel payload.", true);
        return;
      }
      channel.deliverMessage(frame.payload);
      return;
    }
    if (isChannelCloseFrame(frame)) {
      const channel = this.activeChannels.get(frame.channelId);
      if (channel) channel.closeFromRemote(frame.reason);
      return;
    }
    if (!requestFrame(frame)) {
      this.fatal(new HostError("Invalid IPAB context frame."));
      return;
    }
    if (this.closed) {
      this.reply({
        version: 1,
        kind: "rpc.reply",
        id: frame.id,
        error: "Context server is closed.",
        errorCode: "OPERATION_FAILED",
      });
      return;
    }
    if (frame.operation === "cancel") {
      this.requests
        .get(Number(frame.args))
        ?.abort(
          new HostError(
            "Context operation cancelled.",
            1,
            "OPERATION_ABORTED",
            "execution",
          ),
        );
      return;
    }
    if (this.requests.size >= 32 || this.requests.has(frame.id)) {
      this.fatal(
        new HostError("Context request capacity or identity violation."),
      );
      return;
    }
    const controller = new AbortController();
    this.requests.set(frame.id, controller);
    let openedChannel: ServerChannelInternal | undefined;
    const executeOperation = async (): Promise<unknown> => {
      if (frame.operation === "channelOpen") {
        const opened = await this.handleChannelOpen(
          frame.args,
          controller.signal,
        );
        openedChannel = opened.channel;
        return opened.result;
      }
      if (frame.operation === "channelClose") {
        const data = object(frame.args, "channel close request");
        if (typeof data.channelId === "string") {
          this.activeChannels
            .get(data.channelId)
            ?.closeFromRemote(
              typeof data.reason === "string" ? data.reason : undefined,
            );
        }
        return null;
      }
      return this.handler.handle(
        frame.operation,
        frame.args,
        controller.signal,
      );
    };
    const task = executeOperation()
      .then(async (result) => {
        if (controller.signal.aborted) {
          if (frame.operation === "read")
            await this.handler.cancelRead(
              Number(result),
              controller.signal.reason,
            );
          if (frame.operation === "channelOpen" && openedChannel)
            openedChannel.closeLocal("Channel open cancelled.", false);
          if (
            ["link", "beginOpenSession", "cancelOpenSession"].includes(
              frame.operation,
            )
          )
            this.output.fail(controller.signal.reason);
          if (frame.operation === "submitBundleResult")
            this.output.discardBundleResult();
          controller.signal.throwIfAborted();
        }
        return result;
      })
      .then(
        (result) => {
          this.reply({ version: 1, kind: "rpc.reply", id: frame.id, result });
          openedChannel?.markOpenReplySent();
        },
        (error: unknown) => {
          const errorCode =
            error instanceof IpabAbiError
              ? error.code
              : error instanceof HostError
                ? error.code
                : undefined;
          const errorDetails =
            error instanceof HostError && error.details !== undefined
              ? error.details
              : undefined;
          this.reply({
            version: 1,
            kind: "rpc.reply",
            id: frame.id,
            error: message(error),
            ...(errorCode ? { errorCode } : {}),
            ...(errorDetails !== undefined ? { errorDetails } : {}),
          });
        },
      )
      .finally(() => {
        this.requests.delete(frame.id);
        this.tasks.delete(task);
      });
    this.tasks.add(task);
  };

  async close(): Promise<void> {
    this.closed = true;
    this.child.off("message", this.receive);
    this.child.off("disconnect", this.onChildGone);
    this.child.off("exit", this.onChildGone);
    this.pendingShutdown?.settle(null);
    for (const request of this.requests.values())
      request.abort(new HostError("App finished."));
    for (const request of this.retentionRequests)
      request.abort(new HostError("App finished."));
    this.retentionRequests.clear();
    this.closeAllChannels("App finished.", false);
    await this.handler.close(this.tasks);
  }
}
