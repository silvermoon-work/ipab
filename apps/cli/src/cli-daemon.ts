import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { lstat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type * as AppProtocol from "@ipab/app-protocol/protocol";
import type {
  ShutdownCancelFrame,
  ShutdownRequestFrame,
  ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import type * as BundleOpen from "@ipab/bundle/open";
import type { OpenDescriptor } from "@ipab/bundle/open";
import { CID } from "multiformats/cid";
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
        ? new State(stateDir, [], effectiveEnv)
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

const APP_SHORT_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

function isValidAppShortName(input: string): boolean {
  if (!APP_SHORT_NAME_PATTERN.test(input) || input.includes("..")) return false;
  try {
    return CID.parse(input).version !== 1;
  } catch {
    return true;
  }
}

export interface ResolveOpenOrExecTargetOptions {
  readonly allowAppShortName?: boolean;
}

export async function resolveOpenOrExecTarget(
  input: string,
  explicitSwarm?: string,
  options?: ResolveOpenOrExecTargetOptions,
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
    if (options?.allowAppShortName && isValidAppShortName(input)) {
      return input;
    }
    if (input.includes(":")) {
      return input;
    }
    throw new HostError(
      `Local path does not exist: ${candidate}.`,
      1,
      "ENOENT",
    );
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
  bundleOpen: typeof BundleOpen;
  context: typeof ContextModule;
};

let appRunnerDepsPromise: Promise<AppRunnerDeps> | undefined;

function loadAppRunnerDeps(): Promise<AppRunnerDeps> {
  appRunnerDepsPromise ??= Promise.all([
    import("@ipab/app-protocol/protocol"),
    import("@ipab/bundle/open"),
    import("./context.js"),
  ]).then(([protocol, bundleOpen, context]) => ({
    protocol,
    bundleOpen,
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
  const [{ message }, { ExecutionLogs }, { protocol, bundleOpen, context }] =
    await Promise.all([
      import("./errors.js"),
      import("./logs.js"),
      loadAppRunnerDeps(),
    ]);
  const {
    IPAB_CHANNEL_MAX_IN_FLIGHT,
    IPAB_CHANNEL_PRE_LISTENER_BUFFER,
    IPAB_SHUTDOWN_GRACE_MAX_MS,
    IPAB_SHUTDOWN_GRACE_MIN_MS,
    IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
    isChannelCloseFrame,
    isChannelMessageFrame,
    isShutdownResponseFrame,
  } = protocol;
  const { parseOpenDescriptor } = bundleOpen;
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
  let registerPromise: Promise<void> | undefined;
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
    const graceMs = Math.min(
      IPAB_SHUTDOWN_GRACE_MAX_MS,
      Math.max(IPAB_SHUTDOWN_GRACE_MIN_MS, rawGraceMs),
    );
    const frame: ShutdownRequestFrame = {
      version: 1,
      kind: "lifecycle.shutdown.request",
      requestId: closeReq.requestId,
      reason: closeReq.reason,
      graceMs,
      requestedAt: closeReq.requestedAt,
    };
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
    const cancelFrame: ShutdownCancelFrame = {
      version: 1,
      kind: "lifecycle.shutdown.cancel",
      requestId,
    };
    child.send(cancelFrame, () => {});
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
        // Safe legacy fallback matching Daemon-origin categories A1 / A2 / B (ZERO SIGKILL / SIGTERM).
        if (openSessionActivated) {
          // Category A1: Legacy Open app — never close ipab.mcp or send signals.
          void client.sessions
            .heartbeat(sid, {
              shutdownAck: {
                requestId: response.requestId,
                decision: "rejected",
                code: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
                reason:
                  "该存量 Open 应用未注册协商退出处理器，直接断开通道可能导致未保存编辑丢失；请回到应用内手动关闭，或显式执行「强制终止」。",
              },
            })
            .catch(() => {});
          return;
        }
        const mcpChannel = mcpChannelId
          ? activeChannels.get(mcpChannelId)
          : undefined;
        if (mcpChannelId && mcpChannel && !mcpChannel.closed) {
          // Category A2: Stateless legacy MCP app — ack unhandled and close ipab.mcp channel safely.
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
          mcpChannel.closed = true;
          mcpChannel.closeStream();
          activeChannels.delete(mcpChannelId);
          sendToChild({
            version: 1,
            kind: "channel.close",
            channelId: mcpChannelId,
            reason: "graceful_shutdown_fallback",
          });
          void client.runs
            .channelClose(
              prepared.runId,
              mcpChannelId,
              "graceful_shutdown_fallback",
            )
            .catch(() => {});
          return;
        }
        // Category B (no ipab.mcp channel): never send SIGTERM or SIGKILL on Windows or POSIX;
        // notify Daemon immediately that CLI did not close the child so Daemon restores running status.
        void client.sessions
          .heartbeat(sid, {
            shutdownAck: {
              requestId: response.requestId,
              decision: "unhandled",
              code: "LEGACY_NON_MCP_NO_CHANNEL",
              reason:
                "该存量应用未注册协商退出处理器且无安全关闭通道，进程仍在运行；请手动结束或显式执行「强制终止」。",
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

  const registerCliSession = (descriptor: OpenDescriptor) => {
    if (registerPromise || mcpChannelId || sessionUnregistered) return;
    registerPromise = client.sessions
      .register({
        mode: prepared.origin === "open" ? "open" : "exec",
        runId: prepared.runId,
        mcpUrl: descriptor.interfaces.mcp?.url ?? null,
        webUrl: descriptor.interfaces.web?.url ?? null,
        target: options.target ?? prepared.targetCid ?? null,
        bundleCid: descriptor.bundleCid,
        appCid: descriptor.appCid,
        pid: child?.pid ?? null,
        readOnly: prepared.origin === "exec",
        capabilities: [IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY],
      })
      .then((summary) => {
        registeredSessionId = summary.sessionId;
        if (sessionUnregistered || ipcClosed) return;
        if (!descriptor.interfaces.web?.url && descriptor.interfaces.mcp?.url) {
          void Promise.all([
            client.resolveEndpoint(),
            client.sessions.uiUrl(summary.sessionId),
          ])
            .then(([endpoint, uiUrl]) => {
              if (!uiUrl.path) return;
              const fullUrl = `http://127.0.0.1:${endpoint.port}${uiUrl.path}`;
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
        startCliSessionHeartbeat();
      })
      .catch(() => {
        // Best-effort session registration; CLI execution continues normally.
      });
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
    if (registerPromise) {
      await registerPromise.catch(() => {});
    }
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
        id: frame.id,
        error: "Context server is closed.",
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
          reply({ version: 1, id: frame.id, result });
          flushChannelFrames?.();
        },
        (error: unknown) => {
          const errorCode = error instanceof HostError ? error.code : undefined;
          reply({
            version: 1,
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
        env: { ...process.env, IPAB_SESSION_EMBED_ALLOWLIST: undefined },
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

    // Sniff the first stdout line for an OpenDescriptor without delaying or
    // altering normal stdout forwarding.
    let firstLineDone = false;
    let firstLineBytes = 0;
    const firstLineChunks: Buffer[] = [];
    const tryParseDescriptorLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const descriptor = parseOpenDescriptor(parsed);
        registerCliSession(descriptor);
      } catch {
        // Not an OpenDescriptor; normal CLI stdout.
      }
    };

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      if (stdoutForLogs) {
        stdoutForLogs.write(chunk);
      } else {
        process.stdout.write(chunk);
      }

      if (firstLineDone) return;
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex === -1) {
        firstLineBytes += chunk.length;
        if (firstLineBytes > MAX_OPEN_DESCRIPTOR_LINE_BYTES) {
          firstLineDone = true;
          firstLineChunks.length = 0;
          return;
        }
        firstLineChunks.push(chunk);
        return;
      }

      const linePart = chunk.subarray(0, newlineIndex);
      firstLineDone = true;
      if (firstLineBytes + linePart.length <= MAX_OPEN_DESCRIPTOR_LINE_BYTES) {
        firstLineChunks.push(linePart);
        const rawLine = Buffer.concat(firstLineChunks)
          .toString("utf8")
          .replace(/\r$/, "");
        tryParseDescriptorLine(rawLine);
      }
      firstLineChunks.length = 0;
    });

    child.stdout?.on("end", () => {
      if (!firstLineDone && firstLineChunks.length > 0) {
        firstLineDone = true;
        const rawLine = Buffer.concat(firstLineChunks)
          .toString("utf8")
          .replace(/\r$/, "");
        firstLineChunks.length = 0;
        tryParseDescriptorLine(rawLine);
      }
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

export const MAX_OPEN_DESCRIPTOR_LINE_BYTES = 64 * 1024;
export const DEFAULT_MANAGED_APP_GRACE_MS = 2_000;

export interface ManagedAppExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly exitCode: number;
  readonly cancelled: boolean;
}

export interface ManagedAppCloseOptions {
  readonly cancel?: boolean;
  readonly reason?: string;
}

export interface ManagedPreparedApp {
  readonly ready: Promise<OpenDescriptor>;
  readonly exited: Promise<ManagedAppExit>;
  close(options?: ManagedAppCloseOptions): Promise<void>;
}

export interface StartManagedPreparedAppOptions {
  readonly sessionId: string;
  readonly openBrowser?: boolean;
  readonly stderr?: NodeJS.WritableStream;
  readonly onDiagnostic?: (text: string, progress?: boolean) => void;
  readonly graceMs?: number;
  readonly spawnChild?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
}

function createPrefixedLineWriter(
  output: NodeJS.WritableStream,
  prefix: string,
): { push(chunk: string): void; flush(): void } {
  let buffer = "";
  return {
    push(chunk: string) {
      buffer += chunk;
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx === -1) break;
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        output.write(`${prefix}${line}\n`);
      }
    },
    flush() {
      if (buffer.length > 0) {
        output.write(`${prefix}${buffer.replace(/\r$/, "")}\n`);
        buffer = "";
      }
    },
  };
}

export function startManagedPreparedApp(
  client: DaemonClient,
  prepared: PreparedRun,
  options: StartManagedPreparedAppOptions,
): ManagedPreparedApp {
  const stderrOut = options.stderr ?? process.stderr;
  const prefix = `[ipab-mcp][${options.sessionId}] `;
  const graceMs = options.graceMs ?? DEFAULT_MANAGED_APP_GRACE_MS;
  const spawnFn =
    options.spawnChild ??
    ((command: string, args: readonly string[], spawnOptions: SpawnOptions) =>
      spawn(command, [...args], spawnOptions));
  const diagnostic =
    options.onDiagnostic ??
    ((text: string) => {
      stderrOut.write(`${prefix}${text}\n`);
    });

  const appArgv = options.openBrowser
    ? [...prepared.argv]
    : prepared.argv.includes("--no-open")
      ? [...prepared.argv]
      : [...prepared.argv, "--no-open"];

  let resolveReady!: (descriptor: OpenDescriptor) => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  const ready = new Promise<OpenDescriptor>((resolvePromise, rejectPromise) => {
    resolveReady = (descriptor) => {
      if (!readySettled) {
        readySettled = true;
        resolvePromise(descriptor);
      }
    };
    rejectReady = (error) => {
      if (!readySettled) {
        readySettled = true;
        rejectPromise(error);
      }
    };
  });
  // Prevent unhandled rejection if caller only awaits exited or close().
  ready.catch(() => {});

  let resolveExited!: (exit: ManagedAppExit) => void;
  const exited = new Promise<ManagedAppExit>((resolvePromise) => {
    resolveExited = resolvePromise;
  });

  const runnerDeps = loadAppRunnerDeps();
  let messageChain: Promise<void> = Promise.resolve();
  let pendingDescriptor: Promise<void> | undefined;

  const stdoutWriter = createPrefixedLineWriter(stderrOut, prefix);
  const stderrWriter = createPrefixedLineWriter(stderrOut, prefix);
  const ipcRequests = new Map<number, AbortController>();
  const ipcTasks = new Set<Promise<void>>();

  let child: ChildProcess | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  let ipcClosed = false;
  let fatalError: Error | undefined;
  let cancellation = 0;
  let finalizeStarted = false;
  let childExited = false;

  const formatError = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  const terminateChild = (cancel: boolean, error?: Error) => {
    if (cancel) {
      if (!cancellation) cancellation = 130;
    } else if (error) {
      fatalError ??= error;
    }
    if (error) {
      for (const req of ipcRequests.values()) req.abort(error);
    }
    if (
      child &&
      !childExited &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      child.kill("SIGTERM");
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          if (
            child &&
            !childExited &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            if (child.pid !== undefined && isProcessAlive(child.pid)) {
              void killProcessTreeAsync(child.pid, child).catch(() => {});
            } else {
              child.kill("SIGKILL");
            }
          }
        }, graceMs);
        graceTimer.unref();
      }
    }
  };

  const reply = (frame: Reply) => {
    if (child?.connected) {
      child.send(frame, (error) => {
        if (error && !ipcClosed) {
          terminateChild(false, error);
        }
      });
    }
  };

  const handleMessage = (frame: unknown, deps: AppRunnerDeps) => {
    if (deps.protocol.isShutdownResponseFrame(frame)) {
      return;
    }
    if (!deps.context.requestFrame(frame)) {
      terminateChild(false, new HostError("Invalid IPAB context frame."));
      return;
    }
    if (ipcClosed) {
      reply({
        version: 1,
        id: frame.id,
        error: "Context server is closed.",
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
      terminateChild(
        false,
        new HostError("Context request capacity or identity violation."),
      );
      return;
    }
    const controller = new AbortController();
    ipcRequests.set(frame.id, controller);
    const task = client.runs
      .ipc(prepared.runId, frame.operation, frame.args, {
        signal: controller.signal,
      })
      .then(
        (result) => {
          reply({ version: 1, id: frame.id, result });
        },
        (error: unknown) => {
          const errorCode = error instanceof HostError ? error.code : undefined;
          reply({
            version: 1,
            id: frame.id,
            error: formatError(error),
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

  const onMessage = (frame: unknown) => {
    messageChain = messageChain.then(async () => {
      const deps = await runnerDeps;
      handleMessage(frame, deps);
    });
  };

  const finalize = (
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ) => {
    if (finalizeStarted) return;
    finalizeStarted = true;
    childExited = true;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
    if (spawnError) {
      fatalError ??= spawnError;
    }

    stdoutWriter.flush();
    stderrWriter.flush();

    ipcClosed = true;
    child?.off("message", onMessage);
    const drainError = new HostError(
      cancellation ? "Open App cancelled." : "Open App finished.",
      cancellation || 1,
      cancellation ? "CANCELLED" : "CLOSED",
      "execution",
    );
    for (const req of ipcRequests.values()) {
      req.abort(drainError);
    }

    const rejectEarlyIfUnsettled = () => {
      if (!readySettled) {
        rejectReady(
          spawnError ??
            fatalError ??
            new HostError(
              `Open App exited before emitting OpenDescriptor (code=${String(code)}, signal=${String(signal)}).`,
              code ?? 1,
              "APP_EXITED_EARLY",
              "execution",
            ),
        );
      }
    };
    if (pendingDescriptor && !readySettled) {
      void pendingDescriptor.finally(rejectEarlyIfUnsettled);
    } else {
      rejectEarlyIfUnsettled();
    }

    void (async () => {
      await pendingDescriptor?.catch(() => {});
      await messageChain.catch(() => {});
      await Promise.allSettled([...ipcTasks]);
      let exitCode = code ?? (cancellation || (signal ? 143 : 1));
      try {
        const finished = await client.runs.finish(
          prepared.runId,
          {
            code,
            signal,
            ...(fatalError ? { fatalError: formatError(fatalError) } : {}),
            ...(cancellation ? { cancellation } : {}),
          },
          { ndjson: true, onDiagnostic: diagnostic },
        );
        exitCode = finished.exitCode;
      } catch (finishError) {
        stderrOut.write(
          `${prefix}Failed to finish run ${prepared.runId}: ${formatError(finishError)}\n`,
        );
      }
      resolveExited({
        code,
        signal,
        exitCode,
        cancelled: cancellation !== 0,
      });
    })();
  };

  try {
    child = spawnFn(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/child.js", import.meta.url)),
        prepared.entryPath,
        ...appArgv,
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        serialization: "advanced",
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
      },
    );
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    finalize(null, null, err);
    return {
      ready,
      exited,
      close: async () => {
        await exited;
      },
    };
  }

  child.on("message", onMessage);

  // Capture first stdout line (<= 64 KiB) as OpenDescriptor; forward all
  // subsequent stdout and all stderr to bridge stderr with session prefix.
  let firstLineDone = false;
  let firstLineBytes = 0;
  const firstLineChunks: Buffer[] = [];

  const handleFirstLineFailure = (error: HostError) => {
    firstLineDone = true;
    rejectReady(error);
    terminateChild(false, error);
  };

  const parseAndResolveDescriptor = (rawLine: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch (error) {
      handleFirstLineFailure(
        new HostError(
          `Invalid OpenDescriptor from Open App: ${formatError(error)}`,
          1,
          "INVALID_OPEN_DESCRIPTOR",
          "execution",
        ),
      );
      return;
    }
    pendingDescriptor = runnerDeps.then(({ bundleOpen }) => {
      if (readySettled) return;
      try {
        const descriptor = bundleOpen.parseOpenDescriptor(parsed);
        resolveReady(descriptor);
      } catch (error) {
        handleFirstLineFailure(
          new HostError(
            `Invalid OpenDescriptor from Open App: ${formatError(error)}`,
            1,
            "INVALID_OPEN_DESCRIPTOR",
            "execution",
          ),
        );
      }
    });
  };

  child.stdout?.on("data", (rawChunk: Buffer | string) => {
    const chunk =
      typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
    if (firstLineDone) {
      stdoutWriter.push(chunk.toString("utf8"));
      return;
    }

    const newlineIndex = chunk.indexOf(0x0a);
    if (newlineIndex === -1) {
      firstLineBytes += chunk.length;
      if (firstLineBytes > MAX_OPEN_DESCRIPTOR_LINE_BYTES) {
        handleFirstLineFailure(
          new HostError(
            `Open App descriptor line exceeded ${MAX_OPEN_DESCRIPTOR_LINE_BYTES} byte limit.`,
            1,
            "DESCRIPTOR_TOO_LARGE",
            "execution",
          ),
        );
        return;
      }
      firstLineChunks.push(chunk);
      return;
    }

    const linePart = chunk.subarray(0, newlineIndex);
    const totalLineBytes = firstLineBytes + linePart.length;
    if (totalLineBytes > MAX_OPEN_DESCRIPTOR_LINE_BYTES) {
      handleFirstLineFailure(
        new HostError(
          `Open App descriptor line exceeded ${MAX_OPEN_DESCRIPTOR_LINE_BYTES} byte limit.`,
          1,
          "DESCRIPTOR_TOO_LARGE",
          "execution",
        ),
      );
      return;
    }

    firstLineChunks.push(linePart);
    firstLineDone = true;
    const rawLine = Buffer.concat(firstLineChunks)
      .toString("utf8")
      .replace(/\r$/, "");
    firstLineChunks.length = 0;

    parseAndResolveDescriptor(rawLine);

    const remainder = chunk.subarray(newlineIndex + 1);
    if (remainder.length > 0) {
      stdoutWriter.push(remainder.toString("utf8"));
    }
  });

  child.stdout?.on("end", () => {
    if (!firstLineDone && !readySettled) {
      firstLineDone = true;
      if (firstLineChunks.length > 0) {
        const rawLine = Buffer.concat(firstLineChunks)
          .toString("utf8")
          .replace(/\r$/, "");
        firstLineChunks.length = 0;
        parseAndResolveDescriptor(rawLine);
        return;
      }
    }
    stdoutWriter.flush();
  });

  child.stderr?.on("data", (rawChunk: Buffer | string) => {
    const text =
      typeof rawChunk === "string" ? rawChunk : rawChunk.toString("utf8");
    stderrWriter.push(text);
  });

  child.stderr?.on("end", () => {
    stderrWriter.flush();
  });

  child.once("error", (error) => {
    finalize(null, null, error);
  });

  child.once("close", (code, signal) => {
    finalize(code, signal);
  });

  return {
    ready,
    exited,
    close: async (closeOptions?: ManagedAppCloseOptions) => {
      const cancel = Boolean(closeOptions?.cancel);
      const reason =
        closeOptions?.reason ??
        (cancel ? "Open App cancelled by host." : "Open App closed by host.");
      terminateChild(
        cancel,
        cancel
          ? new HostError(reason, 130, "CANCELLED", "execution")
          : undefined,
      );
      await exited;
    },
  };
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
  const pollIntervalMs = options.pollIntervalMs ?? 200;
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

  const cancelState: { exitCode: number | null; requested: boolean } = {
    exitCode: null,
    requested: false,
  };

  const requestCancel = (code: number) => {
    if (cancelState.requested) return;
    cancelState.requested = true;
    cancelState.exitCode = code;
    void client.sessions.close(sessionId, { save: false }).catch(() => {});
  };

  const onSigInt = () => {
    requestCancel(130);
  };
  const onSigTerm = () => {
    requestCancel(143);
  };
  const onAbort = () => {
    requestCancel(130);
  };

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      const inspected = await client.sessions.inspect(sessionId);
      const session = inspected.session;
      if (
        session.status === "finished" ||
        session.status === "crashed" ||
        session.status === "interrupted" ||
        session.status === "disconnected"
      ) {
        const saved = Boolean(session.saved);
        const outputCid = session.outputCid ?? null;
        if (saved && outputCid) {
          options.onOutputCid?.(outputCid);
        }
        const exitCode =
          cancelState.exitCode !== null
            ? cancelState.exitCode
            : session.status !== "finished"
              ? 1
              : 0;
        return {
          sessionId,
          browserHostUrl,
          status:
            session.status === "finished"
              ? "finished"
              : session.status === "interrupted"
                ? "interrupted"
                : session.status === "disconnected"
                  ? "disconnected"
                  : "crashed",
          saved,
          outputCid,
          exitCode,
        };
      }
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, pollIntervalMs),
      );
    }
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
