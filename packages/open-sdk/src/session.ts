import { isDeepStrictEqual } from "node:util";
import { encodeSchema, safePath } from "@ipab/bundle/data";
import {
  supportedTypes,
  type ActionInput,
  type ActionOutput,
  type AppAction,
  type AppActionName,
  type AppModel,
  type OpenAction,
  type OpenAppDefinition,
  type OpenBundleReader,
  type OpenEditor,
  type OpenFilePatch,
  type OpenFormat,
  type OpenOperationOptions,
} from "./declarations.js";
import type { OpenTargetHostSaveResult } from "./host.js";

export interface OpenTargetInfo {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

export interface OpenTargetSaveOptions extends OpenSaveOptions {
  readonly expectCid?: string;
}

export type OpenTargetSaveResult =
  | {
      readonly status: "saved";
      readonly uri: string;
      readonly bundleCid: string;
      readonly previousCid: string;
      readonly revision: number;
    }
  | {
      readonly status: "unchanged";
      readonly uri: string;
      readonly bundleCid: string;
      readonly revision: number;
    }
  | {
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
      readonly revision: number;
    };

export interface OpenSessionReportCheckpoint {
  readonly bundleCid: string;
  readonly revision: number;
}

export interface OpenSessionReport {
  readonly sequence: number;
  readonly revision: number;
  readonly status: "open" | "finishing" | "finished" | "cancelled" | "closed";
  readonly inputCid: string;
  readonly lastSavedRevision: number | null;
  readonly dirty: boolean;
  readonly changedFromInput: boolean;
  readonly targetBaseCid?: string | null;
  readonly checkpoint?: OpenSessionReportCheckpoint;
  readonly outcome?: OpenSessionOutcome;
}

/** Ports implemented by a host adapter; the session never accesses a CLI or Store. */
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
    },
  ): Promise<string>;
  /** Confirm checkpoint retention (including identity checkpoints) before resolving. */
  checkpoint(
    bundleCid: string,
    options: OpenOperationOptions & { readonly revision: number },
  ): Promise<void>;
  /** Authoritative host result submission, not an ordinary output file write. */
  submit(bundleCid: string, options: OpenOperationOptions): Promise<void>;
  /** Optional typed session metadata reporting to the trusted host. */
  reportOpenSession?(
    report: OpenSessionReport,
    options?: OpenOperationOptions,
  ): Promise<void>;
  /** Optional target URI metadata for sessions opened from a Swarm path URI. */
  getOpenTarget?(
    options?: OpenOperationOptions,
  ): Promise<OpenTargetInfo | null>;
  /** Optional atomic CAS write-back to the session's bound target URI. */
  saveOpenTarget?(
    options: OpenOperationOptions & {
      readonly cid: string;
      readonly expectCid: string;
    },
  ): Promise<OpenTargetHostSaveResult>;
}
export interface OpenSnapshot<Model> {
  readonly model: Model;
  readonly revision: number;
}
export interface OpenSavedSnapshot {
  readonly bundleCid: string;
  readonly revision: number;
}
export type OpenSessionOutcome =
  | ({ readonly status: "finished" } & OpenSavedSnapshot)
  | { readonly status: "cancelled" | "closed" };
