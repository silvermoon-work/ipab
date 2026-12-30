import { lstat, mkdir, unlink } from "node:fs/promises";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createConnection, type Socket } from "node:net";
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
import type { ManagedHomeUpgrade } from "./managed-home-upgrade.js";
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

export async function assertIdleL1Endpoint(endpoint: string): Promise<void> {
  if (process.platform !== "win32") {
    const stat = await lstat(endpoint).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!stat) return;
    if (!stat.isSocket() || stat.uid !== process.geteuid?.()) {
      throw new Error("Refusing to replace an unsafe local IPC endpoint.");
    }
  }
  const socket = createConnection(endpoint);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.setTimeout(1_000, () => {
        reject(new Error("Local IPC liveness is unknown."));
      });
      socket.once("connect", () => {
        reject(new Error("Refusing to replace a live local IPC endpoint."));
      });
      socket.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve();
        else reject(error);
      });
    });
  } finally {
    socket.destroy();
  }
}

async function clearStaleUnixSocket(endpoint: string): Promise<void> {
  const stat = await lstat(endpoint).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!stat) return;
  if (!stat.isSocket() || stat.uid !== process.geteuid?.()) {
    throw new Error("Refusing to replace an unsafe local IPC endpoint.");
  }
  await assertIdleL1Endpoint(endpoint);
  const current = await lstat(endpoint);
  if (current.ino !== stat.ino || current.dev !== stat.dev) {
    throw new Error("The local IPC endpoint changed during inspection.");
  }
  await unlink(endpoint);
}

export type L1IpcServerOptions =
  | {
      readonly endpoint: string;
      readonly hostApi: HostApi;
      readonly localContent?: LocalContentApi;
      readonly temporaryRootStateDir?: string;
      readonly managedHome?: ManagedHomeUpgrade;
      readonly onFatal?: (error: unknown) => void;
      readonly handler?: never;
      readonly verifyDirectory?: boolean;
      readonly shutdownDrainTimeoutMs?: number;
    }
  | {
      readonly endpoint: string;
      readonly handler: L1IpcRouteHandler;
      readonly hostApi?: never;
      readonly localContent?: never;
      readonly managedHome?: never;
      readonly onFatal?: never;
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
  private readonly managedHome: ManagedHomeUpgrade | undefined;
  private readonly onFatal: ((error: unknown) => void) | undefined;
  private windowsPipe: { close: () => Promise<void> } | undefined;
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
    this.managedHome = options.managedHome;
    this.onFatal = options.onFatal;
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
      if (this.managedHome) await clearStaleUnixSocket(this.endpoint);
    }

    const server = http.createServer({ headersTimeout: 10_000 }, (req, res) => {
      void this.handleRequest(req, res);
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
      });
    });
    if (this.managedHome) {
      const managedHome = this.managedHome;
      server.on("upgrade", (req, socket, head) => {
        managedHome.accept(req, socket as Socket, head);
      });
    }

    if (this.managedHome && process.platform === "win32") {
      const { startWindowsPipe } = await import("./managed-home-windows.js");
      this.windowsPipe = startWindowsPipe(
        this.endpoint,
        (socket) => server.emit("connection", socket),
        (error) => {
          this.onFatal?.(error);
        },
      );
      this.server = server;
      return;
    }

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
    const homeDrain = this.managedHome?.stop();
    const windowsDrain = this.windowsPipe?.close();
    this.windowsPipe = undefined;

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
    await homeDrain;
    await windowsDrain;

    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.shutdownDrainTimeoutMs);
        timer.unref();
      }),
    ]);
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
