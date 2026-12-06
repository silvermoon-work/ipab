export * from "./declarations.js";
export * from "./session.js";
export * from "./host.js";
export * from "./run.js";

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { parseOpenDescriptor, type OpenDescriptor } from "@ipab/bundle/open";
import {
  runWebApp,
  type RunWebAppOptions,
  type WebAppContext,
} from "@ipab/web-app-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface OpenAppOptions {
  context: WebAppContext;
  bundleCid: string;
  web?: Pick<
    RunWebAppOptions,
    | "frontendRoot"
    | "handlers"
    | "readResource"
    | "renderFrontend"
    | "openBrowser"
    | "disconnectGraceMs"
  >;
  /** Fresh, identically configured official MCP server for each stateless request. */
  mcp?: () => McpServer;
  signal?: AbortSignal;
  onDescriptor?: (descriptor: OpenDescriptor) => void;
  onDiagnostic?: (message: string) => void;
  /** Unexpected service failure, distinct from an explicit close or signal. */
  onFailure?: (error: Error) => void;
}

export interface OpenApp {
  readonly descriptor: OpenDescriptor;
  readonly closed: Promise<void>;
  close(this: void, options?: { drain?: boolean }): Promise<void>;
}

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > 1024 * 1024) throw new Error("MCP request exceeds 1 MiB");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

/** Opt-in stdout discovery. Ordinary IPAB App stdio and CLI flags are untouched. */
export async function startOpenApp(options: OpenAppOptions): Promise<OpenApp> {
  if (!options.web && !options.mcp)
    throw new Error("Open requires at least one interface");
  parseOpenDescriptor({
    version: 1,
    appCid: options.context.appCid,
    bundleCid: options.bundleCid,
    interfaces: { web: { url: "http://127.0.0.1/" } },
  });
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const graceful = new AbortController();
  let draining = false;
  const diagnostic = options.onDiagnostic ?? console.error;
  const active = new Set<McpServer>();
  const requests = new Set<Promise<void>>();
  let host = "";
  let mcpUrl: string | undefined;
  let webUrl: string | undefined;
  let webTask: Promise<void> | undefined;
  let httpListening: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const http = options.mcp
    ? createServer((request, response) => {
        const task = serve(request, response).catch(() => {
          diagnostic("MCP request cleanup failed");
          interrupted(new Error("MCP request cleanup failed"));
        });
        requests.add(task);
        void task.finally(() => requests.delete(task));
      })
    : undefined;

  async function serve(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (
      controller.signal.aborted ||
      draining ||
      request.headers.host !== host ||
      (request.headers.origin && request.headers.origin !== `http://${host}`)
    ) {
      response.writeHead(403).end();
      return;
    }
    if (request.url !== "/mcp") {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    if (active.size >= 32) {
      response.writeHead(503).end();
      return;
    }
    if (Number(request.headers["content-length"]) > 1024 * 1024) {
      response.writeHead(413).end();
      return;
    }
    let mcp: McpServer | undefined;
    try {
      mcp = options.mcp!();
      active.add(mcp);
      const transport = new StreamableHTTPServerTransport({
        // An omitted sessionIdGenerator selects official stateless mode.
      });
      const disconnected = () => {
        void mcp!.close().catch(interrupted);
      };
      response.once("close", disconnected);
      // The official transport may return before an asynchronous tool has replied.
      const responseClosed = new Promise<void>((resolve) => {
        response.once("close", resolve);
      });
      try {
        await mcp.connect(transport);
        const parsed = await body(request);
        controller.signal.throwIfAborted();
        await transport.handleRequest(request, response, parsed);
        await responseClosed;
      } finally {
        response.removeListener("close", disconnected);
      }
    } catch {
      if (!response.headersSent) response.writeHead(400).end();
      else response.destroy();
    } finally {
      if (mcp) {
        await mcp.close();
        active.delete(mcp);
      }
    }
  }

  function close(closeOptions: { drain?: boolean } = {}): Promise<void> {
    closing ??= (async () => {
      draining = true;
      if (closeOptions.drain) {
        graceful.abort();
        await Promise.all([...requests, webTask]);
      }
      controller.abort();
      process.removeListener("SIGINT", interrupted);
      process.removeListener("SIGTERM", interrupted);
      options.signal?.removeEventListener("abort", interrupted);
      await httpListening?.catch(() => {});
      const httpClosed = http
        ? new Promise<void>((resolve, reject) => {
            http.close((error) => {
              if (
                error &&
                (!("code" in error) || error.code !== "ERR_SERVER_NOT_RUNNING")
              )
                reject(error);
              else resolve();
            });
            http.closeAllConnections();
          })
        : Promise.resolve();
      try {
        await Promise.all([
          httpClosed,
          webTask,
          ...[...active].map((mcp) => mcp.close()),
        ]);
        await Promise.all(requests);
      } finally {
        resolveClosed();
      }
    })();
    return closing;
  }
  function interrupted(reason?: unknown): void {
    if (reason instanceof Error) options.onFailure?.(reason);
    controller.abort();
    // A signal must interrupt even a graceful drain waiting on a client reply.
    http?.closeAllConnections();
    for (const mcp of active)
      void mcp.close().catch(() => {
        diagnostic("MCP cancellation failed");
      });
    void close().catch(() => {
      diagnostic("Open service shutdown failed");
    });
  }
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  options.signal?.addEventListener("abort", interrupted, { once: true });
  try {
    if (http) {
      http.requestTimeout = 30_000;
      http.headersTimeout = 10_000;
      httpListening = new Promise<void>((resolve, reject) => {
        http.once("error", reject);
        http.listen(0, "127.0.0.1", resolve);
      });
      await httpListening;
      const address = http.address();
      if (!address || typeof address === "string")
        throw new Error("Missing MCP listener address");
      host = `127.0.0.1:${address.port}`;
      mcpUrl = `http://${host}/mcp`;
    }
    controller.signal.throwIfAborted();
    const web = options.web;
    if (web) {
      await new Promise<void>((resolve, reject) => {
        webTask = runWebApp({
          ...web,
          context: options.context,
          signal: controller.signal,
          gracefulSignal: graceful.signal,
          handleSignals: false,
          closeOnLastDisconnect: false,
          onDiagnostic: diagnostic,
          onListening(url) {
            webUrl = url;
            resolve();
          },
        }).catch((error: unknown) => {
          reject(
            error instanceof Error ? error : new Error("Web interface failed"),
          );
          if (!controller.signal.aborted) {
            interrupted(
              error instanceof Error
                ? error
                : new Error("Web interface failed"),
            );
          }
        });
      });
    }
    controller.signal.throwIfAborted();
    const descriptor = parseOpenDescriptor({
      version: 1,
      appCid: options.context.appCid,
      bundleCid: options.bundleCid,
      interfaces: {
        ...(mcpUrl
          ? { mcp: { transport: "streamable-http", url: mcpUrl } }
          : {}),
        ...(webUrl ? { web: { url: webUrl } } : {}),
      },
    });
    (
      options.onDescriptor ??
      ((value) => {
        process.stdout.write(`${JSON.stringify(value)}\n`);
      })
    )(descriptor);
    return { descriptor, closed, close };
  } catch (error) {
    await close();
    throw error;
  }
}