export interface OpenSaveOptions extends OpenOperationOptions {
  /** Only the original exact type CID is supported; migration is explicitly rejected. */
  readonly format?: string;
}
export interface OpenSession<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
> {
  readonly editor: OpenEditor;
  readonly format: OpenFormat;
  readonly bundle: OpenBundleReader;
  readonly target: OpenTargetInfo | null;
  readonly model: Model;
  readonly revision: number;
  readonly readOnly: boolean;
  readonly status: "open" | "finishing" | "finished" | "cancelled" | "closed";
  readonly closed: Promise<OpenSessionOutcome>;
  snapshot(): OpenSnapshot<Model>;
  invoke<Name extends keyof Actions & string>(
    name: Name,
    input: ActionInput<Actions[Name]>,
    signal?: AbortSignal,
  ): Promise<ActionOutput<Actions[Name]>>;
  subscribe(listener: (snapshot: OpenSnapshot<Model>) => void): () => void;
  save(options?: OpenSaveOptions): Promise<OpenSavedSnapshot>;
  saveTarget(options?: OpenTargetSaveOptions): Promise<OpenTargetSaveResult>;
  checkpoint(options?: OpenSaveOptions): Promise<OpenSavedSnapshot>;
  finish(options?: OpenSaveOptions): Promise<OpenSessionOutcome>;
  cancel(): Promise<OpenSessionOutcome>;
  close(): Promise<OpenSessionOutcome>;
}
export interface CreateOpenSessionOptions<App extends OpenAppDefinition> {
  readonly app: App;
  readonly bundleCid: string;
  readonly storage: OpenStorage;
  readonly readOnly?: boolean;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
}
export type SessionFor<App extends OpenAppDefinition> = OpenSession<
  AppModel<App>,
  { readonly [Name in AppActionName<App>]: AppAction<App, Name> }
>;

