import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_ALIAS, LOCAL_SWARM_URL } from "./config.js";
import type { DaemonApiHandler } from "./daemon.js";
import {
  DaemonService,
  KeyedMutex,
  createDaemonApiHandler,
} from "./daemon-api.js";
import { createDaemonBrowserHostHandler } from "./daemon-browser-host.js";
import { DaemonMcpServer, createDaemonMcpHandler } from "./daemon-mcp.js";
import {
  DaemonTelemetry,
  extractRequestId,
  telemetryLogFilename,
} from "./daemon-telemetry.js";
import {
  DaemonLogBuffer,
  emptySyncState,
  redactDaemonText,
  type DaemonStatusSnapshot,
  type DaemonSwarmStatus,
  type DaemonSyncState,
  type DaemonSyncSummary,
} from "./daemon-ui.js";
import { HostError, message } from "./errors.js";
import { State } from "./state.js";
import {
  LOCAL_SWARM_NAME,
  buildHubSwarmStatuses,
  type SwarmContext,
} from "./swarm.js";
import { privateDirectory, withPrivateLock } from "./swarm-files.js";

async function raceAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function normalizeBrowserOperation(pathname: string): string {
  if (pathname.startsWith("/ui/sessions/")) {
    const rest = pathname.slice("/ui/sessions/".length);
    const slash = rest.indexOf("/");
    return slash >= 0
      ? `/ui/sessions/:id${rest.slice(slash)}`
      : "/ui/sessions/:id";
  }
  if (pathname.startsWith("/ui/r/")) return "/ui/r/:token";
  if (pathname.startsWith("/ui/s/")) return "/ui/s/:grant/*";
  if (pathname.startsWith("/ui/preview/thumbnail/")) {
    return "/ui/preview/thumbnail/:id";
  }
  if (pathname.startsWith("/ui/preview/snapshot/")) {
    return "/ui/preview/snapshot/:id";
  }
  return pathname || "/";
}

