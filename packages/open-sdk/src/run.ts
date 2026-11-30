import { parseOpenDescriptor, type OpenDescriptor } from "@ipab/bundle/open";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { supportedTypes, type OpenAppDefinition } from "./declarations.js";
import { createOpenSession, type SessionFor } from "./session.js";
import { createHostStorage, type OpenHostContext } from "./host.js";
import { startOpenApp, type OpenApp, type OpenAppOptions } from "./index.js";

export interface RunOpenAppOptions<
  App extends OpenAppDefinition = OpenAppDefinition,
> {
  app: App;
  context: OpenHostContext;
  /** The only business input. Omit to parse argv instead. */
  bundleCid?: string;
  argv?: readonly string[];
  /** Defaults to the selected Editor; false explicitly disables this interface. */
  web?:
    false | ((session: SessionFor<App>) => NonNullable<OpenAppOptions["web"]>);
  mcp?: false | ((session: SessionFor<App>) => McpServer);
  signal?: AbortSignal;
  onDescriptor?: (descriptor: OpenDescriptor) => void;
  onDiagnostic?: (message: string) => void;
}

export function parseOpenInput(argv: readonly string[]): {
  bundleCid: string;
  openBrowser: boolean;
} {
  const business = argv.filter((argument) => argument !== "--no-open");
  if (business.length !== 1)
    throw new Error(
      "Expected exactly one content Bundle CID, optionally --no-open",
    );
  const bundleCid = business[0]!;
  // Reuse the protocol's CID validator, without resolving names or paths.
  parseOpenDescriptor({
    version: 1,
    appCid: bundleCid,
    bundleCid,
    interfaces: { web: { url: "http://127.0.0.1/" } },
  });
  return { bundleCid, openBrowser: !argv.includes("--no-open") };
}

/** Standard explicit-result lifecycle on top of the compatible endpoint-only layer. */
export async function runOpenApp<App extends OpenAppDefinition>(
  options: RunOpenAppOptions<App>,
) {
  if (options.bundleCid !== undefined && options.argv !== undefined)
    throw new Error("Provide bundleCid or argv, not both");
  const input = parseOpenInput(
    options.bundleCid === undefined
      ? (options.argv ?? process.argv.slice(2))
      : [options.bundleCid],
  );
  options.signal?.throwIfAborted();
  const types = await supportedTypes(options.app);
  await options.context.beginOpenSession(input.bundleCid, {
    supportedTypes: types.map((type) => type.typeCid),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  let service: OpenApp | undefined;
  let session: SessionFor<App> | undefined;
  let interruption: Promise<void> | undefined;
  const interrupt = () => {
    // Even a signal during post-submit reply draining must revoke host success.
    interruption ??= options.context.cancelOpenSession();
    void interruption.catch((error: unknown) => {
      diagnostic(
        error instanceof Error ? error.message : "Host cancellation failed",
      );
    });
    void session?.cancel().catch((error) => {
      diagnostic(
        error instanceof Error ? error.message : "Open cancellation failed",
      );
    });
  };
  const diagnostic = options.onDiagnostic ?? console.error;
  try {
    session = await createOpenSession({
      app: options.app,
      bundleCid: input.bundleCid,
      storage: createHostStorage(options.context),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    options.signal?.addEventListener("abort", interrupt, { once: true });
    const webFactory =
      options.web === false ? undefined : (options.web ?? session.editor.web);
    const mcpFactory =
      options.mcp === false ? undefined : (options.mcp ?? session.editor.mcp);
    const web = webFactory?.(session);
    service = await startOpenApp({
      context: options.context,
      bundleCid: input.bundleCid,
      ...(web
        ? {
            web: {
              ...web,
              ...(!input.openBrowser ? { openBrowser: false } : {}),
            },
          }
        : {}),
      ...(mcpFactory ? { mcp: () => mcpFactory(session!) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onDescriptor ? { onDescriptor: options.onDescriptor } : {}),
      onDiagnostic: diagnostic,
      onFailure: interrupt,
    });
    const active = session;
    const endpoints = service;
    // Unexpected service termination is Close, never implicit Finish.
    void endpoints.closed
      .then(() => active.close())
      .catch((error) => {
        diagnostic(
          error instanceof Error ? error.message : "Open close failed",
        );
      });
    let settled = false;
    const closed = (async () => {
      const outcome = await active.closed;
      try {
        try {
          if (outcome.status !== "finished")
            await (interruption ?? options.context.cancelOpenSession());
        } finally {
          await endpoints.close({ drain: true });
        }
        if (interruption) {
          await interruption;
          return { status: "cancelled" as const };
        }
        return outcome;
      } catch (error) {
        await options.context.cancelOpenSession();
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
      descriptor: endpoints.descriptor,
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
    const cleanup = await Promise.allSettled([
      session?.close(),
      service?.close(),
      options.context.cancelOpenSession(),
    ]);
    const failures = cleanup
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason as unknown);
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        "Open startup and cleanup failed",
        { cause: error },
      );
    throw error;
  }
}
