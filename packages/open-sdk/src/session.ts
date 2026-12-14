import { isDeepStrictEqual } from "node:util";
import { IpabAbiError } from "@ipab/app-sdk";
import { encodeSchema, safePath } from "@ipab/bundle/data";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  cloneToolArguments,
  cloneToolResult,
  operatorEnvelope,
} from "./tool-data.js";
import {
  isOpenSavePatch,
  supportedTypes,
  type BundleCodec,
  type EditorDefinition,
  type OpenBundleReader,
  type OpenFilePatch,
  type OpenOperationOptions,
  type OpenSavePatch,
} from "./declarations.js";
import { pathsConflict, validateCardPreviewPath } from "./preview.js";
import {
  registerPrepareOpenSessionShutdown,
  type OpenSessionShutdownPrepareResult,
} from "./shutdown-internal.js";
import type {
  OpenDraftSaveResult,
  OpenPendingDraftInfo,
  OpenTargetHostSaveResult,
} from "./host.js";

const SHUTDOWN_UNSAVED_CHANGES_REASON =
  "存在未保存修改且当前运行环境不支持本机草稿暂存；请回到应用内显式保存或放弃修改后再关闭。";
const SHUTDOWN_ABORTED_REASON = "协商退出已取消。";

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof IpabAbiError && error.code === "OPERATION_ABORTED") {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

function formatDraftSaveFailedReason(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message.trim()
      : typeof error === "string"
        ? error.trim()
        : "";
  const summary = raw.length > 0 ? raw.slice(0, 512) : "未知错误";
  return `存在未保存修改且本机草稿暂存失败（${summary}），已取消关闭以防数据丢失；请回到应用内手动保存或处理。`;
}

export interface OpenTargetInfo {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

export type OpenPendingDraft = OpenPendingDraftInfo;

export type OpenSessionStatus = "open" | "closing" | "closed" | "aborted";

/** Result of the sole confirmation action `save`. */
export type OpenSaveResult =
  | {
      readonly status: "saved";
      readonly bundleCid: string;
      readonly revision: number;
      /** Non-null when atomically CAS-written to a writable Swarm Target URI; null for a local Checkpoint. */
      readonly uri: string | null;
    }
  | {
      readonly status: "unchanged";
      readonly bundleCid: string;
      readonly revision: number;
      readonly uri: string | null;
    }
  | {
      /** Returned only when CAS write-back to a writable Target URI detects a remote update; confirmedCid is not advanced. */
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
      readonly revision: number;
    };

/** Terminal outcome of a read-only Viewer session. */
export type ViewerSessionOutcome =
  | {
      readonly status: "closed";
      /** The original immutable input Bundle CID submitted on close. */
      readonly bundleCid: string;
    }
  | {
      /** Aborted via SIGINT/SIGTERM, AbortSignal, or fatal error; no outputCid submitted. */
      readonly status: "aborted";
    };

/** Minimal read-only bundle identity exposed to Viewer Views. */
export interface ViewerBundleInfo {
  readonly cid: string;
  readonly typeCid: string;
  readonly title?: string;
  readonly description?: string;
}

/** Read-only session metadata exposed to Viewer Views (excludes dirty, confirmedCid, and pendingDraft). */
export interface ViewerSessionMeta {
  readonly status: OpenSessionStatus;
  readonly bundle: ViewerBundleInfo;
}

/** Terminal outcome of an Open session. */
export type OpenSessionOutcome =
  | {
      readonly status: "closed";
      /** Authoritative outputCid: the last confirmed Checkpoint CID, or inputCid if never saved. */
      readonly bundleCid: string;
      readonly revision: number;
    }
  | {
      /** Aborted via SIGINT/SIGTERM, AbortSignal, or fatal error; no outputCid submitted. */
      readonly status: "aborted";
    };

/** Result of queue-atomic graceful shutdown negotiation on an OpenSession. */
export type OpenSessionShutdownResult =
  | {
      readonly status: "closed";
      /** Authoritative outputCid: the last confirmed Checkpoint CID (or inputCid), never a draftCid. */
      readonly bundleCid: string;
      readonly revision: number;
      readonly draftSuspended: boolean;
    }
  | {
      readonly status: "rejected";
      readonly code: "UNSAVED_CHANGES" | "DRAFT_SAVE_FAILED" | "ABORTED";
      readonly reason: string;
    };

/** Alias for OpenSessionShutdownResult. */
export type OpenShutdownNegotiationOutcome = OpenSessionShutdownResult;

/** Read-only session metadata exposed to Views and MCP tools. */
export interface OpenSessionMeta {
  readonly revision: number;
  readonly confirmedCid: string;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly status: OpenSessionStatus;
  readonly target: OpenTargetInfo | null;
  readonly pendingDraft: OpenPendingDraft | null;
}

export interface OpenSessionState<Model = unknown> {
  readonly model: Model;
  readonly meta: OpenSessionMeta;
}

export interface OpenSessionApplyResult<Model> {
  readonly state: OpenSessionState<Model>;
  readonly result: CallToolResult;
}

export interface OpenSessionReport {
  readonly sequence: number;
  readonly revision: number;
  readonly status: OpenSessionStatus;
  readonly inputCid: string;
  readonly confirmedCid: string;
  readonly dirty: boolean;
  readonly changedFromInput: boolean;
  readonly targetBaseCid: string | null;
  readonly outcome?: OpenSessionOutcome;
}

export interface OpenSaveOptions extends OpenOperationOptions {
  readonly expectCid?: string;
}

/** Ports implemented by a host adapter; the session never accesses a CLI or Store directly. */
export interface OpenStorage {
  open(
    bundleCid: string,
    options: OpenOperationOptions,
  ): Promise<OpenBundleReader>;
  /** Derive from baseCid, preserving every file absent from the patch; retain before resolving. */
  save(
    options: OpenOperationOptions & {
      readonly baseCid: string;
      readonly files: OpenFilePatch;
      readonly previewPath?: string;
    },
  ): Promise<string>;
  /** Authoritative host result submission. */
  submit(bundleCid: string, options: OpenOperationOptions): Promise<void>;
  /** Optional typed session metadata reporting to the trusted host. */
  reportOpenSession?(
    report: OpenSessionReport,
    options?: OpenOperationOptions,
  ): Promise<void>;
  /** Optional target URI metadata for sessions opened from a Swarm path URI or local source. */
  getOpenTarget?(
    options?: OpenOperationOptions,
  ): Promise<OpenTargetInfo | null>;
  /** Optional atomic CAS write-back to the session's bound writable target URI. */
  saveOpenTarget?(
    options: OpenOperationOptions & {
      readonly cid: string;
      readonly expectCid: string;
    },
  ): Promise<OpenTargetHostSaveResult>;
  /** Optional internal draft persistence invoked only during host-initiated suspend. */
  saveOpenDraft?(
    options: OpenOperationOptions & {
      readonly baseCid: string;
      readonly draftCid: string;
      readonly revision: number;
    },
  ): Promise<OpenDraftSaveResult>;
  /** Optional pending draft lookup on session open. */
  getOpenDraft?(
    options?: OpenOperationOptions,
  ): Promise<OpenPendingDraft | null>;
  /** Optional pending draft removal. */
  clearOpenDraft?(options?: OpenOperationOptions): Promise<void>;
}

export interface OpenSession<Model = unknown> {
  readonly editor: EditorDefinition<Model>;
  readonly codec: BundleCodec<Model, OpenFilePatch | OpenSavePatch>;
  readonly bundle: OpenBundleReader;
  readonly target: OpenTargetInfo | null;
  readonly pendingDraft: OpenPendingDraft | null;
  readonly model: Model;
  readonly revision: number;
  readonly confirmedCid: string;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly status: OpenSessionStatus;
  readonly closed: Promise<OpenSessionOutcome>;
  state(): OpenSessionState<Model>;
  query(
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<CallToolResult>;
  apply(
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<OpenSessionApplyResult<Model>>;
  subscribe(listener: (state: OpenSessionState<Model>) => void): () => void;
  save(options?: OpenSaveOptions): Promise<OpenSaveResult>;
  close(options?: OpenOperationOptions): Promise<OpenSessionOutcome>;
  /** Internal host-initiated passive suspend: persists dirty draft if supported, then submits confirmedCid. */
  suspendAndClose(options?: OpenOperationOptions): Promise<OpenSessionOutcome>;
  /** Queue-atomic graceful shutdown negotiation: preserves pendingDraft on clean close, hot-exits dirty edits when supported, or safely rejects. */
  negotiateShutdown(
    options?: OpenOperationOptions,
  ): Promise<OpenSessionShutdownResult>;
  /** Internal draft restore: loads pendingDraft.draftCid via codec.load without advancing confirmedCid. */
  restoreDraft(
    options?: OpenOperationOptions,
  ): Promise<OpenSessionState<Model>>;
  /** Internal draft discard: clears pendingDraft via host storage if supported. */
  discardDraft(
    options?: OpenOperationOptions,
  ): Promise<OpenSessionState<Model>>;
  abort(): Promise<OpenSessionOutcome>;
}

export interface CreateOpenSessionOptions<Model> {
  readonly editor: EditorDefinition<Model>;
  readonly bundleCid: string;
  readonly storage: OpenStorage;
  /** Trusted host-managed identity. Omit when unavailable; never synthesize an ID. */
  readonly sessionId?: string;
  readonly readOnly?: boolean;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
}

/** One serial queue linearizes all queries, operators, saves, draft actions, and closes. */
export async function createOpenSession<Model>(
  options: CreateOpenSessionOptions<Model>,
): Promise<OpenSession<Model>> {
  options.signal?.throwIfAborted();
  if (
    options.sessionId !== undefined &&
    (typeof options.sessionId !== "string" || !options.sessionId.trim())
  ) {
    throw new Error(
      "Open session identity must be a non-empty host session ID",
    );
  }
  const sessionId = options.sessionId ?? null;
  const { editor } = options;
  const types = await supportedTypes(editor);
  const source = await options.storage.open(options.bundleCid, {
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (source.cid !== options.bundleCid) {
    throw new Error("Storage returned a different input Bundle CID");
  }
  const actualType = (await encodeSchema(source.type)).cid.toString();
  if (actualType !== source.typeCid) {
    throw new Error("Bundle exact type CID does not match its full definition");
  }
  const selected = types.findIndex((type) => type.typeCid === actualType);
  if (selected < 0) {
    throw new Error(`Unsupported exact type: ${actualType}`);
  }
  const codec = editor.codecs[selected]!;
  const bundle: OpenBundleReader = Object.freeze({
    cid: source.cid,
    typeCid: source.typeCid,
    get type() {
      return structuredClone(source.type);
    },
    manifest: Object.freeze({ ...source.manifest }),
    files: Object.freeze([...source.files]),
    readFile: (path: string, readOptions?: OpenOperationOptions) =>
      source.readFile(path, readOptions),
  });

  let model: Model = structuredClone(
    editor.model.parse(
      await codec.load(bundle, {
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    ),
  );
  options.signal?.throwIfAborted();

  const initialTarget = options.storage.getOpenTarget
    ? await options.storage.getOpenTarget(
        options.signal ? { signal: options.signal } : {},
      )
    : null;
  options.signal?.throwIfAborted();

  const initialDraft = options.storage.getOpenDraft
    ? await options.storage.getOpenDraft(
        options.signal ? { signal: options.signal } : {},
      )
    : null;
  options.signal?.throwIfAborted();

  const targetUri = initialTarget?.uri ?? null;
  const targetWritable = initialTarget?.writable ?? false;
  let currentTargetBaseCid: string | null = initialTarget?.baseCid ?? null;
  let currentPendingDraft: OpenPendingDraft | null = initialDraft
    ? Object.freeze({ ...initialDraft })
    : null;

  const originalModel = structuredClone(model);
  let confirmedModel = structuredClone(model);
  let confirmedCid = bundle.cid;
  let revision = 0;
  let reportSequence = 0;
  let reportQueue: Promise<void> = Promise.resolve();
  let pendingReports = 0;
  const maxQueuedReports = 32;
  let status: OpenSessionStatus = "open";
  let queue: Promise<void> = Promise.resolve();
  let closing: Promise<OpenSessionOutcome> | undefined;
  let aborting: Promise<OpenSessionOutcome> | undefined;
  let outcome: OpenSessionOutcome | undefined;
  let lastDraftSuspended = false;
  let stagedDraft:
    { readonly revision: number; readonly confirmedCid: string } | undefined;
  const lifetime = new AbortController();
  const listeners = new Set<(value: OpenSessionState<Model>) => void>();
  let resolveClosed!: (value: OpenSessionOutcome) => void;
  const closed = new Promise<OpenSessionOutcome>((resolve) => {
    resolveClosed = resolve;
  });

  const readOnly = Boolean(options.readOnly || !codec.save);

  function isDirty(): boolean {
    return !isDeepStrictEqual(model, confirmedModel);
  }

  function currentTarget(): OpenTargetInfo | null {
    if (targetUri === null || currentTargetBaseCid === null) return null;
    return Object.freeze({
      uri: targetUri,
      writable: targetWritable,
      baseCid: currentTargetBaseCid,
    });
  }

  function currentMeta(): OpenSessionMeta {
    return Object.freeze({
      revision,
      confirmedCid,
      dirty: isDirty(),
      readOnly,
      status,
      target: currentTarget(),
      pendingDraft: currentPendingDraft,
    });
  }

  function state(): OpenSessionState<Model> {
    return {
      model: structuredClone(model),
      meta: currentMeta(),
    };
  }

  function scheduleReport(extra?: {
    readonly outcome?: OpenSessionOutcome;
  }): Promise<void> {
    if (!options.storage.reportOpenSession) return Promise.resolve();
    if (pendingReports >= maxQueuedReports && !extra?.outcome) {
      options.onDiagnostic?.(
        "Open session metadata report queue is full; dropping intermediate report.",
      );
      return reportQueue;
    }
    const payload: OpenSessionReport = {
      sequence: ++reportSequence,
      revision,
      status,
      inputCid: bundle.cid,
      confirmedCid,
      dirty: isDirty(),
      changedFromInput: !isDeepStrictEqual(model, originalModel),
      targetBaseCid: currentTargetBaseCid,
      ...(extra?.outcome ? { outcome: extra.outcome } : {}),
    };
    pendingReports++;
    reportQueue = reportQueue.then(async () => {
      try {
        await options.storage.reportOpenSession!(payload, {
          signal: AbortSignal.timeout(2_000),
        });
      } catch (error) {
        options.onDiagnostic?.(
          `Open session metadata report failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        pendingReports = Math.max(0, pendingReports - 1);
      }
    });
    return reportQueue;
  }

  function drainReports(): Promise<void> {
    if (!options.storage.reportOpenSession) return Promise.resolve();
    return Promise.race([
      reportQueue,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        timer.unref();
      }),
    ]);
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = queue.then(operation);
    queue = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  function operationSignal(signal?: AbortSignal): AbortSignal {
    return signal
      ? AbortSignal.any([lifetime.signal, signal])
      : lifetime.signal;
  }

  function assertOpen(): void {
    if (status !== "open") {
      throw new Error(`Open session is ${status}`);
    }
  }

  function assertNotTerminated(): void {
    if (outcome) {
      throw new Error(`Open session is ${outcome.status}`);
    }
  }

  function publish(): void {
    for (const listener of listeners) {
      try {
        listener(state());
      } catch {
        /* Observer errors do not affect session operations. */
      }
    }
  }

  function complete(value: OpenSessionOutcome): OpenSessionOutcome {
    outcome = Object.freeze(value);
    status = value.status;
    stagedDraft = undefined;
    options.signal?.removeEventListener("abort", onExternalAbort);
    listeners.clear();
    void scheduleReport({ outcome });
    resolveClosed(outcome);
    return outcome;
  }

  async function deriveCurrentBundle(
    value: Model,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    if (isDeepStrictEqual(value, originalModel)) {
      return bundle.cid;
    }
    if (isDeepStrictEqual(value, confirmedModel)) {
      return confirmedCid;
    }
    if (!codec.save) {
      throw new Error("Read-only codec has no save serializer");
    }
    const rawPatch: unknown = await codec.save(structuredClone(value), {
      bundle,
      signal,
    });
    signal.throwIfAborted();
    if (
      rawPatch === null ||
      typeof rawPatch !== "object" ||
      Array.isArray(rawPatch)
    ) {
      throw new Error("Codec save must return byte file patches");
    }
    let patchFiles: OpenFilePatch;
    let previewPath: string | undefined;
    if (isOpenSavePatch(rawPatch)) {
      patchFiles = rawPatch.files;
      if (rawPatch.previewPath !== undefined) {
        previewPath = validateCardPreviewPath(rawPatch.previewPath, [
          bundle.manifest.entry,
          bundle.manifest.type,
        ]);
      }
    } else {
      patchFiles = rawPatch as OpenFilePatch;
    }
    const files: Record<string, Uint8Array> = {};
    for (const [path, bytes] of Object.entries(patchFiles)) {
      safePath(path);
      if (
        pathsConflict(path, ".bundle.yaml") ||
        pathsConflict(path, bundle.manifest.type)
      ) {
        throw new Error(
          "Codec save must not replace Bundle metadata or type definition",
        );
      }
      if (!(bytes instanceof Uint8Array)) {
        throw new Error("Codec save must return byte file patches");
      }
      Object.defineProperty(files, path, {
        value: new Uint8Array(bytes),
        enumerable: true,
      });
    }
    if (previewPath !== undefined && !Object.hasOwn(files, previewPath)) {
      throw new Error(
        `Codec save with previewPath "${previewPath}" must include "${previewPath}" in files`,
      );
    }
    const derivedCid = await options.storage.save({
      baseCid: bundle.cid,
      files,
      signal,
      ...(previewPath !== undefined ? { previewPath } : {}),
    });
    signal.throwIfAborted();
    const derived = await options.storage.open(derivedCid, { signal });
    if (
      derived.cid !== derivedCid ||
      derived.typeCid !== actualType ||
      (await encodeSchema(derived.type)).cid.toString() !== actualType
    ) {
      throw new Error("Saved Bundle must retain the original exact type");
    }
    const roundtrip = editor.model.parse(await codec.load(derived, { signal }));
    signal.throwIfAborted();
    if (!isDeepStrictEqual(roundtrip, value)) {
      throw new Error(
        "Original codec cannot preserve the complete model; explicit migration is required",
      );
    }
    return derivedCid;
  }

  function abortSession(): Promise<OpenSessionOutcome> {
    if (outcome) return Promise.resolve(outcome);
    if (aborting) return aborting;
    lifetime.abort(new Error("Open session aborted"));
    status = "aborted";
    aborting = enqueue(async () => {
      const done = complete({ status: "aborted" });
      await drainReports();
      return done;
    });
    return aborting;
  }

  function onExternalAbort(): void {
    lifetime.abort(options.signal?.reason);
    void abortSession();
  }

  function runClose(
    request: OpenOperationOptions,
    optionsClose: { readonly suspendDraft: boolean },
  ): Promise<OpenSessionOutcome> {
    if (outcome) {
      return outcome.status === "closed"
        ? Promise.resolve(outcome)
        : Promise.reject(new Error(`Open session is ${outcome.status}`));
    }
    if (closing) return closing;
    if (status !== "open" && status !== "closing") {
      return Promise.reject(new Error(`Open session is ${status}`));
    }
    status = "closing";
    void scheduleReport();
    closing = enqueue(async () => {
      const sig = operationSignal(request.signal);
      sig.throwIfAborted();
      let suspendedDraft = false;
      if (
        optionsClose.suspendDraft &&
        !readOnly &&
        isDirty() &&
        codec.save &&
        options.storage.saveOpenDraft
      ) {
        const value = structuredClone(
          editor.model.parse(structuredClone(model)),
        );
        const draftCid = await deriveCurrentBundle(value, sig);
        sig.throwIfAborted();
        await options.storage.saveOpenDraft({
          baseCid: confirmedCid,
          draftCid,
          revision,
          signal: sig,
        });
        sig.throwIfAborted();
        suspendedDraft = true;
      } else if (!optionsClose.suspendDraft && options.storage.clearOpenDraft) {
        try {
          await options.storage.clearOpenDraft({ signal: sig });
          currentPendingDraft = null;
        } catch {
          // Best-effort draft cleanup must not block normal session close.
        }
        sig.throwIfAborted();
      }
      const finalCid = confirmedCid;
      const finalRevision = revision;
      await options.storage.submit(finalCid, { signal: sig });
      sig.throwIfAborted();
      lastDraftSuspended = suspendedDraft;
      const done = complete({
        status: "closed",
        bundleCid: finalCid,
        revision: finalRevision,
      });
      await drainReports();
      return done;
    }).catch((error: unknown) => {
      closing = undefined;
      if (lifetime.signal.aborted) {
        void abortSession();
      } else {
        status = "open";
        void scheduleReport();
      }
      throw error;
    });
    return closing;
  }

  function prepareShutdown(
    request: OpenOperationOptions = {},
  ): Promise<OpenSessionShutdownPrepareResult> {
    if (outcome) {
      return Promise.resolve(
        outcome.status === "closed"
          ? { status: "ready", draftSuspended: lastDraftSuspended }
          : {
              status: "rejected",
              code: "ABORTED",
              reason: SHUTDOWN_ABORTED_REASON,
            },
      );
    }
    if (request.signal?.aborted || lifetime.signal.aborted) {
      return Promise.resolve({
        status: "rejected",
        code: "ABORTED",
        reason: SHUTDOWN_ABORTED_REASON,
      });
    }
    return enqueue(async (): Promise<OpenSessionShutdownPrepareResult> => {
      if (outcome) {
        return outcome.status === "closed"
          ? { status: "ready", draftSuspended: lastDraftSuspended }
          : {
              status: "rejected",
              code: "ABORTED",
              reason: SHUTDOWN_ABORTED_REASON,
            };
      }
      const sig = operationSignal(request.signal);
      if (isAborted(sig)) {
        return {
          status: "rejected",
          code: "ABORTED",
          reason: SHUTDOWN_ABORTED_REASON,
        };
      }
      const dirtyNow = !readOnly && isDirty();
      if (!dirtyNow) {
        return { status: "ready", draftSuspended: false };
      }
      if (
        typeof codec.save !== "function" ||
        typeof options.storage.saveOpenDraft !== "function"
      ) {
        return {
          status: "rejected",
          code: "UNSAVED_CHANGES",
          reason: SHUTDOWN_UNSAVED_CHANGES_REASON,
        };
      }
      if (
        stagedDraft !== undefined &&
        stagedDraft.revision === revision &&
        stagedDraft.confirmedCid === confirmedCid
      ) {
        return { status: "ready", draftSuspended: true };
      }
      try {
        const value = structuredClone(
          editor.model.parse(structuredClone(model)),
        );
        const draftCid = await deriveCurrentBundle(value, sig);
        if (isAborted(sig)) {
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        await options.storage.saveOpenDraft({
          baseCid: confirmedCid,
          draftCid,
          revision,
          signal: sig,
        });
        if (isAborted(sig)) {
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        stagedDraft = { revision, confirmedCid };
        return { status: "ready", draftSuspended: true };
      } catch (error) {
        if (lifetime.signal.aborted) {
          void abortSession();
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        if (isAborted(sig) || isAbortError(error)) {
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        return {
          status: "rejected",
          code: "DRAFT_SAVE_FAILED",
          reason: formatDraftSaveFailedReason(error),
        };
      }
    });
  }

  function negotiateShutdown(
    request: OpenOperationOptions = {},
  ): Promise<OpenSessionShutdownResult> {
    if (outcome) {
      return Promise.resolve(
        outcome.status === "closed"
          ? {
              status: "closed",
              bundleCid: outcome.bundleCid,
              revision: outcome.revision,
              draftSuspended: lastDraftSuspended,
            }
          : {
              status: "rejected",
              code: "ABORTED",
              reason: SHUTDOWN_ABORTED_REASON,
            },
      );
    }
    if (request.signal?.aborted || lifetime.signal.aborted) {
      return Promise.resolve({
        status: "rejected",
        code: "ABORTED",
        reason: SHUTDOWN_ABORTED_REASON,
      });
    }
    return enqueue(async (): Promise<OpenSessionShutdownResult> => {
      if (outcome) {
        return outcome.status === "closed"
          ? {
              status: "closed",
              bundleCid: outcome.bundleCid,
              revision: outcome.revision,
              draftSuspended: lastDraftSuspended,
            }
          : {
              status: "rejected",
              code: "ABORTED",
              reason: SHUTDOWN_ABORTED_REASON,
            };
      }
      const sig = operationSignal(request.signal);
      if (isAborted(sig)) {
        return {
          status: "rejected",
          code: "ABORTED",
          reason: SHUTDOWN_ABORTED_REASON,
        };
      }
      const dirtyNow = !readOnly && isDirty();
      if (
        dirtyNow &&
        (typeof codec.save !== "function" ||
          typeof options.storage.saveOpenDraft !== "function")
      ) {
        return {
          status: "rejected",
          code: "UNSAVED_CHANGES",
          reason: SHUTDOWN_UNSAVED_CHANGES_REASON,
        };
      }
      status = "closing";
      void scheduleReport();
      try {
        if (dirtyNow) {
          const alreadyStaged =
            stagedDraft !== undefined &&
            stagedDraft.revision === revision &&
            stagedDraft.confirmedCid === confirmedCid;
          if (!alreadyStaged) {
            const value = structuredClone(
              editor.model.parse(structuredClone(model)),
            );
            const draftCid = await deriveCurrentBundle(value, sig);
            if (isAborted(sig)) {
              status = "open";
              void scheduleReport();
              return {
                status: "rejected",
                code: "ABORTED",
                reason: SHUTDOWN_ABORTED_REASON,
              };
            }
            await options.storage.saveOpenDraft!({
              baseCid: confirmedCid,
              draftCid,
              revision,
              signal: sig,
            });
            if (!isAborted(sig)) {
              stagedDraft = { revision, confirmedCid };
            }
          }
        }
        if (isAborted(sig)) {
          status = "open";
          void scheduleReport();
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        const finalCid = confirmedCid;
        const finalRevision = revision;
        await options.storage.submit(finalCid, { signal: sig });
        lastDraftSuspended = dirtyNow;
        complete({
          status: "closed",
          bundleCid: finalCid,
          revision: finalRevision,
        });
        await drainReports();
        return {
          status: "closed",
          bundleCid: finalCid,
          revision: finalRevision,
          draftSuspended: dirtyNow,
        };
      } catch (error) {
        if (lifetime.signal.aborted) {
          void abortSession();
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        status = "open";
        void scheduleReport();
        if (isAborted(sig) || isAbortError(error)) {
          return {
            status: "rejected",
            code: "ABORTED",
            reason: SHUTDOWN_ABORTED_REASON,
          };
        }
        if (dirtyNow) {
          return {
            status: "rejected",
            code: "DRAFT_SAVE_FAILED",
            reason: formatDraftSaveFailedReason(error),
          };
        }
        throw error;
      }
    });
  }

  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (options.signal?.aborted) {
    onExternalAbort();
  } else {
    void scheduleReport();
  }

  const session: OpenSession<Model> = {
    editor,
    codec,
    bundle,
    get target() {
      return currentTarget();
    },
    get pendingDraft() {
      return currentPendingDraft;
    },
    get model() {
      return structuredClone(model);
    },
    get revision() {
      return revision;
    },
    get confirmedCid() {
      return confirmedCid;
    },
    get dirty() {
      return isDirty();
    },
    readOnly,
    get status() {
      return status;
    },
    closed,
    state,
    async query(name, input, signal) {
      assertOpen();
      const queries = editor.queries;
      if (!queries || !Object.hasOwn(queries, name)) {
        throw new Error(`Unknown query: ${name}`);
      }
      const queryDef = queries[name]!;
      const parsedInput: unknown = structuredClone(
        queryDef.input.parse(cloneToolArguments(input)),
      );
      const activeSignal = operationSignal(signal);
      activeSignal.throwIfAborted();
      return enqueue(async () => {
        activeSignal.throwIfAborted();
        const copy = structuredClone(
          editor.model.parse(structuredClone(model)),
        );
        const result: unknown = await queryDef.execute(
          copy,
          parsedInput,
          Object.freeze({
            signal: activeSignal,
            sessionId,
            revision,
          }),
        );
        activeSignal.throwIfAborted();
        return cloneToolResult(result);
      });
    },
    async apply(name, input, signal) {
      assertOpen();
      if (readOnly) {
        throw new Error("Read-only session prohibits write operators");
      }
      const operators = editor.operators;
      if (!operators || !Object.hasOwn(operators, name)) {
        throw new Error(`Unknown operator: ${name}`);
      }
      const operatorDef = operators[name]!;
      const parsedInput: unknown = structuredClone(
        operatorDef.input.parse(cloneToolArguments(input)),
      );
      const activeSignal = operationSignal(signal);
      activeSignal.throwIfAborted();
      return enqueue(async () => {
        assertNotTerminated();
        activeSignal.throwIfAborted();
        const prev = structuredClone(
          editor.model.parse(structuredClone(model)),
        );
        const rawNext = operatorEnvelope(
          await operatorDef.apply(prev, parsedInput, {
            signal: activeSignal,
          }),
        );
        const next = structuredClone(
          editor.model.parse(structuredClone(rawNext.model)),
        );
        const result = cloneToolResult(
          Object.hasOwn(rawNext, "result") ? rawNext.result : { content: [] },
        );
        activeSignal.throwIfAborted();
        if (result.isError) return { state: state(), result };
        if (!isDeepStrictEqual(model, next)) {
          model = next;
          revision++;
          stagedDraft = undefined;
          publish();
          void scheduleReport();
        }
        return { state: state(), result };
      });
    },
    subscribe(listener) {
      assertOpen();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async save(request = {}) {
      assertOpen();
      if (readOnly) {
        throw new Error("Read-only session prohibits saving");
      }
      return enqueue(async () => {
        assertNotTerminated();
        const signal = operationSignal(request.signal);
        signal.throwIfAborted();
        const value = structuredClone(
          editor.model.parse(structuredClone(model)),
        );
        const savedRevision = revision;

        if (
          targetUri !== null &&
          targetWritable &&
          currentTargetBaseCid !== null
        ) {
          if (!options.storage.saveOpenTarget) {
            throw new Error("Open storage does not support saving to target");
          }
          const effectiveExpectCid = request.expectCid ?? currentTargetBaseCid;
          if (
            isDeepStrictEqual(value, confirmedModel) &&
            confirmedCid === effectiveExpectCid &&
            request.expectCid === undefined
          ) {
            return {
              status: "unchanged",
              bundleCid: confirmedCid,
              revision: savedRevision,
              uri: targetUri,
            };
          }
          const localCid = await deriveCurrentBundle(value, signal);
          if (
            localCid === effectiveExpectCid &&
            request.expectCid === undefined
          ) {
            return {
              status: "unchanged",
              bundleCid: localCid,
              revision: savedRevision,
              uri: targetUri,
            };
          }
          const result = await options.storage.saveOpenTarget({
            cid: localCid,
            expectCid: effectiveExpectCid,
            signal,
          });
          if (result.status === "saved") {
            currentTargetBaseCid = localCid;
            confirmedCid = localCid;
            confirmedModel = value;
            currentPendingDraft = null;
            stagedDraft = undefined;
            publish();
            void scheduleReport();
            return {
              status: "saved",
              bundleCid: localCid,
              revision: savedRevision,
              uri: targetUri,
            };
          }
          return {
            status: "conflict",
            uri: targetUri,
            baseCid: result.baseCid,
            localCid: result.localCid,
            remoteCid: result.remoteCid,
            revision: savedRevision,
          };
        }

        if (isDeepStrictEqual(value, confirmedModel)) {
          return {
            status: "unchanged",
            bundleCid: confirmedCid,
            revision: savedRevision,
            uri: null,
          };
        }
        const localCid = await deriveCurrentBundle(value, signal);
        if (localCid === confirmedCid) {
          return {
            status: "unchanged",
            bundleCid: localCid,
            revision: savedRevision,
            uri: null,
          };
        }
        confirmedCid = localCid;
        confirmedModel = value;
        currentPendingDraft = null;
        stagedDraft = undefined;
        publish();
        void scheduleReport();
        return {
          status: "saved",
          bundleCid: localCid,
          revision: savedRevision,
          uri: null,
        };
      });
    },
    close(request = {}) {
      return runClose(request, { suspendDraft: false });
    },
    suspendAndClose(request = {}) {
      return runClose(request, { suspendDraft: true });
    },
    negotiateShutdown,
    async restoreDraft(request = {}) {
      assertOpen();
      if (readOnly) {
        throw new Error("Read-only session prohibits restoring drafts");
      }
      if (!currentPendingDraft) {
        throw new Error("No pending draft to restore");
      }
      return enqueue(async () => {
        assertNotTerminated();
        if (!currentPendingDraft) {
          throw new Error("No pending draft to restore");
        }
        const signal = operationSignal(request.signal);
        signal.throwIfAborted();
        const draftCid = currentPendingDraft.draftCid;
        const draftBundle = await options.storage.open(draftCid, { signal });
        if (
          draftBundle.cid !== draftCid ||
          draftBundle.typeCid !== actualType ||
          (await encodeSchema(draftBundle.type)).cid.toString() !== actualType
        ) {
          throw new Error("Draft Bundle must match the original exact type");
        }
        const restored = structuredClone(
          editor.model.parse(await codec.load(draftBundle, { signal })),
        );
        signal.throwIfAborted();
        model = restored;
        revision++;
        currentPendingDraft = null;
        stagedDraft = undefined;
        publish();
        void scheduleReport();
        return state();
      });
    },
    async discardDraft(request = {}) {
      assertOpen();
      return enqueue(async () => {
        assertNotTerminated();
        const signal = operationSignal(request.signal);
        signal.throwIfAborted();
        if (options.storage.clearOpenDraft) {
          await options.storage.clearOpenDraft({ signal });
        }
        currentPendingDraft = null;
        publish();
        void scheduleReport();
        return state();
      });
    },
    abort: () => abortSession(),
  };

  registerPrepareOpenSessionShutdown(session, prepareShutdown);
  return session;
}
