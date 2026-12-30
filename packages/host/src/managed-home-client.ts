import http from "node:http";
import { createConnection, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  ContentCommitResponse,
  Inspection,
  RootSnapshot,
} from "@ipab/kernel-client";
import { denied, verifyPeer } from "./managed-home-peer.js";
import {
  deferred,
  fields,
  HOME_HANDSHAKE_MS,
  HOME_PATH,
  HOME_PENDING_LIMIT,
  HOME_UPGRADE,
  identity,
  ManagedHomeError,
  receiveFrames,
  sendFrame,
  text,
  type HomeCommit,
} from "./managed-home-protocol.js";
import type { HomeIdentity } from "./managed-home-store.js";

export type { HomeCommit, HomeIdentity };
export { ManagedHomeError };

export interface ManagedHomeBinding {
  readonly identity: HomeIdentity;
  snapshot: () => Promise<RootSnapshot>;
  inspect: (path: string) => Promise<Inspection>;
  commit: (change: HomeCommit) => Promise<ContentCommitResponse>;
  release: () => Promise<void>;
}

export interface ManagedHomeClient {
  initialize: (homeId: string, initId: string) => Promise<ManagedHomeBinding>;
  resume: (expected: HomeIdentity) => Promise<ManagedHomeBinding>;
  close: () => void;
}

interface HostIdentity {
  stateHash: string;
  workbenchRunId: string;
  pid?: number;
}

