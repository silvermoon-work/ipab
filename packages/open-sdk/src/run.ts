import {
  getAppContext,
  IpabAbiError,
  requireOpenExtension,
  type IpabAppContext,
  type IpabChannel,
  type JsonRpcMessage,
} from "@ipab/app-sdk";
import {
  createIpabChannelTransport,
  IPAB_MCP_CHANNEL_NAME,
} from "@ipab/mcp-apps-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CID } from "multiformats/cid";
import {
  supportedTypes,
  type EditorDefinition,
  type ViewerDefinition,
} from "./declarations.js";
import { createHostStorage } from "./host.js";
import {
  createAppAssetReader,
  createEditorMcpServer,
  createViewerMcpServer,
  type OpenEmbeddedViewsConfig,
  type OpenEmbeddedViewsOptions,
} from "./mcp-apps/index.js";
import {
  createOpenSession,
  type OpenSession,
  type OpenSessionOutcome,
  type OpenStorage,
  type ViewerSessionOutcome,
} from "./session.js";

const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

export type { OpenEmbeddedViewsConfig, OpenEmbeddedViewsOptions };

export interface RunViewerOptions<Model = unknown> {
  readonly viewer: ViewerDefinition<Model>;
  /** The sole business input. Omit to parse process.argv instead. */
  readonly bundleCid?: string;
  readonly argv?: readonly string[];
  /** Optional Layer 0 context; defaults to globalThis.ipab via getAppContext(). */
  readonly context?: IpabAppContext;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Optional embedded-view registry/config; registers ipab_embedded_view_load automatically. */
  readonly embeddedViews?: OpenEmbeddedViewsConfig;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
}

export interface RunEditorOptions<Model = unknown> {
  readonly editor: EditorDefinition<Model>;
  /** The sole business input. Omit to parse process.argv instead. */
  readonly bundleCid?: string;
  readonly argv?: readonly string[];
  /** Optional Layer 0 context; defaults to globalThis.ipab via getAppContext(). */
  readonly context?: IpabAppContext;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Optional embedded-view registry/config; registers ipab_embedded_view_load automatically. */
  readonly embeddedViews?: OpenEmbeddedViewsConfig;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
}

export function parseOpenInput(argv: readonly string[]): {
  bundleCid: string;
  openBrowser: boolean;
} {
  const business = argv.filter((argument) => argument !== "--no-open");
  if (business.length !== 1) {
    throw new Error(
      "Expected exactly one content Bundle CID, optionally --no-open",
    );
  }
  const bundleCid = business[0]!;
  if (bundleCid.length === 0 || bundleCid.length > 256) {
    throw new Error("Expected a valid content Bundle CID");
  }
  CID.parse(bundleCid);
  return { bundleCid, openBrowser: !argv.includes("--no-open") };
}

function isJsonRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function isJsonRpcRequest(message: JsonRpcMessage): boolean {
  return (
    message["jsonrpc"] === "2.0" &&
    typeof message["method"] === "string" &&
    message["method"].length > 0 &&
    isJsonRpcId(message["id"])
  );
}

function isJsonRpcResponse(message: JsonRpcMessage): boolean {
  return (
    message["jsonrpc"] === "2.0" &&
    typeof message["method"] !== "string" &&
    isJsonRpcId(message["id"]) &&
    ("result" in message || "error" in message)
  );
}

