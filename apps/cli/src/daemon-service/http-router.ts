import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import { resolveLocalBundleInput } from "../authoring.js";
import { classifyOpenDocumentTarget } from "../open-document-target.js";
import {
  configKey,
  effectiveConfig,
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  parseValue,
  visibleConfig,
  type ConfigValue,
} from "../config.js";
import { setDaemonShutdownAccepted } from "../daemon.js";
import type { DaemonHubManager } from "../daemon-hub.js";
import type { DaemonNdjsonFrame } from "../daemon-protocol.js";
import {
  isSessionStatus,
  isSessionTerminal,
  SessionRegistryError,
  type DaemonShutdownResult,
  type SessionDetail,
  type SessionMode,
  type SessionRegistry,
  type SessionStatus,
} from "../daemon-session-registry.js";
import {
  extractRequestId,
  REQUEST_ID_HEADER,
  type DaemonTelemetry,
} from "../daemon-telemetry.js";
import { HostError, syntax } from "../errors.js";
import { describeShutdownTimeoutPhase } from "../shutdown-negotiation.js";
import { recoverInactive } from "../history.js";
import type { HubSwarmEntry } from "../hub-store.js";
import { logFiles } from "../logs.js";
import type {
  SessionNoteHistoryOrder,
  SessionNoteHistoryParams,
  SessionNoteHistoryResponse,
  SessionNoteResponse,
  SetSessionNoteResult,
} from "../session-note.js";
import { getBundle, readBundleFiles } from "../get.js";
import {
  expectedFilesFromEntries,
  manageSkills,
  syncDaemonSkills,
} from "../skills.js";
import { listHubGlobalSkills } from "./hub-catalog.js";
import type { RunRecord, State } from "../state.js";
import {
  accountProfile,
  inspectSwarmStatus,
  retiredLegacySwarmError,
  swarmHeader,
  swarmMembers,
  swarmMeta,
  type SwarmContext,
} from "../swarm.js";
import {
  decodePathSegment,
  errorToPayload,
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStringArray,
  readJsonBody,
  requireString,
  requireSwarmParam,
  storeFactoryFor,
  type ActiveRunSession,
  type DaemonCardPreviewBatchItem,
} from "./helpers.js";

