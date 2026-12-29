import https from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import {
  RemoteError,
  type L1HttpRequestFactory,
  type L1HttpRequestParams,
} from "@ipab/host-client";
import { normalizeGatewayOrigin } from "./remotes.js";
import {
  createGatewayClientAgent,
  type GatewayTlsIdentity,
} from "./tls-client.js";

export interface RemoteHostTransportOptions {
  readonly origin: string;
  readonly targetDeviceId: string;
  readonly targetLeafPem: string;
  readonly targetLeafSha256: string;
  readonly clientIdentity: GatewayTlsIdentity;
}

/**
 * HTTPS TLS 1.3 mTLS transport for `L1HttpClient`.
 * - Strictly pinned to ONE target device leaf cert.
 * - Never falls back to local IPC.
 * - Never retries requests on transport/TLS failure.
 * - Marks `content.commit` transport failures after bytes have been sent as
 *   `RemoteError(..., "REMOTE_COMMIT_OUTCOME_UNKNOWN", { outcome: "unknown" })`.
 */
export class RemoteHostTransport {
  readonly origin: string;
  readonly targetDeviceId: string;
  private readonly hostname: string;
  private readonly port: number;
  private readonly agent: https.Agent;
  private closed = false;

  constructor(options: RemoteHostTransportOptions) {
    this.origin = normalizeGatewayOrigin(options.origin);
    this.targetDeviceId = options.targetDeviceId;
    const url = new URL(this.origin);
    this.hostname = url.hostname.replace(/^\[|\]$/g, "");
    this.port = url.port ? Number(url.port) : 443;
    this.agent = createGatewayClientAgent({
      clientIdentity: options.clientIdentity,
      targetDeviceId: options.targetDeviceId,
      targetLeafPem: options.targetLeafPem,
      targetLeafSha256: options.targetLeafSha256,
    });
  }

  readonly createRequest: L1HttpRequestFactory = (
    params: L1HttpRequestParams,
    onResponse?: (res: IncomingMessage) => void,
  ): ClientRequest => {
    if (this.closed) {
      throw new RemoteError(
        "Remote gateway transport has been closed.",
        "REMOTE_TRANSPORT_CLOSED",
        { outcome: "failed" },
      );
    }
    return https.request(
      {
        protocol: "https:",
        hostname: this.hostname,
        port: this.port,
        path: params.path,
        method: params.method,
        headers: params.headers,
        agent: this.agent,
        ...(params.signal ? { signal: params.signal } : {}),
      },
      onResponse,
    );
  };

  mapTransportError(
    error: unknown,
    context: {
      readonly method: string;
      readonly path: string;
      readonly bytesSent: boolean;
    },
  ): Error {
    if (error instanceof RemoteError) {
      return error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    const isCommit =
      context.method === "POST" &&
      context.path.startsWith("/v1/content/commit");

    if (isCommit && context.bytesSent) {
      return new RemoteError(
        `Remote content.commit outcome is unknown after request transmission (${this.origin}): ${msg}`,
        "REMOTE_COMMIT_OUTCOME_UNKNOWN",
        { outcome: "unknown" },
      );
    }
    return new RemoteError(
      `Remote gateway request ${context.method} ${context.path} to ${this.origin} failed: ${msg}`,
      "REMOTE_TRANSPORT_ERROR",
      { outcome: "failed" },
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.agent.destroy();
  }
}