export async function connectVerifiedEndpoint(
  endpoint: string,
): Promise<Socket> {
  if (process.platform === "win32") {
    const { connectWindows } = await import("./managed-home-windows.js");
    const deadline = AbortSignal.timeout(HOME_HANDSHAKE_MS);
    for (;;) {
      try {
        return connectWindows(endpoint);
      } catch (error) {
        if (
          !(error instanceof ManagedHomeError) ||
          error.code !== "EBUSY" ||
          deadline.aborted
        )
          throw error;
        await sleep(20);
      }
    }
  }
  const socket = createConnection(endpoint);
  try {
    await new Promise<void>((resolve, reject) => {
      const signal = AbortSignal.timeout(HOME_HANDSHAKE_MS);
      const timeout = () => {
        reject(
          new ManagedHomeError(
            "HOST_NOT_READY",
            "Local Host connection timed out.",
            true,
          ),
        );
      };
      signal.addEventListener("abort", timeout, { once: true });
      socket.once("connect", () => {
        signal.removeEventListener("abort", timeout);
        resolve();
      });
      socket.once("error", reject);
    });
    verifyPeer(socket);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function connectHomeEndpoint(
  endpoint: string,
  expected: HostIdentity,
): Promise<ManagedHomeClient> {
  const socket = await connectVerifiedEndpoint(endpoint);
  try {
    const pid = verifyPeer(socket);
    if (expected.pid !== undefined && pid !== undefined && pid !== expected.pid)
      throw denied();
    const head = await new Promise<Buffer>((resolve, reject) => {
      const request = http.request({
        path: HOME_PATH,
        createConnection: () => socket,
        signal: AbortSignal.timeout(HOME_HANDSHAKE_MS),
        headers: { Connection: "Upgrade", Upgrade: HOME_UPGRADE },
      });
      request.once("error", reject);
      request.once("response", (response) => {
        response.resume();
        reject(
          response.statusCode === 403
            ? denied()
            : new ManagedHomeError(
                "HOST_INCOMPATIBLE",
                "Local Host does not offer a compatible managed Home endpoint.",
              ),
        );
      });
      request.once("upgrade", (response, upgraded, rest) => {
        if (
          upgraded !== socket ||
          response.headers.upgrade !== HOME_UPGRADE ||
          response.headers["x-ipab-state-hash"] !== expected.stateHash ||
          response.headers["x-ipab-workbench-run"] !== expected.workbenchRunId
        ) {
          reject(
            new ManagedHomeError(
              "HOST_INCOMPATIBLE",
              "Managed Home handshake did not match the selected workbench.",
            ),
          );
          return;
        }
        resolve(rest);
      });
      request.end();
    });
    const client = new HomeChannel(socket, head);
    await client.ready(expected.workbenchRunId);
    return client;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

class HomeChannel implements ManagedHomeClient {
  private readonly pending = new Map<
    number,
    ReturnType<typeof deferred<unknown>>
  >();
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly socket: Socket,
    head: Buffer,
  ) {
    receiveFrames(
      socket,
      head,
      (frame) => {
        this.reply(frame);
      },
      () => {
        this.close();
      },
    );
  }

  async ready(expectedRunId: string): Promise<void> {
    const signal = AbortSignal.timeout(HOME_HANDSHAKE_MS);
    const timeout = () => {
      this.close();
    };
    signal.addEventListener("abort", timeout, { once: true });
    try {
      if (
        fields(await this.call("hello", {}), "workbenchRunId")
          .workbenchRunId !== expectedRunId
      ) {
        throw new ManagedHomeError(
          "HOST_INCOMPATIBLE",
          "Managed Home handshake returned a different Host run.",
        );
      }
    } finally {
      signal.removeEventListener("abort", timeout);
    }
  }

  private reply(frame: unknown): void {
    if (
      typeof frame !== "object" ||
      frame === null ||
      !("id" in frame) ||
      typeof frame.id !== "number"
    )
      throw new Error("Missing Home response ID.");
    const { id } = frame;
    const pending = this.pending.get(id);
    if (!pending) throw new Error("Unexpected Home response ID.");
    if ("error" in frame) {
      const { error } = fields(frame, "id", "error");
      const { code, message, retryable } = fields(
        error,
        "code",
        "message",
        "retryable",
      );
      if (typeof retryable !== "boolean")
        throw new Error("Invalid Home response error.");
      pending.reject(
        new ManagedHomeError(
          text(code, "error code"),
          text(message, "error message", 4096),
          retryable,
        ),
      );
    } else {
      pending.resolve(fields(frame, "id", "result").result);
    }
    this.pending.delete(id);
  }

  private call(operation: string, value: unknown): Promise<unknown> {
    if (this.closed)
      return Promise.reject(
        new ManagedHomeError(
          "LEASE_REVOKED",
          "Managed Home connection is closed.",
        ),
      );
    if (this.pending.size >= HOME_PENDING_LIMIT)
      return Promise.reject(
        new ManagedHomeError(
          "HOME_BUSY",
          "The managed Home connection has too many pending requests.",
          true,
        ),
      );
    const id = ++this.sequence;
    const pending = deferred<unknown>();
    this.pending.set(id, pending);
    void Promise.resolve()
      .then(() => sendFrame(this.socket, { id, operation, value }))
      .catch((error: unknown) => {
        this.pending.delete(id);
        pending.reject(error);
        this.close();
      });
    return pending.promise;
  }

  private async bind(
    operation: string,
    value: unknown,
  ): Promise<ManagedHomeBinding> {
    const response = fields(
      await this.call(operation, value),
      "identity",
      "token",
    );
    const token = text(response.token, "lease");
    return {
      identity: identity(response.identity),
      snapshot: async () =>
        (await this.call("snapshot", { token })) as RootSnapshot,
      inspect: async (path) =>
        (await this.call("inspect", { token, path })) as Inspection,
      commit: async (change) =>
        (await this.call("commit", { token, change })) as ContentCommitResponse,
      release: async () => {
        if (!this.closed) await this.call("release", { token });
      },
    };
  }

  initialize(homeId: string, initId: string): Promise<ManagedHomeBinding> {
    return this.bind("initialize", { homeId, initId });
  }

  resume(expected: HomeIdentity): Promise<ManagedHomeBinding> {
    return this.bind("resume", expected);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    for (const pending of this.pending.values()) {
      pending.reject(
        new ManagedHomeError(
          "LEASE_REVOKED",
          "Managed Home transport disconnected.",
        ),
      );
    }
    this.pending.clear();
  }
}
