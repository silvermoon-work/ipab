import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { ManagedHomeLeases } from "./managed-home-leases.js";
import { verifyPeer } from "./managed-home-peer.js";
import {
  fields,
  HOME_PATH,
  HOME_PENDING_LIMIT,
  HOME_UPGRADE,
  invalid,
  ManagedHomeError,
  receiveFrames,
  sendFrame,
  text,
} from "./managed-home-protocol.js";

export class ManagedHomeUpgrade {
  private readonly sockets = new Set<{
    socket: Socket;
    abort: AbortController;
  }>();
  private stopping = false;

  constructor(
    private readonly leases: ManagedHomeLeases,
    private readonly stateHash: string,
    private readonly runId: string,
  ) {}

  accept(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    if (
      this.stopping ||
      req.method !== "GET" ||
      req.url !== HOME_PATH ||
      req.headers.upgrade !== HOME_UPGRADE ||
      req.headers["content-length"] ||
      req.headers["transfer-encoding"]
    ) {
      socket.end(
        "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }
    try {
      verifyPeer(socket);
    } catch {
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }
    const abort = new AbortController();
    const session = { socket, abort };
    this.sockets.add(session);
    const connection = this.leases.connection(abort.signal);
    const disconnect = () => {
      abort.abort();
      this.sockets.delete(session);
      socket.destroy();
    };
    let active = 0;
    let lastId = 0;
    socket.setTimeout(0);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        `Connection: Upgrade\r\nUpgrade: ${HOME_UPGRADE}\r\n` +
        `X-IPAB-State-Hash: ${this.stateHash}\r\nX-IPAB-Workbench-Run: ${this.runId}\r\n\r\n`,
    );
    receiveFrames(
      socket,
      head,
      (frame) => {
        const { id, operation, value } = fields(
          frame,
          "id",
          "operation",
          "value",
        );
        if (
          typeof id !== "number" ||
          id <= lastId ||
          !Number.isSafeInteger(id) ||
          active >= HOME_PENDING_LIMIT
        )
          invalid("Invalid managed Home request sequence or capacity.");
        lastId = id;
        active++;
        let work: Promise<unknown>;
        try {
          // Admission (including revoke) occurs synchronously in frame order.
          work = this.leases.request(
            connection,
            text(operation, "operation"),
            value,
          );
        } catch (error) {
          work = Promise.reject(
            error instanceof Error
              ? error
              : new Error("Managed Home admission failed.", { cause: error }),
          );
        }
        void work
          .then(
            (result) => ({ id, result }),
            (error: unknown) => {
              const known =
                error instanceof ManagedHomeError
                  ? error
                  : new ManagedHomeError(
                      "HOST_NOT_READY",
                      "The managed Home operation could not complete.",
                      true,
                    );
              return {
                id,
                error: {
                  code: known.code,
                  message: known.message,
                  retryable: known.retryable,
                },
              };
            },
          )
          .then(async (response) => {
            if (!abort.signal.aborted) await sendFrame(socket, response);
          })
          .catch(disconnect)
          .finally(() => active--);
      },
      disconnect,
    );
  }

  invalidate(): void {
    this.leases.invalidate();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.invalidate();
    for (const { socket, abort } of this.sockets) {
      abort.abort();
      socket.destroy();
    }
    await this.leases.stop();
  }
}
