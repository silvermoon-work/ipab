import { mkdir, unlink } from "node:fs/promises";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import path from "node:path";
import {
  ensureL1SocketDirectory,
  L1IpcClient,
  L1IpcError,
  MAX_IPC_BODY_BYTES,
  type HostApi,
  type L1HostStatusResponse,
  type L1IpcCallOptions,
  type OpenEventsClientOptions,
} from "@ipab/host-client";
import { dispatchHostApiRequest } from "./l1-ipc-routes.js";
import type { LocalContentApi } from "./l1-private-content.js";
import { TemporaryRoots } from "./temporary-roots.js";
import {
  ActiveStreamRegistry,
  isEarlyClosingSocket,
  readBoundedJsonBody,
  sendHostError,
  sendJson,
} from "./l1-ipc-stream.js";

export {
  L1IpcClient,
  L1IpcError,
  MAX_IPC_BODY_BYTES,
  type L1HostStatusResponse,
  type L1IpcCallOptions,
  type OpenEventsClientOptions,
};

export type L1IpcRouteHandler = (
  method: string,
  routePath: string,
  body: Record<string, unknown>,
) => Promise<unknown>;

export type L1IpcServerOptions =
  | {
      readonly endpoint: string;
      readonly hostApi: HostApi;
      readonly localContent?: LocalContentApi;
      readonly temporaryRootStateDir?: string;
      readonly handler?: never;
      readonly verifyDirectory?: boolean;
      readonly shutdownDrainTimeoutMs?: number;
    }
  | {
      readonly endpoint: string;
      readonly handler: L1IpcRouteHandler;
      readonly hostApi?: never;
      readonly localContent?: never;
      readonly verifyDirectory?: boolean;
      readonly shutdownDrainTimeoutMs?: number;
    };

/**
 * Local-only HTTP/1.1 IPC server bound strictly to UDS or Windows Named Pipe.
 * Zero TCP, zero Bearer Token, zero Web host.
 */
export class L1IpcServer {
  readonly endpoint: string;
  private readonly hostApi: HostApi | undefined;
  private readonly localContent: LocalContentApi | undefined;
  private readonly temporaryRoots: TemporaryRoots | undefined;
  private readonly privateTemporaryRoots: TemporaryRoots | undefined;
  private readonly handler: L1IpcRouteHandler | undefined;
  private readonly verifyDirectory: boolean;
  private readonly shutdownDrainTimeoutMs: number;
  private readonly registry = new ActiveStreamRegistry();
  private readonly sockets = new Set<Socket>();
  private shutdownAbort = new AbortController();
  private stopping = false;
  private server: Server | null = null;

  constructor(options: L1IpcServerOptions) {
    this.endpoint = options.endpoint;
    this.hostApi = options.hostApi;
    this.localContent = options.localContent;
    this.temporaryRoots =
      options.hostApi && options.temporaryRootStateDir
        ? new TemporaryRoots(
            options.hostApi.content,
            options.temporaryRootStateDir,
          )
        : undefined;
    this.privateTemporaryRoots =
      options.localContent && options.temporaryRootStateDir
        ? new TemporaryRoots(
            options.localContent.private,
            options.temporaryRootStateDir,
            "private",
          )
        : undefined;
    this.handler = options.handler;
    this.verifyDirectory = options.verifyDirectory ?? true;
    this.shutdownDrainTimeoutMs = options.shutdownDrainTimeoutMs ?? 1_500;
  }

  getActiveRequestCount(): number {
    return this.registry.activeCount;
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.stopping = false;
    this.shutdownAbort = new AbortController();
    await this.temporaryRoots?.start();
    await this.privateTemporaryRoots?.start();

    if (process.platform !== "win32") {
      if (this.verifyDirectory) {
        await ensureL1SocketDirectory(this.endpoint);
      } else {
        await mkdir(path.dirname(this.endpoint), {
          recursive: true,
          mode: 0o700,
        });
      }
      await unlink(this.endpoint).catch(() => {});
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.endpoint);
    });

    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.stopping = true;
    this.temporaryRoots?.close();
    this.privateTemporaryRoots?.close();
    this.shutdownAbort.abort();

    const closePromise = new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });

    await this.registry.abortAllAndWait(this.shutdownDrainTimeoutMs);
    server.closeIdleConnections();
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.shutdownDrainTimeoutMs);
        timer.unref();
      }),
    ]);

    if (process.platform !== "win32") {
      await unlink(this.endpoint).catch(() => {});
    }
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (isEarlyClosingSocket(req.socket)) {
      return;
    }

    if (this.stopping) {
      sendJson(res, 503, {
        error: {
          code: "HOST_STOPPING",
          message: "L1 host is shutting down.",
        },
      });
      return;
    }

    if (this.hostApi) {
      await dispatchHostApiRequest(
        req,
        res,
        this.hostApi,
        this.registry,
        this.shutdownAbort.signal,
        this.localContent,
        this.temporaryRoots,
        this.privateTemporaryRoots,
      );
      return;
    }

    try {
      const method = String(req.method).toUpperCase();
      const url = new URL(String(req.url), "http://localhost");
      const body = method === "POST" ? await readBoundedJsonBody(req) : {};
      const result = await this.handler!(method, url.pathname, body);
      sendJson(res, 200, result);
    } catch (err) {
      sendHostError(res, err);
    }
  }
}