/** One queue linearizes all accepted actions, saves and checkpoints. */
export async function createOpenSession<App extends OpenAppDefinition>(
  options: CreateOpenSessionOptions<App>,
): Promise<SessionFor<App>> {
  options.signal?.throwIfAborted();
  const types = await supportedTypes(options.app);
  const source = await options.storage.open(options.bundleCid, {
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (source.cid !== options.bundleCid)
    throw new Error("Storage returned a different input Bundle CID");
  const actualType = (await encodeSchema(source.type)).cid.toString();
  if (actualType !== source.typeCid)
    throw new Error("Bundle exact type CID does not match its full definition");
  const selected = types.findIndex((type) => type.typeCid === actualType);
  if (selected < 0) throw new Error(`Unsupported exact type: ${actualType}`);
  const formats = options.app.editors.flatMap((editor) =>
    editor.formats.map((format) => ({ editor, format })),
  );
  const { editor, format } = formats[selected]!;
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
  let model = structuredClone(
    editor.model.parse(
      await format.load(bundle, {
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
  const targetUri = initialTarget?.uri ?? null;
  const targetWritable = initialTarget?.writable ?? false;
  let currentTargetBaseCid: string | null = initialTarget?.baseCid ?? null;
  const originalModel = structuredClone(model);
  let savedModel = structuredClone(model);
  let savedCid = bundle.cid;
  let lastSavedRevision: number | null = null;
  let revision = 0;
  let reportSequence = 0;
  let reportQueue: Promise<void> = Promise.resolve();
  let pendingReports = 0;
  const maxQueuedReports = 32;
  let status: OpenSession["status"] = "open";
  let queue: Promise<void> = Promise.resolve();
  let finishing: Promise<OpenSessionOutcome> | undefined;
  let ending: Promise<OpenSessionOutcome> | undefined;
  let outcome: OpenSessionOutcome | undefined;
  const lifetime = new AbortController();
  const listeners = new Set<(value: OpenSnapshot<unknown>) => void>();
  let resolveClosed!: (value: OpenSessionOutcome) => void;
  const closed = new Promise<OpenSessionOutcome>((resolve) => {
    resolveClosed = resolve;
  });
  function scheduleReport(extra?: {
    readonly checkpoint?: OpenSessionReportCheckpoint;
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
      lastSavedRevision,
      dirty: !isDeepStrictEqual(model, savedModel),
      changedFromInput: !isDeepStrictEqual(model, originalModel),
      targetBaseCid: currentTargetBaseCid,
      ...(extra?.checkpoint ? { checkpoint: extra.checkpoint } : {}),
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
    if (status !== "open") throw new Error(`Open session is ${status}`);
  }
  function snapshot(): OpenSnapshot<unknown> {
    return { model: structuredClone(model), revision };
  }
  function publish(): void {
    for (const listener of listeners) {
      // Observers cannot roll back a committed write or mutate another observer's snapshot.
      try {
        listener(snapshot());
      } catch {
        /* Observer errors do not affect actions. */
      }
    }
  }
  function complete(value: OpenSessionOutcome): OpenSessionOutcome {
    outcome = Object.freeze(value);
    status = value.status;
    options.signal?.removeEventListener("abort", abort);
    listeners.clear();
    void scheduleReport({ outcome });
    resolveClosed(outcome);
    return outcome;
  }
  async function saveSnapshot(
    request: OpenSaveOptions,
  ): Promise<OpenSavedSnapshot> {
    const signal = operationSignal(request.signal);
    signal.throwIfAborted();
    if (request.format !== undefined && request.format !== actualType)
      throw new Error(
        "Format migration is not supported; save uses the original exact type",
      );
    const value = structuredClone(editor.model.parse(structuredClone(model)));
    const savedRevision = revision;
    if (isDeepStrictEqual(value, originalModel))
      return { bundleCid: bundle.cid, revision: savedRevision };
    if (isDeepStrictEqual(value, savedModel))
      return { bundleCid: savedCid, revision: savedRevision };
    if (!format.save) throw new Error("Read-only format has no serializer");
    const patch = await format.save(structuredClone(value), { bundle, signal });
    signal.throwIfAborted();
    const files: Record<string, Uint8Array> = {};
    for (const [path, bytes] of Object.entries(patch)) {
      safePath(path);
      if (path === ".bundle.yaml" || path === bundle.manifest.type)
        throw new Error(
          "Format save must not replace Bundle metadata or type definition",
        );
      if (!(bytes instanceof Uint8Array))
        throw new Error("Format save must return byte file patches");
      Object.defineProperty(files, path, {
        value: new Uint8Array(bytes),
        enumerable: true,
      });
    }
    const bundleCid = await options.storage.save({
      baseCid: bundle.cid,
      files,
      signal,
    });
    signal.throwIfAborted();
    const derived = await options.storage.open(bundleCid, { signal });
    if (
      derived.cid !== bundleCid ||
      derived.typeCid !== actualType ||
      (await encodeSchema(derived.type)).cid.toString() !== actualType
    )
      throw new Error("Saved Bundle must retain the original exact type");
    const roundtrip = editor.model.parse(
      await format.load(derived, { signal }),
    );
    signal.throwIfAborted();
    if (!isDeepStrictEqual(roundtrip, value))
      throw new Error(
        "Original format cannot preserve the complete model; explicit migration is required",
      );
    savedModel = value;
    savedCid = bundleCid;
    lastSavedRevision = savedRevision;
    return { bundleCid, revision: savedRevision };
  }
  function end(status: "cancelled" | "closed"): Promise<OpenSessionOutcome> {
    if (outcome) return Promise.resolve(outcome);
    if (ending) return ending;
    lifetime.abort(new Error(`Open session ${status}`));
    // Stop acceptance synchronously, then drain callbacks already using isolated drafts.
    sessionStatus(status);
    ending = enqueue(async () => {
      const done = complete({ status });
      await drainReports();
      return done;
    });
    return ending;
  }
  function sessionStatus(value: OpenSession["status"]): void {
    status = value;
  }
  function abort(): void {
    lifetime.abort(options.signal?.reason);
    void end("cancelled");
  }
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  else void scheduleReport();
  const session: OpenSession = {
    editor,
    format,
    bundle,
    get target(): OpenTargetInfo | null {
      if (targetUri === null || currentTargetBaseCid === null) return null;
      return Object.freeze({
        uri: targetUri,
        writable: targetWritable,
        baseCid: currentTargetBaseCid,
      });
    },
    get model() {
      return structuredClone(model);
    },
    get revision() {
      return revision;
    },
    get status() {
      return status;
    },
    readOnly: Boolean(options.readOnly || !format.save),
    closed,
    snapshot,
    async invoke(name, input, signal) {
      assertOpen();
      if (!Object.hasOwn(editor.actions, name))
        throw new Error(`Unknown action: ${name}`);
      const action = editor.actions[name]!;
      if (session.readOnly && action.kind === "write")
        throw new Error("Read-only session prohibits write actions");
      const parsedInput = structuredClone(
        action.input.parse(structuredClone(input)),
      );
      const activeSignal = operationSignal(signal);
      activeSignal.throwIfAborted();
      return enqueue(async () => {
        activeSignal.throwIfAborted();
        const draft = structuredClone(
          editor.model.parse(structuredClone(model)),
        );
        const result = await action.execute(draft, parsedInput, activeSignal);
        const output = structuredClone(
          action.output.parse(structuredClone(result)),
        );
        activeSignal.throwIfAborted();
        if (action.kind === "write") {
          const next = structuredClone(editor.model.parse(draft));
          activeSignal.throwIfAborted();
          if (!isDeepStrictEqual(model, next)) {
            model = next;
            revision++;
            publish();
            void scheduleReport();
          }
        }
        return output;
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
      return enqueue(async () => {
        const saved = await saveSnapshot(request);
        void scheduleReport();
        return saved;
      });
    },
    async saveTarget(request = {}) {
      assertOpen();
      if (session.readOnly) {
        throw new Error("Read-only session prohibits saving to target");
      }
      if (targetUri === null || currentTargetBaseCid === null) {
        throw new Error("Open session has no target URI");
      }
      if (!targetWritable) {
        throw new Error(`Open target "${targetUri}" is not writable`);
      }
      if (!options.storage.saveOpenTarget) {
        throw new Error("Open storage does not support saving to target");
      }
      return enqueue(async () => {
        assertOpen();
        const saved = await saveSnapshot(request);
        const localCid = saved.bundleCid;
        const effectiveExpectCid = request.expectCid ?? currentTargetBaseCid!;
        if (
          localCid === effectiveExpectCid &&
          request.expectCid === undefined
        ) {
          return {
            status: "unchanged",
            uri: targetUri,
            bundleCid: localCid,
            revision: saved.revision,
          };
        }
        const signal = operationSignal(request.signal);
        signal.throwIfAborted();
        const result = await options.storage.saveOpenTarget!({
          cid: localCid,
          expectCid: effectiveExpectCid,
          signal,
        });
        if (result.status === "saved") {
          currentTargetBaseCid = localCid;
          savedModel = structuredClone(model);
          savedCid = localCid;
          lastSavedRevision = saved.revision;
          publish();
          void scheduleReport();
          return {
            status: "saved",
            uri: targetUri,
            bundleCid: localCid,
            previousCid: effectiveExpectCid,
            revision: saved.revision,
          };
        }
        return {
          status: "conflict",
          uri: targetUri,
          baseCid: result.baseCid,
          localCid: result.localCid,
          remoteCid: result.remoteCid,
          revision: saved.revision,
        };
      });
    },
    async checkpoint(request = {}) {
      assertOpen();
      return enqueue(async () => {
        const saved = await saveSnapshot(request);
        const signal = operationSignal(request.signal);
        await options.storage.checkpoint(saved.bundleCid, {
          revision: saved.revision,
          signal,
        });
        signal.throwIfAborted();
        void scheduleReport({ checkpoint: saved });
        return saved;
      });
    },
    finish(request = {}) {
      if (outcome)
        return outcome.status === "finished"
          ? Promise.resolve(outcome)
          : Promise.reject(new Error(`Open session is ${outcome.status}`));
      if (finishing) return finishing;
      if (status !== "open" && status !== "finishing")
        return Promise.reject(new Error(`Open session is ${status}`));
      status = "finishing";
      void scheduleReport();
      finishing = enqueue(async () => {
        const saved = await saveSnapshot(request);
        const signal = operationSignal(request.signal);
        signal.throwIfAborted();
        await options.storage.submit(saved.bundleCid, { signal });
        signal.throwIfAborted();
        const done = complete({ status: "finished", ...saved });
        await drainReports();
        return done;
      }).catch((error: unknown) => {
        finishing = undefined;
        if (lifetime.signal.aborted) void end("cancelled");
        else {
          status = "open";
          void scheduleReport();
        }
        throw error;
      });
      return finishing;
    },
    cancel: () => end("cancelled"),
    close: () => end("closed"),
  };
  return session as SessionFor<App>;
}