interface DrainingChannel {
  readonly channel: IpabChannel;
  drain(options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  setCloseReason(reason: string): void;
  dispose(): void;
}

/**
 * Wraps an IpabChannel to track in-flight JSON-RPC requests and pending sends,
 * ensuring terminal tool responses (such as close/session_suspend) are flushed
 * before the channel closes.
 */
function createDrainingChannel(rawChannel: IpabChannel): DrainingChannel {
  const inFlightIds = new Set<string | number>();
  const pendingSends = new Set<Promise<void>>();
  const drainWaiters = new Set<() => void>();
  let draining = false;
  let closeReason: string | undefined;

  function isDrained(): boolean {
    return (
      rawChannel.closed || (inFlightIds.size === 0 && pendingSends.size === 0)
    );
  }

  function notifyIfDrained(): void {
    if (!isDrained()) return;
    for (const resolve of [...drainWaiters]) {
      drainWaiters.delete(resolve);
      resolve();
    }
  }

  const unsubRawClose = rawChannel.onClose(() => {
    inFlightIds.clear();
    notifyIfDrained();
  });

  const wrapped: IpabChannel = {
    ...(rawChannel.sessionId !== undefined
      ? { sessionId: rawChannel.sessionId }
      : {}),
    get channelId() {
      return rawChannel.channelId;
    },
    get name() {
      return rawChannel.name;
    },
    get closed() {
      return rawChannel.closed;
    },
    send(message: JsonRpcMessage): Promise<void> {
      const task = rawChannel.send(message);
      const tracked = task.then(
        () => {},
        () => {},
      );
      pendingSends.add(tracked);
      void tracked.finally(() => {
        pendingSends.delete(tracked);
        if (isJsonRpcResponse(message)) {
          inFlightIds.delete(message["id"] as string | number);
        }
        notifyIfDrained();
      });
      return task;
    },
    onMessage(listener: (message: JsonRpcMessage) => void): () => void {
      return rawChannel.onMessage((message) => {
        if (isJsonRpcRequest(message)) {
          if (draining) {
            return;
          }
          const id = message["id"] as string | number;
          inFlightIds.add(id);
          try {
            listener(message);
          } catch (error) {
            inFlightIds.delete(id);
            notifyIfDrained();
            throw error;
          }
          return;
        }
        listener(message);
      });
    },
    onClose(listener: (reason?: string) => void): () => void {
      return rawChannel.onClose(listener);
    },
    close(reason?: string): Promise<void> {
      return rawChannel.close(reason ?? closeReason);
    },
  };

  return {
    channel: wrapped,
    drain(options = {}): Promise<void> {
      draining = true;
      if (isDrained() || options.signal?.aborted) {
        return Promise.resolve();
      }
      const timeoutMs = options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
      return new Promise<void>((resolve) => {
        const done = () => {
          drainWaiters.delete(done);
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        timer.unref();
        drainWaiters.add(done);
        options.signal?.addEventListener("abort", done, { once: true });
      });
    },
    setCloseReason(reason: string) {
      closeReason = reason;
    },
    dispose() {
      unsubRawClose();
      inFlightIds.clear();
      notifyIfDrained();
    },
  };
}

function createReadOnlyViewerStorage(storage: OpenStorage): OpenStorage {
  return {
    open: (cid, options) => storage.open(cid, options),
    save: () => Promise.reject(new Error("Read-only viewer prohibits saving")),
    submit: (cid, options) => storage.submit(cid, options),
    ...(storage.reportOpenSession
      ? {
          reportOpenSession: (report, options) =>
            storage.reportOpenSession!(report, options),
        }
      : {}),
  };
}

async function runOpenLifecycle<Model>(options: {
  readonly definition: EditorDefinition<Model>;
  readonly mode: "viewer" | "editor";
  readonly bundleCid?: string;
  readonly argv?: readonly string[];
  readonly context?: IpabAppContext;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly embeddedViews?: OpenEmbeddedViewsConfig;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
}): Promise<OpenSessionOutcome> {
  if (options.bundleCid !== undefined && options.argv !== undefined) {
    throw new Error("Provide bundleCid or argv, not both");
  }
  const input = parseOpenInput(
    options.bundleCid === undefined
      ? (options.argv ?? process.argv.slice(2))
      : [options.bundleCid],
  );
  options.signal?.throwIfAborted();

  const rawContext = options.context ?? getAppContext({ minAbiVersion: 1 });
  const hostContext = requireOpenExtension(rawContext);
  if (hostContext.abiVersion < 1) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      `IPAB ABI version ${String(hostContext.abiVersion)} is below required minimum version 1 for Open apps.`,
    );
  }
  if (!hostContext.capabilities.has("channels")) {
    throw new IpabAbiError(
      "CHANNEL_UNSUPPORTED",
      'IPAB runtime does not support the "channels" capability required for Open apps.',
    );
  }

