import { spawn, type ChildProcess } from "node:child_process";
import { lstat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type * as AppProtocol from "@ipab/app-protocol/protocol";
import type {
  ShutdownRequestFrame,
  ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import {
  classifyLegacyUnhandledShutdown,
  createShutdownCancelFrame,
  createShutdownRequestFrame,
} from "./shutdown-negotiation.js";
import { CID } from "multiformats/cid";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "./app-reference.js";
import { isBuiltinReference, parseBuiltinUri } from "./builtin-uri.js";
import {
  isLocalSwarm,
  LOCAL_SWARM_URL,
  swarmUrl,
  type GlobalOptions,
} from "./config.js";
import type * as ContextModule from "./context.js";
import type { Reply } from "./context.js";
import {
  daemonClientEndpoint,
  ensureDaemon,
  openBrowserSessionUrl,
  serveDaemon,
  type DaemonClientEndpointInfo,
} from "./daemon.js";
import { DaemonClient, type PreparedRun } from "./daemon-client.js";
import { HostError } from "./host-error.js";
import { parseNameReference } from "./name-reference.js";
import type { ExecutionLogs as ExecutionLogsType } from "./logs.js";
import { isProcessAlive, killProcessTreeAsync } from "./process-kill.js";
import type { RegisteredSwarm } from "./state.js";

export interface CliClientHandle {
  client: DaemonClient;
  close(): Promise<void>;
}

export async function openCliClient(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  flags: GlobalOptions,
  onDiagnostic: (text: string, progress?: boolean) => void,
  options: { lightweight?: boolean } = {},
): Promise<CliClientHandle> {
  const existing = await daemonClientEndpoint(stateDir);
  if (existing) {
    return {
      client: new DaemonClient({
        stateDir,
        env,
        endpoint: existing,
        autoStart: false,
        onDiagnostic,
      }),
      close: async () => {},
    };
  }

  const useEphemeral =
    process.env.VITEST === "true" &&
    env.IPAB_DAEMON_AUTOSTART !== "1" &&
    process.env.IPAB_DAEMON_AUTOSTART !== "1";

  if (useEphemeral) {
    const effectiveEnv = env;
    if (options.lightweight) {
      const [
        { existsSync },
        { join },
        { State },
        { effectiveConfig, visibleConfig, LOCAL_SWARM_ALIAS },
        { getDefaultHubSwarmAlias, listHubSwarms },
      ] = await Promise.all([
        import("node:fs"),
        import("node:path"),
        import("./state.js"),
        import("./config.js"),
        import("./hub-store.js"),
      ]);
      const state = existsSync(join(stateDir, "state.sqlite"))
        ? new State(stateDir, effectiveEnv)
        : undefined;
      let closeServer: (() => Promise<void>) | undefined;
      let endpoint: DaemonClientEndpointInfo | undefined;
      try {
        closeServer = await serveDaemon(stateDir, {
          port: 0,
          env: effectiveEnv,
          publishEndpoint: false,
          onEndpoint: (info) => {
            endpoint = info;
          },
          apiHandler: async (req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (req.method === "GET" && url.pathname === "/v1/swarms") {
              const hubSwarms = await listHubSwarms(stateDir);
              res.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              });
              res.end(
                JSON.stringify({
                  swarms: [
                    {
                      cid: LOCAL_SWARM_URL,
                      url: LOCAL_SWARM_URL,
                      alias: LOCAL_SWARM_ALIAS,
                      local: true,
                      kind: "local",
                    },
                    ...(state ? state.swarms() : []).map((entry) => ({
                      ...entry,
                      url: entry.cid,
                      kind: entry.local ? "local" : "legacy",
                    })),
                    ...hubSwarms.map((entry) => ({
                      cid: entry.url,
                      url: entry.url,
                      alias: entry.alias,
                      local: false,
                      hub: true,
                      kind: "hub",
                      owner: entry.owner,
                      ...(entry.swarmId !== undefined
                        ? { swarmId: entry.swarmId }
                        : {}),
                      knownAuthorityEpoch: entry.knownAuthorityEpoch,
                      ...(entry.lastSeq !== undefined
                        ? { lastSeq: entry.lastSeq }
                        : {}),
                      ...(entry.lastHeadCid !== undefined
                        ? { lastHeadCid: entry.lastHeadCid }
                        : {}),
                    })),
                  ],
                }),
              );
              return true;
            }
            if (req.method === "GET" && url.pathname === "/v1/host/config") {
              const saved = state
                ? state.config({ includeSecrets: false })
                : {};
              const [hubSwarms, legacyDefaultAlias] = await Promise.all([
                listHubSwarms(stateDir),
                getDefaultHubSwarmAlias(stateDir),
              ]);
              if (saved["swarm.default"] === undefined && legacyDefaultAlias) {
                const defaultHub = hubSwarms.find(
                  (entry) => entry.alias === legacyDefaultAlias,
                );
                if (defaultHub) {
                  saved["swarm.default"] = defaultHub.url;
                }
              }
              const items = effectiveConfig(
                saved,
                { json: false, stateDir },
                effectiveEnv,
                (ref) => {
                  const hub = hubSwarms.find(
                    (entry) =>
                      entry.alias === ref ||
                      entry.url === ref ||
                      entry.swarmId === ref,
                  );
                  if (hub) return hub.url;
                  if (state) return state.resolveSwarm(ref);
                  return ref;
                },
              ).map(visibleConfig);
              res.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              });
              res.end(
                JSON.stringify({
                  items,
                  saved,
                  stateDir: state?.directory ?? stateDir,
                }),
              );
              return true;
            }
            return false;
          },
        });
        return {
          client: new DaemonClient({
            stateDir,
            env: effectiveEnv,
            endpoint: endpoint!,
            autoStart: false,
            onDiagnostic,
          }),
          close: async () => {
            try {
              await closeServer?.();
            } finally {
              state?.close();
            }
          },
        };
      } catch (cause) {
        await closeServer?.().catch(() => {});
        state?.close();
        throw cause;
      }
    }
    const [
      { createDaemonApiHandler, DaemonService },
      { DaemonMcpServer, createDaemonMcpHandler },
      { createDaemonBrowserHostHandler },
    ] = await Promise.all([
      import("./daemon-api.js"),
      import("./daemon-mcp.js"),
      import("./daemon-browser-host.js"),
    ]);
    let promoteToPersistentDaemon = false;
    const service = await DaemonService.create({
      stateDir,
      env: effectiveEnv,
      ensureDaemon: () => {
        promoteToPersistentDaemon = true;
        return Promise.resolve();
      },
    });
    const mcpServer = new DaemonMcpServer({
      backend: service.createMcpBackend(),
    });
    let closeServer: (() => Promise<void>) | undefined;
    let endpoint: DaemonClientEndpointInfo | undefined;
    try {
      closeServer = await serveDaemon(stateDir, {
        port: 0,
        env: effectiveEnv,
        publishEndpoint: false,
        onEndpoint: (info) => {
          endpoint = info;
          service.setDaemonPort(info.port);
        },
        apiHandler: createDaemonApiHandler(service),
        mcpHandler: createDaemonMcpHandler(mcpServer),
        browserHostHandler: createDaemonBrowserHostHandler(
          service.sessionRegistry,
          {
            previewRegistry: service.previewThumbnailRegistry,
            resolvePreviewCid: (cid, opts) =>
              service.resolvePreviewCid(cid, opts),
          },
        ),
        hasActiveWork: () =>
          service.hasActiveWork() || mcpServer.hasActiveViewports(),
      });
      return {
        client: new DaemonClient({
          stateDir,
          env: effectiveEnv,
          endpoint: endpoint!,
          autoStart: false,
          onDiagnostic,
          onAbortRequest: (reason) => {
            service.abortActiveRequests(reason);
          },
        }),
        close: async () => {
          try {
            await closeServer?.();
          } finally {
            await mcpServer.close().catch(() => {});
            await service.close();
          }
          if (promoteToPersistentDaemon) {
            await ensureDaemon(stateDir, effectiveEnv, (text) => {
              onDiagnostic(text);
            });
          }
        },
      };
    } catch (cause) {
      await closeServer?.().catch(() => {});
      await mcpServer.close().catch(() => {});
      await service.close().catch(() => {});
      throw cause;
    }
  }

  return {
    client: new DaemonClient({
      stateDir,
      env,
      autoStart: true,
      onDiagnostic,
    }),
    close: async () => {},
  };
}

