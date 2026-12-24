import https from "node:https";
import type { AddressInfo } from "node:net";
import type {
  GatewayController,
  GatewayMembershipSnapshot,
  GatewayStartOptions,
  GatewayStatus,
  HostApi,
  MembershipSource,
} from "@ipab/host-client";
import { GatewayConnectionManager, type GatewayLimits } from "./connections.js";
import type { VerifiedGatewayDirectory } from "./directory.js";
import { createGatewayRequestHandler } from "./routes.js";
import {
  buildGatewayServerTlsOptions,
  type GatewayTlsIdentity,
} from "./tls.js";

export interface GatewayServerOptions {
  readonly hostApi: HostApi;
  readonly identity: GatewayTlsIdentity;
  readonly directory: VerifiedGatewayDirectory;
  readonly membership: MembershipSource;
  readonly bindHost?: string;
  readonly bindPort?: number;
  readonly limits?: Partial<GatewayLimits>;
  readonly membershipReadTimeoutMs?: number;
  readonly fallbackPollIntervalMs?: number;
  readonly nowFn?: () => number;
}

export interface GatewayServerHandle {
  readonly origin: string;
  readonly host: string;
  readonly port: number;
  readonly connections: GatewayConnectionManager;
  getStatus(): GatewayStatus;
  getSnapshot(): GatewayMembershipSnapshot | null;
  invalidateMembership(): void;
  close(deadlineMs?: number): Promise<void>;
}

function formatHostForOrigin(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

/**
 * Start an in-process HTTPS TLS 1.3 mTLS Gateway server bound to `bindHost:bindPort`.
 */
export async function startGatewayServer(
  options: GatewayServerOptions,
): Promise<GatewayServerHandle> {
  const bindHost = options.bindHost ?? "127.0.0.1";
  const bindPort = options.bindPort ?? 0;

  let currentState: "listening" | "unavailable" = "unavailable";
  let currentReason: string | null = "INITIALIZING";

  const connections = new GatewayConnectionManager({
    identity: options.identity,
    directory: options.directory,
    membership: options.membership,
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.membershipReadTimeoutMs !== undefined
      ? { membershipReadTimeoutMs: options.membershipReadTimeoutMs }
      : {}),
    ...(options.fallbackPollIntervalMs !== undefined
      ? { fallbackPollIntervalMs: options.fallbackPollIntervalMs }
      : {}),
    ...(options.nowFn ? { nowFn: options.nowFn } : {}),
    onAvailabilityChanged: (available, reason) => {
      currentState = available ? "listening" : "unavailable";
      currentReason = reason;
    },
  });

  const handler = createGatewayRequestHandler({
    hostApi: options.hostApi,
    connections,
  });

  const server = https.createServer(
    buildGatewayServerTlsOptions(options.identity, []),
    handler,
  );

  // Bounded HTTP/1.1 timeouts per 02-tech-design.
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 60_000;

  connections.attachServer(server);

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
    server.listen(bindPort, bindHost);
  });

  // Load initial membership snapshot before returning.
  await connections.refreshNow();

  const addr = server.address() as AddressInfo;
  const actualHost =
    addr.address === "::" || addr.address === "0.0.0.0"
      ? bindHost
      : addr.address;
  const actualPort = addr.port;
  const origin = `https://${formatHostForOrigin(actualHost)}:${String(actualPort)}`;

  return {
    origin,
    host: actualHost,
    port: actualPort,
    connections,
    getStatus(): GatewayStatus {
      return {
        enabled: true,
        state: currentState,
        reason: currentReason,
        listening: currentState === "listening",
        endpoint: origin,
        lastSuccessAt: connections.getLastSuccessAt(),
        members: connections.getMemberStatuses(),
      };
    },
    getSnapshot() {
      return connections.getCurrentSnapshot();
    },
    invalidateMembership() {
      connections.invalidateNow();
    },
    async close(deadlineMs = 1_000) {
      await connections.drainAndClose(deadlineMs);
    },
  };
}

export interface GatewayRuntimeFactoryOptions {
  readonly identity: GatewayTlsIdentity;
  readonly directory: VerifiedGatewayDirectory;
  readonly bindHost?: string;
  readonly bindPort?: number;
  readonly limits?: Partial<GatewayLimits>;
  readonly membershipReadTimeoutMs?: number;
  readonly fallbackPollIntervalMs?: number;
  readonly nowFn?: () => number;
}

/**
 * Build a `GatewayController` backed by `startGatewayServer` for `@ipab/host`.
 */
export function createGatewayController(
  factoryOptions: GatewayRuntimeFactoryOptions,
): GatewayController {
  let handle: GatewayServerHandle | null = null;
  let state: GatewayStatus = {
    enabled: true,
    state: "starting",
    reason: null,
    listening: false,
    endpoint: null,
  };

  return {
    name: "mtls-gateway",
    async start(startOptions: GatewayStartOptions): Promise<GatewayStatus> {
      if (handle) {
        return handle.getStatus();
      }
      try {
        handle = await startGatewayServer({
          hostApi: startOptions.hostApi,
          membership: startOptions.membership,
          identity: factoryOptions.identity,
          directory: factoryOptions.directory,
          ...(factoryOptions.bindHost !== undefined
            ? { bindHost: factoryOptions.bindHost }
            : {}),
          ...(factoryOptions.bindPort !== undefined
            ? { bindPort: factoryOptions.bindPort }
            : {}),
          ...(factoryOptions.limits ? { limits: factoryOptions.limits } : {}),
          ...(factoryOptions.membershipReadTimeoutMs !== undefined
            ? {
                membershipReadTimeoutMs: factoryOptions.membershipReadTimeoutMs,
              }
            : {}),
          ...(factoryOptions.fallbackPollIntervalMs !== undefined
            ? { fallbackPollIntervalMs: factoryOptions.fallbackPollIntervalMs }
            : {}),
          ...(factoryOptions.nowFn ? { nowFn: factoryOptions.nowFn } : {}),
        });
        state = handle.getStatus();
        return state;
      } catch (err) {
        state = {
          enabled: true,
          state: "unavailable",
          reason: err instanceof Error ? err.message : String(err),
          listening: false,
          endpoint: null,
        };
        return state;
      }
    },
    async stop(options?: { readonly deadlineMs?: number }): Promise<void> {
      state = {
        enabled: true,
        state: "stopping",
        reason: null,
        listening: false,
        endpoint: handle?.origin ?? null,
      };
      if (!handle) {
        return;
      }
      const h = handle;
      handle = null;
      await h.close(options?.deadlineMs ?? 1_000);
      state = {
        enabled: true,
        state: "disabled",
        reason: "STOPPED",
        listening: false,
        endpoint: null,
      };
    },
    getStatus(): GatewayStatus {
      if (handle) {
        return handle.getStatus();
      }
      return state;
    },
    async refreshMembership(): Promise<void> {
      if (handle) {
        await handle.connections.refreshNow();
      }
    },
    beginTrustMutationBarrier(): void {
      handle?.connections.beginMutationBarrier();
    },
    async endTrustMutationBarrier(): Promise<void> {
      if (handle) {
        await handle.connections.endMutationBarrierAndRefresh();
      }
    },
  };
}