  const types = await supportedTypes(options.definition);
  await hostContext.beginOpenSession(input.bundleCid, {
    supportedTypes: types.map((type) => type.typeCid),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  let session: OpenSession<Model> | undefined;
  let server: McpServer | undefined;
  let channel: IpabChannel | undefined;
  let draining: DrainingChannel | undefined;
  let interruption: Promise<void> | undefined;
  const interruptController = new AbortController();
  const diagnostic = options.onDiagnostic ?? console.error;

  const interrupt = () => {
    // Even a signal during post-submit reply draining must revoke host success.
    const activeInterruption = (interruption ??=
      hostContext.cancelOpenSession());
    interruptController.abort();
    void activeInterruption.catch((error: unknown) => {
      diagnostic(
        error instanceof Error ? error.message : "Host cancellation failed",
      );
    });
    void session?.abort().catch((error: unknown) => {
      diagnostic(error instanceof Error ? error.message : "Open abort failed");
    });
  };

  try {
    const rawStorage = createHostStorage(hostContext);
    const storage =
      options.mode === "viewer"
        ? createReadOnlyViewerStorage(rawStorage)
        : rawStorage;
    channel = await hostContext.openChannel(IPAB_MCP_CHANNEL_NAME, {
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    session = await createOpenSession({
      editor: options.definition,
      bundleCid: input.bundleCid,
      storage,
      ...(channel.sessionId !== undefined
        ? { sessionId: channel.sessionId }
        : {}),
      ...(options.mode === "viewer" ? { readOnly: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      onDiagnostic: diagnostic,
    });
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    options.signal?.addEventListener("abort", interrupt, { once: true });

    const readAppAsset = createAppAssetReader(hostContext);
    const embeddedViews: OpenEmbeddedViewsOptions | undefined =
      options.embeddedViews !== undefined
        ? "registry" in options.embeddedViews
          ? {
              ...options.embeddedViews,
              context: options.embeddedViews.context ?? hostContext,
            }
          : { registry: options.embeddedViews, context: hostContext }
        : undefined;
    const serverOptions = {
      readAppAsset,
      ...(embeddedViews !== undefined ? { embeddedViews } : {}),
    };
    server =
      options.mode === "viewer"
        ? createViewerMcpServer(options.definition, session, serverOptions)
        : createEditorMcpServer(options.definition, session, serverOptions);
    draining = createDrainingChannel(channel);
    const transport = createIpabChannelTransport(draining.channel);

    if (options.signal?.aborted) {
      throw new IpabAbiError(
        "OPERATION_ABORTED",
        "Editor startup was aborted before MCP transport connect.",
        { cause: options.signal.reason },
      );
    }

    let onConnectAbort: (() => void) | undefined;
    try {
      const connectPromise = server.connect(transport);
      if (options.signal) {
        const abortPromise = new Promise<never>((_, reject) => {
          onConnectAbort = () => {
            reject(
              new IpabAbiError(
                "OPERATION_ABORTED",
                "Editor startup was aborted while connecting MCP transport.",
                { cause: options.signal!.reason },
              ),
            );
          };
          options.signal!.addEventListener("abort", onConnectAbort, {
            once: true,
          });
        });
        await Promise.race([connectPromise, abortPromise]);
      } else {
        await connectPromise;
      }
    } finally {
      if (options.signal && onConnectAbort) {
        options.signal.removeEventListener("abort", onConnectAbort);
      }
    }

    const active = session;
    const activeServer = server;
    const activeChannel = channel;
    const activeDraining = draining;

    // Unexpected channel disconnect is an abort, never an implicit close/submit.
    const unsubChannelClose = activeChannel.onClose(() => {
      void active.abort().catch((error: unknown) => {
        diagnostic(
          error instanceof Error ? error.message : "Open abort failed",
        );
      });
    });
    if (activeChannel.closed) {
      void active.abort().catch((error: unknown) => {
        diagnostic(
          error instanceof Error ? error.message : "Open abort failed",
        );
      });
    }

    try {
      const outcome = await active.closed;
      try {
        if (outcome.status !== "closed") {
          await (interruption ?? hostContext.cancelOpenSession());
        }
      } finally {
        unsubChannelClose();
        await activeDraining.drain({ signal: interruptController.signal });
        activeDraining.setCloseReason(outcome.status);
        try {
          await activeServer.close();
          if (!activeChannel.closed) {
            await activeChannel.close(outcome.status);
          }
        } finally {
          activeDraining.dispose();
        }
      }
      if (interruption) {
        await interruption;
        return { status: "aborted" };
      }
      return outcome;
    } catch (error) {
      await hostContext.cancelOpenSession();
      throw error;
    } finally {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
      options.signal?.removeEventListener("abort", interrupt);
    }
  } catch (error) {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    options.signal?.removeEventListener("abort", interrupt);
    draining?.dispose();
    const cleanup = await Promise.allSettled([
      session?.abort(),
      server?.close(),
      channel && !channel.closed ? channel.close("startup-failed") : undefined,
      hostContext.cancelOpenSession(),
    ]);
    const failures = cleanup
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason as unknown);
    if (failures.length) {
      throw new AggregateError(
        [error, ...failures],
        "Open startup and cleanup failed",
        { cause: error },
      );
    }
    throw error;
  }
}

/** Standard read-only Viewer lifecycle over the zero-port ipab.mcp channel. */
export async function runViewer<Model>(
  options: RunViewerOptions<Model>,
): Promise<ViewerSessionOutcome> {
  const outcome = await runOpenLifecycle({
    definition: options.viewer,
    mode: "viewer",
    ...(options.bundleCid !== undefined
      ? { bundleCid: options.bundleCid }
      : {}),
    ...(options.argv !== undefined ? { argv: options.argv } : {}),
    ...(options.context !== undefined ? { context: options.context } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    ...(options.embeddedViews !== undefined
      ? { embeddedViews: options.embeddedViews }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.onDiagnostic !== undefined
      ? { onDiagnostic: options.onDiagnostic }
      : {}),
  });
  if (outcome.status === "closed") {
    return { status: "closed", bundleCid: outcome.bundleCid };
  }
  return { status: "aborted" };
}

/** Standard explicit-result Editor lifecycle over the zero-port ipab.mcp channel. */
export async function runEditor<Model>(
  options: RunEditorOptions<Model>,
): Promise<OpenSessionOutcome> {
  return runOpenLifecycle({
    definition: options.editor,
    mode: "editor",
    ...(options.bundleCid !== undefined
      ? { bundleCid: options.bundleCid }
      : {}),
    ...(options.argv !== undefined ? { argv: options.argv } : {}),
    ...(options.context !== undefined ? { context: options.context } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    ...(options.embeddedViews !== undefined
      ? { embeddedViews: options.embeddedViews }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.onDiagnostic !== undefined
      ? { onDiagnostic: options.onDiagnostic }
      : {}),
  });
}