export interface DaemonHttpRouterHost {
  readonly stateDir: string;
  readonly startedAt: string;
  readonly env: NodeJS.ProcessEnv;
  readonly state: State;
  readonly telemetry: DaemonTelemetry;
  readonly hubManager: DaemonHubManager;
  readonly sessionRegistry: SessionRegistry;
  readonly activeRuns: Map<string, ActiveRunSession>;
  readonly activeRequests: Map<AbortController, Promise<void>>;
  readonly daemonPort: number | null;
  readonly onSwarmChange: ((url?: string) => void) | undefined;
  rememberRuntimeSecret(value: string | undefined): void;
  getStore(): Promise<IpfsStore>;
  applyStoreGatewayConfig(
    change:
      | { readonly action: "set"; readonly value: ConfigValue }
      | { readonly action: "reset" },
  ): Promise<void>;
  requestShutdown(options?: {
    readonly force?: boolean;
  }): Promise<DaemonShutdownResult>;
  effectiveItems(options?: {
    includeSecrets?: boolean;
  }): ReturnType<typeof effectiveConfig>;
  createSwarmContext(
    diagnostic?: (text: string) => void,
    options?: { forceRefresh?: boolean | undefined; includeSecrets?: boolean },
  ): Promise<SwarmContext>;
  finishSwarmContext(ctx: SwarmContext): Promise<void>;
  withSwarmContext<T>(
    fn: (ctx: SwarmContext) => Promise<T>,
    diagnostic?: (text: string) => void,
    options?: { forceRefresh?: boolean; includeSecrets?: boolean },
  ): Promise<T>;
  handleBundleCardPreviews(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<{ readonly items: readonly DaemonCardPreviewBatchItem[] }>;
  handleStoreInspect(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleStoreImport(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleStoreExport(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleSwarmAppsList(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleSwarmAppsInspect(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleSwarmAppsSet(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleSwarmAppsRm(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleSwarmBindingsList(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleSwarmBindingsInspect(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleBindingResolve(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  listUnifiedSessions(query?: {
    readonly all?: boolean;
    readonly includeArchived?: boolean;
    readonly includeCrashed?: boolean;
    readonly status?: SessionStatus;
    readonly app?: string;
    readonly since?: string;
    readonly until?: string;
    readonly limit?: number;
    readonly before?: string;
  }): {
    readonly sessionStatusVersion: 2;
    readonly sessions: readonly Record<string, unknown>[];
    readonly nextBefore: string | null;
  };
  getSessionNote(id: string): SessionNoteResponse;
  setSessionNote(
    id: string,
    rawNote: unknown,
    rawExpectedNoteVersion: unknown,
  ): Promise<SetSessionNoteResult>;
  getSessionNoteHistory(
    id: string,
    params?: SessionNoteHistoryParams,
  ): SessionNoteHistoryResponse;
  inspectUnifiedSession(id: string): Promise<{
    readonly session: SessionDetail | Record<string, unknown>;
    readonly tools: readonly unknown[];
    readonly views: readonly unknown[];
    readonly run?: RunRecord;
  }>;
  handleSessionsRemove(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  resolveTargetSwarm(ref: string): Promise<
    | { readonly kind: "local"; readonly url: string }
    | {
        readonly kind: "hub";
        readonly entry: HubSwarmEntry;
        readonly url: string;
      }
    | { readonly kind: "legacy"; readonly url: string }
  >;
  handleSwarmFsCatStream(
    body: Record<string, unknown>,
    response: ServerResponse,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<void>;
  handleSwarmFsLs(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleSwarmFsStat(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleSwarmFsSet(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal: AbortSignal,
  ): Promise<unknown>;
  handleSwarmFsRm(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleSwarmSearch(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleSwarmGovernance(
    action: string,
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleRunPrepare(
    body: Record<string, unknown>,
    signal: AbortSignal,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleRunIpc(
    runId: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
  handleRunChannelOpen(
    runId: string,
    body: Record<string, unknown>,
  ): Promise<unknown>;
  handleRunChannelStream(
    runId: string,
    channelId: string,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void>;
  handleRunChannelMessage(
    runId: string,
    channelId: string,
    body: Record<string, unknown>,
  ): { readonly ok: true };
  handleRunChannelClose(
    runId: string,
    channelId: string,
    body: Record<string, unknown>,
  ): { readonly ok: true };
  handleRunFinish(
    runId: string,
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleRunCancel(
    runId: string,
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
  handleRunsList(body: Record<string, unknown>): unknown;
  handleRunsRemove(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
}

type MatchedDaemonRoute = {
  pattern: string;
  params: Record<string, string>;
  swarmParam?: string;
  handler: (ctx: {
    method: string;
    pathname: string;
    searchParams: URLSearchParams;
    params: Record<string, string>;
    body: Record<string, unknown>;
    signal: AbortSignal;
    diagnostic: (text: string, progress?: boolean) => void;
  }) => unknown;
};

export class DaemonHttpRouter {
  constructor(private readonly ctx: DaemonHttpRouterHost) {}

  private effectiveCanonicalConsoleCid(): string | null {
    const item = this.ctx
      .effectiveItems({ includeSecrets: false })
      .find((entry) => entry.key === "console.cid");
    if (typeof item?.value !== "string") return null;
    const trimmed = item.value.trim();
    if (!trimmed) return null;
    try {
      return CID.parse(trimmed).toV1().toString();
    } catch {
      return trimmed;
    }
  }

  async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    const requestId = extractRequestId(request.headers) ?? randomUUID();
    if (!response.headersSent) {
      response.setHeader(REQUEST_ID_HEADER, requestId);
    }
    const method = (request.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    const isFsCatStream = method === "POST" && pathname === "/v1/swarms/fs/cat";
    const isDaemonShutdown =
      method === "POST" && pathname === "/v1/daemon/shutdown";
    const channelStreamMatch =
      method === "GET"
        ? /^\/v1\/runs\/([^/]+)\/channels\/([^/]+)\/stream$/.exec(pathname)
        : null;
    const isChannelStream = channelStreamMatch !== null;
    let route: ReturnType<DaemonHttpRouter["matchRoute"]> | undefined;
    if (!isFsCatStream && !isChannelStream) {
      try {
        route = this.matchRoute(method, pathname);
      } catch (cause) {
        const { status, payload } = errorToPayload(cause);
        response.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify(payload));
        return true;
      }
      if (!route) return false;
    }

    const acceptsNdjson = (request.headers.accept ?? "")
      .toLowerCase()
      .includes("application/x-ndjson");

    const controller = new AbortController();
    response.on("close", () => {
      if (!response.writableEnded && !controller.signal.aborted) {
        controller.abort(
          new HostError("Client disconnected.", 130, "CANCELLED", "daemon"),
        );
      }
    });

    let finishRequest!: () => void;
    const done = new Promise<void>((resolveDone) => {
      finishRequest = resolveDone;
    });
    this.ctx.activeRequests.set(controller, done);

    const MAX_NDJSON_DIAGNOSTIC_BUFFER_BYTES = 256 * 1024;
    let body: Record<string, unknown> = {};
    let ndjsonStarted = false;
    const writeNdjson = (frame: DaemonNdjsonFrame) => {
      if (response.writableEnded || response.destroyed) return;
      if (
        frame.type === "diagnostic" &&
        response.writableNeedDrain &&
        response.writableLength >= MAX_NDJSON_DIAGNOSTIC_BUFFER_BYTES
      ) {
        return;
      }
      if (!ndjsonStarted) {
        ndjsonStarted = true;
        response.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
      }
      response.write(`${JSON.stringify(frame)}\n`);
    };

    const emitDiagnostic = (text: string, progress?: boolean) => {
      if (acceptsNdjson) {
        writeNdjson({
          type: "diagnostic",
          text,
          ...(progress ? { progress: true } : {}),
        });
      }
    };

    try {
      if (method === "POST" || method === "PUT" || method === "PATCH") {
        body = await readJsonBody(request);
      }
      const swarmLabel =
        typeof body.swarm === "string" && body.swarm.trim()
          ? body.swarm.trim()
          : (route?.swarmParam ?? null);

      if (isChannelStream) {
        const runId = decodePathSegment(channelStreamMatch[1]!);
        const channelId = decodePathSegment(channelStreamMatch[2]!);
        await this.ctx.handleRunChannelStream(
          runId,
          channelId,
          response,
          controller.signal,
        );
        return true;
      }

      if (isFsCatStream) {
        await this.ctx.telemetry.runWithContext(
          {
            source: "cli",
            operation: "POST /v1/swarms/fs/cat",
            swarm: swarmLabel,
            requestId,
          },
          () =>
            this.ctx.handleSwarmFsCatStream(
              body,
              response,
              controller.signal,
              emitDiagnostic,
            ),
        );
        return true;
      }

      const data = await this.ctx.telemetry.runWithContext(
        {
          source: "cli",
          operation: `${method} ${route!.pattern}`,
          swarm: swarmLabel,
          requestId,
        },
        () =>
          route!.handler({
            method,
            pathname,
            searchParams: parsedUrl.searchParams,
            params: route!.params,
            body,
            signal: controller.signal,
            diagnostic: emitDiagnostic,
          }),
      );

      if (isDaemonShutdown) {
        setDaemonShutdownAccepted(response, true);
      }

      if (acceptsNdjson) {
        writeNdjson({ type: "result", data });
        response.end();
      } else if (!response.writableEnded) {
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify(data));
      }
    } catch (cause) {
      if (isDaemonShutdown) {
        setDaemonShutdownAccepted(response, false);
      }
      const { status, payload } = errorToPayload(cause);
      if (acceptsNdjson) {
        writeNdjson({ type: "error", ...payload });
        if (!response.writableEnded) response.end();
      } else if (!response.headersSent) {
        response.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(JSON.stringify(payload));
      } else if (!response.writableEnded) {
        response.destroy(cause instanceof Error ? cause : undefined);
      }
    } finally {
      this.ctx.activeRequests.delete(controller);
      finishRequest();
    }

    return true;
  }

  private matchRoute(
    method: string,
    pathname: string,
  ): MatchedDaemonRoute | null {
    return (
      this.matchStoreRoutes(method, pathname) ??
      this.matchSwarmAndDaemonRoutes(method, pathname) ??
      this.matchRunRoutes(method, pathname) ??
      this.matchHostRoutes(method, pathname) ??
      this.matchSessionRoutes(method, pathname)
    );
  }

  private matchStoreRoutes(
    method: string,
    pathname: string,
  ): MatchedDaemonRoute | null {
    // 1. /v1/store/* & /v1/bundles/*
    if (method === "POST" && pathname === "/v1/bundles/card-previews") {
      return {
        pattern: "/v1/bundles/card-previews",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.ctx.handleBundleCardPreviews(body, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/store/inspect") {
      return {
        pattern: "/v1/store/inspect",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.ctx.handleStoreInspect(body, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/store/import") {
      return {
        pattern: "/v1/store/import",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.ctx.handleStoreImport(body, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/store/export") {
      return {
        pattern: "/v1/store/export",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.ctx.handleStoreExport(body, signal, diagnostic),
      };
    }
    if (method === "GET" && pathname === "/v1/store/usage") {
      return {
        pattern: "/v1/store/usage",
        params: {},
        handler: async () => (await this.ctx.getStore()).usage(),
      };
    }
    if (method === "POST" && pathname === "/v1/store/gc") {
      return {
        pattern: "/v1/store/gc",
        params: {},
        handler: async () => {
          const store = await this.ctx.getStore();
          await recoverInactive(this.ctx.state, storeFactoryFor(store));
          const [storeGc, hubCacheGc] = await Promise.all([
            store.gc(),
            this.ctx.hubManager.gcCache().catch(() => ({
              removedBlocks: 0,
              reclaimedBytes: 0,
              retainedBlocks: 0,
              retainedBytes: 0,
            })),
          ]);
          return {
            removedBlocks: storeGc.removedBlocks + hubCacheGc.removedBlocks,
            reclaimedBytes: storeGc.reclaimedBytes + hubCacheGc.reclaimedBytes,
            hubCache: hubCacheGc,
          };
        },
      };
    }

    // 2. /v1/swarms/*
    return null;
  }

  private matchSwarmAndDaemonRoutes(
    method: string,
    pathname: string,
  ): MatchedDaemonRoute | null {
    if (method === "GET" && pathname === "/v1/swarms") {
      return {
        pattern: "/v1/swarms",
        params: {},
        handler: async () => {
          const hubSwarms = await this.ctx.hubManager.list();
          return {
            swarms: [
              {
                cid: LOCAL_SWARM_URL,
                url: LOCAL_SWARM_URL,
                alias: LOCAL_SWARM_ALIAS,
                local: true,
                kind: "local" as const,
              },
              ...this.ctx.state.swarms().map((entry) => ({
                ...entry,
                url: entry.cid,
                kind: entry.local ? ("local" as const) : ("legacy" as const),
              })),
              ...hubSwarms.map((entry) => ({
                cid: entry.url,
                url: entry.url,
                alias: entry.alias,
                local: false,
                hub: true as const,
                kind: "hub" as const,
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
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/hub/join") {
      return {
        pattern: "/v1/swarms/hub/join",
        params: {},
        handler: async ({ body }) => {
          const url = requireString(body, "url");
          const owner = requireString(body, "owner");
          const name = optionalString(body, "name");
          const note = optionalString(body, "note");
          const joinCode = optionalString(body, "joinCode");
          this.ctx.rememberRuntimeSecret(joinCode);
          const alias = optionalString(body, "alias");
          const swarmId = optionalString(body, "swarmId");
          const result = await this.ctx.hubManager.join({
            url,
            owner,
            ...(name !== undefined ? { name } : {}),
            ...(note !== undefined ? { note } : {}),
            ...(joinCode !== undefined ? { joinCode } : {}),
            ...(alias !== undefined ? { alias } : {}),
            ...(swarmId !== undefined ? { swarmId } : {}),
          });
          this.ctx.onSwarmChange?.(result.url);
          return result;
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/hub/connect") {
      return {
        pattern: "/v1/swarms/hub/connect",
        params: {},
        handler: async ({ body, signal }) => {
          const url = requireString(body, "url");
          const owner = requireString(body, "owner");
          const alias = optionalString(body, "alias");
          const swarmId = optionalString(body, "swarmId");
          const result = await this.ctx.hubManager.connect({
            url,
            owner,
            ...(alias !== undefined ? { alias } : {}),
            ...(swarmId !== undefined ? { swarmId } : {}),
            signal,
          });
          this.ctx.onSwarmChange?.(result.url);
          return result;
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/hub/profile") {
      return {
        pattern: "/v1/swarms/hub/profile",
        params: {},
        handler: async ({ body }) => {
          const swarm = requireSwarmParam(body);
          const name =
            optionalString(body, "name") ?? optionalString(body, "displayName");
          const description =
            optionalString(body, "description") ?? optionalString(body, "bio");
          if (!name) {
            syntax("Hub Swarm profile update requires name (or displayName).");
          }
          return this.ctx.hubManager.updateProfile(swarm, {
            name,
            ...(description !== undefined ? { description } : {}),
          });
        },
      };
    }
    if (method === "GET" && pathname === "/v1/swarms/identity") {
      return {
        pattern: "/v1/swarms/identity",
        params: {},
        handler: ({ diagnostic }) =>
          this.ctx.withSwarmContext((ctx) => accountProfile(ctx), diagnostic, {
            includeSecrets: false,
          }),
      };
    }
    if (
      method === "GET" &&
      pathname.startsWith("/v1/swarms/") &&
      pathname.endsWith("/meta")
    ) {
      const encodedRef = pathname.slice(
        "/v1/swarms/".length,
        pathname.length - "/meta".length,
      );
      if (!encodedRef || encodedRef.includes("/")) return null;
      const ref = decodePathSegment(encodedRef);
      if (!ref) return null;
      return {
        pattern: "/v1/swarms/:ref/meta",
        params: { ref },
        swarmParam: ref,
        handler: async ({ diagnostic, searchParams, signal }) => {
          const refresh = searchParams.get("refresh") === "true";
          const target = await this.ctx.resolveTargetSwarm(ref);
          if (target.kind === "hub") {
            return this.ctx.hubManager.meta(target.entry.alias, {
              refresh,
              signal,
            });
          }
          const url = target.url;
          return this.ctx.withSwarmContext(
            async (ctx) => {
              const header = await swarmHeader(ctx, url, refresh);
              const meta = await swarmMeta(ctx, header);
              return {
                swarm: url,
                headCid: header.head.root,
                stateCid: header.stateCid,
                meta,
              };
            },
            diagnostic,
            { forceRefresh: refresh },
          );
        },
      };
    }
    if (method === "POST" && pathname === "/v1/daemon/shutdown") {
      return {
        pattern: "/v1/daemon/shutdown",
        params: {},
        handler: async ({ body }) => {
          const force = optionalBoolean(body, "force") ?? false;
          const res = await this.ctx.requestShutdown({ force });
          if (!res.accepted) {
            const allBlocking = [
              ...res.rejectedSessions,
              ...res.timedOutSessions,
            ];
            const summary = allBlocking
              .map(
                (item) =>
                  `${item.sessionId} (${item.appCode ?? item.outcome}: ${item.appReason ?? "no reason"})`,
              )
              .join("; ");
            throw new SessionRegistryError(
              "DAEMON_SHUTDOWN_REJECTED",
              `Daemon shutdown deferred because ${String(allBlocking.length)} session(s) rejected or timed out graceful shutdown: ${summary}. Resolve them or run "ipab daemon stop --force".`,
              {
                rejectedSessions: res.rejectedSessions,
                timedOutSessions: res.timedOutSessions,
              },
            );
          }
          return { ok: true };
        },
      };
    }
    if (method === "GET" && pathname === "/v1/daemon/status") {
      return {
        pattern: "/v1/daemon/status",
        params: {},
        handler: async ({ signal }) => {
          const allSessions = this.ctx.sessionRegistry.snapshotSessions({
            includeFinished: true,
          });
          const activeSessions = allSessions.filter(
            (s) => !isSessionTerminal(s.status),
          ).length;
          const startedAtMs = Date.parse(this.ctx.startedAt);
          const pressure = await this.ctx.sessionRegistry.getPressureSnapshot({
            sampleMemory: false,
            signal,
          });
          return {
            running: true,
            pid: process.pid,
            port: this.ctx.daemonPort ?? 0,
            stateDir: this.ctx.stateDir,
            startedAt: this.ctx.startedAt,
            uptimeMs: Number.isFinite(startedAtMs)
              ? Math.max(0, Date.now() - startedAtMs)
              : 0,
            activeSessions,
            totalSessions: allSessions.length,
            swarmsCount: this.ctx.state.allSwarms().length,
            maxSessions: pressure.maxSessions,
            activeSlots: pressure.activeSlots,
            normalActiveSlots: pressure.normalActiveSlots,
            managementSlotInUse: pressure.consoleReservedActive,
            consoleReservedActive: pressure.consoleReservedActive,
            tierCounts: pressure.tierCounts,
            memoryPressure: pressure.memoryPressure,
            recentReclaimsCount: pressure.recentReclaims.length,
            recentReclaims: pressure.recentReclaims,
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/remove") {
      return {
        pattern: "/v1/swarms/remove",
        params: {},
        handler: async ({ body }) => {
          const swarm = requireSwarmParam(body);
          const hubEntry = await this.ctx.hubManager.resolve(swarm);
          if (hubEntry) {
            const removed = await this.ctx.hubManager.remove(hubEntry.alias);
            const currentDefault = this.ctx.state.config({
              includeSecrets: false,
            })["swarm.default"];
            if (currentDefault === hubEntry.url) {
              this.ctx.state.resetConfig("swarm.default");
            }
            this.ctx.onSwarmChange?.();
            return {
              removed: removed?.removed ?? hubEntry.alias,
              hub: true,
              savedCurrent:
                this.ctx.state.config({ includeSecrets: false })[
                  "swarm.default"
                ] ?? null,
            };
          }
          const removed = this.ctx.state.removeSwarm(swarm);
          this.ctx.onSwarmChange?.();
          return {
            removed,
            savedCurrent:
              this.ctx.state.config({ includeSecrets: false })[
                "swarm.default"
              ] ?? null,
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/fs/ls") {
      return {
        pattern: "/v1/swarms/fs/ls",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.ctx.handleSwarmFsLs(body, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/fs/stat") {
      return {
        pattern: "/v1/swarms/fs/stat",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.ctx.handleSwarmFsStat(body, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/fs/set") {
      return {
        pattern: "/v1/swarms/fs/set",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.ctx.handleSwarmFsSet(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/fs/rm") {
      return {
        pattern: "/v1/swarms/fs/rm",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.ctx.handleSwarmFsRm(body, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/search") {
      return {
        pattern: "/v1/swarms/search",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.ctx.handleSwarmSearch(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/members") {
      return {
        pattern: "/v1/swarms/members",
        params: {},
        handler: async ({ body, diagnostic, signal }) => {
          const swarm = requireSwarmParam(body);
          const target = await this.ctx.resolveTargetSwarm(swarm);
          if (target.kind === "hub") {
            return this.ctx.hubManager.members(target.entry.alias, { signal });
          }
          const url = target.url;
          const refresh = optionalBoolean(body, "refresh");
          const ctx = await this.ctx.createSwarmContext(diagnostic, {
            forceRefresh: refresh,
            includeSecrets: false,
          });
          try {
            return await swarmMembers(ctx, url, refresh ?? false);
          } finally {
            await this.ctx.finishSwarmContext(ctx);
          }
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/status") {
      return {
        pattern: "/v1/swarms/status",
        params: {},
        handler: async ({ body, diagnostic, signal }) => {
          const swarm = requireSwarmParam(body);
          const target = await this.ctx.resolveTargetSwarm(swarm);
          const refresh = optionalBoolean(body, "refresh");
          if (target.kind === "hub") {
            return this.ctx.hubManager.status(target.entry.alias, {
              ...(refresh !== undefined ? { refresh } : {}),
              signal,
            });
          }
          const url = target.url;
          const ctx = await this.ctx.createSwarmContext(diagnostic, {
            forceRefresh: refresh,
            includeSecrets: false,
          });
          try {
            const status = await inspectSwarmStatus(ctx, url, refresh ?? false);
            let meta: unknown = null;
            try {
              const header = await swarmHeader(ctx, url, false);
              meta = await swarmMeta(ctx, header);
            } catch {
              meta = null;
            }
            return { ...status, meta };
          } finally {
            await this.ctx.finishSwarmContext(ctx);
          }
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/sync") {
      return {
        pattern: "/v1/swarms/sync",
        params: {},
        handler: async ({ body, diagnostic, signal }) => {
          const swarm = requireSwarmParam(body);
          const target = await this.ctx.resolveTargetSwarm(swarm);
          if (target.kind === "hub") {
            return this.ctx.hubManager.sync(target.entry.alias, { signal });
          }
          const url = target.url;
          const ctx = await this.ctx.createSwarmContext(diagnostic, {
            forceRefresh: true,
            includeSecrets: false,
          });
          try {
            let previousHeadCid: string | null = null;
            try {
              const before = await swarmHeader(ctx, url, false);
              previousHeadCid = before.head.root;
            } catch {
              // Ignore if not cached yet.
            }
            const after = await swarmHeader(ctx, url, true);
            const headCid = after.head.root;
            return {
              swarm: url,
              previousHeadCid,
              headCid,
              updated: previousHeadCid !== headCid,
            };
          } finally {
            await this.ctx.finishSwarmContext(ctx);
          }
        },
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/apps/list") {
      return {
        pattern: "/v1/swarms/apps/list",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.ctx.handleSwarmAppsList(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/apps/inspect") {
      return {
        pattern: "/v1/swarms/apps/inspect",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.ctx.handleSwarmAppsInspect(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/apps/set") {
      return {
        pattern: "/v1/swarms/apps/set",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.ctx.handleSwarmAppsSet(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/apps/rm") {
      return {
        pattern: "/v1/swarms/apps/rm",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.ctx.handleSwarmAppsRm(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/bindings/list") {
      return {
        pattern: "/v1/swarms/bindings/list",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.ctx.handleSwarmBindingsList(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/bindings/inspect") {
      return {
        pattern: "/v1/swarms/bindings/inspect",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.ctx.handleSwarmBindingsInspect(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/bindings/resolve") {
      return {
        pattern: "/v1/swarms/bindings/resolve",
        params: {},
        handler: ({ body, diagnostic, signal }) =>
          this.ctx.handleBindingResolve(body, diagnostic, signal),
      };
    }
    if (method === "POST" && pathname === "/v1/swarms/update") {
      return {
        pattern: "/v1/swarms/update",
        params: {},
        handler: async ({ body, signal }) => {
          const swarm = optionalString(body, "swarm");
          if (swarm) {
            const hubEntry = await this.ctx.hubManager.resolve(swarm);
            if (hubEntry) {
              return this.ctx.hubManager.sync(hubEntry.alias, { signal });
            }
          }
          throw retiredLegacySwarmError("swarm update");
        },
      };
    }
    if (method === "POST" && pathname === "/v1/get") {
      return {
        pattern: "/v1/get",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.ctx.handleStoreExport(
            { ...body, mode: "get" },
            signal,
            diagnostic,
          ),
      };
    }
    if (method === "POST" && pathname.startsWith("/v1/swarms/governance/")) {
      const action = decodePathSegment(
        pathname.slice("/v1/swarms/governance/".length),
      );
      if (!action || action.includes("/")) return null;
      return {
        pattern: "/v1/swarms/governance/:action",
        params: { action },
        handler: ({ body, diagnostic }) =>
          this.ctx.handleSwarmGovernance(action, body, diagnostic),
      };
    }

    // 3. /v1/runs/*
    return null;
  }

  private matchRunRoutes(
    method: string,
    pathname: string,
  ): MatchedDaemonRoute | null {
    if (method === "POST" && pathname === "/v1/runs/prepare") {
      return {
        pattern: "/v1/runs/prepare",
        params: {},
        handler: ({ body, signal, diagnostic }) =>
          this.ctx.handleRunPrepare(body, signal, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/runs/list") {
      return {
        pattern: "/v1/runs/list",
        params: {},
        handler: ({ body }) => this.ctx.handleRunsList(body),
      };
    }
    if (method === "POST" && pathname === "/v1/runs/remove") {
      return {
        pattern: "/v1/runs/remove",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.ctx.handleRunsRemove(body, diagnostic),
      };
    }
    if (pathname.startsWith("/v1/runs/")) {
      const rest = pathname.slice("/v1/runs/".length);
      const parts = rest.split("/");
      if (parts.length === 1 && method === "GET") {
        const runId = decodePathSegment(parts[0]!);
        return {
          pattern: "/v1/runs/:runId",
          params: { runId },
          handler: async () => {
            const resolved = this.ctx.state.resolveRunId(runId);
            const record = this.ctx.state.run(resolved);
            if (!record.log) return record;
            const logs = await logFiles(this.ctx.state.directory, record.id);
            return { ...record, logs };
          },
        };
      }
      if (parts.length === 2 && method === "POST") {
        const runId = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (sub === "ipc") {
          return {
            pattern: "/v1/runs/:runId/ipc",
            params: { runId },
            handler: ({ body, signal }) =>
              this.ctx.handleRunIpc(runId, body, signal),
          };
        }
        if (sub === "finish") {
          return {
            pattern: "/v1/runs/:runId/finish",
            params: { runId },
            handler: ({ body, diagnostic }) =>
              this.ctx.handleRunFinish(runId, body, diagnostic),
          };
        }
        if (sub === "cancel") {
          return {
            pattern: "/v1/runs/:runId/cancel",
            params: { runId },
            handler: ({ body, diagnostic }) =>
              this.ctx.handleRunCancel(runId, body, diagnostic),
          };
        }
      }
      if (parts.length === 3 && method === "POST" && parts[1] === "channels") {
        const runId = decodePathSegment(parts[0]!);
        const action = parts[2];
        if (action === "open") {
          return {
            pattern: "/v1/runs/:runId/channels/open",
            params: { runId },
            handler: ({ body }) => this.ctx.handleRunChannelOpen(runId, body),
          };
        }
      }
      if (parts.length === 4 && method === "POST" && parts[1] === "channels") {
        const runId = decodePathSegment(parts[0]!);
        const channelId = decodePathSegment(parts[2]!);
        const action = parts[3];
        if (action === "message") {
          return {
            pattern: "/v1/runs/:runId/channels/:channelId/message",
            params: { runId, channelId },
            handler: ({ body }) =>
              this.ctx.handleRunChannelMessage(runId, channelId, body),
          };
        }
        if (action === "close") {
          return {
            pattern: "/v1/runs/:runId/channels/:channelId/close",
            params: { runId, channelId },
            handler: ({ body }) =>
              this.ctx.handleRunChannelClose(runId, channelId, body),
          };
        }
      }
    }

    // 4. /v1/host/*
    return null;
  }

  private matchHostRoutes(
    method: string,
    pathname: string,
  ): MatchedDaemonRoute | null {
    if (method === "GET" && pathname === "/v1/host/config") {
      return {
        pattern: "/v1/host/config",
        params: {},
        handler: async ({ searchParams }) => {
          const keyParam = searchParams.get("key");
          const includeSecrets = searchParams.get("includeSecrets") !== "false";
          const saved = this.ctx.state.config({ includeSecrets });
          const hubSwarms = await this.ctx.hubManager.list();
          const resolveAnySwarm = (reference: string) => {
            const hub = hubSwarms.find(
              (entry) =>
                entry.alias === reference ||
                entry.url === reference ||
                entry.swarmId === reference,
            );
            if (hub) return hub.url;
            return this.ctx.state.resolveSwarm(reference);
          };
          const items = effectiveConfig(
            saved,
            { json: false, stateDir: this.ctx.stateDir },
            this.ctx.env,
            resolveAnySwarm,
          ).map(visibleConfig);
          if (keyParam) {
            const key =
              keyParam === "state-dir" ? "state-dir" : configKey(keyParam);
            const item = items.find((entry) => entry.key === key)!;
            return item;
          }
          return {
            items,
            saved: this.ctx.state.config({ includeSecrets: false }),
            stateDir: this.ctx.state.directory,
          };
        },
      };
    }
    if (pathname.startsWith("/v1/host/config/")) {
      const rawKey = decodePathSegment(
        pathname.slice("/v1/host/config/".length),
      );
      if (!rawKey) return null;
      if (method === "PUT") {
        return {
          pattern: "/v1/host/config/:key",
          params: { key: rawKey },
          handler: async ({ body }) => {
            const key = configKey(rawKey);
            const rawValue = body.value;
            if (
              rawValue !== null &&
              typeof rawValue !== "string" &&
              typeof rawValue !== "boolean" &&
              typeof rawValue !== "number"
            ) {
              syntax(
                "Config value must be a string, boolean, number, or null.",
              );
            }
            const normalized =
              key === "swarm.default" &&
              typeof rawValue === "string" &&
              rawValue !== "default"
                ? (await this.ctx.resolveTargetSwarm(rawValue)).url
                : rawValue;
            const fromString =
              optionalBoolean(body, "fromString") ??
              typeof normalized === "string";
            const parsed = parseValue(key, normalized, fromString);
            const previousConsoleCid =
              key === "console.cid"
                ? this.effectiveCanonicalConsoleCid()
                : null;
            if (key === "store.gateway") {
              await this.ctx.applyStoreGatewayConfig({
                action: "set",
                value: parsed,
              });
            } else {
              this.ctx.state.setConfig(key, parsed);
              if (key === "swarm.default") {
                await this.ctx.hubManager.clearLegacyDefaultAlias();
              }
            }
            if (
              key === "console.cid" &&
              this.effectiveCanonicalConsoleCid() !== previousConsoleCid
            ) {
              this.ctx.sessionRegistry.revokePreviewViewGrants();
            }
            const updated = this.ctx
              .effectiveItems()
              .find((entry) => entry.key === key)!;
            const savedVisible = visibleConfig({
              key,
              value: parsed,
              source: "user",
            });
            return {
              ...savedVisible,
              effectiveSource: updated.source,
              effectiveValue: visibleConfig(updated).value,
            };
          },
        };
      }
      if (method === "DELETE") {
        return {
          pattern: "/v1/host/config/:key",
          params: { key: rawKey },
          handler: async () => {
            const key = configKey(rawKey);
            const previousConsoleCid =
              key === "console.cid"
                ? this.effectiveCanonicalConsoleCid()
                : null;
            if (key === "store.gateway") {
              await this.ctx.applyStoreGatewayConfig({ action: "reset" });
            } else {
              this.ctx.state.resetConfig(key);
            }
            if (
              key === "console.cid" &&
              this.effectiveCanonicalConsoleCid() !== previousConsoleCid
            ) {
              this.ctx.sessionRegistry.revokePreviewViewGrants();
            }
            const updated = this.ctx
              .effectiveItems()
              .find((entry) => entry.key === key)!;
            return visibleConfig(updated);
          },
        };
      }
    }
    if (method === "POST" && pathname === "/v1/host/skills/sync") {
      return {
        pattern: "/v1/host/skills/sync",
        params: {},
        handler: async ({ body, diagnostic }) => {
          const swarm = requireSwarmParam(body);
          const resolvedSwarm = await this.ctx.resolveTargetSwarm(swarm);
          const refresh = optionalBoolean(body, "refresh");
          const ctx = await this.ctx.createSwarmContext(diagnostic, {
            forceRefresh: refresh,
          });
          try {
            if (resolvedSwarm.kind === "hub") {
              if (body.daemonSync === true) {
                return 0;
              }
              const hubEntry = resolvedSwarm.entry;
              const names = optionalStringArray(body, "names") ?? [];
              const agents = optionalStringArray(body, "agents") ?? [];
              const overrideExisting =
                optionalBoolean(body, "overrideExisting") ?? false;
              const dryRun = optionalBoolean(body, "dryRun") ?? false;
              const yes = optionalBoolean(body, "yes") ?? false;
              const quietPreview =
                optionalBoolean(body, "quietPreview") ?? false;
              return await manageSkills(ctx, hubEntry.url, {
                sync: true,
                names,
                agents,
                overrideExisting,
                dryRun,
                yes,
                tty: false,
                confirm: () => Promise.resolve(false),
                preview: (text) => {
                  if (!quietPreview) diagnostic(text);
                },
                discovery: {
                  discover: () =>
                    this.ctx.hubManager.withVerifiedCatalogSession(
                      hubEntry.alias,
                      { ...(refresh !== undefined ? { refresh } : {}) },
                      (session) => listHubGlobalSkills(session, names),
                    ),
                  expectedFiles: (skill) =>
                    this.ctx.hubManager.withVerifiedCatalogSession(
                      hubEntry.alias,
                      { ...(refresh !== undefined ? { refresh } : {}) },
                      async (session) =>
                        expectedFilesFromEntries(
                          await readBundleFiles(session.store, skill.cid),
                        ),
                    ),
                  stageSkill: async (skill, destination) => {
                    await this.ctx.hubManager.bridgeCidToStore(
                      hubEntry,
                      skill.cid,
                      ctx.store,
                    );
                    return getBundle(ctx.store, skill.cid, destination);
                  },
                },
              });
            }
            const url = resolvedSwarm.url;
            if (body.daemonSync === true) {
              return await syncDaemonSkills(ctx, url);
            }
            const names = optionalStringArray(body, "names") ?? [];
            const agents = optionalStringArray(body, "agents") ?? [];
            const overrideExisting =
              optionalBoolean(body, "overrideExisting") ?? false;
            const dryRun = optionalBoolean(body, "dryRun") ?? false;
            const yes = optionalBoolean(body, "yes") ?? false;
            const quietPreview = optionalBoolean(body, "quietPreview") ?? false;
            return await manageSkills(ctx, url, {
              sync: true,
              names,
              agents,
              overrideExisting,
              dryRun,
              yes,
              tty: false,
              confirm: () => Promise.resolve(false),
              preview: (text) => {
                if (!quietPreview) diagnostic(text);
              },
            });
          } finally {
            await this.ctx.finishSwarmContext(ctx);
          }
        },
      };
    }

    // 5. /v1/sessions/*
    return null;
  }

  private matchSessionRoutes(
    method: string,
    pathname: string,
  ): MatchedDaemonRoute | null {
    if (method === "GET" && pathname === "/v1/sessions") {
      return {
        pattern: "/v1/sessions",
        params: {},
        handler: ({ searchParams }) => {
          const all = searchParams.get("all") === "true";
          const includeArchived =
            searchParams.get("includeArchived") === "true" || all;
          const includeCrashed = searchParams.get("includeCrashed") !== "false";
          const status = searchParams.get("status");
          if (status !== null && !isSessionStatus(status))
            syntax(`Invalid Session status "${status}".`);
          const app = searchParams.get("app") ?? undefined;
          const since = searchParams.get("since") ?? undefined;
          const until = searchParams.get("until") ?? undefined;
          const before = searchParams.get("before") ?? undefined;
          const limitParam = searchParams.get("limit");
          let limit: number | undefined;
          if (limitParam !== null) {
            const parsedLimit = Number(limitParam);
            if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
              syntax('Query parameter "limit" must be a positive integer.');
            }
            limit = parsedLimit;
          }
          return this.ctx.listUnifiedSessions({
            all,
            includeArchived,
            includeCrashed,
            ...(isSessionStatus(status) ? { status } : {}),
            ...(app !== undefined ? { app } : {}),
            ...(since !== undefined ? { since } : {}),
            ...(until !== undefined ? { until } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(before !== undefined ? { before } : {}),
          });
        },
      };
    }
    if (method === "POST" && pathname === "/v1/sessions/rm") {
      return {
        pattern: "/v1/sessions/rm",
        params: {},
        handler: ({ body, diagnostic }) =>
          this.ctx.handleSessionsRemove(body, diagnostic),
      };
    }
    if (method === "POST" && pathname === "/v1/sessions/open") {
      return {
        pattern: "/v1/sessions/open",
        params: {},
        handler: async ({ body }) => {
          const target = requireString(body, "target");
          const swarm = optionalString(body, "swarm");
          const swarmExplicit =
            optionalBoolean(body, "swarmExplicit") ?? swarm !== undefined;
          const app = optionalString(body, "app");
          const appLocalFallbackPath = optionalString(
            body,
            "appLocalFallbackPath",
          );
          const openBrowser = optionalBoolean(body, "openBrowser");
          const refresh = optionalBoolean(body, "refresh");
          const newSession = optionalBoolean(body, "newSession");
          const raw = optionalBoolean(body, "raw");
          const log = optionalBoolean(body, "log");
          const classified = classifyOpenDocumentTarget(target, {
            swarmExplicit,
          });
          // Daemon is Swarm-neutral: if target is a Swarm path without an embedded swarm,
          // require explicit `swarm` unless target is a CID, builtin, or local file/dir.
          if (!swarm) {
            if (classified.kind === "swarm-uri" && !classified.swarm) {
              syntax(
                "Explicit swarm parameter is required when opening an ipab:/// path without an embedded swarm.",
              );
            }
            if (classified.kind === "swarm-relative") {
              syntax(
                "Explicit swarm parameter is required when opening a Swarm path without an embedded swarm.",
              );
            }
            if (
              classified.kind === "explicit-local-path" ||
              classified.kind === "ambiguous-root-path" ||
              classified.kind === "relative-local-path"
            ) {
              let isLocalBundle = false;
              try {
                isLocalBundle = Boolean(await resolveLocalBundleInput(target));
              } catch (cause) {
                if (
                  classified.kind === "explicit-local-path" ||
                  classified.kind === "ambiguous-root-path" ||
                  !(cause instanceof HostError) ||
                  !cause.message.includes("does not exist")
                ) {
                  throw cause;
                }
              }
              if (!isLocalBundle) {
                syntax(
                  "Explicit swarm parameter is required when opening a Swarm path without an embedded swarm.",
                );
              }
            }
          }
          const opened = await this.ctx.sessionRegistry.openSession({
            target,
            ...(swarm !== undefined ? { swarm } : {}),
            swarmExplicit,
            ...(app !== undefined ? { app } : {}),
            ...(appLocalFallbackPath !== undefined
              ? { appLocalFallbackPath }
              : {}),
            ...(openBrowser !== undefined ? { openBrowser } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
            ...(newSession !== undefined ? { newSession } : {}),
            ...(raw !== undefined ? { raw } : {}),
            ...(log !== undefined ? { log } : {}),
          });
          return {
            ...opened,
            browserHostPath: this.ctx.sessionRegistry.getSessionBrowserHostPath(
              opened.session.sessionId,
            ),
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/sessions/exec") {
      return {
        pattern: "/v1/sessions/exec",
        params: {},
        handler: async ({ body }) => {
          const app = requireString(body, "app");
          const appLocalFallbackPath = optionalString(
            body,
            "appLocalFallbackPath",
          );
          const swarm = optionalString(body, "swarm");
          const swarmExplicit =
            optionalBoolean(body, "swarmExplicit") ?? swarm !== undefined;
          const openBrowser = optionalBoolean(body, "openBrowser");
          const refresh = optionalBoolean(body, "refresh");
          const log = optionalBoolean(body, "log");
          const argv = Array.isArray(body.argv)
            ? body.argv.map((item) => String(item))
            : undefined;
          const opened = await this.ctx.sessionRegistry.execSession({
            app,
            ...(appLocalFallbackPath !== undefined
              ? { appLocalFallbackPath }
              : {}),
            ...(argv !== undefined ? { argv } : {}),
            ...(swarm !== undefined ? { swarm } : {}),
            swarmExplicit,
            ...(openBrowser !== undefined ? { openBrowser } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
            ...(log !== undefined ? { log } : {}),
          });
          return {
            ...opened,
            browserHostPath: this.ctx.sessionRegistry.getSessionBrowserHostPath(
              opened.session.sessionId,
            ),
          };
        },
      };
    }
    if (method === "POST" && pathname === "/v1/sessions/register") {
      return {
        pattern: "/v1/sessions/register",
        params: {},
        handler: ({ body }) => {
          const modeRaw = requireString(body, "mode");
          if (modeRaw !== "open" && modeRaw !== "exec") {
            syntax('Field "mode" must be "open" or "exec".');
          }
          const mode: SessionMode = modeRaw;
          const sessionId = optionalString(body, "sessionId");
          const runId = optionalString(body, "runId");
          const mcpUrl = optionalString(body, "mcpUrl");
          const webUrl = optionalString(body, "webUrl");
          const target = optionalString(body, "target");
          const bundleCid = optionalString(body, "bundleCid");
          const appCid = optionalString(body, "appCid");
          const pid = optionalNumber(body, "pid");
          const readOnly = optionalBoolean(body, "readOnly");
          const revision = optionalNumber(body, "revision");
          const capabilities = Array.isArray(body.capabilities)
            ? body.capabilities.filter(
                (item): item is string => typeof item === "string",
              )
            : undefined;
          const active = runId ? this.ctx.activeRuns.get(runId) : undefined;
          if (
            active &&
            (active.managed ||
              active.finished ||
              active.record.origin !== mode ||
              (appCid && appCid !== active.record.appCid))
          ) {
            throw new HostError(
              "Invalid CLI session registration.",
              3,
              "SESSION_ID_CONFLICT",
              "execution",
            );
          }
          return this.ctx.sessionRegistry.registerCliSession({
            mode,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(runId !== undefined ? { runId } : {}),
            ...(mcpUrl !== undefined ? { mcpUrl } : {}),
            ...(webUrl !== undefined ? { webUrl } : {}),
            ...(target !== undefined ? { target } : {}),
            ...(bundleCid !== undefined ? { bundleCid } : {}),
            ...(appCid !== undefined ? { appCid } : {}),
            ...(pid !== undefined ? { pid } : {}),
            ...(readOnly !== undefined ? { readOnly } : {}),
            ...(revision !== undefined ? { revision } : {}),
            ...(capabilities !== undefined ? { capabilities } : {}),
            ...(active
              ? {
                  appCid: active.record.appCid,
                  bundleCid: active.inputCid,
                  target: active.inputCid,
                }
              : {}),
          });
        },
      };
    }
    if (method === "GET" && pathname === "/v1/sessions/pressure") {
      return {
        pattern: "/v1/sessions/pressure",
        params: {},
        handler: async ({ searchParams, signal }) => {
          const refreshMemory =
            searchParams.get("refresh") === "true" ||
            searchParams.get("bypassCache") === "true";
          const snapshot = await this.ctx.sessionRegistry.getPressureSnapshot({
            refreshMemory,
            signal,
          });
          return {
            ...snapshot,
            managementSlotInUse: snapshot.consoleReservedActive,
            memory: snapshot.memoryPressure,
            candidates: {
              quota: snapshot.quotaCandidates,
              memory: snapshot.memoryCandidates,
            },
          };
        },
      };
    }
    if (pathname.startsWith("/v1/sessions/")) {
      const rest = pathname.slice("/v1/sessions/".length);
      const parts = rest.split("/");
      if (parts.length === 1 && method === "GET") {
        const id = decodePathSegment(parts[0]!);
        if (!id) return null;
        return {
          pattern: "/v1/sessions/:id",
          params: { id },
          handler: () => this.ctx.inspectUnifiedSession(id),
        };
      }
      if (parts.length === 2 && method === "GET") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (!id) return null;
        if (sub === "note") {
          return {
            pattern: "/v1/sessions/:id/note",
            params: { id },
            handler: () => this.ctx.getSessionNote(id),
          };
        }
        if (sub === "ui-url") {
          return {
            pattern: "/v1/sessions/:id/ui-url",
            params: { id },
            handler: () => {
              const snapshot =
                this.ctx.sessionRegistry.getSessionBrowserSnapshot(id);
              if (!snapshot) {
                throw new HostError(
                  `Session "${id}" not found.`,
                  1,
                  "SESSION_NOT_FOUND",
                  "daemon",
                );
              }
              return {
                sessionId: snapshot.sessionId,
                path: this.ctx.sessionRegistry.getSessionBrowserHostPath(
                  snapshot.sessionId,
                ),
              };
            },
          };
        }
        if (sub === "wait") {
          return {
            pattern: "/v1/sessions/:id/wait",
            params: { id },
            handler: ({ signal }) =>
              this.ctx.sessionRegistry.waitForSessionExit(id, signal),
          };
        }
      }
      if (parts.length === 2 && method === "PUT") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (!id) return null;
        if (sub === "note") {
          return {
            pattern: "/v1/sessions/:id/note",
            params: { id },
            handler: ({ body }) =>
              this.ctx.setSessionNote(id, body.note, body.expectedNoteVersion),
          };
        }
        if (sub === "retention") {
          return {
            pattern: "/v1/sessions/:id/retention",
            params: { id },
            handler: ({ body }) => {
              const reason = requireString(body, "reason");
              let ttlSeconds: number | undefined;
              if (body.ttlSeconds !== undefined) {
                if (
                  typeof body.ttlSeconds !== "number" ||
                  !Number.isFinite(body.ttlSeconds)
                ) {
                  syntax('Field "ttlSeconds" must be a finite number.');
                }
                ttlSeconds = body.ttlSeconds;
              }
              return this.ctx.sessionRegistry.setSessionRetention(id, {
                reason,
                ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
                owner: "operator",
              });
            },
          };
        }
      }
      if (parts.length === 2 && method === "DELETE") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (!id) return null;
        if (sub === "retention") {
          return {
            pattern: "/v1/sessions/:id/retention",
            params: { id },
            handler: () =>
              this.ctx.sessionRegistry.releaseSessionRetention(id, {
                owner: "operator",
              }),
          };
        }
      }
      if (parts.length === 3 && method === "GET") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        const leaf = parts[2];
        if (!id) return null;
        if (sub === "note" && leaf === "history") {
          return {
            pattern: "/v1/sessions/:id/note/history",
            params: { id },
            handler: ({ searchParams }) => {
              const parseIntQuery = (key: string): number | undefined => {
                const raw = searchParams.get(key);
                if (raw === null) return undefined;
                return raw.trim() === "" ? Number.NaN : Number(raw);
              };
              const orderRaw = searchParams.get("order");
              const limit = parseIntQuery("limit");
              const beforeSeq = parseIntQuery("beforeSeq");
              const afterSeq = parseIntQuery("afterSeq");
              return this.ctx.getSessionNoteHistory(id, {
                ...(orderRaw !== null
                  ? { order: orderRaw as SessionNoteHistoryOrder }
                  : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(beforeSeq !== undefined ? { beforeSeq } : {}),
                ...(afterSeq !== undefined ? { afterSeq } : {}),
              });
            },
          };
        }
      }
      if (parts.length === 2 && method === "POST") {
        const id = decodePathSegment(parts[0]!);
        const sub = parts[1];
        if (!id) return null;
        if (sub === "heartbeat") {
          return {
            pattern: "/v1/sessions/:id/heartbeat",
            params: { id },
            handler: ({ body }) => {
              const revision = optionalNumber(body, "revision");
              const webUrl = optionalString(body, "webUrl");
              const mcpUrl = optionalString(body, "mcpUrl");
              let checkpoint:
                | { readonly bundleCid: string; readonly revision: number }
                | undefined;
              if (
                body.checkpoint &&
                typeof body.checkpoint === "object" &&
                !Array.isArray(body.checkpoint)
              ) {
                const cp = body.checkpoint as Record<string, unknown>;
                if (
                  typeof cp.bundleCid === "string" &&
                  typeof cp.revision === "number"
                ) {
                  checkpoint = {
                    bundleCid: cp.bundleCid,
                    revision: cp.revision,
                  };
                }
              }
              let shutdownAck:
                | {
                    readonly requestId: string;
                    readonly decision: "accepted" | "rejected" | "unhandled";
                    readonly reason?: string;
                    readonly code?: string;
                  }
                | undefined;
              if (
                body.shutdownAck &&
                typeof body.shutdownAck === "object" &&
                !Array.isArray(body.shutdownAck)
              ) {
                const ack = body.shutdownAck as Record<string, unknown>;
                if (
                  typeof ack.requestId === "string" &&
                  ack.requestId.length > 0 &&
                  (ack.decision === "accepted" ||
                    ack.decision === "rejected" ||
                    ack.decision === "unhandled")
                ) {
                  shutdownAck = {
                    requestId: ack.requestId,
                    decision: ack.decision,
                    ...(typeof ack.reason === "string"
                      ? { reason: ack.reason }
                      : {}),
                    ...(typeof ack.code === "string" ? { code: ack.code } : {}),
                  };
                }
              }
              return this.ctx.sessionRegistry.heartbeatCliSession(id, {
                ...(revision !== undefined ? { revision } : {}),
                ...(webUrl !== undefined ? { webUrl } : {}),
                ...(mcpUrl !== undefined ? { mcpUrl } : {}),
                ...(checkpoint ? { checkpoint } : {}),
                ...(shutdownAck ? { shutdownAck } : {}),
              });
            },
          };
        }
        if (sub === "unregister") {
          return {
            pattern: "/v1/sessions/:id/unregister",
            params: { id },
            handler: ({ body }) => {
              const saved = optionalBoolean(body, "saved");
              const outputCid =
                body.outputCid === null
                  ? null
                  : optionalString(body, "outputCid");
              const crashed = optionalBoolean(body, "crashed");
              const errorText = optionalString(body, "error");
              const exitCode =
                body.exitCode === null
                  ? null
                  : optionalNumber(body, "exitCode");
              const signal =
                body.signal === null ? null : optionalString(body, "signal");
              const cancelled = optionalBoolean(body, "cancelled");
              return this.ctx.sessionRegistry.unregisterCliSession(id, {
                ...(saved !== undefined ? { saved } : {}),
                ...(outputCid !== undefined ? { outputCid } : {}),
                ...(crashed !== undefined ? { crashed } : {}),
                ...(errorText !== undefined ? { error: errorText } : {}),
                ...(exitCode !== undefined ? { exitCode } : {}),
                ...(signal !== undefined ? { signal } : {}),
                ...(cancelled !== undefined ? { cancelled } : {}),
              });
            },
          };
        }
        if (sub === "close") {
          return {
            pattern: "/v1/sessions/:id/close",
            params: { id },
            handler: async ({ body }) => {
              const save = optionalBoolean(body, "save");
              if (save === true) {
                throw new SessionRegistryError(
                  "VALIDATION_ERROR",
                  'The "save: true" close option is no longer supported; call the application\'s own save tool before closing, or omit "save" for graceful shutdown negotiation.',
                  { sessionId: id },
                  2,
                );
              }
              const publishTarget = optionalString(body, "publishTarget");
              const res =
                await this.ctx.sessionRegistry.requestGracefulShutdown(id, {
                  reason: "user_close",
                  ...(publishTarget !== undefined ? { publishTarget } : {}),
                });
              const neg = res.negotiation;
              if (neg.outcome === "rejected") {
                throw new SessionRegistryError(
                  "SESSION_CLOSE_REJECTED",
                  neg.appReason ??
                    `Session "${id}" rejected graceful shutdown.`,
                  {
                    sessionId: id,
                    status: res.status,
                    outcome: neg.outcome,
                    negotiation: neg,
                    canForceKill: true,
                  },
                );
              }
              if (neg.outcome === "timed_out") {
                const projection = describeShutdownTimeoutPhase(
                  neg.timeoutPhase,
                );
                throw new SessionRegistryError(
                  "SESSION_CLOSE_TIMEOUT",
                  neg.appReason ?? projection.httpError(id),
                  {
                    sessionId: id,
                    status: res.status,
                    outcome: neg.outcome,
                    negotiation: neg,
                    canForceKill: projection.canForceKill,
                  },
                );
              }
              if (neg.outcome === "exited_abnormally") {
                throw new SessionRegistryError(
                  "SESSION_EXITED_ABNORMALLY",
                  `Session "${id}" exited abnormally during shutdown (code=${String(neg.exitCode)}, signal=${String(neg.signal)}).`,
                  {
                    sessionId: id,
                    status: res.status,
                    outcome: neg.outcome,
                    negotiation: neg,
                  },
                );
              }
              return res;
            },
          };
        }
        if (sub === "kill") {
          return {
            pattern: "/v1/sessions/:id/kill",
            params: { id },
            handler: () => this.ctx.sessionRegistry.killSession(id),
          };
        }
        if (sub === "view") {
          return {
            pattern: "/v1/sessions/:id/view",
            params: { id },
            handler: async ({ body }) => {
              const viewUri = optionalString(body, "viewUri");
              const viewed = await this.ctx.sessionRegistry.viewSession(
                id,
                viewUri,
              );
              const inspected =
                await this.ctx.sessionRegistry.inspectSession(id);
              return {
                ...viewed,
                browserHostPath:
                  this.ctx.sessionRegistry.getSessionBrowserHostPath(id),
                views: inspected.views,
              };
            },
          };
        }
        if (sub === "call") {
          return {
            pattern: "/v1/sessions/:id/call",
            params: { id },
            handler: async ({ body }) => {
              const tool = requireString(body, "tool");
              let args: Record<string, unknown> = {};
              if (body.arguments !== undefined) {
                if (
                  typeof body.arguments !== "object" ||
                  body.arguments === null ||
                  Array.isArray(body.arguments)
                ) {
                  syntax('Field "arguments" must be a JSON object.');
                }
                args = body.arguments as Record<string, unknown>;
              }
              const called = await this.ctx.sessionRegistry.callTool(
                id,
                tool,
                args,
                { caller: "model" },
              );
              const canonicalId =
                this.ctx.sessionRegistry.resolveSessionId(id) ?? id;
              return {
                sessionId: canonicalId,
                tool,
                isError: Boolean(called.result.isError),
                content: called.result.content,
                ...(called.result.structuredContent !== undefined
                  ? { structuredContent: called.result.structuredContent }
                  : {}),
              };
            },
          };
        }
      }
    }

    return null;
  }
}