export interface PreparedCliAppReference {
  readonly app: string;
  readonly appLocalFallbackPath?: string;
}

export async function prepareCliAppReference(
  input: string,
  options: { readonly verifyExplicitPathExists?: boolean } = {},
): Promise<PreparedCliAppReference> {
  const classified = classifyAppReference(input);
  switch (classified.kind) {
    case "builtin":
      return rejectBuiltinAppReference(classified.raw);
    case "ipab-uri":
    case "ipfs-cid":
    case "cid":
      return { app: classified.raw };
    case "explicit-local-path": {
      const candidate = resolve(classified.raw);
      if (options.verifyExplicitPathExists) {
        try {
          await lstat(candidate);
        } catch {
          throw new HostError(
            `Local path does not exist: ${candidate}.`,
            1,
            "ENOENT",
          );
        }
      }
      return { app: candidate };
    }
    case "bare-app-name": {
      const candidate = resolve(classified.name);
      try {
        const stat = await lstat(candidate);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          return { app: classified.name, appLocalFallbackPath: candidate };
        }
      } catch {
        /* No local fallback directory. */
      }
      return { app: classified.name };
    }
    case "invalid":
      throw invalidAppReferenceError(classified.raw);
  }
}

export async function resolveLocalPathIfPresent(
  input: string,
): Promise<string> {
  if (/^(ipab|ipfs):\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)!.uri;
  }
  if (parseNameReference(input)) return input;
  try {
    CID.parse(input);
    return input;
  } catch {
    /* Not a CID. */
  }
  const candidate = resolve(input);
  if (
    input.toLowerCase().endsWith(".car") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith(".\\") ||
    input.startsWith("..\\") ||
    input === "." ||
    input === ".." ||
    (isAbsolute(input) && !(input.startsWith("/") && !input.startsWith("//")))
  ) {
    return candidate;
  }
  try {
    await lstat(candidate);
    return candidate;
  } catch {
    return input;
  }
}