export async function swarmDaemon(
  context: SwarmContext,
  signal: AbortSignal,
  synchronize?: (
    context: SwarmContext,
    url: string,
    report?: (summary: DaemonSyncSummary) => void,
  ) => Promise<DaemonSyncSummary | void>,
): Promise<void> {
  const bootStartMs = performance.now();
  const formatBootPhase = (phase: string): string =>
    `[daemon-boot] pid=${String(process.pid)} phase=${phase} elapsedMs=${String(Math.max(0, Math.round(performance.now() - bootStartMs)))}`;
  context.diagnostic?.(formatBootPhase("lifetime_lock_wait"));
  const lock = await privateDirectory(context.stateDir, "swarm-daemon");
  await withPrivateLock(
    lock,
    async () => {
      const startedAt = new Date().toISOString();
      const logBuffer = new DaemonLogBuffer();
      let uiUrl = "";
      let daemonToken: string | undefined;
      let localSync: DaemonSyncState = emptySyncState();
      let nextLocalSync = Date.now() + (context.syncInterval ?? 60) * 1000;
      let collectRuntimeSecrets: () => readonly string[] = () => [];
      const collectSecrets = (): (string | undefined)[] => [
        context.identity?.privateKey,
        daemonToken,
        ...collectRuntimeSecrets(),
      ];
      const emitDiagnostic = (text: string) => {
        const safe = redactDaemonText(text, collectSecrets());
        logBuffer.push(safe, collectSecrets());
        context.diagnostic?.(safe);
      };
      emitDiagnostic(formatBootPhase("lifetime_lock_acquired"));
      const telemetry = new DaemonTelemetry({
        env: context.env,
        logPath: join(context.stateDir, "swarm-daemon", telemetryLogFilename),
        secrets: () => collectSecrets(),
      });
      emitDiagnostic(formatBootPhase("state_store_init_start"));
      const ownsDaemonState = !context.state;
      const daemonState =
        context.state ??
        new State(context.stateDir, context.env, (db) =>
          telemetry.wrapDatabase(db, "state"),
        );
      const baseStoreConfig =
        context.storeConfig ?? context.store.configuration;
      const daemonStore = new IpfsStore({
        ...baseStoreConfig,
        onCoordinationEvent: (event) => {
          telemetry.recordCoordination(event);
        },
        onSqlEvent: (event) => {
          telemetry.recordSql(event);
        },
      });
      emitDiagnostic(formatBootPhase("state_store_init_done"));
      const inProcessMutex = context.inProcessMutex ?? new KeyedMutex();
      const daemonContext: SwarmContext = {
        ...context,
        state: daemonState,
        store: daemonStore,
        inProcessMutex,
      };
      const redact = (error: string | null): string | null =>
        error === null ? null : redactDaemonText(error, collectSecrets());
      const wakeState = { wakeRequested: false };
      let wakeSleep: (() => void) | undefined;
      const wakeDaemonLoop = () => {
        nextLocalSync = 0;
        wakeState.wakeRequested = true;
        const resolveWake = wakeSleep;
        wakeSleep = undefined;
        resolveWake?.();
      };
      emitDiagnostic(formatBootPhase("service_init_start"));
      const daemonService = await DaemonService.create({
        stateDir: context.stateDir,
        env: context.env,
        state: daemonState,
        store: daemonStore,
        allowStoreGatewayReconfiguration: true,
        telemetry,
        inProcessMutex,
        diagnostic: emitDiagnostic,
        ensureDaemon: () => {
          wakeDaemonLoop();
          return Promise.resolve();
        },
        onSwarmChange: wakeDaemonLoop,
        ...(context.fetch ? { fetch: context.fetch } : {}),
      });
      emitDiagnostic(formatBootPhase("service_init_done"));
      collectRuntimeSecrets = () => daemonService.collectRuntimeSecrets();
      const shutdownController = new AbortController();
      const shutdownRequested = () => shutdownController.signal.aborted;
      const effectiveSignal = AbortSignal.any([
        signal,
        shutdownController.signal,
      ]);
      const buildStatusSnapshot = (): DaemonStatusSnapshot => {
        const now = Date.now();
        const swarms: DaemonSwarmStatus[] = [
          {
            transport: "local",
            url: LOCAL_SWARM_URL,
            alias: LOCAL_SWARM_ALIAS,
            name: LOCAL_SWARM_NAME,
            swarmId: null,
            owner: null,
            knownAuthorityEpoch: null,
            lastSeq: null,
            lastHeadCid: localSync.headCid,
            running: true,
            updatedAt: localSync.lastAttemptAt,
            verifiedAt: localSync.lastSuccessAt,
            error: redact(localSync.error),
            health: null,
            sync: {
              ...localSync,
              error: redact(localSync.error),
              skills: {
                ...localSync.skills,
                error: redact(localSync.skills.error),
              },
              typeSkills: {
                ...localSync.typeSkills,
                error: redact(localSync.typeSkills.error),
              },
              templates: {
                ...localSync.templates,
                error: redact(localSync.templates.error),
              },
              registry: {
                ...localSync.registry,
                error: redact(localSync.registry.error),
              },
            },
          },
          ...buildHubSwarmStatuses(context.stateDir, redact),
        ];
        return {
          v: 1,
          pid: process.pid,
          stateDir: resolve(context.stateDir),
          startedAt,
          updatedAt: new Date(now).toISOString(),
          uiUrl,
          listen: "loopback",
          syncInterval: context.syncInterval ?? 60,
          swarms,
          logs: logBuffer.entries(),
          observability: telemetry.snapshot(collectSecrets()),
        };
      };
      const daemonMcpServer = new DaemonMcpServer({
        backend: daemonService.createMcpBackend(),
        telemetry,
      });
      const rawBrowserHostHandler = createDaemonBrowserHostHandler(
        daemonService.sessionRegistry,
        {
          previewRegistry: daemonService.previewThumbnailRegistry,
          resolvePreviewCid: (cid, opts) =>
            daemonService.resolvePreviewCid(cid, opts),
        },
      );
      const browserHostHandler: DaemonApiHandler = (request, response) => {
        const pathname = (request.url ?? "/").split("?", 1)[0] ?? "/";
        const method = (request.method ?? "GET").toUpperCase();
        const requestId = extractRequestId(request.headers);
        return telemetry.runWithContext(
          {
            source: "browser",
            operation: `${method} ${normalizeBrowserOperation(pathname)}`,
            ...(requestId ? { requestId } : {}),
          },
          () => rawBrowserHostHandler(request, response),
        );
      };
      emitDiagnostic(formatBootPhase("listen_publish_start"));
      const closeReadiness = await context.daemonReady?.(
        buildStatusSnapshot,
        ({ port, url }) => {
          uiUrl = url;
          daemonService.setDaemonPort(port);
        },
        {
          onEndpoint: (info) => {
            daemonToken = info.token;
          },
          apiHandler: createDaemonApiHandler(daemonService),
          mcpHandler: createDaemonMcpHandler(daemonMcpServer),
          browserHostHandler,
          onShutdown: () => {
            shutdownController.abort(
              new HostError(
                "Daemon shutdown requested.",
                0,
                "SHUTDOWN",
                "daemon",
              ),
            );
          },
          hasActiveWork: () =>
            daemonService.hasActiveWork() ||
            daemonMcpServer.hasActiveViewports(),
        },
      );
      emitDiagnostic(formatBootPhase("listen_publish_done"));
      context.onShutdownController?.({
        requestShutdown: (opts) => daemonService.requestShutdown(opts),
        stop: () => {
          shutdownController.abort(
            new HostError(
              "Daemon shutdown requested.",
              0,
              "SHUTDOWN",
              "daemon",
            ),
          );
        },
      });
      emitDiagnostic(
        `IPAB daemon running in foreground; Ctrl-C stops daemon.${uiUrl ? ` Status UI: ${uiUrl}` : ""}`,
      );
      try {
        while (!effectiveSignal.aborted) {
          if (synchronize && Date.now() >= nextLocalSync) {
            const attemptAt = new Date().toISOString();
            localSync.lastAttemptAt = attemptAt;
            let reported: DaemonSyncSummary | undefined;
            try {
              const summary = await telemetry.runWithContext(
                {
                  source: "daemon-bg",
                  operation: "swarm-sync",
                  swarm: LOCAL_SWARM_ALIAS,
                },
                () =>
                  raceAbort(
                    synchronize(daemonContext, LOCAL_SWARM_URL, (partial) => {
                      reported = partial;
                    }),
                    effectiveSignal,
                  ),
              );
              const applied = summary ?? reported;
              localSync = {
                ...localSync,
                ...(applied ?? {}),
                lastAttemptAt: attemptAt,
                lastSuccessAt: new Date().toISOString(),
                status: "ok",
                error: null,
              };
            } catch (cause) {
              if (shutdownController.signal.aborted) break;
              signal.throwIfAborted();
              const detail = message(cause);
              emitDiagnostic(
                `[${LOCAL_SWARM_ALIAS}] Swarm sync failed; will retry next interval: ${detail}`,
              );
              localSync = {
                ...localSync,
                ...(reported ?? {}),
                lastAttemptAt: attemptAt,
                status: "error",
                error: redact(detail),
              };
            } finally {
              nextLocalSync = Date.now() + (context.syncInterval ?? 60) * 1000;
              localSync.nextSyncAt = new Date(nextLocalSync).toISOString();
            }
          }
          if (shutdownRequested()) break;
          signal.throwIfAborted();
          if (wakeState.wakeRequested) {
            wakeState.wakeRequested = false;
            continue;
          }
          const sleepController = new AbortController();
          const onWake = () => {
            sleepController.abort();
          };
          wakeSleep = onWake;
          try {
            const nextSyncDelay = synchronize
              ? Math.max(0, nextLocalSync - Date.now())
              : Infinity;
            await delay(Math.min(30_000, nextSyncDelay), undefined, {
              signal: AbortSignal.any([
                effectiveSignal,
                sleepController.signal,
              ]),
            });
          } catch {
            if (shutdownRequested()) break;
            signal.throwIfAborted();
          } finally {
            if (wakeSleep === onWake) wakeSleep = undefined;
            wakeState.wakeRequested = false;
          }
        }
      } finally {
        context.onShutdownController?.(null);
        (
          closeReadiness as
            ((() => Promise<void>) & { beginShutdown?: () => void }) | undefined
        )?.beginShutdown?.();
        try {
          try {
            await daemonMcpServer.close().catch(() => {});
            await daemonService.close();
          } finally {
            try {
              await telemetry.flush();
            } finally {
              try {
                await daemonStore.close();
              } finally {
                if (ownsDaemonState) daemonState.close();
              }
            }
          }
        } finally {
          await closeReadiness?.();
        }
      }
    },
    signal,
    80,
  );
}
