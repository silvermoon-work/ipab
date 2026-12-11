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
import { supportedTypes, type OpenAppDefinition } from "./declarations.js";
import { createHostStorage } from "./host.js";
import { createOpenSession, type SessionFor } from "./session.js";

const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

export interface RunOpenAppOptions<
  App extends OpenAppDefinition = OpenAppDefinition,
> {
  app: App;
  /** Optional Layer 0 context; defaults to globalThis.ipab via getAppContext(). */
  context?: IpabAppContext;
  /** The only business input. Omit to parse argv instead. */
  bundleCid?: string;
  argv?: readonly string[];
  /** Defaults to the selected Editor's MCP server factory. */
  mcp?: (session: SessionFor<App>) => McpServer;
  metadata?: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
  onDiagnostic?: (message: string) => void;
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
 * ensuring terminal tool responses (such as finish/cancel) are flushed before
 * the channel closes.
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

/** Standard explicit-result Open lifecycle over the zero-port ipab.mcp channel. */
export async function runOpenApp<App extends OpenAppDefinition>(
  options: RunOpenAppOptions<App>,
) {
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

  const types = await supportedTypes(options.app);
  await hostContext.beginOpenSession(input.bundleCid, {
    supportedTypes: types.map((type) => type.typeCid),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  let session: SessionFor<App> | undefined;
  let server: McpServer | undefined;
  let channel: IpabChannel | undefined;
  let draining: DrainingChannel | undefined;
  let interruption: Promise<void> | undefined;
  const interruptController = new AbortController();
  const diagnostic = options.onDiagnostic ?? console.error;

  const interrupt = () => {
    // Even a signal during post-submit reply draining must revoke host success.
    interruption ??= hostContext.cancelOpenSession();
    interruptController.abort();
    void interruption.catch((error: unknown) => {
      diagnostic(
        error instanceof Error ? error.message : "Host cancellation failed",
      );
    });
    void session?.cancel().catch((error: unknown) => {
      diagnostic(
        error instanceof Error ? error.message : "Open cancellation failed",
      );
    });
  };

  try {
    session = await createOpenSession({
      app: options.app,
      bundleCid: input.bundleCid,
      storage: createHostStorage(hostContext),
      ...(options.signal ? { signal: options.signal } : {}),
      onDiagnostic: diagnostic,
    });
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    options.signal?.addEventListener("abort", interrupt, { once: true });

    const mcpFactory = options.mcp ?? session.editor.mcp;
    if (!mcpFactory) {
      throw new Error("Open requires an MCP server factory");
    }

    server = mcpFactory(session);
    channel = await hostContext.openChannel(IPAB_MCP_CHANNEL_NAME, {
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    draining = createDrainingChannel(channel);
    const transport = createIpabChannelTransport(draining.channel);

    if (options.signal?.aborted) {
      throw new IpabAbiError(
        "OPERATION_ABORTED",
        "Open app startup was aborted before MCP transport connect.",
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
                "Open app startup was aborted while connecting MCP transport.",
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

    // Unexpected channel close is Close, never implicit Finish.
    const unsubChannelClose = activeChannel.onClose(() => {
      void active.close().catch((error: unknown) => {
        diagnostic(
          error instanceof Error ? error.message : "Open close failed",
        );
      });
    });
    if (activeChannel.closed) {
      void active.close().catch((error: unknown) => {
        diagnostic(
          error instanceof Error ? error.message : "Open close failed",
        );
      });
    }

    let settled = false;
    const closed = (async () => {
      const outcome = await active.closed;
      try {
        try {
          if (outcome.status !== "finished") {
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
          return { status: "cancelled" as const };
        }
        return outcome;
      } catch (error) {
        await hostContext.cancelOpenSession();
        throw error;
      } finally {
        settled = true;
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
        options.signal?.removeEventListener("abort", interrupt);
      }
    })();

    return {
      session: active,
      channel: activeChannel,
      closed,
      async close() {
        await active.close();
        return closed;
      },
      async cancel() {
        if (!settled) interrupt();
        await active.cancel();
        return closed;
      },
      finish: () => active.finish(),
    };
  } catch (error) {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    options.signal?.removeEventListener("abort", interrupt);
    draining?.dispose();
    const cleanup = await Promise.allSettled([
      session?.close(),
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