export function resolveLocalBindingTarget(input: string): string {
  if (/^(ipab|ipfs):\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)?.uri ?? input;
  }
  if (parseNameReference(input)) return input;
  try {
    CID.parse(input);
    return input;
  } catch {
    /* Not a CID. */
  }
  return resolve(input);
}

export async function resolveOpenOrExecTarget(
  input: string,
  explicitSwarm?: string,
): Promise<string> {
  if (/^(ipab|ipfs):\/\//i.test(input)) return input;
  if (isBuiltinReference(input)) {
    return parseBuiltinUri(input)!.uri;
  }
  if (parseNameReference(input)) return input;
  try {
    CID.parse(input);
    return input;
  } catch {
    /* Not a CID. */
  }
  const candidate = resolve(input);
  if (
    input.toLowerCase().endsWith(".car") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith(".\\") ||
    input.startsWith("..\\") ||
    input === "." ||
    input === ".." ||
    (isAbsolute(input) && !(input.startsWith("/") && !input.startsWith("//")))
  ) {
    try {
      await lstat(candidate);
    } catch {
      throw new HostError(
        `Local path does not exist: ${candidate}.`,
        1,
        "ENOENT",
      );
    }
    return candidate;
  }
  if (input.startsWith("/") && !input.startsWith("//")) {
    try {
      await lstat(candidate);
      return candidate;
    } catch {
      if (!explicitSwarm) {
        throw new HostError(
          `Local path does not exist: ${candidate}. To target a Swarm path, use ipab://<swarm>${input} or pass --swarm.`,
          1,
          "ENOENT",
        );
      }
      return input.replace(/^\/+/, "");
    }
  }
  try {
    await lstat(candidate);
    return candidate;
  } catch {
    return input;
  }
}

export function resolveSwarmFromList(
  swarms: readonly (RegisteredSwarm & { swarmId?: string })[],
  reference: string,
): string {
  const input = reference.trim();
  if (!input) throw new HostError("Swarm reference cannot be empty.", 2);
  if (isLocalSwarm(input)) return LOCAL_SWARM_URL;
  const byAlias = swarms.find((entry) => entry.alias === input);
  if (byAlias) return byAlias.cid;
  const byCid = swarms.find((entry) => entry.cid === input);
  if (byCid) return byCid.cid;
  const normalizedUrl = input.replace(/\/+$/, "");
  const byTrimmedUrl = swarms.find((entry) => entry.cid === normalizedUrl);
  if (byTrimmedUrl) return byTrimmedUrl.cid;
  const bySwarmId = swarms.find((entry) => entry.swarmId === input);
  if (bySwarmId) return bySwarmId.cid;
  try {
    return swarmUrl(input);
  } catch {
    /* Fall through to unknown swarm error. */
  }
  throw new HostError(
    `Unknown Swarm "${reference}". Run ipab swarm list or register it with ipab swarm connect.`,
  );
}

export const DEFAULT_CLI_SESSION_HEARTBEAT_MS = 500;

export interface RunPreparedAppOptions {
  readonly target?: string;
  readonly heartbeatIntervalMs?: number;
  readonly openBrowser?: boolean;
  readonly openUrl?: (url: string) => void;
}

type AppRunnerDeps = {
  protocol: typeof AppProtocol;
  context: typeof ContextModule;
};

let appRunnerDepsPromise: Promise<AppRunnerDeps> | undefined;

function loadAppRunnerDeps(): Promise<AppRunnerDeps> {
  appRunnerDepsPromise ??= Promise.all([
    import("@ipab/app-protocol/protocol"),
    import("./context.js"),
  ]).then(([protocol, context]) => ({
    protocol,
    context,
  }));
  return appRunnerDepsPromise;
}

export async function runPreparedApp(
  client: DaemonClient,
  prepared: PreparedRun,
  diagnostic: (text: string, progress?: boolean) => void,
  options: RunPreparedAppOptions = {},
): Promise<number> {
  const [{ message }, { ExecutionLogs }, { protocol, context }] =
    await Promise.all([
      import("./errors.js"),
      import("./logs.js"),
      loadAppRunnerDeps(),
    ]);
  const {
    IPAB_CHANNEL_MAX_IN_FLIGHT,
    IPAB_CHANNEL_PRE_LISTENER_BUFFER,
    IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
    isChannelCloseFrame,
    isChannelMessageFrame,
    isShutdownResponseFrame,
  } = protocol;
  const { requestFrame } = context;
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let logs: ExecutionLogsType | undefined;
  let forwarding: Promise<void>[] = [];
  let logFailure: unknown;
  let fatalError: Error | undefined;
  let cancellation = 0;
  let ipcClosed = false;
  const ipcRequests = new Map<number, AbortController>();
  const ipcTasks = new Set<Promise<void>>();

  let registeredSessionId: string | undefined;
  let heartbeatInFlight = false;
  let sessionUnregistered = false;
  let childSupportsShutdownFrames = false;
  let openSessionActivated = false;
  let mcpChannelId: string | undefined;
  const handledCloseRequestIds = new Set<string>();
  const cancelledCloseRequestIds = new Set<string>();
  let pendingShutdown:
    | {
        readonly requestId: string;
        readonly promise: Promise<ShutdownResponseFrame | null>;
        readonly settle: (response: ShutdownResponseFrame | null) => void;
      }
    | undefined;

  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const stop = (error: Error, code = 1) => {
    if (code !== 1) cancellation = code;
    else fatalError ??= error;
    for (const req of ipcRequests.values()) req.abort(error);
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill(code === 130 ? "SIGINT" : "SIGTERM");
      timer ??= setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) {
          if (child.pid !== undefined && isProcessAlive(child.pid)) {
            void killProcessTreeAsync(child.pid, child).catch(() => {});
          } else {
            child.kill("SIGKILL");
          }
        }
      }, 2000);
      timer.unref();
    }
  };

  const activeChannels = new Map<
    string,
    {
      name: string;
      sendChain: Promise<void>;
      pendingSends: number;
      closeStream: () => void;
      closed: boolean;
    }
  >();

  const closeActiveChannels = () => {
    for (const [channelId, ch] of activeChannels) {
      if (!ch.closed) {
        ch.closed = true;
        ch.closeStream();
        void client.runs
          .channelClose(prepared.runId, channelId, "CLI run ended.")
          .catch(() => {});
      }
    }
    activeChannels.clear();
  };

  const requestChildShutdown = (closeReq: {
    readonly requestId: string;
    readonly reason: ShutdownRequestFrame["reason"];
    readonly graceMs: number;
    readonly requestedAt: string;
  }): Promise<ShutdownResponseFrame | null> => {
    if (ipcClosed || !child?.connected) {
      return Promise.resolve(null);
    }
    if (pendingShutdown?.requestId === closeReq.requestId) {
      return pendingShutdown.promise;
    }
    if (pendingShutdown) {
      pendingShutdown.settle(null);
    }
    const rawGraceMs = Number.isFinite(closeReq.graceMs)
      ? Math.trunc(closeReq.graceMs)
      : 5_000;
    const frame = createShutdownRequestFrame({
      requestId: closeReq.requestId,
      reason: closeReq.reason,
      graceMs: rawGraceMs,
      requestedAt: closeReq.requestedAt,
    });
    let settled = false;
    let resolvePromise!: (response: ShutdownResponseFrame | null) => void;
    const settle = (response: ShutdownResponseFrame | null) => {
      if (settled) return;
      settled = true;
      if (pendingShutdown?.requestId === closeReq.requestId) {
        pendingShutdown = undefined;
      }
      resolvePromise(response);
    };
    const promise = new Promise<ShutdownResponseFrame | null>((resolve) => {
      resolvePromise = resolve;
    });
    pendingShutdown = {
      requestId: closeReq.requestId,
      promise,
      settle,
    };
    child.send(frame, (error) => {
      if (error) {
        settle(null);
      }
    });
    return promise;
  };

  const cancelChildShutdown = (requestId: string): void => {
    if (pendingShutdown?.requestId === requestId) {
      pendingShutdown.settle(null);
    }
    if (ipcClosed || !child?.connected) return;
    child.send(createShutdownCancelFrame(requestId), () => {});
  };

  const handleCloseRequest = (closeReq: {
    readonly requestId: string;
    readonly reason: ShutdownRequestFrame["reason"];
    readonly graceMs: number;
    readonly requestedAt: string;
  }) => {
    const sid = registeredSessionId;
    if (!sid) return;
    void requestChildShutdown(closeReq).then((response) => {
      if (!response || sessionUnregistered || ipcClosed) return;
      if (response.decision === "unhandled") {
        // Shared Category A1 / A2 / B classifier (ZERO SIGKILL / SIGTERM).
        const mcpChannel = mcpChannelId
          ? activeChannels.get(mcpChannelId)
          : undefined;
        const legacy = classifyLegacyUnhandledShutdown({
          openSessionActivated,
          hasMcpChannel: Boolean(
            mcpChannelId && mcpChannel && !mcpChannel.closed,
          ),
        });
        if (legacy.action === "reject") {
          void client.sessions
            .heartbeat(sid, {
              shutdownAck: {
                requestId: response.requestId,
                decision: "rejected",
                code: legacy.code,
                reason: legacy.reason,
              },
            })
            .catch(() => {});
          return;
        }
        if (legacy.action === "close_channel") {
          void client.sessions
            .heartbeat(sid, {
              shutdownAck: {
                requestId: response.requestId,
                decision: "unhandled",
                ...(response.reason !== undefined
                  ? { reason: response.reason }
                  : {}),
                ...(response.code !== undefined ? { code: response.code } : {}),
              },
            })
            .catch(() => {});
          if (mcpChannelId && mcpChannel) {
            mcpChannel.closed = true;
            mcpChannel.closeStream();
            activeChannels.delete(mcpChannelId);
            sendToChild({
              version: 1,
              kind: "channel.close",
              channelId: mcpChannelId,
              reason: legacy.closeReason,
            });
            void client.runs
              .channelClose(prepared.runId, mcpChannelId, legacy.closeReason)
              .catch(() => {});
          }
          return;
        }
        void client.sessions
          .heartbeat(sid, {
            shutdownAck: {
              requestId: response.requestId,
              decision: "unhandled",
              code: legacy.cliCode,
              reason: legacy.reason,
            },
          })
          .catch(() => {});
        return;
      }
      void client.sessions
        .heartbeat(sid, {
          shutdownAck: {
            requestId: response.requestId,
            decision: response.decision,
            ...(response.reason !== undefined
              ? { reason: response.reason }
              : {}),
            ...(response.code !== undefined ? { code: response.code } : {}),
          },
        })
        .catch(() => {});
    });
  };

  const startCliSessionHeartbeat = () => {
    if (heartbeatTimer || sessionUnregistered || ipcClosed) return;
    const heartbeatMs =
      options.heartbeatIntervalMs ?? DEFAULT_CLI_SESSION_HEARTBEAT_MS;
    heartbeatTimer = setInterval(() => {
      if (
        !registeredSessionId ||
        heartbeatInFlight ||
        sessionUnregistered ||
        ipcClosed
      ) {
        return;
      }
      heartbeatInFlight = true;
      void client.sessions
        .heartbeat(registeredSessionId)
        .then((hb) => {
          if (
            hb.cancelRequestId &&
            !cancelledCloseRequestIds.has(hb.cancelRequestId)
          ) {
            cancelledCloseRequestIds.add(hb.cancelRequestId);
            cancelChildShutdown(hb.cancelRequestId);
          }
          if (
            hb.closeRequest &&
            !handledCloseRequestIds.has(hb.closeRequest.requestId)
          ) {
            handledCloseRequestIds.add(hb.closeRequest.requestId);
            handleCloseRequest(hb.closeRequest);
          }
        })
        .catch(() => {
          // Best-effort heartbeat; daemon may have restarted or closed.
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, heartbeatMs);
    heartbeatTimer.unref();
  };

  const unregisterCliSession = async (params: {
    readonly saved?: boolean;
    readonly outputCid?: string | null;
    readonly crashed?: boolean;
    readonly error?: string | null;
    readonly exitCode?: number | null;
    readonly signal?: string | null;
    readonly cancelled?: boolean;
  }) => {
    if (sessionUnregistered) return;
    sessionUnregistered = true;
    stopHeartbeat();
    pendingShutdown?.settle(null);
    if (!registeredSessionId) return;
    await client.sessions
      .unregister(registeredSessionId, params)
      .catch(() => {});
  };

  const interrupt = () => {
    stop(
      new HostError("Execution cancelled.", 130, "CANCELLED", "execution"),
      130,
    );
  };
  const terminate = () => {
    stop(
      new HostError("Execution cancelled.", 143, "CANCELLED", "execution"),
      143,
    );
  };

  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);

  const sendToChild = (frame: unknown) => {
    if (child?.connected) {
      child.send(frame as Reply, (error) => {
        if (error && !ipcClosed) stop(error);
      });
    }
  };

  const reply = (frame: Reply) => {
    sendToChild(frame);
  };

  const onMessage = (frame: unknown) => {
    // Intercept ShutdownResponseFrame BEFORE generic requestFrame() validation.
    if (isShutdownResponseFrame(frame)) {
      if (pendingShutdown && pendingShutdown.requestId === frame.requestId) {
        pendingShutdown.settle(frame);
      }
      return;
    }
    if (isChannelMessageFrame(frame)) {
      if (ipcClosed) return;
      const ch = activeChannels.get(frame.channelId);
      if (!ch || ch.closed) return;
      if (ch.pendingSends >= IPAB_CHANNEL_MAX_IN_FLIGHT) {
        ch.closed = true;
        ch.closeStream();
        activeChannels.delete(frame.channelId);
        void client.runs
          .channelClose(
            prepared.runId,
            frame.channelId,
            `Channel send queue limit (${IPAB_CHANNEL_MAX_IN_FLIGHT}) exceeded.`,
          )
          .catch(() => {});
        return;
      }
      ch.pendingSends += 1;
      ch.sendChain = ch.sendChain
        .then(() =>
          client.runs
            .channelMessage(prepared.runId, frame.channelId, frame.payload)
            .then(() => {})
            .catch(() => {
              if (!ch.closed) {
                ch.closed = true;
                ch.closeStream();
                activeChannels.delete(frame.channelId);
              }
            }),
        )
        .finally(() => {
          ch.pendingSends = Math.max(0, ch.pendingSends - 1);
        });
      return;
    }
    if (isChannelCloseFrame(frame)) {
      const ch = activeChannels.get(frame.channelId);
      if (ch) {
        ch.closed = true;
        ch.closeStream();
        activeChannels.delete(frame.channelId);
        void client.runs
          .channelClose(prepared.runId, frame.channelId, frame.reason)
          .catch(() => {});
      }
      return;
    }
    if (!requestFrame(frame)) {
      stop(new HostError("Invalid IPAB context frame."));
      return;
    }
    if (ipcClosed) {
      reply({
        version: 1,
        kind: "rpc.reply",
        id: frame.id,
        error: "Context server is closed.",
        errorCode: "OPERATION_FAILED",
      });
      return;
    }
    if (frame.operation === "cancel") {
      ipcRequests
        .get(Number(frame.args))
        ?.abort(new HostError("Context operation cancelled."));
      return;
    }
    if (ipcRequests.size >= 32 || ipcRequests.has(frame.id)) {
      stop(new HostError("Context request capacity or identity violation."));
      return;
    }
    const controller = new AbortController();
    ipcRequests.set(frame.id, controller);
    if (
      frame.operation === "handshake" &&
      frame.args &&
      typeof frame.args === "object" &&
      !Array.isArray(frame.args)
    ) {
      const clientCaps = (frame.args as Record<string, unknown>)
        .clientCapabilities;
      childSupportsShutdownFrames =
        Array.isArray(clientCaps) &&
        clientCaps.some((cap) => cap === IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY);
      void childSupportsShutdownFrames;
    }
    let flushChannelFrames: (() => void) | undefined;
    const executeRequest = async (): Promise<unknown> => {
      if (frame.operation === "channelOpen") {
        const raw =
          frame.args &&
          typeof frame.args === "object" &&
          !Array.isArray(frame.args)
            ? (frame.args as Record<string, unknown>)
            : {};
        const name = typeof raw.name === "string" ? raw.name : "";
        const metadata =
          raw.metadata &&
          typeof raw.metadata === "object" &&
          !Array.isArray(raw.metadata)
            ? (raw.metadata as Record<string, unknown>)
            : undefined;
        const opened = await client.runs.channelOpen(
          prepared.runId,
          {
            name,
            metadata,
            target: options.target ?? prepared.targetCid ?? null,
            pid: child?.pid ?? null,
            readOnly: prepared.origin === "exec",
            capabilities: [IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY],
          },
          { signal: controller.signal },
        );
        const pendingFrames: unknown[] = [];
        let channelReady = false;
        const stream = await client.runs.channelStream(
          prepared.runId,
          opened.channelId,
          {
            onFrame: (outbound) => {
              if (ipcClosed) return;
              if (channelReady) {
                sendToChild(outbound);
              } else if (
                pendingFrames.length < IPAB_CHANNEL_PRE_LISTENER_BUFFER
              ) {
                pendingFrames.push(outbound);
              } else {
                stop(new HostError("Channel pre-open buffer overflow."));
              }
            },
            onClose: () => {
              const ch = activeChannels.get(opened.channelId);
              if (ch) {
                ch.closed = true;
                activeChannels.delete(opened.channelId);
              }
              if (mcpChannelId === opened.channelId) {
                mcpChannelId = undefined;
              }
            },
          },
        );
        activeChannels.set(opened.channelId, {
          name,
          sendChain: Promise.resolve(),
          pendingSends: 0,
          closeStream: () => {
            stream.close();
          },
          closed: false,
        });
        if (name === "ipab.mcp") {
          mcpChannelId = opened.channelId;
        }
        // The App must register the IPC open reply before receiving channel frames.
        flushChannelFrames = () => {
          channelReady = true;
          for (const outbound of pendingFrames.splice(0)) {
            if (ipcClosed) break;
            sendToChild(outbound);
          }
        };
        if (!registeredSessionId) {
          registeredSessionId = opened.sessionId;
          startCliSessionHeartbeat();
        }
        if (
          name === "ipab.mcp" &&
          opened.browserHostPath &&
          !sessionUnregistered &&
          !ipcClosed
        ) {
          const browserHostPath = opened.browserHostPath;
          void client
            .resolveEndpoint()
            .then((endpoint) => {
              const fullUrl = `http://127.0.0.1:${endpoint.port}${browserHostPath}`;
              diagnostic(`Browser UI: ${fullUrl}`);
              if (options.openBrowser !== false) {
                const opener = options.openUrl ?? openBrowserSessionUrl;
                opener(fullUrl);
              }
            })
            .catch(() => {
              // Best-effort browser launch.
            });
        }
        return {
          channelId: opened.channelId,
          sessionId: opened.sessionId,
          maxFrameBytes: opened.maxFrameBytes,
        };
      }
      if (frame.operation === "channelClose") {
        const raw =
          frame.args &&
          typeof frame.args === "object" &&
          !Array.isArray(frame.args)
            ? (frame.args as Record<string, unknown>)
            : {};
        const channelId =
          typeof raw.channelId === "string" ? raw.channelId : "";
        const reason = typeof raw.reason === "string" ? raw.reason : undefined;
        if (channelId) {
          const ch = activeChannels.get(channelId);
          if (ch) {
            ch.closed = true;
            ch.closeStream();
            activeChannels.delete(channelId);
          }
          await client.runs
            .channelClose(prepared.runId, channelId, reason, {
              signal: controller.signal,
            })
            .catch(() => {});
        }
        return null;
      }
      const ipcResult = await client.runs.ipc(
        prepared.runId,
        frame.operation,
        frame.args,
        {
          signal: controller.signal,
        },
      );
      if (frame.operation === "beginOpenSession") {
        openSessionActivated = true;
      }
      if (
        frame.operation === "handshake" &&
        ipcResult &&
        typeof ipcResult === "object" &&
        !Array.isArray(ipcResult) &&
        Array.isArray((ipcResult as Record<string, unknown>).capabilities)
      ) {
        const caps = (ipcResult as Record<string, unknown>)
          .capabilities as unknown[];
        if (!caps.includes(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY)) {
          return {
            ...(ipcResult as Record<string, unknown>),
            capabilities: [...caps, IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY],
          };
        }
      }
      return ipcResult;
    };
    const task = executeRequest()
      .then(
        (result) => {
          reply({ version: 1, kind: "rpc.reply", id: frame.id, result });
          flushChannelFrames?.();
        },
        (error: unknown) => {
          const errorCode =
            error instanceof protocol.IpabAbiError
              ? error.code
              : error instanceof HostError
                ? error.code
                : undefined;
          reply({
            version: 1,
            kind: "rpc.reply",
            id: frame.id,
            error: message(error),
            ...(errorCode ? { errorCode } : {}),
          });
        },
      )
      .finally(() => {
        ipcRequests.delete(frame.id);
        ipcTasks.delete(task);
      });
    ipcTasks.add(task);
  };

  let spawned = false;
  try {
    if (prepared.origin === "open" || prepared.localInput) {
      diagnostic("Starting App...");
    }
    if (prepared.logConfig.enabled) {
      logs = await ExecutionLogs.create(
        prepared.logConfig.stateDir,
        prepared.logConfig.runId,
      );
    }
    child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/child.js", import.meta.url)),
        prepared.entryPath,
        ...prepared.argv,
      ],
      {
        stdio: ["inherit", "pipe", logs ? "pipe" : "inherit", "ipc"],
        env: { ...process.env },
        serialization: "advanced",
        shell: false,
        detached: process.platform !== "win32",
      },
    );
    spawned = true;
    child.on("message", onMessage);

    const stdoutForLogs = logs ? new PassThrough() : undefined;
    if (logs && stdoutForLogs) {
      forwarding = [
        logs.forward(stdoutForLogs, process.stdout, "stdout"),
        logs.forward(child.stderr!, process.stderr, "stderr"),
      ].map((task) =>
        task.catch((error: unknown) => {
          logFailure ??= error;
          stop(new HostError(`Execution logging failed: ${message(error)}`));
        }),
      );
    }

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      if (stdoutForLogs) {
        stdoutForLogs.write(chunk);
      } else {
        process.stdout.write(chunk);
      }
    });

    child.stdout?.on("end", () => {
      stdoutForLogs?.end();
    });

    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((accept, reject) => {
      child!.once("error", reject);
      child!.once("close", (code, signal) => {
        accept({ code, signal });
      });
    });

    await Promise.all(forwarding);
    let logComplete = false;
    if (logs) {
      await logs.close();
      logs = undefined;
      if (!logFailure) logComplete = true;
    }

    ipcClosed = true;
    stopHeartbeat();
    closeActiveChannels();
    child.off("message", onMessage);
    for (const req of ipcRequests.values()) {
      req.abort(new HostError("App finished."));
    }
    await Promise.allSettled([...ipcTasks]);

    const finished = await client.runs.finish(
      prepared.runId,
      {
        code: result.code,
        signal: result.signal,
        ...(prepared.logConfig.enabled ? { logComplete } : {}),
        ...(logFailure ? { logFailure: message(logFailure) } : {}),
        ...(fatalError ? { fatalError: message(fatalError) } : {}),
        ...(cancellation ? { cancellation } : {}),
      },
      { ndjson: true, onDiagnostic: diagnostic },
    );

    if (finished.record.status === "failed") {
      await unregisterCliSession({
        crashed: true,
        exitCode: result.code,
        signal: result.signal,
        cancelled: false,
        error:
          finished.record.error?.message ?? "CLI session exited abnormally.",
      });
    } else if (finished.record.status === "cancelled") {
      await unregisterCliSession({
        saved: false,
        outputCid: null,
        exitCode: result.code,
        signal: result.signal,
        cancelled: true,
      });
    } else {
      await unregisterCliSession({
        saved: Boolean(finished.record.outputCid),
        outputCid: finished.record.outputCid,
        exitCode: result.code,
        signal: result.signal,
        cancelled: false,
      });
    }

    return finished.exitCode;
  } catch (cause) {
    ipcClosed = true;
    stopHeartbeat();
    closeActiveChannels();
    child?.off("message", onMessage);
    for (const req of ipcRequests.values()) {
      req.abort(new HostError("App failed."));
    }
    await Promise.allSettled([...ipcTasks]);
    await Promise.all(forwarding).catch(() => {});
    await logs?.close().catch(() => {});
    if (spawned) {
      const cancelCode = cancellation || 1;
      const cancelled = await client.runs
        .cancel(
          prepared.runId,
          { exitCode: cancelCode, reason: message(cause) },
          { ndjson: true, onDiagnostic: diagnostic },
        )
        .catch(() => null);
      await unregisterCliSession(
        cancellation
          ? {
              saved: false,
              outputCid: null,
              exitCode: cancellation,
              cancelled: true,
            }
          : { crashed: true, exitCode: 1, error: message(cause) },
      );
      if (cancelled) return cancelled.exitCode;
    } else {
      await client.runs
        .cancel(
          prepared.runId,
          { exitCode: cancellation || 1, reason: message(cause) },
          { ndjson: true, onDiagnostic: diagnostic },
        )
        .catch(() => {});
      await unregisterCliSession(
        cancellation
          ? {
              saved: false,
              outputCid: null,
              exitCode: cancellation,
              cancelled: true,
            }
          : { crashed: true, exitCode: 1, error: message(cause) },
      );
    }
    throw cause;
  } finally {
    if (timer) clearTimeout(timer);
    stopHeartbeat();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

export interface RunDaemonOpenSessionParams {
  readonly target: string;
  readonly swarm?: string;
  readonly app?: string;
  readonly refresh?: boolean;
  readonly openBrowser?: boolean;
}

export interface RunDaemonOpenSessionOptions {
  readonly onDiagnostic?: (text: string, progress?: boolean) => void;
  readonly onOutputCid?: (cid: string) => void;
  readonly onBrowserUrl?: (url: string) => void;
  readonly openUrl?: (url: string) => void;
  readonly pollIntervalMs?: number;
  readonly signal?: AbortSignal;
}

export interface RunDaemonOpenSessionResult {
  readonly sessionId: string;
  readonly browserHostUrl: string | null;
  readonly status: "finished" | "crashed" | "interrupted" | "disconnected";
  readonly saved: boolean;
  readonly outputCid: string | null;
  readonly exitCode: number;
}

export async function runDaemonOpenSession(
  client: DaemonClient,
  params: RunDaemonOpenSessionParams,
  options: RunDaemonOpenSessionOptions = {},
): Promise<RunDaemonOpenSessionResult> {
  const openBrowser = params.openBrowser !== false;
  const opened = await client.sessions.open({
    target: params.target,
    ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
    ...(params.app !== undefined ? { app: params.app } : {}),
    ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
    openBrowser: false,
  });

  const sessionId = opened.session.sessionId;
  let browserHostUrl: string | null = null;
  if (opened.browserHostPath && !opened.session.webUrl) {
    const endpoint = await client.resolveEndpoint();
    browserHostUrl = `http://127.0.0.1:${endpoint.port}${opened.browserHostPath}`;
    options.onBrowserUrl?.(browserHostUrl);
    if (openBrowser) {
      const opener = options.openUrl ?? openBrowserSessionUrl;
      opener(browserHostUrl);
    }
  }

  const waitController = new AbortController();
  const cancelState: {
    exitCode: number | null;
    phase: "idle" | "closing" | "rejected" | "detaching";
  } = {
    exitCode: null,
    phase: "idle",
  };
  let waitSettled = false;

  const detachCli = (code: number, reasonText: string) => {
    if (waitSettled || cancelState.phase === "detaching") return;
    cancelState.phase = "detaching";
    cancelState.exitCode = code;
    options.onDiagnostic?.(reasonText);
    waitController.abort(
      new HostError(reasonText, code, "CANCELLED", "session"),
    );
  };

  const requestCancel = (code: number, source: "signal" | "abort") => {
    if (waitSettled) return;
    if (cancelState.phase === "detaching") return;
    if (cancelState.phase === "closing" || cancelState.phase === "rejected") {
      detachCli(
        code,
        `Detaching CLI from session "${sessionId}". The session remains active in the daemon; run "ipab session close ${sessionId}" or "ipab session kill ${sessionId}" to stop it.`,
      );
      return;
    }

    cancelState.phase = "closing";
    cancelState.exitCode = code;
    void client.sessions
      .close(sessionId)
      .then((res) => {
        if (waitSettled || cancelState.phase !== "closing") return;
        const outcome = res.negotiation.outcome;
        if (outcome === "rejected" || outcome === "timed_out") {
          cancelState.phase = "rejected";
          cancelState.exitCode = null;
          const detail =
            res.negotiation.appReason ?? res.negotiation.appCode ?? outcome;
          const feedback = `Session "${sessionId}" did not close (${detail}). Press Ctrl-C again to detach from this session, or run "ipab session kill ${sessionId}" to force stop.`;
          if (source === "abort") {
            detachCli(code, feedback);
            return;
          }
          options.onDiagnostic?.(feedback);
        }
      })
      .catch((cause: unknown) => {
        if (waitSettled || cancelState.phase !== "closing") return;
        cancelState.phase = "rejected";
        cancelState.exitCode = null;
        const detail = cause instanceof Error ? cause.message : String(cause);
        const feedback = `Graceful close for session "${sessionId}" was rejected or failed (${detail}). Press Ctrl-C again to detach from this session, or run "ipab session kill ${sessionId}" to force stop.`;
        if (source === "abort") {
          detachCli(code, feedback);
          return;
        }
        options.onDiagnostic?.(feedback);
      });
  };

  const onSigInt = () => {
    requestCancel(130, "signal");
  };
  const onSigTerm = () => {
    requestCancel(143, "signal");
  };
  const onAbort = () => {
    requestCancel(130, "abort");
  };

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let waited;
    try {
      waited = await client.sessions.wait(sessionId, {
        signal: waitController.signal,
      });
    } catch (cause) {
      if (cancelState.phase === "detaching") {
        waitSettled = true;
        return {
          sessionId,
          browserHostUrl,
          status: "interrupted",
          saved: false,
          outputCid: null,
          exitCode: cancelState.exitCode ?? 130,
        };
      }
      throw cause;
    }
    waitSettled = true;
    const saved = Boolean(waited.saved);
    const outputCid = waited.outputCid ?? null;
    if (saved && outputCid) {
      options.onOutputCid?.(outputCid);
    }
    const exitCode =
      cancelState.exitCode !== null
        ? cancelState.exitCode
        : waited.status !== "finished"
          ? 1
          : 0;
    return {
      sessionId,
      browserHostUrl,
      status: waited.status,
      saved,
      outputCid,
      exitCode,
    };
  } finally {
    waitSettled = true;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
